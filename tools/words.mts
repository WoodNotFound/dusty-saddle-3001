/** What strangers wrote, so that it can be said: none of it may begin a line of a log. */
import { stripVTControlCharacters } from "node:util";

/** A name or a word. */
export const shown = (text: string): string =>
  /[\p{C}\ufffd]/u.test(text) ? JSON.stringify(text) : text;

/**
 * A message of the tools that may have such words in it. A workflow takes a line that
 * begins with `::`, and `##[` anywhere, for a command.
 */
export const harmless = (text: string): string =>
  text
    // U+0085 is a space to .NET alone.
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n")
    .replace(/^[^\S\n]*(?=::)/gm, "| ")
    .replaceAll("##[", "## [");

/**
 * What a command says when it ends with an error. We raise one with all that has to be
 * known. What the language raises is a mistake in the code, or an answer nobody expected.
 */
export function whyIn(error: unknown): string {
  if (!(error instanceof Error)) return harmless(String(error));
  const isOurs = !/^(?:Eval|Range|Reference|Syntax|Type)Error$/.test(error.name);
  return harmless(isOurs ? error.message : (error.stack ?? String(error)));
}

/** What a program printed. */
export const quoted = (text: string): string =>
  stripVTControlCharacters(text)
    .split(/[\r\n]+/)
    .filter((line) => line.trim())
    .map((line) => `  | ${line.replaceAll("##[", "## [").replace(/[^\P{C}\t]/gu, "?")}`)
    .join("\n");
