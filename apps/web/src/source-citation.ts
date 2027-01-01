import type { LibrarySource } from "@research-video/contracts";

export function sourceCitationParts(
  source: LibrarySource,
  { includeAllFields = false } = {},
) {
  const { bibliography, details } = source;
  const title = bibliography.title?.value;
  const article = "subtype" in details && details.subtype === "print_article";
  return [
    bibliography.authors?.value.join(", "),
    article && title ? `“${title}”` : title,
    article || includeAllFields ? bibliography.publication?.value : undefined,
    !article || includeAllFields ? bibliography.publisher?.value : undefined,
    bibliography.date?.value,
    article || includeAllFields ? bibliography.url?.value : undefined,
  ].filter((part): part is string => Boolean(part?.trim()));
}
