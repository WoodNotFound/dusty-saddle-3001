/** What strangers wrote, so that it can be said: none of it may begin a line of a log. */
import { stripVTControlCharacters } from "node:util";

/** A name or a word. */
export const shown = (text: string): string =>
  /[\p{C}\ufffd]/u.test(text) ? JSON.stringify(text) : text;

/** What a program printed. A workflow takes a line that begins with `::` for a command. */
export const quoted = (text: string): string =>
  stripVTControlCharacters(text)
    .split(/[\r\n]+/)
    .filter((line) => line.trim())
    .map((line) => `  | ${line.replaceAll("##[", "## [").replace(/[^\P{C}\t]/gu, "?")}`)
    .join("\n");
