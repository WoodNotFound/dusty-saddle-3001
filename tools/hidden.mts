/**
 * Characters in code that nobody sees, or that show it in another order than it runs in.
 * Whoever reviews it would read something else than what is there.
 */

const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cc}\p{Zl}\p{Zp}\ufff9-\ufffb]/u;

/** What an editor or a keyboard puts there, and what shows as it is written. */
const FINE = [
  /^\ufeff/,
  /\r(?=\n)/g,
  /[\t\n]/g,
  // An emoji, and one that is made of several. A digit has a frame around it.
  /(?<=[0-9#*])\ufe0f(?=\u20e3)/g,
  /(?<=(?!\p{L})\p{Extended_Pictographic})[\ufe0e\ufe0f]/gu,
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic})/gu,
];

/** The scripts in which these two say how the letters beside them join. */
const JOINING =
  "Arabic Syriac Mongolian Devanagari Bengali Gurmukhi Gujarati Oriya Tamil Telugu Kannada Malayalam Sinhala Khmer Myanmar"
    .split(" ")
    .map((script) => `\\p{Script=${script}}`)
    .join("");
const JOINERS = new RegExp(`(?<=[${JOINING}])[\\u200c\\u200d](?=[${JOINING}])`, "gu");

/** Not our tools in the community's repository: a bundle has them, and the rules compare it. */
const isCode = (file: string) =>
  /\.(?:[cm]?[jt]sx?|html)$/i.test(file) && !file.startsWith("release/");

/** The first one, with its line. */
export function hiddenProblem(file: string, text: string): string | undefined {
  if (!isCode(file) || !HIDDEN.test(text)) return undefined;
  // Each stands for itself while it is looked at what is beside it, and the lines stay.
  const fine = new Set(
    [...FINE, JOINERS].flatMap((pattern) =>
      pattern.global
        ? [...text.matchAll(pattern)].map(({ index }) => index)
        : pattern.test(text)
          ? [0]
          : [],
    ),
  );
  for (const { 0: found, index } of text.matchAll(new RegExp(HIDDEN, "gu"))) {
    if (fine.has(index)) continue;
    const line = text.slice(0, index).split("\n").length;
    const code = found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `line ${line} has U+${code}, which nobody sees: write it as an escape, or take it out`;
  }
  return undefined;
}
