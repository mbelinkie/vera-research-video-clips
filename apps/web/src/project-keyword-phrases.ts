import {
  keywordPhraseAppliesTo,
  normalizeProjectKeywordPhrase,
} from "@research-video/contracts";

/** A word or phrase to mark, and the language it is set to ("mul" for any). */
export type ProjectKeywordPhrase = { phrase: string; language: string };

/**
 * What to mark in a text of one language, by the same rule as the match
 * counts, without listing one phrase twice. A saved web page records no
 * language, so only "Any language" phrases, which include every keyword
 * itself, are marked there.
 */
export function keywordPhrasesFor(
  phrases: readonly ProjectKeywordPhrase[],
  language: string | undefined,
): readonly string[] {
  const shown = new Map<string, string>();
  for (const entry of phrases) {
    if (!keywordPhraseAppliesTo(entry.language, language)) continue;
    const key = normalizeProjectKeywordPhrase(entry.phrase);
    if (!shown.has(key)) shown.set(key, entry.phrase);
  }
  return [...shown.values()];
}
