import { liveModel } from "../../../../shared/speech/live-model";
import type { ProviderModel, Voice, VoiceKind } from "@phi-ai/athena-plugin-sdk/model-provider";

// The vendor's list says of no model that it hears or speaks, so those that do
// are written down here, with what the documentation gives (2026-12-24):
// https://aistudio.google.com/docs/live-api/live-transcribe
// https://aistudio.google.com/docs/transcribe
// https://aistudio.google.com/docs/speech-generation
//
// Left out: the older models that speak. They read a direction aloud, and stop
// on 2027-01-30: https://aistudio.google.com/docs/deprecations

/** The codes that may be named. It hears more languages than it lists. */
export const HEARD_LOCALES: readonly string[] = (
  "af-ZA am-ET ar-EG as-IN az-AZ be-BY bg-BG bn-BD " +
  "bn-IN bs-BA ca-ES ceb cmn-Hans-CN cs-CZ da-DK " +
  "de-DE el-GR en-US en-GB en-IN es-419 es-US et-EE " +
  "fa-IR fi-FI fil-PH fr-FR gl-ES gu-IN ha-NG he-IL " +
  "hi-IN hr-HR hu-HU hy-AM id-ID is-IS it-IT ja-JP " +
  "jv-ID ka-GE kea-CV kk-KZ km-KH kn-IN ko-KR ky-KG " +
  "ln-CD lt-LT lv-LV mk-MK ml-IN mn-MN mr-IN ms-MY " +
  "mt-MT my-MM nb-NO ne-NP nl-NL or-IN pa-IN " +
  "pa-Guru-IN pl-PL pt-BR pt-PT ro-RO ru-RU rup-BG " +
  "sd-Arab-IN sk-SK sl-SI sr-RS sv-SE sw-KE te-IN " +
  "tg-TJ th-TH tr-TR uk-UA uz-UZ vi-VN yue-Hant-HK"
).split(" ");

const SPOKEN = (
  "ace af ak am ar arz as awa az ban be bg bho bjn bn bs bug ca ceb ckb cs " +
  "da de el en es et eu fa fil fr fuv gl gu ha he hi hne hr ht hu hy id ilo " +
  "is it ja jv ka kam kg ki kk km kn ko ks ky lg ln lo lus lv mag mai min mk " +
  "ml mn mni mr ms mt nb ne nl nn nso ny or pa pl ps pt ro ru rw sat si sk " +
  "sr ta te tr uz vi yue zh"
).split(" ");
/** What only the larger of the two speaks. */
const SPOKEN_BY_THE_LARGER = (
  "ba bem crh dyu dz fi gn ig kab lb lt ltg my oc pag sd sl so sq ss st sv " + "sw tg th ti ug"
).split(" ");

export const MOST_WORDS = 1000;

// BidiGenerateContent, audio output, input transcription and function calling.
// Live Interactions-only and speech translation models use different protocols.
// https://aistudio.google.com/docs/live-api/capabilities
export const LIVE_MODELS = [
  "gemini-live-1",
  "gemini-4-live",
  "gemini-3.8-live",
  "gemini-3.1-flash-live-preview",
];
/** The two that have the vendor's whole library, and voices replicated from a
 * recording, but none designed from a description. The others have only
 * `PRESET_VOICES`.
 * https://aistudio.google.com/docs/live-api/capabilities#change-voice-and-language */
export const LIBRARY_MODELS = ["gemini-live-1", "gemini-4-live"];

/** Every model has these 30 (2027-01-01), in whichever language it is told:
 * https://aistudio.google.com/docs/speech-generation#voices
 * Whose voice each is, the vendor says on another page:
 * https://docs.cloud.google.com/text-to-speech/docs/gemini-tts */
const FEMALE =
  "Zephyr Kore Leda Aoede Callirrhoe Autonoe Despina Erinome Laomedeia Achernar Gacrux " +
  "Pulcherrima Vindemiatrix Sulafat";
const MALE =
  "Puck Charon Fenrir Orus Enceladus Iapetus Umbriel Algieba Algenib Rasalgethi Alnilam " +
  "Schedar Achird Zubenelgenubi Sadachbia Sadaltager";
/** The nearest to Athena's kinds. */
const KINDS: Readonly<Record<string, readonly VoiceKind[]>> = {
  Zephyr: ["female-bright"],
  Aoede: ["female-soft"],
  Kore: ["female-warm"],
  Charon: ["male-calm"],
  Puck: ["male-bright"],
  Fenrir: ["male-deep"],
};
const presets = (names: string, gender: "female" | "male") =>
  names
    .split(" ")
    .map((id): Voice => ({ id, name: id, gender, ...(KINDS[id] && { kinds: KINDS[id] }) }));
export const PRESET_VOICES: readonly Voice[] = [
  ...presets(FEMALE, "female"),
  ...presets(MALE, "male"),
];
export const isPreset = (id: unknown) => PRESET_VOICES.some((voice) => voice.id === id);

/** https://aistudio.google.com/docs/live-api/capabilities#supported-languages */
const CALL_LANGUAGES: readonly string[] = (
  "af ak am ar as az be bg bn bs ca ceb cs cy da de el en en-AU en-GB en-IN en-NG en-SG " +
  "en-US es et eu fa fi fil fo fr fy ga gl gu ha he hi hr hu hy id is it ja ka kk km kn " +
  "ko ku ky lo lt lv mi mk ml mn mr ms mt my nb ne nl no om or pa pl ps pt-BR pt-PT qu " +
  "rm ro ru rw sd si sk sl so sq sr st sv sw ta te tg th tk tn tr uk ur uz vi wo yo " +
  "zh-Hans zh-Hant zu"
).split(" ");

/** The vendor's code for the first of these that it has one for. */
export function callLanguage(tags: readonly string[]): string | undefined {
  for (const tag of tags) {
    let locale: Intl.Locale;
    try {
      locale = new Intl.Locale(tag);
    } catch {
      // The vendor's list may say something else of a voice.
      continue;
    }
    for (const { language, script, region } of [
      locale.maximize(),
      new Intl.Locale(locale.language).maximize(),
    ]) {
      const code = [`${language}-${region}`, `${language}-${script}`, language].find((one) =>
        CALL_LANGUAGES.includes(one),
      );
      if (code) return code;
    }
  }
  return undefined;
}

/** Not among those the vendor says take a language code. */
export const NO_ACCENT_MODELS = ["gemini-3.1-flash-live-preview"];
export const SPEECH_MODELS: readonly ProviderModel[] = [
  ...LIVE_MODELS.map((id) => liveModel(id)),
  {
    id: "gemini-transcribe-live-1",
    kinds: ["hearLive"],
    capabilities: {
      speech: {
        hearLive: { partials: true, mixedLanguages: true, words: MOST_WORDS },
      },
    },
  },
  {
    id: "gemini-transcribe-1",
    kinds: ["hearFile"],
    capabilities: {
      speech: {
        hearFile: {
          // A request may have 20 MB, and sound within it grows by a third.
          maxBytes: 14_000_000,
          // Longer ones are to be asked for again and again until they are done.
          maxSeconds: 60 * 60,
          speakersUpToSeconds: 15 * 60,
          words: MOST_WORDS,
        },
      },
    },
  },
  {
    id: "gemini-3.8-flash-tts",
    kinds: ["speak"],
    capabilities: {
      speech: {
        speak: {
          streams: true,
          direction: true,
          languages: [...SPOKEN, ...SPOKEN_BY_THE_LARGER],
        },
      },
    },
  },
  {
    id: "gemini-3.8-flash-lite-tts",
    kinds: ["speak"],
    capabilities: {
      speech: { speak: { streams: true, direction: true, languages: SPOKEN } },
    },
  },
];
