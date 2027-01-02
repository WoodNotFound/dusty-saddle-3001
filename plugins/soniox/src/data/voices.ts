import { VOICE_KINDS, type Voice } from "@phi-ai/athena-plugin-sdk/model-provider";

// The vendor's speakers for calls that are the nearest to Athena's kinds, one
// of each for an accent. Every speaker can speak every language, but sounds
// native in one, and that is the one named here (2027-01-01):
// https://docs.soniox.com/omnio/voices
// https://docs.soniox.com/tts/concepts/voices

/** One name for each of `VOICE_KINDS`; empty where there is none. */
type Speakers = [language: string, accent: string | undefined, names: string[]];

/** Americans first: they are taken for a language without speakers of its own. */
const SPEAKERS: Speakers[] = [
  ["en", "en-US", ["Brooke", "Juliet", "Hazel", "Reid", "Shane", "Logan"]],
  ["en", "en-GB", ["Poppy", "Victoria", "Imogen", "Sebastian", "Freddie", "Oliver"]],
  ["zh", undefined, ["Meilin", "", "", "Haoran", "Zihan", "Wei"]],
  ["ja", undefined, ["Aoi", "Sakura", "Rina", "Kenji", "Haruto", "Sota"]],
  ["ko", undefined, ["Jiwoo", "Mina", "Mina", "Minjun", "Hyunwoo", "Seojun"]],
  ["de", undefined, ["Lena", "Annika", "Marlene", "Tobias", "Stefan", "Jonas"]],
  ["fr", undefined, ["Elodie", "Camille", "Celine", "Baptiste", "Julien", "Mathieu"]],
  ["es", undefined, ["Camila", "Lucia", "Paulina", "Rafael", "Alonso", "Damian"]],
  ["pt", undefined, ["Larissa", "Juliana", "Bianca", "Vinicius", "Thiago", "Leandro"]],
];

export const CALL_VOICES: readonly Voice[] = SPEAKERS.flatMap(([language, accent, names]) =>
  [...new Set(names.filter(Boolean))].map((name): Voice => {
    const kinds = VOICE_KINDS.filter((_, at) => names[at] === name);
    return {
      id: name,
      name,
      gender: kinds[0]!.startsWith("female") ? "female" : "male",
      languages: [language],
      ...(accent && { accent }),
      kinds,
    };
  }),
);
