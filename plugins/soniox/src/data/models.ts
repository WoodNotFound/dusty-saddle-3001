// Interaction models and voice IDs, independent of the vendor's STT and TTS catalogs.
// https://docs.soniox.com/api-reference/interactions/get_interaction_models
export const OMNIO = "omnio-v1";

const voices: Record<string, string> = {
  "female-bright": "Meilin",
  "female-soft": "Juliet",
  "male-calm": "Haoran",
  "male-bright": "Zihan",
  "female-warm": "Hazel",
  "male-deep": "Wei",
  "female-british": "Poppy",
  "male-british": "Freddie",
  "female-american": "Brooke",
  "male-american": "Reid",
  "male-american-soft": "Shane",
  "female-british-refined": "Victoria",
  "male-british-deep": "Sebastian",
  "male-deep-american": "Logan",
  "female-warm-british": "Imogen",
  "male-deep-british": "Oliver",
};
const kinds = [
  "female-bright",
  "female-soft",
  "male-calm",
  "male-bright",
  "female-warm",
  "male-deep",
];
const groups = {
  ja: ["Aoi", "Sakura", "Kenji", "Haruto", "Rina", "Sota"],
  ko: ["Jiwoo", "Mina", "Minjun", "Hyunwoo", "", "Seojun"],
  de: ["Lena", "Annika", "Tobias", "Stefan", "Marlene", "Jonas"],
  fr: ["Elodie", "Camille", "Baptiste", "Julien", "Celine", "Mathieu"],
  es: ["Camila", "Lucia", "Rafael", "Alonso", "Paulina", "Damian"],
  pt: ["Larissa", "Juliana", "Vinicius", "Thiago", "Bianca", "Leandro"],
};
for (const [accent, speakers] of Object.entries(groups))
  speakers.forEach((name, index) => {
    if (name) voices[kinds[index] + "-" + accent] = name;
  });

export function voiceFor(id: string) {
  return Object.hasOwn(voices, id) ? voices[id] : undefined;
}
