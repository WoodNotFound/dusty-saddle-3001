import type { SpeechAbilities, Voice } from "@phi-ai/athena-plugin-sdk/model-provider";

// The vendor's list of models has only those that speak, so those that hear are
// written down here, with the limits its documentation gives (2026-12-24):
// https://elevenlabs.io/docs/overview/capabilities/speech-to-text
const HOURS = 60 * 60;
const live = { partials: true, words: 100 } as const;
const files = {
  // It takes 5 GB, but a recording is held in memory to be sent.
  maxBytes: 500 * 1024 * 1024,
  maxSeconds: 15 * HOURS,
  speakersUpToSeconds: 15 * HOURS,
  words: 100,
} as const;

export const HEARING_MODELS: ReadonlyArray<{
  id: string;
  label: string;
  speech: SpeechAbilities;
}> = [
  {
    id: "scribe_v3_live",
    label: "Scribe v3 Live",
    speech: { hearLive: { ...live, mixedLanguages: true } },
  },
  {
    id: "scribe_v2_realtime",
    label: "Scribe v2 Realtime",
    speech: { hearLive: live },
  },
  { id: "scribe_v3", label: "Scribe v3", speech: { hearFile: files } },
  { id: "scribe_v2", label: "Scribe v2", speech: { hearFile: files } },
];

/** Only this one follows a change of language in the middle of a sentence. */
export const followsLanguages = (model: string) => model === "scribe_v3_live";

/**
 * Only this one takes a recording's second language; another refuses it:
 * https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/batch/number-and-language-options
 */
export const takesLanguages = (model: string) => model === "scribe_v3";

/** These read words in square brackets as how to say it, never aloud. */
export const takesDirection = (model: string) => /^eleven_v[34](_|$)/.test(model);

/** The documented range is of the setting that came before those models. */
export const speedOf = (model: string) =>
  /^eleven_(flash|turbo|multilingual)_/.test(model) ? { min: 0.7, max: 1.2 } : undefined;

// These sessions use the Realtime WebSocket, independently of the synthesis
// catalog. https://elevenlabs.io/docs/overview/capabilities/eleven-realtime
export const CALL_MODELS = [
  { id: "eleven_realtime_v1_mini", label: "Eleven Realtime v1 Mini" },
  { id: "eleven_realtime_v1_max", label: "Eleven Realtime v1 Max" },
] as const;

// The names that a call takes from every account: the vendor listed them on
// 2026-12-31 when it refused the id of a voice this account could not use.
export const CALL_VOICES: readonly Voice[] = [
  { id: "jessica", name: "Jessica", kinds: ["female-bright"] },
  { id: "sarah", name: "Sarah", kinds: ["female-soft"] },
  { id: "matilda", name: "Matilda", kinds: ["female-warm"] },
  { id: "chris", name: "Chris", kinds: ["male-calm"] },
  { id: "liam", name: "Liam", kinds: ["male-bright"] },
  { id: "brian", name: "Brian", kinds: ["male-deep"] },
];

// https://elevenlabs.io/docs/overview/capabilities/eleven-realtime (2026-12-31)
const CALL_LANGUAGES: readonly string[] = (
  "ace af am gcf ar hy as ast az ban bci ba eu be bn bew bhb bik bs bg my yue ca ceb hr " +
  "cs da doi nl en et ee fan fil fi fr ff gl ka de el gu ha he hi hu is ilo id ga it " +
  "jam ja jv kab kam kn ks kk km rw kok ko ky lo lv lt lg luy lb mk mak mg ms ml mt zh " +
  "mi mr mn mfe ne no oc or ryu pap ps fa pl pt pa ro ru sas sr sn sd si sk sl so ckb " +
  "es suk su sw sv tg ta tt te th bo ti tn tr uk ur ug uz vi cy wo yo zza zu"
).split(" ");

/**
 * The vendor's code for the language of a call. It has none for a region, but
 * for the one its reference gives as an example.
 */
export function callLanguage(tag: string): string | undefined {
  const { language, region } = new Intl.Locale(tag);
  if (language === "pt" && region === "BR") return "pt-br";
  if (language === "nb" || language === "nn") return "no";
  return CALL_LANGUAGES.includes(language) ? language : undefined;
}
