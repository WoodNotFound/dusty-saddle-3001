/**
 * Characters in code that nobody sees, or that show it in another order than it runs in.
 * Whoever reviews it would read something else than what is there.
 */

const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cc}\p{Zl}\p{Zp}\ufff9-\ufffb]/u;

const scripts = (names: string) =>
  names
    .split(" ")
    .map((name) => `\\p{Script=${name}}`)
    .join("");
/** Those in which U+200C and U+200D say how the letters beside them join. */
const JOINING = scripts(
  "Arabic Syriac Mongolian Devanagari Bengali Gurmukhi Gujarati Oriya Tamil Telugu Kannada Malayalam Sinhala Khmer Myanmar",
);
const RIGHT_TO_LEFT = scripts("Hebrew Arabic Syriac Thaana");

/** What an editor or a keyboard puts there, and what shows as it is written. */
const FINE = [
  /^\ufeff/g,
  /\r(?=\n)/g,
  /[\t\n]/g,
  // An emoji, and one that is made of several. A digit has a frame around it.
  /(?<=[0-9#*])\ufe0f(?=\u20e3)/g,
  /(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f]/gu,
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic})/gu,
  // The flags of England, Scotland and Wales. Any other word in tags has no picture.
  ...["gbeng", "gbsct", "gbwls"].map((name) => {
    const tags = [...name].map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0)));
    return new RegExp(`(?<=\\u{1f3f4})${tags.join("")}\\u{e007f}`, "gu");
  }),
  // Between two letters.
  new RegExp(`(?<=[${JOINING}])[\\u200c\\u200d](?=[${JOINING}])`, "gu"),
  // At the end of a word it may be another name in the code, which looks the same. No name
  // comes right after a quote or another word of such letters, or right before them.
  // Such a word is read once from its start: looking back from each joiner would take the
  // square of its length.
  new RegExp(`(?<=["'\`]|// {0,8}|[${JOINING}،؛؟] {1,8})(?:[${JOINING}]+[\\u200c\\u200d])+`, "gu"),
  new RegExp(`(?<=[${JOINING}])[\\u200c\\u200d](?=["'،؛؟]| {1,8}[${JOINING}])`, "gu"),
  // Such a sentence, with what ends it.
  new RegExp(`(?<=[${RIGHT_TO_LEFT}][!?.,:;)،؛؟]{0,3})\\u200f`, "gu"),
];

/** Not our tools in the community's repository: a bundle has them, and the rules compare it. */
const isCode = (file: string) =>
  /\.(?:[cm]?[jt]sx?|html)$/i.test(file) && !file.startsWith("release/");

/** The first one, with its line. */
export function hiddenProblem(file: string, text: string): string | undefined {
  if (!isCode(file) || !HIDDEN.test(text)) return undefined;
  const fine = new Set<number>();
  for (const pattern of FINE)
    for (const { 0: found, index } of text.matchAll(pattern))
      for (let at = 0; at < found.length; at++) fine.add(index + at);
  for (const { 0: found, index } of text.matchAll(new RegExp(HIDDEN, "gu"))) {
    if (fine.has(index)) continue;
    const line = text.slice(0, index).split("\n").length;
    const code = found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `line ${line} has U+${code}, which nobody sees: write it as an escape, or take it out`;
  }
  return undefined;
}
