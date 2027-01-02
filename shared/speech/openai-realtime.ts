import type { Voice } from "@phi-ai/athena-plugin-sdk/model-provider";
import { type Session, callSocket } from "./call-socket";
import { directions } from "./live-model";
import { greeting, realtime } from "./realtime";
import type { SpeechFailure } from "./failures";
import { INPUT_TRANSCRIPT } from "../src/data/realtime";

/** The codes the vendor takes: for one it does not know it refuses it all. */
export const languageCodes = (languages: readonly string[]) => [
  ...new Set(
    languages.flatMap((tag) => {
      const { language, region = "" } = new Intl.Locale(tag).maximize();
      if (language === "zh" && /^(CN|TW|HK)$/.test(region)) return [`zh-${region.toLowerCase()}`];
      return language.length === 2 || language === "yue" ? [language] : [];
    }),
  ),
];

/** It refuses them all, too, for one with any of these signs. */
export const keywords = (words: readonly string[]) =>
  words.filter((word) => word.trim() && !/[<>\r\n]/.test(word));

/** The settings of a transcription over a socket. */
export function transcription(
  model: string,
  languages: readonly string[],
  words: readonly string[],
) {
  const codes = languageCodes(languages);
  const names = keywords(words);
  return {
    model,
    ...(codes.length > 0 && { languages: codes }),
    ...(names.length > 0 && { keywords: names }),
  };
}

/** What a status leaves open, and what is said over a socket. */
export const FAILURES: Readonly<Record<string, SpeechFailure>> = {
  invalid_api_key: "key_rejected",
  authentication_error: "key_rejected",
  insufficient_quota: "quota",
  credit_balance_exhausted: "quota",
  organization_spend_limit_exceeded: "quota",
  organization_usage_limit_exceeded: "quota",
  project_spend_limit_exceeded: "quota",
  api_key_spend_limit_exceeded: "quota",
  rate_limit_error: "quota",
  rate_limit_exceeded: "quota",
  server_error: "unreachable",
  service_unavailable_error: "unreachable",
  // It comes with the status of a wrong key.
  unsupported_country_region_territory: "refused",
};

/** Those of its realtime models, which it has no list of to ask for. It names
 * them and no more, so neither a gender nor a language is given.
 * https://developers.openai.com/api/docs/guides/realtime-conversations/
 * Azure has the same ones:
 * https://learn.microsoft.com/azure/foundry/openai/concepts/realtime-2 */
export const CALL_VOICES: readonly Voice[] = [
  { id: "alloy", name: "Alloy" },
  { id: "ash", name: "Ash", kinds: ["male-deep"] },
  { id: "ballad", name: "Ballad" },
  { id: "coral", name: "Coral", kinds: ["female-bright"] },
  { id: "echo", name: "Echo" },
  { id: "sage", name: "Sage" },
  { id: "shimmer", name: "Shimmer", kinds: ["female-soft"] },
  { id: "verse", name: "Verse", kinds: ["male-bright"] },
  { id: "marin", name: "Marin", kinds: ["female-warm"] },
  { id: "cedar", name: "Cedar", kinds: ["male-calm"] },
];

// https://developers.openai.com/api/docs/guides/realtime-conversations/
export function openAICall(
  socket: WebSocket,
  session: Session,
  heard: object = transcription(INPUT_TRANSCRIPT, session.languages, session.terms),
) {
  const format = { type: "audio/pcm", rate: 24000 };
  return callSocket(
    socket,
    session,
    realtime(session, {
      rate: 24000,
      truncate: true,
      failures: FAILURES,
      opening: greeting(session),
      settings: {
        type: "realtime",
        output_modalities: ["audio"],
        instructions: directions(session),
        audio: {
          input: {
            format,
            transcription: heard,
            turn_detection: {
              type: "server_vad",
              silence_duration_ms: 430,
              prefix_padding_ms: 300,
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format, voice: session.voice, speed: session.speed },
        },
        ...(session.tools.length > 0 && {
          tools: session.tools.map((tool) => ({ type: "function", ...tool })),
        }),
      },
    }),
  );
}
