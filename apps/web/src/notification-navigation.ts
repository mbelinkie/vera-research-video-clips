import {
  ClipCommentSchema,
  LibraryItemSchema,
  NotificationFeedPageSchema,
  NotificationFeedQuerySchema,
  type DesktopNotificationNavigationTarget,
} from "@research-video/contracts";
import {
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

export type ClipNotificationTarget = Extract<
  DesktopNotificationNavigationTarget,
  { kind: "logged_export" | "mention" }
>;

export type NotificationNavigationResolution =
  | { state: "ready"; destination: "videos" | "clips"; projectId: string }
  | { state: "local_status"; requestId: string }
  | { state: "project_unavailable" };

export function resolveNotificationNavigation(
  target: DesktopNotificationNavigationTarget,
  authorizedProjectIds: ReadonlySet<string>,
): NotificationNavigationResolution {
  if (target.kind === "local_export") {
    return { state: "local_status", requestId: target.requestId };
  }
  if (!authorizedProjectIds.has(target.projectId)) {
    return { state: "project_unavailable" };
  }
  return {
    state: "ready",
    destination: target.kind === "transcription" ? "videos" : "clips",
    projectId: target.projectId,
  };
}

/** A native notification is a hint, never a Library record or access grant. */
export async function readNotificationClip(
  request: ResearchRequest,
  projectId: string,
  target: ClipNotificationTarget,
  signal: AbortSignal,
) {
  const unavailable = () =>
    new ResearchScopeError("The notification target is no longer available.");
  if (target.projectId !== projectId) throw unavailable();
  const prefix = projectPath(projectId);
  const clipId = encodeURIComponent(target.clipId);
  const item = await readResearch(
    request,
    `${prefix}/items/${clipId}`,
    LibraryItemSchema,
    { signal },
  );
  if (
    item.projectId !== projectId ||
    item.id !== target.clipId ||
    item.kind !== "clip"
  )
    throw unavailable();
  if (target.kind === "logged_export") return { item };
  const comment = await readResearch(
    request,
    `${prefix}/clips/${clipId}/comments/${encodeURIComponent(target.commentId)}`,
    ClipCommentSchema,
    { signal },
  );
  if (
    comment.projectId !== projectId ||
    comment.clipId !== item.id ||
    comment.id !== target.commentId ||
    comment.status !== "active" ||
    (target.sourceTimeMs !== undefined &&
      comment.sourceTimeMs !== target.sourceTimeMs)
  )
    throw unavailable();
  return { item, comment };
}

/** The desktop bridge supplies its current broker account scope to the local
 * notification feed. Never read the unscoped machine-wide export queue.
 * Receipts are historical terminal notices, not live job state. */
export async function readLocalExportNotification(
  request: ResearchRequest,
  requestId: string,
  signal: AbortSignal,
) {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // A very old or missing receipt is an explicit refusal, not an unbounded scan.
  for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) query.set("cursor", cursor);
    const page = await readResearch(
      request,
      `/api/notifications?${query}`,
      NotificationFeedPageSchema,
      { signal },
      "local",
    );
    const exact = page.events.find(
      (event) =>
        event.kind === "local_export_terminal" &&
        event.navigation.requestId === requestId,
    );
    if (exact?.kind === "local_export_terminal")
      return { status: exact.status, createdAt: exact.createdAt };
    if (!page.nextCursor || cursors.has(page.nextCursor)) break;
    if (
      !NotificationFeedQuerySchema.safeParse({ cursor: page.nextCursor })
        .success
    )
      break;
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new ResearchScopeError(
    "The local export notification is no longer available for this account.",
  );
}
