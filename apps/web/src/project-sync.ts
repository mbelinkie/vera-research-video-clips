import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { useResearchRead } from "./research-refresh.ts";
import { researchTabCounts } from "./research-tab-counts.ts";

/** What the header says about the open project's reads (#819). */
export type ProjectSync = "synced" | "failed";

/** One dropped read is common on a busy network; two in a row are not. */
const failedReadsInARow = 2;

/**
 * Follows one repeated read and reports whether the project is still being
 * read. VERA answering "no" (401, 403, 404) means it was reached, and that
 * refusal has its own message, so it ends a run of failures.
 */
export function watchReads<T>(
  read: (signal: AbortSignal) => Promise<T>,
  report: (sync: ProjectSync) => void,
) {
  let failures = 0;
  const reached = () => {
    failures = 0;
    report("synced");
  };
  return async (signal: AbortSignal) => {
    try {
      const data = await read(signal);
      if (!signal.aborted) reached();
      return data;
    } catch (error) {
      if (!signal.aborted) {
        if (
          error instanceof ResearchRequestError &&
          [401, 403, 404].includes(error.status)
        )
          reached();
        else if (++failures >= failedReadsInARow) report("failed");
      }
      throw error;
    }
  };
}

type Counts = Awaited<ReturnType<typeof researchTabCounts>>;

/**
 * The header's two counts, read every few seconds while a project is open.
 * They are the one read every screen has, so they also tell the header whether
 * VERA can be reached.
 */
export function useProjectCounts({
  request,
  projectId,
  enabled,
  refresh,
  onCounts,
  onSync,
}: {
  request: ResearchRequest;
  projectId: string;
  enabled: boolean;
  /** A new number asks again at once. */
  refresh: number;
  onCounts?: ((counts: Counts) => void) | undefined;
  onSync?: ((sync: ProjectSync) => void) | undefined;
}) {
  // The callbacks may change on every render.
  const report = useRef({ onCounts, onSync });
  report.current = { onCounts, onSync };
  const sync = useCallback(
    (state: ProjectSync) => report.current.onSync?.(state),
    [],
  );
  const load = useMemo(
    () =>
      watchReads(
        (signal) => researchTabCounts(request, projectId, signal),
        sync,
      ),
    [projectId, request, sync],
  );
  const counts = useResearchRead(load, enabled, refresh, true).data;
  // Report each new read once.
  useEffect(() => {
    if (counts) report.current.onCounts?.(counts);
  }, [counts]);
}
