/**
 * Whether a person would take one name for the other. Both are brought to one form: full
 * width, accents, strokes, capitals, spaces and punctuation do not count, and letters that
 * look alike are the same one.
 */

/** Each Greek or Cyrillic letter, and the Latin one it looks like. */
const LOOK_ALIKE = pairs(
  // Greek capitals, whose small letters look different.
  ["ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ", "abezhikmnoptyx"],
  ["αγεικνορτυχωϲϳ", "ayeikvoptuxwcj"],
  ["авсԁеһніјкӏмпорԛгѕтуүѵԝхзб", "abcdehhijklmnopqrstyyvwx36"],
  // The digits.
  ["015|", "olsl"],
);

function pairs(...lines: [from: string, to: string][]): ReadonlyMap<string, string> {
  return new Map(lines.flatMap(([from, to]) => [...from].map((letter, at) => [letter, to[at]!])));
}

/** The letters of the alphabet, and the one that Unicode has next. */
const ALPHABET = [..."abcdefghijklmnopqrstuvwxyzʒ"];
/** The order of Unicode, and not that of a language: a Swede has ø after the z. */
const ORDER = new Intl.Collator("en");

/**
 * The letter of the alphabet that a small letter of Latin is a kind of: a small capital, or
 * one with a stroke or a hook. Unicode does not say it as such, but sorts it right after it.
 */
function plainOf(letter: string): string {
  if (letter <= "\u007f" || !/\p{Script=Latin}/u.test(letter)) return letter;
  const plain = ALPHABET.findLast((one) => ORDER.compare(one, letter) <= 0);
  return !plain || plain === "ʒ" ? letter : plain;
}

const like = (letter: string): string => LOOK_ALIKE.get(letter) ?? letter;

/** The one form of a name. Empty when it has neither a letter nor a digit. */
function lookOf(name: string): string {
  // Before the capitals go: a Greek Η is like an H, and η is not like an h.
  const small = [...name.normalize("NFKD")].map(like).join("").toLowerCase();
  return (
    [...small]
      .map((letter) => like(plainOf(letter)))
      .join("")
      .replace(/[^\p{L}\p{N}]|\p{Default_Ignorable_Code_Point}/gu, "")
      // A capital I, a small l and a 1.
      .replaceAll("i", "l")
      .replaceAll("rn", "m")
      .replaceAll("vv", "w")
  );
}

/** A letter of a script that nobody writes in one word with Latin, as they do with Chinese. */
const FOREIGN = new RegExp(
  `(?!${["Latin", "Han", "Hiragana", "Katakana", "Hangul", "Bopomofo", "Common", "Inherited"]
    .map((script) => `\\p{Script=${script}}`)
    .join("|")})\\p{L}`,
  "u",
);

/** Whether a word has letters of Latin and of such a script. Most of what looks alike does. */
export const mixesScripts = (name: string): boolean =>
  name
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .some((word) => /\p{Script=Latin}/u.test(word) && FOREIGN.test(word));

export function isSame(one: string, other: string): boolean {
  const look = lookOf(one);
  return look !== "" && look === lookOf(other);
}

/** Not the same, and still worth a second look: one has the other in it, or a letter differs. */
export function isClose(one: string, other: string): boolean {
  const [short, long] = [lookOf(one), lookOf(other)].sort((a, b) => a.length - b.length) as [
    string,
    string,
  ];
  // Two letters are a whole word only where a letter is one.
  if (short.length < (/[a-z]/.test(short) ? 3 : 2)) return false;
  return long.includes(short) || distance(short, long) <= (short.length < 8 ? 1 : 2);
}

/** How many letters to add, take away, change or swap with the next one. */
function distance(one: string, other: string): number {
  // More than anybody asks for.
  if (Math.abs(one.length - other.length) > 2) return Infinity;
  let [before, row]: [number[], number[]] = [
    [],
    Array.from({ length: other.length + 1 }, (_, i) => i),
  ];
  for (let i = 1; i <= one.length; i++) {
    const next = [i];
    for (let j = 1; j <= other.length; j++) {
      const change = one[i - 1] === other[j - 1] ? 0 : 1;
      let least = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + change);
      if (one[i - 1] === other[j - 2] && one[i - 2] === other[j - 1])
        least = Math.min(least, before[j - 2]! + 1);
      next.push(least);
    }
    [before, row] = [row, next];
  }
  return row.at(-1)!;
}
