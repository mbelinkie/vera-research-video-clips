import { useEffect, useMemo, useRef, useState } from "react";
import type { LibrarySource } from "@research-video/contracts";
import {
  getResearchSource,
  listSources,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  researchReadFailure,
  startResearchRead,
  type ResearchReadState,
} from "./research-refresh.ts";

type SourceRef = { sourceId: string; kind?: string };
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
 * One view owns the distinct sources of its page plus the selected detail.
 * A missing source clears its own data without discarding its siblings.
 * startResearchRead owns polling, cancellation and non-overlapping refresh.
 */
export function startLibrarySourceReads(
  request: ResearchRequest,
  projectId: string,
  ids: readonly string[],
  publish: (id: string, state: SourceRead) => void,
  env: Parameters<typeof startResearchRead>[4],
) {
  const readers = new Map<string, ReturnType<typeof startResearchRead>>();
  let supportsIds = true;
  const states = new Map<string, SourceRead>();
  function update(id: string, state: SourceRead) {
    states.set(id, state);
    publish(id, state);
  }
  function failed(id: string, error: unknown) {
    update(id, researchReadFailure(states.get(id) ?? {}, error));
  }
  function start(key: string, group: string[]) {
    readers.set(
      key,
      startResearchRead(
        async (signal) => {
          // Let StrictMode dispose its throwaway mount before dispatch.
          await Promise.resolve();
          signal.throwIfAborted();
          if (group.length === 1)
            return [
              await getResearchSource(request, projectId, group[0]!, signal),
            ];
          const rows = await listSources(
            request,
            projectId,
            new URLSearchParams({ ids: group.join(",") }),
            signal,
          );
          if (
            new Set(rows.map((row) => row.id)).size !== rows.length ||
            rows.some((row) => !group.includes(row.id))
          )
            throw new ResearchScopeError("Invalid Library source page.");
          return rows;
        },
        true,
        (rows) => {
          const current = new Map(rows.map((row) => [row.id, row]));
          for (const id of group) {
            const data = current.get(id);
            if (data) update(id, { data, loaded: true });
            else
              failed(id, new ResearchScopeError("Library source not found."));
          }
        },
        (error) => {
          // Pre-batch APIs reject the sole query parameter, ids. Replace
          // only this live group, keeping independent thumbnail reads intact.
          if (
            group.length > 1 &&
            error instanceof ResearchRequestError &&
            error.status === 400
          ) {
            supportsIds = false;
            readers.get(key)?.stop();
            readers.delete(key);
            for (const id of group) start(id, [id]);
            return;
          }
          group.forEach((id) => failed(id, error));
        },
        env,
      ),
    );
  }
  function setIds(
    next: readonly string[],
    independent: readonly string[] = [],
  ) {
    const wanted = new Set(next);
    for (const id of states.keys()) if (!wanted.has(id)) states.delete(id);
    // The exact source read gates each thumbnail. Allow those to settle
    // independently (#1052), even when the same source also has text rows.
    const distinct = [...wanted].sort();
    const batch = distinct.filter((id) => !independent.includes(id));
    const groups =
      supportsIds && batch.length > 2
        ? [
            batch,
            ...distinct
              .filter((id) => independent.includes(id))
              .map((id) => [id]),
          ]
        : distinct.map((id) => [id]);
    const keys = new Map(groups.map((group) => [group.join(","), group]));
    for (const [key, reader] of readers) {
      if (!keys.has(key)) {
        reader.stop();
        readers.delete(key);
      }
    }
    for (const [key, group] of keys) if (!readers.has(key)) start(key, group);
  }
  setIds(ids);
  return {
    setIds,
    refresh: () => readers.forEach((reader) => reader.refresh()),
    stop() {
      readers.forEach((reader) => reader.stop());
      readers.clear();
      states.clear();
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
  const thumbnail = (row: SourceRef) =>
    row.kind === "still" || row.kind === "clip";
  const independentKey = JSON.stringify(
    librarySourceIds(
      rows?.filter(thumbnail),
      detail && thumbnail(detail) ? detail : undefined,
    ),
  );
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
    reader.current?.setIds(ids, JSON.parse(independentKey) as string[]);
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
  }, [enabled, scope, ids, independentKey]);
  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    reader.current?.refresh();
  }, [refresh]);
  return enabled && result?.scope === scope ? result.reads : undefined;
}
