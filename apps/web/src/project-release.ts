import {
  ProjectReleaseReceiptSchema,
  ProjectSummarySchema,
  ReleaseVideoSchema,
  SourceSearchResponseSchema,
  type ProjectRelease,
  type ProjectReleaseCommand,
  type ProjectRole,
  type ProjectSummary,
} from "@research-video/contracts";
import { looksLikeReleaseLink } from "@research-video/providers";
import type { ProjectAsk } from "./project-closure.ts";

export type ReleaseMenuAction =
  | "mark"
  | "open-video"
  | "change-video"
  | "add-video"
  | "undo"
  | "archive"
  | "delete";
export function releaseMenuActions(
  role: ProjectRole,
  release: ProjectRelease | undefined,
  archived = false,
): ReleaseMenuAction[] {
  const producer = role === "owner" || role === "administrator";
  const actions: ReleaseMenuAction[] = [];
  if (release?.video) actions.push("open-video");
  if (producer && !archived) {
    if (!release) actions.push("mark");
    else actions.push(release.video ? "change-video" : "add-video", "undo");
    actions.push("archive");
  }
  if (role === "owner") actions.push("delete");
  return actions;
}

/** Owner-equivalent actions must not imply ownership of someone else's project. */
export function administratorOwnerNote(
  project: Pick<ProjectSummary, "administratorAccess" | "ownerDisplayName">,
): string | undefined {
  if (
    !project.administratorAccess ||
    project.administratorAccess.membershipRole === "owner"
  )
    return undefined;
  return `${project.ownerDisplayName ?? "Another person"} owns this project. You have these options as VERA’s administrator.`;
}
const dayFormat = { month: "long", day: "numeric", year: "numeric" } as const;
/** The day someone in VERA did something, by this person's own calendar: a
 * project marked at 8 pm in New York was marked that day, not the next. */
export const dayMarked = (at: string) =>
  new Intl.DateTimeFormat("en-US", dayFormat).format(new Date(at));
/** YouTube's publish date, the same for everyone. */
export const dayPublished = (at: string) =>
  new Intl.DateTimeFormat("en-US", { ...dayFormat, timeZone: "UTC" }).format(
    new Date(at),
  );
export const releaseDate = (release: ProjectRelease) =>
  release.video
    ? dayPublished(release.video.publishedAt)
    : dayMarked(release.markedAt);
export const releasePath = (id: string) =>
  `/api/projects/${encodeURIComponent(id)}/release`;
/** The page's request sends the content type; naming it twice, in another case,
 * joins the two and the server refuses the result. */
const post = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
});
export async function readRelease(request: ProjectAsk, id: string) {
  const project = ProjectSummarySchema.parse(await request(releasePath(id)));
  if (project.id !== id || project.releaseRevision === undefined)
    throw new Error("Release state unavailable.");
  return project;
}
export async function findReleaseVideo(
  request: ProjectAsk,
  id: string,
  query: string,
): Promise<{
  videos: ReleaseSelection[];
  /** Why there is no answer, so nothing is known about this search. */
  failed?: "down" | "limit" | undefined;
  budget?: { remaining: number } | undefined;
}> {
  if (looksLikeReleaseLink(query)) {
    const payload = await request(
      releasePath(id) + "/lookup",
      post({ link: query }),
    );
    const video = ReleaseVideoSchema.nullable().parse(
      (payload as { video?: unknown }).video,
    );
    return {
      videos: video ? [video] : [],
    };
  }
  const response = SourceSearchResponseSchema.parse(
    await request(releasePath(id) + "/search", post({ query })),
  );
  const outcome = response.outcomes.find((o) => o.provider === "youtube");
  const videos = (
    outcome?.state === "success" ? outcome.candidates : []
  ).flatMap((c) =>
    /^[A-Za-z0-9_-]{11}$/.test(c.sourceIdentity.providerMediaId) &&
    c.publishedAt
      ? [
          {
            videoId: c.sourceIdentity.providerMediaId,
            title: c.title,
            publishedAt: c.publishedAt,
            ...(c.creator && { creator: c.creator }),
            ...(c.durationMs !== undefined && { durationMs: c.durationMs }),
          },
        ]
      : [],
  );
  return {
    videos,
    failed:
      outcome?.state === "success"
        ? undefined
        : outcome?.state === "quota-limited"
          ? "limit"
          : "down",
    budget: response.youtubeSearchBudget,
  };
}
export type ReleaseSelection = {
  videoId: string;
  title: string;
  publishedAt: string;
  creator?: string;
  durationMs?: number;
};
export async function sendRelease(
  request: ProjectAsk,
  id: string,
  command: ProjectReleaseCommand,
) {
  const { command: verb, ...body } = command;
  const receipt = ProjectReleaseReceiptSchema.parse(
    await request(releasePath(id) + "/" + verb, post(body)),
  );
  if (receipt.projectId !== id)
    throw new Error("The answer was about another project.");
  const project = await readRelease(request, id);
  if (
    project.releaseRevision !== receipt.revision ||
    project.release?.markId !== receipt.markId
  )
    throw Object.assign(new Error("The release changed."), { status: 409 });
  return { receipt, project };
}

/** A problem already worded for the person. */
export class RowProblem extends Error {}

/** What to tell someone when a release change did not go through. */
export function releaseProblem(error: unknown): string {
  if (error instanceof RowProblem) return error.message;
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  if (code === "release_video_missing")
    return "YouTube no longer has that video. Choose another one.";
  if (status === 409)
    return "Someone changed this project first, so nothing was changed here. Check the list, then open this again.";
  if (status === 403 || status === 404)
    return "Only Producers can change a release, and only while the project is open.";
  if (status === 503) return "Couldn’t reach YouTube. Nothing has changed.";
  if (status === 429)
    return "You made many changes in a short time. Try again in a few minutes.";
  return "VERA didn’t confirm this. Try again to find out.";
}

/** Whether the same request may still work: nothing said no for good. */
export function releaseRetryable(error: unknown): boolean {
  if (error instanceof RowProblem) return false;
  const { status } = (error ?? {}) as { status?: number };
  return status === undefined || status === 429 || status >= 500;
}
