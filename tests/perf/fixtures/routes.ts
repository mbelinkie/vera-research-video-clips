import { keywordPageDelta } from "../../fixtures/keyword-page-delta.ts";
import {
  sourceSnapshotRows,
  itemSnapshotRows,
} from "../../fixtures/catalog-snapshot.ts";
import { createHash } from "node:crypto";
import {
  CatalogKnownRowsSchema,
  ClipEvidenceVersionSchema,
  ItemSnapshotQuerySchema,
  ProjectSummarySchema,
  ProjectMemberSummarySchema,
  OwnHomeStateSchema,
  OwnHomeOpeningModesSchema,
  OwnProjectMembershipSchema,
  PdfPreparationStatusSchema,
  ProjectKeywordCatalogSchema,
  SourceKeywordHitsReadRequestSchema,
  SourceKeywordHitsPageSchema,
  type SourceKeywordHits,
  YouTubeSourceDetailsSchema,
  SourceReasonResponseSchema,
  TranscriptionBatchListResponseSchema,
  ReviewInboxResponseSchema,
  ProjectVideoWorklistPageSchema,
  encodeCompactClipEvidence,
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
export type FixtureRequest = {
  url: string;
  method: string;
  body?: string | null;
};
export type RouteDecision =
  | { kind: "asset" }
  | { kind: "json"; status: 200 | 404; json: unknown }
  | { kind: "blocked"; reason: string };

const reply = (json: unknown): RouteDecision => ({
  kind: "json",
  status: 200,
  json,
});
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
    mediaId = providerMediaId,
    keywordLabels = [],
  }: {
    name?: string;
    role?: "owner" | "viewer";
    mediaId?: string;
    keywordLabels?: readonly string[];
  } = {},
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
  // Only synthetic retained article text is counted here. No production
  // scanner, cache, network or database timing is represented by this model.
  const keywordDefinitions = keywordLabels.map((label, i) => ({
    keywordId: `019fbd01-1c70-72ea-8dbc-${String(900000 + i).padStart(12, "0")}`,
    aliasId: `019fbd01-1c70-72ea-8dbc-${String(910000 + i).padStart(12, "0")}`,
    label,
  }));
  const articleHits = new Map<string, SourceKeywordHits>();
  for (const source of fixture.sources) {
    if (
      source.kind !== "web_page" ||
      !("extraction" in source.details) ||
      source.details.extraction?.status !== "ready"
    )
      continue;
    const text = source.details.extraction.text ?? "";
    const words = text.toLowerCase().split(/\W+/u);
    const counts = keywordDefinitions.flatMap(({ keywordId, label }) => {
      const occurrenceCount = words.filter(
        (word) => word === label.toLowerCase(),
      ).length;
      return occurrenceCount ? [{ keywordId, occurrenceCount }] : [];
    });
    articleHits.set(source.id, {
      state: "complete",
      counts,
      total: counts.reduce((sum, count) => sum + count.occurrenceCount, 0),
      identity: {
        kind: "web_page",
        contentKey: createHash("sha256").update(text).digest("hex"),
        matcherVersion: 1,
      },
    });
  }
  const totals = keywordDefinitions.map(({ keywordId, label }) => {
    const counts = fixture.sources
      .filter((source) => !source.hidden)
      .flatMap(
        (source) =>
          articleHits
            .get(source.id)
            ?.counts.filter((count) => count.keywordId === keywordId) ?? [],
      );
    return {
      keywordId,
      label,
      occurrenceCount: counts.reduce(
        (sum, count) => sum + count.occurrenceCount,
        0,
      ),
      sourceCount: counts.length,
    };
  });
  const actor = { userId, handle: "fixture", displayName: user.displayName };
  const keywords = ProjectKeywordCatalogSchema.parse({
    projectId,
    keywordSetVersion: 1,
    counts: {
      updating: false,
      pendingSourceCount: 0,
      failedSourceCount: 0,
      notCurrentSourceCount: 0,
      countedSourceCount: articleHits.size,
    },
    phraseConflicts: [],
    keywords: keywordDefinitions.map(({ keywordId, aliasId, label }, i) => ({
      id: keywordId,
      projectId,
      label,
      enabled: true,
      version: 1,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      matchCount: totals[i]!.occurrenceCount,
      sourceCount: totals[i]!.sourceCount,
      aliases: [
        {
          id: aliasId,
          projectId,
          keywordId,
          language: "mul",
          phrase: label,
          normalizedPhrase: label.toLowerCase(),
          enabled: true,
          version: 1,
          createdBy: actor,
          createdAt: now,
          updatedAt: now,
        },
      ],
    })),
    suggestions: [],
  });
  function keywordProjection(input: unknown) {
    const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(input);
    const selected = new Set(query.selectedKeywordIds);
    const rows = fixture.sources.flatMap((source) => {
      if (
        !!source.hidden !== (query.hidden === "only") ||
        (query.kind && query.kind !== source.kind) ||
        (query.subtype &&
          (source.kind !== "offline" ||
            !("subtype" in source.details) ||
            source.details.subtype !== query.subtype)) ||
        (query.topic &&
          (query.topic !== "Evidence" ||
            !fixture.quoteCounts.has(source.id))) ||
        (query.q &&
          !(source.bibliography.title?.value ?? "")
            .toLowerCase()
            .includes(query.q.toLowerCase()))
      )
        return [];
      const allHits: SourceKeywordHits = articleHits.get(source.id) ?? {
        state: "no_text",
        total: null,
        counts: [],
        identity: null,
      };
      const hits =
        allHits.state === "complete" && selected.size
          ? {
              ...allHits,
              counts: allHits.counts.filter((count) =>
                selected.has(count.keywordId),
              ),
              total: allHits.counts
                .filter((count) => selected.has(count.keywordId))
                .reduce((sum, count) => sum + count.occurrenceCount, 0),
            }
          : allHits;
      if (selected.size && !(hits.state === "complete" && hits.total > 0))
        return [];
      const count = fixture.quoteCounts.get(source.id) ?? 0;
      return [
        {
          source: {
            ...source,
            hidden: !!source.hidden,
            loggedCounts: count ? [{ kind: "quote" as const, count }] : [],
          },
          hits,
        },
      ];
    });
    // Sources added together keep the fixture's order, as its GET list does.
    const recent = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
      (b.source.addedAt ?? "").localeCompare(a.source.addedAt ?? "");
    const direction = query.direction === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      if (query.sort === "hits") {
        if (a.hits.total === null)
          return b.hits.total === null ? recent(a, b) : 1;
        if (b.hits.total === null) return -1;
        return direction * (a.hits.total - b.hits.total) || recent(a, b);
      }
      const cmp =
        query.sort === "title"
          ? (a.source.bibliography.title?.value ?? "")
              .toLowerCase()
              .localeCompare(
                (b.source.bibliography.title?.value ?? "").toLowerCase(),
              )
          : (a.source.addedAt ?? "").localeCompare(b.source.addedAt ?? "");
      return direction * cmp || recent(a, b);
    });
    const result = {
      projectId,
      keywordSetVersion: 1,
      query,
      visibleSourceCount: fixture.sources.filter((source) => !source.hidden)
        .length,
      visiblePendingSourceCount: 0,
      visibleErrorSourceCount: 0,
      matchedSourceCount: rows.length,
      totals,
      rows: rows.slice(query.offset, query.offset + query.limit),
    };
    return keywordPageDelta(
      SourceKeywordHitsPageSchema.parse({
        ...result,
        revision: createHash("sha256")
          .update(JSON.stringify(result))
          .digest("hex"),
      }),
      known,
    );
  }
  const youtubeDetails = YouTubeSourceDetailsSchema.parse({
    sourceId: videoId,
    title: videoTitle,
    url: `https://www.youtube.com/watch?v=${mediaId}`,
    reason: null,
    moments: [],
  });

  // The API holds one track for a native English video (#777).
  const evidence = {
    transcriptVersionId: fixture.published.transcriptVersionId,
    preferredLanguage: "en",
    english: fixture.published.transcript,
    original: fixture.published.transcript,
  };
  let compactEvidence: ReturnType<typeof encodeCompactClipEvidence> | undefined;

  const local = new URL(origin);
  if (
    local.protocol !== "http:" ||
    local.hostname !== "127.0.0.1" ||
    local.origin !== origin
  )
    throw new Error("Performance preview must use an explicit loopback origin");
  const sources = new Map(fixture.sources.map((source) => [source.id, source]));
  const scope = `/cloud-api/api/projects/${projectId}`;
  return (request: FixtureRequest): RouteDecision => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return blocked("Invalid request URL");
    }
    if (url.origin !== origin || url.username || url.password)
      return blocked("External request");
    const path = url.pathname;
    // Opening a project only remembers where this person was (#306).
    if (request.method === "POST" && path === scope + "/opened" && !url.search)
      return reply(null);
    if (
      request.method === "POST" &&
      path === scope + "/sources/keyword-hits" &&
      !url.search
    ) {
      try {
        return reply(keywordProjection(JSON.parse(request.body ?? "")));
      } catch (error) {
        return blocked(
          `Invalid keyword projection request: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (request.method !== "GET") return blocked("Read-only fixture");
    if (
      path === "/" ||
      path === "/index.html" ||
      path === "/favicon.ico" ||
      path.startsWith("/assets/")
    )
      return { kind: "asset" };
    // Match the default, unactivated registration capability in production.
    if (path === "/cloud-api/auth/registration-capability" && !url.search)
      return reply({ enabled: false });
    if (path === "/cloud-api/api/session" && !url.search) return reply(session);
    if (path === "/cloud-api/api/projects" && !url.search)
      return reply(projects);
    if (path === "/cloud-api/api/home/opening-modes" && !url.search)
      return reply(
        OwnHomeOpeningModesSchema.parse({
          authoringGated: true,
          projects: [{ projectId, opensIn: "research" }],
        }),
      );
    if (path === "/cloud-api/api/home" && !url.search)
      return reply(
        OwnHomeStateSchema.parse({
          authoringGated: true,
          ownProjectNames: role === "owner" ? [name] : [],
          projects: [
            {
              projectId,
              lastMode: "research",
              opensIn: "research",
              researchUpdated: false,
              researchLastChange: null,
              authoringUpdated: null,
            },
          ],
        }),
      );
    // The shared access panel lists pending invitations and open projects;
    // this synthetic owner has neither.
    if (
      (path === "/cloud-api/api/project-invitations" &&
        url.search === "?names=1") ||
      (path === "/cloud-api/api/projects/discover" && !url.search)
    )
      return reply([]);
    if (!path.startsWith(scope + "/"))
      return blocked("Unknown route or wrong project");
    const resource = path.slice(scope.length);
    const query = url.searchParams;
    try {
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
      // A PDF row reads its page preparation; every fixture PDF is ready.
      const pdf = /^\/pdfs\/([^/]+)\/preparation$/u.exec(resource);
      if (pdf) {
        const source = sources.get(pdf[1]!);
        if (source?.kind !== "pdf") return blocked("Unknown PDF scope");
        if (url.search) return blocked("Unexpected query");
        return reply(
          PdfPreparationStatusSchema.parse({
            documentSha256: "a".repeat(64),
            pages: [{ page: 1, state: "ready-text", label: null }],
            ready: 1,
            skipped: 0,
            failed: 0,
            open: true,
            stalled: false,
            thumbnailSha256: null,
          }),
        );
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
      if (
        resource === `/transcripts/clip-evidence/${mediaId}` &&
        url.search === "?form=compact"
      )
        return reply((compactEvidence ??= encodeCompactClipEvidence(evidence)));
      // The Library counts saved Pages with its items (#808).
      if (
        url.search &&
        !(resource === "/item-count" && url.search === "?includePages=true")
      )
        return blocked("Unexpected query");
      switch (resource) {
        case "/members":
          return reply(members);
        case "/invitations":
        case "/governance-events":
          return reply([]);
        case "/my-membership":
          return reply({
            membership: OwnProjectMembershipSchema.parse({
              ...members[0],
              admissionEpoch: 1,
            }),
          });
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
        case `/transcripts/english/${mediaId}`:
          return reply(fixture.published);
        case `/transcripts/clip-evidence/${mediaId}`:
          return reply(evidence);
        case `/transcripts/clip-evidence-version/${mediaId}`:
          return reply(
            ClipEvidenceVersionSchema.parse({
              transcriptVersionId: fixture.published.transcriptVersionId,
              preferredLanguage: "en",
              translationVersionIds: [],
            }),
          );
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
