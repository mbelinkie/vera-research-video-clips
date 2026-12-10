/**
 * The counts on Research row 2 (RS-DF-10, #253): Sources is the number of
 * sources the Sources list shows (hidden ones excluded, as the list does), and
 * Library is the number of logged items. Both are read from the project, a
 * page of 100 at a time; nothing is estimated.
 */
import {
  listItems,
  listSources,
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
  const page = (offset: number) =>
    new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  const [sources, library] = await Promise.all([
    countPages(async (offset) => {
      const query = page(offset);
      query.set("sort", "recent");
      query.set("hidden", "exclude");
      return (await listSources(request, projectId, query, signal)).length;
    }),
    countPages(
      async (offset) =>
        (await listItems(request, projectId, page(offset), signal)).length,
    ),
  ]);
  return { sources, library };
}
