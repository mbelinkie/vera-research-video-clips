// Project settings' count of each keyword. The Sources list has its own reader.
import {
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsQuerySchema,
  type SourceKeywordHitsQuery,
} from "@research-video/contracts";
import { z } from "zod";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  verifySource,
  withLoggedCounts,
  type ResearchRequest,
} from "./research-library-data.ts";

/** POST is a read here: verify exact query/project and honor abort even on native IPC. */
export async function readSourceKeywordHits(
  request: ResearchRequest,
  projectId: string,
  query: SourceKeywordHitsQuery,
  signal: AbortSignal,
) {
  const expected = SourceKeywordHitsQuerySchema.parse(query);
  signal.throwIfAborted();
  let page;
  try {
    page = await readResearch(
      request,
      `${projectPath(projectId)}/sources/keyword-hits`,
      SourceKeywordHitsPageSchema,
      { ...jsonWrite("POST", expected), signal },
    );
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new ResearchScopeError("Invalid Sources keyword response.");
    throw error;
  }
  signal.throwIfAborted();
  if (
    page.projectId !== projectId ||
    JSON.stringify(page.query) !== JSON.stringify(expected)
  )
    throw new ResearchScopeError(
      "Sources keyword response does not match the current view.",
    );
  return {
    ...page,
    rows: page.rows.map(({ source, hits }) => ({
      source: withLoggedCounts(verifySource(source, projectId)),
      hits,
    })),
  };
}
