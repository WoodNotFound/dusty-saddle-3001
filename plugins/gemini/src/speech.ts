import type {
  AthenaPluginApi,
  PluginAccount,
  PluginProvider,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { SpeechError, type Voice } from "@phi-ai/athena-plugin-sdk/model-provider";
import { record } from "../../../shared/record";
import { modelList } from "../../../shared/site-provider";
import { answered, type SpeechFailure } from "../../../shared/speech/failures";
import { available } from "../../../shared/speech/call-socket";
import { geminiCall, isReplicated } from "./live-call";
import { isPreset, LIBRARY_MODELS, LIVE_MODELS, PRESET_VOICES } from "./data/speech";
import { hearOverSocket } from "../../../shared/speech/live-socket";
import { heardIn, liveSetup, liveWire, recordingBody } from "./hear";
import { FAILURES, soundIn, speechBody } from "./speak";

const base = "https://generativelanguage.googleapis.com/v1beta";
const live =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const secret = {
  key: "apiKey",
  in: "header",
  name: "x-goog-api-key",
} as const;
/** 20,000 voices: a list that never ends is not read forever. */
const MOST_PAGES = 20;

/** How long a call waits to learn the accent of its voice. */
const ACCENT_MS = 3000;
/** Of how many voices an accent is remembered for one account. */
const MOST_ACCENTS = 5000;

/** The vendor answers a wrong key with the status of a wrong request. */
export function hasInvalidKeyReason(body: string): boolean {
  try {
    const details = record(record(JSON.parse(body)).error).details;
    return (
      Array.isArray(details) &&
      details.some((detail) => record(detail).reason === "API_KEY_INVALID")
    );
  } catch {
    return false;
  }
}

async function keyChecked(request: Promise<Response>): Promise<Response> {
  const response = await request;
  if (response.status === 400 && hasInvalidKeyReason(await response.clone().text()))
    throw new SpeechError("key_rejected", "API_KEY_INVALID");
  return response;
}

/**
 * Written for the vendor's own interface: its AI SDK package has no hearing
 * while a person speaks, and hands sound on only when all of it is made.
 */
export function createGeminiSpeech(api: AthenaPluginApi) {
  const ask = (
    account: PluginAccount,
    path: string,
    init: RequestInit,
    codes: Readonly<Record<string, SpeechFailure>> = FAILURES,
  ) => answered(keyChecked(api.fetch(base + path, { ...init, account, secret })), codes);
  /** `store: false`: by default the vendor keeps what is said for weeks. */
  const interaction = (body: object, signal: AbortSignal): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, store: false }),
    signal,
  });

  /** By the id of the voice; undefined for one that is known to have none. */
  const accents = new WeakMap<PluginAccount, Map<string, string | undefined>>();
  function remember(account: PluginAccount, voices: readonly Voice[]) {
    const known = accents.get(account) ?? new Map<string, string | undefined>();
    accents.set(account, known);
    for (const { id, accent, languages } of voices) {
      known.delete(id);
      known.set(id, accent ?? languages?.[0]);
      if (known.size > MOST_ACCENTS) known.delete(known.keys().next().value!);
    }
  }
  /**
   * The accent of a voice, which a call has to name to the vendor. The preset
   * voices have none of their own. For one that was in no list so far, the vendor
   * is asked about it alone, as its whole list would keep a call waiting. The
   * search goes by the name a voice is shown with, so it does not find one whose
   * id is another. Without an answer the voice speaks the person's language.
   * https://aistudio.google.com/api-reference/voices
   */
  async function accentOf(account: PluginAccount, model: string, id: string, signal: AbortSignal) {
    if (!LIBRARY_MODELS.includes(model) || isPreset(id)) return undefined;
    const known = accents.get(account);
    if (known?.has(id)) return known.get(id);
    const name = encodeURIComponent(id);
    const own = isReplicated(id);
    try {
      const response = await ask(
        account,
        own ? `/voices/${name}` : `/voices?page_size=1000&search=${name}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(ACCENT_MS)]) },
      );
      const body = record(await response.json());
      const found = own ? [body] : Array.isArray(body.voices) ? body.voices.map(record) : [];
      const [voice] = found.filter((one) => one.id === id).flatMap(voiceOf);
      if (voice) remember(account, [voice]);
      return voice?.accent ?? voice?.languages?.[0];
    } catch {
      return undefined;
    }
  }

  return {
    async liveCall(call) {
      const { account, signal, model } = call;
      if (!LIVE_MODELS.includes(model)) throw new SpeechError("unsupported");
      const check = async () => {
        const response = await ask(account, "/models/" + encodeURIComponent(model), { signal });
        await response.body?.cancel();
      };
      if (call.probe) {
        await check();
        return available();
      }
      const [Socket, accent] = await Promise.all([
        api.webSocket(live, {
          account,
          secret: { key: "apiKey", in: "query", name: "key" },
        }),
        accentOf(account, model, call.voice, signal),
      ]);
      signal.throwIfAborted();
      return geminiCall(() => new Socket(live), call, check, accent);
    },
    async hearLive(call) {
      const { account, audio, signal } = call;
      const Socket = await api.webSocket(live, {
        account,
        secret: { key: "apiKey", in: "query", name: "key" },
      });
      const socket = new Socket(live);
      try {
        return await hearOverSocket(
          socket,
          { audio, signal, hello: liveSetup(call) },
          liveWire((message) => socket.send(message)),
        );
      } catch (error) {
        const detail = error instanceof SpeechError ? error.detail : undefined;
        if (!/^(400|closed 100[78])$/.test(detail ?? "")) throw error;
        // The same end for a wrong key and a wrong request. A question that
        // needs nothing but the key fails here if it was the key.
        await ask(account, "/models?pageSize=1", { signal });
        throw new SpeechError("refused", detail);
      }
    },

    async hearFile(call) {
      const { account, signal, speakers } = call;
      const body = await recordingBody(call);
      const response = await ask(account, "/interactions", interaction(body, signal));
      return heardIn(await response.json(), speakers);
    },

    async speak(call) {
      const { account, signal } = call;
      const response = await ask(
        account,
        "/interactions",
        interaction(speechBody(call), signal),
        // All but the voice and the text is the same in every request.
        {
          ...FAILURES,
          invalid_request: "unsupported",
          not_found: "unsupported",
        },
      );
      return soundIn(response.body ?? new Blob([]).stream());
    },

    async voices({ account, job, model, signal }) {
      const forCalls = job === "liveCall";
      if (forCalls && !LIBRARY_MODELS.includes(model)) return PRESET_VOICES;
      const items: Record<string, unknown>[] = [];
      let next = "";
      for (let page = 0; page < MOST_PAGES; page++) {
        const { entries, body } = await modelList(
          ask(account, `/voices?page_size=1000${next}`, { signal }),
          "voices",
        );
        items.push(...entries);
        const token = body.next_page_token;
        if (typeof token !== "string" || !token) break;
        next = `&page_token=${encodeURIComponent(token)}`;
      }
      const voices = items.flatMap(voiceOf);
      remember(account, voices);
      if (!forCalls) return voices;
      const others = items.filter(({ id, type }) => type !== "prompted" && !isPreset(id));
      return [...PRESET_VOICES, ...others.flatMap(voiceOf)];
    },
  } satisfies Partial<PluginProvider>;
}

function voiceOf(item: Record<string, unknown>): Voice[] {
  const { id, display_name: name, gender, language_code: language } = item;
  if (typeof id !== "string" || !id) return [];
  const spoken = typeof language === "string" && language ? language : undefined;
  return [
    {
      id,
      name: typeof name === "string" && name ? name : id,
      ...((gender === "female" || gender === "male") && { gender }),
      ...(spoken && { languages: [spoken] }),
      ...(spoken?.includes("-") && { accent: spoken }),
    },
  ];
}
