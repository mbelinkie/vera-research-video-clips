import {
  SavedPageQuoteSchema,
  SavedPageSchema,
} from "@research-video/contracts";
import {
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

/** The newest save of a source that has words, if any. */
export async function readPageWithWords(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  signal: AbortSignal,
) {
  const pages = await readResearch(
    request,
    `${projectPath(projectId)}/sources/${encodeURIComponent(sourceId)}/saved-pages`,
    SavedPageSchema.array(),
    { signal },
  );
  if (
    pages.some(
      (page) => page.projectId !== projectId || page.sourceId !== sourceId,
    )
  )
    throw new ResearchScopeError("Saved page does not belong to this source.");
  return pages.find((page) => page.words.count > 0) ?? null;
}

/** Which words a quote covers, or null for a quote made any other way. */
export async function readQuoteWords(
  request: ResearchRequest,
  projectId: string,
  itemId: string,
  signal: AbortSignal,
) {
  const words = await readResearch(
    request,
    `${projectPath(projectId)}/saved-page-quotes/${encodeURIComponent(itemId)}`,
    SavedPageQuoteSchema.nullable(),
    { signal },
  );
  if (words && words.itemId !== itemId)
    throw new ResearchScopeError("These words belong to another quote.");
  return words;
}
