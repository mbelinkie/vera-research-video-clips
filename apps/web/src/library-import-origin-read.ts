import { useMemo } from "react";
import type { LibraryEntry } from "@research-video/contracts";
import {
  readImportOrigin,
  type ResearchRequest,
} from "./research-library-data.ts";
import { useResearchRead } from "./research-refresh.ts";

/** Scope includes the current project admission/visit and role. An explicit
 * refresh retires the successful receipt before the new request starts.
 * Background polling uses the ordinary bounded read cadence. */
export function useLibraryImportOrigin(
  request: ResearchRequest,
  projectId: string,
  item: LibraryEntry | undefined,
  scope: object,
  enabled: boolean,
  refresh: number,
) {
  const imported =
    item && item.kind !== "page" && item.importProvenance ? item : undefined;
  const load = useMemo(
    () => (signal: AbortSignal) => {
      if (!imported) throw new Error("No selected import.");
      return readImportOrigin(request, projectId, imported, signal);
    },
    [request, projectId, imported, scope, enabled, refresh],
  );
  const result = useResearchRead(load, enabled && !!imported, 0, true);
  return result.error ? undefined : result.data;
}
