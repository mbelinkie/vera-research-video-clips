import {
  sourceSnapshotRows,
  itemSnapshotRows,
} from "../../fixtures/catalog-snapshot.ts";
import { createHash } from "node:crypto";
import {
  CatalogKnownRowsSchema,
  ItemSnapshotQuerySchema,
  ProjectSummarySchema,
  ProjectMemberSummarySchema,
  ProjectKeywordCatalogSchema,
  YouTubeSourceDetailsSchema,
  SourceReasonResponseSchema,
  TranscriptionBatchListResponseSchema,
  ReviewInboxResponseSchema,
  ProjectVideoWorklistPageSchema,
} from "@research-video/contracts";
import {
  type LargeProject,
  itemPage,
  matchingItems,
  sourcePage,
  now,
  projectId,
  videoId,
  userId,
  providerMediaId,
} from "./large-project.ts";
import type { BrowserSession } from "../../../apps/web/src/browser-api.ts";

export const projectName = "Synthetic large Research project";
const user = { id: userId, displayName: "Perf Fixture Owner" };
const session = {
  authenticated: true,
  registered: true,
  csrfToken: "A".repeat(43),
  user,
} satisfies BrowserSession;
export type RouteDecision =
  | { kind: "asset" }
  | { kind: "json"; status: 200 | 404; json: unknown }
  | { kind: "blocked"; reason: string };

const reply = (json: unknown): RouteDecision => ({
  kind: "json",
  status: 200,
  json,
});
// The benchmark's sole YouTube source has no persisted poster. The real
// catalog rejects YouTube reference-picture ownership with this scoped 404.
const missingPosterPath = (projectId: string, videoId: string) =>
  `/cloud-api/api/projects/${projectId}/library-reference-pictures/source/${videoId}/thumbnail`;
const missingPoster = {
  error: {
    code: "not_found",
    message: "Picture owner not found.",
    retryable: false,
  },
};
export function isMissingFixturePoster(
  url: string,
  method: string,
  status: number,
  origin: string,
) {
  return (
    method === "GET" &&
    status === 404 &&
    url === origin + missingPosterPath(projectId, videoId)
  );
}
export function isMissingFixturePosterBody(body: string) {
  return body === JSON.stringify(missingPoster);
}

const blocked = (reason: string): RouteDecision => ({
  kind: "blocked",
  reason,
});

function catalogPage<T extends { id: string; projectId: string }>(
  rows: readonly T[],
  query: URLSearchParams,
) {
  const value = query.get("known");
  if (value === null) return rows;
  const known = new Set(CatalogKnownRowsSchema.parse(value));
  return rows.map((row) => {
    const revision = createHash("md5")
      .update(JSON.stringify(row))
      .digest("hex");
    return {
      id: row.id,
      projectId: row.projectId,
      revision,
      ...(known.has(revision) ? {} : { row }),
    };
  });
}

/**
 * Pure request allowlist for the production-preview benchmark.
 * The browser adapter must abort blocked decisions, record them, and only
 * continue local static assets. The synthetic player is installed separately.
 * No route falls back to an actual cloud or local-agent service.
 */
export function createRouteModel(
  fixture: LargeProject,
  origin: string,
  {
    name = projectName,
    role = "owner",
  }: { name?: string; role?: "owner" | "viewer" } = {},
) {
  const video = fixture.sources[0]!;
  const { projectId, id: videoId } = video;
  const videoTitle = video.bibliography.title!.value;
  const projects = [
    ProjectSummarySchema.parse({
      id: projectId,
      name,
      description: "",
      kind: "shared",
      visibility: "invitation_only",
      version: 1,
      createdAt: now,
      updatedAt: now,
      currentUserRole: role,
      memberCount: 1,
    }),
  ];
  const members = [
    ProjectMemberSummarySchema.parse({
      projectId,
      userId,
      role,
      version: 1,
      createdAt: now,
      updatedAt: now,
      user: { ...user, handle: "fixture" },
    }),
  ];
  const keywords = ProjectKeywordCatalogSchema.parse({
    projectId,
    keywordSetVersion: 1,
    counts: {
      updating: false,
      pendingSourceCount: 0,
      failedSourceCount: 0,
      notCurrentSourceCount: 0,
      countedSourceCount: 0,
    },
    phraseConflicts: [],
    keywords: [],
    suggestions: [],
  });
  const youtubeDetails = YouTubeSourceDetailsSchema.parse({
    sourceId: videoId,
    title: videoTitle,
    url: `https://www.youtube.com/watch?v=${providerMediaId}`,
    reason: null,
    moments: [],
  });

  const local = new URL(origin);
  if (
    local.protocol !== "http:" ||
    local.hostname !== "127.0.0.1" ||
    local.origin !== origin
  )
    throw new Error("Performance preview must use an explicit loopback origin");
  const sources = new Map(fixture.sources.map((source) => [source.id, source]));
  const scope = `/cloud-api/api/projects/${projectId}`;
  return (request: { url: string; method: string }): RouteDecision => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return blocked("Invalid request URL");
    }
    if (url.origin !== origin || url.username || url.password)
      return blocked("External request");
    if (request.method !== "GET") return blocked("Read-only fixture");
    const path = url.pathname;
    if (
      path === "/" ||
      path === "/index.html" ||
      path === "/favicon.ico" ||
      path.startsWith("/assets/")
    )
      return { kind: "asset" };
    if (path === "/cloud-api/api/session" && !url.search) return reply(session);
    if (path === "/cloud-api/api/projects" && !url.search)
      return reply(projects);
    // The shared access panel lists pending invitations and open projects;
    // this synthetic owner has neither.
    if (
      (path === "/cloud-api/api/project-invitations" ||
        path === "/cloud-api/api/projects/discover") &&
      !url.search
    )
      return reply([]);
    if (!path.startsWith(scope + "/"))
      return blocked("Unknown route or wrong project");
    const resource = path.slice(scope.length);
    const query = url.searchParams;
    try {
      if (
        path === missingPosterPath(projectId, videoId) &&
        !url.search &&
        sources.get(videoId)?.kind === "youtube"
      )
        return { kind: "json", status: 404, json: missingPoster };
      if (resource === "/sources/snapshot") {
        if (query.size) return blocked("Unexpected source snapshot query");
        return reply(sourceSnapshotRows(fixture.sources));
      }
      if (resource === "/items/snapshot") {
        if (new Set(query.keys()).size !== query.size)
          return blocked("Duplicate snapshot query");
        const filter = ItemSnapshotQuerySchema.parse(Object.fromEntries(query));
        if (filter.sourceId && !sources.has(filter.sourceId))
          return blocked("Unknown source scope");
        return reply(itemSnapshotRows(matchingItems(fixture, filter)));
      }
      if (resource === "/sources") {
        const filters = new URLSearchParams(query);
        filters.delete("known");
        return reply(catalogPage(sourcePage(fixture, filters), query));
      }
      if (resource === "/items") {
        const sourceId = query.get("sourceId");
        if (sourceId && !sources.has(sourceId))
          return blocked("Unknown source scope");
        const filters = new URLSearchParams(query);
        filters.delete("known");
        return reply(catalogPage(itemPage(fixture, filters), query));
      }
      if (resource === "/source-discussion-counts") {
        const ids = query.get("ids")?.split(",") ?? [];
        if (
          query.size !== 1 ||
          ids.length === 0 ||
          ids.some((id) => !sources.has(id))
        )
          return blocked("Invalid discussion source scope");
        return reply(
          Object.fromEntries(ids.map((id) => [id, { total: 0, unread: 0 }])),
        );
      }
      const match = /^\/sources\/([^/]+)(\/.*)?$/u.exec(resource);
      if (match) {
        const source = sources.get(match[1]!);
        if (!source) return blocked("Unknown source scope");
        const sub = match[2] ?? "";
        if (!sub && !url.search) return reply(source);
        if (sub === "/youtube-details" && source.id === videoId && !url.search)
          return reply(youtubeDetails);
        if (sub === "/reason" && source.id === videoId && !url.search)
          return reply(
            SourceReasonResponseSchema.parse({
              projectId,
              sourceId: videoId,
              reasonVersion: 0,
              reason: null,
            }),
          );
        if (sub === "/extension-captures" || sub === "/discussion") {
          if (
            sub === "/extension-captures" &&
            query.size === 1 &&
            query.get("role") === "top"
          )
            return reply([]);
          if (
            query.size > 1 ||
            (query.size === 1 && !/^\d+$/u.test(query.get("offset") ?? ""))
          )
            return blocked("Invalid source page query");
          return reply(
            sub === "/extension-captures"
              ? []
              : {
                  canReply: true,
                  more: false,
                  comments: [],
                },
          );
        }
      }
      // Sources rows read processing state from the worklist; every fixture
      // source is already processed, so the list is empty.
      if (resource === "/worklist") {
        if (
          query.get("limit") !== "50" ||
          query.get("view") !== "all" ||
          query.size !== 2
        )
          return blocked("Invalid worklist query");
        return reply(
          ProjectVideoWorklistPageSchema.parse({ items: [], total: 0 }),
        );
      }
      if (url.search) return blocked("Unexpected query");
      switch (resource) {
        case "/members":
          return reply(members);
        case "/invitations":
        case "/governance-events":
          return reply([]);
        case "/my-membership":
          return reply({ membership: members[0] });
        case "/clips":
          return reply([]);
        case "/transcription-batches":
          return reply(
            TranscriptionBatchListResponseSchema.parse({ batches: [] }),
          );
        case "/review-inbox":
          return reply(ReviewInboxResponseSchema.parse({ items: [] }));
        case "/clip-tags":
          return reply(["Evidence"]);
        case "/source-counts":
          return reply({ visible: fixture.sources.length, hidden: 0 });
        case "/item-count":
          return reply({ total: fixture.quotes.length });
        case "/keywords":
          return reply(keywords);
        case `/transcripts/english/${providerMediaId}`:
          return reply(fixture.published);
        case `/transcripts/clip-evidence/${providerMediaId}`:
          return reply({
            transcriptVersionId: fixture.published.transcriptVersionId,
            preferredLanguage: "en",
            english: fixture.published.transcript,
            original: fixture.published.transcript,
          });
        default:
          return blocked("Unknown fixture route");
      }
    } catch (error) {
      return blocked(
        `Invalid fixture request: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}
