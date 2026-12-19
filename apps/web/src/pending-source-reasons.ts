import type { ResearchRequest } from "./research-library-data.ts";
import type { PendingSourceReason } from "./source-reason.ts";

/** Refused Add notes are local to one mounted request and project. */
type PendingReasons = {
  request: ResearchRequest;
  projectId: string;
  notes: ReadonlyMap<string, PendingSourceReason>;
};

function matches(
  current: PendingReasons | undefined,
  request: ResearchRequest,
  projectId: string,
): current is PendingReasons {
  return current?.request === request && current.projectId === projectId;
}

export function scopePendingReasons(
  current: PendingReasons | undefined,
  request: ResearchRequest,
  projectId: string,
): PendingReasons {
  return matches(current, request, projectId)
    ? current
    : { request, projectId, notes: new Map() };
}

export function rememberPendingReason(
  current: PendingReasons,
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  note: PendingSourceReason,
): PendingReasons {
  if (!matches(current, request, projectId)) return current;
  return { ...current, notes: new Map(current.notes).set(sourceId, note) };
}

export function pendingReasonFor(
  current: PendingReasons,
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
): PendingSourceReason | undefined {
  return matches(current, request, projectId)
    ? current.notes.get(sourceId)
    : undefined;
}

export function resolvePendingReason(
  current: PendingReasons,
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
): PendingReasons {
  if (!matches(current, request, projectId) || !current.notes.has(sourceId))
    return current;
  const notes = new Map(current.notes);
  notes.delete(sourceId);
  return { ...current, notes };
}
