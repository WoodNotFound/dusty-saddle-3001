import {
  PluginSettingsError,
  type AthenaPluginApi,
  type PluginAccount,
  type PluginProvider,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import {
  PartialModelCatalogError,
  SpeechError,
  type Voice,
} from "@phi-ai/athena-plugin-sdk/model-provider";
import { bearer } from "../../../shared/bearer";
import { checkKey } from "../../../shared/check-key";
import { record } from "../../../shared/record";
import { answered } from "../../../shared/speech/failures";
import { hearOverSocket } from "../../../shared/speech/live-socket";
import { available, callSocket } from "../../../shared/speech/call-socket";
import { arrived, realtime } from "../../../shared/speech/realtime";
import { directions } from "../../../shared/speech/live-model";
import { modelsIn, OMNI, OMNI_CLONING, TRANSCRIPT } from "./data/models";
import { CALL_VOICES, voicesOf } from "./data/voices";
import { heardIn, liveTask, recordingRequest } from "./hear";
import { soundIn, speakingRequest, SPEAKING_FAILURES } from "./speak";
import { CALL_FAILURES, closedCall, FAILURES, workspaceOf, type Region } from "./vendor";

const secret = bearer;
/** A list that never ends is not read forever. */
const MOST_PAGES = 50;
/** The size its documentation shows; it names no largest one. */
const VOICES_A_PAGE = 10;
/** The other list takes up to a million:
 * https://help.aliyun.com/zh/model-studio/qwen-omni-voice-cloning */
const CALL_VOICES_A_PAGE = 100;
const MODELS =
  "/api/v1/models?capabilities=ASR&capabilities=Realtime-ASR&capabilities=TTS&capabilities=Realtime-Text-to-Speech&capabilities=Realtime-Omni&page_size=100";

/** An absolute path, so what follows the host in the setting does not matter. */
const target = (account: PluginAccount, path: string) => ({
  account,
  field: "host",
  path,
});

const takesCalls = (model: string, region: Region) => region === "cn-beijing" && model === OMNI;

async function workspace(account: PluginAccount) {
  const found = workspaceOf((await account.settings.get()).host);
  if (!found) throw new SpeechError("refused", "address");
  return found;
}

/**
 * Written for the vendor's own interface: the one it shares with OpenAI takes
 * no words, and gives no text while a person speaks.
 */
export function createBailianProvider(api: AthenaPluginApi): PluginProvider {
  const post = (
    account: PluginAccount,
    path: string,
    body: object,
    signal: AbortSignal,
    headers: Record<string, string> = {},
  ) =>
    api.fetch(target(account, path), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
      account,
      secret,
    });

  async function offered(account: PluginAccount, signal?: AbortSignal): Promise<Set<unknown>> {
    const ids = new Set<unknown>();
    for (let page = 1; page <= MOST_PAGES; page++) {
      const response = await answered(
        api.fetch(target(account, `${MODELS}&page_no=${page}`), {
          account,
          secret,
          ...(signal && { signal }),
        }),
        FAILURES,
      );
      const { models, total } = record(record(await response.json()).output);
      if (!Array.isArray(models)) throw new Error("invalid_model_list");
      for (const { model } of models.map(record)) ids.add(model);
      if (models.length === 0 || ids.size >= Number(total)) break;
    }
    return ids;
  }

  /**
   * The voices a person had made, which work with one model each. Those for
   * calls are kept apart from those for reading aloud, and listed otherwise.
   */
  async function ownVoices(
    account: PluginAccount,
    model: string,
    signal: AbortSignal,
    forCalls: boolean,
  ): Promise<Voice[]> {
    const voices: Voice[] = [];
    const size = forCalls ? CALL_VOICES_A_PAGE : VOICES_A_PAGE;
    for (let page = 0; page < MOST_PAGES; page++) {
      const response = await answered(
        post(
          account,
          "/api/v1/services/audio/tts/customization",
          {
            model: forCalls ? OMNI_CLONING : "voice-enrollment",
            input: {
              action: forCalls ? "list" : "list_voice",
              page_size: size,
              page_index: page,
            },
          },
          signal,
        ),
        FAILURES,
      );
      const { voice_list } = record(record(await response.json()).output);
      const list = Array.isArray(voice_list) ? voice_list.map(record) : [];
      for (const { voice, voice_id, target_model, status } of list) {
        if (target_model !== model) continue;
        // The name the person gave is within the id.
        if (forCalls && typeof voice === "string" && voice)
          voices.push({
            id: voice,
            name: /^qwen-omni-vc-(.+)-voice-\d+-\w+$/.exec(voice)?.[1] ?? voice,
          });
        if (!forCalls && typeof voice_id === "string" && status === "OK")
          voices.push({ id: voice_id, name: voice_id.replace(`${model}-`, "") });
      }
      if (list.length < size) break;
    }
    return voices;
  }

  return {
    id: "bailian",
    supports: ["hearLive", "hearFile", "speak", "liveCall"],

    async listModels(account) {
      const models = modelsIn((await workspace(account)).region);
      try {
        const ids = await offered(account);
        const listed = models.filter(({ id }) => ids.has(id));
        // It may write their names in another way: then the key decides.
        if (listed.length > 0) return listed;
      } catch {
        // The same as without the list.
      }
      throw new PartialModelCatalogError(models);
    },

    // https://help.aliyun.com/zh/model-studio/client-events
    async liveCall(call) {
      const { account, signal, model } = call;
      const { host, region } = await workspace(account);
      if (!takesCalls(model, region)) throw new SpeechError("unsupported");
      if (call.probe) {
        if (!(await offered(account, signal)).has(model)) throw new SpeechError("unsupported");
        return available();
      }
      const path = "/api-ws/v1/realtime?model=" + encodeURIComponent(model);
      const Socket = await api.webSocket(target(account, path), { account, secret });
      const instructions = directions(call, false);
      signal.throwIfAborted();
      return callSocket(
        new Socket("wss://" + host + path),
        call,
        realtime(call, {
          rate: 16000,
          truncate: false,
          // It takes no text from the person, only the result of a tool, and
          // before anything is said no response without instructions of its own.
          opening: [
            {
              type: "response.create",
              response: {
                instructions:
                  instructions +
                  "\nThe call just connected. Give only a brief greeting in the person's likely language.",
              },
            },
          ],
          // Seen on 2027-01-01: the model goes on as if there were no such
          // output. What a response is told takes the place of the session's.
          remind: (outputs) => ({
            instructions: [instructions, ...outputs.map(arrived)].join("\n"),
          }),
          failures: CALL_FAILURES,
          settings: {
            modalities: ["text", "audio"],
            instructions,
            turn_detection: { type: "server_vad" },
            input_audio_transcription: { model: TRANSCRIPT },
            audio: {
              input: {
                format: {
                  type: "pcm",
                  sample_rate: 16000,
                  sample_format: "s16le",
                  channels: 1,
                  packing: "interleaved",
                  channel_layout: "mono",
                },
              },
              output: { voice: call.voice, format: { type: "pcm", sample_rate: 24000 } },
            },
            ...(call.tools.length > 0 && {
              tools: call.tools.map((tool) => ({ type: "function", function: tool })),
            }),
          },
        }),
        closedCall,
      );
    },
    async hearLive(call) {
      const { account, audio, signal } = call;
      const { host } = await workspace(account);
      const path = "/api-ws/v1/inference";
      const Socket = await api.webSocket(target(account, path), {
        account,
        secret,
      });
      const { hello, wire } = liveTask(call);
      return hearOverSocket(new Socket(`wss://${host}${path}`), { audio, signal, hello }, wire);
    },

    async hearFile(call) {
      const response = await answered(
        post(
          call.account,
          "/api/v1/services/aigc/multimodal-generation/generation",
          await recordingRequest(call),
          call.signal,
        ),
        FAILURES,
      );
      return heardIn(await response.json().catch(() => undefined), call.speakers);
    },

    async speak(call) {
      const { account, model, voice, signal } = call;
      const { region } = await workspace(account);
      // A voice a person had made has the name of its model in front.
      if (!voice.startsWith(`${model}-`) && !voicesOf(model, region).some(({ id }) => id === voice))
        throw new SpeechError("unsupported", "voice");
      const response = await answered(
        post(
          account,
          "/api/v1/services/audio/tts/SpeechSynthesizer",
          speakingRequest(call),
          signal,
          { "x-dashscope-sse": "enable" },
        ),
        SPEAKING_FAILURES,
      );
      return soundIn(response.body ?? new Blob([]).stream());
    },

    async voices({ account, job, model, signal }) {
      const { region } = await workspace(account);
      const forCalls = job === "liveCall";
      if (forCalls && !takesCalls(model, region)) return [];
      const known = forCalls ? CALL_VOICES : voicesOf(model, region);
      const own = await ownVoices(account, model, signal, forCalls).catch((error: unknown) => {
        // A key may be limited to some models, and this list counts as one.
        if (error instanceof SpeechError && error.code === "refused") return [];
        throw error;
      });
      return [...known, ...own];
    },

    async validateSettings({ settings, fetch }, account) {
      if (!workspaceOf(settings.host))
        throw new PluginSettingsError(
          "vendor_refused",
          "Enter the API Host of a workspace in China (Beijing) or Singapore. It ends in .cn-beijing.maas.aliyuncs.com or .ap-southeast-1.maas.aliyuncs.com.",
        );
      await checkKey(() =>
        fetch(target(account, "/api/v1/models?page_no=1&page_size=1"), {
          account,
          secret,
        }),
      );
    },

    call: () => Promise.reject(new Error("unsupported_request_kind")),
  };
}
