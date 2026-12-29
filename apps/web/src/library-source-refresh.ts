import { useEffect, useMemo, useRef, useState } from "react";
import type { LibrarySource } from "@research-video/contracts";
import {
  getResearchSource,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  researchReadFailure,
  startResearchRead,
  type ResearchReadState,
} from "./research-refresh.ts";

type SourceRef = { sourceId: string };
type SourceRead = ResearchReadState<LibrarySource>;
type SourceReads = ReadonlyMap<string, SourceRead>;

export function librarySourceIds(
  rows: readonly SourceRef[] | undefined,
  detail: SourceRef | undefined,
): string[] {
  const ids = new Set((rows ?? []).map((row) => row.sourceId));
  if (detail) ids.add(detail.sourceId);
  return [...ids].sort();
}

/**
 * A single view owns the distinct source readers. Each settles independently:
 * a slow sibling must not delay clearing an authoritative source refusal.
 * startResearchRead owns polling, cancellation and non-overlapping refresh.
 */
export function startLibrarySourceReads(
  request: ResearchRequest,
  projectId: string,
  ids: readonly string[],
  publish: (id: string, state: SourceRead) => void,
  env: Parameters<typeof startResearchRead>[4],
) {
  const readers = new Map<
    string,
    ReturnType<typeof startResearchRead<LibrarySource>>
  >();
  function start(id: string) {
    let state: SourceRead = {};
    readers.set(
      id,
      startResearchRead(
        async (signal) => {
          // Let StrictMode dispose its throwaway mount before dispatch.
          await Promise.resolve();
          signal.throwIfAborted();
          return getResearchSource(request, projectId, id, signal);
        },
        true,
        (data) => {
          state = { data, loaded: true };
          publish(id, state);
        },
        (error) => {
          state = researchReadFailure(state, error);
          publish(id, state);
        },
        env,
      ),
    );
  }
  function setIds(next: readonly string[]) {
    const wanted = new Set(next);
    for (const [id, reader] of readers) {
      if (!wanted.has(id)) {
        reader.stop();
        readers.delete(id);
      }
    }
    for (const id of wanted) if (!readers.has(id)) start(id);
  }
  setIds(ids);
  return {
    setIds,
    refresh: () => readers.forEach((reader) => reader.refresh()),
    stop() {
      readers.forEach((reader) => reader.stop());
      readers.clear();
    },
  };
}

/** A bounded, view-scoped map; never expose the previous scope during render. */
export function useLibrarySourceReads(
  request: ResearchRequest,
  projectId: string,
  visitScope: object,
  enabled: boolean,
  rows: readonly SourceRef[] | undefined,
  detail: SourceRef | undefined,
  refresh: number,
): SourceReads | undefined {
  const idsKey = JSON.stringify(enabled ? librarySourceIds(rows, detail) : []);
  const ids = useMemo(() => JSON.parse(idsKey) as string[], [idsKey]);
  const scope = useMemo(
    () => ({ request, projectId }),
    [request, projectId, visitScope, enabled],
  );
  const [result, setResult] = useState<{
    scope: typeof scope;
    reads: SourceReads;
  }>();
  const reader = useRef<ReturnType<typeof startLibrarySourceReads> | undefined>(
    undefined,
  );
  const lastRefresh = useRef(refresh);
  useEffect(() => {
    lastRefresh.current = refresh;
    if (!enabled) {
      setResult(undefined);
      return;
    }
    const active = startLibrarySourceReads(
      scope.request,
      scope.projectId,
      [],
      (id, state) =>
        setResult((previous) => ({
          scope,
          reads: new Map([
            ...(previous?.scope === scope ? previous.reads : []),
            [id, state],
          ]),
        })),
      { document, window, now: () => performance.now() },
    );
    reader.current = active;
    return () => {
      active.stop();
      if (reader.current === active) reader.current = undefined;
    };
  }, [enabled, scope]);
  useEffect(() => {
    if (!enabled) return;
    reader.current?.setIds(ids);
    // Drop removed sources but keep still-visible ones, particularly a detail
    // that remains open while the surrounding page changes.
    setResult((previous) => {
      if (previous?.scope !== scope) return previous;
      const wanted = new Set(ids);
      if ([...previous.reads.keys()].every((id) => wanted.has(id)))
        return previous;
      return {
        scope,
        reads: new Map([...previous.reads].filter(([id]) => wanted.has(id))),
      };
    });
  }, [enabled, scope, ids]);
  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    reader.current?.refresh();
  }, [refresh]);
  return enabled && result?.scope === scope ? result.reads : undefined;
}
