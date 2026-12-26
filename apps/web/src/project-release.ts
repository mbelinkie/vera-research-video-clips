import {
  ProjectReleaseReceiptSchema,
  ProjectSummarySchema,
  ReleaseVideoSchema,
  SourceSearchResponseSchema,
  type ProjectRelease,
  type ProjectReleaseCommand,
  type ProjectRole,
} from "@research-video/contracts";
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
export const releaseDay = (release: ProjectRelease) =>
  (release.video?.publishedAt ?? release.markedAt).slice(0, 10);
export function releaseDateLabel(day: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(day.slice(0, 10) + "T00:00:00Z"));
}
export function releaseLinkLike(value: string) {
  return (
    /^[A-Za-z0-9_-]{11}$/.test(value.trim()) ||
    /^[a-z][a-z0-9+.-]*:|^\/\/|^www\.|^[^\s/]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(
      value.trim(),
    )
  );
}
export const releasePath = (id: string) =>
  `/api/projects/${encodeURIComponent(id)}/release`;
const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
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
) {
  if (releaseLinkLike(query)) {
    const payload = await request(
      releasePath(id) + "/lookup",
      post({ link: query }),
    );
    const video = ReleaseVideoSchema.nullable().parse(
      (payload as { video?: unknown }).video,
    );
    return {
      videos: video ? [video] : [],
      message: video ? "" : "No video found.",
      budget: undefined,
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
          },
        ]
      : [],
  );
  return {
    videos,
    message:
      outcome?.state === "success"
        ? videos.length
          ? ""
          : "No videos found."
        : "YouTube search is unavailable. You can still release without a video.",
    budget: response.youtubeSearchBudget,
  };
}
export type ReleaseSelection = {
  videoId: string;
  title: string;
  publishedAt: string;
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
    throw new Error("The release changed. Refresh and try again.");
  return { receipt, project };
}
