export type LocalizedText = Record<string, string>;

/** The text in `language`, else its primary language, English, or any. */
export function localizedText(text: LocalizedText, language: string): string {
  for (const key of [language, language.split(/[-_]/)[0]!, "en"])
    if (Object.hasOwn(text, key)) return text[key]!;
  return Object.values(text)[0] ?? "";
}
