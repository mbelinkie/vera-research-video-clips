/**
 * The counts on Research row 2 (RS-DF-10, #253): Sources is the number of
 * sources the Sources list shows (hidden ones excluded, as the list does), and
 * Library is the number of logged items. Both are the
 * server's exact totals; nothing is estimated.
 */
import {
  readItemCount,
  readSourceCounts,
  type ResearchRequest,
} from "./research-library-data.ts";

const PAGE = 100;

/** Adds up page lengths until a page comes back short. */
export async function countPages(
  readPage: (offset: number) => Promise<number>,
) {
  let total = 0;
  for (let offset = 0; ; offset += PAGE) {
    const length = await readPage(offset);
    total += length;
    if (length < PAGE) return total;
  }
}

export async function researchTabCounts(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  // Exact whole-project totals from the server: no page-by-page item scan.
  const [sources, library] = await Promise.all([
    readSourceCounts(request, projectId, signal),
    readItemCount(request, projectId, signal),
  ]);
  return { sources: sources.visible, library: library.total };
}
