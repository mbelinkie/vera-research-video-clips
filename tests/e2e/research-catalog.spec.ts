import {
  isKeywordRead,
  keywordPageDelta,
} from "../fixtures/keyword-page-delta.ts";
import {
  catalogHorizontalViolations,
  stressTitle,
  stressUrl,
  stressMetadata,
  stressQuote,
  stressStillTitle,
  stressDenseCount,
  type CatalogHorizontalMeasurement,
} from "../fixtures/catalog-content-stress.ts";
import { overlayPlacementIssues } from "./fixtures/overlay-geometry.ts";
import { clickTranscriptWord, transcriptWordPoint } from "./transcript-word.ts";
import {
  actionCoverageProblems,
  sampleActionCoverage,
} from "./fixtures/screenshot-action-coverage.ts";
import {
  sourceSnapshotRows,
  itemSnapshotRows,
} from "../fixtures/catalog-snapshot.ts";
import { installDesktopCatalogBridge } from "./fixtures/desktop-catalog-bridge.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Locator,
  type Route,
} from "@playwright/test";
import sharp from "sharp";
import {
  processingItem,
  processingWorklistItem,
  processingBatch,
} from "../fixtures/batches/source-processing.ts";
import {
  BatchPreflightRequestSchema,
  ClipCandidateSchema,
  CreateClipExportRequestSchema,
  ExportRequestSchema,
  LibraryEntrySchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsReadRequestSchema,
  type SourceKeywordHitsPage,
  webPageExtractionMessages,
  type ExportRequest,
  type LibraryItem,
  type LibrarySource,
  type ProjectMemberSummary,
  OwnHomeOpeningModesSchema,
  NormalizedTranscriptSchema,
  encodeCompactClipEvidence,
} from "@research-video/contracts";
import { SourceKeywordResolveRequestSchema } from "@research-video/contracts/source-keyword-target";
import { keywordTerms } from "@research-video/transcript";
import { resolveExportSettings } from "@research-video/export-settings";

// Library in Research row 2: the VERA header's tab (RS-DF-10) once a signed-in
// member has a project open, or the interim tab button otherwise.
const LIBRARY_TAB = '[data-restab="library"], button:text-is("Library")';
const SOURCES_TAB = '[data-restab="sources"], button:text-is("Sources")';
// The browser fixture models the 30-row UI page on both main and candidate.
// Keep this independent of the new locator export so the same fixture runs
// unchanged against the pre-locator client for the timing comparison.
const libraryPageSize = 30;

const id = (number: number) =>
  `019fbd01-1c70-72ea-8dbc-${number.toString().padStart(12, "0")}`;
const projectId = id(1);
const userId = id(2);
const secondMemberId = id(20);
const otherProjectId = id(21);
const formerMemberId = id(22);
const articleId = id(3);
const videoId = id(4);
const audioId = id(11);
const localVideoId = id(12);
const localVideoIdentity = { sha256: "a".repeat(64), byteSize: 125_000 };
const localAudioIdentity = {
  sha256: "c".repeat(64),
  byteSize: 512_044,
  format: "wav" as const,
};

function generatedAudio(seconds = 12) {
  const rate = 8000;
  const bytes = Buffer.alloc(44 + rate * seconds * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}
// All synthetic catalog tests remain offline for YouTube. Explicit later
// routes can fulfill the exact API URL with a local stand-in.
test.beforeEach(async ({ page }) => {
  await page.route(
    /^https:\/\/(?:[^/]+\.)?(?:youtube(?:-nocookie)?\.com|ytimg\.com|googlevideo\.com)(?:\/|$)/u,
    (route) => route.abort(),
  );
});

const retryOriginalAudio = generatedAudio(12);
const retryPreviewAudio = generatedAudio(2);
const retryAudioIdentity = {
  sha256: createHash("sha256").update(retryOriginalAudio).digest("hex"),
  byteSize: retryOriginalAudio.length,
  format: "wav" as const,
};
const articleText =
  "First  line.\nLiteral <strong>markup</strong> followed by a quote.\nEnd.";
const now = "2026-11-25T12:00:00.000Z";
const itemHideId = id(600);
const confirmed = (value: string) => ({ value, state: "confirmed" as const });

// Whole app-window evidence; independent comparison to the private approved board is separate.
async function attachAudioEvidence(page: Page, state: string) {
  const viewport = page.viewportSize();
  const name = `audio-${state}-${viewport?.width}x${viewport?.height}`;
  await test.info().attach(name, {
    body: await page.screenshot(),
    contentType: "image/png",
  });
}

/** Thin bars every 3 px that rise and fall, drawn from the stored peaks. */
async function expectWaveformBars(waveform: Locator) {
  const drawn = await waveform.evaluate((element) => ({
    width: element.clientWidth,
    heights: [
      ...element
        .querySelector(":scope > svg path")!
        .getAttribute("d")!
        .matchAll(/M\d+ ([\d.]+)V([\d.]+)/gu),
    ].map((bar) => Math.round(Number(bar[2]) - Number(bar[1]))),
  }));
  expect(drawn.heights).toHaveLength(Math.floor(drawn.width / 3));
  expect(new Set(drawn.heights).size).toBeGreaterThan(3);
  expect(Math.max(...drawn.heights)).toBeLessThanOrEqual(96);
}

async function research(
  page: Page,
  options: {
    reader?: boolean;
    desktop?: boolean;
    manyHidden?: boolean;
    countFixture?: boolean;
    extraSources?: LibrarySource[];
    lookupLatencyMs?: number;
    /** The signed-in member's project role, when not the reader's or owner's. */
    role?: "owner" | "administrator" | "researcher" | "viewer";
    failedArticle?: boolean;
    articleUrl?: string | null;
    articleTitle?: string;
    articleBody?: string;
    articleAuthor?: string;
    keywordFixture?: boolean;
    keywordAudio?: boolean;
    keywordStaleOnMount?: boolean;
    /** Opt in to editing exact synthetic web article quotes by id. */
    editableArticleQuoteId?: string;
    editableArticleQuoteIds?: string[];
    markReadFailures?: number;
    markReadWrongScope?: boolean;
    discussionCanReply?: boolean;
    hiddenArticle?: boolean;
    hideFailures?: ("error" | "identity" | "visibility")[];
    replyFailures?: ("error" | "identity" | "malformed")[];
    holdHide?: Promise<void>;
    quoteSaveFailures?: number;
    preferredLanguage?: string | undefined;
    speech?: boolean | "absent";
    audioPlaybackUnavailable?: boolean;
    audioManifestUnavailable?: boolean;
    wrongAudioReceipt?: boolean;
    automaticAudio?: { finish: Promise<void> };
    localAudio?: boolean | "retry";
    sessionUserId?: string;
    localVideo?: boolean;
    localVideoLateRange?: boolean;
    localVideoUnknownDuration?: boolean;
    localImage?: boolean;
    beforeOpen?: (sources: LibrarySource[]) => Promise<void>;
    delayOfflineRead?: boolean;
    failOfflineReads?: boolean;
    attribution?: {
      browserSession: boolean;
      roster: (scope: string) => Promise<ProjectMemberSummary[] | null>;
      /** Present on a hosted server; only its administrator can manage it. */
      plannedDowntime?: { canManage: boolean; notice: null };
    };
  } = {},
) {
  let keywordResolveCalls = 0;
  const keywordAudioSegments = [
    { startMs: 2000, endMs: 4000, text: "Alpha passage" },
    {
      startMs: 8000,
      endMs: 10000,
      text: options.keywordAudio ? "Council passage" : "Beta passage",
    },
  ];
  const keywordAudioDigest = createHash("sha256")
    .update(
      JSON.stringify(
        keywordAudioSegments.map(({ text, startMs, endMs }) => [
          text,
          startMs,
          endMs,
        ]),
      ),
    )
    .digest("hex");
  let sessionUserId = options.sessionUserId ?? userId;
  let admissionEpoch = 1;
  const retryAudio = options.localAudio === "retry";
  const audioIdentity = retryAudio ? retryAudioIdentity : localAudioIdentity;
  const audioDurationMs = retryAudio ? 12000 : 32_000;
  const playbackDurationMs = retryAudio ? 2000 : 12000;
  const article = LibrarySourceSchema.parse({
    projectId,
    id: articleId,
    kind: "web_page",
    version: 1,
    ...(options.hiddenArticle ? { hidden: true } : {}),
    bibliography: {
      title: {
        value: options.articleTitle ?? "A fixture article",
        state: "automatic",
      },
      ...(options.articleAuthor
        ? {
            authors: { value: [options.articleAuthor], state: "confirmed" },
          }
        : {}),
      ...(options.articleUrl === null
        ? {}
        : {
            url: confirmed(options.articleUrl ?? "https://example.org/article"),
          }),
    },
    details: {
      extraction: options.failedArticle
        ? { status: "failed", reason: "blocked" }
        : { status: "ready", text: options.articleBody ?? articleText },
    },
  });
  const video = LibrarySourceSchema.parse({
    projectId,
    id: videoId,
    kind: "youtube",
    version: 1,
    bibliography: { title: confirmed("A fixture video") },
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    },
    details: {},
  });
  const sources: LibrarySource[] = [
    article,
    video,
    ...(options.extraSources ?? []),
    ...(
      [
        "image",
        "audio",
        "local_video",
        "pdf",
        "offline",
        "provider_video",
      ] as const
    ).map((kind, index) =>
      LibrarySourceSchema.parse({
        projectId,
        id: id(10 + index),
        kind,
        version: 1,
        details:
          kind === "audio" && options.localAudio
            ? {
                localFile: audioIdentity,
                role: "ambience",
                durationMs: audioDurationMs,
              }
            : kind === "audio" && options.speech
              ? { role: "speech" }
              : kind === "image" && options.localImage
                ? {
                    localFile: {
                      sha256: "b".repeat(64),
                      byteSize: 5000,
                      format: "png",
                    },
                    width: 480,
                    height: 240,
                  }
                : kind === "local_video" && options.localVideo
                  ? {
                      localFile: { ...localVideoIdentity, format: "mp4" },
                      width: 640,
                      height: 360,
                      ...(options.localVideoUnknownDuration
                        ? {}
                        : { durationMs: 32_000 }),
                    }
                  : {},
        bibliography: { title: confirmed(`Fixture ${kind}`) },
      }),
    ),
    ...Array.from({ length: 100 }, (_, index) =>
      LibrarySourceSchema.parse({
        projectId,
        id: id(100 + index),
        kind: "offline",
        version: 1,
        details: {},
        bibliography: { title: confirmed(`More source ${index + 1}`) },
      }),
    ),
  ];
  if (options.manyHidden) {
    sources.push(
      ...Array.from({ length: 103 }, (_, index) =>
        LibrarySourceSchema.parse({
          projectId,
          id: id(1000 + index),
          kind: "offline",
          version: 1,
          details: {},
          hidden: true,
          bibliography: { title: confirmed(`Hidden source ${index + 1}`) },
        }),
      ),
    );
  }
  if (options.countFixture) {
    video.addedAt = "2026-11-13T12:00:00.000Z";
    article.addedAt = null;
  }
  if (options.attribution) {
    article.addedBy = secondMemberId;
    video.addedBy = userId;
    sources.find(({ id: sourceId }) => sourceId === id(10))!.addedBy = null;
    sources.find(({ id: sourceId }) => sourceId === audioId)!.addedBy =
      formerMemberId;
    // The PDF fixture deliberately omits addedBy, as an older API would.
    const book = sources.find(({ kind }) => kind === "offline")!;
    book.addedBy = userId;
    book.details = { subtype: "book" };
    book.bibliography.publisher = confirmed("Fixture Press");
  }
  const items: LibraryItem[] = [
    {
      kind: "clip",
      sourceId: videoId,
      content: { startMs: 0, endMs: 2000, text: "A clip excerpt" },
    },
    {
      kind: "audio",
      sourceId: id(11),
      content: {
        startMs: retryAudio ? 8000 : 10,
        endMs: retryAudio ? 10000 : 1000,
        title: "Ambient audio",
        role: "ambience",
      },
    },
    ...(options.localVideo
      ? [
          {
            kind: "clip",
            sourceId: localVideoId,
            content: {
              startMs: 1000,
              endMs: 2000,
              title: "Saved local range",
            },
          },
        ]
      : []),
    ...(options.localVideoLateRange
      ? [
          {
            kind: "clip",
            sourceId: localVideoId,
            content: {
              startMs: 31_000,
              endMs: 32_000,
              title: "Late local range",
            },
          },
        ]
      : []),
    {
      kind: "still",
      sourceId: id(10),
      content: { title: "A retained still", credit: "Fixture photographer" },
    },
  ].map((item, index) =>
    LibraryItemSchema.parse({
      ...item,
      id: id(300 + index),
      projectId,
      createdBy: userId,
      topics: ["Evidence"],
      notes: "",
      version: 1,
      createdAt: now,
      updatedAt: now,
    }),
  );
  if (options.countFixture) {
    items.push(
      ...Array.from({ length: 101 }, (_, index) =>
        LibraryItemSchema.parse({
          ...items[0]!,
          id: id(2000 + index),
          sourceId: videoId,
        }),
      ),
    );
    items.push(
      LibraryItemSchema.parse({
        ...items[0]!,
        id: id(2200),
        kind: "still",
        sourceId: videoId,
        content: { title: "Mixed still", credit: "Fixture" },
      }),
    );
  }
  // Deliberately differ from UUID order: the browser must preserve server order.
  [sources[0], sources[1]] = [sources[1]!, sources[0]!];
  const audio = retryAudio ? retryPreviewAudio : generatedAudio();
  const audioHash = createHash("sha256").update(audio).digest("hex");
  const audioReads = { manifest: 0, playback: 0, recognition: 0 };
  let audioReady = options.speech === true;
  const fixtureSpeech = {
    audioSha256: audioHash,
    language: "en",
    model: "fixture",
    segments: keywordAudioSegments,
  };
  const audioUnavailable = {
    manifest: options.audioManifestUnavailable ?? false,
    playback: options.audioPlaybackUnavailable ?? false,
  };
  const sourceQueries: URLSearchParams[] = [];
  const itemQueries: URLSearchParams[] = [];
  const libraryVisits = { count: 0, now: "2026-11-25T12:01:00.000Z" };
  const seenByProject = new Map<string, string>();
  const sent: unknown[] = [];
  const articleQuotePatches: {
    projectId: string;
    itemId: string;
    body: unknown;
  }[] = [];
  const addedSources: unknown[] = [];
  let delayedOfflineRead = false;
  const offlineReadCount = { value: 0 };
  const offlineReadFailure = { active: options.failOfflineReads ?? false };
  const markReadRequests: string[] = [];
  const visibilityRequests: {
    sourceId: string;
    expectedVersion: number;
    hidden: boolean;
  }[] = [];
  const replyRequests: { sourceId: string; id: string; body: string }[] = [];
  const replies: { sourceId: string; id: string; body: string }[] = [];
  const counts: Record<string, { total: number; unread: number }> = {
    [articleId]: { total: 2, unread: 1 },
    [videoId]: { total: 2, unread: 1 },
  };
  const admittedProjectIds = options.attribution
    ? [projectId, otherProjectId]
    : [projectId];
  await page.route("**/cloud-api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const scope =
      options.attribution &&
      url.pathname.startsWith(`/cloud-api/api/projects/${otherProjectId}/`)
        ? otherProjectId
        : projectId;
    const path = url.pathname
      .replace("/cloud-api", "")
      .replace(`/api/projects/${scope}`, "");
    const method = req.method();
    const query = url.searchParams;
    const offset = Number(query.get("offset") ?? "0");
    const limit = Number(query.get("limit") ?? "30");
    const kind = query.get("kind");
    const topic = query.get("topic");
    const sourceId = query.get("sourceId");
    const q = query.get("q")?.toLowerCase() ?? "";
    const logger = query.get("logger");
    const updatedSince = query.get("updatedSince");
    const matchesNew = (item: LibraryItem) =>
      !updatedSince ||
      (Date.parse(item.updatedAt) > Date.parse(updatedSince) &&
        !(item.createdBy === sessionUserId && item.version === 1));

    if (path === "/api/session/profile" && options.desktop)
      return route.fulfill({
        json: {
          canStartProjects: true,
          id: sessionUserId,
          externalSubject: "cognito:fixture:research",
          handle: "fixture_researcher",
          displayName: "Fixture Researcher",
          preferredLanguage: options.preferredLanguage ?? "en",
          createdAt: now,
          updatedAt: now,
        },
      });
    if (path === "/api/session" && options.attribution?.browserSession)
      return route.fulfill({
        json: {
          authenticated: true,
          registered: true,
          canStartProjects: true,
          csrfToken: "A".repeat(43),
          user: { id: sessionUserId, displayName: "Fixture Owner" },
          ...(options.attribution.plannedDowntime
            ? { plannedDowntime: options.attribution.plannedDowntime }
            : {}),
        },
      });
    if (path === "/my-membership" && options.attribution?.browserSession)
      return route.fulfill({
        json: {
          membership: {
            projectId: scope,
            userId: sessionUserId,
            role: options.role ?? (options.reader ? "viewer" : "owner"),
            version: 1,
            admissionEpoch,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
    // Home's admitted roster read is a different consumer from the Sources
    // attribution roster exercised below. Return the synthetic self identity
    // for Home and leave the attribution fixture's delay/failure untouched.
    if (
      path === "/members" &&
      options.attribution?.browserSession &&
      req.headers()["accept"] === "application/json"
    )
      return route.fulfill({
        json: [
          {
            projectId: scope,
            userId: sessionUserId,
            role: options.role ?? (options.reader ? "viewer" : "owner"),
            version: 1,
            createdAt: now,
            updatedAt: now,
            displayName: "Fixture Owner",
            user: {
              id: sessionUserId,
              handle: "fixture",
              displayName: "Fixture Owner",
            },
          },
        ],
      });
    if (path === "/members" && options.attribution) {
      const roster = await options.attribution.roster(scope);
      return roster === null
        ? route.fulfill({ status: 403, json: {} })
        : route.fulfill({ json: roster });
    }
    // The signed-in fixture has no Authoring service. Home must receive the
    // current member's opening mode for every admitted project, independently
    // of the delayed/failed Sources attribution roster.
    if (
      path === "/api/home/opening-modes" &&
      method === "GET" &&
      options.attribution?.browserSession
    )
      return route.fulfill({
        json: OwnHomeOpeningModesSchema.parse({
          authoringGated: true,
          projects: admittedProjectIds.map((projectId) => ({
            projectId,
            opensIn: "research",
          })),
        }),
      });
    if (path === "/api/projects")
      return route.fulfill({
        json: admittedProjectIds.map((scope) => ({
          id: scope,
          name: scope === projectId ? "Research fixture" : "Other fixture",
          description: "",
          kind: "shared",
          visibility: "invitation_only",
          createdAt: now,
          updatedAt: now,
          version: 1,
          memberCount: sessionUserId === userId ? 1 : 2,
          currentUserRole:
            options.role ?? (options.reader ? "viewer" : "owner"),
        })),
      });
    if (path === "/clip-tags") return route.fulfill({ json: ["Evidence"] });
    if (path === "/worklist")
      return route.fulfill({ json: { items: [], total: 0 } });
    if (method === "GET" && /^\/pages\/[^/]+\/refresh\/reviews$/u.test(path))
      return route.fulfill({ json: null });
    // Pages saved before their words were kept (#865).
    if (method === "GET" && /^\/sources\/[^/]+\/saved-pages$/u.test(path))
      return route.fulfill({ json: [] });
    const scopedSources =
      scope === projectId
        ? sources
        : [
            {
              ...article,
              projectId: scope,
              bibliography: {
                ...article.bibliography,
                title: confirmed("Other project article"),
              },
            },
          ];
    // As the real API: Pages only for a reader that asks for them (#808).
    const scopedItems = (scope === projectId ? items : []).filter(
      ({ kind }: { kind: string }) =>
        kind !== "page" || query.get("includePages") === "true",
    );
    // The real list and snapshot share one order, so the detail's place holds.
    const byListOrder = (a: LibraryItem, b: LibraryItem) => {
      const sort = query.get("sort");
      if (sort === "src") {
        const title = (item: LibraryItem) => {
          const source = scopedSources.find((s) => s.id === item.sourceId);
          return (
            source?.bibliography.title?.value ??
            source?.bibliography.url?.value ??
            source?.sourceIdentity?.canonicalUrl ??
            source?.kind ??
            ""
          ).toLowerCase();
        };
        return (
          title(a).localeCompare(title(b)) ||
          b.createdAt.localeCompare(a.createdAt) ||
          a.id.localeCompare(b.id)
        );
      }
      if (sort === "old")
        return (
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
        );
      // Preserve existing fixture order for the default view.
      return 0;
    };
    if (path === "/library/seen" && method === "POST") {
      libraryVisits.count++;
      const previousSeenAt = seenByProject.get(scope) ?? null;
      const seenAt = libraryVisits.now;
      seenByProject.set(scope, seenAt);
      return route.fulfill({ json: { previousSeenAt, seenAt } });
    }
    if (path === "/item-count" && method === "GET")
      return route.fulfill({ json: { total: scopedItems.length } });
    if (path === "/source-counts" && method === "GET") {
      const hidden = scopedSources.filter(
        (source) => source.hidden === true,
      ).length;
      return route.fulfill({
        json: { visible: scopedSources.length - hidden, hidden },
      });
    }
    if (path === "/sources/snapshot" && method === "GET")
      return route.fulfill({ json: sourceSnapshotRows(scopedSources) });
    if (path === "/items/snapshot" && method === "GET")
      return route.fulfill({
        json: itemSnapshotRows(
          scopedItems.filter(
            (item) =>
              matchesNew(item) &&
              (query.get("hidden") !== "only" || item.hidden === true) &&
              (query.get("hidden") !== "exclude" || item.hidden !== true) &&
              (!kind || item.kind === kind) &&
              (!sourceId || item.sourceId === sourceId) &&
              (!topic || item.topics.includes(topic)) &&
              (!logger || item.createdBy === logger) &&
              (!q || JSON.stringify(item.content).toLowerCase().includes(q)),
          ),
          ["old", "src"].includes(query.get("sort") ?? "")
            ? byListOrder
            : undefined,
        ),
      });
    if (path === "/sources/youtube-lookup" && method === "GET") {
      const videoId = query.get("videoId");
      if (options.lookupLatencyMs)
        await new Promise((resolve) =>
          setTimeout(resolve, options.lookupLatencyMs),
        );
      return route.fulfill({
        json: scopedSources
          .filter(
            (source) =>
              source.kind === "youtube" &&
              (source.sourceIdentity
                ? source.sourceIdentity.provider === "youtube" &&
                  source.sourceIdentity.providerMediaId === videoId &&
                  source.sourceIdentity.canonicalUrl ===
                    `https://www.youtube.com/watch?v=${videoId}`
                : source.providerMediaId === videoId),
          )
          .slice(0, 2),
      });
    }
    if (path === "/sources/keyword-hits" && method === "POST") {
      const { known, ...input } = SourceKeywordHitsReadRequestSchema.parse(
        req.postDataJSON(),
      );
      sourceQueries.push(
        new URLSearchParams(
          Object.entries(input)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)]),
        ),
      );
      const labels = options.keywordFixture
        ? [
            { keywordId: id(9800), label: "Canopy" },
            { keywordId: id(9801), label: "Council" },
          ]
        : [];
      const textFor = (source: LibrarySource) =>
        source.id === articleId && !options.failedArticle
          ? (options.articleBody ?? articleText)
          : source.id === audioId && options.keywordAudio
            ? keywordAudioSegments.map(({ text }) => text).join(" ")
            : "";
      const countsFor = (source: LibrarySource) =>
        labels.flatMap(({ keywordId, label }) => {
          const count = keywordTerms(textFor(source)).filter(
            (term) => term === label.toLowerCase(),
          ).length;
          return count ? [{ keywordId, occurrenceCount: count }] : [];
        });
      const rows: SourceKeywordHitsPage["rows"] = scopedSources.flatMap(
        (source) => {
          if (
            Boolean(source.hidden) !== (input.hidden === "only") ||
            (input.kind && source.kind !== input.kind) ||
            (input.subtype &&
              (source.details as { subtype?: string }).subtype !==
                input.subtype) ||
            (input.q &&
              !(source.bibliography.title?.value ?? "")
                .toLowerCase()
                .includes(input.q.toLowerCase())) ||
            (input.topic &&
              !scopedItems.some(
                (item) =>
                  item.sourceId === source.id &&
                  item.topics.includes(input.topic!),
              ))
          )
            return [];
          const counts = countsFor(source).filter(
            (count) =>
              !input.selectedKeywordIds.length ||
              input.selectedKeywordIds.includes(count.keywordId),
          );
          if (input.selectedKeywordIds.length && !counts.length) return [];
          const logged = new Map<LibraryItem["kind"], number>();
          for (const item of scopedItems
            .filter((item) => item.sourceId === source.id)
            .sort(
              (a, b) =>
                b.createdAt.localeCompare(a.createdAt) ||
                a.id.localeCompare(b.id),
            ))
            logged.set(item.kind, (logged.get(item.kind) ?? 0) + 1);
          return [
            {
              source: {
                ...source,
                hidden: Boolean(source.hidden),
                loggedCounts: [...logged].map(([kind, count]) => ({
                  kind,
                  count,
                })),
              },
              hits:
                textFor(source) && options.keywordFixture
                  ? {
                      state: "complete" as const,
                      total: counts.reduce(
                        (sum, c) => sum + c.occurrenceCount,
                        0,
                      ),
                      counts,
                      identity: {
                        kind:
                          source.id === audioId
                            ? ("audio" as const)
                            : ("web_page" as const),
                        contentKey:
                          source.id === audioId
                            ? keywordAudioDigest
                            : createHash("sha256")
                                .update(textFor(source))
                                .digest("hex"),
                        matcherVersion: 1,
                      },
                    }
                  : {
                      state: "no_text" as const,
                      total: null,
                      counts: [],
                      identity: null,
                    },
            },
          ];
        },
      );
      if (input.sort === "hits")
        rows.sort(
          (a, b) =>
            (input.direction === "asc" ? 1 : -1) *
            ((a.hits.total ?? 0) - (b.hits.total ?? 0)),
        );
      if (input.sort === "title")
        rows.sort(
          (a, b) =>
            (input.direction === "asc" ? 1 : -1) *
            (a.source.bibliography.title?.value ?? "").localeCompare(
              b.source.bibliography.title?.value ?? "",
            ),
        );
      if (input.sort === "date" && input.direction === "asc") rows.reverse();
      const totals = labels.map((label) => ({
        ...label,
        occurrenceCount: scopedSources
          .filter((s) => !s.hidden)
          .reduce(
            (n, s) =>
              n +
              (countsFor(s).find((c) => c.keywordId === label.keywordId)
                ?.occurrenceCount ?? 0),
            0,
          ),
        sourceCount: scopedSources.filter(
          (s) =>
            !s.hidden &&
            countsFor(s).some((c) => c.keywordId === label.keywordId),
        ).length,
      }));
      const result = {
        projectId: scope,
        query: input,
        keywordSetVersion: 1,
        visibleSourceCount: scopedSources.filter((s) => !s.hidden).length,
        visiblePendingSourceCount: 0,
        visibleErrorSourceCount: 0,
        matchedSourceCount: rows.length,
        totals,
        rows: rows.slice(input.offset, input.offset + input.limit),
      };
      return route.fulfill({
        json: keywordPageDelta(
          SourceKeywordHitsPageSchema.parse({
            ...result,
            revision: createHash("sha256")
              .update(JSON.stringify(result))
              .digest("hex"),
          }),
          known,
        ),
      });
    }
    if (path === "/sources/keyword-first-hit" && method === "POST") {
      const input = SourceKeywordResolveRequestSchema.parse(req.postDataJSON());
      keywordResolveCalls++;
      if (options.keywordStaleOnMount && keywordResolveCalls > 1)
        return route.fulfill({ json: { target: null } });
      const text = options.articleBody ?? articleText;
      const digest = createHash("sha256").update(text).digest("hex");
      const terms = keywordTerms(text);
      const first = terms.findIndex((term) =>
        ["canopy", "council"].some(
          (label, i) =>
            label === term &&
            (!input.query.selectedKeywordIds.length ||
              input.query.selectedKeywordIds.includes(id(9800 + i))),
        ),
      );
      const source = scopedSources.find((s) => s.id === input.sourceId);
      if (
        options.keywordFixture &&
        options.keywordAudio &&
        source?.id === audioId &&
        input.identity.kind === "audio" &&
        input.identity.contentKey === keywordAudioDigest &&
        input.keywordSetVersion === 1 &&
        Boolean(source.hidden) === (input.query.hidden === "only") &&
        (!input.query.selectedKeywordIds.length ||
          input.query.selectedKeywordIds.includes(id(9801)))
      ) {
        return route.fulfill({
          json: {
            target: {
              kind: "audio_keyword",
              projectId: scope,
              sourceId: audioId,
              transcriptSha256: keywordAudioDigest,
              firstTerm: 2,
              aliasPhrase: "council",
              seekMs: 8000,
            },
          },
        });
      }
      const target =
        options.keywordFixture &&
        source?.id === articleId &&
        Boolean(source.hidden) === (input.query.hidden === "only") &&
        input.identity.kind === "web_page" &&
        input.identity.contentKey === digest &&
        input.keywordSetVersion === 1 &&
        first >= 0
          ? {
              kind: "web_keyword",
              projectId: scope,
              sourceId: articleId,
              textSha256: digest,
              firstTerm: first,
              aliasPhrase: terms[first],
            }
          : null;
      return route.fulfill({ json: { target } });
    }
    if (path === "/sources" && method === "GET") {
      sourceQueries.push(query);
      return route.fulfill({
        json: scopedSources
          .filter(
            (source) =>
              (!kind || source.kind === kind) &&
              (query.get("hidden") !== "only" || source.hidden === true) &&
              (query.get("hidden") !== "exclude" || source.hidden !== true) &&
              (source.bibliography.title?.value ?? "")
                .toLowerCase()
                .includes(q) &&
              (!topic ||
                scopedItems.some(
                  (item) =>
                    item.sourceId === source.id && item.topics.includes(topic),
                )),
          )
          .slice(offset, offset + limit)
          .map((source) => {
            if (query.get("includeLoggedCounts") !== "true") return source;
            const counts = new Map<LibraryItem["kind"], number>();
            for (const item of scopedItems
              .filter((item) => item.sourceId === source.id)
              .sort(
                (a, b) =>
                  b.createdAt.localeCompare(a.createdAt) ||
                  a.id.localeCompare(b.id),
              )) {
              counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
            }
            return {
              ...source,
              loggedCounts: [...counts].map(([kind, count]) => ({
                kind,
                count,
              })),
            };
          }),
      });
    }
    if (path === "/sources" && method === "POST") {
      const draft = req.postDataJSON();
      addedSources.push(draft);
      const saved = LibrarySourceSchema.parse({
        kind: draft.kind,
        bibliography: draft.bibliography,
        details: draft.details,
        id: id(950 + addedSources.length),
        projectId,
        addedBy: sessionUserId,
        version: 1,
      });
      sources.unshift(saved);
      return route.fulfill({ json: saved, status: 201 });
    }
    const hiding = /^\/items\/([^/]+)\/hidden$/u.exec(path);
    if (hiding && method === "PUT") {
      const item = items.find((record) => record.id === hiding[1]);
      if (!item) return route.fulfill({ status: 404, json: {} });
      const { hidden, includeHideReceipt } = req.postDataJSON();
      const hideId = hidden && !item.hidden ? itemHideId : null;
      item.hidden = hidden === true;
      item.hiddenAt = item.hidden ? now : null;
      return route.fulfill({
        json: includeHideReceipt ? { item, hideId } : item,
      });
    }
    if (path === "/items" && method === "GET") {
      itemQueries.push(query);
      if (
        sourceId &&
        kind === "quote" &&
        limit === 100 &&
        sources.some(
          (source) => source.id === sourceId && source.kind === "offline",
        )
      ) {
        offlineReadCount.value++;
        if (offlineReadFailure.active)
          return route.fulfill({ status: 503, json: {} });
      }
      if (
        options.delayOfflineRead &&
        sourceId === id(951) &&
        !delayedOfflineRead
      ) {
        delayedOfflineRead = true;
        return route.fulfill({
          json: items.filter(
            (item) => item.sourceId === sourceId && item.id !== id(352),
          ),
        });
      }
      return route.fulfill({
        json: scopedItems
          .filter(
            (item) =>
              matchesNew(item) &&
              (query.get("hidden") !== "only" || item.hidden === true) &&
              (query.get("hidden") !== "exclude" || item.hidden !== true) &&
              (!kind || item.kind === kind) &&
              (!sourceId || item.sourceId === sourceId) &&
              (!topic || item.topics.includes(topic)) &&
              (!logger || item.createdBy === logger) &&
              (!q || JSON.stringify(item.content).toLowerCase().includes(q)),
          )
          .sort(byListOrder)
          .slice(offset, offset + limit),
      });
    }
    const offlineItem = /^\/items\/([^/]+)$/u.exec(path);
    if (offlineItem) {
      const item = items.find((record) => record.id === offlineItem[1]);
      // The real API serves any authorized item by id (the selected Library
      // record is read this way); offline quotes and an explicitly opted-in
      // article quote are editable here.
      if (method === "GET" && query.get("locate") === "true") {
        if (!item || scope !== projectId || item.kind !== "quote")
          return route.fulfill({ status: 404, json: {} });
        const rows = scopedItems.filter(
          (row) => (row.hidden === true) === (item.hidden === true),
        );
        return route.fulfill({
          json: {
            item,
            page: Math.floor(rows.indexOf(item) / libraryPageSize),
          },
        });
      }
      if (method === "GET" && item && scope === projectId)
        return route.fulfill({ json: item });
      const editableArticleQuote =
        item?.kind === "quote" &&
        (item.id === options.editableArticleQuoteId ||
          options.editableArticleQuoteIds?.includes(item.id)) &&
        item.projectId === projectId &&
        item.sourceId === articleId &&
        url.pathname ===
          `/cloud-api/api/projects/${projectId}/items/${item.id}`;
      if (
        item?.kind === "quote" &&
        (editableArticleQuote ||
          sources.some(
            (source) =>
              source.id === item.sourceId && source.kind === "offline",
          ))
      ) {
        if (method === "GET") return route.fulfill({ json: item });
        if (method === "PATCH") {
          const body = req.postDataJSON();
          if (editableArticleQuote)
            articleQuotePatches.push({
              projectId: scope,
              itemId: item.id,
              body,
            });
          if (body.expectedVersion !== item.version)
            return route.fulfill({
              status: 409,
              json: {
                error: {
                  code: "conflict",
                  message: "The saved quote has changed.",
                  retryable: false,
                },
              },
            });
          const updated = LibraryItemSchema.parse({
            ...item,
            content: body.content,
            topics: body.topics ?? item.topics,
            notes: body.notes ?? item.notes,
            version: item.version + 1,
          });
          items[items.indexOf(item)] = updated;
          return route.fulfill({ json: updated });
        }
      }
    }
    if (
      (options.speech || options.localAudio) &&
      path === `/audio/${audioId}`
    ) {
      audioReads.manifest++;
      if (audioUnavailable.manifest)
        return route.fulfill({ status: 404, json: {} });
      return route.fulfill({
        json: {
          durationMs: options.localAudio ? audioDurationMs : 12000,
          playbackDurationMs,
          playbackSha256: audioHash,
          mimeType: "audio/wav",
          origin: options.localAudio
            ? { kind: "file", originalSha256: audioIdentity.sha256 }
            : { kind: "url" },
          peaks: Array.from({ length: 256 }, (_, index) => (index % 8) / 8),
        },
      });
    }
    // Saved before fine waveform detail was kept: the 256 peaks still draw.
    if (
      (options.speech || options.localAudio) &&
      path === `/audio/${audioId}/waveform`
    )
      return route.fulfill({ json: { detail: null } });
    if (
      (options.speech || options.localAudio) &&
      path === `/audio/${audioId}/playback`
    ) {
      audioReads.playback++;
      return audioUnavailable.playback
        ? route.fulfill({ status: 404, json: {} })
        : route.fulfill({ contentType: "audio/wav", body: audio });
    }
    if (path === "/local-processing" && (options.speech || options.localAudio))
      return route.fulfill({
        json: {
          projectId: scope,
          policy: {
            state: options.automaticAudio ? "automatic" : "paused",
            version: 1,
          },
          workload: {
            queuedJobs: 0,
            activeJobs: 0,
            queuedKnownDurationMs: 0,
            activeKnownDurationMs: 0,
            queuedUnknownDurationCount: 0,
            activeUnknownDurationCount: 0,
            unprocessedActiveVideoCount: 0,
          },
        },
      });
    if (
      (options.speech || options.localAudio) &&
      path === `/audio/${audioId}/transcript/status`
    )
      return route.fulfill({
        json: {
          state: audioReady ? "ready" : "pending",
          active: !audioReady && audioReads.recognition > 0,
          attempt: audioReads.recognition,
        },
      });
    if (
      (options.speech || options.localAudio) &&
      path === `/audio/${audioId}/transcript`
    ) {
      if (method === "GET")
        return route.fulfill({
          json: { transcript: audioReady ? fixtureSpeech : null },
        });
      if (method === "POST" && options.automaticAudio) {
        expect(req.postDataJSON()).toEqual({ mode: "url", retry: false });
        audioReads.recognition++;
        await options.automaticAudio.finish;
        audioReady = true;
        return route.fulfill({ json: fixtureSpeech });
      }
      return route.fulfill({ status: 403, json: {} });
    }
    if (path === "/items" && method === "POST") {
      const draft = req.postDataJSON();
      sent.push(draft);
      if (sent.length <= (options.quoteSaveFailures ?? 0))
        return route.fulfill({ status: 503, json: {} });
      const item = LibraryItemSchema.parse({
        kind: draft.kind,
        id: id(
          draft.kind === "audio" ||
            draft.kind === "clip" ||
            sources.some(
              (source) =>
                source.id === draft.sourceId && source.kind === "offline",
            )
            ? 350 + sent.length
            : 350,
        ),
        projectId,
        sourceId: draft.sourceId,
        createdBy: sessionUserId,
        content: draft.content,
        topics: draft.topics,
        notes: draft.notes,
        version: 1,
        createdAt: now,
        updatedAt: now,
      });
      if (
        options.wrongAudioReceipt &&
        draft.kind === "audio" &&
        sent.length === 1
      )
        return route.fulfill({
          json: LibraryItemSchema.parse({ ...item, sourceId: videoId }),
          status: 201,
        });
      items.unshift(item);
      return route.fulfill({ json: item, status: 201 });
    }
    if (path === "/source-discussion-counts")
      return route.fulfill({
        json: Object.fromEntries(
          (query.get("ids") ?? "")
            .split(",")
            .filter((source) => source in counts)
            .map((source) => [source, counts[source]]),
        ),
      });
    const match = /^\/sources\/([^/]+)(.*)$/u.exec(path);
    if (match) {
      const source = sources.find((record) => record.id === match[1]);
      if (!source) return route.fulfill({ status: 404, json: {} });
      // Mirror the scoped catalog endpoint for every admitted/reused video,
      // not just the original fixture. Unknown IDs still refuse; explicit
      // error/mismatch fixtures can override this route.
      if (match[2] === "/youtube-details" && method === "GET") {
        if (
          source.kind !== "youtube" ||
          source.sourceIdentity?.provider !== "youtube"
        )
          return route.fulfill({ status: 404, json: {} });
        return route.fulfill({
          json: {
            sourceId: source.id,
            title:
              source.bibliography.title?.value ??
              source.sourceIdentity.providerMediaId,
            reason: null,
            moments: [],
            url: source.sourceIdentity.canonicalUrl,
          },
        });
      }
      if (match[2] === "" && method === "GET")
        return route.fulfill({ json: source });
      if (match[2] === "" && method === "PATCH") {
        const body = req.postDataJSON();
        expect(body.expectedVersion).toBe(source.version);
        if (typeof body.hidden === "boolean") {
          visibilityRequests.push({
            sourceId: source.id,
            expectedVersion: body.expectedVersion,
            hidden: body.hidden,
          });
          await options.holdHide;
          const failure = options.hideFailures?.[visibilityRequests.length - 1];
          if (failure === "error")
            return route.fulfill({ status: 503, json: {} });
          if (failure === "identity")
            return route.fulfill({
              json: {
                ...source,
                id: id(999),
                hidden: body.hidden,
                version: source.version + 1,
              },
            });
          if (failure === "visibility")
            return route.fulfill({
              json: {
                ...source,
                hidden: !body.hidden,
                version: source.version + 1,
              },
            });
        }
        Object.assign(source.bibliography, body.bibliography);
        if (typeof body.hidden === "boolean") source.hidden = body.hidden;
        source.version += 1;
        return route.fulfill({ json: source });
      }
      if (match[2] === "/extension-captures")
        return route.fulfill({ json: [] });
      if (match[2] === "/discussion" && method === "GET")
        return route.fulfill({
          json: {
            canReply:
              options.discussionCanReply ??
              (!options.reader && options.role !== "viewer"),
            more: false,
            comments: [
              {
                id: id(50),
                authorName: "Reader One",
                body: "Already read",
                createdAt: now,
                unread: false,
              },
              {
                id: id(51),
                authorName: "Reader Two",
                body: "Unread source reply",
                createdAt: now,
                unread: !!counts[source.id]?.unread,
              },
              ...replies
                .filter((reply) => reply.sourceId === source.id)
                .map((reply) => ({
                  id: reply.id,
                  authorName: "Fixture researcher",
                  body: reply.body,
                  createdAt: now,
                  unread: false,
                })),
            ],
          },
        });
      if (match[2] === "/discussion" && method === "POST") {
        const { id, body } = req.postDataJSON();
        replyRequests.push({ sourceId: source.id, id, body });
        const failure = options.replyFailures?.[replyRequests.length - 1];
        if (failure === "error")
          return route.fulfill({ status: 503, json: {} });
        if (failure === "identity")
          return route.fulfill({ json: { id: secondMemberId }, status: 201 });
        if (failure === "malformed")
          return route.fulfill({ json: {}, status: 201 });
        replies.push({ sourceId: source.id, id, body });
        const count = counts[source.id] ?? { total: 0, unread: 0 };
        counts[source.id] = {
          total: count.total + 1,
          unread: count.unread,
        };
        return route.fulfill({ json: { id }, status: 201 });
      }
      if (match[2] === "/discussion/read") {
        expect(req.postDataJSON()).toEqual([id(51)]);
        markReadRequests.push(source.id);
        if (options.markReadWrongScope && markReadRequests.length === 1)
          return route.fulfill({
            json: { [videoId]: { total: 2, unread: 0 } },
          });
        if (markReadRequests.length <= (options.markReadFailures ?? 0))
          return route.fulfill({ status: 503, json: {} });
        counts[source.id] = { total: counts[source.id]?.total ?? 2, unread: 0 };
        return route.fulfill({ json: { [source.id]: counts[source.id] } });
      }
    }
    return route.fulfill({ status: 404, json: {} });
  });
  if (options.desktop) {
    await page.addInitScript(installDesktopCatalogBridge, now);
  }
  await options.beforeOpen?.(sources);
  await page.goto("/");
  if (options.desktop) {
    await expect(
      page.getByLabel("Target project", { exact: true }),
    ).toHaveValue(projectId);
  } else if (!options.attribution?.browserSession) {
    await page
      .getByLabel("Development session credential")
      .fill(`Bearer ${sessionUserId}|fixture:research`);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
  } else {
    await page.locator(`[data-popen="${projectId}"]`).click();
  }
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toBeVisible();
  return {
    renewMembership: () => {
      admissionEpoch++;
    },
    switchAccount: (id: string) => {
      sessionUserId = id;
    },
    sent,
    articleQuotePatches,
    sources,
    items,
    replies,
    markReadRequests,
    sourceQueries,
    itemQueries,
    libraryVisits,
    addedSources,
    offlineReadCount,
    offlineReadFailure,
    visibilityRequests,
    replyRequests,
    audioReads,
    audioUnavailable,
  };
}

test("a second member plays a shared audio preview without the original", async ({
  page,
}) => {
  const { items } = await research(page, {
    localAudio: true,
    reader: true,
    sessionUserId: secondMemberId,
  });
  expect(items.find((item) => item.sourceId === audioId)?.createdBy).toBe(
    userId,
  );
  expect(secondMemberId).not.toBe(userId);
  expect(
    await page.evaluate(() => Reflect.get(window, "researchVideoDesktop")),
  ).toBeUndefined();

  const playbackPath = `/cloud-api/api/projects/${projectId}/audio/${audioId}/playback`;
  const responsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === playbackPath &&
      response.request().method() === "GET",
  );
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const response = await responsePromise;
  expect(await response.request().headerValue("authorization")).toBe(
    `Bearer ${secondMemberId}|fixture:research`,
  );
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("audio/wav");

  const workspace = page.getByRole("region", { name: "Audio workspace" });
  await expect(workspace.locator(".audio-missing-original")).toHaveCount(1);
  await expect(workspace.locator(".audio-missing-original")).toContainText(
    "The original file isn’t on this computer. You can still listen to the first 0:12.0 here.",
  );
  await expect(
    workspace.getByRole("img", { name: "Waveform, 0:32.000" }),
  ).toBeVisible();
  const player = workspace.getByLabel("Audio playback", { exact: true });
  await expect(player).toBeAttached();
  await expect(
    workspace.getByRole("button", { name: "Play audio" }),
  ).toBeVisible();
  await expect
    .poll(() => player.evaluate((audio: HTMLAudioElement) => audio.readyState))
    .toBeGreaterThanOrEqual(1);
  await expect
    .poll(() => player.evaluate((audio: HTMLAudioElement) => audio.duration))
    .toBe(12);
  expect(
    await player.evaluate((audio: HTMLAudioElement) => audio.currentTime),
  ).toBe(0);
  await player.evaluate(async (audio: HTMLAudioElement) => {
    audio.muted = true;
    await audio.play();
  });
  await expect
    .poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime))
    .toBeGreaterThan(0);
});

for (const surface of ["Library", "workspace"] as const) {
  for (const persistent of [false, true]) {
    test(`local audio original retry: ${surface}, ${persistent ? "persistent" : "transient"}`, async ({
      page,
    }) => {
      const { sources } = await research(page, { localAudio: "retry" });
      const source = sources.find(({ id }) => id === audioId)!;
      const originalPath = `/api/projects/${projectId}/local-files/${audioId}/original`;
      let originalRequests = 0;
      let availabilityRequests = 0;
      let completedChecks = 0;
      let checksAtFirstLoad = 0;
      let checksAtSecondLoad = 0;
      let recheckReleased = false;
      let releaseRecheck!: () => void;
      const recheckAllowed = new Promise<void>((resolve) => {
        releaseRecheck = resolve;
      });
      await page.route("**/fixture-audio-availability", async (route) => {
        availabilityRequests += 1;
        if (originalRequests > 0) await recheckAllowed;
        await route.fulfill({ json: { status: "available" } });
        completedChecks += 1;
      });
      await page.route(`**${originalPath}`, (route) => {
        originalRequests += 1;
        if (originalRequests === 1) checksAtFirstLoad = availabilityRequests;
        if (originalRequests === 2) checksAtSecondLoad = availabilityRequests;
        return persistent || originalRequests === 1
          ? route.fulfill({ status: 503, body: "busy" })
          : route.fulfill({
              contentType: "audio/wav",
              body: retryOriginalAudio,
            });
      });
      await page.evaluate(
        ({ source, userId }) => {
          Object.assign(window, {
            researchVideoDesktop: {
              async chooseLocalFile() {
                return source;
              },
              async request(input: {
                target: "cloud" | "local";
                path: string;
                method: string;
              }) {
                if (
                  input.target === "local" &&
                  input.path.endsWith("/availability")
                ) {
                  const response = await fetch("/fixture-audio-availability");
                  return {
                    status: response.status,
                    body: await response.text(),
                    contentType: "application/json",
                  };
                }
                if (input.target !== "cloud")
                  return { status: 404, body: "{}" };
                const response = await fetch("/cloud-api" + input.path, {
                  method: input.method,
                  headers: {
                    authorization: `Bearer ${userId}|fixture:research`,
                  },
                });
                const contentType =
                  response.headers.get("content-type") ?? "application/json";
                if (contentType.startsWith("audio/"))
                  return {
                    status: response.status,
                    contentType,
                    body: "",
                    bytes: new Uint8Array(await response.arrayBuffer()),
                  };
                return {
                  status: response.status,
                  contentType,
                  body: await response.text(),
                };
              },
            },
          });
        },
        { source, userId },
      );
      try {
        if (surface === "Library") {
          await page
            .getByRole("navigation", { name: "Research", exact: true })
            .locator(LIBRARY_TAB)
            .click();
          await page
            .getByRole("option")
            .filter({ hasText: "Ambient audio" })
            .click();
        } else {
          await page
            .getByRole("button", { name: "Fixture audio", exact: true })
            .click();
        }
        const detail =
          surface === "Library"
            ? page.getByRole("region", { name: "Library item detail" })
            : page.getByRole("region", { name: "Audio workspace" });
        const audio = detail.getByLabel("Audio playback", { exact: true });
        const preview =
          surface === "Library"
            ? detail.getByText(/Shared preview ·/u)
            : detail.locator(".audio-missing-original");
        const notice =
          surface === "Library"
            ? detail.getByText(
                "The original could not be played. Showing the shared preview.",
                { exact: true },
              )
            : preview.getByText(/The original file has moved/);
        const selection = detail.getByRole("button", {
          name: "Play selection",
          exact: true,
        });

        // The first failure starts a recheck, but its response is held. Only
        // the preview should load while the completed-check count is unchanged.
        await expect.poll(() => originalRequests).toBe(1);
        await expect
          .poll(() => availabilityRequests)
          .toBeGreaterThan(checksAtFirstLoad);
        await expect(preview).toBeVisible();
        await expect(notice).toBeVisible();
        await expect(audio).toHaveAttribute("src", /^blob:/u);
        await expect
          .poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration))
          .toBe(2);
        if (surface === "Library") await expect(selection).toBeDisabled();
        else {
          await expect(selection).toHaveCount(0);
          await expect(detail.locator("form.audio-form")).toHaveCount(0);
        }
        if (surface === "Library") {
          const player = detail.locator(".audio-player");
          await expect(detail.locator(".audio-player + p")).toHaveText(
            "Ambient audio",
          );
          await expect(selection).toHaveCSS("height", "30px");
          await expect(selection).toHaveCSS("font-size", "12.5px");
          await expect(selection).toHaveCSS("opacity", "0.5");
          await expect(preview).toHaveCSS("font-size", "12px");
          await expect(player.locator(".audio-time-labels")).toHaveCSS(
            "color",
            "rgb(154, 161, 171)",
          );
        }
        expect(originalRequests).toBe(1);
        expect(availabilityRequests).toBeGreaterThan(checksAtFirstLoad);
        recheckReleased = true;
        releaseRecheck();

        await expect.poll(() => originalRequests).toBeGreaterThanOrEqual(2);
        if (persistent) {
          // A successful check after the second failed load must not trigger a
          // third attempt, nor should a further explicit focus recheck.
          await expect
            .poll(() => completedChecks)
            .toBeGreaterThan(checksAtSecondLoad);
          await expect(preview).toBeVisible();
          await expect(notice).toBeVisible();
          await expect(audio).toHaveAttribute("src", /^blob:/u);
          await expect
            .poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration))
            .toBe(2);
          if (surface === "Library") await expect(selection).toBeDisabled();
          else {
            await expect(selection).toHaveCount(0);
            await expect(detail.locator("form.audio-form")).toHaveCount(0);
          }
          const beforeFocus = availabilityRequests;
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await expect.poll(() => completedChecks).toBeGreaterThan(beforeFocus);
          await page.waitForTimeout(1000);
          expect(originalRequests).toBe(2);
        } else {
          await expect(audio).toHaveAttribute("src", originalPath);
          await expect
            .poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration))
            .toBe(12);
          await expect(preview).toHaveCount(0);
          await expect(notice).toHaveCount(0);
          await expect(selection).toBeEnabled();
        }
        await audio.evaluate(async (el: HTMLAudioElement) => {
          el.muted = true;
          await el.play();
        });
        await expect
          .poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime))
          .toBeGreaterThan(0);
        if (persistent) {
          expect(originalRequests).toBe(2);
          await expect(audio).toHaveAttribute("src", /^blob:/u);
          await expect(preview).toBeVisible();
        }
        if (surface === "Library")
          await expect(
            detail.getByText("Original available on this Mac"),
          ).toBeVisible();
        else if (!persistent)
          await expect(detail.getByLabel("More for this sound")).toBeVisible();
      } catch (error) {
        // Distinguish a guard regression from unrelated browser/setup failures.
        console.error(
          `audio retry failure: attempts=${originalRequests} released=${recheckReleased}`,
        );
        throw error;
      } finally {
        releaseRecheck();
      }
    });
  }
}

test("#914 Web keyboard-only add, log and find a clip", async ({ page }) => {
  const { sent, addedSources } = await research(page, { localVideo: true });
  const derivative = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
    (route) => route.fulfill({ contentType: "video/mp4", body: derivative }),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/transcript`,
    (route) =>
      route.fulfill({
        json: {
          transcript: {
            original: localVideoIdentity,
            language: "en",
            model: "fixture",
            timingPrecision: "cue",
            segments: [{ startMs: 1000, endMs: 2000, text: "Local footage" }],
          },
        },
      }),
  );

  // Session and routes are fixture setup. From here no pointer, locator.focus,
  // fill, or synthetic DOM focus/activation is allowed.
  async function tabTo(target: Locator) {
    await expect(target).toBeVisible();
    await expect(target).toHaveAccessibleName(/\S/);
    for (let i = 0; i < 100; i++) {
      if (await target.evaluate((el) => el.ownerDocument.activeElement === el))
        return;
      await page.keyboard.press("Tab");
    }
    await expect(target).toBeFocused();
  }
  async function activate(target: Locator) {
    await tabTo(target);
    await page.keyboard.press("Enter");
  }
  async function enter(target: Locator, value: string) {
    await tabTo(target);
    await page.keyboard.press("Control+a");
    await page.keyboard.type(value);
    await expect(target).toHaveValue(value);
  }

  const sources = page.getByRole("region", { name: "Research sources" });
  const add = sources.getByRole("button", { name: "+ Add source" });
  await tabTo(add);
  await expect(add).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  const dialog = sources.getByRole("dialog", { name: "Add a source" });
  const link = dialog.getByLabel("Link", { exact: true });
  await expect(link).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  await activate(add);
  await expect(link).toBeFocused();
  const submit = dialog.getByRole("button", {
    name: "Add source",
    exact: true,
  });
  await expect(submit).toHaveAccessibleDescription("Enter a link first.");
  const url = "https://example.org/keyboard-research";
  await page.keyboard.type(url);
  await expect(submit).toHaveAccessibleDescription("");
  await activate(submit);
  await expect(dialog).toHaveCount(0);
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await expect(workspace).toHaveCount(0);
  await expect(add).toBeFocused();
  await activate(sources.locator(`[data-srow="${id(951)}"] [data-f="stitle"]`));
  await expect(workspace.getByRole("heading").first()).toContainText(url);
  expect(addedSources).toEqual([
    expect.objectContaining({
      details: expect.objectContaining({ submittedUrl: url }),
    }),
  ]);

  await activate(
    workspace.getByRole("button", { name: /^(← Sources|Back to Sources)$/ }),
  );
  await activate(
    page.getByRole("button", { name: "Fixture local_video", exact: true }),
  );
  const video = page.getByLabel("Shared video preview", { exact: true });
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.duration))
    .toBe(4);
  await enter(
    page.getByLabel("Title", { exact: true }).first(),
    "Keyboard research clip",
  );
  await enter(page.getByLabel("In (seconds)"), "1");
  await enter(page.getByLabel("Out (seconds)"), "2");
  await enter(page.getByLabel("Topics (comma separated)"), "Keyboard");
  await enter(
    page.getByRole("textbox", { name: "Notes", exact: true }),
    "Keyboard-only fixture",
  );
  await activate(page.getByRole("button", { name: "Log clip", exact: true }));
  await expect(
    page.getByRole("status").filter({ hasText: "Clip saved to Library." }),
  ).toBeVisible();
  expect(sent).toEqual([
    expect.objectContaining({
      kind: "clip",
      sourceId: localVideoId,
      content: expect.objectContaining({
        title: "Keyboard research clip",
        startMs: 1000,
        endMs: 2000,
      }),
    }),
  ]);

  await activate(
    page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB),
  );
  const library = page.getByRole("region", { name: "Research library" });
  const row = library.getByRole("option", { name: /Keyboard research clip/ });
  await expect(row).toBeVisible();
  // Library is a roving-tabindex listbox. Enter the list, then use ArrowDown
  // if its active option is not already the newly logged clip.
  await tabTo(library.locator('[role="option"][tabindex="0"]'));
  await page.keyboard.press("Home");
  for (let i = 0; i < 100; i++) {
    if (await row.evaluate((el) => el.ownerDocument.activeElement === el))
      break;
    await page.keyboard.press("ArrowDown");
  }
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("region", { name: "Library item detail" }),
  ).toContainText("Keyboard research clip");
});

test("#914 every dialog here takes focus and gives it back to its opener", async ({
  page,
}) => {
  await research(page, { failedArticle: true });
  await page.route(
    `**/cloud-api/api/projects/${projectId}/sources/${articleId}/reason`,
    (route) =>
      route.fulfill({
        json: {
          projectId,
          sourceId: articleId,
          reasonVersion: 0,
          reason: null,
        },
      }),
  );
  const sources = page.getByRole("region", { name: "Research sources" });
  const workspace = page.getByRole("region", { name: "Source workspace" });
  // Opens with Enter, checks focus moved in, closes, and checks it came back.
  async function returns(
    opener: Locator,
    dialog: Locator,
    close: () => Promise<void> = () => page.keyboard.press("Escape"),
  ) {
    await opener.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect
      .poll(() =>
        dialog.evaluate((el) => el.contains(el.ownerDocument.activeElement)),
      )
      .toBe(true);
    await close();
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  }

  const add = sources.getByRole("button", { name: "+ Add source" });
  const adding = sources.getByRole("dialog", { name: "Add a source" });
  await returns(add, adding);
  for (const tab of ["Search YouTube", "File", "Typed", "PDF"])
    await returns(add, adding, async () => {
      await adding.getByRole("tab", { name: tab, exact: true }).press("Enter");
      await page.keyboard.press("Escape");
    });
  const bulk = page.getByRole("dialog", { name: /bulk|batch|links/i });
  await add.press("Enter");
  await adding.getByRole("button", { name: "Bulk add" }).press("Enter");
  await expect(bulk).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bulk).toBeHidden();
  await expect(add).toBeFocused();

  await sources
    .getByRole("button", { name: "A fixture article", exact: true })
    .press("Enter");
  await returns(
    page.getByRole("button", { name: /^Comments/ }),
    page.getByRole("dialog", { name: "Source comments" }),
  );
  await returns(
    page.getByRole("button", { name: /Why this|Why added/ }),
    page.getByRole("dialog", { name: "Why this source is here" }),
  );
  const editor = page.getByRole("region", { name: "Typed quotes" });
  await returns(
    page.getByRole("button", { name: "Type a quote instead" }),
    editor,
    () =>
      editor.getByRole("button", { name: "Close", exact: true }).press("Enter"),
  );

  await workspace
    .getByRole("button", { name: /^(← Sources|Back to Sources)$/ })
    .press("Enter");
  await sources
    .getByRole("button", { name: "Fixture offline", exact: true })
    .press("Enter");
  await returns(
    workspace.getByRole("button", { name: "Type a quote" }),
    workspace.getByRole("dialog", { name: "Type a quote" }),
  );
});

test("#1263 a local clip note survives citation save, reload and close warnings, and Back to Sources", async ({
  page,
}) => {
  await research(page, { localVideo: true });
  const open = page.getByRole("button", {
    name: "Fixture local_video",
    exact: true,
  });
  await open.click();
  const note = page.getByRole("textbox", { name: "Notes", exact: true });
  await note.fill("Keep this local clip note");
  await page.getByLabel("Publisher", { exact: true }).fill("Revised Press");
  await page.getByRole("button", { name: "Save citation" }).click();
  await expect(page.getByText("Citation saved.")).toBeVisible();

  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.type());
    await dialog.dismiss();
  });
  await page.evaluate(() => window.setTimeout(() => location.reload(), 0));
  await expect.poll(() => dialogs).toEqual(["beforeunload"]);
  await expect(note).toHaveValue("Keep this local clip note");
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => dialogs).toEqual(["beforeunload", "beforeunload"]);
  await expect(note).toHaveValue("Keep this local clip note");

  await page
    .getByRole("button", { name: "Back to Sources", exact: true })
    .click();
  await open.click();
  await expect(note).toHaveValue("Keep this local clip note");
});

test("plays a shared local video preview and logs a cue-backed clip in Library", async ({
  page,
}) => {
  const { sent } = await research(page, { localVideo: true });
  const derivative = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
    (route) => route.fulfill({ contentType: "video/mp4", body: derivative }),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/transcript`,
    (route) =>
      route.fulfill({
        json: {
          transcript: {
            original: localVideoIdentity,
            language: "en",
            model: "fixture",
            timingPrecision: "cue",
            segments: [{ startMs: 1000, endMs: 2000, text: "Local footage" }],
          },
        },
      }),
  );
  await page
    .getByRole("button", { name: "Fixture local_video", exact: true })
    .click();
  const video = page.getByLabel("Shared video preview", { exact: true });
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.duration))
    .toBe(4);
  await video.evaluate(async (element: HTMLVideoElement) => {
    element.muted = true;
    await element.play();
  });
  await expect
    .poll(() =>
      video.evaluate((element: HTMLVideoElement) => element.currentTime),
    )
    .toBeGreaterThan(0);
  await expect(
    page.getByText("Approximate cue timing.", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Local", exact: true }).click();
  await page
    .getByRole("button", { name: "footage", exact: true })
    .click({ modifiers: ["Shift"] });
  await expect(page.getByLabel("In (seconds)")).toHaveValue("1");
  await expect(page.getByLabel("Out (seconds)")).toHaveValue("2");
  await page.getByLabel("Title", { exact: true }).first().fill("Local angle");
  await page.getByLabel("Topics (comma separated)").fill("Evidence");
  await page.getByLabel("Notes", { exact: true }).fill("Use in the opening");
  await page.getByRole("button", { name: "Log clip", exact: true }).click();
  await expect(page.getByText("Clip saved to Library.")).toBeVisible();
  expect(sent).toEqual([
    expect.objectContaining({
      kind: "clip",
      sourceId: localVideoId,
      topics: ["Evidence"],
      notes: "Use in the opening",
      content: {
        startMs: 1000,
        endMs: 2000,
        title: "Local angle",
        text: "Local footage",
        transcriptSelection: {
          startMs: 1000,
          endMs: 2000,
          timingPrecision: "cue",
        },
      },
    }),
  ]);
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await expect(
    page
      .getByRole("region", { name: "Research library" })
      // The r14 row shows a clip's words; its title is in the detail.
      .getByRole("option", { name: /\u201CLocal footage\u201D/u }),
  ).toBeVisible();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`registers and relinks a local original through the desktop picker bridge at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    // Six staged picks, three confirmation attempts and three relinks now
    // share one scenario. Allow the full sequence on the shared runner;
    // leave the normal individual assertion deadlines in place.
    test.setTimeout(60_000);
    await page.setViewportSize(viewport);
    const { sources } = await research(page, { localVideo: true });
    const source = sources.find(({ id }) => id === localVideoId)!;
    const asset = await readFile(
      new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
    );
    const original = `/api/projects/${projectId}/local-files/${localVideoId}/original`;
    await page.route(`**${original}`, (route) =>
      route.fulfill({ contentType: "video/mp4", body: asset }),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
      (route) => route.fulfill({ contentType: "video/mp4", body: asset }),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/transcript`,
      (route) => route.fulfill({ json: { transcript: null } }),
    );
    await page.evaluate(
      ({ source, userId, firstToken, secondToken }) => {
        const picks: { projectId: string; sourceId?: string }[] = [];
        let linked = false;
        const commits: { projectId: string; token: string }[] = [];
        const discards: typeof commits = [];
        let selected: { token: string; name: string } | null = null;
        let registrations = 0;
        let pickNumber = 0;
        let relinks = 0;
        Object.assign(window, {
          localFileTestPicks: picks,
          localFileTestCommits: commits,
          localFileTestDiscards: discards,
          researchVideoDesktop: {
            async pickLocalFile(input: { projectId: string }) {
              picks.push(input);
              if (++pickNumber === 1 || pickNumber === 4)
                return await new Promise<null>((resolve) => {
                  Object.assign(window, {
                    cancelLocalFileTestPick: () => resolve(null),
                  });
                });
              selected =
                pickNumber === 5
                  ? { token: secondToken, name: "replacement.wav" }
                  : { token: firstToken, name: "synthetic-4s.mp4" };
              return selected;
            },
            async discardLocalFile(input: (typeof discards)[number]) {
              discards.push(input);
              if (selected?.token === input.token) selected = null;
            },
            async commitLocalFile(input: (typeof commits)[number]) {
              commits.push(input);
              if (selected?.token !== input.token)
                throw new Error("Stale fixture selection");
              if (++registrations === 1) {
                selected = null;
                return { ...source, projectId: userId };
              }
              if (registrations === 2)
                throw new Error("Fixture retry required");
              selected = null;
              return source;
            },
            async chooseLocalFile(input: (typeof picks)[number]) {
              picks.push(input);
              if (!input.sourceId)
                throw new Error("Combined registration is forbidden");
              if (++relinks === 1)
                throw new Error(
                  "This file does not match the registered original.",
                );
              if (relinks === 2) return { ...source, id: userId };
              linked = true;
              return source;
            },
            async request(input: {
              target: "cloud" | "local";
              path: string;
              method: string;
              body?: string;
            }) {
              if (
                input.target === "local" &&
                input.path.endsWith("/availability")
              )
                return {
                  status: 200,
                  body: JSON.stringify({
                    status: linked ? "available" : "relink_required",
                  }),
                  contentType: "application/json",
                };
              if (input.target !== "cloud") return { status: 404, body: "{}" };
              const response = await fetch("/cloud-api" + input.path, {
                method: input.method,
                headers: {
                  authorization: `Bearer ${userId}|fixture:research`,
                  "content-type": "application/json",
                },
                body: input.body ?? null,
              });
              const contentType =
                response.headers.get("content-type") ?? "application/json";
              if (contentType === "video/mp4")
                return {
                  status: response.status,
                  contentType,
                  body: "",
                  bytes: new Uint8Array(await response.arrayBuffer()),
                };
              return {
                status: response.status,
                contentType,
                body: await response.text(),
              };
            },
          },
        });
      },
      { source, userId, firstToken: id(501), secondToken: id(502) },
    );
    const catalog = page.getByRole("region", { name: "Research sources" });
    const add = catalog.getByRole("button", { name: "+ Add source" });
    const dialog = catalog.getByRole("dialog", { name: "Add a source" });
    const picks = () =>
      page.evaluate(() => Reflect.get(window, "localFileTestPicks"));
    const commits = () =>
      page.evaluate(() => Reflect.get(window, "localFileTestCommits"));
    const discards = () =>
      page.evaluate(() => Reflect.get(window, "localFileTestDiscards"));
    const confirm = dialog.getByRole("button", {
      name: "Add by reference",
      exact: true,
    });
    const openFile = async () => {
      await add.click();
      await dialog.getByRole("tab", { name: "File", exact: true }).click();
      const panel = dialog.getByRole("group", {
        name: "Choose a file on this Mac",
        exact: true,
      });
      await expect(panel).toBeVisible();
      await expect(confirm).toBeDisabled();
      await expect(panel).toContainText("available shared previews");
      await expect(panel.getByRole("radio")).toHaveCount(0);
      await expect(
        panel.getByRole("button", { name: "File from this Mac" }),
      ).toBeInViewport();
      return panel;
    };
    const panel = await openFile();
    const picker = panel.getByRole("button", { name: "File from this Mac" });
    await expect(picker).toHaveCSS("height", "30px");
    await expect(picker).toHaveCSS("font-size", "12.5px");
    await expect(picker).toHaveCSS("font-weight", "600");
    await test.info().attach("desktop-file-add", {
      body: await dialog.screenshot(),
      contentType: "image/png",
    });
    expect(await picks()).toEqual([]);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await picks()).toEqual([]);
    await expect(add).toBeFocused();
    await openFile();
    const pick = panel.getByRole("button", { name: "File from this Mac" });
    await pick.click();
    await expect(
      dialog.getByText("Choose a file in the Mac picker."),
    ).toBeVisible();
    expect(await picks()).toEqual([{ projectId }]);
    expect(await commits()).toEqual([]);
    await expect(confirm).toBeDisabled();
    await page.evaluate(() => Reflect.get(window, "cancelLocalFileTestPick")());
    await expect(pick).toBeEnabled();
    await expect(dialog).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expect(page).not.toHaveURL(/sourceId=/);
    await pick.click();
    await expect(panel.getByText("Selected: synthetic-4s.mp4")).toBeVisible();
    await expect(confirm).toBeEnabled();
    expect(await commits()).toEqual([]);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(add).toBeFocused();
    await expect.poll(discards).toEqual([{ projectId, token: id(501) }]);
    await openFile();
    await expect(panel.getByText("Selected: synthetic-4s.mp4")).toHaveCount(0);
    await pick.click();
    await expect(panel.getByText("Selected: synthetic-4s.mp4")).toBeVisible();
    await pick.click();
    await expect(
      dialog.getByText("Choose a file in the Mac picker."),
    ).toBeVisible();
    await page.evaluate(() => Reflect.get(window, "cancelLocalFileTestPick")());
    await expect(confirm).toBeEnabled();
    await expect(panel.getByText("Selected: synthetic-4s.mp4")).toBeVisible();
    await pick.click();
    await expect(panel.getByText("Selected: replacement.wav")).toBeVisible();
    expect(await commits()).toEqual([]);
    await confirm.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Source does not belong to the selected project or workspace",
    );
    await expect(confirm).toBeDisabled();
    await expect(page).not.toHaveURL(/sourceId=/);
    await pick.click();
    await expect(panel.getByText("Selected: synthetic-4s.mp4")).toBeVisible();
    await confirm.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Fixture retry required",
    );
    await expect(panel.getByText("Selected: synthetic-4s.mp4")).toBeVisible();
    await confirm.click();
    expect(await commits()).toEqual([
      { projectId, token: id(502) },
      { projectId, token: id(501) },
      { projectId, token: id(501) },
    ]);
    await expect(dialog).toHaveCount(0);
    await catalog
      .locator(`[data-srow="${localVideoId}"] [data-f="stitle"]`)
      .click();
    await expect(page.getByText("Relink required on this Mac")).toBeVisible();
    await expect(
      page.getByLabel("Shared video preview", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Relink", exact: true }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "does not match" }),
    ).toBeVisible();
    await expect(page.getByText("Relink required on this Mac")).toBeVisible();
    await page.getByRole("button", { name: "Relink", exact: true }).click();
    await expect(
      page.getByRole("alert").filter({
        hasText: "Source does not belong to the selected project or workspace",
      }),
    ).toBeVisible();
    await expect(page.getByText("Relink required on this Mac")).toBeVisible();
    await expect(
      page.getByLabel("Shared video preview", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Relink", exact: true }).click();
    await expect(
      page.getByText("Original available on this Mac"),
    ).toBeVisible();
    const player = page.getByLabel("Original video", { exact: true });
    await expect(player).toHaveAttribute("src", original);
    await expect
      .poll(() =>
        player.evaluate((element: HTMLVideoElement) => element.duration),
      )
      .toBe(4);
    expect(
      await page.evaluate(() => Reflect.get(window, "localFileTestPicks")),
    ).toEqual([
      ...Array.from({ length: 6 }, () => ({ projectId })),
      { projectId, sourceId: localVideoId },
      { projectId, sourceId: localVideoId },
      { projectId, sourceId: localVideoId },
    ]);
  });
}

for (const desktop of [false, true])
  for (const fits of [true, false])
    test(`#825 Open source on a local clip ${fits ? "chooses its saved range" : "says its range no longer fits"} (${desktop ? "Desktop" : "Web"})`, async ({
      page,
    }) => {
      const { items } = await research(page, { localVideo: true, desktop });
      const index = items.findIndex(
        ({ kind, sourceId }) => kind === "clip" && sourceId === localVideoId,
      );
      if (!fits)
        items[index] = LibraryItemSchema.parse({
          ...items[index]!,
          content: {
            startMs: 31_000,
            endMs: 33_000,
            title: "Saved local range",
          },
        });
      const derivative = await readFile(
        new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
      );
      await page.route(
        `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
        (route) =>
          route.fulfill({ contentType: "video/mp4", body: derivative }),
      );
      await page
        .getByRole("navigation", { name: "Research", exact: true })
        .locator(LIBRARY_TAB)
        .click();
      await page
        .getByRole("option")
        .filter({ hasText: "Saved local range" })
        .click();
      await page
        .getByRole("region", { name: "Library item detail" })
        .getByRole("button", { name: "Open source" })
        .click();
      const [from, to] = [
        page.getByLabel("In (seconds)"),
        page.getByLabel("Out (seconds)"),
      ];
      const play = page.getByRole("button", { name: "Play saved range" });
      if (!fits) {
        await expect(
          page.getByText(
            "The saved source range is outside the known video duration or has changed.",
          ),
        ).toBeVisible();
        await expect(from).toHaveValue("0");
        await expect(to).toHaveValue("32");
        await expect(play).toHaveCount(0);
        return;
      }
      await expect(from).toHaveValue("1");
      await expect(to).toHaveValue("2");
      await expect(play).toBeEnabled();
      await expect(
        page.getByText("Opened at the saved clip range."),
      ).toBeVisible();
      const video = page.getByLabel("Shared video preview", { exact: true });
      const time = () =>
        video.evaluate((element: HTMLVideoElement) => element.currentTime);
      await expect.poll(time).toBe(1);
      // A later choice stands: the opening range is applied only once.
      await from.fill("0.5");
      await video.evaluate((element: HTMLVideoElement) => {
        element.currentTime = 3;
      });
      await expect.poll(time).toBe(3);
      await expect(from).toHaveValue("0.5");
    });

test("shows a missing local original beside a saved clip in Library and relinks it", async ({
  page,
}) => {
  const { sources } = await research(page, { localVideo: true });
  const source = sources.find(({ id }) => id === localVideoId)!;
  const asset = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
    (route) => route.fulfill({ contentType: "video/mp4", body: asset }),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/thumbnail`,
    (route) => route.fulfill({ status: 404, json: {} }),
  );
  await page.evaluate(
    ({ source, userId }) => {
      let linked = false;
      Object.assign(window, {
        researchVideoDesktop: {
          async chooseLocalFile() {
            linked = true;
            return source;
          },
          async request(input: {
            target: "cloud" | "local";
            path: string;
            method: string;
          }) {
            if (
              input.target === "local" &&
              input.path.endsWith("/availability")
            )
              return {
                status: 200,
                body: JSON.stringify({
                  status: linked ? "available" : "relink_required",
                }),
                contentType: "application/json",
              };
            if (input.target !== "cloud") return { status: 404, body: "{}" };
            const response = await fetch("/cloud-api" + input.path, {
              method: input.method,
              headers: { authorization: `Bearer ${userId}|fixture:research` },
            });
            const contentType =
              response.headers.get("content-type") ?? "application/json";
            if (
              contentType.startsWith("video/") ||
              contentType.startsWith("image/")
            )
              return {
                status: response.status,
                contentType,
                body: "",
                bytes: new Uint8Array(await response.arrayBuffer()),
              };
            return {
              status: response.status,
              contentType,
              body: await response.text(),
            };
          },
        },
      });
    },
    { source, userId },
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await page
    .getByRole("option")
    .filter({ hasText: "Saved local range" })
    .click();
  const detail = page.getByRole("region", {
    name: "Library item detail",
  });
  await expect(detail.getByText("Relink required on this Mac")).toBeVisible();
  await detail.getByRole("button", { name: "Relink", exact: true }).click();
  await expect(
    detail.getByText("Original available on this Mac"),
  ).toBeVisible();
});

test("a failed original request rechecks availability, offers Relink and keeps the preview playing", async ({
  page,
}) => {
  const { sources } = await research(page, { localVideo: true });
  const source = sources.find(({ id }) => id === localVideoId)!;
  const asset = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  await page.route(
    `**/api/projects/${projectId}/local-files/${localVideoId}/playable?*`,
    (route) => route.fulfill({ status: 503, body: "conversion unavailable" }),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
    (route) => route.fulfill({ contentType: "video/mp4", body: asset }),
  );
  await page.route(
    `**/api/projects/${projectId}/local-files/${localVideoId}/original`,
    async (route) => {
      await page.evaluate(() => Reflect.set(window, "originalMoved", true));
      await route.fulfill({ status: 409, body: "moved" });
    },
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/thumbnail`,
    (route) => route.fulfill({ status: 404, json: {} }),
  );
  await page.evaluate(
    ({ source, userId }) => {
      let linked = false;
      Reflect.set(window, "originalMoved", false);
      Object.assign(window, {
        researchVideoDesktop: {
          async chooseLocalFile() {
            linked = true;
            return source;
          },
          async request(input: {
            target: "cloud" | "local";
            path: string;
            method: string;
          }) {
            if (
              input.target === "local" &&
              input.path.endsWith("/availability")
            )
              return {
                status: 200,
                body: JSON.stringify({
                  status:
                    linked || !Reflect.get(window, "originalMoved")
                      ? "available"
                      : "relink_required",
                }),
                contentType: "application/json",
              };
            if (input.target !== "cloud") return { status: 404, body: "{}" };
            const response = await fetch("/cloud-api" + input.path, {
              method: input.method,
              headers: { authorization: `Bearer ${userId}|fixture:research` },
            });
            const contentType =
              response.headers.get("content-type") ?? "application/json";
            if (
              contentType.startsWith("video/") ||
              contentType.startsWith("image/")
            )
              return {
                status: response.status,
                contentType,
                body: "",
                bytes: new Uint8Array(await response.arrayBuffer()),
              };
            return {
              status: response.status,
              contentType,
              body: await response.text(),
            };
          },
        },
      });
    },
    { source, userId },
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await page
    .getByRole("option")
    .filter({ hasText: "Saved local range" })
    .click();
  const detail = page.getByRole("region", {
    name: "Library item detail",
  });
  await expect(detail.getByText("Relink required on this Mac")).toBeVisible();
  await expect(
    detail.getByRole("button", { name: "Relink", exact: true }),
  ).toBeVisible();
  await expect(
    detail.getByText(
      "The original could not be played. Showing the shared preview.",
    ),
  ).toBeVisible();
  const preview = detail.getByLabel("Shared video preview", { exact: true });
  await expect(preview).toBeVisible();
  await preview.evaluate(async (element: HTMLVideoElement) => {
    element.muted = true;
    await element.play();
  });
  await expect
    .poll(() =>
      preview.evaluate((element: HTMLVideoElement) => element.currentTime),
    )
    .toBeGreaterThan(0);
});

test("a clip with approximate times follows the night: waiting, tightening, then set In and Out by ear", async ({
  page,
}) => {
  const { items } = await research(page);
  const clip = items.find((item) => item.kind === "clip")!;
  const trackId = id(991);
  const native = {
    role: "native",
    language: "en",
    text: "A clip excerpt and more",
    trackId,
    trackVersion: 1,
    timingPrecision: "cue",
  };
  const createdAt = new Date().toISOString();
  let wordTiming: "waiting" | "running" | "settled" | undefined;
  await page.route(`**/api/projects/${projectId}/clips/${clip.id}`, (route) =>
    route.fulfill({
      json: ClipCandidateSchema.parse({
        id: clip.id,
        projectId,
        catalogVideoId: videoId,
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "A fixture video",
        },
        selection: {
          trackId,
          transcriptVersion: 1,
          firstSegmentId: id(992),
          lastSegmentId: id(992),
          firstTokenId: id(994),
          lastTokenId: id(995),
          transcriptStartMs: 0,
          transcriptEndMs: 2000,
          exportStartMs: 0,
          exportEndMs: 2000,
          text: "A clip excerpt",
          timingPrecision: "cue",
        },
        languageEvidence: {
          schemaVersion: 2,
          native,
          english: { ...native, role: "english" },
        },
        notes: "",
        tags: [],
        researchStatus: "candidate",
        exportStatus: "not_requested",
        createdBy: userId,
        version: 1,
        ...(wordTiming ? { wordTiming } : {}),
        createdAt,
        updatedAt: createdAt,
      }),
    }),
  );
  const open = async () => {
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    await page
      .getByRole("option")
      .filter({ hasText: "A clip excerpt" })
      .click();
  };
  await open();
  const alert = page
    .getByRole("region", { name: "Library item detail" })
    .locator('[data-f="approximate-times"]');
  const overnight =
    "Approximate times. This clip tightens overnight, when the Mac isn’t busy.";
  await expect(alert).toHaveText(overnight);
  for (const [state, text] of [
    ["running", "Approximate times. This clip is tightening now."],
    ["waiting", overnight],
    ["settled", "Approximate times. Set In and Out by ear."],
  ] as const) {
    wordTiming = state;
    await page.reload();
    await page
      .getByLabel("Development session credential")
      .fill(`Bearer ${userId}|fixture:research`);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await open();
    await expect(alert).toHaveText(text);
  }
});

test("retries the original once when the recheck confirms it is available at the same URL", async ({
  page,
}) => {
  const { sources } = await research(page, { localVideo: true });
  const source = sources.find(({ id }) => id === localVideoId)!;
  const asset = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  let originalRequests = 0;
  await page.route(
    `**/api/projects/${projectId}/local-files/${localVideoId}/playable?*`,
    (route) => route.fulfill({ status: 503, body: "conversion unavailable" }),
  );
  await page.route(
    `**/api/projects/${projectId}/local-files/${localVideoId}/original`,
    (route) => {
      originalRequests += 1;
      // A transient failure: only the first request fails.
      return originalRequests === 1
        ? route.fulfill({ status: 503, body: "busy" })
        : route.fulfill({ contentType: "video/mp4", body: asset });
    },
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
    (route) => route.fulfill({ contentType: "video/mp4", body: asset }),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/thumbnail`,
    (route) => route.fulfill({ status: 404, json: {} }),
  );
  await page.evaluate(
    ({ source, userId }) => {
      Object.assign(window, {
        researchVideoDesktop: {
          async chooseLocalFile() {
            return source;
          },
          async request(input: {
            target: "cloud" | "local";
            path: string;
            method: string;
          }) {
            if (
              input.target === "local" &&
              input.path.endsWith("/availability")
            )
              return {
                status: 200,
                body: JSON.stringify({ status: "available" }),
                contentType: "application/json",
              };
            if (input.target !== "cloud") return { status: 404, body: "{}" };
            const response = await fetch("/cloud-api" + input.path, {
              method: input.method,
              headers: { authorization: `Bearer ${userId}|fixture:research` },
            });
            const contentType =
              response.headers.get("content-type") ?? "application/json";
            if (contentType.startsWith("video/"))
              return {
                status: response.status,
                contentType,
                body: "",
                bytes: new Uint8Array(await response.arrayBuffer()),
              };
            return {
              status: response.status,
              contentType,
              body: await response.text(),
            };
          },
        },
      });
    },
    { source, userId },
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await page
    .getByRole("option")
    .filter({ hasText: "Saved local range" })
    .click();
  const detail = page.getByRole("region", {
    name: "Library item detail",
  });
  await expect(
    detail.getByLabel("Original video", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      detail
        .getByLabel("Original video", { exact: true })
        .evaluate((element: HTMLVideoElement) => element.duration),
    )
    .toBe(4);
  expect(originalRequests).toBeGreaterThanOrEqual(2);
});

test("keeps the shared preview playing after two failed original loads at the same URL", async ({
  page,
}) => {
  const { sources } = await research(page, { localVideo: true });
  const source = sources.find(({ id }) => id === localVideoId)!;
  const asset = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  let originalRequests = 0;
  let checksBeforeSecondFailure = 0;
  await page.route(
    `**/api/projects/${projectId}/local-files/${localVideoId}/playable?*`,
    (route) => route.fulfill({ status: 503, body: "conversion unavailable" }),
  );
  await page.route(
    `**/api/projects/${projectId}/local-files/${localVideoId}/original`,
    async (route) => {
      originalRequests += 1;
      if (originalRequests === 2) {
        checksBeforeSecondFailure = await page.evaluate(() =>
          Number(Reflect.get(window, "persistentOriginalAvailabilityChecks")),
        );
      }
      await route.fulfill({ status: 503, body: "busy" });
    },
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/preview`,
    (route) => route.fulfill({ contentType: "video/mp4", body: asset }),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/local-files/${localVideoId}/thumbnail`,
    (route) => route.fulfill({ status: 404, json: {} }),
  );
  await page.evaluate(
    ({ source, userId }) => {
      Reflect.set(window, "persistentOriginalAvailabilityChecks", 0);
      Object.assign(window, {
        researchVideoDesktop: {
          async chooseLocalFile() {
            return source;
          },
          async request(input: {
            target: "cloud" | "local";
            path: string;
            method: string;
          }) {
            if (
              input.target === "local" &&
              input.path.endsWith("/availability")
            ) {
              Reflect.set(
                window,
                "persistentOriginalAvailabilityChecks",
                Number(
                  Reflect.get(window, "persistentOriginalAvailabilityChecks"),
                ) + 1,
              );
              return {
                status: 200,
                body: JSON.stringify({ status: "available" }),
                contentType: "application/json",
              };
            }
            if (input.target !== "cloud") return { status: 404, body: "{}" };
            const response = await fetch("/cloud-api" + input.path, {
              method: input.method,
              headers: { authorization: `Bearer ${userId}|fixture:research` },
            });
            const contentType =
              response.headers.get("content-type") ?? "application/json";
            if (contentType.startsWith("video/"))
              return {
                status: response.status,
                contentType,
                body: "",
                bytes: new Uint8Array(await response.arrayBuffer()),
              };
            return {
              status: response.status,
              contentType,
              body: await response.text(),
            };
          },
        },
      });
    },
    { source, userId },
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await page
    .getByRole("option")
    .filter({ hasText: "Saved local range" })
    .click();
  const detail = page.getByRole("region", {
    name: "Library item detail",
  });
  await expect.poll(() => originalRequests).toBeGreaterThanOrEqual(2);
  // Observe a recheck after the second failed load, not just a temporary
  // fallback while the first retry is still pending.
  await expect.poll(() => checksBeforeSecondFailure).toBeGreaterThanOrEqual(2);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Number(Reflect.get(window, "persistentOriginalAvailabilityChecks")),
      ),
    )
    .toBeGreaterThan(checksBeforeSecondFailure);

  // The same URL remains available. Give an erroneous third load a bounded
  // opportunity to occur before asserting the exact request count.
  await page.waitForTimeout(1000);
  expect(originalRequests).toBe(2);

  const preview = detail.getByLabel("Shared video preview", { exact: true });
  const original = detail.getByLabel("Original video", { exact: true });
  await expect(preview).toBeVisible();
  await expect(original).toHaveCount(0);
  await preview.evaluate(async (element: HTMLVideoElement) => {
    element.muted = true;
    await element.play();
  });
  await expect
    .poll(() =>
      preview.evaluate((element: HTMLVideoElement) => element.currentTime),
    )
    .toBeGreaterThan(0);
  await expect(preview).toBeVisible();
  await expect(original).toHaveCount(0);
  expect(originalRequests).toBe(2);
});

// Only these tests replace video clocks. Native decoding events are ignored so
// the test exercises the real React media handlers with deterministic metadata,
// errors and relative time, not the host Chromium codec set.
async function stubLocalVideo(
  page: Page,
  availability?: "available" | "relink_required" | "unavailable",
) {
  const { sources } = await research(page, {
    localVideo: true,
    localVideoLateRange: true,
  });
  return installLocalVideoStub(
    page,
    sources.find(({ id }) => id === localVideoId)!,
    availability,
  );
}

async function installLocalVideoStub(
  page: Page,
  source: LibrarySource,
  availability?: "available" | "relink_required" | "unavailable",
) {
  const path = `/api/projects/${projectId}/local-files/${localVideoId}`;
  const mediaRequests: string[] = [];
  await page.route(
    (url) =>
      url.pathname === path + "/original" ||
      url.pathname === path + "/playable",
    (route) => {
      const url = new URL(route.request().url());
      mediaRequests.push(url.pathname + url.search);
      // No decoder is required: all media events below are explicitly dispatched.
      return route.fulfill({ status: 503, body: "synthetic media" });
    },
  );
  await page.route(`**/cloud-api${path}/preview`, (route) =>
    route.fulfill({
      contentType: "video/mp4",
      body: Buffer.from("synthetic preview"),
    }),
  );
  await page.route(`**/cloud-api${path}/thumbnail`, (route) =>
    route.fulfill({ status: 404, json: {} }),
  );
  await page.route(`**/cloud-api${path}/transcript`, (route) =>
    route.fulfill({ json: { transcript: null } }),
  );
  await page.evaluate(
    ({ source, userId, availability, path }) => {
      const events = [
        "error",
        "loadedmetadata",
        "canplay",
        "durationchange",
        "playing",
        "timeupdate",
      ];
      for (const name of events)
        document.addEventListener(
          name,
          (event) => {
            if (
              event.isTrusted &&
              event.target instanceof HTMLVideoElement &&
              event.target.closest(".local-video-player")
            )
              event.stopImmediatePropagation();
          },
          true,
        );

      const clocks = new WeakMap<
        HTMLVideoElement,
        {
          time: number;
          duration: number;
          plays: number;
          pauses: number;
          paused: boolean;
        }
      >();
      function clock(element: HTMLVideoElement) {
        let value = clocks.get(element);
        if (!value) {
          value = { time: 0, duration: NaN, plays: 0, pauses: 0, paused: true };
          clocks.set(element, value);
        }
        return value;
      }
      Object.defineProperties(HTMLVideoElement.prototype, {
        duration: {
          configurable: true,
          get(this: HTMLVideoElement) {
            return clock(this).duration;
          },
        },
        currentTime: {
          configurable: true,
          get(this: HTMLVideoElement) {
            return clock(this).time;
          },
          set(this: HTMLVideoElement, value: number) {
            clock(this).time = value;
          },
        },
        seekable: {
          configurable: true,
          get() {
            return { length: 0 };
          },
        },
        paused: {
          configurable: true,
          get(this: HTMLVideoElement) {
            return clock(this).paused;
          },
        },
        play: {
          configurable: true,
          value(this: HTMLVideoElement) {
            const value = clock(this);
            value.plays++;
            value.paused = false;
            return Promise.resolve();
          },
        },
        pause: {
          configurable: true,
          value(this: HTMLVideoElement) {
            const value = clock(this);
            value.pauses++;
            value.paused = true;
          },
        },
      });
      Reflect.set(window, "localVideoTestClock", clock);
      Reflect.set(window, "localVideoTestChecks", 0);
      Reflect.set(window, "localVideoTestAvailability", availability);
      Reflect.set(window, "localVideoTestLocalPaths", []);
      if (availability === undefined) return;
      Object.assign(window, {
        researchVideoDesktop: {
          async chooseLocalFile() {
            return source;
          },
          async request(input: {
            target: "cloud" | "local";
            path: string;
            method: string;
          }) {
            if (input.target === "local") {
              if (input.path.startsWith(path + "/"))
                Reflect.get(window, "localVideoTestLocalPaths").push(
                  input.path,
                );
              if (input.path === path + "/availability") {
                Reflect.set(
                  window,
                  "localVideoTestChecks",
                  Number(Reflect.get(window, "localVideoTestChecks")) + 1,
                );
                return {
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({
                    status: Reflect.get(window, "localVideoTestAvailability"),
                  }),
                };
              }
              return { status: 404, body: "{}" };
            }
            const response = await fetch("/cloud-api" + input.path, {
              method: input.method,
              headers: { authorization: `Bearer ${userId}|fixture:research` },
            });
            const contentType =
              response.headers.get("content-type") ?? "application/json";
            return contentType.startsWith("video/")
              ? {
                  status: response.status,
                  contentType,
                  body: "",
                  bytes: new Uint8Array(await response.arrayBuffer()),
                }
              : {
                  status: response.status,
                  contentType,
                  body: await response.text(),
                };
          },
        },
      });
    },
    { source, userId, availability, path },
  );
  return {
    path,
    mediaRequests,
    checks: () =>
      page.evaluate(() => Number(Reflect.get(window, "localVideoTestChecks"))),
  };
}

async function videoMetadata(video: Locator, duration: number) {
  await video.evaluate((element: HTMLVideoElement, duration) => {
    Reflect.get(window, "localVideoTestClock")(element).duration = duration;
    element.dispatchEvent(new Event("loadedmetadata"));
  }, duration);
}

async function videoError(video: Locator) {
  await video.evaluate((element) => element.dispatchEvent(new Event("error")));
}

async function openLocalVideo(
  page: Page,
  caller: "Sources" | "Library",
  late = true,
) {
  if (caller === "Sources") {
    await page
      .getByRole("button", { name: "Fixture local_video", exact: true })
      .click();
    await page
      .getByRole("region", { name: "Saved clips" })
      .getByRole("button", {
        name: late ? /Late local range/ : /Saved local range/,
      })
      .click();
  } else {
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    await page
      .getByRole("option")
      .filter({ hasText: late ? "Late local range" : "Saved local range" })
      .click();
  }
}

for (const caller of ["Sources", "Library"] as const) {
  test(`local converted video: ${caller} falls back when a playing original has no picture`, async ({
    page,
  }) => {
    const { path, checks } = await stubLocalVideo(page, "available");
    await openLocalVideo(page, caller);
    const original = page.getByLabel("Original video", { exact: true });
    const converted = page.getByLabel("Converted original video", {
      exact: true,
    });
    await expect(original).toHaveAttribute("src", path + "/original");
    const initialChecks = await checks();
    await videoMetadata(original, 40);
    await original.evaluate((element: HTMLVideoElement) => {
      Object.defineProperties(element, {
        readyState: { value: 2 },
        videoWidth: { value: 0, configurable: true },
        seeking: { value: false },
      });
      element.dispatchEvent(new Event("timeupdate"));
    });
    await expect(original).toBeVisible();
    await original.evaluate(async (element: HTMLVideoElement, caller) => {
      await element.play();
      if (caller === "Sources") {
        element.dispatchEvent(new Event("playing"));
      } else {
        element.currentTime = 1;
        element.dispatchEvent(new Event("timeupdate"));
      }
    }, caller);
    await expect(converted).toHaveAttribute("src", path + "/playable?start=0");
    await expect(original).toHaveCount(0);
    expect(await checks()).toBe(initialChecks);
  });

  test(`local converted video: ${caller} plays 31s saved range on relative clock`, async ({
    page,
  }) => {
    const { path, checks, mediaRequests } = await stubLocalVideo(
      page,
      "available",
    );
    await openLocalVideo(page, caller);
    const original = page.getByLabel("Original video", { exact: true });
    const converted = page.getByLabel("Converted original video", {
      exact: true,
    });
    const preview = page.getByLabel("Shared video preview", { exact: true });
    const play = page.getByRole("button", { name: "Play saved range" });
    await expect(original).toHaveAttribute("src", path + "/original");
    await expect
      .poll(() => mediaRequests.includes(path + "/original"))
      .toBe(true);
    const initialChecks = await checks();
    const oldOriginal = await original.elementHandle();
    await videoError(original);
    await expect(converted).toHaveAttribute("src", path + "/playable?start=0");
    await expect
      .poll(() => mediaRequests.includes(path + "/playable?start=0"))
      .toBe(true);
    await expect(
      page.getByText("Full-length original, converted on this Mac"),
    ).toBeVisible();
    await expect(preview).toHaveCount(0);
    expect(await checks()).toBe(initialChecks);
    await videoMetadata(converted, Infinity);
    await expect(play).toBeEnabled();
    const oldConverted = await converted.elementHandle();
    await play.click();
    await expect(converted).toHaveAttribute("src", path + "/playable?start=31");
    await expect
      .poll(() => mediaRequests.includes(path + "/playable?start=31"))
      .toBe(true);
    await expect(play).toBeDisabled();
    // Late notifications from retired elements cannot consume the pending play.
    for (const retired of [oldOriginal, oldConverted]) {
      await retired!.evaluate((element) => {
        for (const type of ["error", "loadedmetadata", "timeupdate"])
          element.dispatchEvent(new Event(type));
      });
    }
    await expect(converted).toHaveAttribute("src", path + "/playable?start=31");
    await videoMetadata(converted, Infinity);
    await expect
      .poll(() =>
        converted.evaluate((element: HTMLVideoElement) => ({
          time: element.currentTime,
          plays: Reflect.get(window, "localVideoTestClock")(element).plays,
          paused: element.paused,
        })),
      )
      .toEqual({ time: 0, plays: 1, paused: false });
    await converted.evaluate((element: HTMLVideoElement) => {
      element.currentTime = 0.99;
      element.dispatchEvent(new Event("timeupdate"));
    });
    await expect
      .poll(() =>
        converted.evaluate((element: HTMLVideoElement) => element.paused),
      )
      .toBe(false);
    await converted.evaluate((element: HTMLVideoElement) => {
      element.currentTime = 1.01;
      element.dispatchEvent(new Event("timeupdate"));
    });
    await expect
      .poll(() =>
        converted.evaluate((element: HTMLVideoElement) => element.paused),
      )
      .toBe(true);
    // No impossible absolute seek or clamp on a nonseekable fragment.
    expect(
      await converted.evaluate(
        (element: HTMLVideoElement) => element.currentTime,
      ),
    ).toBe(1.01);
    // Repeating the same offset replaces the element; duplicate metadata plays once.
    const retired = await converted.elementHandle();
    await play.click();
    await expect
      .poll(() => retired!.evaluate((element) => element.isConnected))
      .toBe(false);
    await videoMetadata(converted, Infinity);
    await videoMetadata(converted, Infinity);
    await expect
      .poll(() =>
        converted.evaluate(
          (element: HTMLVideoElement) =>
            Reflect.get(window, "localVideoTestClock")(element).plays,
        ),
      )
      .toBe(1);
    expect(await checks()).toBe(initialChecks);
    await expect(preview).toHaveCount(0);
    expect(mediaRequests.indexOf(path + "/original")).toBeLessThan(
      mediaRequests.indexOf(path + "/playable?start=0"),
    );
    expect(mediaRequests.indexOf(path + "/playable?start=0")).toBeLessThan(
      mediaRequests.indexOf(path + "/playable?start=31"),
    );
  });
}

for (const caller of ["Sources", "Library"] as const)
  for (const [where, availability, help] of [
    ["Web", undefined, "It plays on the Mac that has the original."],
    [
      "Desktop, original missing",
      "relink_required",
      "Relink the original to play it.",
    ],
    ["Desktop, original not checked", "unavailable", "It needs the original."],
  ] as const)
    test(`#827 ${caller} says why Play saved range is off past the shared preview (${where})`, async ({
      page,
    }) => {
      await stubLocalVideo(page, availability);
      await openLocalVideo(page, caller);
      const preview = page.getByLabel("Shared video preview", { exact: true });
      const play = page.getByRole("button", { name: "Play saved range" });
      const reason = `Shared preview · 0:15. This range runs past it. ${help}`;
      await expect(preview).toBeVisible();
      // Until the preview has loaded, nothing says how far it goes.
      await expect(page.getByText("This range runs past it.")).toHaveCount(0);
      await videoMetadata(preview, 14.97);
      await expect(play).toBeDisabled();
      await expect(page.getByText(reason, { exact: true })).toBeVisible();
      await expect(play).toHaveAccessibleDescription(reason);
      // The whole file, or a longer preview, needs no reason.
      await videoMetadata(preview, 32);
      await expect(play).toBeEnabled();
      await expect(page.getByText("This range runs past it.")).toHaveCount(0);
    });

test("local converted video: changing saved range cancels pending fragment autoplay", async ({
  page,
}) => {
  const { path } = await stubLocalVideo(page, "available");
  await openLocalVideo(page, "Sources");
  const converted = page.getByLabel("Converted original video", {
    exact: true,
  });
  const play = page.getByRole("button", { name: "Play saved range" });
  await videoError(page.getByLabel("Original video", { exact: true }));
  await videoMetadata(converted, Infinity);
  await play.click();
  await expect(converted).toHaveAttribute("src", path + "/playable?start=31");
  await page
    .getByRole("region", { name: "Saved clips" })
    .getByRole("button", { name: /Saved local range/ })
    .click();
  await videoMetadata(converted, Infinity);
  expect(
    await converted.evaluate(
      (element: HTMLVideoElement) =>
        Reflect.get(window, "localVideoTestClock")(element).plays,
    ),
  ).toBe(0);
  await play.click();
  await expect(converted).toHaveAttribute("src", path + "/playable?start=1");
  await videoMetadata(converted, Infinity);
  await expect
    .poll(() =>
      converted.evaluate((element: HTMLVideoElement) => element.paused),
    )
    .toBe(false);
});

test("local converted video: terminal failures recheck once per chain, retry only once, then preview", async ({
  page,
}) => {
  const { path, checks } = await stubLocalVideo(page, "available");
  await openLocalVideo(page, "Library", false);
  const original = page.getByLabel("Original video", { exact: true });
  const converted = page.getByLabel("Converted original video", {
    exact: true,
  });
  const preview = page.getByLabel("Shared video preview", { exact: true });
  const play = page.getByRole("button", { name: "Play saved range" });
  await expect(original).toHaveAttribute("src", path + "/original");
  const initialChecks = await checks();
  for (let chain = 0; chain < 2; chain++) {
    await videoError(original);
    await expect(converted).toHaveAttribute("src", path + "/playable?start=0");
    expect(await checks()).toBe(initialChecks + chain);
    await videoError(converted);
    await expect.poll(checks).toBe(initialChecks + chain + 1);
    if (chain === 0)
      await expect(original).toHaveAttribute("src", path + "/original");
  }
  await expect(preview).toHaveAttribute("src", /^blob:/);
  await expect(
    page.getByText(
      "The original could not be played. Showing the shared preview.",
    ),
  ).toBeVisible();
  await videoMetadata(preview, 4);
  await play.click();
  expect(
    await preview.evaluate((element: HTMLVideoElement) => element.currentTime),
  ).toBe(1);
  await videoError(preview);
  await expect(
    page.getByText("The shared video preview could not be played."),
  ).toBeVisible();
  expect(await checks()).toBe(initialChecks + 2);
  await expect(original).toHaveCount(0);
  await expect(converted).toHaveCount(0);
});

test("local converted video: losing availability retires pending converted playback", async ({
  page,
}) => {
  const { path, checks } = await stubLocalVideo(page, "available");
  await openLocalVideo(page, "Library");
  const original = page.getByLabel("Original video", { exact: true });
  const converted = page.getByLabel("Converted original video", {
    exact: true,
  });
  await videoError(original);
  await videoMetadata(converted, Infinity);
  await page.getByRole("button", { name: "Play saved range" }).click();
  await expect(converted).toHaveAttribute("src", path + "/playable?start=31");
  const retired = await converted.elementHandle();
  const initialChecks = await checks();
  await page.evaluate(() => {
    Reflect.set(window, "localVideoTestAvailability", "relink_required");
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByText("Relink required on this Mac")).toBeVisible();
  const preview = page.getByLabel("Shared video preview", { exact: true });
  await expect(preview).toHaveAttribute("src", /^blob:/);
  await retired!.evaluate((element) => {
    element.dispatchEvent(new Event("loadedmetadata"));
    element.dispatchEvent(new Event("error"));
  });
  expect(
    await retired!.evaluate(
      (element) => Reflect.get(window, "localVideoTestClock")(element).plays,
    ),
  ).toBe(0);
  await videoMetadata(preview, 30);
  await expect(
    page.getByRole("button", { name: "Play saved range" }),
  ).toBeDisabled();
  await expect(original).toHaveCount(0);
  await expect(converted).toHaveCount(0);
  expect(await checks()).toBe(initialChecks + 1);
});

for (const availability of [
  undefined,
  "relink_required",
  "unavailable",
] as const) {
  test(`local converted video: ${availability ?? "no agent"} never requests private media`, async ({
    page,
  }) => {
    const { path, checks, mediaRequests } = await stubLocalVideo(
      page,
      availability,
    );
    await openLocalVideo(page, "Library");
    if (availability) {
      await expect(
        page.getByText(
          availability === "relink_required"
            ? "Relink required on this Mac"
            : "Original availability could not be checked",
        ),
      ).toBeVisible();
      expect(await checks()).toBe(1);
    }
    const preview = page.getByLabel("Shared video preview", { exact: true });
    await videoMetadata(preview, 30);
    await expect(
      page.getByRole("button", { name: "Play saved range" }),
    ).toBeDisabled();
    await videoError(preview);
    await expect(
      page.getByText("The shared video preview could not be played."),
    ).toBeVisible();
    await expect(
      page.getByLabel("Original video", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByLabel("Converted original video", { exact: true }),
    ).toHaveCount(0);
    expect(mediaRequests).toEqual([]);
    expect(
      await page.evaluate(() =>
        Reflect.get(window, "localVideoTestLocalPaths"),
      ),
    ).toEqual(availability ? [path + "/availability"] : []);
  });
}

test("local converted video: unknown full duration permits only loaded range", async ({
  page,
}) => {
  const { sources } = await research(page, {
    localVideo: true,
    localVideoLateRange: true,
    localVideoUnknownDuration: true,
  });
  await installLocalVideoStub(
    page,
    sources.find(({ id }) => id === localVideoId)!,
    "available",
  );
  await openLocalVideo(page, "Library");
  await videoError(page.getByLabel("Original video", { exact: true }));
  const converted = page.getByLabel("Converted original video", {
    exact: true,
  });
  const play = page.getByRole("button", { name: "Play saved range" });
  await videoMetadata(converted, Infinity);
  await expect(play).toBeDisabled();
  await videoMetadata(converted, 30);
  await expect(play).toBeDisabled();
  await videoMetadata(converted, 32);
  await expect(play).toBeEnabled();
});

test("local converted video: working original retains absolute clock and does not convert", async ({
  page,
}) => {
  const { path, checks, mediaRequests } = await stubLocalVideo(
    page,
    "available",
  );
  await openLocalVideo(page, "Library");
  const original = page.getByLabel("Original video", { exact: true });
  await videoMetadata(original, 32);
  await original.evaluate((element: HTMLVideoElement) => {
    Object.defineProperties(element, {
      readyState: { value: 2 },
      videoWidth: { value: 640 },
      seeking: { value: false },
    });
  });
  const initialChecks = await checks();
  await page.getByRole("button", { name: "Play saved range" }).click();
  expect(
    await original.evaluate((element: HTMLVideoElement) => element.currentTime),
  ).toBe(31);
  await original.evaluate((element: HTMLVideoElement) => {
    element.currentTime = 32.01;
    element.dispatchEvent(new Event("timeupdate"));
  });
  await expect
    .poll(() =>
      original.evaluate((element: HTMLVideoElement) => ({
        time: element.currentTime,
        paused: element.paused,
      })),
    )
    .toEqual({ time: 32, paused: true });
  await expect(original).toHaveAttribute("src", path + "/original");
  expect(await checks()).toBe(initialChecks);
  expect(mediaRequests.every((request) => request === path + "/original")).toBe(
    true,
  );
  await expect(
    page.getByLabel("Converted original video", { exact: true }),
  ).toHaveCount(0);
});

test("shows a missing local image original in saved still detail and relinks it", async ({
  page,
}) => {
  const { sources } = await research(page, { localImage: true });
  const source = sources.find(({ kind }) => kind === "image")!;
  await page.evaluate(
    ({ source, userId }) => {
      let linked = false;
      Object.assign(window, {
        researchVideoDesktop: {
          async chooseLocalFile() {
            linked = true;
            return source;
          },
          async request(input: {
            target: "cloud" | "local";
            path: string;
            method: string;
          }) {
            if (
              input.target === "local" &&
              input.path.endsWith("/availability")
            )
              return {
                status: 200,
                body: JSON.stringify({
                  status: linked ? "available" : "relink_required",
                }),
                contentType: "application/json",
              };
            if (input.target !== "cloud") return { status: 404, body: "{}" };
            const response = await fetch("/cloud-api" + input.path, {
              method: input.method,
              headers: { authorization: `Bearer ${userId}|fixture:research` },
            });
            return {
              status: response.status,
              contentType:
                response.headers.get("content-type") ?? "application/json",
              body: await response.text(),
            };
          },
        },
      });
    },
    { source, userId },
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await page
    .getByRole("option")
    .filter({ hasText: "A retained still" })
    .click();
  const detail = page.getByRole("region", {
    name: "Library item detail",
  });
  await expect(detail.getByText("Relink required on this Mac")).toBeVisible();
  await detail.getByRole("button", { name: "Relink", exact: true }).click();
  await expect(
    detail.getByText("Original available on this Mac"),
  ).toBeVisible();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`Sources creator attribution and scoped roster at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const browserSession = testInfo.project.name === "chromium-attribution";
    const roster = (scope: string): ProjectMemberSummary[] =>
      [userId, secondMemberId].map((member, index) => ({
        projectId: scope,
        userId: member,
        role: index ? "researcher" : "owner",
        version: 1,
        createdAt: now,
        updatedAt: now,
        user: {
          id: member,
          handle: index ? "jun" : "fixture",
          displayName: index ? "Jun Park" : "Fixture Owner",
        },
      }));
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const rosterRequests: string[] = [];
    // Dev StrictMode mounts effects twice, so the first roster read is aborted
    // and re-issued. Only a request that finishes is a real roster fetch.
    const rosterFetches: string[] = [];
    page.on("requestfinished", (request) => {
      const match = /\/api\/projects\/([^/]+)\/members$/.exec(
        new URL(request.url()).pathname,
      );
      if (match?.[1] && request.headers()["accept"] !== "application/json")
        rosterFetches.push(match[1]);
    });
    try {
      const { sources } = await research(page, {
        attribution: {
          browserSession,
          roster: async (scope) => {
            rosterRequests.push(scope);
            if (scope === projectId) {
              await first;
              return roster(scope);
            }
            await second;
            return null;
          },
        },
      });
      const catalog = page.getByRole("region", { name: "Research sources" });
      if (browserSession) {
        const title = page.locator("[data-toptitle]");
        const picker = page.getByLabel("Target project", { exact: true });
        await expect(picker).toHaveCount(1);
        await expect(title).toHaveText("Research fixture");
        await expect(picker).toHaveValue(projectId);
        await expect(page.locator(".project-picker")).toHaveCount(0);
        // The title itself is the pointer target, not a separate off-header
        // selector. The select retains its native keyboard interaction.
        await expect
          .poll(async () => {
            const bounds = await title.boundingBox();
            if (!bounds) return false;
            return picker.evaluate((select, box) => {
              const hit = document.elementFromPoint(
                box.x + box.width / 2,
                box.y + box.height / 2,
              );
              return hit === select;
            }, bounds);
          })
          .toBe(true);
        await picker.focus();
        await expect(picker).toBeFocused();
      }
      const row = (name: string) =>
        catalog
          .getByRole("listitem")
          .filter({ has: page.getByRole("button", { name, exact: true }) });
      const article = row("A fixture article");
      const video = row("A fixture video");
      await expect(
        article.getByText("example.org", { exact: true }),
      ).toBeVisible();
      await expect(article).not.toContainText("added by");
      await expect(
        video.getByText(
          browserSession ? "youtube.com · added by you" : "youtube.com",
          { exact: true },
        ),
      ).toBeVisible();
      await expect.poll(() => rosterRequests.includes(projectId)).toBe(true);
      releaseFirst();
      await expect(
        article.getByText("example.org · added by Jun Park", { exact: true }),
      ).toBeVisible();
      await expect(
        video.getByText(
          browserSession
            ? "youtube.com · added by you"
            : "youtube.com · added by Fixture Owner",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        row("Fixture audio").getByText("Uploaded by Former member", {
          exact: true,
        }),
      ).toBeVisible();
      for (const name of ["Fixture image", "Fixture pdf", "Fixture offline"]) {
        await expect(row(name)).toBeVisible();
        await expect(row(name)).not.toContainText("added by");
      }
      await expect(
        row("Fixture offline").getByText("Fixture Press", { exact: true }),
      ).toBeVisible();
      await expect(catalog).not.toContainText(formerMemberId);
      await expect
        .poll(() => rosterFetches.filter((scope) => scope === projectId).length)
        .toBe(1);
      // Hide/restore and a fresh arrival preserve the creator, not the viewer.
      await catalog
        .getByRole("button", { name: "Hide source: A fixture article" })
        .click();
      await catalog.getByRole("button", { name: "Show hidden (1)" }).click();
      await expect(
        article.getByText("example.org · added by Jun Park", { exact: true }),
      ).toBeVisible();
      await catalog
        .getByRole("button", { name: "Show in Sources: A fixture article" })
        .click();
      await expect(
        article.getByText("example.org · added by Jun Park", { exact: true }),
      ).toBeVisible();
      sources.unshift({
        ...sources.find((source) => source.id === articleId)!,
        id: id(901),
        bibliography: { title: confirmed("Attributed arrival") },
      });
      await expect(
        row("Attributed arrival").getByText("added by Jun Park", {
          exact: true,
        }),
      ).toBeVisible({ timeout: 8000 });
      // Same source/creator UUID in another project must never reuse its old roster.
      await page.getByLabel("Target project").selectOption(otherProjectId);
      if (browserSession) {
        await expect(page.locator("[data-toptitle]")).toHaveText(
          "Other fixture",
        );
        await expect(page.getByLabel("Target project")).toHaveValue(
          otherProjectId,
        );
      }
      const other = row("Other project article");
      await expect(
        other.getByText("example.org", { exact: true }),
      ).toBeVisible();
      await expect(other).not.toContainText("Jun Park");
      await expect
        .poll(() => rosterRequests.includes(otherProjectId))
        .toBe(true);
      const response = page.waitForResponse(
        (r) =>
          r.url().endsWith(`/api/projects/${otherProjectId}/members`) &&
          r.status() === 403,
      );
      releaseSecond();
      await response;
      await expect(other).not.toContainText("added by");
      await expect(other).not.toContainText("Former member");
      await page.getByLabel("Target project").selectOption(projectId);
      await expect(
        article.getByText("example.org · added by Jun Park", { exact: true }),
      ).toBeVisible();
    } finally {
      releaseFirst();
      releaseSecond();
    }
  });
}

test("pages mixed Sources, filters by Topic and notices a newly arrived source", async ({
  page,
}) => {
  const { sources, sourceQueries } = await research(page);
  const catalog = page.getByRole("region", { name: "Research sources" });
  await expect(
    catalog.getByRole("button", { name: "A fixture article", exact: true }),
  ).toBeVisible();
  await expect(catalog.locator('[data-f="stitle"]')).toHaveText(
    sources.slice(0, 30).map((source) => source.bibliography.title!.value),
  );
  expect(sourceQueries.length).toBeGreaterThan(0);
  expect(
    sourceQueries.every((query) =>
      ["date", "recent"].includes(query.get("sort") ?? ""),
    ),
  ).toBe(true);
  // Paging shows with the list, at every size: a row list that scrolls inside
  // itself must not push it below the window (#792).
  const next = catalog.getByRole("button", { name: "Next" });
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 760, height: 768 },
    { width: 1280, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(next).toBeInViewport({ ratio: 1 });
    // It is under the rows, not over them.
    const list = await catalog
      .getByRole("list", { name: "Sources", exact: true })
      .boundingBox();
    const bar = await catalog.getByLabel("Result pages").boundingBox();
    expect(bar!.y).toBeGreaterThanOrEqual(list!.y + list!.height);
  }
  for (let index = 0; index < 3; index += 1) {
    // By keyboard: the button pressed keeps focus, ready to press again.
    if (index === 0) await next.focus();
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");
    // Wait for the requested page, rather than clicking through a pending read.
    await expect(catalog.locator('[data-f="stitle"]')).toHaveText(
      sources
        .slice((index + 1) * 30, (index + 2) * 30)
        .map((source) => source.bibliography.title!.value),
    );
  }
  await expect(
    catalog.getByRole("button", { name: "More source 100", exact: true }),
  ).toBeVisible();
  // Next is off on the last page, so focus moves to the button beside it.
  await expect(catalog.getByRole("button", { name: "Previous" })).toBeFocused();
  // The server picks the offline type, so one past the first page is found.
  const kind = catalog.getByRole("combobox", { name: "Kind", exact: true });
  await kind.selectOption("Article");
  await expect
    .poll(() => sourceQueries.at(-1)?.get("subtype"))
    .toBe("print_article");
  await kind.selectOption("any");
  await expect.poll(() => sourceQueries.at(-1)?.has("subtype")).toBe(false);
  await catalog.getByLabel("Topic").selectOption("Evidence");
  await expect(
    catalog.getByRole("button", { name: "A fixture video", exact: true }),
  ).toBeVisible();
  await expect(
    catalog.getByRole("button", { name: "A fixture article", exact: true }),
  ).toHaveCount(0);
  await catalog.getByLabel("Topic").selectOption("");
  await expect(
    catalog.getByRole("button", { name: "A fixture article", exact: true }),
  ).toBeVisible();
  sources.unshift({
    ...sources.find((source) => source.id === articleId)!,
    id: id(900),
    // A passive arrival is another member's save newer than the baseline.
    addedAt: "2026-11-26T12:00:00.000Z",
    addedBy: secondMemberId,
    bibliography: { title: confirmed("Extension arrival") },
  });
  await expect(catalog.locator('[data-f="stitle"]').first()).toHaveText(
    "Extension arrival",
    { timeout: 8_000 },
  );
  expect(
    sourceQueries.every((query) =>
      ["date", "recent"].includes(query.get("sort") ?? ""),
    ),
  ).toBe(true);
  // The "today" dating of an arrival needs a signed-in member identity, so it
  // is asserted in the browser-session test below (attribution config).
});

test("notices a newly arrived source and dates it today for a signed-in member", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "chromium-attribution",
    "Arrival tracking needs a signed-in member; runs under playwright.attribution.config.ts",
  );
  const { sources } = await research(page, {
    attribution: {
      browserSession: true,
      roster: async (scope) => [
        {
          projectId: scope,
          userId,
          role: "owner",
          version: 1,
          createdAt: now,
          updatedAt: now,
          user: {
            id: userId,
            handle: "fixture",
            displayName: "Fixture Owner",
          },
        },
      ],
    },
  });
  const catalog = page.getByRole("region", { name: "Research sources" });
  await expect(
    catalog.getByRole("button", { name: "A fixture article", exact: true }),
  ).toBeVisible();
  sources.unshift({
    ...sources.find((source) => source.id === articleId)!,
    id: id(900),
    // A passive arrival is another member's save newer than the baseline.
    addedAt: "2026-11-26T12:00:00.000Z",
    addedBy: secondMemberId,
    bibliography: { title: confirmed("Extension arrival") },
  });
  await expect(catalog.locator('[data-f="stitle"]').first()).toHaveText(
    "Extension arrival",
    { timeout: 8_000 },
  );
  const arrival = catalog
    .getByRole("listitem")
    .filter({ hasText: "Extension arrival" });
  // A new arrival is dated "today" and tinted, as in the r14 design.
  await expect(arrival.getByText("today", { exact: true })).toBeVisible({
    timeout: 8_000,
  });
});

for (const canManage of [false, true])
  test(`#852 no leftover interface ${canManage ? "for a downtime manager" : "for a member"}`, async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "chromium-attribution",
      "The empty bar needs a signed-in session; runs under playwright.attribution.config.ts",
    );
    await research(page, {
      attribution: {
        browserSession: true,
        roster: async () => [],
        plannedDowntime: { canManage, notice: null },
      },
    });
    // Attached but not drawn: the old workspace keeps its state while hidden.
    const oldWorkspace = page.locator('[aria-label="Research workspace"]');
    const bar = page.locator(".shell > .session-panel");
    const expectClean = async () => {
      await expect(oldWorkspace).toBeAttached();
      await expect(oldWorkspace).toBeHidden();
      await expect(page.getByText("16:9 YouTube player")).toBeHidden();
      await expect(bar).toHaveCount(0);
      await page.locator("[data-acct-btn]").click();
      const account = page.getByRole("menu", { name: "Account" });
      await expect(account.locator("[data-acct-downtime]")).toHaveCount(
        canManage ? 1 : 0,
      );
      await page.keyboard.press("Escape");
      await expect(account).toHaveCount(0);
    };
    const sources = page.getByRole("region", { name: "Research sources" });
    for (const name of ["A fixture video", "A fixture article"]) {
      await sources.getByRole("button", { name, exact: true }).click();
      await expect(page).toHaveURL(/sourceId=/);
      await expectClean();
      await page.locator('[data-f="back"]').click();
      await expect(sources).toBeVisible();
    }
    await page.locator('[data-restab="library"]').click();
    const library = page.getByRole("region", { name: "Research library" });
    await expect(library).toBeVisible();
    await expectClean();
    await library.getByRole("listbox").getByRole("option").first().click();
    await expect(
      library.locator('section[aria-label="Library item detail"]'),
    ).toBeVisible();
    await expectClean();
  });

test("Sources shows exact totals above 100 and restores one while others remain", async ({
  page,
}) => {
  // This scenario filters, restores, switches views and loads four pages.
  // Allow time for the complete sequence on the shared single-worker runner;
  // keep the normal per-action and assertion deadlines.
  test.setTimeout(90_000);
  const { sources } = await research(page, { manyHidden: true });
  const catalog = page.getByRole("region", { name: "Research sources" });
  await expect(catalog.getByText("108 sources", { exact: true })).toBeVisible();
  await catalog.locator('[data-f="skind"]').selectOption("Web page");
  await expect(catalog.getByText("Showing 1 of 108 sources")).toBeVisible();
  await catalog.locator('[data-f="skind"]').selectOption("any");
  await catalog.getByRole("button", { name: "Show hidden (103)" }).click();
  await expect(
    catalog.getByText("103 hidden sources", { exact: true }),
  ).toBeVisible();
  await expect(catalog.locator('[data-f="stitle"]')).toHaveText(
    sources
      .filter((source) => source.hidden)
      .slice(0, 30)
      .map((source) => source.bibliography.title!.value),
  );
  await catalog
    .getByRole("button", {
      name: "Show in Sources: Hidden source 1",
      exact: true,
    })
    .click();
  await expect(
    catalog.getByText("102 hidden sources", { exact: true }),
  ).toBeVisible();
  const back = catalog.getByRole("button", { name: "← Back to Sources" });
  await expect(back).toBeFocused();
  await back.click();
  await expect(catalog.getByText("109 sources", { exact: true })).toBeVisible();
  await expect(
    catalog.getByRole("button", { name: "Show hidden (102)" }),
  ).toBeVisible();
  const visibleTitles = sources
    .filter((source) => !source.hidden)
    .map((source) => source.bibliography.title!.value);
  expect(visibleTitles).toHaveLength(109);
  expect(visibleTitles.at(-1)).toBe("Hidden source 1");
  for (let index = 0; index < 4; index += 1) {
    if (index > 0) {
      await catalog.getByRole("button", { name: "Next" }).click();
    }
    await expect(catalog.locator('[data-f="stitle"]')).toHaveText(
      visibleTitles.slice(index * 30, (index + 1) * 30),
    );
  }
  await expect(
    catalog.getByRole("button", { name: "Hidden source 1", exact: true }),
  ).toBeVisible();
  await expect(catalog.getByRole("button", { name: "Next" })).toBeDisabled();
});

test("Sources per-source logged counts refresh without project item GETs; unknown added date is omitted", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const { items, sourceQueries, itemQueries } = await research(page, {
    countFixture: true,
  });
  const catalog = page.getByRole("region", { name: "Research sources" });
  const video = catalog.locator(`[data-srow="${videoId}"]`);
  const article = catalog.locator(`[data-srow="${articleId}"]`);
  // A normal Playwright 1024 CSS-pixel viewport is above the existing
  // 900px breakpoint. Check that width, then exercise the actual narrow branch.
  await expect(video.getByText("13 Nov", { exact: true })).toBeVisible();
  await expect(article.getByText("None yet", { exact: true })).toBeVisible();
  await expect(article.getByText(/^Added/)).toHaveCount(0);
  await page.setViewportSize({ width: 850, height: 768 });
  await expect(video.getByText("Added 13 Nov", { exact: true })).toBeVisible();
  await expect(video.getByText("·", { exact: true })).toBeVisible();
  await expect(
    video.getByText("102 clips, 1 still", { exact: true }),
  ).toBeVisible();
  await expect(article.getByText("None yet", { exact: true })).toBeVisible();
  await expect(article.getByText(/^Added/)).toHaveCount(0);
  await expect(article.getByText("·", { exact: true })).toHaveCount(0);
  // The retained image may read its own bounded direct-original still
  // candidates. Count aggregation must never read project-wide items, or
  // read video items to calculate the video count.
  const assertOnlyScopedPictureReads = () => {
    expect(itemQueries.length).toBeGreaterThan(0);
    for (const query of itemQueries) {
      expect(Object.fromEntries(query)).toEqual({
        kind: "still",
        sourceId: id(10),
        hidden: "exclude",
        limit: "9",
        offset: "0",
      });
    }
  };
  assertOnlyScopedPictureReads();
  const initialPictureReads = itemQueries.length;
  const initialReads = sourceQueries.length;
  items.push(
    LibraryItemSchema.parse({
      ...items[0]!,
      id: id(2300),
      createdAt: "2026-11-26T12:00:00.000Z",
    }),
  );
  await expect(
    video.getByText("103 clips, 1 still", { exact: true }),
  ).toBeVisible({ timeout: 10000 });
  expect(sourceQueries.length).toBeGreaterThan(initialReads);
  expect(
    sourceQueries.every(
      (query) =>
        query.get("sort") === "date" ||
        query.get("includeLoggedCounts") === "true",
    ),
  ).toBe(true);
  assertOnlyScopedPictureReads();
  expect(itemQueries).toHaveLength(initialPictureReads);
});

// #748: exercise a single mounted renderer across the r14 compact breakpoint.
for (const desktop of [false, true]) {
  test(`Research renderer resize and text-size stress (${desktop ? "Desktop bridge" : "Web"})`, async ({
    page,
  }, testInfo) => {
    const { resizeSteps, resizeViolations } =
      await import("./fixtures/renderer-resize.ts");
    test.setTimeout(90_000);
    await page.setViewportSize(resizeSteps[0]);
    await research(page, { desktop });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const list = catalog.getByRole("list", { name: "Sources", exact: true });
    const kind = catalog.getByRole("combobox", { name: "Kind", exact: true });
    const add = catalog.getByRole("button", {
      name: "+ Add source",
      exact: true,
    });
    const scale = page.getByRole("combobox", {
      name: "Text size",
      exact: true,
    });
    await expect
      .poll(() => list.getByRole("listitem").count())
      .toBeGreaterThan(8);
    const geometry = async (
      regions: [string, Locator][],
      controls: [string, Locator][],
    ) => {
      const measure = async ([name, locator]: [string, Locator]) => {
        const box = await locator.boundingBox();
        if (!box) throw new Error(`${name}: missing visible bounds`);
        return { name, ...box };
      };
      return resizeViolations({
        viewport: page.viewportSize()!,
        documentWidth: await page.evaluate(
          () => document.documentElement.scrollWidth,
        ),
        regions: await Promise.all(regions.map(measure)),
        controls: await Promise.all(controls.map(measure)),
      });
    };
    const capture = async (state: string, step: number, textSize: string) => {
      const viewport = page.viewportSize()!;
      await testInfo.attach(
        `resize-${desktop ? "desktop-bridge" : "web"}-owner-${state}-${step}-${viewport.width}x${viewport.height}-${textSize}`,
        {
          body: await page.screenshot({ animations: "disabled" }),
          contentType: "image/png",
        },
      );
    };
    const setScale = async (textSize: string) => {
      await expect(scale).toBeVisible();
      await scale.selectOption(textSize);
      await expect(scale).toHaveValue(textSize);
      await expect(page.locator(".research-project")).toHaveCSS(
        "--research-text-size",
        textSize === "large" ? "1.15rem" : "1rem",
      );
    };
    // Interactions (including selectOption and closing Comments) may scroll
    // the document or a nested reader. Normalize the opening position before
    // capturing, without changing the separate list-scroll isolation check.
    const resetReadingPosition = async (locator: Locator) => {
      await locator.evaluate((element) => {
        for (
          let node: Element | null = element;
          node;
          node = node.parentElement
        ) {
          node.scrollTo({ top: 0, left: 0, behavior: "instant" });
        }
        window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      });
    };
    const navigation = page.getByRole("navigation", {
      name: "Research",
      exact: true,
    });
    const sourceRegions: [string, Locator][] = [
      ["Sources", catalog],
      ["list", list],
    ];
    const sourceControls: [string, Locator][] = [
      ["Kind", kind],
      ["Add source", add],
    ];
    for (const [step, viewport] of resizeSteps.entries()) {
      await page.setViewportSize(viewport);
      const textSize = step % 2 === 0 ? "standard" : "large";
      await setScale(textSize);
      await resetReadingPosition(list);
      await expect(navigation.locator(SOURCES_TAB)).toBeInViewport({
        ratio: 1,
      });
      await expect(navigation.locator(LIBRARY_TAB)).toBeInViewport({
        ratio: 1,
      });
      await expect(scale).toBeInViewport({ ratio: 1 });
      await expect(kind).toBeInViewport({ ratio: 1 });
      await expect(list.getByRole("listitem").first()).toBeInViewport();
      await capture("sources", step, textSize);
      await expect
        .poll(() => geometry(sourceRegions, sourceControls))
        .toEqual([]);
      const before = await kind.boundingBox();
      const outer = await page.evaluate(() => window.scrollY);
      await expect
        .poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(0);
      await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(list.getByRole("listitem").last()).toBeInViewport();
      expect(await kind.boundingBox()).toEqual(before);
      expect(await page.evaluate(() => window.scrollY)).toBe(outer);
      await list.evaluate((el) => {
        el.scrollTop = 0;
      });
    }
    // A fixed-width regression must fail even when a parent clips the list.
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect
      .poll(() => geometry(sourceRegions, sourceControls))
      .toEqual([]);
    const mutation = await page.addStyleTag({
      content:
        ".research-sources-view [role=list] { min-width: 1280px !important; }",
    });
    try {
      await expect
        .poll(() => geometry(sourceRegions, sourceControls))
        .toContain("list: horizontal containment");
    } finally {
      await mutation.evaluate((el) => {
        el.parentNode?.removeChild(el);
      });
    }
    await expect
      .poll(() => geometry(sourceRegions, sourceControls))
      .toEqual([]);

    await page.setViewportSize(resizeSteps[0]);
    await page.locator(LIBRARY_TAB).click();
    const library = page.getByRole("region", { name: "Research library" });
    const rows = library.getByRole("listbox").getByRole("option");
    await expect(rows).toHaveCount(3);
    await rows.first().click();
    const selected = await rows.first().getAttribute("data-row");
    const detail = library.getByRole("region", { name: "Library item detail" });
    const heading = detail.locator('[data-f="title"]');
    await expect(heading).toBeVisible();
    const originalHeading = await heading.innerText();
    for (const [step, viewport] of resizeSteps.entries()) {
      await page.setViewportSize(viewport);
      const textSize = step % 2 === 0 ? "standard" : "large";
      await setScale(textSize);
      await expect(heading).toHaveText(originalHeading);
      const close = detail.locator(
        viewport.width <= 1024 ? '[data-f="back"]' : '[data-f="close"]',
      );
      await expect(close).toBeVisible();
      if (viewport.width <= 1024) {
        await expect(
          library.getByRole("listbox", { includeHidden: true }),
        ).toBeHidden();
      } else {
        await expect(library.getByRole("listbox")).toBeVisible();
        await expect(
          library.locator(`[data-row="${selected}"]`),
        ).toHaveAttribute("aria-selected", "true");
      }
      await capture("library-detail", step, textSize);
      await expect
        .poll(() =>
          geometry(
            [
              ["Library", library],
              ["detail", detail],
            ],
            [
              ["close/back", close],
              ["detail heading", heading],
            ],
          ),
        )
        .toEqual([]);
    }
    await detail.getByRole("button", { name: "Close detail" }).click();
    await expect(detail).toHaveCount(0);
    await expect(rows.first()).toBeFocused();
    await setScale("standard");
    await capture("library", resizeSteps.length, "standard");

    // Exercise an actual consumer of the supported text-size setting, not just
    // its stored CSS variable. No comments are posted or external data fetched.
    await page.locator(SOURCES_TAB).click();
    await catalog
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    const articleText = page.getByRole("document", { name: /^Article text/ });
    const commentButton = page.getByRole("button", { name: /^Comments ·/ });
    const comments = page.getByRole("dialog", { name: "Source comments" });
    const comment = comments.getByText("Already read", { exact: true });
    let standardFont = 0;
    for (const [step, viewport] of [
      resizeSteps[0],
      resizeSteps[3],
      resizeSteps[6],
    ].entries()) {
      await page.setViewportSize(viewport);
      const textSize = step === 1 ? "large" : "standard";
      await setScale(textSize);
      await expect(articleText).toBeVisible();
      const articleHeading = articleText.getByRole("heading", {
        name: "A fixture article",
        exact: true,
      });
      const firstParagraph = articleText.locator("p").first();
      const articleSearch = page.getByRole("textbox", {
        name: "Search this page",
        exact: true,
      });
      const railHeading = page.getByRole("heading", {
        name: /^Logged on this page/,
      });
      await expect(articleHeading).toBeVisible();
      await expect(firstParagraph).toContainText("First line.");
      await resetReadingPosition(articleHeading);
      await resetReadingPosition(railHeading);
      await expect(articleHeading).toBeInViewport({ ratio: 1 });
      await expect(firstParagraph).toBeInViewport({ ratio: 1 });
      await expect(articleSearch).toBeInViewport({ ratio: 1 });
      await expect(railHeading).toBeInViewport({ ratio: 1 });
      await capture("article-capture", step, textSize);
      await expect
        .poll(() => geometry([["article text", articleText]], []))
        .toEqual([]);
      await commentButton.click();
      await expect(comment).toBeVisible();
      const font = await comment.evaluate((el) =>
        parseFloat(getComputedStyle(el).fontSize),
      );
      if (step === 0) {
        standardFont = font;
        expect(standardFont).toBeGreaterThan(0);
      } else {
        expect(font / standardFont).toBeCloseTo(step === 1 ? 1.15 : 1, 2);
      }
      await capture("article-text-size", step, textSize);
      await comments.getByRole("button", { name: "Close comments" }).click();
    }
  });
}

// #812: Library and an open source gave the control an otherwise empty row.
for (const desktop of [false, true]) {
  test(`Text size shares a row in Library and every open source (${desktop ? "Desktop bridge" : "Web"}) (#812)`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await research(page, { desktop });
    const scale = page.getByRole("combobox", {
      name: "Text size",
      exact: true,
    });
    const sizes = [
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
      { width: 1600, height: 900 },
      { width: 760, height: 768 },
    ];
    // Another visible control level with it, and the screen's first control
    // close under the header rather than below an empty band.
    const measure = (first: string) =>
      scale.evaluate((select, selector) => {
        const own = select.closest("label")!;
        const box = own.getBoundingClientRect();
        const beside = [
          ...document.querySelectorAll(
            ".research-project :is(button, select, input)",
          ),
        ].filter((node) => {
          if (own.contains(node) || !node.checkVisibility()) return false;
          const { top, bottom, width } = node.getBoundingClientRect();
          return width > 0 && top < box.bottom && bottom > box.top;
        }).length;
        const project = select.closest(".research-project")!;
        const start = project.querySelector(selector)!.getBoundingClientRect();
        // The page the Desktop frame or the browser may have scrolled.
        const above =
          document.querySelector(".research-frame-header, .research-tabs") ??
          project;
        return {
          beside,
          gap: start.top - above.getBoundingClientRect().bottom,
          fits: box.left >= 0 && box.right <= innerWidth,
        };
      }, first);
    const check = async (where: string, first: string, chosen: string) => {
      await expect(scale, where).toHaveCount(1);
      await expect(scale, where).toHaveValue(chosen);
      for (const size of sizes) {
        await page.setViewportSize(size);
        const label = `${where} at ${size.width}`;
        await expect(scale, label).toBeVisible();
        await expect
          .poll(async () => (await measure(first)).beside, { message: label })
          .toBeGreaterThan(0);
        const { gap, fits } = await measure(first);
        expect(fits, label).toBe(true);
        expect(gap, label).toBeLessThanOrEqual(40);
      }
      // Still at 760 with 125% zoom, where a long title has to give way.
      const zoom = (value: string) =>
        page.evaluate((to) => {
          document.documentElement.style.zoom = to;
        }, value);
      await zoom("1.25");
      expect((await measure(first)).beside, `${where} zoomed`).toBeGreaterThan(
        0,
      );
      await zoom("");
    };
    await scale.selectOption("large");
    await page.locator(LIBRARY_TAB).click();
    await check("Library", '[aria-label="Show"]', "large");
    await scale.selectOption("standard");
    await page.locator(SOURCES_TAB).click();
    await expect(scale).toHaveValue("standard");
    const catalog = page.getByRole("region", { name: "Research sources" });
    const rows = catalog.locator("[data-srow]");
    await expect.poll(() => rows.count()).toBeGreaterThan(8);
    // One of each kind in the fixture; "More source" rows repeat a kind.
    const titles = (
      await rows.locator('[data-f="stitle"]').allInnerTexts()
    ).filter((title) => /fixture/iu.test(title));
    expect(titles.length).toBeGreaterThan(4);
    for (const title of titles) {
      await catalog
        .getByRole("button", { name: title, exact: true })
        .first()
        .click();
      // The approved Sound screen has no Text size menu (#1006). The size
      // chosen on other screens still sets its words.
      if (title === "Fixture audio") {
        const back = page.getByRole("button", { name: "← Sources" });
        await expect(back).toBeVisible();
        await expect(scale).toHaveCount(0);
        await back.click();
        continue;
      }
      // A video's, a web page's and a PDF's own head replaces the plain
      // heading. The PDF's shows its title too, so that one gets long.
      if (!["A fixture video", "A fixture article"].includes(title))
        await page
          .locator(
            title === "Fixture pdf"
              ? ".video-source-frame [data-f='srctitle']"
              : ".research-source-heading h2",
          )
          .evaluate((node) => {
            node.textContent =
              "A long title that needs more than one line ".repeat(4);
          });
      await check(
        title,
        title === "A fixture article"
          ? '[aria-label="Source view"] > button:first-child'
          : '[data-f="back"], .research-source-heading button',
        "standard",
      );
      await page.setViewportSize(sizes[0]!);
      await page
        .getByRole("button", { name: /^(← Sources|Back to Sources)$/ })
        .first()
        .click();
    }
  });
}

// #811: at 125% zoom the Desktop header was wider than a 760px window.
test("the Desktop header and what is under it fit a zoomed narrow window (#811)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 768 });
  await research(page, { desktop: true });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "1.25";
  });
  const fits = async (where: string) => {
    const wide = () =>
      page.evaluate(() => {
        const main = document.querySelector("main.vera-shell")!;
        return [...main.children, ...main.querySelectorAll("[data-gear]")]
          .filter((node) => node.checkVisibility())
          .map((node) => ({
            name: node.className || node.tagName,
            right: Math.round(node.getBoundingClientRect().right),
          }))
          .filter(({ right }) => right > innerWidth);
      });
    await expect.poll(wide, { message: where }).toEqual([]);
    await expect(page.locator("[data-gear]"), where).toBeInViewport({
      ratio: 1,
    });
    // Nor can the whole screen be dragged sideways.
    expect(
      await page.evaluate(() => {
        const main = document.querySelector("main.vera-shell")!;
        const moved = [document.documentElement, main].map((node) => {
          node.scrollLeft = 50;
          const left = node.scrollLeft;
          node.scrollLeft = 0;
          return left;
        });
        return moved;
      }),
      where,
    ).toEqual([0, 0]);
  };
  const catalog = page.getByRole("region", { name: "Research sources" });
  await fits("Sources");
  await page.locator(LIBRARY_TAB).click();
  const rows = page
    .getByRole("region", { name: "Research library" })
    .getByRole("listbox")
    .getByRole("option");
  await expect(rows).toHaveCount(3);
  await fits("Library");
  await rows.first().click();
  await fits("Library detail");
  await page.locator(SOURCES_TAB).click();
  for (const title of ["A fixture video", "A fixture article"]) {
    await catalog.getByRole("button", { name: title, exact: true }).click();
    await expect(page.locator(".video-source-body")).toBeVisible();
    await fits(title);
    await page.locator('[data-f="back"]').first().click();
  }
});

test("Sources keeps its rows when only the totals request fails", async ({
  page,
}) => {
  await research(page);
  const catalog = page.getByRole("region", { name: "Research sources" });
  const title = catalog.getByRole("button", {
    name: "A fixture article",
    exact: true,
  });
  await expect(title).toBeVisible();
  let failed = 0;
  await page.route("**/source-counts", (route) => {
    failed += 1;
    return route.fulfill({ status: 503, json: {} });
  });
  await expect.poll(() => failed, { timeout: 15000 }).toBeGreaterThan(0);
  await expect(title).toBeVisible();
});

test("Sources stays at the top when a refresh follows a window resize", async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 900 });
  const { sourceQueries } = await research(page, { desktop: true });
  const list = page
    .getByRole("region", { name: "Research sources" })
    .getByRole("list", { name: "Sources", exact: true });
  await expect(list.locator("[data-srow]").first()).toBeVisible();
  const refreshed = async () => {
    const reads = sourceQueries.length;
    await expect
      .poll(() => sourceQueries.length, { timeout: 15_000 })
      .toBeGreaterThan(reads);
  };
  // Any other answer drawn after the resize would record the new positions, so
  // hold them all: the list's own refresh has to be the first thing drawn.
  await page.route("**/cloud-api/**", async (route) => {
    if (isKeywordRead(route.request().url())) await route.fallback();
  });
  await refreshed();
  // The header and controls wrap, so every row moves down the window.
  const top = async () => (await list.boundingBox())!.y;
  const before = await top();
  await page.setViewportSize({ width: 380, height: 900 });
  await expect.poll(top).toBeGreaterThan(before + 50);
  // The second read starts only after the first has been drawn.
  await refreshed();
  await refreshed();
  expect(await list.evaluate((node) => node.scrollTop)).toBe(0);
});

// #733: real standalone control geometry, outside the locked lifted crop.
for (const desktop of [false, true]) {
  test(`Sources standalone toolbar is compact and responsive (${desktop ? "Desktop bridge" : "Web"})`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const browserSession = testInfo.project.name === "chromium-attribution";
    const { sourceQueries } = await research(page, {
      desktop,
      ...(browserSession
        ? {
            attribution: {
              browserSession: true,
              roster: async (scope: string) => [
                {
                  projectId: scope,
                  userId,
                  role: "owner" as const,
                  version: 1,
                  createdAt: now,
                  updatedAt: now,
                  user: {
                    id: userId,
                    handle: "fixture",
                    displayName: "Fixture Owner",
                  },
                },
              ],
            },
          }
        : {}),
    });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const search = catalog.getByRole("searchbox", { name: "Search sources" });
    const topic = catalog.getByRole("combobox", { name: "Topic", exact: true });
    const scale = page.getByRole("combobox", {
      name: "Text size",
      exact: true,
    });
    const list = catalog.getByRole("list", { name: "Sources", exact: true });
    const frame = catalog.locator(".research-sources-frame");
    const toolbar = catalog.locator(".research-toolbar");
    const header = page.locator(".research-frame-header");
    const add = catalog.getByRole("button", {
      name: "+ Add source",
      exact: true,
    });
    const kind = catalog.getByRole("combobox", { name: "Kind", exact: true });
    const controls = [search, topic, scale];
    const sizes = [
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
      { width: 1920, height: 1080 },
      { width: 760, height: 900 },
      { width: 380, height: 900 },
    ];
    await expect(
      topic.getByRole("option", { name: "Evidence" }),
    ).toBeAttached();
    await expect
      .poll(() => list.getByRole("listitem").count())
      .toBeGreaterThan(8);
    const box = async (locator: Locator) => {
      const bounds = await locator.boundingBox();
      if (!bounds) throw new Error("Missing visible bounds for " + locator);
      return bounds;
    };
    const bottom = (bounds: Awaited<ReturnType<typeof box>>) =>
      bounds.y + bounds.height;
    for (const viewport of sizes) {
      await page.setViewportSize(viewport);
      for (const textSize of ["standard", "large"]) {
        await scale.selectOption(textSize);
        await expect(scale).toHaveValue(textSize);
        await expect(page.locator(".research-project")).toHaveCSS(
          "--research-text-size",
          textSize === "large" ? "1.15rem" : "1rem",
        );
        await page.evaluate(() => window.scrollTo(0, 0));
        await search.focus();
        // Capture both inherited and corrected compositions before asserting;
        // the full viewport and union of actual controls include the focus ring.
        if (
          textSize === "standard" &&
          (viewport.width === 1280 || viewport.width === 1024)
        ) {
          const renderer = desktop
            ? "desktop-bridge"
            : browserSession
              ? "web-signed-in-fixture"
              : "web-dev-fixture";
          const name = `rs733-${renderer}-${viewport.width}x${viewport.height}`;
          const bounds = await Promise.all(controls.map(box));
          const left = Math.max(
            0,
            Math.floor(Math.min(...bounds.map((b) => b.x))) - 24,
          );
          const top = Math.max(
            0,
            Math.floor(Math.min(...bounds.map((b) => b.y))) - 24,
          );
          const right = Math.min(
            viewport.width,
            Math.ceil(Math.max(...bounds.map((b) => b.x + b.width))) + 24,
          );
          const end = Math.min(
            viewport.height,
            Math.ceil(Math.max(...bounds.map(bottom))) + 8,
          );
          await testInfo.attach(name + "-window", {
            body: await page.screenshot({ animations: "disabled" }),
            contentType: "image/png",
          });
          await testInfo.attach(name + "-toolbar", {
            body: await page.screenshot({
              animations: "disabled",
              clip: { x: left, y: top, width: right - left, height: end - top },
            }),
            contentType: "image/png",
          });
        }
        // Soft failure retains both standard-size baseline captures even
        // when the inherited two-row arrangement fails at the first size.
        let sample: unknown;
        await expect
          .configure({ soft: true, timeout: 2500 })
          .poll(async () => {
            const [searchBox, topicBox, scaleBox] = await Promise.all([
              box(search),
              box(topic),
              box(scale),
            ]);
            const above = await box(toolbar);
            const region = await box(frame);
            const headerBox =
              desktop || browserSession ? await box(header) : null;
            const fields = [searchBox, topicBox, scaleBox];
            const first = await box(list.getByRole("listitem").first());
            const keywords = await box(
              catalog.getByRole("group", { name: "Keywords", exact: true }),
            );
            sample = {
              viewport,
              textSize,
              searchBox,
              topicBox,
              scaleBox,
              toolbar: above,
              header: headerBox,
              frame: region,
              first,
            };
            const failures: string[] = [];
            // The rebuilt header and toolbar must meet; allow one CSS pixel
            // for border/rounding, not the inherited shell grid gutter.
            if (headerBox && Math.abs(above.y - bottom(headerBox)) > 1)
              failures.push("Sources toolbar must meet rebuilt header");
            // All three fields and their 4px focus outlines must fit in the
            // toolbar, not just have nonzero bounds behind the lifted list.
            for (const field of fields) {
              if (
                field.width <= 0 ||
                field.height <= 0 ||
                field.x < above.x + 4 ||
                field.x + field.width > above.x + above.width - 4 ||
                field.y < above.y ||
                bottom(field) + 4 > bottom(above) ||
                field.x < 0 ||
                field.x + field.width > viewport.width ||
                field.y < 0 ||
                bottom(field) > viewport.height
              )
                failures.push("field or focus ring outside toolbar");
            }
            if (viewport.width >= 760) {
              if (
                Math.max(...fields.map(bottom)) -
                  Math.min(...fields.map(bottom)) >
                2
              )
                failures.push("fields must align on one row");
              if (
                above.height > 64 ||
                searchBox.width <= Math.max(topicBox.width, scaleBox.width)
              )
                failures.push("toolbar must be compact with flexible Search");
              // The development credential form is deliberately present
              // only in the dev Web fixture. Enforce the production-shaped
              // absolute inset in both signed-in and Desktop bridge routes;
              // every route still checks compactness and live adjacency.
              if (
                (desktop || browserSession) &&
                viewport.width >= 1024 &&
                region.y > 320
              )
                failures.push("Sources starts too far below header");
            } else {
              // Wrapped rows are permitted, but not blank spacer bands.
              const rows = [...fields].sort((a, b) => a.y - b.y);
              for (const [i, previous] of rows.entries()) {
                const next = rows[i + 1];
                if (next && next.y - bottom(previous) > 32)
                  failures.push("excessive gap between wrapped controls");
              }
              if (above.height > 180)
                failures.push("excessive wrapped toolbar height");
            }
            for (const [i, a] of fields.entries())
              for (const b of fields.slice(i + 1))
                if (
                  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) >
                    1 &&
                  Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y) > 1
                )
                  failures.push("overlapping controls");
            if (
              Math.abs(region.y - bottom(above)) > 2 ||
              Math.abs(bottom(region) - viewport.height) > 2
            )
              failures.push(
                "Sources must occupy remaining height immediately below toolbar",
              );
            if (
              first.y < region.y ||
              first.y >= viewport.height ||
              // 112px of list controls, and the approved keyword row (#1046).
              (viewport.width >= 1024 &&
                first.y - region.y > 112 + keywords.height)
            )
              failures.push(
                "first source row must remain reachable below lifted controls",
              );
            return failures;
          })
          .toEqual([]);
        await testInfo.attach(
          `geometry-${viewport.width}x${viewport.height}-${textSize}`,
          {
            body: JSON.stringify(sample, null, 2),
            contentType: "application/json",
          },
        );
        for (const control of controls) {
          // Actual hit testing detects clipping/occlusion not exposed by a
          // positive bounding box. Test the bottom edge as well as the center.
          await expect.soft
            .poll(
              () =>
                control.evaluate((el) => {
                  const rect = el.getBoundingClientRect();
                  return [rect.top + rect.height / 2, rect.bottom - 1].every(
                    (y) => {
                      const hit = document.elementFromPoint(
                        rect.left + rect.width / 2,
                        y,
                      );
                      return !!hit && el.contains(hit);
                    },
                  );
                }),
              { timeout: 2500 },
            )
            .toBe(true);
        }
        await expect(search).toBeInViewport({ ratio: 1 });
        await expect(topic).toBeInViewport({ ratio: 1 });
        await expect(scale).toBeInViewport({ ratio: 1 });
        for (const action of [kind, add]) {
          await expect
            .poll(async () =>
              actionCoverageProblems(
                await action.evaluate(sampleActionCoverage),
              ),
            )
            .toEqual([]);
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await search.fill("A fixture article");
    await expect
      .poll(() => sourceQueries.at(-1)?.get("q"))
      .toBe("A fixture article");
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(
      list.getByRole("button", { name: "A fixture article", exact: true }),
    ).toBeVisible();
    await search.fill("");
    await topic.selectOption("Evidence");
    await expect
      .poll(() => sourceQueries.at(-1)?.get("topic"))
      .toBe("Evidence");
    await topic.selectOption("");
    await expect.poll(() => sourceQueries.at(-1)?.get("topic") ?? "").toBe("");
    await expect(scale).toHaveValue("large");
    await scale.selectOption("standard");
    await expect(page.locator(".research-project")).toHaveCSS(
      "--research-text-size",
      "1rem",
    );
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  for (const [shell, role] of [
    ["Web", "owner"],
    ["Web", "viewer"],
    ["Desktop", "owner"],
    ["Desktop", "viewer"],
  ] as const) {
    test(`Sources owns scrolling at ${viewport.width}x${viewport.height} (${shell}, ${role})`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await research(page, {
        role,
        hiddenArticle: true,
        desktop: shell === "Desktop",
      });
      const catalog = page.getByRole("region", { name: "Research sources" });
      if (shell === "Desktop") {
        await expect(
          page.getByRole("main", { name: "VERA application shell" }),
        ).toBeVisible();
      }
      const list = catalog.getByRole("list", {
        name: "Sources",
        exact: true,
      });
      const root = catalog.locator(
        'div:has(> [role="list"][aria-label="Sources"])',
      );
      const kind = catalog.getByRole("combobox", {
        name: "Kind",
        exact: true,
      });
      const add = catalog.getByRole("button", {
        name: "+ Add source",
        exact: true,
      });
      const hidden = catalog.getByRole("button", {
        name: "Show hidden (1)",
        exact: true,
      });
      const heading = root.getByRole("button", {
        name: /^Sort by date added/,
      });
      await expect
        .poll(() => list.getByRole("listitem").count())
        .toBeGreaterThan(8);
      await expect(hidden).toBeEnabled();
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect
        .poll(
          async () => {
            const bounds = await root.boundingBox();
            return (
              bounds && {
                x: Math.round(bounds.x),
                width: Math.round(bounds.width),
              }
            );
          },
          { message: "Sources must span the viewport width" },
        )
        .toEqual({ x: 0, width: viewport.width });
      const toolbar = catalog.locator(".research-toolbar");
      await expect
        .poll(
          async () => {
            const bounds = await root.boundingBox();
            const above = await toolbar.boundingBox();
            if (!bounds || !above) return Infinity;
            const toolbarBottom = above.y + above.height;
            return Math.max(
              Math.abs(bounds.y - toolbarBottom),
              Math.abs(bounds.height - (viewport.height - toolbarBottom)),
            );
          },
          { message: "Sources must fill the space below the controls" },
        )
        .toBeLessThanOrEqual(2);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          ),
        )
        .toBeLessThanOrEqual(1);
      await expect(kind).toBeInViewport();
      await expect(add).toBeInViewport();
      await expect(heading).toBeInViewport();
      await expect(hidden).toBeInViewport();
      await expect
        .poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(0);
      if (role === "viewer") {
        await expect(
          catalog.getByRole("button", { name: /^Hide source:/ }),
        ).toHaveCount(0);
      } else {
        await expect(
          catalog.getByRole("button", { name: /^Hide source:/ }).first(),
        ).toBeVisible();
      }

      const controls = [kind, add, heading, hidden];
      const before = await Promise.all(
        controls.map((control) => control.boundingBox()),
      );
      const pageBefore = await page.evaluate(() => window.scrollY);
      await list.hover();
      await page.mouse.wheel(0, 150);
      await expect
        .poll(() => list.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
      await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect
        .poll(() =>
          list.evaluate((el) =>
            Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop),
          ),
        )
        .toBeLessThanOrEqual(1);
      await expect(list.getByRole("listitem").last()).toBeInViewport();
      expect(
        await Promise.all(controls.map((control) => control.boundingBox())),
      ).toEqual(before);
      expect(await page.evaluate(() => window.scrollY)).toBe(pageBefore);

      await kind.selectOption("YouTube");
      await expect(list.getByRole("listitem")).toHaveCount(1);
      await expect(
        list.getByRole("button", { name: "A fixture video", exact: true }),
      ).toBeInViewport();
      await expect
        .poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBe(0);
      await kind.selectOption("any");
      await expect
        .poll(() => list.getByRole("listitem").count())
        .toBeGreaterThan(8);
      await page.locator(LIBRARY_TAB).click();
      await expect(
        page.getByRole("region", { name: "Research library" }),
      ).toBeVisible();
      await page.locator(SOURCES_TAB).click();
      await expect(kind).toBeInViewport();
      await expect(add).toBeInViewport();
    });
  }
}

// R749: a whole-window negative control independent of the locked crops.
// Mutations are private to the synthetic browser page; no app files or design
// baselines change. The original DOM is restored even on assertion failure.
for (const { width, height, desktop } of [
  { width: 1280, height: 800, desktop: true },
  { width: 1024, height: 768, desktop: false },
  { width: 1100, height: 780, desktop: true },
]) {
  test(`R749 screenshot action coverage ${width}x${height} (${desktop ? "desktop fixture" : "web"}, owner)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await research(page, { role: "owner", desktop, hiddenArticle: true });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const add = catalog.getByRole("button", {
      name: "+ Add source",
      exact: true,
    });
    await expect(
      catalog.getByRole("button", { name: "Show hidden (1)", exact: true }),
    ).toBeEnabled();
    await expect
      .poll(() =>
        catalog
          .getByRole("list", { name: "Sources", exact: true })
          .getByRole("listitem")
          .count(),
      )
      .toBeGreaterThan(8);
    await expect(add).toBeEnabled();
    // Connecting the development Web fixture clicks a control in the legacy
    // tools below Sources, which scrolls the document. The compact toolbar
    // then places Add above that retained offset. This is a whole-window
    // screenshot contract: start at the top, as the renderer resize check
    // does, rather than sampling an accidental post-Connect scroll position.
    await page.evaluate(() =>
      window.scrollTo({ top: 0, left: 0, behavior: "instant" }),
    );
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect
      .poll(async () =>
        actionCoverageProblems(await add.evaluate(sampleActionCoverage)),
      )
      .toEqual([]);
    const before = await add.evaluate(sampleActionCoverage);
    const capture = async (state: string) => {
      const name = `r749-${desktop ? "desktop-fixture" : "web"}-owner-${width}x${height}-${state}`;
      await test.info().attach(name, {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      await test.info().attach(`${name}-geometry`, {
        body: JSON.stringify(await add.evaluate(sampleActionCoverage)),
        contentType: "application/json",
      });
    };
    await capture("sources-before");

    // Overlay the primary action without changing its layout box, visibility
    // or viewport intersection. This is the gap in the old geometry checks.
    const overlay = await add.evaluateHandle((element) => {
      const rect = element.getBoundingClientRect();
      const cover = document.createElement("div");
      Object.assign(cover.style, {
        position: "fixed",
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        background: "#131519",
        zIndex: "2147483647",
        pointerEvents: "auto",
      });
      document.body.append(cover);
      return cover;
    });
    try {
      await expect(add).toBeVisible();
      await expect(add).toBeInViewport({ ratio: 1 });
      const obscured = await add.evaluate(sampleActionCoverage);
      expect(obscured.box).toEqual(before.box);
      await capture("action-obscured-negative");
      expect(actionCoverageProblems(obscured)).toEqual([
        "action interior clipped or occluded",
      ]);
    } finally {
      await overlay.evaluate((element) => element.remove());
      await overlay.dispose();
    }

    // A clipping ancestor or clip-path can retain the layout box while only
    // a sliver of the primary action is painted.
    const originalStyle = await add.getAttribute("style");
    try {
      await add.evaluate((element) => {
        element.style.setProperty("clip-path", "inset(0 80% 0 0)", "important");
      });
      const clipped = await add.evaluate(sampleActionCoverage);
      expect(clipped.box).toEqual(before.box);
      await capture("action-clipped-negative");
      expect(actionCoverageProblems(clipped)).toEqual([
        "action interior clipped or occluded",
      ]);
    } finally {
      await add.evaluate((element, style) => {
        if (style === null) element.removeAttribute("style");
        else element.setAttribute("style", style);
      }, originalStyle);
    }
    expect(await add.evaluate(sampleActionCoverage)).toEqual(before);
    await capture("sources-restored");
    await add.click();
    await expect(
      catalog.getByRole("dialog", { name: "Add a source" }),
    ).toBeVisible();
  });
}

// R749: exercise the existing resize detector against real overflow and
// independently require the empty message to occupy the first list row.
test("R749 Sources overflow and empty-state placement negative controls", async ({
  page,
}) => {
  const { resizeViolations } = await import("./fixtures/renderer-resize.ts");
  await page.setViewportSize({ width: 1024, height: 768 });
  await research(page, { role: "owner" });
  const catalog = page.getByRole("region", { name: "Research sources" });
  const list = catalog.getByRole("list", { name: "Sources", exact: true });
  await expect(list.getByRole("listitem").first()).toBeVisible();
  const overflowProblems = async () => {
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error("Sources list has no bounds");
    return resizeViolations({
      viewport: page.viewportSize()!,
      documentWidth: await page.evaluate(
        () => document.documentElement.scrollWidth,
      ),
      regions: [{ name: "list", ...bounds }],
      controls: [],
    });
  };
  const restoreStyle = async (locator: Locator, style: string | null) => {
    await locator.evaluate((element, value) => {
      if (value === null) element.removeAttribute("style");
      else element.setAttribute("style", value);
    }, style);
  };
  await test.step("unexpected horizontal overflow trips resizeViolations", async () => {
    await expect.poll(overflowProblems).toEqual([]);
    const style = await list.getAttribute("style");
    try {
      await list.evaluate((element) => {
        element.style.setProperty(
          "min-width",
          "calc(100vw + 128px)",
          "important",
        );
      });
      expect(await overflowProblems()).toContain(
        "list: horizontal containment",
      );
    } finally {
      await restoreStyle(list, style);
    }
    await expect.poll(overflowProblems).toEqual([]);
  });

  await test.step("wrong empty-state placement trips first-row geometry", async () => {
    const search = catalog.getByRole("searchbox", { name: "Search sources" });
    await search.fill("r749-no-fixture-matches-this-query");
    const empty = list.getByRole("listitem").filter({
      hasText: "No sources match this view.",
    });
    await expect(empty).toBeVisible();
    await expect(list.getByRole("listitem")).toHaveCount(1);
    const placementProblems = () =>
      empty.evaluate((element) => {
        const parent = element.parentElement!;
        const row = element.getBoundingClientRect();
        const container = parent.getBoundingClientRect();
        const top =
          container.top +
          parent.clientTop +
          parseFloat(getComputedStyle(parent).paddingTop);
        return Math.abs(row.top - top) <= 1 &&
          row.left >= container.left - 1 &&
          row.right <= container.right + 1
          ? []
          : ["empty message must start in the Sources list"];
      });
    await expect.poll(placementProblems).toEqual([]);
    const style = await empty.getAttribute("style");
    try {
      await empty.evaluate((element) => {
        element.style.setProperty("transform", "translateY(80px)", "important");
      });
      await expect(empty).toBeVisible();
      expect(await placementProblems()).toEqual([
        "empty message must start in the Sources list",
      ]);
    } finally {
      await restoreStyle(empty, style);
    }
    await expect.poll(placementProblems).toEqual([]);
    await search.fill("");
    await expect(empty).toHaveCount(0);
    await expect(list.getByRole("listitem").first()).toBeVisible();
  });
});

test("Add a source stays inside a short window on every tab (#796)", async ({
  page,
}) => {
  await research(page);
  const catalog = page.getByRole("region", { name: "Research sources" });
  const dialog = catalog.getByRole("dialog", { name: "Add a source" });
  await catalog.getByRole("button", { name: "+ Add source" }).click();
  for (const viewport of [
    { width: 1280, height: 640 },
    { width: 608, height: 614 },
  ]) {
    await page.setViewportSize(viewport);
    for (const name of ["Link", "File", "Typed", "PDF"]) {
      await dialog.getByRole("tab", { name, exact: true }).click();
      const box = (await dialog.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    }
  }
});

test("Bulk add menus sit side by side without overlapping (#814)", async ({
  page,
}) => {
  await research(page);
  const catalog = page.getByRole("region", { name: "Research sources" });
  await catalog.getByRole("button", { name: "+ Add source" }).click();
  const bulkAdd = catalog.getByRole("button", {
    name: "Bulk add",
    exact: true,
  });
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(bulkAdd).toHaveCSS("height", "30px");
    await expect(bulkAdd).toHaveCSS("font-size", "12.5px");
    await expect(bulkAdd).toHaveCSS("font-weight", "600");
  }
  await bulkAdd.click();
  const bulk = page.getByRole("dialog", { name: "Add a source — Bulk add" });
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
    { width: 1600, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    const boxes = [];
    for (const name of ["Source policy", "Worker", "Priority"])
      boxes.push((await bulk.getByLabel(name).boundingBox())!);
    for (const [left, right] of [
      [boxes[0]!, boxes[1]!],
      [boxes[1]!, boxes[2]!],
    ] as const) {
      expect(right.y).toBe(left.y);
      expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    }
    const panel = (await bulk.boundingBox())!;
    expect(boxes[2]!.x + boxes[2]!.width).toBeLessThanOrEqual(
      panel.x + panel.width,
    );
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`YouTube search keeps one footer and every control on screen at ${viewport.width}x${viewport.height} (#776)`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    const videos = Array.from({ length: 12 }, (_, index) => {
      const id = `fixture${String(index).padStart(4, "0")}`;
      return {
        sourceIdentity: {
          schemaVersion: 1,
          provider: "youtube",
          providerMediaId: id,
          canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
        },
        title: `Synthetic video ${index + 1}`,
        availability: "available",
        provenance: { provider: "youtube", resultPosition: index },
      };
    });
    const youtubeSearchBudget = { day: "2026-12-04", limit: 100, remaining: 9 };
    await page.route("**/source-capabilities", (route) =>
      route.fulfill({
        json: {
          providers: ["youtube", "tiktok", "instagram", "facebook"].map(
            (provider) => ({
              provider,
              operations: [
                {
                  operation: "search",
                  configured: provider === "youtube",
                  state: provider === "youtube" ? "available" : "unsupported",
                },
              ],
            }),
          ),
          youtubeSearchBudget,
        },
      }),
    );
    await page.route("**/source-search", (route) =>
      route.fulfill({
        json: {
          outcomes: [
            { provider: "youtube", state: "success", candidates: videos },
          ],
          youtubeSearchBudget,
        },
      }),
    );
    await page.route("**/videos/preflight", (route) => {
      const { inputs, ...options } = route.request().postDataJSON();
      return route.fulfill({
        json: {
          projectId,
          options,
          items: inputs.map((input: string, inputIndex: number) => ({
            input,
            inputIndex,
            status: "ready",
            processingNeed: "transcription",
          })),
          summary: {
            total: inputs.length,
            ready: inputs.length,
            existingTranscripts: 0,
            duplicates: 0,
            unsupported: 0,
            metadataFailed: 0,
          },
        },
      });
    });
    const catalog = page.getByRole("region", { name: "Research sources" });
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const dialog = catalog.getByRole("dialog", { name: "Add a source" });
    await dialog.getByLabel("Link", { exact: true }).fill("immigration");
    await dialog.getByLabel("Link", { exact: true }).press("Enter");
    await expect(dialog.getByText("Synthetic video 1").first()).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveCount(1);
    await expect(
      dialog.getByRole("button", { name: "Add source", exact: true }),
    ).toHaveCount(0);

    // A date range pushes More filters to the end of the row.
    await dialog.getByLabel("Upload date").selectOption("range");
    await dialog.getByRole("button", { name: "More filters" }).click();
    const panel = (await dialog
      .getByRole("group", { name: "More filters" })
      .boundingBox())!;
    const frame = (await dialog.boundingBox())!;
    expect(panel.x).toBeGreaterThanOrEqual(frame.x);
    expect(panel.x + panel.width).toBeLessThanOrEqual(frame.x + frame.width);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();

    for (const video of videos)
      await dialog
        .getByRole("checkbox", { name: `Pick ${video.title}`, exact: true })
        .check();
    await dialog
      .getByRole("button", { name: "Continue with 12 videos" })
      .click();
    const check = page.getByRole("dialog", { name: "Check and add" });
    await check.getByRole("button", { name: "Options" }).click();
    // A laptop window at 125% zoom is this short.
    await page.setViewportSize({ width: viewport.width, height: 614 });
    const lastMenu = (await check.getByLabel("Priority").boundingBox())!;
    const addButton = (await check
      .getByRole("button", { name: "Add 12 videos" })
      .boundingBox())!;
    expect(addButton.y).toBeGreaterThanOrEqual(lastMenu.y + lastMenu.height);
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  for (const scenario of ["mixed", "all duplicates", "paste reuse"] as const) {
    test(`YouTube search review ${scenario} at ${viewport.width}x${viewport.height} (#1029)`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      await research(page);
      const videos = ["AAAAAAAAAAA", "BBBBBBBBBBB"].map(
        (providerMediaId, index) => ({
          sourceIdentity: {
            schemaVersion: 1,
            provider: "youtube",
            providerMediaId,
            canonicalUrl: `https://www.youtube.com/watch?v=${providerMediaId}`,
          },
          title: `Synthetic pick ${index + 1}`,
          availability: "available",
          provenance: { provider: "youtube", resultPosition: index },
          inProject: false,
        }),
      );
      const urls = videos.map((video) => video.sourceIdentity.canonicalUrl);
      const youtubeSearchBudget = {
        day: "2026-12-04",
        limit: 100,
        remaining: 9,
      };
      await page.route("**/source-capabilities", (route) =>
        route.fulfill({
          json: {
            providers: ["youtube", "tiktok", "instagram", "facebook"].map(
              (provider) => ({
                provider,
                operations: [
                  {
                    operation: "search",
                    configured: provider === "youtube",
                    state: provider === "youtube" ? "available" : "unsupported",
                  },
                ],
              }),
            ),
            youtubeSearchBudget,
          },
        }),
      );
      await page.route("**/source-search", (route) =>
        route.fulfill({
          json: {
            outcomes: [
              { provider: "youtube", state: "success", candidates: videos },
            ],
            youtubeSearchBudget,
          },
        }),
      );
      const preflights: ReturnType<typeof BatchPreflightRequestSchema.parse>[] =
        [];
      const finished = (input: string) =>
        input === urls[0] || scenario === "all duplicates";
      await page.route("**/videos/preflight", (route) => {
        const body = BatchPreflightRequestSchema.parse(
          route.request().postDataJSON(),
        );
        preflights.push(body);
        const { inputs, ...options } = body;
        const items = inputs.map((input, inputIndex) => ({
          input,
          inputIndex,
          title: videos.find(
            (video) => video.sourceIdentity.canonicalUrl === input,
          )?.title,
          ...(finished(input)
            ? {
                status: "existing-transcript",
                processingNeed: "reuse-shared",
                catalogVideoId: id(10290 + inputIndex),
                activeTranscriptVersionId: id(10295 + inputIndex),
              }
            : { status: "ready", processingNeed: "transcription" }),
        }));
        const reusable = inputs.filter(finished).length;
        return route.fulfill({
          json: {
            projectId,
            reviewId: id(10300 + preflights.length),
            paidEstimate: {
              currency: "USD",
              fits: true,
              estimateMicros: inputs.length * 10000,
            },
            options: { ...options, sourcePolicy: "prefer-existing" },
            items,
            summary: {
              total: inputs.length,
              ready: inputs.length - reusable,
              existingTranscripts: reusable,
              duplicates: 0,
              unsupported: 0,
              metadataFailed: 0,
            },
          },
        });
      });
      const creates: unknown[] = [];
      await page.route(
        `**/api/projects/${projectId}/transcription-batches`,
        (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          const {
            inputs,
            name,
            reviewId,
            reviewedSourcePolicy,
            acceptedEstimateMicros,
            ...options
          } = route.request().postDataJSON();
          creates.push({
            inputs,
            reviewId,
            reviewedSourcePolicy,
            acceptedEstimateMicros,
            options,
          });
          const receipt = processingBatch(
            projectId,
            (inputs as string[]).map((input, inputIndex) => ({
              ...processingItem(
                id(10290 + inputIndex),
                id(10310 + inputIndex),
                finished(input) ? "ready_for_review" : "queued",
                1,
                id(10320),
              ),
              input,
              inputIndex,
              ...(finished(input)
                ? {
                    status: "existing-transcript" as const,
                    processingNeed: "reuse-shared" as const,
                    activeTranscriptVersionId: id(10295 + inputIndex),
                  }
                : {}),
            })),
          );
          return route.fulfill({
            status: 201,
            json: {
              ...receipt,
              batch: { ...receipt.batch, name },
              summary: {
                ...receipt.summary,
                ready: receipt.items.filter((item) => item.status === "ready")
                  .length,
                existingTranscripts: receipt.items.filter(
                  (item) => item.status === "existing-transcript",
                ).length,
              },
              progress: {
                ...receipt.progress,
                queued: receipt.items.filter((item) => item.state === "queued")
                  .length,
                active: 0,
                readyForReview: receipt.items.filter(
                  (item) => item.state === "ready_for_review",
                ).length,
              },
            },
          });
        },
      );
      const catalog = page.getByRole("region", { name: "Research sources" });
      await catalog.getByRole("button", { name: "+ Add source" }).click();
      const add = catalog.getByRole("dialog", {
        name: "Add a source",
        exact: true,
      });
      if (scenario === "paste reuse") {
        await add
          .getByRole("button", { name: "Bulk add", exact: true })
          .click();
        const bulk = catalog.getByRole("dialog", {
          name: "Add a source — Bulk add",
          exact: true,
        });
        await bulk
          .getByLabel("YouTube URLs or video IDs, one per line")
          .fill(urls.join("\n"));
        await bulk.getByRole("button", { name: "Preflight 2" }).click();
        await expect(
          bulk.getByText("1 reusable", { exact: false }),
        ).toBeVisible();
        await expect(
          bulk.getByRole("row").filter({ hasText: "Synthetic pick 1" }),
        ).toContainText("reuse-shared");
        await expect(
          bulk.getByRole("button", { name: "Create batch" }),
        ).toBeEnabled();
        await testInfo.attach("paste-review", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        await bulk.getByRole("button", { name: "Create batch" }).click();
        await expect(bulk).toHaveCount(0);
        expect(preflights.map((body) => body.inputs)).toEqual([urls]);
      } else {
        await add.getByLabel("Link", { exact: true }).fill("immigration");
        await add.getByLabel("Link", { exact: true }).press("Enter");
        for (const video of videos)
          await add
            .getByRole("checkbox", { name: `Pick ${video.title}`, exact: true })
            .check();
        await add
          .getByRole("button", { name: "Continue with 2 videos" })
          .click();
        const check = page.getByRole("dialog", { name: "Check and add" });
        const rows = check
          .getByRole("list", { name: "Videos to add" })
          .getByRole("listitem");
        await expect(rows).toHaveCount(2);
        await expect(rows.nth(0)).toContainText("Synthetic pick 1");
        await expect(rows.nth(0)).toContainText("Duplicate");
        await expect(rows.nth(0)).toContainText("It will be skipped.");
        await expect(rows.nth(1)).toContainText("Synthetic pick 2");
        await expect(rows.nth(1)).toContainText(
          scenario === "mixed" ? "Ready" : "Duplicate",
        );
        const create = check.getByRole("button", {
          name: scenario === "mixed" ? "Add 1 video" : "Add 0 videos",
          exact: true,
        });
        expect(preflights.map((body) => body.inputs)).toEqual(
          scenario === "mixed" ? [urls, urls.slice(1)] : [urls],
        );
        await testInfo.attach("search-review", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        if (scenario === "all duplicates") {
          await expect(
            check.getByText("Estimated cost:", { exact: false }),
          ).toHaveCount(0);
          await expect(create).toBeDisabled();
          expect(creates).toEqual([]);
          return;
        }
        await expect(
          check.getByText("Estimated cost: $0.01", { exact: true }),
        ).toBeVisible();
        await expect(create).toBeEnabled();
        await create.click();
        await expect(check).toHaveCount(0);
      }
      const { inputs, ...options } = preflights.at(-1)!;
      expect(creates).toEqual([
        {
          inputs,
          reviewId: id(10300 + preflights.length),
          reviewedSourcePolicy: "prefer-existing",
          acceptedEstimateMicros: inputs.length * 10000,
          options,
        },
      ]);
    });
  }
}

test("Sources list: Kind, Hide with Undo, Show hidden and the Add dialog (RS-DF-11/12)", async ({
  page,
}) => {
  const { sourceQueries } = await research(page);
  const catalog = page.getByRole("region", { name: "Research sources" });
  const title = catalog.getByRole("button", {
    name: "A fixture article",
    exact: true,
  });
  await expect(title).toBeVisible();

  await catalog.locator('[data-f="skind"]').selectOption("Web page");
  await expect(catalog.getByText(/^Showing \d+ of \d+ sources$/)).toBeVisible();
  await expect.poll(() => sourceQueries.at(-1)?.get("kind")).toBe("web_page");
  await catalog.locator('[data-f="skind"]').selectOption("any");

  await catalog
    .getByRole("button", { name: "Hide source: A fixture article" })
    .click();
  const note = catalog.getByRole("status").filter({ hasText: "hidden from" });
  await expect(note).toHaveText(
    "\u201CA fixture article\u201D is hidden from Sources. Its Library items stay in Library.Undo",
  );
  await expect(catalog.getByRole("button", { name: "Undo" })).toBeFocused();
  await expect(title).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(title).toBeFocused();

  await catalog
    .getByRole("button", { name: "Hide source: A fixture article" })
    .click();
  await catalog.getByRole("button", { name: "Show hidden (1)" }).click();
  await expect(
    catalog.getByText("1 hidden source", { exact: true }),
  ).toBeVisible();
  await expect(
    catalog.getByRole("button", { name: "\u2190 Back to Sources" }),
  ).toHaveAttribute("aria-pressed", "true");
  await catalog
    .getByRole("button", { name: "Show in Sources: A fixture article" })
    .click();
  await expect(
    catalog.getByText("\u201CA fixture article\u201D is back in Sources."),
  ).toBeVisible();
  const add = catalog.getByRole("button", { name: "+ Add source" });
  await expect(add).toBeFocused();
  await expect(title).toBeVisible();

  await add.click();
  const dialog = catalog.getByRole("dialog", { name: "Add a source" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Link", { exact: true })).toBeFocused();
  // r14's Link panel is one field: no per-kind buttons.
  await expect(
    dialog.getByRole("button", { name: "Web page URL" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`A Why note typed on Link never leaves another Add tab silent at ${viewport.width}x${viewport.height} (#813)`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    const catalog = page.getByRole("region", { name: "Research sources" });
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const dialog = catalog.getByRole("dialog", { name: "Add a source" });
    const tab = (name: string) =>
      dialog.getByRole("tab", { name, exact: true }).click();
    const why = dialog.getByLabel(/^Why this\?/);
    const says = dialog.getByRole("alert");
    const message =
      "Clear the Why draft on the Link tab before adding a different source.";
    await why.fill("Look at the closing times");

    await tab("PDF");
    await expect(says).toHaveCount(0);
    await dialog.getByLabel("PDF file").setInputFiles({
      name: "Fixture.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("fixture"),
    });
    await dialog
      .getByRole("button", { name: "Add source", exact: true })
      .click();
    await expect(says).toHaveText(message);
    await expect(says).toBeInViewport();

    await tab("File");
    await expect(says).toHaveCount(0);
    await expect(why).toHaveCount(0);
    await dialog.getByRole("button", { name: "File copy or preview" }).click();
    await expect(says).toHaveText(message);

    await tab("Typed");
    await expect(why).toHaveCount(0);
    await expect(dialog.getByText("Shared Why notes are")).toHaveCount(0);
    await dialog.getByLabel("Article title · required").fill("An article");
    await dialog.getByLabel("Quote · required").fill("A quote");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(says).toHaveText(message);

    // The note is kept, and clearing it is what the message asked for.
    await tab("Link");
    await expect(why).toHaveValue("Look at the closing times");
    await why.fill("");
    await tab("PDF");
    await dialog.getByRole("radio", { name: "Public URL" }).click();
    await dialog.getByLabel("PDF URL").fill("https://example.org/a.pdf");
    const sent = page.waitForRequest("**/pdfs/from-url");
    await dialog
      .getByRole("button", { name: "Add source", exact: true })
      .click();
    await sent;
  });

  test(`Add dialog branches, explicit URL handoff and cancel are read-only at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() !== "GET" &&
        request.url().includes(`/api/projects/${projectId}/`) &&
        !isKeywordRead(request.url())
      )
        writes.push(request.url());
    });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const add = catalog.getByRole("button", { name: "+ Add source" });
    await add.click();
    const dialog = catalog.getByRole("dialog", { name: "Add a source" });
    await expect(dialog.getByLabel("Link", { exact: true })).toBeFocused();
    await dialog.getByRole("tab", { name: "File", exact: true }).click();
    await expect(
      dialog.getByRole("button", {
        name: /File (copy or preview|from this Mac)/,
      }),
    ).toBeVisible();
    await expect(dialog.getByText("fixture picker")).toHaveCount(0);
    // VERA Web (RS-DF-21): the design's web File panel. Open in Desktop is
    // not wired yet: it says so only on hover or focus, and a click changes
    // nothing.
    const webFile = dialog.locator('[data-f="add-file-web"]');
    await expect(webFile).toContainText(
      "Files from your computer are added in VERA Desktop, which keeps the original on that Mac. VERA Web can’t read local files.",
    );
    const openDesktop = webFile.getByRole("button", {
      name: "Open in Desktop",
      exact: true,
    });
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await openDesktop.hover();
    await expect(page.getByRole("tooltip")).toHaveText(
      "Open VERA Desktop directly to add local files.",
    );
    await page.mouse.move(2, 2);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await openDesktop.focus();
    await expect(page.getByRole("tooltip")).toHaveText(
      "Open VERA Desktop directly to add local files.",
    );
    await expect(openDesktop).toHaveAttribute("aria-disabled", "true");
    await expect(openDesktop).toHaveAccessibleDescription(
      "Open VERA Desktop directly to add local files.",
    );
    const beforeOpenDesktop = page.url();
    const beforeOpenDesktopPages = page.context().pages().length;
    await openDesktop.press("Enter");
    await openDesktop.press("Space");
    await openDesktop.evaluate((button: HTMLButtonElement) => button.click());
    await expect(dialog).toBeVisible();
    await expect(webFile).toBeVisible();
    expect(page.url()).toBe(beforeOpenDesktop);
    expect(page.context().pages()).toHaveLength(beforeOpenDesktopPages);
    expect(writes).toEqual([]);
    await expect(webFile.getByRole("status")).toHaveText("");
    await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
    await expect(
      dialog.getByRole("button", { name: "Save", exact: true }),
    ).toBeDisabled();
    await dialog.getByLabel("Article title · required").fill("Unsaved article");
    await dialog.getByLabel("Quote · required").fill("Unsaved quotation");
    await expect(
      dialog.getByRole("button", { name: "Save", exact: true }),
    ).toBeEnabled();
    await dialog.getByRole("tab", { name: "PDF", exact: true }).click();
    await expect(dialog.getByLabel("PDF file")).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Add source", exact: true }),
    ).toBeDisabled();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(add).toBeFocused();
    await add.click();
    await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
    await expect(dialog.getByLabel("Article title · required")).toHaveValue("");
    await dialog.getByRole("tab", { name: "Link", exact: true }).click();
    // Editing the shared Why draft is local until an explicit source add.
    const why = dialog.getByLabel(/^Why this\?/);
    await expect(why).toBeEditable();
    await why.fill("A draft that must not be saved on cancel");
    await expect(why).toHaveValue("A draft that must not be saved on cancel");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    expect(writes).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
    expect(writes).toEqual([]);
  });

  for (const [pasted, needs] of [
    ["https://example.org/news/cooling-centers", undefined],
    ["https://example.org/report.pdf", undefined],
    ["https://example.org/map.png", "Title · required"],
    ["https://example.org/interview.m4a", "Source name · required"],
  ] as const) {
    test(`Add source asks inside the window, and Cancel and Escape save nothing: ${pasted} at ${viewport.width}x${viewport.height} (#815)`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await research(page);
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() !== "GET" &&
          request.url().includes(`/api/projects/${projectId}/`) &&
          !isKeywordRead(request.url())
        )
          writes.push(request.url());
      });
      const catalog = page.getByRole("region", { name: "Research sources" });
      const add = catalog.getByRole("button", { name: "+ Add source" });
      const dialog = catalog.getByRole("dialog", { name: "Add a source" });
      const link = dialog.getByLabel("Link", { exact: true });
      const go = dialog.getByRole("button", {
        name: "Add source",
        exact: true,
      });
      for (const leave of ["Cancel", "Escape"]) {
        await add.click();
        await expect(link).toBeFocused();
        await link.fill(pasted);
        if (needs) {
          // Enter goes to what is missing; nothing is sent.
          await expect(go).toBeDisabled();
          await link.press("Enter");
          await expect(dialog.getByLabel(needs)).toBeFocused();
          await page.keyboard.type("Fixture name");
        }
        await expect(go).toBeEnabled();
        const box = (await go.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
        if (leave === "Escape") await page.keyboard.press("Escape");
        else
          await dialog
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
        await expect(dialog).toBeHidden();
        await expect(add).toBeFocused();
      }
      expect(writes).toEqual([]);
    });
  }
}

test("Escape while a source is being saved closes the window and returns to + Add source (#815)", async ({
  page,
}) => {
  await research(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/pdfs/from-url", async (route) => {
    await held;
    await route.abort();
  });
  const catalog = page.getByRole("region", { name: "Research sources" });
  const add = catalog.getByRole("button", { name: "+ Add source" });
  await add.click();
  const dialog = catalog.getByRole("dialog", { name: "Add a source" });
  await dialog
    .getByLabel("Link", { exact: true })
    .fill("https://example.org/report.pdf");
  const go = dialog.getByRole("button", { name: "Add source", exact: true });
  await go.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("Saving…");
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("tab", { name: "Link", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  release();
});

const pngPixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
for (const fixture of [
  {
    entry: "example.org/news/cooling-centers",
    endpoint: "/sources",
    source: 951,
  },
  {
    entry: "http://example.org/news/cooling-centers",
    endpoint: "/sources",
    source: 951,
  },
  { entry: "example.org/report.pdf", endpoint: "/pdfs/from-url", source: 13 },
  {
    entry: "example.org/map.png",
    endpoint: "/stills/from-url",
    source: 10,
    name: "Title · required",
  },
  {
    entry: "example.org/interview.m4a",
    endpoint: "/audio/from-url",
    source: 11,
    name: "Source name · required",
  },
  {
    entry: "PDF tab, file",
    endpoint: "/pdfs/from-file",
    source: 13,
    file: { name: "Report.pdf", mimeType: "application/pdf" },
  },
  { entry: "PDF tab, public URL", endpoint: "/pdfs/from-url", source: 13 },
  {
    entry: "File tab, image",
    endpoint: "/stills/from-file",
    source: 10,
    name: "Title · required",
    file: { name: "map.png", mimeType: "image/png" },
  },
  {
    entry: "File tab, audio",
    endpoint: "/audio/from-file",
    source: 11,
    name: "Source name · required",
    file: { name: "Street sound.wav", mimeType: "audio/wav" },
  },
] as const) {
  // A failed add keeps the entry and the keyboard's place; trying again sends
  // the same write once more and opens what it saved.
  test(`Add source sends the full link: ${fixture.entry} (#815)`, async ({
    page,
  }) => {
    const { items, sources } = await research(page);
    const web = fixture.endpoint === "/sources";
    const still = fixture.endpoint.startsWith("/stills");
    const onLink = /^(?:http:\/\/)?example/.test(fixture.entry);
    const expected = !onLink
      ? "https://example.org/report.pdf"
      : fixture.entry.startsWith("http")
        ? fixture.entry
        : `https://${fixture.entry}`;
    const bodies: string[] = [];
    await page.route(
      `**/cloud-api/api/projects/${projectId}${fixture.endpoint}`,
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        bodies.push(route.request().postDataBuffer()!.toString("latin1"));
        if (bodies.length === 1)
          return route.fulfill({
            status: 503,
            json: {
              error: {
                code: "internal_error",
                message: "Synthetic failure",
                retryable: true,
              },
            },
          });
        if (web) return route.fallback();
        return route.fulfill({
          status: 201,
          json: still
            ? items.find(
                (item) =>
                  item.kind === "still" && item.sourceId === id(fixture.source),
              )
            : sources.find((source) => source.id === id(fixture.source)),
        });
      },
    );
    const catalog = page.getByRole("region", { name: "Research sources" });
    const add = catalog.getByRole("button", { name: "+ Add source" });
    await add.click();
    const dialog = catalog.getByRole("dialog", { name: "Add a source" });
    const file =
      "file" in fixture
        ? {
            ...fixture.file,
            buffer: still
              ? pngPixel
              : fixture.endpoint.startsWith("/audio")
                ? generatedAudio()
                : Buffer.from("%PDF fixture"),
          }
        : undefined;
    let entered;
    if (onLink) {
      entered = dialog.getByLabel("Link", { exact: true });
      await entered.fill(fixture.entry);
    } else if (fixture.entry.startsWith("PDF")) {
      await dialog.getByRole("tab", { name: "PDF", exact: true }).click();
      if (file) await dialog.getByLabel("PDF file").setInputFiles(file);
      else {
        await dialog.getByRole("radio", { name: "Public URL" }).click();
        entered = dialog.getByLabel("PDF URL");
        await entered.fill(expected);
      }
    } else {
      await dialog.getByRole("tab", { name: "File", exact: true }).click();
      await dialog
        .getByRole("button", { name: "File copy or preview" })
        .click();
      const choose = dialog.getByLabel("Image or audio file");
      await expect(choose).toBeFocused();
      await choose.setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("not a picture"),
      });
      await expect(dialog.getByRole("alert")).toHaveText(
        "Choose a JPEG, PNG or WebP image, or an audio file.",
      );
      await choose.setInputFiles(file!);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      if (fixture.endpoint.startsWith("/audio")) {
        await expect(dialog.getByLabel(fixture.name!)).toHaveValue(
          "Street sound",
        );
        await expect(dialog.getByLabel(/(?:source|audio) role/i)).toHaveCount(
          0,
        );
      }
    }
    if ("name" in fixture)
      await dialog.getByLabel(fixture.name).fill("Fixture name");
    const go = dialog.getByRole("button", {
      name: fixture.entry.startsWith("File") ? "Add file" : "Add source",
      exact: true,
    });
    await go.focus();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Synthetic failure");
    await expect(dialog.getByRole("alert")).toBeInViewport();
    await expect(go).toBeFocused();
    if (entered)
      await expect(entered).toHaveValue(onLink ? fixture.entry : expected);
    if ("name" in fixture)
      await expect(dialog.getByLabel(fixture.name)).toHaveValue("Fixture name");
    if (file)
      expect(
        await dialog
          .locator('input[type="file"]')
          .evaluate((el) => (el as HTMLInputElement).files![0]!.name),
      ).toBe(file.name);
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(workspace).toHaveCount(0);
    await catalog
      .locator(
        `[data-srow="${web ? id(951) : id(fixture.source!)}"] [data-f="stitle"]`,
      )
      .click();
    await expect(workspace.getByRole("heading").first()).toContainText(
      web
        ? expected
        : `Fixture ${{ 10: "image", 11: "audio", 13: "pdf" }[fixture.source as 10]}`,
    );
    expect(bodies).toHaveLength(2);
    if (!file) {
      const sent = JSON.parse(bodies[0]!);
      expect(JSON.parse(bodies[1]!)).toEqual(sent);
      expect(web ? sent.details.submittedUrl : sent.url).toBe(expected);
      if ("name" in fixture) expect(sent.title).toBe("Fixture name");
    } else {
      const key = /idempotencyKey":"([^"]+)"/;
      expect(key.exec(bodies[1]!)![1]).toBe(key.exec(bodies[0]!)![1]);
    }
    // No old form is left below the list.
    await expect(page.locator(".research-intake")).toHaveCount(0);
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`#420 typed Add entry attribution survives reload without relabeling old sources at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { addedSources, sources } = await research(page, {
      attribution: {
        browserSession: false,
        roster: async (scope) => [
          {
            projectId: scope,
            userId,
            role: "owner",
            version: 1,
            createdAt: now,
            updatedAt: now,
            user: {
              id: userId,
              handle: "fixture",
              displayName: "Fixture Owner",
            },
          },
        ],
      },
      beforeOpen: async (records) => {
        // Keep the attribution fixture's existing Book intact.
        records.unshift(
          LibrarySourceSchema.parse({
            id: id(905),
            projectId,
            addedBy: userId,
            version: 1,
            kind: "offline",
            details: { subtype: "print_article" },
            bibliography: {
              title: confirmed("Historical print article"),
              authors: { value: ["Earlier author"], state: "confirmed" },
              publication: confirmed("Earlier Gazette"),
            },
          }),
        );
      },
    });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const row = (name: string) =>
      catalog.getByRole("listitem").filter({
        has: page.getByRole("button", { name, exact: true }),
      });
    const assertOldRows = async () => {
      await expect(
        row("Fixture offline").getByText("Fixture Press", { exact: true }),
      ).toBeVisible();
      await expect(row("Fixture offline")).not.toContainText("typed by");
      await expect(
        row("Historical print article").getByText(
          "Earlier author · Earlier Gazette",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(row("Historical print article")).not.toContainText(
        "typed by",
      );
    };
    await assertOldRows();
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
    await dialog
      .getByLabel("Article title · required")
      .fill("New print article");
    await dialog.getByLabel("Byline", { exact: true }).fill("New author");
    await dialog.getByLabel("Publication or site").fill("New Gazette");
    await dialog.getByLabel("Publication date").fill("2026");
    await dialog
      .getByLabel("Quote · required")
      .fill("A newly typed quotation.");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(dialog).toHaveCount(0);
    await expect(workspace).toHaveCount(0);
    await row("New print article").locator('[data-f="stitle"]').click();
    await expect(
      workspace.getByRole("heading", { name: "New print article" }),
    ).toBeVisible();
    expect(addedSources).toHaveLength(1);
    expect(addedSources[0]).toMatchObject({
      kind: "offline",
      details: { subtype: "print_article", entry: "typed" },
      bibliography: {
        title: confirmed("New print article"),
        authors: { value: ["New author"], state: "confirmed" },
        publication: confirmed("New Gazette"),
        date: confirmed("2026"),
      },
    });
    expect(
      sources.find(({ id: sourceId }) => sourceId === id(951)),
    ).toMatchObject({
      addedBy: userId,
      details: { subtype: "print_article", entry: "typed" },
    });
    const assertNewRow = async () => {
      // The development credential has no hosted-session identity; the
      // admitted roster resolves the saved creator's name.
      await expect(
        row("New print article").getByText(
          "New author · New Gazette, 2026 · typed by Fixture Owner",
          { exact: true },
        ),
      ).toBeVisible();
    };
    await workspace.getByRole("button", { name: "Back to Sources" }).click();
    await assertNewRow();
    await assertOldRows();
    await page.reload();
    await page
      .getByLabel("Development session credential")
      .fill(`Bearer ${userId}|fixture:research`);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await assertNewRow();
    await assertOldRows();
    expect(addedSources).toHaveLength(1);
  });

  test(`Typed Add Save and add another opens the source's Type a quote panel and focuses the exact second saved quote at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { sent, addedSources, items, offlineReadCount } = await research(
      page,
      {
        delayOfflineRead: true,
      },
    );
    await page.getByRole("button", { name: "+ Add source" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
    const book = viewport.width === 1024;
    if (book) await dialog.getByRole("radio", { name: "Book" }).click();
    const title = dialog.getByLabel(
      book ? "Book title · required" : "Article title · required",
    );
    const quote = dialog.getByLabel("Quote · required");
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    const more = dialog.getByRole("button", { name: "Save and add another" });
    await expect(save).toBeDisabled();
    await expect(more).toBeDisabled();
    await title.fill("Offline fixture title");
    await dialog
      .getByLabel(book ? "Author" : "Byline", { exact: true })
      .fill("Separate author");
    await quote.fill("Same exact quotation\nSecond line.");
    await dialog.getByLabel("Quoted person · optional").fill("Witness One");
    await dialog.getByLabel("Location", { exact: true }).fill("12");
    await expect(save).toBeEnabled();
    await expect(more).toBeEnabled();
    await more.click();
    // r14: Add closes, the new source opens, and its Type a quote panel
    // opens with the receipt and focus in the quote field.
    await expect(dialog).toBeHidden();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(
      workspace.getByRole("heading", { name: "Offline fixture title" }),
    ).toBeVisible();
    const panel = workspace.getByRole("dialog", { name: "Type a quote" });
    await expect(panel.locator('[data-f="tq-receipt"]')).toHaveText(
      "Source added with your quote, p. 12. Type the next quote.",
    );
    await expect(panel.getByRole("status")).toHaveCount(1);
    const next = panel.locator('[data-f="tq-text"]');
    await expect(next).toBeFocused();
    await expect(next).toHaveValue("");
    await expect(panel.getByText("Offline fixture title")).toBeVisible();
    const panelSave = panel.getByRole("button", { name: "Save", exact: true });
    await expect(panelSave).toBeDisabled();
    await next.fill("Same exact quotation\nSecond line.");
    await expect(panel.locator('[data-f="tq-receipt"]')).toHaveCount(0);
    await panelSave.click();
    await expect(panel).toBeHidden();
    await expect(workspace.getByText("Typed · no media")).toBeVisible();
    const row = workspace.locator(`[data-lq="${id(352)}"]`);
    await expect(row).toBeFocused();
    await expect(row.locator("p")).toHaveText(
      "Same exact quotation\nSecond line.",
    );
    await expect(workspace.locator(`[data-lq="${id(351)}"]`)).toBeVisible();
    expect(addedSources).toHaveLength(1);
    expect(addedSources[0]).toMatchObject({
      kind: "offline",
      details: { subtype: book ? "book" : "print_article", entry: "typed" },
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      sourceId: id(951),
      content: { speaker: "Witness One", location: "p. 12" },
      idempotencyKey: expect.any(String),
    });
    expect(sent[1]).toMatchObject({
      sourceId: id(951),
      idempotencyKey: expect.any(String),
    });
    expect(sent[0]).not.toMatchObject({
      idempotencyKey: (sent[1] as { idempotencyKey: string }).idempotencyKey,
    });
    await expect(workspace.getByText("— Witness One")).toBeVisible();
    expect(
      await workspace.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(items.filter((item) => item.sourceId === id(951))).toHaveLength(2);
    // A catalog refresh must not steal focus after the receipt has been
    // consumed. Window focus triggers the same refresh as the 4 s poll, so the
    // test does not sit idle waiting for the interval.
    const type = workspace.getByRole("button", { name: "Type a quote" });
    await type.focus();
    const readsBefore = offlineReadCount.value;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    // Passive reads are throttled to one per refresh interval (4 s).
    await expect
      .poll(() => offlineReadCount.value, { timeout: 12_000 })
      .toBeGreaterThan(readsBefore);
    await expect(type).toBeFocused();
    await workspace.getByRole("button", { name: "Back to Sources" }).click();
    await page
      .getByRole("button", { name: "Offline fixture title", exact: true })
      .click();
    await expect(row).toBeVisible();
    await expect(row).not.toBeFocused();
    console.log(
      `RS-DF-16 synthetic live-app acceptance ${viewport.width}x${viewport.height}: exact receipt focus, same-source reuse, no horizontal overflow`,
    );
  });

  test(`Offline source Type a quote creates, focuses and edits the newest quote at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { items, sent } = await research(page);
    await page
      .getByRole("button", { name: "Fixture offline", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(workspace.getByText("No quotes logged yet.")).toBeVisible();
    // Type a quote opens r14's panel; Cancel closes it without a write and
    // returns focus to the button.
    const type = workspace.getByRole("button", { name: "Type a quote" });
    await type.click();
    const panel = workspace.getByRole("dialog", { name: "Type a quote" });
    const text = panel.locator('[data-f="tq-text"]');
    await expect(text).toBeFocused();
    await expect(panel.getByText("Fixture offline")).toBeVisible();
    await text.fill("Discarded quote");
    await panel.getByRole("button", { name: "Cancel" }).click();
    await expect(panel).toBeHidden();
    await expect(type).toBeFocused();
    expect(sent).toHaveLength(0);
    await type.click();
    await expect(text).toHaveValue("");
    // Escape closes an untouched panel, but never throws away typed words.
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(type).toBeFocused();
    await type.click();
    await text.fill("Words worth keeping");
    await page.keyboard.press("Escape");
    await expect(text).toHaveValue("Words worth keeping");
    await text.fill("");
    // The lifted attachment control selects a real file and removal leaves
    // the quote save unchanged.
    const picture = panel.getByRole("button", { name: "Attach picture…" });
    await expect(picture).toBeEnabled();
    const chooser = page.waitForEvent("filechooser");
    await picture.click();
    await (
      await chooser
    ).setFiles({
      name: "page.png",
      mimeType: "image/png",
      buffer: Buffer.from("fixture"),
    });
    await expect(panel.getByText("page.png attached")).toBeVisible();
    await panel.getByRole("button", { name: "Remove picture" }).click();
    await expect(picture).toBeVisible();
    // Simulate a transient picture failure on the exact new quote. The retry
    // must not create another quote or change the selected save disposition.
    const picturePath = `**/cloud-api/api/projects/${projectId}/library-reference-pictures/quote/${id(351)}`;
    const picturePosts: string[] = [];
    await page.route(picturePath, async (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({ status: 404, json: {} });
      picturePosts.push(route.request().url());
      if (picturePosts.length === 1)
        return route.fulfill({
          status: 503,
          json: { error: { message: "Picture storage unavailable" } },
        });
      return route.fulfill({ status: 201, json: { revisionId: id(801) } });
    });
    const secondChooser = page.waitForEvent("filechooser");
    await picture.click();
    await (
      await secondChooser
    ).setFiles({
      name: "page.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await text.fill("A newest exact quote");
    const save = panel.getByRole("button", { name: "Save", exact: true });
    await save.click();
    await expect(panel.getByText(/Picture storage unavailable/)).toBeVisible();
    await expect(text).toHaveAttribute("readonly", "");
    await expect(
      panel.getByRole("button", { name: "Save and add another" }),
    ).toBeDisabled();
    expect(sent).toHaveLength(1);
    await save.click();
    await expect(panel).toBeHidden();
    expect(sent).toHaveLength(1);
    expect(picturePosts).toHaveLength(2);
    await page.unroute(picturePath);
    const newest = workspace.locator(`[data-lq="${id(351)}"]`);
    await expect(newest).toBeFocused();
    await expect(newest.getByText("A newest exact quote")).toBeVisible();
    // Editing a logged quote keeps the existing versioned editor.
    await newest.getByRole("button", { name: "Add quoted person" }).click();
    const editor = workspace.getByRole("region", { name: "Typed quotes" });
    await editor.getByLabel("Speaker name").fill("Corrected witness");
    await editor.getByRole("button", { name: "Save changes" }).click();
    await expect(newest).toBeFocused();
    await expect(newest.getByText("— Corrected witness")).toBeVisible();
    expect(items.find((item) => item.id === id(351))?.version).toBe(2);
    const libraryLink = newest.getByRole("button", { name: "View in Library" });
    await expect(libraryLink).toBeEnabled();
    await libraryLink.focus();
    await page.keyboard.press("Enter");
    const catalog = page.getByRole("region", { name: "Research library" });
    const detail = catalog.getByRole("region", { name: "Library item detail" });
    await expect(detail).toContainText("A newest exact quote");
    const selected = catalog.locator(`[data-row="${id(351)}"]`);
    await expect(selected).toHaveAttribute("aria-selected", "true");
    if (viewport.width > 1024) await expect(selected).toBeFocused();
    else await expect(detail.locator('[data-f="title"]')).toBeFocused();

    const edit = detail.getByRole("button", { name: "Edit" });
    await edit.click();
    const personEditor = detail.getByRole("region", { name: "Typed quotes" });
    const speaker = personEditor.getByLabel("Speaker name");
    await expect(speaker).toBeFocused();
    await speaker.fill("Library correction");
    await personEditor.getByRole("button", { name: "Save changes" }).click();
    await expect(personEditor).toHaveCount(0);
    await expect(detail).toContainText("Library correction");
    await expect(edit).toBeFocused();
    expect(items.find((item) => item.id === id(351))?.version).toBe(3);

    await edit.click();
    await speaker.fill("My unsaved correction");
    const current = items.find((item) => item.id === id(351))!;
    expect(current.kind).toBe("quote");
    items[items.indexOf(current)] = LibraryItemSchema.parse({
      ...current,
      version: 4,
      content: { ...current.content, speaker: "Another editor" },
    });
    await personEditor.getByRole("button", { name: "Save changes" }).click();
    await expect(personEditor.getByRole("alert")).toBeVisible();
    await expect(speaker).toHaveValue("My unsaved correction");
    await expect(
      personEditor.getByRole("button", { name: "Save changes" }),
    ).toBeDisabled();
    await personEditor
      .getByRole("button", { name: "Reload latest quote" })
      .click();
    await expect(
      personEditor.getByText("Another editor", { exact: true }),
    ).toBeVisible();
    await personEditor.getByRole("button", { name: "Cancel edit" }).click();
    await expect(edit).toBeFocused();
    expect(items.find((item) => item.id === id(351))?.version).toBe(4);

    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("Clipboard refused");
          },
        },
      });
    });
    await detail.getByRole("button", { name: "Copy quote + citation" }).click();
    await expect(
      detail.getByText("Unable to copy to the clipboard. Try again."),
    ).toBeVisible();
  });
}

test("offline source quote read failures are visible and retryable", async ({
  page,
}) => {
  const { offlineReadFailure } = await research(page, {
    failOfflineReads: true,
  });
  await page
    .getByRole("button", { name: "Fixture offline", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Source workspace" });
  const alert = workspace.getByRole("alert");
  await expect(alert).toContainText(
    "Research could not complete this request.",
  );
  offlineReadFailure.active = false;
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(workspace.getByText("No quotes logged yet.")).toBeVisible();
  await expect(alert).toHaveCount(0);
});

test("offline source viewers see the status without a write action", async ({
  page,
}) => {
  const { items } = await research(page, { reader: true });
  const fixture = items[0]!;
  const quote = LibraryItemSchema.parse({
    ...fixture,
    id: id(894),
    sourceId: id(14),
    kind: "quote",
    content: { text: "Viewer's exact quote", speaker: "Witness" },
  });
  items.push(quote);
  await page
    .getByRole("button", { name: "Fixture offline", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await expect(workspace.getByText("Typed · no media")).toBeVisible();
  await expect(workspace.getByText("Viewer's exact quote")).toBeVisible();
  await expect(
    workspace.getByRole("button", { name: "Type a quote" }),
  ).toHaveCount(0);
  const row = workspace.locator(`[data-lq="${quote.id}"]`);
  const link = row.getByRole("button", { name: "View in Library" });
  await expect(link).toBeEnabled();
  await link.click();
  const catalog = page.getByRole("region", { name: "Research library" });
  const detail = catalog.getByRole("region", { name: "Library item detail" });
  await expect(detail).toContainText("Viewer's exact quote");
  await expect(catalog.locator(`[data-row="${quote.id}"]`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const edit = detail.getByRole("button", { name: "Edit" });
  await expect(edit).toHaveAttribute("aria-disabled", "true");
  await edit.focus();
  await page.keyboard.press("Enter");
  await expect(
    detail.getByRole("region", { name: "Typed quotes" }),
  ).toHaveCount(0);
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  const size = `${viewport.width}x${viewport.height}`;
  const typedQuote = (fixture: LibraryItem) =>
    LibraryItemSchema.parse({
      ...fixture,
      id: id(805),
      sourceId: id(14),
      kind: "quote",
      content: { text: "The first logged quote", speaker: "Witness" },
    });

  /** The development session forgets its credential on a reload. */
  const reload = async (page: Page) => {
    await page.reload();
    await page
      .getByLabel("Development session credential")
      .fill(`Bearer ${userId}|fixture:research`);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
  };

  test(`#805 a typed source opens on its quotes and keeps its citation fields at ${size}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { items } = await research(page);
    items.push(typedQuote(items[0]!));
    await page
      .getByRole("button", { name: "Fixture offline", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    const quote = workspace.locator(`[data-lq="${id(805)}"]`);
    await expect(quote).toBeInViewport({ ratio: 1 });
    await expect(
      workspace.getByRole("button", { name: "Type a quote" }),
    ).toBeInViewport({ ratio: 1 });

    // The panel is as tall as the source view, which on a short source is
    // still the design's: the window under its top bar (715 and 685px).
    await workspace.getByRole("button", { name: "Type a quote" }).click();
    const panel = workspace.getByRole("dialog", { name: "Type a quote" });
    expect((await panel.boundingBox())!.height).toBeGreaterThanOrEqual(
      viewport.height - 86,
    );
    await panel.getByRole("button", { name: "Cancel" }).click();

    const citation = workspace
      .locator("summary")
      .filter({ hasText: "Citation" });
    await expect(citation).toContainText(
      "Fixture offline. Incomplete: no author, publisher, year.",
    );
    await citation.press("Enter");
    const publisher = workspace.getByLabel("Publisher");
    await publisher.fill("Fixture Press");
    // Closing the line keeps what was typed.
    await citation.press("Enter");
    await expect(publisher).toBeHidden();
    await citation.press("Enter");
    await expect(publisher).toHaveValue("Fixture Press");
    await workspace.getByRole("button", { name: "Save citation" }).click();
    await expect(workspace.getByText("Citation saved.")).toBeVisible();
    await reload(page);
    await expect(quote).toBeInViewport({ ratio: 1 });
    await expect(citation).toContainText("Fixture offline, Fixture Press.");
    await citation.click();
    await expect(publisher).toHaveValue("Fixture Press");
  });

  test(`#805 an image source opens on its picture at ${size}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    const picture = await readFile(
      new URL(
        "../../docs/design/claude-design/r14/assets/synthetic-frame-rc0152.png",
        import.meta.url,
      ),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/stills/*/assets/*`,
      (route) => route.fulfill({ contentType: "image/png", body: picture }),
    );
    await page
      .getByRole("button", { name: "Fixture image", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    const image = workspace
      .locator(".stills-preview-frame")
      .getByRole("img", { name: "A retained still" });
    // More than half of the picture itself, without scrolling.
    await expect(image).toBeInViewport({ ratio: 0.6 });

    const citation = workspace
      .locator("summary")
      .filter({ hasText: "Citation" });
    // The citation line follows the picture and its details.
    const pictureBox = (await image.boundingBox())!;
    expect((await citation.boundingBox())!.y).toBeGreaterThanOrEqual(
      pictureBox.y + pictureBox.height,
    );
    await citation.click();
    await workspace.getByLabel("Credit").first().fill("City survey");
    await workspace.getByRole("button", { name: "Save citation" }).click();
    await expect(workspace.getByText("Citation saved.")).toBeVisible();
    await reload(page);
    await expect(image).toBeInViewport({ ratio: 0.6 });
    await citation.click();
    await expect(workspace.getByLabel("Credit").first()).toHaveValue(
      "City survey",
    );
  });

  test(`#805 a Viewer reads the citation without empty fields at ${size}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { items } = await research(page, { reader: true });
    items.push(typedQuote(items[0]!));
    const workspace = page.getByRole("region", { name: "Source workspace" });
    for (const kind of ["offline", "image"]) {
      await page
        .getByRole("button", { name: `Fixture ${kind}`, exact: true })
        .click();
      if (kind === "offline")
        await expect(
          workspace.locator(`[data-lq="${id(805)}"]`),
        ).toBeInViewport({ ratio: 1 });
      const citation = workspace
        .locator("summary")
        .filter({ hasText: "Citation" });
      // The citation follows a picture, so there it is a scroll away.
      if (kind === "image") {
        const picture = workspace.locator(".stills-preview-frame");
        await expect(picture).toBeInViewport({ ratio: 0.6 });
        expect((await citation.boundingBox())!.y).toBeGreaterThanOrEqual(
          (await picture.boundingBox())!.y +
            (await picture.boundingBox())!.height,
        );
        await citation.scrollIntoViewIfNeeded();
      }
      await expect(citation).toBeInViewport();
      await citation.click();
      await expect(citation.locator("..").getByRole("definition")).toHaveText([
        `Fixture ${kind}`,
      ]);
      await expect(workspace.getByRole("textbox")).toHaveCount(0);
      await workspace.getByRole("button", { name: "Back to Sources" }).click();
    }
  });
}

async function editOfflineNote(page: Page, hosted: boolean) {
  const { items, sources, switchAccount, renewMembership } = await research(
    page,
    hosted
      ? {
          attribution: { browserSession: true, roster: async () => [] },
        }
      : {},
  );
  const quote = LibraryItemSchema.parse({
    ...items[0]!,
    id: id(1217),
    sourceId: id(14),
    kind: "quote",
    content: { text: "An unfinished thought", speaker: "Witness" },
    notes: "Original note",
  });
  items.push(quote);
  const open = page.getByRole("button", {
    name: "Fixture offline",
    exact: true,
  });
  const edit = page.getByRole("button", {
    name: "Edit quoted person",
    exact: true,
  });
  const note = page.getByRole("textbox", { name: "Quote note", exact: true });
  await open.click();
  await edit.click();
  await expect(note).toHaveValue("Original note");
  await note.fill("Unfinished note");
  return {
    open,
    edit,
    note,
    quote,
    items,
    sources,
    switchAccount,
    renewMembership,
  };
}

test("#1217 project drafts follow verified membership and stay private across accounts", async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== "chromium-attribution",
    "Requires the hosted account and membership fixture.",
  );
  const { open, edit, note, switchAccount, renewMembership } =
    await editOfflineNote(page, true);
  const picker = page.getByLabel("Target project");
  const away = async () => {
    await picker.selectOption(otherProjectId);
    await expect(
      page.getByRole("button", { name: "Other project article", exact: true }),
    ).toBeVisible();
    await expect(note).toHaveCount(0);
    expect(
      await page.evaluate(
        () =>
          !window.dispatchEvent(
            new Event("beforeunload", { cancelable: true }),
          ),
      ),
    ).toBe(true);
  };
  await away();
  await picker.selectOption(projectId);
  await open.click();
  await expect(note).toHaveValue("Unfinished note");
  await away();
  renewMembership();
  await picker.selectOption(projectId);
  await open.click();
  await edit.click();
  await expect(note).toHaveValue("Original note");
  await note.fill("Private to the new membership");
  await away();
  switchAccount(secondMemberId);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.locator(`[data-popen="${projectId}"]`).click();
  await open.click();
  await edit.click();
  await expect(note).toHaveValue("Original note");
  expect(
    await page.evaluate(
      () =>
        !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    ),
  ).toBe(false);
});

test("#1217 downtime notice warns for either changed field until cancelled", async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== "chromium-attribution",
    "Requires the hosted account menu.",
  );
  await research(page, {
    attribution: {
      browserSession: true,
      roster: async () => [],
      plannedDowntime: { canManage: true, notice: null },
    },
  });
  await page.locator("[data-acct-btn]").click();
  await page.locator("[data-acct-downtime]").click();
  const dialog = page.getByRole("dialog", { name: "Planned downtime notice" });
  const warns = () =>
    page.evaluate(
      () =>
        !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    );
  expect(await warns()).toBe(false);
  await dialog.getByLabel("Message").fill("Maintenance");
  expect(await warns()).toBe(true);
  await dialog.getByLabel("Message").fill("");
  expect(await warns()).toBe(false);
  await dialog.getByLabel(/Show until/).fill("2032-12-01T00:00:00Z");
  expect(await warns()).toBe(true);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(await warns()).toBe(false);
  await page.route("**/cloud-api/api/planned-downtime", (route) =>
    route.fulfill({
      json: {
        canManage: true,
        notice: { ...route.request().postDataJSON(), revision: id(1217) },
      },
    }),
  );
  await page.locator("[data-acct-btn]").click();
  await page.locator("[data-acct-downtime]").click();
  await expect(dialog.getByLabel(/Show until/)).toHaveValue("");
  await dialog.getByLabel("Message").fill("Maintenance");
  await dialog.getByLabel(/Show until/).fill("2032-12-01T00:00:00Z");
  await dialog.getByRole("button", { name: "Show notice" }).click();
  await expect(dialog).toBeHidden();
  expect(await warns()).toBe(false);
});

for (const action of ["reload", "tab close"] as const) {
  test(`#1217 warns on ${action} and keeps the note when I stay`, async ({
    page,
  }, info) => {
    const { note } = await editOfflineNote(
      page,
      info.project.name === "chromium-attribution",
    );
    const dialogs: string[] = [];
    page.on("dialog", async (dialog) => {
      dialogs.push(dialog.type());
      await dialog.dismiss();
    });
    if (action === "reload") {
      // A dismissed reload never commits a navigation for Playwright to await.
      await page.evaluate(() => window.setTimeout(() => location.reload(), 0));
    } else {
      await page.close({ runBeforeUnload: true });
    }
    await expect.poll(() => dialogs).toEqual(["beforeunload"]);
    await expect(note).toHaveValue("Unfinished note");
  });
}

test("#1217 Back to Sources keeps a note until saved, then reload is quiet", async ({
  page,
}, info) => {
  const hosted = info.project.name === "chromium-attribution";
  const { open, note, edit } = await editOfflineNote(page, hosted);
  if (hosted)
    await expect(page.getByText("Synced", { exact: true })).toBeHidden();
  await page
    .getByRole("button", { name: "Back to Sources", exact: true })
    .click();
  await open.click();
  await expect(note).toHaveValue("Unfinished note");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(note).toHaveCount(0);
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.type());
    await dialog.accept();
  });
  await page.reload();
  expect(dialogs).toEqual([]);
  if (!hosted) {
    await page
      .getByLabel("Development session credential")
      .fill(`Bearer ${userId}|fixture:research`);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
  }
  await edit.click();
  await expect(note).toHaveValue("Unfinished note");
});

test("#1217 switching quote editors keeps both drafts", async ({
  page,
}, info) => {
  const { edit, note } = await editOfflineNote(
    page,
    info.project.name === "chromium-attribution",
  );
  const type = page.getByRole("button", { name: "Type a quote", exact: true });
  const text = page.locator('[data-f="tq-text"]');
  await type.press("Enter");
  await text.fill("New quotation");
  await edit.press("Enter");
  await expect(note).toHaveValue("Unfinished note");
  await type.press("Enter");
  await expect(text).toHaveValue("New quotation");
});

for (const mode of ["new", "existing"]) {
  test(`#1217 saving a citation preserves the ${mode} quote draft`, async ({
    page,
  }, info) => {
    const { open, note } = await editOfflineNote(
      page,
      info.project.name === "chromium-attribution",
    );
    const field = mode === "new" ? page.locator('[data-f="tq-text"]') : note;
    if (mode === "new") {
      await note.fill("Original note");
      await page
        .getByRole("button", { name: "Type a quote", exact: true })
        .press("Enter");
      await field.fill("Unfinished note");
    }
    await page
      .locator("summary")
      .filter({ hasText: "Citation" })
      .press("Enter");
    await page.getByLabel("Publisher", { exact: true }).fill("Revised Press");
    await page.getByRole("button", { name: "Save citation" }).press("Enter");
    await expect(page.getByText("Citation saved.")).toBeVisible();
    await expect(field).toHaveValue("Unfinished note");
    expect(
      await page.evaluate(
        () =>
          !window.dispatchEvent(
            new Event("beforeunload", { cancelable: true }),
          ),
      ),
    ).toBe(true);
    await page
      .getByRole("button", { name: "Back to Sources", exact: true })
      .press("Enter");
    await open.click();
    await expect(field).toHaveValue("Unfinished note");
  });
}

test("a typed note returns after another member revises the source while away", async ({
  page,
}) => {
  const { open, note, quote, sources } = await editOfflineNote(page, false);
  await page
    .getByRole("button", { name: "Back to Sources", exact: true })
    .click();
  await expect(open).toBeVisible();
  sources.find((source) => source.id === quote.sourceId)!.version++;
  await open.click();
  await expect(note).toHaveValue("Unfinished note");
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toBeEnabled();
});

test("#1263 Library reopens a parked person draft after a citation revision", async ({
  page,
}) => {
  const { items, sources } = await research(page);
  const quote = LibraryItemSchema.parse({
    ...items[0]!,
    id: id(1263),
    sourceId: id(14),
    kind: "quote",
    content: { text: "Words with a person draft", speaker: "Witness" },
    notes: "Original note",
  });
  items.push(quote);
  const nav = page.getByRole("navigation", { name: "Research", exact: true });
  const row = page.locator(`[data-row="${quote.id}"]`);
  const detail = page.getByRole("region", { name: "Library item detail" });
  const speaker = detail.getByRole("textbox", { name: "Speaker name" });
  await nav.locator(LIBRARY_TAB).click();
  await row.click();
  await detail.getByRole("button", { name: "Edit", exact: true }).click();
  await speaker.fill("Parked speaker name");

  await nav.locator(SOURCES_TAB).click();
  await expect(speaker).toHaveCount(0);
  const source = sources.find(({ id }) => id === quote.sourceId)!;
  source.version++;
  source.bibliography.publisher = confirmed("Revised Press");

  await nav.locator(LIBRARY_TAB).click();
  await row.click();
  await expect(detail).toContainText("Revised Press");
  await expect(speaker).toHaveValue("Parked speaker name");
  await detail.getByRole("button", { name: "Save changes" }).click();
  await expect(speaker).toHaveCount(0);
  expect(items.find(({ id }) => id === quote.id)).toMatchObject({
    version: quote.version + 1,
    content: { speaker: "Parked speaker name" },
    notes: "Original note",
  });
});

test("#1217 a newer quote requires review before saving a returning draft", async ({
  page,
}, info) => {
  const { open, note, items, quote } = await editOfflineNote(
    page,
    info.project.name === "chromium-attribution",
  );
  await page
    .getByRole("button", { name: "Back to Sources", exact: true })
    .click();
  await expect(open).toBeVisible();
  items[items.indexOf(quote)] = LibraryItemSchema.parse({
    ...quote,
    version: 2,
    notes: "Another member's note",
  });
  await open.click();
  await expect(note).toHaveValue("Unfinished note");
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Reload latest quote" }).click();
  await expect(
    page.getByText("Another member's note", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Discard my draft and reload" })
    .click();
  await expect(note).toHaveValue("Another member's note");
});

test("#806 a typed page reads p. 12 on the source, in Library and when copied; an older bare number keeps its record", async ({
  page,
}) => {
  const { items, sent } = await research(page);
  items.push(
    LibraryItemSchema.parse({
      ...items[0]!,
      id: id(806),
      sourceId: id(14),
      kind: "quote",
      createdAt: "2026-11-20T12:00:00.000Z",
      content: { text: "Saved before the fix", location: "88" },
    }),
  );
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          Reflect.set(window, "copied", text);
        },
      },
    });
  });
  await page
    .getByRole("button", { name: "Fixture offline", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Source workspace" });
  const older = workspace.locator(`[data-lq="${id(806)}"]`);
  await expect(older).toContainText("p. 88 · ");

  // Editing the older quote's person leaves its saved location alone.
  await older.getByRole("button", { name: "Add quoted person" }).click();
  const editor = workspace.getByRole("region", { name: "Typed quotes" });
  await expect(editor.getByLabel("Page / location")).toHaveValue("88");
  await editor.getByLabel("Speaker name").fill("Ana Whitcomb");
  await editor.getByRole("button", { name: "Save changes" }).click();
  await expect(older).toContainText("— Ana Whitcomb");
  await expect(older).toContainText("p. 88 · ");
  expect(items.find((item) => item.id === id(806))).toMatchObject({
    version: 2,
    content: { location: "88" },
  });

  await workspace.getByRole("button", { name: "Type a quote" }).click();
  const panel = workspace.getByRole("dialog", { name: "Type a quote" });
  await panel.locator('[data-f="tq-text"]').fill("Typed on a page");
  await panel.getByLabel("Location", { exact: true }).fill("12");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  const newer = workspace
    .locator("[data-lq]")
    .filter({ hasText: "Typed on a page" });
  await expect(newer).toContainText("p. 12 · ");
  expect(sent.at(-1)).toMatchObject({ content: { location: "p. 12" } });

  for (const [row, quote, location] of [
    [newer, "Typed on a page", "p. 12"],
    [older, "Saved before the fix", "p. 88"],
  ] as const) {
    await row.getByRole("button", { name: "View in Library" }).click();
    const detail = page
      .getByRole("region", { name: "Research library" })
      .getByRole("region", { name: "Library item detail" });
    await expect(detail).toContainText(quote);
    await expect(detail.getByText(location, { exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "Copy quote + citation" }).click();
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "copied")))
      .toBe(`${quote}\nFixture offline, ${location}`);
    await detail.getByRole("button", { name: "Open source" }).click();
  }
});

for (const scenario of [
  "normal",
  "parallel",
  "parallel-newer-page",
  "hidden",
  "insert",
  "hide",
  "wrong-hidden-page",
  "delete",
  "refuse",
  "detail-refuse",
  "detail-delete",
  "route",
] as const) {
  test(`R717 saved quote navigation: ${scenario}`, async ({ page }) => {
    const { items } = await research(page, { reader: true });
    const fixture = items[0]!;
    const quote = LibraryItemSchema.parse({
      ...fixture,
      id: id(29940),
      sourceId: id(14),
      kind: "quote",
      content: { text: "R717 exact saved quote" },
    });
    // Put the target at the last row of the second page in the fixture's
    // default order. Other rows are generated, not source-workspace quotes.
    items.splice(
      0,
      items.length,
      ...Array.from({ length: 59 }, (_, i) =>
        LibraryItemSchema.parse({
          ...fixture,
          id: id(19000 + i),
          hidden: false,
        }),
      ),
      quote,
    );
    await page
      .getByRole("button", { name: "Fixture offline", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    const link = workspace
      .locator(`[data-lq="${quote.id}"]`)
      .getByRole("button", { name: "View in Library" });
    await expect(link).toBeEnabled();
    const calls: string[] = [];
    const locator = (url: URL) =>
      url.pathname.endsWith("/items/" + quote.id) &&
      url.searchParams.get("locate") === "true";
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    await page.route(locator, async (route) => {
      requested();
      if (scenario === "normal") return route.fallback();
      if (scenario === "hidden") return route.fallback();
      if (scenario === "route") await held;
      if (scenario === "insert")
        items.unshift(
          LibraryItemSchema.parse({ ...fixture, id: id(18999), hidden: false }),
        );
      if (scenario === "hide")
        items[items.indexOf(quote)] = LibraryItemSchema.parse({
          ...quote,
          hidden: true,
        });
      if (scenario === "delete") items.splice(items.indexOf(quote), 1);
      if (scenario === "refuse")
        return route.fulfill({ status: 403, json: {} });
      return route.fulfill({ json: { item: quote, page: 1 } });
    });
    const parallel =
      scenario === "parallel" || scenario === "parallel-newer-page";
    if (parallel) {
      await page.route(
        (url) =>
          url.pathname.endsWith("/items") &&
          url.searchParams.get("offset") === "30" &&
          !url.searchParams.has("sourceId"),
        async (route) => {
          await held;
          await route.fallback();
        },
      );
      await page.route(
        (url) =>
          url.pathname.endsWith("/items/" + quote.id) &&
          !url.searchParams.has("locate"),
        async (route) => {
          if (scenario === "parallel-newer-page")
            items[items.indexOf(quote)] = LibraryItemSchema.parse({
              ...quote,
              version: quote.version + 1,
              content: { text: "R717 newer quote" },
            });
          await route.fulfill({ json: quote });
        },
      );
    }
    if (scenario === "wrong-hidden-page") {
      await page.route(
        (url) =>
          url.pathname.endsWith("/items") &&
          url.searchParams.get("offset") === "30" &&
          !url.searchParams.has("sourceId"),
        (route) =>
          route.fulfill({
            json: [...items.slice(30, 59), { ...quote, hidden: true }],
          }),
      );
    }
    if (scenario === "detail-refuse" || scenario === "detail-delete") {
      await page.route(
        (url) =>
          url.pathname.endsWith("/items/" + quote.id) &&
          !url.searchParams.has("locate"),
        (route) =>
          route.fulfill({
            status: scenario === "detail-refuse" ? 403 : 404,
            json: {},
          }),
      );
    }
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (
        req.method() === "GET" &&
        !url.searchParams.has("sourceId") &&
        (url.pathname.endsWith("/items") ||
          url.pathname.endsWith("/items/" + quote.id))
      )
        calls.push(url.pathname + url.search);
    });
    if (scenario === "hidden")
      items[items.indexOf(quote)] = LibraryItemSchema.parse({
        ...quote,
        hidden: true,
      });
    const parallelDetail = parallel
      ? page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname.endsWith("/items/" + quote.id) &&
            !new URL(response.url()).searchParams.has("locate"),
        )
      : undefined;
    await link.click();
    await started;
    const catalog = page.getByRole("region", { name: "Research library" });
    const detail = catalog.getByRole("region", { name: "Library item detail" });
    if (scenario === "route") {
      await page.locator(SOURCES_TAB).first().click();
      release();
      await expect(
        page.getByRole("region", { name: "Research sources" }),
      ).toBeVisible();
      await expect(detail).toHaveCount(0);
      return;
    }
    if (parallelDetail) {
      try {
        await (await parallelDetail).finished();
        // The page is deliberately held until detail has returned. Neither
        // an unchecked detail nor an old selection may paint in this window.
        await expect(detail).toHaveCount(0);
      } finally {
        release();
      }
    }
    if (
      scenario === "normal" ||
      scenario === "hidden" ||
      scenario === "parallel"
    ) {
      await expect(detail).toContainText("R717 exact saved quote");
      await expect(catalog.locator(`[data-row="${quote.id}"]`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      if (scenario !== "hidden")
        await expect(
          catalog.getByText("Page 2", { exact: true }),
        ).toBeVisible();
      expect(calls).toHaveLength(3);
      expect(calls[0]).toContain("locate=true");
      expect(calls[1]).toContain(
        scenario === "hidden" ? "offset=0" : "offset=30",
      );
      expect(calls[1]).toContain(
        scenario === "hidden" ? "hidden=only" : "hidden=exclude",
      );
    } else {
      await expect(
        catalog
          .getByRole("alert")
          .filter({ hasText: /moved|complete this request/ }),
      ).toBeVisible();
      await expect(detail).toHaveCount(0);
    }
  });
}

// Opt-in generated timing evidence, not a normal wall-clock CI gate. Run the
// same test file against baseline and candidate (R717_BASELINE=1 for baseline).
for (const count of [2000, 10000]) {
  test(`R717 saved quote navigation timing: ${count} items`, async ({
    browser,
  }) => {
    test.skip(process.env.R717_TIMING !== "1", "Opt-in R717 timing receipt");
    test.setTimeout(20 * (count * 2 + 15000));
    const samples: {
      ms: number;
      requests: number;
      bytes: number;
      snapshotRequests: number;
      snapshotBytes: number;
    }[] = [];
    for (let sample = 0; sample < 20; sample++) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      try {
        const page = await context.newPage();
        const { items } = await research(page, { reader: true });
        const fixture = items[0]!;
        const quote = LibraryItemSchema.parse({
          ...fixture,
          id: id(90000),
          sourceId: id(14),
          kind: "quote",
          content: { text: "R717 timed exact saved quote" },
        });
        items.splice(
          0,
          items.length,
          ...Array.from({ length: count - 1 }, (_, i) =>
            LibraryItemSchema.parse({
              ...fixture,
              id: id(20000 + i),
              hidden: false,
            }),
          ),
          quote,
        );
        await page
          .getByRole("button", { name: "Fixture offline", exact: true })
          .click();
        const link = page
          .locator(`[data-lq="${quote.id}"]`)
          .getByRole("button", { name: "View in Library" });
        await expect(link).toBeEnabled();
        let requests = 0;
        let bytes = 0;
        let snapshotRequests = 0;
        let snapshotBytes = 0;
        const bodyReads: Promise<void>[] = [];
        const targetPath = (url: URL) =>
          !url.searchParams.has("sourceId") &&
          (url.pathname.endsWith("/items") ||
            url.pathname.endsWith("/items/" + quote.id));
        const snapshotPath = (url: URL) =>
          url.pathname.endsWith("/items/snapshot") &&
          !url.searchParams.has("sourceId");
        page.on("request", (request) => {
          if (request.method() !== "GET") return;
          const url = new URL(request.url());
          if (targetPath(url)) requests++;
          if (snapshotPath(url)) snapshotRequests++;
        });
        await page.route(targetPath, async (route) => {
          if (
            route.request().method() === "GET" &&
            targetPath(new URL(route.request().url()))
          ) {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          await route.fallback();
        });
        page.on("response", (response) => {
          if (response.request().method() !== "GET") return;
          const url = new URL(response.url());
          if (targetPath(url) || snapshotPath(url))
            bodyReads.push(
              response.finished().then(async (error) => {
                if (error) return; // Aborted requests transferred no complete body.
                const body = await response.body();
                if (targetPath(url)) bytes += body.length;
                else snapshotBytes += body.length;
              }),
            );
        });
        // Measure actual browser-render readiness from the click, not the
        // runner's expect() backoff (100/250/500/1000ms), which can report a
        // paint hundreds of milliseconds after it is already visible.
        await link.evaluate((element) =>
          element.addEventListener(
            "click",
            () => performance.mark("r717-open"),
            { capture: true, once: true },
          ),
        );
        await link.click();
        const catalog = page.getByRole("region", { name: "Research library" });
        const paint = await page.waitForFunction(
          ({ id, text }) => {
            const start = performance.getEntriesByName("r717-open")[0];
            const detail = document.querySelector<HTMLElement>(
              '[aria-label="Library item detail"]',
            );
            const row = document.querySelector<HTMLElement>(
              `[data-row="${id}"][aria-selected="true"]`,
            );
            const visible = (element: HTMLElement | null) =>
              !!element &&
              element.getClientRects().length > 0 &&
              getComputedStyle(element).visibility === "visible";
            return start &&
              detail &&
              visible(detail) &&
              visible(row) &&
              detail.innerText.includes(text)
              ? performance.now() - start.startTime
              : false;
          },
          { id: quote.id, text: "R717 timed exact saved quote" },
          { polling: "raf", timeout: 30_000 },
        );
        const ms = await paint.jsonValue();
        if (typeof ms !== "number") throw new Error("No correct quote paint");
        await expect(
          catalog.getByRole("region", { name: "Library item detail" }),
        ).toContainText("R717 timed exact saved quote", { timeout: 30000 });
        await expect(
          catalog.locator(`[data-row="${quote.id}"]`),
        ).toHaveAttribute("aria-selected", "true");
        await expect(
          catalog.getByText(`Page ${Math.ceil(count / libraryPageSize)}`, {
            exact: true,
          }),
        ).toBeVisible();
        await expect(catalog.locator(`[data-row="${quote.id}"]`)).toBeFocused();
        await Promise.all(bodyReads);
        samples.push({ ms, requests, bytes, snapshotRequests, snapshotBytes });
      } finally {
        await context.close();
      }
    }
    const p95 = [...samples].sort((a, b) => a.ms - b.ms)[
      Math.ceil(samples.length * 0.95) - 1
    ]!.ms;
    console.log(
      JSON.stringify({ issue: 717, count, latencyMs: 150, samples, p95 }),
    );
    if (process.env.R717_BASELINE !== "1") {
      expect(
        Math.max(...samples.map((sample) => sample.requests)),
      ).toBeLessThanOrEqual(3);
      expect(p95).toBeLessThanOrEqual(1000);
    }
  });
}

for (const { desktop, ...viewport } of [
  { width: 1280, height: 800, desktop: false },
  { width: 1024, height: 768, desktop: false },
  { width: 1280, height: 800, desktop: true },
  { width: 1024, height: 768, desktop: true },
]) {
  test(`a Sources viewer cannot launch Add intake or save typed sources, and is told why at ${viewport.width}x${viewport.height}${desktop ? " in Desktop" : ""} (#816)`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { addedSources } = await research(page, { reader: true, desktop });
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        /\/(?:sources|items|videos|transcription-batches|web-page-sources|from-url|from-file)$/.test(
          new URL(request.url()).pathname,
        )
      )
        writes.push(request.url());
    });
    const reason =
      "Adding a source needs a Researcher, Editor or Producer role.";
    const catalog = page.getByRole("region", { name: "Research sources" });
    const add = catalog.getByRole("button", { name: "+ Add source" });
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    const tip = page.getByRole("tooltip");
    await expect(add).toHaveAttribute("aria-disabled", "true");
    await expect(add).toHaveAccessibleDescription(reason);
    await expect(tip).toHaveCount(0);
    await add.hover();
    await expect(tip).toHaveText(reason);
    const box = (await tip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    await page.mouse.move(2, 2);
    await expect(tip).toHaveCount(0);
    // By keyboard: Tab reaches it, and neither key opens the window.
    await catalog.locator('[data-f="skind"]').focus();
    await page.keyboard.press("Tab");
    await expect(add).toBeFocused();
    await expect(tip).toHaveText(reason);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await add.evaluate((button: HTMLButtonElement) => button.click());
    await expect(dialog).toHaveCount(0);
    await expect(tip).toHaveText(reason);
    expect(writes).toEqual([]);
    expect(addedSources).toEqual([]);
  });
}

/** The article's one paragraph (the fixture has no blank line). */
const articleParagraph = (text: import("@playwright/test").Locator) =>
  text.locator("p");

/** The clean text the runs underline as logged quotes (r13 MINE/OTHERS). */
const loggedText = (text: import("@playwright/test").Locator) =>
  text.locator("[data-c]").evaluateAll((runs) =>
    runs
      .filter((run) => getComputedStyle(run).borderBottomWidth === "2px")
      .map((run) => run.textContent)
      .join(""),
  );

async function selectArticlePassage(
  text: import("@playwright/test").Locator,
  quote: string,
) {
  const paragraph = articleParagraph(text);
  await expect(paragraph).toHaveJSProperty("textContent", articleText);
  await paragraph.evaluate((element, quote) => {
    const canonical = element.textContent!;
    const start = canonical.indexOf(quote);
    if (start < 0) throw new Error("Passage is absent from the article");
    const end = start + quote.length;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0;
    let started = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent!.length;
      if (!started && start < offset + length) {
        range.setStart(node, start - offset);
        started = true;
      }
      if (started && end <= offset + length) {
        range.setEnd(node, end - offset);
        break;
      }
      offset += length;
    }
    if (range.toString() !== quote)
      throw new Error("Native range is not exact");
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, quote);
}

test("article selection and note survive a citation revision while away", async ({
  page,
}) => {
  const { sources } = await research(page);
  const open = page.getByRole("button", {
    name: "A fixture article",
    exact: true,
  });
  await open.click();
  const text = page.getByRole("document", { name: /^Article text/ });
  await expect(text).toContainText("Literal");
  await selectArticlePassage(text, "Literal");
  const form = page.locator(".research-quote-form");
  const note = form.getByRole("textbox", { name: "Note", exact: true });
  await note.fill("My article note");
  await page.locator('[data-f="back"]').click();
  await expect(open).toBeVisible();
  sources.find((source) => source.id === articleId)!.version++;
  await open.click();
  await expect(form.locator("blockquote")).toHaveText("Literal");
  await expect(note).toHaveValue("My article note");
});

test("logs the exact article selection, confirms citation fields, and opens the quote from Library", async ({
  page,
}) => {
  const { sent, articleQuotePatches } = await research(page, {
    articleAuthor: "Article Author",
    editableArticleQuoteId: id(350),
  });
  const title = page.getByRole("button", {
    name: "A fixture article",
    exact: true,
  });
  await title.press("Enter");
  await expect(page).toHaveURL(new RegExp(`sourceId=${articleId}`));
  const text = page.getByRole("document", { name: /^Article text/ });
  await expect(text).toContainText("Literal <strong>markup</strong>");
  const selected = "line.\nLiteral <strong>markup</strong>";
  await selectArticlePassage(text, selected);
  await page.getByRole("button", { name: "Log quote", exact: true }).click();
  expect(sent).toEqual([
    expect.objectContaining({
      kind: "quote",
      sourceId: articleId,
      content: {
        text: selected,
        surroundingWords: {
          before: "First  ",
          after: " followed by a quote.\nEnd.",
        },
      },
    }),
  ]);
  await expect(
    page.locator('[data-f="list"]').getByRole("button", { name: /Literal/ }),
  ).toBeFocused();
  await expect.poll(() => loggedText(text)).toBe(selected);
  await page
    .getByRole("button", { name: "Source details", exact: true })
    .click();
  await expect(page.getByText("Found automatically")).toBeVisible();
  await page.getByRole("button", { name: "Confirm title" }).click();
  await page.getByRole("button", { name: "Save citation" }).click();
  await expect(page.getByText("Citation saved.")).toBeVisible();
  // Saving switches the pressed button off, which drops focus. Escape still
  // closes the panel (#795).
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog", { name: "Source details" }),
  ).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Source details", exact: true }),
  ).toBeFocused();
  await page.locator('[data-f="back"]').click();
  await expect(title).toBeFocused();
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  await expect(library.getByText("A clip excerpt")).toBeVisible();
  await expect(library.getByText("Ambient audio")).toBeVisible();
  await expect(library.getByText("A retained still")).toBeVisible();
  await library
    .getByRole("combobox", { name: "Kind", exact: true })
    .selectOption("quote");
  const quoteRow = library.getByRole("listbox").getByRole("option").first();
  await quoteRow.click();
  // The detail opens beside the list; focus stays on the row (r14, docked).
  await expect(
    library.getByRole("heading", { level: 2, name: "Quote", exact: true }),
  ).toBeVisible();
  await expect(quoteRow).toBeFocused();
  await library.getByRole("button", { name: "Open source" }).click();
  await expect(
    page.locator('[data-f="list"]').getByRole("button", { name: /Literal/ }),
  ).toBeVisible();

  // #1291: logging asked for no name and borrowed none from the article. The
  // card adds one afterwards, and the card and the Library both show it.
  const card = page.locator(`[data-open="${id(350)}"]`);
  await expect(card).toContainText(/Literal/);
  await expect(card).not.toContainText("Article Author");
  await card
    .locator("..")
    .getByRole("button", { name: "Add quoted person", exact: true })
    .click();
  const editor = page.getByRole("region", { name: "Typed quotes" });
  await editor.getByLabel("Speaker name").fill("Named Witness");
  await editor.getByLabel("Speaker title / role").fill("Historian");
  await editor
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(editor).toHaveCount(0);
  await expect(card).toContainText("Named Witness, Historian");
  expect(articleQuotePatches).toEqual([
    {
      projectId,
      itemId: id(350),
      body: {
        expectedVersion: 1,
        content: {
          ...(sent[0] as { content: object }).content,
          speaker: "Named Witness",
          speakerTitle: "Historian",
        },
      },
    },
  ]);
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  await library.locator(`[data-row="${id(350)}"]`).click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  await expect(detail).toContainText("Named Witness");
  await expect(detail).toContainText("Historian");
});

test("RS-1039 editing a selected web quote uses the refreshed words and version", async ({
  page,
}) => {
  const quoteId = id(9901);
  const oldWords = "First saved words";
  const currentWords = "Current saved words";
  const { items, sent, articleQuotePatches } = await research(page, {
    articleBody: `${oldWords}. ${currentWords}.`,
    editableArticleQuoteId: quoteId,
  });
  const first = LibraryItemSchema.parse({
    id: quoteId,
    projectId,
    sourceId: articleId,
    kind: "quote",
    content: { text: oldWords },
    topics: ["Evidence"],
    notes: "Old note",
    createdBy: secondMemberId,
    createdAt: now,
    updatedAt: now,
    version: 1,
  });
  items.push(first);
  await page
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  await expect(
    page.getByRole("document", { name: /^Article text/ }),
  ).toBeVisible();
  const list = page.locator('[data-f="list"]');
  const oldCard = list.getByRole("button", { name: new RegExp(oldWords) });
  await oldCard.click();
  const edit = page.getByRole("button", {
    name: "Edit selected quote",
    exact: true,
  });
  await expect(edit).toBeVisible();

  // Another member saves while this selection remains open. Replace the
  // record, rather than mutating the object that was selected.
  const current = LibraryItemSchema.parse({
    ...first,
    content: { text: currentWords, speaker: "Current speaker" },
    topics: ["Evidence", "Current"],
    notes: "Teammate note",
    updatedAt: "2026-11-25T12:01:00.000Z",
    version: 2,
  });
  items[items.indexOf(first)] = current;
  await expect(
    list.getByRole("button", { name: new RegExp(currentWords) }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(oldCard).toHaveCount(0);
  // Do not select the updated row; that would replace the stale snapshot.
  await edit.click();
  await expect(page.getByLabel("Quote text")).toHaveValue(currentWords);
  const note = page.getByLabel("Quote note");
  await expect(note).toHaveValue("Teammate note");
  await note.fill("My added context");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(note).toHaveCount(0);
  expect(articleQuotePatches).toEqual([
    {
      projectId,
      itemId: quoteId,
      body: expect.objectContaining({
        expectedVersion: 2,
        content: expect.objectContaining({
          text: currentWords,
          speaker: "Current speaker",
        }),
        topics: ["Evidence", "Current"],
        notes: "My added context",
      }),
    },
  ]);
  expect(
    items.filter(
      (item) => item.sourceId === articleId && item.kind === "quote",
    ),
  ).toEqual([{ ...current, version: 3, notes: "My added context" }]);
  expect(sent).toEqual([]);
});

for (const role of ["researcher", "viewer"] as const) {
  test(`#1291 article card person edit targets its own quote (${role})`, async ({
    page,
  }) => {
    const firstId = id(129101);
    const secondId = id(129102);
    const firstText = "First selected passage";
    const secondText = "Second distinct passage";
    const { items, sent, articleQuotePatches } = await research(page, {
      role,
      articleAuthor: "Article Author",
      articleBody: `${firstText}. ${secondText}.`,
      editableArticleQuoteIds: [firstId, secondId],
    });
    const first = LibraryItemSchema.parse({
      id: firstId,
      projectId,
      sourceId: articleId,
      kind: "quote",
      content: { text: firstText, speaker: "First Witness" },
      topics: ["Evidence"],
      notes: "First note",
      createdBy: secondMemberId,
      createdAt: now,
      updatedAt: now,
      version: 1,
    });
    const second = LibraryItemSchema.parse({
      ...first,
      id: secondId,
      content: {
        text: secondText,
        surroundingWords: { before: firstText + ". ", after: "." },
      },
      notes: "Second note",
    });
    items.push(first, second);
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    const list = page.locator('[data-f="list"]');
    const firstCard = list.locator(`[data-open="${firstId}"]`);
    const secondCard = list.locator(`[data-open="${secondId}"]`);
    await expect(firstCard).toContainText("First Witness");
    await expect(secondCard).toContainText(secondText);
    await firstCard.click();
    const add = secondCard
      .locator("..")
      .getByRole("button", { name: "Add quoted person" });
    const edit = secondCard
      .locator("..")
      .getByRole("button", { name: "Edit quoted person" });
    if (role === "viewer") {
      await expect(
        list.getByRole("button", { name: /(?:Add|Edit) quoted person/ }),
      ).toHaveCount(0);
      await secondCard.click();
      await expect(
        page.getByRole("region", { name: "Typed quotes" }),
      ).toHaveCount(0);
      expect(articleQuotePatches).toEqual([]);
      return;
    }
    await add.focus();
    await page.keyboard.press("Space");
    const editor = page.getByRole("region", { name: "Typed quotes" });
    const speaker = editor.getByLabel("Speaker name");
    const title = editor.getByLabel("Speaker title / role");
    const save = editor.getByRole("button", {
      name: "Save changes",
      exact: true,
    });
    await expect(speaker).toBeFocused();
    await expect(speaker).toHaveValue("");
    await expect(title).toHaveValue("");
    await expect(editor.getByLabel("Quote text")).toHaveValue(secondText);
    await expect(editor.getByLabel("Quote text")).toHaveAttribute(
      "readonly",
      "",
    );
    await expect(editor.getByLabel("Quote note")).toHaveAttribute(
      "readonly",
      "",
    );
    await speaker.fill("Second Witness");
    await title.fill("Historian");
    await save.click();
    await expect(editor).toHaveCount(0);
    await expect(secondCard).toContainText("Second Witness, Historian");
    await expect(edit).toBeFocused();
    expect(articleQuotePatches).toEqual([
      {
        projectId,
        itemId: secondId,
        body: {
          expectedVersion: 1,
          content: {
            ...second.content,
            speaker: "Second Witness",
            speakerTitle: "Historian",
          },
        },
      },
    ]);
    expect(items.find((item) => item.id === firstId)).toEqual(first);
    expect(sent).toEqual([]);
    // Person-only saving must not switch the selected quote to the edited card.
    await page
      .getByRole("button", { name: "Edit selected quote", exact: true })
      .click();
    await expect(editor.getByLabel("Quote text")).toHaveValue(firstText);
    await expect(editor.getByLabel("Quote note")).not.toHaveAttribute(
      "readonly",
      "",
    );
    await editor.getByRole("button", { name: "Close", exact: true }).click();

    // The clicked version stays pinned; a conflicting writer must not lose
    // their change, nor should the person's draft be cleared by polling.
    await edit.press("Enter");
    await speaker.fill("My pending correction");
    const current = items.find((item) => item.id === secondId)!;
    items[items.indexOf(current)] = LibraryItemSchema.parse({
      ...current,
      version: 3,
      content: { ...current.content, speaker: "Another Witness" },
    });
    await save.click();
    await expect(editor.getByRole("alert")).toBeVisible();
    await expect(speaker).toHaveValue("My pending correction");
    await expect(save).toBeDisabled();
    await editor.getByRole("button", { name: "Reload latest quote" }).click();
    await expect(
      editor.getByText("Another Witness", { exact: true }),
    ).toBeVisible();
    await editor
      .getByRole("button", { name: "Keep my draft and edit reviewed version" })
      .click();
    await expect(speaker).toHaveValue("My pending correction");
    await save.click();
    await expect(editor).toHaveCount(0);
    await expect(secondCard).toContainText("My pending correction");
    await expect(edit).toBeFocused();
    expect(articleQuotePatches).toHaveLength(3);
    expect(articleQuotePatches[1]).toMatchObject({
      itemId: secondId,
      body: { expectedVersion: 2 },
    });
    expect(articleQuotePatches[2]).toMatchObject({
      itemId: secondId,
      body: { expectedVersion: 3 },
    });
    expect(items.find((item) => item.id === secondId)?.version).toBe(4);

    // A retained draft reopens the exact person-only mode after navigation.
    await edit.click();
    await speaker.fill("Unsaved person");
    await page.locator('[data-f="back"]').click();
    // Back leaves at once and closes this editor. The Sources list has its own
    // "Typed quotes" intake, which must be there idle, with no quote open in it.
    const openArticle = page.getByRole("button", {
      name: "A fixture article",
      exact: true,
    });
    await expect(openArticle).toBeVisible();
    await expect(secondCard).toHaveCount(0);
    await expect(speaker).toHaveCount(0);
    await expect(save).toHaveCount(0);
    await expect(
      editor.getByRole("button", { name: "Cancel edit" }),
    ).toHaveCount(0);
    await expect(
      editor.getByRole("button", { name: "+ Add", exact: true }),
    ).toBeVisible();
    // The typing is kept, not sent: closing the tab here still warns about it.
    expect(
      await page.evaluate(() => {
        const leaving = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(leaving);
        return leaving.defaultPrevented;
      }),
    ).toBe(true);
    expect(articleQuotePatches).toHaveLength(3);
    await openArticle.click();
    await expect(speaker).toHaveValue("Unsaved person");
    await expect(editor.getByLabel("Quote text")).toHaveValue(secondText);
    await expect(editor.getByLabel("Quote note")).toHaveAttribute(
      "readonly",
      "",
    );
    await editor.getByRole("button", { name: "Cancel edit" }).click();
    await expect(editor).toHaveCount(0);
    expect(articleQuotePatches).toHaveLength(3);

    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    await library
      .getByRole("combobox", { name: "Kind", exact: true })
      .selectOption("quote");
    await library.locator(`[data-row="${secondId}"]`).click();
    const detail = library.getByRole("region", { name: "Library item detail" });
    await expect(detail).toContainText("My pending correction");
    await expect(detail).toContainText("Historian");
    await detail.getByRole("button", { name: "Open source" }).click();
    // Library can open the article on its picture; switch back to its text.
    const textTab = page.getByRole("button", { name: "Text", exact: true });
    if (await textTab.isVisible()) await textTab.click();
    await expect(secondCard).toContainText("My pending correction");
    await edit.click();
    await speaker.fill("");
    await title.fill("");
    await save.click();
    await expect(editor).toHaveCount(0);
    await expect(add).toBeFocused();
    await expect(secondCard).not.toContainText("My pending correction");
    expect(articleQuotePatches).toHaveLength(4);
    expect(articleQuotePatches[3]).toEqual({
      projectId,
      itemId: secondId,
      body: { expectedVersion: 4, content: second.content },
    });
    expect(sent).toEqual([]);
  });
}

for (const [name, viewport, zoom] of [
  ["760x768", { width: 760, height: 768 }, "1"],
  // As the whole-window check imitates zoom, and as browser zoom does it.
  ["760x768 with 125% zoom", { width: 760, height: 768 }, "1.25"],
  ["760x768 with 125% browser zoom", { width: 608, height: 614 }, "1"],
] as const) {
  const KEYWORDS = ["Shade trees", "Reflective paint", "Street", "Cool"];
  test(`#807 nothing in a web page's text column is under the rail at ${name}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const actor = {
      userId,
      handle: "fixture",
      displayName: "Fixture Owner",
    };
    const { items } = await research(page, {
      articleBody: `${"Shade trees cool a street more than reflective paint does. ".repeat(30)}End.`,
    });
    // A logged quote gives the rail a card beside the text.
    items.push(
      LibraryItemSchema.parse({
        ...items[0]!,
        id: id(807),
        sourceId: articleId,
        kind: "quote",
        content: { text: "Shade trees cool a street" },
      }),
    );
    await page.route(`**/api/projects/${projectId}/keywords`, (route) =>
      route.fulfill({
        json: {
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
          suggestions: [],
          keywords: KEYWORDS.map((label, index) => ({
            id: id(8070 + index),
            projectId,
            label,
            enabled: true,
            version: 1,
            matchCount: 0,
            sourceCount: 0,
            createdBy: actor,
            createdAt: now,
            updatedAt: now,
            aliases: [
              {
                id: id(8080 + index),
                projectId,
                keywordId: id(8070 + index),
                language: "en",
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
        },
      }),
    );
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await page.evaluate((value) => {
      document.documentElement.style.zoom = value;
    }, zoom);
    const text = page.getByRole("document", { name: /^Article text/ });
    await expect(text).toContainText("Shade trees cool");
    await expect(page.locator("[data-kw]")).toHaveCount(KEYWORDS.length);
    await page.getByPlaceholder("Search this page").fill("street");
    await page.locator('[data-f="nextmatch"]').scrollIntoViewIfNeeded();

    // What a click at the middle, or near either side, of each control hits.
    const covered = await page
      .locator('[data-f$="match"], [data-f="search"], [data-kw]')
      .evaluateAll((controls) =>
        controls.flatMap((control) => {
          const box = control.getBoundingClientRect();
          const y = box.top + box.height / 2;
          return [box.left + 4, box.left + box.width / 2, box.right - 4].every(
            (x) => control.contains(document.elementFromPoint(x, y)),
          )
            ? []
            : [control.getAttribute("aria-label")];
        }),
      );
    expect(covered).toEqual([]);
    // The page, with its right edge, ends before the rail begins.
    const edges = await page.evaluate(() => {
      const rail = document.querySelector('[data-f="list"]')!;
      return {
        text: document.querySelector("[data-text]")!.getBoundingClientRect()
          .right,
        rail: rail.getBoundingClientRect().left,
      };
    });
    expect(edges.text).toBeLessThanOrEqual(edges.rail);
    // Both match buttons sit side by side and work.
    const next = page.locator('[data-f="nextmatch"]');
    const previous = page.locator('[data-f="prevmatch"]');
    expect((await next.boundingBox())!.y).toBe(
      (await previous.boundingBox())!.y,
    );
    await next.click();
    await expect(page.getByText("2 of 30", { exact: true })).toBeVisible();
    await previous.click();
    await expect(page.getByText("1 of 30", { exact: true })).toBeVisible();
  });
}

function articleWordPoint(text: Locator, needle: string, at: number) {
  return text.evaluate(
    (element, [needle, at]) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode()!;
      while (!node.textContent!.includes(needle)) node = walker.nextNode()!;
      const range = document.createRange();
      const start = node.textContent!.indexOf(needle) + at;
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      const { x, y, height } = range.getBoundingClientRect();
      return { x: x + 1, y: y + height / 2 };
    },
    [needle, at] as const,
  );
}

test("selects whole words with the mouse or Shift and the arrows, and Escape clears (r13)", async ({
  page,
}) => {
  const { sent } = await research(page);
  await page
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  const text = page.getByRole("document", { name: /^Article text/ });
  const excerpt = page.locator(".research-quote-form blockquote");
  // A drag that starts and ends inside words takes the whole words.
  await selectArticlePassage(text, "irst  li");
  await expect(excerpt).toHaveText("First  line.");
  await text.press("Escape");
  await expect(excerpt).toHaveCount(0);
  // The first Shift+arrow takes the caret's word; the next one extends it.
  await text.focus();
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("First");
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("First  line.");
  await page.getByRole("button", { name: "Log quote", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    sourceId: articleId,
    content: { text: "First  line.", surroundingWords: { before: "" } },
  });

  // Choosing a logged card flashes its words in the text (r13 jump).
  await page
    .locator('[data-f="list"]')
    .getByRole("button", { name: /First line\./ })
    .click();
  await expect
    .poll(() =>
      text.locator("[data-c]").evaluateAll((runs) =>
        runs
          .filter(
            (run) =>
              getComputedStyle(run).backgroundColor === "rgb(244, 225, 185)",
          )
          .map((run) => run.textContent)
          .join(""),
      ),
    )
    .toBe("First  line.");

  // A click puts the caret on the clicked word, so Shift+arrow starts there.
  const pointAt = (needle: string, at: number) =>
    articleWordPoint(text, needle, at);
  const literal = await pointAt("Literal", 2);
  await page.mouse.click(literal.x, literal.y);
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("Literal");
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("Literal <strong>markup</strong>");
  // What is typed in the form stays when a drag changes the words.
  const speaker = page.getByRole("textbox", { name: "Speaker", exact: true });
  await speaker.fill("Kept speaker");

  // A drag from inside one word to inside another takes both whole words,
  // and Shift+arrow then extends the dragged words.
  const from = await pointAt("markup", 2);
  const to = await pointAt("followed", 2);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  await expect(excerpt).toHaveText("<strong>markup</strong> followed");
  await expect(speaker).toHaveValue("Kept speaker");
  // The browser's highlight shows the whole words it will log.
  await expect
    .poll(() => page.evaluate(() => window.getSelection()!.toString()))
    .toBe("<strong>markup</strong> followed");
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("<strong>markup</strong> followed by");

  // A drag right to left anchors where it was pressed: Shift+← grows it.
  const end = await pointAt("quote.", 2);
  const start = await pointAt(" by", 2);
  await page.mouse.move(end.x, end.y);
  await page.mouse.down();
  await page.mouse.move(start.x, start.y, { steps: 5 });
  await page.mouse.up();
  await expect(excerpt).toHaveText("by a quote.");
  await text.press("Shift+ArrowLeft");
  await expect(excerpt).toHaveText("followed by a quote.");
  await expect(speaker).toHaveValue("Kept speaker");
});

test("click clears the article quote selection without discarding metadata (#399)", async ({
  page,
}) => {
  const { sent } = await research(page);
  await page
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  const text = page.getByRole("document", { name: /^Article text/ });
  const form = page.locator(".research-quote-form");
  const excerpt = form.locator("blockquote");
  const nativeText = () =>
    page.evaluate(() => window.getSelection()!.toString());
  const pointAt = (needle: string) => articleWordPoint(text, needle, 2);
  async function drag(fromWord: string, toWord: string) {
    const from = await pointAt(fromWord);
    const to = await pointAt(toWord);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
  }
  async function clickWord(word: string) {
    const point = await pointAt(word);
    await page.mouse.click(point.x, point.y);
  }
  await expect(text).toContainText("Literal <strong>markup</strong>");
  await drag("markup", "followed");
  await expect(excerpt).toHaveText("<strong>markup</strong> followed");
  await expect.poll(nativeText).toBe("<strong>markup</strong> followed");
  await clickWord("Literal");
  await expect(form).toHaveCount(0);
  await expect.poll(nativeText).toBe("");
  expect(sent).toEqual([]);

  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("Literal");
  const speaker = form.getByRole("textbox", { name: "Speaker", exact: true });
  const title = form.getByRole("textbox", {
    name: "Speaker title",
    exact: true,
  });
  const topics = form.getByLabel("Topics", { exact: true });
  const note = form.getByRole("textbox", { name: "Note", exact: true });
  await speaker.fill("Kept speaker");
  await title.fill("Kept title");
  await topics.fill("Kept topic");
  await note.fill("Kept note");

  // The next click also dismisses a keyboard draft without losing its fields.
  await clickWord("quote.");
  await expect(form).toHaveCount(0);
  await expect.poll(nativeText).toBe("");
  await text.press("Shift+ArrowLeft");
  await expect(excerpt).toHaveText("quote.");
  await expect(speaker).toHaveValue("Kept speaker");
  await expect(title).toHaveValue("Kept title");
  await expect(topics).toHaveValue("Kept topic");
  await expect(note).toHaveValue("Kept note");

  // A backwards drag is still a selection, not a dismissal.
  await drag("quote.", "followed");
  await expect(excerpt).toHaveText("followed by a quote.");
  await expect.poll(nativeText).toBe("followed by a quote.");
  await expect(note).toHaveValue("Kept note");
  await clickWord("Literal");
  await expect(form).toHaveCount(0);
  await expect.poll(nativeText).toBe("");
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("Literal");
  await expect(speaker).toHaveValue("Kept speaker");
  await expect(title).toHaveValue("Kept title");
  await expect(topics).toHaveValue("Kept topic");
  await expect(note).toHaveValue("Kept note");

  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(sent).toEqual([]);
  await clickWord("followed");
  await text.press("Shift+ArrowRight");
  await expect(excerpt).toHaveText("followed");
  await expect(speaker).toHaveValue("");
  await expect(title).toHaveValue("");
  await expect(topics).toHaveValue("");
  await expect(note).toHaveValue("");
});

test("discards cancelled quote metadata but retains the next draft on failed save and retry", async ({
  page,
}) => {
  const { sent } = await research(page, { quoteSaveFailures: 1 });
  await page
    .getByRole("button", { name: "A fixture article", exact: true })
    .press("Enter");
  const text = page.getByRole("document", { name: /^Article text/ });
  await expect(text).toContainText("Literal <strong>markup</strong>");
  async function selectPassage(quote: string) {
    await selectArticlePassage(text, quote);
    await expect(page.locator(".research-quote-form blockquote")).toHaveText(
      quote,
    );
  }
  const topics = page.getByLabel("Topics", { exact: true });
  const note = page.getByRole("textbox", { name: "Note", exact: true });
  await selectPassage("Literal <strong>markup</strong>");
  const speaker = page.getByRole("textbox", { name: "Speaker", exact: true });
  const speakerTitle = page.getByRole("textbox", {
    name: "Speaker title",
    exact: true,
  });
  await speaker.fill("Cancelled speaker");
  await speakerTitle.fill("Cancelled title");
  await topics.fill("Cancelled topic");
  await note.fill("Cancelled note");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(topics).toHaveCount(0);
  expect(sent).toEqual([]);

  const passage = "followed by a quote.";
  await selectPassage(passage);
  await expect(topics).toHaveValue("");
  await expect(note).toHaveValue("");
  await expect(speaker).toHaveValue("");
  await expect(speakerTitle).toHaveValue("");
  await speaker.fill("  Actual speaker  ");
  await speakerTitle.fill("Actual title");
  await topics.fill("Intended topic, Second topic");
  await note.fill("Intended note");
  const log = page.getByRole("button", { name: "Log quote", exact: true });
  await log.click();
  await expect(
    page.locator(".research-quote-form").getByRole("alert"),
  ).toBeVisible();
  await expect(topics).toHaveValue("Intended topic, Second topic");
  await expect(note).toHaveValue("Intended note");
  await expect(speaker).toHaveValue("  Actual speaker  ");
  await expect(speakerTitle).toHaveValue("Actual title");
  await expect(page.locator(".research-quote-form blockquote")).toHaveText(
    passage,
  );
  expect(sent).toEqual([
    expect.objectContaining({
      kind: "quote",
      sourceId: articleId,
      content: expect.objectContaining({
        text: passage,
        speaker: "Actual speaker",
        speakerTitle: "Actual title",
      }),
      topics: ["Intended topic", "Second topic"],
      notes: "Intended note",
      idempotencyKey: expect.any(String),
    }),
  ]);
  await log.click();
  await expect(
    page
      .locator('[data-f="list"]')
      .getByRole("button", { name: /followed by a quote/ }),
  ).toBeVisible();
  expect(sent).toEqual([sent[0], sent[0]]);
  await expect(topics).toHaveCount(0);
});

const savedOriginalUrl = "https://example.org/article?q=1#section";
const viewerBlockedMessage =
  /^This address or page could not be accessed publicly\.( Nothing was logged from it\.)?$/;

async function expectSavedOriginalTab(
  page: Page,
  activate: () => Promise<void>,
  expectedGuidance: string | RegExp,
) {
  const context = page.context();
  // Context routing also covers the initial request of a newly opened tab.
  await context.route(
    "https://example.org/**",
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>Saved original fixture</title>",
      }),
    { times: 1 },
  );
  const previousUrl = page.url();
  const [originalTab] = await Promise.all([
    context.waitForEvent("page"),
    activate(),
  ]);
  try {
    await expect(originalTab).toHaveURL(savedOriginalUrl);
    await expect(originalTab).toHaveTitle("Saved original fixture");
    expect(await originalTab.evaluate(() => window.opener === null)).toBe(true);
    await expect(page).toHaveURL(previousUrl);
    await expect(page.getByText(expectedGuidance)).toBeVisible();
  } finally {
    await originalTab.close();
  }
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test.describe(`web page source draft ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("ready article keeps exact text, selection and saved quote", async ({
      page,
    }) => {
      const { sent } = await research(page);
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      const text = page.getByRole("document", { name: /^Article text/ });
      await expect(text).toBeVisible();
      const showImages = page.getByRole("checkbox", { name: "Show images" });
      await expect(showImages).toBeEnabled();
      await expect(showImages).not.toBeChecked();
      await showImages.focus();
      await showImages.press("Space");
      await expect(showImages).toBeChecked();
      await expect(
        page.getByText("No article images were saved."),
      ).toBeVisible();
      await showImages.press("Space");
      await expect(showImages).not.toBeChecked();
      await expect(text).toBeVisible();
      const selected = "line.\nLiteral <strong>markup</strong>";
      await selectArticlePassage(text, selected);
      await page
        .getByRole("button", { name: "Log quote", exact: true })
        .click();
      await expect(
        page
          .locator('[data-f="list"]')
          .getByRole("button", { name: /Literal/ }),
      ).toBeFocused();
      expect(sent).toEqual([
        expect.objectContaining({
          sourceId: articleId,
          kind: "quote",
          content: {
            text: selected,
            surroundingWords: {
              before: "First  ",
              after: " followed by a quote.\nEnd.",
            },
          },
        }),
      ]);
      await expect.poll(() => loggedText(text)).toBe(selected);
      await expect(articleParagraph(text)).toHaveJSProperty(
        "textContent",
        articleText,
      );
    });

    test("shows saved article images only while requested", async ({
      page,
    }) => {
      await research(page, {
        beforeOpen: async (sources) => {
          const index = sources.findIndex((source) => source.id === articleId);
          const source = sources[index]!;
          sources[index] = LibrarySourceSchema.parse({
            ...source,
            details: {
              extraction: {
                status: "ready",
                text: articleText,
                images: Array.from({ length: 3 }, (_, index) => ({
                  url: `https://fixture.example/picture-${index}.png`,
                  caption: `Fixture picture ${index + 1}`,
                  after: 11,
                })),
              },
            },
          });
        },
      });
      const picture = await readFile(
        new URL(
          "../../docs/design/claude-design/r14/assets/synthetic-frame-rc0152.png",
          import.meta.url,
        ),
      );
      let reads = 0;
      let active = 0;
      let peak = 0;
      await page.route(
        `**/api/projects/${projectId}/sources/${articleId}/article-images/1/*`,
        async (route) => {
          reads++;
          active++;
          peak = Math.max(peak, active);
          if (active > 2) {
            active--;
            await route.fulfill({
              status: 429,
              body: "Other images are loading.",
            });
            return;
          }
          // Keep the two available server slots occupied while another image
          // is requested; the third must wait rather than permanently fail.
          await new Promise((resolve) => setTimeout(resolve, 200));
          active--;
          await route.fulfill({
            contentType: "image/png",
            body: picture,
          });
        },
      );
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      const toggle = page.getByRole("checkbox", { name: "Show images (3)" });
      expect(reads).toBe(0);
      await toggle.press("Space");
      for (let index = 1; index <= 3; index++) {
        await expect(
          page.getByRole("img", { name: `Fixture picture ${index}` }),
        ).toBeVisible();
      }
      expect(reads).toBe(3);
      expect(peak).toBeLessThanOrEqual(2);
      await toggle.press("Space");
      await expect(
        page.getByRole("img", { name: /^Fixture picture / }),
      ).toHaveCount(0);
    });

    test("retry reading replaces only the failed source in place", async ({
      page,
    }) => {
      const { sources } = await research(page, { failedArticle: true });
      const source = sources.find((item) => item.id === articleId)!;
      let calls = 0;
      await page.route(
        `**/api/projects/${projectId}/sources/${articleId}/retry-reading`,
        async (route) => {
          expect(route.request().method()).toBe("POST");
          expect(route.request().postDataJSON()).toEqual({
            expectedVersion: source.version,
          });
          calls++;
          const updated = LibrarySourceSchema.parse({
            ...source,
            version: source.version + 1,
            details: { extraction: { status: "ready", text: articleText } },
          });
          sources[sources.indexOf(source)] = updated;
          await route.fulfill({ json: updated });
        },
      );
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Try reading it again" })
        .press("Enter");
      await expect(
        page.getByRole("document", { name: /^Article text/ }),
      ).toBeVisible();
      expect(calls).toBe(1);
    });

    test("failed article keeps manual quote bound and no unsupported action writes", async ({
      page,
    }) => {
      const { sent, sources } = await research(page, {
        role: "researcher",
        failedArticle: true,
        articleUrl: savedOriginalUrl,
      });
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.url().includes("/cloud-api/") &&
          request.method() !== "GET" &&
          !isKeywordRead(request.url())
        )
          writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      const title = page.getByRole("button", {
        name: "A fixture article",
        exact: true,
      });
      await title.click();
      await expect(
        page.getByText(webPageExtractionMessages.blocked),
      ).toBeVisible();
      await expect(
        page.getByRole("document", { name: /^Article text/ }),
      ).toHaveCount(0);
      const retry = page.getByRole("button", { name: "Try reading it again" });
      await expect(retry).toBeEnabled();
      const original = page.getByRole("button", { name: "Open original" });
      await expect(original).toBeEnabled();
      await original.focus();
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await expectSavedOriginalTab(
        page,
        () => original.click(),
        webPageExtractionMessages.blocked,
      );
      await expectSavedOriginalTab(
        page,
        () => original.press("Enter"),
        webPageExtractionMessages.blocked,
      );
      await expect(retry).toBeVisible();
      await expect(original).toBeVisible();
      expect(writes).toEqual([]);

      await page.getByRole("button", { name: "Type a quote instead" }).click();
      const editor = page.getByRole("region", { name: "Typed quotes" });
      await expect(editor.getByLabel("Quote source")).toContainText(
        "A fixture article",
      );
      await expect(
        editor.getByRole("button", { name: "Change source" }),
      ).toHaveCount(0);
      const manual = "A manual quote from the blocked article.";
      await editor.getByLabel("Quote text").fill(manual);
      await editor.getByLabel("Speaker name").fill("Witness");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await expect(editor).toHaveCount(0);
      await expect(
        page.getByRole("group", { name: "Source view" }),
      ).toHaveCount(1);
      const logged = page.getByRole("region", { name: "Logged on this page" });
      const card = logged.locator("[data-lq]");
      await expect(card).toContainText(manual);
      await expect(card).toContainText("Witness");
      await expect(card).toBeFocused();
      expect(sent).toEqual([
        expect.objectContaining({
          sourceId: articleId,
          kind: "quote",
          content: expect.objectContaining({
            text: manual,
            speaker: "Witness",
          }),
        }),
      ]);
      expect(writes).toEqual([
        `POST /cloud-api/api/projects/${projectId}/items`,
      ]);
      expect(sources.filter((source) => source.id === articleId)).toHaveLength(
        1,
      );
      await expect(
        page.getByRole("document", { name: /^Article text/ }),
      ).toHaveCount(0);

      await page
        .getByRole("button", { name: "Source details", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Save citation" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Text", exact: true }).click();
      await page.getByRole("button", { name: /^Comments ·/ }).click();
      const discussion = page.getByRole("dialog", { name: "Source comments" });
      await expect(discussion.getByText("Already read")).toBeVisible();
      await discussion.getByRole("button", { name: "Close comments" }).click();
      await page.locator('[data-f="back"]').click();
      await expect(title).toBeFocused();
      await title.click();
      await expect(logged.getByText(manual)).toBeVisible();
      await expect(
        page.getByRole("document", { name: /^Article text/ }),
      ).toHaveCount(0);
      expect(writes).toEqual([
        `POST /cloud-api/api/projects/${projectId}/items`,
        `POST /cloud-api/api/projects/${projectId}/sources/${articleId}/discussion/read`,
      ]);
      const beforeLibrary = writes.length;
      await logged
        .locator("[data-lq]")
        .filter({ hasText: manual })
        .getByRole("button", { name: "View in Library", exact: true })
        .click();
      const detail = page.getByRole("region", { name: "Library item detail" });
      await expect(detail).toContainText(manual);
      await expect
        .poll(() => writes.slice(beforeLibrary))
        .toEqual([`POST /cloud-api/api/projects/${projectId}/library/seen`]);
    });

    test("Escape closes Why this? after saving it (#795)", async ({ page }) => {
      await research(page, { failedArticle: true });
      let reason: unknown = null;
      await page.route(
        `**/api/projects/${projectId}/sources/${articleId}/reason`,
        (route) => {
          if (route.request().method() === "PATCH")
            reason = {
              text: "The vote behind the cut",
              updatedBy: userId,
              updatedByName: "Fixture Researcher",
              updatedAt: now,
            };
          return route.fulfill({
            json: {
              projectId,
              sourceId: articleId,
              reasonVersion: reason ? 1 : 0,
              reason,
            },
          });
        },
      );
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      const opener = page.getByRole("button", { name: /Why this|Why added/ });
      await opener.click();
      const why = page.getByRole("dialog", { name: "Why this source is here" });
      await expect(why.getByRole("textbox")).toBeFocused();
      await why.getByRole("textbox").fill("The vote behind the cut");
      await why.getByRole("button", { name: "Save", exact: true }).click();
      await expect(why.getByRole("button", { name: "Edit" })).toBeVisible();
      // Saving removes the focused Save button; focus stays in the popover.
      await page.keyboard.press("Escape");
      await expect(why).toHaveCount(0);
      await expect(page.locator('[data-f="why"]')).toBeFocused();
    });

    test("viewer cannot open a manual quote editor", async ({ page }) => {
      const { sent } = await research(page, {
        reader: true,
        failedArticle: true,
        articleUrl: savedOriginalUrl,
      });
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.url().includes("/cloud-api/") &&
          request.method() !== "GET" &&
          !isKeywordRead(request.url())
        )
          writes.push(request.method());
      });
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      await expect(page.getByText(viewerBlockedMessage)).toBeVisible();
      await expect(
        page.getByText(webPageExtractionMessages.blocked),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Type a quote instead" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Try reading it again" }),
      ).toHaveCount(0);
      const original = page.getByRole("button", { name: "Open original" });
      await expect(original).toBeEnabled();
      await expectSavedOriginalTab(
        page,
        () => original.click(),
        viewerBlockedMessage,
      );
      await expectSavedOriginalTab(
        page,
        () => original.press("Space"),
        viewerBlockedMessage,
      );
      await page.getByRole("button", { name: "Page picture" }).click();
      await expect(page.getByRole("button", { name: "New quote" })).toHaveCount(
        0,
      );
      await expect(
        page.getByRole("region", { name: "Typed quotes" }),
      ).toHaveCount(0);
      expect(sent).toEqual([]);
      expect(writes).toEqual([]);
    });

    for (const reader of [false, true]) {
      for (const articleUrl of [null, "mailto:reader@example.org"]) {
        test(`failed original is unavailable for ${reader ? "Viewer" : "Editor"} with ${articleUrl === null ? "missing" : "non-web"} address`, async ({
          page,
        }) => {
          const { sent } = await research(page, {
            reader,
            role: reader ? "viewer" : "researcher",
            failedArticle: true,
            articleUrl,
          });
          const writes: string[] = [];
          page.on("request", (request) => {
            if (
              request.url().includes("/cloud-api/") &&
              request.method() !== "GET" &&
              !isKeywordRead(request.url())
            )
              writes.push(request.method());
          });
          await page
            .getByRole("button", { name: "A fixture article", exact: true })
            .click();
          const original = page.getByRole("button", { name: "Open original" });
          await expect(original).toHaveAttribute("aria-disabled", "true");
          await original.focus();
          await expect(page.getByRole("tooltip")).toHaveText(
            "No web address was saved for this source.",
          );
          // Record attempted navigation synchronously; disabled activation must not
          // even call window.open, irrespective of popup timing or browser policy.
          await page.evaluate(() => {
            window.open = () => {
              throw new Error("Unavailable original attempted navigation");
            };
          });
          const pageErrors: string[] = [];
          page.on("pageerror", (error) => pageErrors.push(error.message));
          await original.press("Enter");
          await original.press("Space");
          expect(
            await original.evaluate((button) =>
              button.dispatchEvent(
                new MouseEvent("click", { bubbles: true, cancelable: true }),
              ),
            ),
          ).toBe(false);
          await expect(
            reader
              ? page.getByText(viewerBlockedMessage)
              : page.getByText(webPageExtractionMessages.blocked),
          ).toBeVisible();
          if (reader) {
            await expect(
              page.getByText(webPageExtractionMessages.blocked),
            ).toHaveCount(0);
          }
          expect(pageErrors).toEqual([]);
          expect(sent).toEqual([]);
          expect(writes).toEqual([]);
        });
      }
    }
  });
}

const pageQuoteHint =
  "Draw a box on the page picture, or choose Draw box to enter pixel coordinates. Choose a group to see its outlines.";
const pageViewingHint =
  "Viewing only. Choose a group to see its outlines on the page.";

// Read live renderer geometry and scrolling, not the props or fidelity gate.
async function pagePictureLayout(panel: Locator) {
  return panel.evaluate((root) => {
    const element = (name: string) =>
      root.querySelector<HTMLElement>(`[data-f="${name}"]`)!;
    const rect = (node: HTMLElement) => {
      const { x, y, width, height, right, bottom } =
        node.getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    const scroll = (node: HTMLElement) => ({
      x: node.scrollLeft,
      y: node.scrollTop,
      maxX: node.scrollWidth - node.clientWidth,
      maxY: node.scrollHeight - node.clientHeight,
      overscroll: getComputedStyle(node).overscrollBehavior,
    });
    const shell = document.scrollingElement!;
    return {
      wrap: rect(element("picwrap")),
      pane: rect(element("pane")),
      rail: rect(element("prail")),
      hint: rect(element("toolhint")),
      paneScroll: scroll(element("pane")),
      railScroll: scroll(element("prail")),
      outerY: shell.scrollTop,
      outerMaxX: shell.scrollWidth - shell.clientWidth,
    };
  });
}

async function expectPagePictureGeometry(
  panel: Locator,
  viewport: { width: number; height: number },
) {
  // The picture fills the remaining window, below the real header and strip.
  await expect
    .poll(async () => {
      const { wrap } = await pagePictureLayout(panel);
      return Math.abs(viewport.height - wrap.bottom);
    })
    .toBeLessThanOrEqual(16);
  const layout = await pagePictureLayout(panel);
  const { wrap, pane, rail, hint } = layout;
  expect(wrap.width).toBeCloseTo(viewport.width, 0);
  expect(wrap.x).toBeCloseTo(0, 0);
  expect(wrap.height).toBeLessThanOrEqual(viewport.height);
  expect(rail.width).toBeCloseTo(380, 0);
  expect(rail.x - wrap.x).toBeCloseTo(viewport.width - 380, 0);
  expect(pane.right + 1).toBeCloseTo(rail.x, 0);
  expect(pane.bottom).toBeCloseTo(wrap.bottom, 0);
  expect(rail.bottom).toBeCloseTo(wrap.bottom, 0);
  expect(hint.x).toBeGreaterThanOrEqual(pane.x);
  expect(hint.right).toBeLessThanOrEqual(pane.right);
  expect(hint.bottom).toBeLessThanOrEqual(pane.y);
  expect(pane.height).toBeGreaterThan(viewport.height / 2);
  expect(layout.outerMaxX).toBeLessThanOrEqual(1);
  expect(layout.paneScroll.overscroll).toBe("contain");
  expect(layout.railScroll.overscroll).toBe("contain");
  return layout;
}

// The capture module is JavaScript; describe only the test's used boundary.
type GroupedCaptureHost = {
  origin: string;
  code: string;
  stop(): Promise<void>;
};
type GroupedCaptureTools = {
  startAppHost(mode: "grouped"): Promise<GroupedCaptureHost>;
  newAppContext(
    browser: Browser,
    app: GroupedCaptureHost,
  ): Promise<BrowserContext>;
  APP_STATE_OPENERS: {
    "source-page-workspace-grouped-spotlight": (
      page: Page,
      app: GroupedCaptureHost,
    ) => Promise<void>;
  };
};

test("Research #574 grouped Spotlight exact hint matches rendered DOM", async ({
  browser,
}) => {
  // The existing synthetic host serves dist/web (built before CI browser tests).
  // Allow its bounded 120s startup and the opener's normal locator waits.
  test.setTimeout(180_000);
  const modulePath = "../../scripts/visual-fidelity-capture.mjs";
  const capture = (await import(modulePath)) as GroupedCaptureTools;
  const app = await capture.startAppHost("grouped");
  let context: BrowserContext | undefined;
  try {
    context = await capture.newAppContext(browser, app);
    const page = await context.newPage();
    await capture.APP_STATE_OPENERS["source-page-workspace-grouped-spotlight"](
      page,
      app,
    );
    const workspace = page
      .getByRole("region", { name: "Source workspace" })
      .locator('.research-page-workspace [data-f="picwrap"]');
    const hint = workspace.locator('[data-f="toolhint"]');
    await expect(hint).toHaveCount(1);
    await expect(hint).toBeVisible();
    const actual = await hint.textContent();
    const shortened =
      "Spotlight preview of Revenue figures: what the video will show.";
    expect(actual).toBe(
      shortened + " Click elsewhere or press Escape to return to outlines.",
    );
    if (actual === null) throw new Error("Missing rendered Spotlight hint");
    const fullMatch = workspace.getByText(actual, { exact: true });
    await expect(fullMatch).toHaveCount(1);
    await expect(fullMatch).toBeVisible();
    await expect(workspace.getByText(shortened, { exact: true })).toHaveCount(
      0,
    );
    await expect(workspace.locator('[data-f="spot"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(workspace.locator("svg mask")).toHaveCount(1);
  } finally {
    try {
      await context?.close();
    } finally {
      await app.stop();
    }
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-DF-23 saved Page and Spotlight at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { sent } = await research(page);
    const pageId = id(801);
    const digest = (n: number) => "sha256:" + String(n).repeat(64);
    const prefix = `/cloud-api/api/projects/${projectId}`;
    let latest = 2;
    let absent = false;
    let empty = false;
    let refused = false;
    let badRaster = true;
    let missingRaster = false;
    let pageReads = 0;
    const raster = await sharp({
      create: { width: 1200, height: 2400, channels: 3, background: "#f9f8f5" },
    })
      .png()
      .toBuffer();
    const wrongRaster = await sharp({
      create: { width: 400, height: 400, channels: 3, background: "#f9f8f5" },
    })
      .png()
      .toBuffer();
    const rasterReads: number[] = [];
    const pageWrites: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() !== "GET" &&
        /\/(?:pages|page-captures|page)(?:\/|\?|$)/.test(request.url())
      )
        pageWrites.push(request.method() + " " + request.url());
    });
    await page.route(
      `**${prefix}/sources/${articleId}/page?includeCaptureMetadata=1`,
      (route) => {
        expect(route.request().method()).toBe("GET");
        pageReads++;
        if (refused) return route.fulfill({ status: 403, json: {} });
        const head = { revision: latest, revisionHash: digest(latest) };
        return route.fulfill({
          json: absent
            ? null
            : {
                kind: "page",
                id: pageId,
                projectId,
                sourceId: articleId,
                head,
                captureMetadata: {
                  captureId: id(810 + latest),
                  confirmedAt:
                    latest === 2
                      ? "2026-11-20T14:05:00.000Z"
                      : "2026-12-17T08:10:00.000Z",
                },
                revision: {
                  schema: "vera.page-revision.v1",
                  pageId,
                  sourceId: articleId,
                  ...head,
                  capture: {
                    captureId: id(810 + latest),
                    rasterDigest:
                      "sha256:" +
                      createHash("sha256").update(raster).digest("hex"),
                    width: 1200,
                    height: 2400,
                  },
                  groups: empty
                    ? []
                    : [
                        {
                          id: id(802),
                          name: `Saved group ${latest}`,
                          regions: [
                            {
                              id: id(804),
                              kind: "box",
                              shape: "box",
                              box: { x: 10, y: 1600, width: 30, height: 40 },
                            },
                          ],
                        },
                      ],
                },
              },
        });
      },
    );
    await page.route(
      `**${prefix}/pages/${pageId}/revisions/*/raster?*`,
      (route) => {
        expect(route.request().method()).toBe("GET");
        const url = new URL(route.request().url());
        const revision = Number(url.pathname.split("/").at(-2));
        expect(url.searchParams.get("revisionHash")).toBe(digest(revision));
        rasterReads.push(revision);
        if (missingRaster) return route.fulfill({ status: 404, json: {} });
        return route.fulfill({
          contentType: "image/png",
          body: badRaster ? wrongRaster : raster,
        });
      },
    );
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Page picture", exact: true })
      .click();
    const panel = page.locator(".research-page-workspace");
    await expect(panel.getByText(/dimensions do not match/)).toBeVisible();
    await expect(panel.locator('[data-f="toolhint"]')).toHaveText(
      "Highlights need a picture of the page.",
    );
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toHaveCount(0);
    await expect(panel.locator('[data-f="spot"]')).toBeDisabled();
    await expect(
      panel.getByRole("button", { name: /^Saved group 2, 1 region · 1 box/ }),
    ).toBeVisible();
    badRaster = false;
    await panel.getByRole("button", { name: "Try picture again" }).click();
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toBeVisible();
    const subtitle = panel.locator('[data-f="picline"]');
    const back = panel.locator('[data-f="pback"]');
    await expect(back).toHaveText(/Sources$/);
    await expect(subtitle).toHaveText(
      "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
    );
    await expect(panel.locator('[data-f="idlehead"]')).toHaveText(
      "Add a region",
    );
    await expect(panel.locator('[data-f="addpage"]')).toHaveCount(0);
    const picture = panel.getByRole("img", { name: "Saved page picture" });
    await expect(panel.locator('[data-f="toolhint"]')).toHaveText(
      pageQuoteHint,
    );
    const fitBounds = (await picture.boundingBox())!;
    expect(fitBounds.width).toBeLessThan(1200);
    expect(fitBounds.height / fitBounds.width).toBeCloseTo(2, 1);
    await panel.getByRole("button", { name: "100%", exact: true }).click();
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBe(1200);
    await panel.getByRole("button", { name: "Fit", exact: true }).click();
    await panel
      .getByRole("button", { name: /^Saved group 2, 1 region · 1 box/ })
      .click();
    await expect
      .poll(() =>
        panel.locator('[data-f="pane"]').evaluate((el) => el.scrollTop),
      )
      .toBeGreaterThan(0);
    await panel.locator('[data-f="spot"]').click();
    await expect(panel.locator("svg mask")).toHaveCount(1);
    await expect(panel.locator("svg")).toHaveAttribute(
      "viewBox",
      "0 0 1200 2400",
    );
    await expect(panel.locator('[data-f="toolhint"]')).toHaveText(
      "Spotlight preview of Saved group 2: what the video will show. Click elsewhere or press Escape to return to outlines.",
    );
    const hole = panel.locator('svg mask rect[fill="black"]');
    await expect(hole).toHaveAttribute("x", "10");
    await expect(hole).toHaveAttribute("y", "1600");
    await expect(hole).toHaveAttribute("width", "30");
    await expect(hole).toHaveAttribute("height", "40");
    await expect(panel.locator('[data-f="m-box"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const wordControl = panel.locator('[data-f="m-words"]');
    await expect(wordControl).toHaveAttribute("aria-disabled", "true");
    await expect(wordControl).toHaveAccessibleDescription(
      "This page was saved without selectable words. Use Draw box.",
    );
    await wordControl.focus();
    await expect(panel.getByRole("tooltip")).toHaveText(
      "This page was saved without selectable words. Use Draw box.",
    );
    await wordControl.press("Enter");
    await expect(wordControl).toHaveAttribute("aria-pressed", "false");
    await panel.locator('[data-f="page"]').click();
    await expect(panel.locator("svg mask")).toHaveCount(0);
    await panel.locator('[data-f="spot"]').click();
    await expect(panel.locator("svg mask")).toHaveCount(1);
    // A transient null head must not discard the loaded revision and mask.
    absent = true;
    const readsBeforeNull = pageReads;
    await expect
      .poll(() => pageReads, { timeout: 15000 })
      .toBeGreaterThan(readsBeforeNull);
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toBeVisible();
    await expect(panel.locator("svg mask")).toHaveCount(1);
    absent = false;
    latest = 3;
    await expect(panel.getByText(/Saved revision 3 is available/)).toBeVisible({
      timeout: 15000,
    });
    // StrictMode can repeat the read on mount. The invariant is that no
    // different revision is requested until the explicit switch.
    expect([...new Set(rasterReads)]).toEqual([2]);
    await expect(
      panel.getByRole("button", { name: /^Saved group 2, 1 region · 1 box/ }),
    ).toBeVisible();
    await expect(
      panel.getByRole("button", { name: /^Saved group 3, 1 region · 1 box/ }),
    ).toHaveCount(0);
    await expect(panel.locator("svg mask")).toHaveCount(1);
    await expect(subtitle).toHaveText(
      "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
    );
    badRaster = true;
    const latestButton = panel.getByRole("button", {
      name: "View latest saved revision",
    });
    await latestButton.click();
    await expect(panel.getByRole("alert")).toContainText(
      "dimensions do not match",
    );
    await expect(
      panel.getByRole("button", { name: /^Saved group 2, 1 region · 1 box/ }),
    ).toBeVisible();
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toBeVisible();
    await expect(panel.locator("svg mask")).toHaveCount(1);
    await expect(subtitle).toHaveText(
      "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
    );
    badRaster = false;
    await panel
      .getByRole("button", { name: "Try picture again", exact: true })
      .click();
    await expect(
      panel.getByRole("button", { name: /^Saved group 3, 1 region · 1 box/ }),
    ).toBeVisible();
    await expect.poll(() => [...new Set(rasterReads)]).toEqual([2, 3]);
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toBeVisible();
    await expect(panel.locator('[data-f="spot"]')).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(subtitle).toHaveText(
      "Page picture · Picture confirmed, 17 Dec 2026, 8:10 am UTC",
    );
    // An authoritative access refusal is different from a transient null.
    refused = true;
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toHaveCount(0, { timeout: 15000 });
    refused = false;
    absent = true;
    await page.route(
      `**${prefix}/sources/${articleId}/extension-captures?*`,
      (route) => route.fulfill({ status: 503, json: {} }),
    );
    await page
      .getByRole("group", { name: "Source view" })
      .getByRole("button", { name: "Text", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Page picture", exact: true })
      .click();
    await expect(
      panel.getByText("No page picture for this source"),
    ).toBeVisible();
    await expect(panel.getByText(/Picture could not be loaded/)).toBeVisible();
    // Return to Sources, then reopen a different genuinely empty saved head.
    await back.click();
    await expect(panel).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "A fixture article", exact: true }),
    ).toBeVisible();
    expect(new URL(page.url()).searchParams.has("sourceId")).toBe(false);
    absent = false;
    empty = true;
    latest = 4;
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Page picture", exact: true })
      .click();
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toBeVisible();
    const add = panel.getByRole("button", { name: "Add Page to Library" });
    await expect(add).toBeDisabled();
    await expect(add).toHaveAttribute(
      "aria-description",
      "This Page is already in the Library",
    );
    await expect(
      panel.getByText(
        "Logs this picture as one Page, with or without highlights. Confirming a first region also adds it.",
      ),
    ).toBeVisible();
    await expect(panel.locator('[data-f="saveblock"]')).toHaveCount(0);
    await add.focus();
    await expect(add).toBeFocused();
    await expect(panel.getByRole("tooltip")).toHaveText(
      "This Page is already in the Library",
    );
    // Verify the capture-phase guard itself, not just the absent write handler.
    // A cancelable synthetic activation must be prevented; Tab remains usable.
    const activation = await add.evaluate((button) => [
      button.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      ),
      ...["Enter", " ", "Tab"].map((key) =>
        button.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        ),
      ),
    ]);
    expect(activation, "saved Page activation guard").toEqual([
      false,
      false,
      false,
      true,
    ]);
    await add.press("Enter");
    await add.press("Space");
    await add.click({ force: true });
    await expect(add).toBeDisabled();
    await expect(
      panel.getByText("No highlight groups. This Page stays in the Library."),
    ).toBeVisible();
    await back.click();
    await expect(panel).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "A fixture article", exact: true }),
    ).toBeVisible();
    missingRaster = true;
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Page picture", exact: true })
      .click();
    await expect(
      panel.getByText("The exact saved Page revision was not found.", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      panel.getByRole("button", { name: "Try picture again" }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("img", { name: "Saved page picture" }),
    ).toHaveCount(0);
    expect(pageWrites).toEqual([]);
    expect(sent).toEqual([]);
  });
}

test("RS-DF-24 Page group controls write the displayed head and retain the picture on refusal", async ({
  page,
}) => {
  await research(page);
  const pageId = id(6132);
  const groupId = id(6133);
  const regionId = id(6134);
  const otherId = id(6135);
  const prefix = `/cloud-api/api/projects/${projectId}`;
  const raster = await sharp({
    create: { width: 1200, height: 2400, channels: 3, background: "#f9f8f5" },
  })
    .png()
    .toBuffer();
  const region = {
    id: regionId,
    kind: "box",
    shape: "box",
    box: { x: 10, y: 20, width: 30, height: 40 },
  };
  let groups = [
    { id: groupId, name: "First group", regions: [region] },
    { id: otherId, name: "Second group", regions: [] },
  ];
  let revision = 1;
  const head = () => ({
    revision,
    revisionHash: "sha256:" + String(revision).repeat(64),
  });
  const receipt = () => ({
    kind: "page",
    id: pageId,
    projectId,
    sourceId: articleId,
    head: head(),
    revision: {
      schema: "vera.page-revision.v1",
      pageId,
      sourceId: articleId,
      ...head(),
      capture: {
        captureId: id(6136),
        rasterDigest:
          "sha256:" + createHash("sha256").update(raster).digest("hex"),
        width: 1200,
        height: 2400,
      },
      groups,
    },
  });
  await page.route(
    `**${prefix}/sources/${articleId}/page?includeCaptureMetadata=1`,
    (route) => route.fulfill({ json: receipt() }),
  );
  const rasterReads: number[] = [];
  await page.route(
    `**${prefix}/pages/${pageId}/revisions/*/raster?*`,
    (route) => {
      const url = new URL(route.request().url());
      const read = Number(url.pathname.split("/").at(-2));
      expect(url.searchParams.get("revisionHash")).toBe(
        "sha256:" + String(read).repeat(64),
      );
      rasterReads.push(read);
      return route.fulfill({ contentType: "image/png", body: raster });
    },
  );
  const writes: unknown[] = [];
  let conflict = true;
  await page.route(`**${prefix}/pages/${pageId}/edits`, (route) => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON();
    expect(body.expected).toEqual(head());
    expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/u);
    writes.push(body.edit);
    if (conflict)
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: "conflict",
            message: "Saved Page changed.",
            retryable: false,
          },
        },
      });
    const edit = body.edit;
    if (edit.kind === "rename_group") {
      groups[0]!.name = edit.name;
    } else if (edit.kind === "move_region") {
      const source = groups.find((g) => g.id === edit.groupId)!;
      const moved = source.regions.splice(
        source.regions.findIndex((r) => r.id === edit.regionId),
        1,
      )[0]!;
      if (edit.newGroup)
        groups.push({
          id: edit.newGroup.groupId,
          name: edit.newGroup.name,
          regions: [moved],
        });
      else groups.find((g) => g.id === edit.toGroupId)!.regions.push(moved);
    } else if (edit.kind === "remove_region") {
      const source = groups.find((g) => g.id === edit.groupId)!;
      source.regions = source.regions.filter((r) => r.id !== edit.regionId);
    } else if (edit.kind === "remove_group") {
      groups = groups.filter((g) => g.id !== edit.groupId);
    } else throw new Error("Unexpected Page edit");
    revision++;
    return route.fulfill({ json: receipt() });
  });
  await page
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  await page.getByRole("button", { name: "Page picture", exact: true }).click();
  const panel = page.locator(".research-page-workspace");
  const picture = panel.getByRole("img", { name: "Saved page picture" });
  await expect(picture).toBeVisible();
  await panel.getByRole("button", { name: /^First group,/ }).click();
  const rename = panel.locator(`[data-rename="${groupId}"]`);
  const input = panel.getByRole("textbox", { name: "Group name" });
  await rename.click();
  await input.fill("Renamed group");
  await panel.locator('[data-f="renamesave"]').click();
  await expect(panel.getByRole("alert")).toContainText("Saved Page changed.");
  await expect(
    panel.getByRole("button", { name: /^First group,/ }),
  ).toBeVisible();
  expect([...new Set(rasterReads)]).toEqual([1]);
  conflict = false;
  await rename.click();
  await input.fill("Renamed group");
  await panel.locator('[data-f="renamesave"]').click();
  await expect(
    panel.getByRole("button", { name: /^Renamed group,/ }),
  ).toBeVisible();
  await expect.poll(() => [...new Set(rasterReads)]).toEqual([1, 2]);
  await panel.locator(`[data-move="${regionId}"]`).selectOption(otherId);
  await expect(
    panel.getByRole("button", { name: /^Second group, 1 region/ }),
  ).toBeVisible();
  await panel.getByRole("button", { name: /^Second group, 1 region/ }).click();
  page.once("dialog", (dialog) => dialog.accept("New group"));
  await panel.locator(`[data-move="${regionId}"]`).selectOption("__new");
  await expect(
    panel.getByRole("button", { name: /^New group, 1 region/ }),
  ).toBeVisible();
  await panel.getByRole("button", { name: /^New group, 1 region/ }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await panel.locator(`[data-remove="${regionId}"]`).click();
  await expect(
    panel.getByRole("button", { name: /^New group, 0 regions/ }),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: /^Renamed group,/ }),
  ).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await panel.locator(`[data-rmgroup="${groupId}"]`).click();
  await expect(
    panel.getByRole("button", { name: /^Renamed group,/ }),
  ).toHaveCount(0);
  await expect(picture).toBeVisible();
  expect(writes).toEqual([
    { kind: "rename_group", groupId, name: "Renamed group" },
    { kind: "rename_group", groupId, name: "Renamed group" },
    { kind: "move_region", groupId, regionId, toGroupId: otherId },
    {
      kind: "move_region",
      groupId: otherId,
      regionId,
      newGroup: { groupId: expect.any(String), name: "New group" },
    },
    { kind: "remove_region", groupId: expect.any(String), regionId },
    { kind: "remove_group", groupId },
  ]);
});

for (const desktop of [false, true]) {
  test(`RS-DF-24 slice 1 saved box workflow ${desktop ? "Desktop" : "Web"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await research(page, { desktop });
    const pageId = id(6140);
    const groupId = id(6141);
    const prefix = `/cloud-api/api/projects/${projectId}`;
    const width = 1200;
    const height = 1400;
    const raster = await sharp({
      create: { width, height, channels: 3, background: "#f9f8f5" },
    })
      .png()
      .toBuffer();
    type Box = { x: number; y: number; width: number; height: number };
    type Region = { id: string; kind: "box"; shape: "box"; box: Box };
    const groups: { id: string; name: string; regions: Region[] }[] = [
      { id: groupId, name: "Existing group", regions: [] },
    ];
    let revision = 1;
    let refuse = false;
    const writes: unknown[] = [];
    const head = () => ({
      revision,
      revisionHash: "sha256:" + String(revision).repeat(64),
    });
    const receipt = () => ({
      kind: "page",
      id: pageId,
      projectId,
      sourceId: articleId,
      head: head(),
      revision: {
        schema: "vera.page-revision.v1",
        pageId,
        sourceId: articleId,
        ...head(),
        capture: {
          captureId: id(6142),
          rasterDigest:
            "sha256:" + createHash("sha256").update(raster).digest("hex"),
          width,
          height,
        },
        groups,
      },
    });
    await page.route(
      `**${prefix}/sources/${articleId}/page?includeCaptureMetadata=1`,
      (route) => route.fulfill({ json: receipt() }),
    );
    await page.route(
      `**${prefix}/pages/${pageId}/revisions/*/raster?*`,
      (route) => route.fulfill({ contentType: "image/png", body: raster }),
    );
    await page.route(`**${prefix}/pages/${pageId}/edits`, (route) => {
      expect(route.request().method()).toBe("POST");
      const body = route.request().postDataJSON();
      expect(body.expected).toEqual(head());
      expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/u);
      const edit = body.edit;
      writes.push(edit);
      if (refuse) {
        revision++;
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: "conflict",
              message: "Saved Page changed.",
              retryable: false,
            },
          },
        });
      }
      if (edit.kind === "add_region")
        groups.find((g) => g.id === edit.groupId)!.regions.push(edit.region);
      else if (edit.kind === "add_group")
        groups.push({
          id: edit.groupId,
          name: edit.name,
          regions: [edit.region],
        });
      else if (edit.kind === "set_region_geometry")
        groups
          .find((g) => g.id === edit.groupId)!
          .regions.find((r) => r.id === edit.regionId)!.box = edit.box;
      else throw new Error("Unexpected Page edit");
      revision++;
      return route.fulfill({ json: receipt() });
    });
    const panel = page.locator(".research-page-workspace");
    const picture = panel.getByRole("img", { name: "Saved page picture" });
    const open = async () => {
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Page picture", exact: true })
        .click();
      await expect(picture).toBeVisible();
    };
    await open();
    const draft = panel.locator('[data-f="draft"]');
    const confirm = panel.locator('[data-f="confirm"]');
    const tool = panel.locator('[data-f="m-box"]');
    await expect(tool).toHaveAttribute("aria-pressed", "true");
    await expect(panel.locator('[data-f="m-words"]')).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const bounds = (await panel.locator("[data-page-raster]").boundingBox())!;
    const x = Math.ceil(bounds.x) + 30;
    const y = Math.ceil(bounds.y) + 30;
    await page.mouse.click(x, y);
    await expect(draft).toHaveCount(0);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 55, y + 40);
    await page.mouse.up();
    const expectedBox = {
      x: Math.floor(((x - bounds.x) * width) / bounds.width),
      y: Math.floor(((y - bounds.y) * height) / bounds.height),
      width:
        Math.ceil(((x + 55 - bounds.x) * width) / bounds.width) -
        Math.floor(((x - bounds.x) * width) / bounds.width),
      height:
        Math.ceil(((y + 40 - bounds.y) * height) / bounds.height) -
        Math.floor(((y - bounds.y) * height) / bounds.height),
    };
    const assertBox = async (selector: string, box: Box) => {
      for (const [axis, value] of Object.entries(box))
        await expect(panel.locator(selector)).toHaveAttribute(
          axis,
          String(value),
        );
    };
    await assertBox("[data-page-draft]", expectedBox);
    await panel.locator(`[data-dest="${groupId}"]`).check();
    await confirm.click();
    await expect(draft).toHaveCount(0);
    await expect.poll(() => writes.length).toBe(1);
    const first = groups[0]!.regions[0]!;
    expect(writes[0]).toEqual({
      kind: "add_region",
      groupId,
      region: {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        kind: "box",
        shape: "box",
        box: expectedBox,
      },
    });
    await assertBox(`[data-page-region="${first.id}"]`, expectedBox);
    const fields = panel.getByRole("group", {
      name: "Drawn box in native pixels",
    });
    const fill = async (box: Box) => {
      for (const [name, value] of Object.entries({
        X: box.x,
        Y: box.y,
        Width: box.width,
        Height: box.height,
      }))
        await fields
          .getByRole("spinbutton", { name, exact: true })
          .fill(String(value));
    };
    const secondBox = { x: 40, y: 70, width: 100, height: 80 };
    await tool.press("Enter");
    await fill(secondBox);
    await panel.locator('[data-dest="__new"]').check();
    await panel
      .getByRole("textbox", { name: "New group name" })
      .fill("New highlight");
    await confirm.click();
    await expect(draft).toHaveCount(0);
    await expect.poll(() => writes.length).toBe(2);
    const second = groups[1]!.regions[0]!;
    expect(writes[1]).toEqual({
      kind: "add_group",
      groupId: groups[1]!.id,
      name: "New highlight",
      region: { id: second.id, kind: "box", shape: "box", box: secondBox },
    });
    expect(groups[1]!.id).not.toBe(groupId);
    await assertBox(`[data-page-region="${second.id}"]`, secondBox);
    await panel
      .getByRole("button", { name: /^New highlight, 1 region/ })
      .click();
    await panel.locator(`[data-edit="${second.id}"]`).click();
    await expect(panel.locator('[data-f="dest"]')).toHaveCount(0);
    const changed = { ...secondBox, x: 55, width: 120 };
    await fill(changed);
    await confirm.click();
    await expect(draft).toHaveCount(0);
    await expect.poll(() => writes.length).toBe(3);
    expect(writes[2]).toEqual({
      kind: "set_region_geometry",
      groupId: groups[1]!.id,
      regionId: second.id,
      box: changed,
    });
    await assertBox(`[data-page-region="${second.id}"]`, changed);
    await tool.press("Enter");
    await fill(secondBox);
    await page.keyboard.press("Escape");
    await expect(draft).toHaveCount(0);
    await expect(tool).toBeFocused();
    await tool.press("Enter");
    await fill(secondBox);
    await panel.locator('[data-f="cancel"]').click();
    await expect(draft).toHaveCount(0);
    await expect(tool).toBeFocused();
    expect(writes).toHaveLength(3);
    await page.reload();
    if (!desktop) {
      await page
        .getByLabel("Development session credential")
        .fill(`Bearer ${userId}|fixture:research`);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      // Web restores the source from the URL; Desktop returns to Sources.
      await page
        .getByRole("region", { name: "Source workspace" })
        .getByRole("button", { name: "Page picture", exact: true })
        .click();
      await expect(picture).toBeVisible();
    } else {
      await open();
    }
    for (const zoom of ["z-fit", "z-full"]) {
      await panel.locator(`[data-f="${zoom}"]`).click();
      await assertBox(`[data-page-region="${first.id}"]`, expectedBox);
      await assertBox(`[data-page-region="${second.id}"]`, changed);
      const rasterBounds = (await panel
        .locator("[data-page-raster]")
        .boundingBox())!;
      if (zoom === "z-full") expect(rasterBounds.width).toBeCloseTo(width, 0);
      else expect(rasterBounds.width).toBeLessThan(width);
    }
    const saved = structuredClone(groups);
    refuse = true;
    await tool.press("Enter");
    await fill(secondBox);
    await panel.locator('[data-dest="__new"]').check();
    const name = panel.getByRole("textbox", { name: "New group name" });
    await name.fill("Unsaved after conflict");
    await confirm.click();
    await expect(panel.getByRole("alert")).toContainText("Saved Page changed.");
    await assertBox("[data-page-draft]", secondBox);
    expect(groups).toEqual(saved);
    expect(writes).toHaveLength(4);
    await expect(confirm).toBeDisabled();
    await panel
      .getByRole("button", { name: "View latest saved revision" })
      .click();
    await expect(confirm).toBeEnabled();
    await expect(name).toHaveValue("Unsaved after conflict");
    await assertBox("[data-page-draft]", secondBox);
    expect(writes).toHaveLength(4);
    refuse = false;
    await confirm.click();
    await expect(draft).toHaveCount(0);
    await expect.poll(() => writes.length).toBe(5);
    expect(writes[4]).toMatchObject({
      kind: "add_group",
      name: "Unsaved after conflict",
      region: { box: secondBox },
    });
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-DF-23 Page picture layout, scroll and navigation at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const reader = viewport.width === 1024;
    const title =
      "A long fixture article about the neighbourhood and its history. "
        .repeat(4)
        .trim();
    // The approved window uses the rebuilt app chrome, not the taller
    // development credential/project picker. Keep the existing half-window
    // picture-pane assertion on the actual desktop-frame fixture.
    const { sent, items } = await research(page, {
      desktop: true,
      reader,
      articleTitle: title,
      articleBody: Array.from(
        { length: 80 },
        (_, index) => `Paragraph ${index + 1}: ${articleText}`,
      ).join("\n\n"),
    });
    items.push(
      LibraryItemSchema.parse({
        ...items[0]!,
        id: id(807),
        sourceId: articleId,
        kind: "quote",
        content: { text: "Paragraph 2:" },
      }),
    );
    const pageId = id(901);
    const revisionHash = "sha256:" + "9".repeat(64);
    const prefix = `/cloud-api/api/projects/${projectId}`;
    const raster = await sharp({
      create: { width: 1200, height: 2400, channels: 3, background: "#f9f8f5" },
    })
      .png()
      .toBuffer();
    const groups = Array.from({ length: 30 }, (_, index) => ({
      id: id(910 + index),
      name: `Saved group ${index + 1}: a long label for the article's evidence and context`,
      regions: [
        {
          id: id(950 + index),
          kind: "box",
          shape: "box",
          box: { x: 10, y: 40 + index * 70, width: 30, height: 40 },
        },
      ],
    }));
    await page.route(
      `**${prefix}/sources/${articleId}/page?includeCaptureMetadata=1`,
      (route) => {
        expect(route.request().method()).toBe("GET");
        return route.fulfill({
          json: {
            kind: "page",
            id: pageId,
            projectId,
            sourceId: articleId,
            head: { revision: 1, revisionHash },
            captureMetadata: {
              captureId: id(902),
              confirmedAt: "2026-11-20T14:05:00.000Z",
            },
            revision: {
              schema: "vera.page-revision.v1",
              pageId,
              sourceId: articleId,
              revision: 1,
              revisionHash,
              capture: {
                captureId: id(902),
                rasterDigest:
                  "sha256:" + createHash("sha256").update(raster).digest("hex"),
                width: 1200,
                height: 2400,
              },
              groups,
            },
          },
        });
      },
    );
    await page.route(
      `**${prefix}/pages/${pageId}/revisions/*/raster?*`,
      (route) => {
        expect(route.request().method()).toBe("GET");
        const url = new URL(route.request().url());
        expect(
          url.pathname.endsWith(`/pages/${pageId}/revisions/1/raster`),
        ).toBe(true);
        expect(url.searchParams.get("revisionHash")).toBe(revisionHash);
        return route.fulfill({ contentType: "image/png", body: raster });
      },
    );
    await page.getByRole("button", { name: title, exact: true }).click();
    // Use the same exact button on main and candidate: baseline must fail
    // because the old switch is below the article, not because its role changed.
    const pictureButton = page.getByRole("button", {
      name: "Page picture",
      exact: true,
    });
    const articleTextPane = page.getByRole("document", {
      name: /^Article text/,
    });
    await expect(articleTextPane).toBeVisible();
    const textScroll = articleTextPane.locator("..");
    const header = page.locator(".research-frame-header");
    const sourceBack = page.locator('[data-f="back"]');
    const initialGeometry = async () => ({
      nav: (await header.boundingBox())!.y,
      switch: (await pictureButton.boundingBox())!.y,
      outer: await page.evaluate(() => document.scrollingElement!.scrollTop),
    });
    const before = await initialGeometry();
    const textBounds = (await textScroll.boundingBox())!;
    const switchBounds = (await pictureButton.boundingBox())!;
    expect(
      switchBounds.y + switchBounds.height,
      "RS-1009 switch must be above the text reader",
    ).toBeLessThanOrEqual(textBounds.y);
    await expect(pictureButton).toBeInViewport({ ratio: 1 });
    await expect(header).toBeInViewport({ ratio: 1 });
    await expect(sourceBack).toBeInViewport({ ratio: 1 });
    const views = page.getByRole("group", { name: "Source view" });
    const textButton = views.getByRole("button", { name: "Text", exact: true });
    await expect(views.getByRole("button")).toHaveCount(2);
    await expect(textButton).toHaveAttribute("aria-pressed", "true");
    const actions = page.locator(".web-page-source-actions");
    const assertClosedPills = async () => {
      const buttons = actions.getByRole("button");
      await expect(buttons).toHaveCount(2);
      for (const button of await buttons.all()) {
        await expect(button).toHaveCSS("height", "22px");
        await expect(button).toHaveCSS("padding", "0px 9px");
        await expect(button).toHaveCSS("border-radius", "999px");
        await expect(button).toHaveCSS("border-top-width", "1px");
        await expect(button).toHaveCSS("border-top-color", "rgb(58, 64, 72)");
        await expect(button).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
    };
    await assertClosedPills();
    await textScroll.evaluate((el) => {
      el.scrollTop = 420;
    });
    const textY = await textScroll.evaluate((el) => el.scrollTop);
    expect(textY).toBeGreaterThan(0);
    await pictureButton.focus();
    await page.keyboard.press("Space");
    await expect(pictureButton).toHaveAttribute("aria-pressed", "true");
    await expect(pictureButton).toBeFocused();
    await expect(articleTextPane).toBeHidden();
    await assertClosedPills();
    const panel = page.locator(".research-page-workspace");
    const picture = panel.getByRole("img", { name: "Saved page picture" });
    const wrap = panel.locator('[data-f="picwrap"]');
    const pane = panel.locator('[data-f="pane"]');
    const rail = panel.locator('[data-f="prail"]');
    const hint = panel.locator('[data-f="toolhint"]');
    await expect(picture).toBeVisible();
    await expect(header).toBeInViewport({ ratio: 1 });
    await expect(panel.locator('[data-f="pback"]')).toBeInViewport({
      ratio: 1,
    });
    await expect(sourceBack).toHaveCount(0);
    await expect(pictureButton).toBeInViewport({ ratio: 1 });
    const afterSwitch = await initialGeometry();
    expect(afterSwitch.outer).toBe(before.outer);
    expect(afterSwitch.nav).toBeCloseTo(before.nav, 0);
    expect(afterSwitch.switch).toBeCloseTo(before.switch, 0);
    await expect(panel.locator('[data-f="picline"]')).toHaveText(
      "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
    );
    await expect(hint).toHaveText(reader ? pageViewingHint : pageQuoteHint);
    if (reader) {
      await expect(
        panel.locator('[data-f="m-box"], [data-f="m-words"], [data-edit]'),
      ).toHaveCount(0);
      const bounds = (await panel.locator("[data-page-raster]").boundingBox())!;
      await page.mouse.move(bounds.x + 30, bounds.y + 30);
      await page.mouse.down();
      await page.mouse.move(bounds.x + 60, bounds.y + 60);
      await page.mouse.up();
      await expect(panel.locator('[data-f="draft"]')).toHaveCount(0);
    }
    await expect(wrap).toBeInViewport({ ratio: 0.9 });
    await expect(views).toBeInViewport();
    const initial = await expectPagePictureGeometry(panel, viewport);
    expect(initial.paneScroll.maxY).toBeGreaterThan(0);
    expect(initial.railScroll.maxY).toBeGreaterThan(0);
    expect(initial.railScroll.maxX).toBeLessThanOrEqual(1);
    await expect
      .poll(async () => (await pagePictureLayout(panel)).paneScroll.maxX)
      .toBeLessThanOrEqual(1);
    const fitWidth = (await picture.boundingBox())!.width;
    expect(fitWidth).toBeLessThan(1200);

    // Wheel over each real pane; the other pane and outer shell stay put.
    const scroll = () => pagePictureLayout(panel);
    await page.mouse.move(initial.pane.x + 40, initial.pane.y + 80);
    await page.mouse.wheel(0, 260);
    await expect
      .poll(async () => (await scroll()).paneScroll.y)
      .toBeGreaterThan(0);
    const afterPicture = await scroll();
    expect(afterPicture.railScroll.y).toBe(initial.railScroll.y);
    expect(afterPicture.outerY).toBe(initial.outerY);
    await page.mouse.move(initial.rail.x + 40, initial.rail.y + 80);
    await page.mouse.wheel(0, 260);
    await expect
      .poll(async () => (await scroll()).railScroll.y)
      .toBeGreaterThan(0);
    const afterRail = await scroll();
    expect(afterRail.paneScroll.y).toBe(afterPicture.paneScroll.y);
    expect(afterRail.outerY).toBe(initial.outerY);
    await rail.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.mouse.wheel(0, 600);
    await expect
      .poll(async () => {
        const m = await scroll();
        return Math.abs(m.railScroll.maxY - m.railScroll.y);
      })
      .toBeLessThanOrEqual(1);
    expect((await scroll()).outerY).toBe(initial.outerY);
    const last = rail.getByRole("button", { name: /^Saved group 30:/ });
    await expect(last).toBeInViewport();
    await last.click();
    const spotlight = panel.locator('[data-f="spot"]');
    const mask = panel.locator("svg mask");
    const pagePictureTab = views.getByRole("button", {
      name: "Page picture",
      exact: true,
    });
    await spotlight.click();
    await expect(hint).toHaveText(
      `Spotlight preview of ${groups[29]!.name}: what the video will show. Click elsewhere or press Escape to return to outlines.`,
    );
    await page.keyboard.press("Escape");
    await expect(hint).toHaveText(reader ? pageViewingHint : pageQuoteHint);
    await expect(mask).toHaveCount(0);

    await spotlight.click();
    await expect(mask).toHaveCount(1);
    await pagePictureTab.click();
    await expect(pagePictureTab).toHaveAttribute("aria-pressed", "true");
    await expect(mask).toHaveCount(0);

    await spotlight.click();
    await expect(mask).toHaveCount(1);
    await pagePictureTab.focus();
    await expect(pagePictureTab).toBeFocused();
    await expect(mask).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(mask).toHaveCount(0);
    await expect(hint).toHaveText(reader ? pageViewingHint : pageQuoteHint);

    await panel.getByRole("button", { name: "100%", exact: true }).click();
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBe(1200);
    await expect
      .poll(async () => (await scroll()).paneScroll.maxX)
      .toBeGreaterThan(0);
    await pane.evaluate((el) => {
      el.scrollLeft = 200;
      el.scrollTop = 350;
    });
    expect((await scroll()).paneScroll.x).toBeGreaterThan(0);
    expect((await scroll()).paneScroll.y).toBeGreaterThan(0);
    const picturePosition = await scroll();
    await textButton.focus();
    await page.keyboard.press("Enter");
    await expect(textButton).toBeFocused();
    await expect(textButton).toHaveAttribute("aria-pressed", "true");
    await expect(articleTextPane).toBeVisible();
    await expect
      .poll(() => textScroll.evaluate((el) => el.scrollTop))
      .toBe(textY);
    await expect(picture).toBeHidden();
    await pictureButton.focus();
    await page.keyboard.press("Space");
    await expect(pictureButton).toBeFocused();
    await expect(picture).toBeVisible();
    await expect
      .poll(async () => (await scroll()).paneScroll.x)
      .toBe(picturePosition.paneScroll.x);
    await expect
      .poll(async () => (await scroll()).paneScroll.y)
      .toBe(picturePosition.paneScroll.y);
    await expect
      .poll(async () => (await scroll()).railScroll.y)
      .toBe(picturePosition.railScroll.y);
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBe(1200);
    expect((await initialGeometry()).outer).toBe(before.outer);
    const resized =
      viewport.width === 1280
        ? { width: 1024, height: 768 }
        : { width: 1280, height: 800 };
    await page.setViewportSize(resized);
    await expectPagePictureGeometry(panel, resized);
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBe(1200);
    await panel.getByRole("button", { name: "Fit", exact: true }).click();
    await expect
      .poll(async () => (await scroll()).paneScroll.maxX)
      .toBeLessThanOrEqual(1);
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBeLessThan(1200);
    const resizedFit = (await picture.boundingBox())!;
    if (resized.width < viewport.width)
      expect(resizedFit.width).toBeLessThan(fitWidth);
    else expect(resizedFit.width).toBeGreaterThan(fitWidth);
    expect(resizedFit.height / resizedFit.width).toBeCloseTo(2, 1);

    // Sources is the workspace back action; Text is still an independent tab.
    const back = panel.locator('[data-f="pback"]');
    await expect(back).toHaveText(/Sources$/);
    await back.click();
    await expect(panel).toHaveCount(0);
    const source = page.getByRole("button", { name: title, exact: true });
    await expect(source).toBeVisible();
    expect(new URL(page.url()).searchParams.has("sourceId")).toBe(false);
    await source.click();
    await views.getByRole("button", { name: "Text", exact: true }).click();
    await expect(
      views.getByRole("button", { name: "Text", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    const article = page.getByRole("document", { name: /^Article text/ });
    await expect(article).toContainText("Paragraph 80:");
    const details = page.getByRole("button", {
      name: "Source details",
      exact: true,
    });
    await details.click();
    const detailsPanel = page.getByRole("dialog", {
      name: "Source details",
      exact: true,
    });
    await expect(detailsPanel).toBeVisible();
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(details).toHaveCSS("border-top-color", "rgb(196, 155, 80)");
    await expect(details).toHaveCSS("background-color", "rgb(38, 33, 23)");
    await expect(textButton).toHaveAttribute("aria-pressed", "true");
    // The whole panel stays in a short window, so its last field is reachable.
    await page.setViewportSize({ width: resized.width, height: 420 });
    await expect(detailsPanel).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(resized);
    await page.keyboard.press("Escape");
    await expect(detailsPanel).toBeHidden();
    await expect(details).toBeFocused();
    await views
      .getByRole("button", { name: "Page picture", exact: true })
      .click();
    await expect(picture).toBeVisible();
    await expect(wrap).toBeInViewport({ ratio: 0.9 });
    await expect(hint).toHaveText(reader ? pageViewingHint : pageQuoteHint);

    // Past the article's end the wheel goes on to the records below it.
    await textButton.click();
    const records = page.getByRole("region", {
      name: "Reader and source records",
    });
    expect(await records.evaluate((el) => el.scrollTop)).toBe(0);
    await textScroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await textScroll.hover({ position: { x: 60, y: 120 } });
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, 200);
        return records.evaluate((el) => el.scrollTop);
      })
      .toBeGreaterThan(0);
    await expect(header).toBeInViewport({ ratio: 1 });
    await expect(pictureButton).toBeInViewport({ ratio: 1 });

    // Opening a quote in Text reads that quote's picture. The page picture
    // still keeps its place and zoom for when the reader comes back.
    await pictureButton.click();
    await panel.getByRole("button", { name: "100%", exact: true }).click();
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBe(1200);
    await pane.evaluate((el) => {
      el.scrollLeft = 150;
      el.scrollTop = 300;
    });
    await textButton.click();
    await page.locator("[data-open]").first().click();
    await pictureButton.click();
    await expect(picture).toBeVisible();
    await expect
      .poll(async () => (await picture.boundingBox())?.width)
      .toBe(1200);
    const kept = (await scroll()).paneScroll;
    expect([kept.x, kept.y]).toEqual([150, 300]);
    expect(sent).toEqual([]);
  });
}

test("shows read counts in the source workspace and retains the article reply draft", async ({
  page,
}) => {
  const { replies } = await research(page);
  const article = page
    .getByRole("listitem")
    .filter({ hasText: "A fixture article" });
  // The r14 Sources row shows no comment count (Producer, 2026-12-07, #251).
  await expect(article.getByText(/^Comments/)).toHaveCount(0);
  await article
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  const control = page.getByRole("button", {
    name: "Comments · 2 · 1 new",
    exact: true,
  });
  await control.click();
  const dialog = page.getByRole("dialog", { name: "Source comments" });
  await expect(dialog.getByText("Already read")).toBeVisible();
  await expect(dialog.getByText("New", { exact: true })).toHaveCount(1);
  await dialog.getByRole("textbox", { name: "Reply" }).fill("An unsent reply");
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Comments · 2", exact: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Page picture", exact: true }).click();
  await expect(page.getByText("No saved picture for this view.")).toBeVisible();
  await page.getByRole("button", { name: "Comments · 2", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue(
    "An unsent reply",
  );
  await dialog.getByRole("button", { name: "Close comments" }).click();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page
    .getByRole("button", { name: "Source details", exact: true })
    .click();
  await expect(page.getByRole("button", { name: /^Comments/ })).toBeInViewport({
    ratio: 1,
  });
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog", { name: "Source details" }),
  ).toBeHidden();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  const readControl = page.getByRole("button", {
    name: "Comments · 2",
    exact: true,
  });
  await readControl.click();
  await expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue(
    "An unsent reply",
  );
  await expect(
    dialog.getByRole("button", { name: "Post reply" }),
  ).toBeEnabled();
  await dialog.getByRole("button", { name: "Close comments" }).click();
  await expect(readControl).toBeFocused();
  expect(replies).toEqual([]);
  await readControl.click();
  await expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue(
    "An unsent reply",
  );
  await dialog.getByRole("button", { name: "Post reply" }).click();
  await expect(
    dialog.getByText("An unsent reply", { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  expect(replies).toEqual([
    { sourceId: articleId, id: expect.any(String), body: "An unsent reply" },
  ]);
  await dialog.getByRole("button", { name: "Close comments" }).click();
  const updatedControl = page.getByRole("button", {
    name: "Comments · 3",
    exact: true,
  });
  await expect(updatedControl).toBeFocused();
  await updatedControl.click();
  await dialog
    .getByRole("textbox", { name: "Reply" })
    .fill("Another unsent article reply");
  await dialog.getByRole("button", { name: "Close comments" }).click();
  await page.locator('[data-f="back"]').click();
  // The r14 Sources row shows no comment count (Producer, 2026-12-07, #251).
  await expect(article).toBeVisible();
  await expect(article.getByText(/^Comments/)).toHaveCount(0);
  await page
    .getByRole("button", { name: "A fixture video", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "YouTube source view" }),
  ).toBeVisible();
  // Focus stays on the workspace heading once the video's head replaces the
  // loading heading (RS-DF-13, #256).
  await expect(
    page.getByRole("heading", { level: 2, name: "A fixture video" }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: "Comments · 2 · 1 new", exact: true })
    .click();
  await expect(dialog.getByText("New", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  await expect(
    dialog.getByRole("button", { name: "Post reply" }),
  ).toBeDisabled();
  await dialog.getByRole("button", { name: "Close comments" }).click();
  await expect(
    page.getByRole("button", { name: "Comments · 2", exact: true }),
  ).toBeFocused();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-DF-20 verifies visibility receipts and Undo at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { visibilityRequests, items } = await research(page, {
      role: "administrator",
      hideFailures: ["error", "identity", "visibility"],
    });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const hide = catalog.getByRole("button", {
      name: "Hide source: A fixture article",
    });
    const undo = catalog.getByRole("button", { name: "Undo" });
    for (const message of [
      "Research could not complete this request.",
      "Source does not belong to the selected project or workspace.",
      "Source visibility response did not match the requested change.",
    ]) {
      await hide.click();
      await expect(
        catalog.getByRole("status").filter({ hasText: message }),
      ).toBeVisible();
      await expect(undo).toHaveCount(0);
      await expect(hide).toBeVisible();
    }
    const before = items.map((item) => item.id);
    await hide.click();
    await expect(undo).toBeFocused();
    await expect(hide).toHaveCount(0);
    await undo.click();
    await expect(
      catalog.getByRole("button", { name: "A fixture article", exact: true }),
    ).toBeFocused();
    expect(visibilityRequests).toEqual([
      ...Array.from({ length: 4 }, () => ({
        sourceId: articleId,
        expectedVersion: 1,
        hidden: true,
      })),
      { sourceId: articleId, expectedVersion: 2, hidden: false },
    ]);
    await hide.click();
    await catalog.getByRole("button", { name: "Show hidden (1)" }).click();
    await catalog
      .getByRole("button", { name: "Show in Sources: A fixture article" })
      .click();
    await expect(
      catalog.getByText("“A fixture article” is back in Sources."),
    ).toBeVisible();
    await expect(
      catalog.getByRole("button", { name: "+ Add source" }),
    ).toBeFocused();
    expect(items.map((item) => item.id)).toEqual(before);
  });

  test(`RS-DF-20 preserves literal mention and retry identity at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { replies, replyRequests } = await research(page, {
      role: "researcher",
      replyFailures: ["error", "identity", "malformed"],
    });
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Comments · 2 · 1 new", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Source comments" });
    const reply = dialog.getByRole("textbox", { name: "Reply" });
    const post = dialog.getByRole("button", { name: "Post reply" });
    await reply.fill("@Maya synthetic note");
    await post.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Research could not complete",
    );
    await expect(reply).toHaveValue("@Maya synthetic note");
    await post.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Comment response did not match",
    );
    await expect(reply).toHaveValue("@Maya synthetic note");
    await post.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Unable to post your reply.",
    );
    await expect(reply).toHaveValue("@Maya synthetic note");
    await dialog.getByRole("button", { name: "Close comments" }).click();
    await page
      .getByRole("button", { name: "Source details", exact: true })
      .click();
    await page.getByRole("button", { name: "Text", exact: true }).click();
    await page
      .getByRole("button", { name: "Comments · 2", exact: true })
      .click();
    await expect(reply).toHaveValue("@Maya synthetic note");
    await post.click();
    await expect(reply).toHaveValue("");
    await expect(
      dialog.getByText("@Maya synthetic note", { exact: true }),
    ).toBeVisible();
    expect(replies).toHaveLength(1);
    expect(replyRequests).toEqual(Array(4).fill(replies[0]));
  });

  for (const role of ["viewer", "researcher"] as const) {
    test(`RS-DF-20 ${role} cannot change visibility at ${viewport.width}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { visibilityRequests, markReadRequests } = await research(page, {
        role,
        hiddenArticle: true,
        // A stale server permission must not enable a viewer to post.
        discussionCanReply: true,
      });
      const catalog = page.getByRole("region", { name: "Research sources" });
      await expect(
        catalog.getByRole("button", { name: /^Hide source:/ }),
      ).toHaveCount(0);
      await catalog.getByRole("button", { name: "Show hidden (1)" }).click();
      await expect(
        catalog.getByRole("button", { name: "A fixture article", exact: true }),
      ).toBeVisible();
      await expect(
        catalog.getByRole("button", { name: /^Show in Sources:/ }),
      ).toHaveCount(0);
      // Exercise the handler, not only the CSS visibility rule.
      await catalog
        .locator('[data-f="hide"]')
        .evaluate((button: HTMLButtonElement) => button.click());
      expect(visibilityRequests).toEqual([]);
      await catalog
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Comments · 2 · 1 new", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "Source comments" });
      await expect(dialog.getByText("Unread source reply")).toBeVisible();
      if (role === "viewer")
        await expect(
          dialog.getByRole("textbox", { name: "Reply" }),
        ).toHaveCount(0);
      else
        await expect(
          dialog.getByRole("textbox", { name: "Reply" }),
        ).toBeVisible();
      await dialog.getByRole("button", { name: "Close comments" }).click();
      await expect(
        page.getByRole("button", { name: "Comments · 2", exact: true }),
      ).toBeFocused();
      expect(markReadRequests).toEqual([articleId]);
      expect(visibilityRequests).toEqual([]);
    });
  }
}

test("RS-DF-20 admits only one visibility write while a response is pending", async ({
  page,
}) => {
  let release!: () => void;
  const holdHide = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { visibilityRequests } = await research(page, { holdHide });
  const hide = page.getByRole("button", {
    name: "Hide source: A fixture article",
  });
  try {
    await hide.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect.poll(() => visibilityRequests.length).toBe(1);
  } finally {
    release();
  }
  await expect(page.getByRole("button", { name: "Undo" })).toBeFocused();
  expect(visibilityRequests).toHaveLength(1);
});

test("RS-DF-20 ignores a visibility completion after leaving Sources", async ({
  page,
}) => {
  let release!: () => void;
  const holdHide = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { visibilityRequests, sources } = await research(page, { holdHide });
  const nav = page.getByRole("navigation", { name: "Research", exact: true });
  try {
    await page
      .getByRole("button", { name: "Hide source: A fixture article" })
      .click();
    await expect.poll(() => visibilityRequests.length).toBe(1);
    await nav.locator(LIBRARY_TAB).click();
    await expect(
      page.getByRole("region", { name: "Research library" }),
    ).toBeVisible();
    await nav.locator(SOURCES_TAB).click();
    await expect(
      page.getByRole("region", { name: "Research sources" }),
    ).toBeVisible();
  } finally {
    release();
  }
  // The server can finish a write even though the abandoned client aborted it.
  await expect
    .poll(() => sources.find((source) => source.id === articleId)?.hidden)
    .toBe(true);
  const catalog = page.getByRole("region", { name: "Research sources" });
  await expect(
    catalog.getByRole("button", { name: "Show hidden (1)" }),
  ).toBeVisible({ timeout: 10000 });
  await expect(catalog.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect(catalog.getByText(/is hidden from Sources/)).toHaveCount(0);
});

test("dismisses source comments on read failure and retries without losing unread counts", async ({
  page,
}) => {
  const { markReadRequests } = await research(page, {
    markReadFailures: 2,
    markReadWrongScope: true,
  });
  const article = page
    .getByRole("listitem")
    .filter({ hasText: "A fixture article" });
  await article
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  const control = page.getByRole("button", {
    name: "Comments · 2 · 1 new",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Source comments" });
  await control.click();
  await expect(dialog.getByText("New", { exact: true })).toHaveCount(1);
  await dialog.getByRole("textbox", { name: "Reply" }).fill("Unsent reply");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(control).toBeFocused();
  await expect(page.getByRole("alert")).toContainText("mark");
  await control.click();
  await expect(dialog.getByText("New", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue(
    "Unsent reply",
  );
  await dialog.getByRole("button", { name: "Close comments" }).click();
  await expect(dialog).toBeHidden();
  await expect(control).toBeFocused();
  await expect(page.getByRole("alert")).toContainText("mark");
  await control.click();
  await expect(dialog.getByText("New", { exact: true })).toHaveCount(1);
  await dialog.getByRole("button", { name: "Close comments" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Comments · 2", exact: true }),
  ).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(markReadRequests).toEqual([articleId, articleId, articleId]);
  await page.locator('[data-f="back"]').click();
  // The r14 Sources row shows no comment count (Producer, 2026-12-07, #251),
  // so check the other source kept its unread count in its own workspace.
  await expect(article.getByText(/^Comments/)).toHaveCount(0);
  await page
    .getByRole("button", { name: "A fixture video", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Comments · 2 · 1 new", exact: true }),
  ).toBeVisible();
});

for (const edit of ["numeric", "player"] as const) {
  test(`Speech excerpt follows the audio range after ${edit} edits`, async ({
    page,
  }) => {
    // This scenario includes four saves and a workspace reopen.
    test.setTimeout(90_000);
    await page.setViewportSize(
      edit === "numeric"
        ? { width: 1280, height: 800 }
        : { width: 1024, height: 768 },
    );
    const { sent } = await research(page, { speech: true });
    const openAudio = async () => {
      await page
        .getByRole("button", { name: "Fixture audio", exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Speech transcript" }),
      ).toBeVisible();
    };
    await openAudio();
    const workspace = page.getByRole("region", { name: "Audio workspace" });
    const form = workspace.locator("form.audio-form");
    const saved = workspace.getByRole("region", {
      name: "Saved audio selections",
    });
    const chooseAlpha = async () => {
      await workspace
        .getByRole("button", { name: "Alpha", exact: true })
        .press("Enter");
      await workspace
        .getByRole("button", { name: "passage", exact: true })
        .first()
        .press("Shift+Enter");
      await expect(form.locator("blockquote")).toHaveText("Alpha passage");
    };
    const setBounds = async (start: number, end: number) => {
      for (const [bound, seconds] of [
        ["out", end],
        ["in", start],
      ] as const) {
        if (edit === "numeric") {
          await form
            .getByLabel(bound === "in" ? "In" : "Out", { exact: true })
            .fill(String(seconds));
        } else {
          const player = workspace.locator("audio");
          await expect
            .poll(() =>
              player.evaluate((audio: HTMLAudioElement) => audio.readyState),
            )
            .toBeGreaterThan(0);
          await player.evaluate((audio: HTMLAudioElement, position) => {
            audio.currentTime = position;
          }, seconds);
          await workspace
            .getByRole("button", {
              name: bound === "in" ? "In · I" : "Out · O",
            })
            .click();
        }
      }
    };
    const save = async (name: string) => {
      await form.getByLabel("Name", { exact: true }).fill(name);
      const response = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/items"),
      );
      await form.getByRole("button", { name: "Log clip · C" }).click();
      expect((await response).status()).toBe(201);
      await expect(
        workspace.getByText("Audio selection saved.", { exact: true }),
      ).toBeVisible();
      await expect(form.getByLabel("Name", { exact: true })).toHaveValue("");
      await expect(
        saved.getByRole("button", { name, exact: true }),
      ).toBeVisible();
    };
    await chooseAlpha();
    await setBounds(1, 5);
    await expect(form.locator("blockquote")).toHaveText("Alpha passage");
    await attachAudioEvidence(page, "speech-present");
    await save("Padded speech");
    expect(sent[0]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      content: {
        title: "Padded speech",
        startMs: 1000,
        endMs: 5000,
        text: "Alpha passage",
      },
    });

    // Keep In before the excerpt (2–4s), cutting only its end. Moving
    // both bounds away would not independently exercise the end guard.
    await setBounds(1, 3);
    await expect(form.locator("blockquote")).toHaveCount(0);
    await save("Truncated speech");
    expect(sent[1]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      content: {
        title: "Truncated speech",
        startMs: 1000,
        endMs: 3000,
      },
    });
    expect(sent[1]).not.toHaveProperty("content.text");
    await expect(
      saved.getByRole("listitem").filter({ hasText: "Truncated speech" }),
    ).not.toContainText("Alpha passage");
    // Restoring Out without reselecting words restores the original excerpt.
    await setBounds(1, 5);
    await expect(form.locator("blockquote")).toHaveText("Alpha passage");

    await setBounds(8, 10);
    await save("Moved speech");
    expect(sent[2]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      content: {
        title: "Moved speech",
        startMs: 8000,
        endMs: 10000,
      },
    });
    expect(sent[2]).not.toHaveProperty("content.text");
    await expect(form.locator("blockquote")).toHaveCount(0);
    await expect(
      saved.getByRole("listitem").filter({ hasText: "Moved speech" }),
    ).not.toContainText("Alpha passage");

    await page.getByRole("button", { name: "← Sources" }).click();
    await openAudio();
    await expect(
      saved.getByRole("listitem").filter({ hasText: "Moved speech" }),
    ).not.toContainText("Alpha passage");
    await expect(
      saved.getByRole("listitem").filter({ hasText: "Truncated speech" }),
    ).not.toContainText("Alpha passage");
    await expect(
      saved.getByRole("listitem").filter({ hasText: "Padded speech" }),
    ).toContainText("Alpha passage");
    await expect(workspace.getByLabel("Source role")).toHaveCount(0);
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
    await setBounds(6, 7);
    await save("Manual music");
    expect(sent[3]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      content: {
        title: "Manual music",
        startMs: 6000,
        endMs: 7000,
      },
    });
    expect(sent[3]).not.toHaveProperty("content.text");
    for (const draft of sent) expect(draft).not.toHaveProperty("content.role");
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`audio preserves legacy role and saves roleless metadata at ${viewport.width}`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const { sent, items, sources, itemQueries } = await research(page, {
      speech: "absent",
      wrongAudioReceipt: true,
    });
    const otherAudioId = id(40);
    sources.push(
      LibrarySourceSchema.parse({
        ...sources.find((source) => source.id === audioId)!,
        id: otherAudioId,
        bibliography: { title: confirmed("Other audio source") },
      }),
    );
    items.push(
      LibraryItemSchema.parse({
        ...items.find((item) => item.sourceId === audioId)!,
        id: id(340),
        sourceId: otherAudioId,
        content: { title: "Other source selection", startMs: 0, endMs: 1000 },
      }),
    );

    const workspace = page.getByRole("region", { name: "Audio workspace" });
    const form = workspace.locator("form.audio-form");
    const saved = workspace.getByRole("region", {
      name: "Saved audio selections",
    });
    const row = (name: string) =>
      saved.getByRole("listitem").filter({
        has: page.getByRole("button", { name, exact: true }),
      });
    const openAudio = async () => {
      await page
        .getByRole("button", { name: "Fixture audio", exact: true })
        .click();
      await expect(row("Ambient audio")).toBeVisible();
    };
    const draft = async (
      name: string,
      start: string,
      end: string,
      topics: string,
    ) => {
      await form.getByLabel("Name", { exact: true }).fill(name);
      await form.getByLabel("In", { exact: true }).fill(start);
      await form.getByLabel("Out", { exact: true }).fill(end);
      await form.getByLabel("Topics", { exact: true }).fill(topics);
    };
    const save = form.getByRole("button", { name: "Log clip · C" });
    await openAudio();
    await expect(workspace.getByLabel("Source role")).toHaveCount(0);
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
    await draft("Roleless interview", "1.25", "3.75", " Evidence, Interview ");
    await form.getByLabel("Speaker").fill("Synthetic speaker");
    await form.getByLabel("Note").fill("Synthetic note");
    await save.click();
    await expect(workspace.getByRole("alert")).toContainText(
      "Item does not belong to the selected project or source.",
    );
    await expect(row("Roleless interview")).toHaveCount(0);
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
      "Roleless interview",
    );
    await save.click();
    await expect(row("Roleless interview")).toBeVisible();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      idempotencyKey: expect.any(String),
      content: {
        title: "Roleless interview",
        startMs: 1250,
        endMs: 3750,
      },
      topics: ["Evidence", "Interview"],
      notes: "Synthetic note",
    });
    expect(sent[0]).toHaveProperty("content.speaker", "Synthetic speaker");
    expect(sent[0]).not.toHaveProperty("content.role");
    expect(sent[0]).not.toHaveProperty("content.text");
    expect(sent[1]).toEqual(sent[0]);

    await draft("Second range", "4.125", "6.875", "Room, Evidence");
    await save.click();
    await expect(row("Second range")).toBeVisible();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      idempotencyKey: expect.any(String),
      content: {
        title: "Second range",
        startMs: 4125,
        endMs: 6875,
      },
      topics: ["Room", "Evidence"],
    });
    expect(sent[2]).not.toHaveProperty("content.role");
    expect(sent[2]).not.toHaveProperty("content.text");
    expect(sent[2]).not.toHaveProperty(
      "idempotencyKey",
      (sent[0] as { idempotencyKey: string }).idempotencyKey,
    );

    expect(
      sources.find((source) => source.id === audioId)?.details,
    ).toMatchObject({ role: "speech" });
    await page.getByRole("button", { name: "← Sources" }).click();
    const beforeReopen = itemQueries.length;
    await openAudio();
    await expect(workspace.getByLabel("Source role")).toHaveCount(0);
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
    expect(
      itemQueries
        .slice(beforeReopen)
        .some(
          (query) =>
            query.get("kind") === "audio" && query.get("sourceId") === audioId,
        ),
    ).toBe(true);
    await expect(saved.getByRole("listitem")).toHaveCount(3);
    await expect(
      saved.getByText("Other source selection", { exact: true }),
    ).toHaveCount(0);
    await expect(row("Roleless interview")).toContainText("0:01.3 – 0:03.8");
    await expect(row("Roleless interview")).toContainText(
      "Evidence · Interview",
    );
    await expect(row("Second range")).toContainText("0:04.1 – 0:06.9");
    await expect(row("Roleless interview")).toContainText("Synthetic speaker");
    await expect(row("Roleless interview")).toContainText("Synthetic note");
    await expect(row("Ambient audio")).toContainText("Ambience");
    await expect(row("Second range")).toContainText("Room · Evidence");
    await attachAudioEvidence(page, "saved-role-snapshots");

    await row("Second range")
      .getByRole("button", { name: "Second range", exact: true })
      .click();
    await expect(form.getByLabel("In", { exact: true })).toHaveValue(
      "0:04.125",
    );
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue(
      "0:06.875",
    );
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue("");
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
    expect(sent).toHaveLength(3);
  });

  test(`audio draft uses live bounds and logs without a transcript at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { sent } = await research(page, { speech: "absent" });
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Audio workspace" });
    const form = workspace.locator("form.audio-form");
    const waveform = workspace.getByRole("img", { name: "Waveform, 0:12.000" });
    await expect(waveform).toBeVisible();
    await expectWaveformBars(waveform);
    await expect(
      workspace.getByText("Transcript pending", { exact: true }),
    ).toBeVisible();
    await expect(form.getByLabel("In", { exact: true })).toHaveValue("0:00.0");
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:12.0");
    // The whole handle must be inside the visible waveform, including at the
    // exact beginning/end. Grabbing the inset handle without moving is not an edit.
    const editableWaveform = workspace.locator(".audio-editable-waveform");
    await editableWaveform.scrollIntoViewIfNeeded();
    for (const name of ["In handle", "Out handle"]) {
      const handle = workspace.getByRole("slider", { name, exact: true });
      await expect(handle).toBeVisible();
      const track = (await editableWaveform.boundingBox())!;
      const box = (await handle.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(track.x);
      expect(box.x + box.width).toBeLessThanOrEqual(track.x + track.width);
      await handle.click();
      await expect(form.getByLabel("In", { exact: true })).toHaveValue(
        "0:00.0",
      );
      await expect(form.getByLabel("Out", { exact: true })).toHaveValue(
        "0:12.0",
      );
    }
    const startHandle = workspace.getByRole("slider", {
      name: "In handle",
      exact: true,
    });
    const track = (await editableWaveform.boundingBox())!;
    const box = (await startHandle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box.x + box.width / 2 + track.width / 4,
      box.y + box.height / 2,
    );
    await page.mouse.up();
    expect(
      Number(
        (await form.getByLabel("In", { exact: true }).inputValue())
          .split(":")
          .at(-1),
      ),
    ).toBeCloseTo(3, 1);
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:12.0");
    await form.getByLabel("Name", { exact: true }).fill("Manual interview");
    await form.getByLabel("In", { exact: true }).fill("0:02.0");
    await form.getByLabel("Out", { exact: true }).fill("0:01.0");

    await expect(
      form.getByRole("button", { name: "Log clip · C" }),
    ).toBeDisabled();
    await form.getByLabel("Out", { exact: true }).fill("0:05.0");
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
    await form
      .getByLabel("Topics", { exact: true })
      .fill("Evidence, Interview");
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
      "Manual interview",
    );
    await expect(form.getByLabel("In", { exact: true })).toHaveValue("0:02.0");
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:05.0");
    await expect(
      workspace.getByText("Transcript pending", { exact: true }),
    ).toBeVisible();
    await attachAudioEvidence(page, "speech-absent-selected-waveform");
    await form.getByRole("button", { name: "Log clip · C" }).click();
    await expect(
      workspace.getByText("Audio selection saved.", { exact: true }),
    ).toBeVisible();
    const saved = workspace.getByRole("region", {
      name: "Saved audio selections",
    });
    const row = saved
      .getByRole("listitem")
      .filter({ hasText: "Manual interview" });
    await expect(row).not.toContainText("Speech");
    await expect(row).toContainText("Evidence · Interview");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: "audio",
      sourceId: audioId,
      content: {
        title: "Manual interview",
        startMs: 2000,
        endMs: 5000,
      },
      topics: ["Evidence", "Interview"],
    });
    expect(sent[0]).not.toHaveProperty("content.text");
    expect(sent[0]).not.toHaveProperty("content.role");
    await saved
      .getByRole("button", { name: "Ambient audio", exact: true })
      .click();
    await expect(form.getByLabel("In", { exact: true })).toHaveValue(
      "0:00.010",
    );
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:01.0");
    // Selecting a saved range is not an edit of the saved record.
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue("");
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`audio playback unavailable and retry preserve live selection at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { audioReads, audioUnavailable, sent } = await research(page, {
      speech: "absent",
      audioPlaybackUnavailable: true,
    });
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Audio workspace" });
    const form = workspace.locator("form.audio-form");
    const waveform = workspace.getByRole("img", { name: "Waveform, 0:12.000" });
    const player = workspace.getByLabel("Audio playback", { exact: true });
    const play = workspace.getByRole("button", { name: "Play selection" });
    const retry = workspace.getByRole("button", { name: "Try playback again" });
    const unavailable = workspace.getByText("Kept audio is unavailable.", {
      exact: false,
    });
    const saved = workspace.getByRole("region", {
      name: "Saved audio selections",
    });
    await expect(unavailable).toBeVisible();
    await expect(play).toBeDisabled();
    await expect(player).toHaveCount(0);
    await expectWaveformBars(waveform);
    await expect(form.getByLabel("Name", { exact: true })).toBeVisible();
    await expect(form.getByLabel("Speaker")).toBeVisible();
    await expect(form.getByLabel("Note")).toBeVisible();
    await expect(form.getByLabel("Selection role")).toHaveCount(0);
    await expect(saved.getByRole("listitem")).toHaveCount(1);
    await expect(saved.getByRole("listitem")).toContainText("0:00.0 – 0:01.0");
    await expect(saved.getByRole("listitem")).toContainText("Ambience");
    await expect(
      saved.getByRole("button", { name: "Ambient audio", exact: true }),
    ).toBeVisible();
    await expect(
      workspace.getByText("Transcript pending", { exact: true }),
    ).toBeVisible();
    await form.getByLabel("Name", { exact: true }).fill("Unavailable draft");
    await form.getByLabel("In", { exact: true }).fill("0:03.0");
    await form.getByLabel("Out", { exact: true }).fill("0:04.5");
    await form.getByLabel("Topics", { exact: true }).fill("Evidence");
    await expect(form.getByLabel("In", { exact: true })).toHaveValue("0:03.0");
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:04.5");
    await expect
      .poll(() =>
        waveform.locator(".audio-waveform-selection").evaluate((element) => {
          const parent = element.parentElement!;
          const style = getComputedStyle(element);
          return {
            leftPercent: (parseFloat(style.left) / parent.clientWidth) * 100,
            widthPercent:
              (element.getBoundingClientRect().width / parent.clientWidth) *
              100,
          };
        }),
      )
      .toEqual({
        leftPercent: expect.closeTo(25, 0),
        widthPercent: expect.closeTo(12.5, 0),
      });
    // Structural containment, not a screenshot comparison or fixed design height.
    for (const part of [waveform, form, saved.getByRole("listitem")]) {
      await expect(part).toBeVisible();
      const bounds = await part.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const parent = element
          .closest(".audio-workspace")!
          .getBoundingClientRect();
        return {
          width: rect.width,
          height: rect.height,
          left: rect.left - parent.left,
          right: parent.right - rect.right,
          overflow: element.scrollWidth - element.clientWidth,
        };
      });
      expect(bounds.width).toBeGreaterThan(0);
      expect(bounds.height).toBeGreaterThan(0);
      expect(bounds.left).toBeGreaterThanOrEqual(-1);
      expect(bounds.right).toBeGreaterThanOrEqual(-1);
      expect(bounds.overflow).toBeLessThanOrEqual(1);
    }
    await attachAudioEvidence(page, "playback-unavailable");
    const beforeRetry = { ...audioReads };
    expect(beforeRetry.playback).toBeGreaterThan(0);
    audioUnavailable.playback = false;
    await retry.click();
    await expect
      .poll(() => audioReads.playback)
      .toBeGreaterThan(beforeRetry.playback);
    await expect(unavailable).toHaveCount(0);
    await expect(player).toHaveAttribute("src", /^blob:/u);
    await expect(play).toBeEnabled();
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
      "Unavailable draft",
    );
    await expect(form.getByLabel("Topics", { exact: true })).toHaveValue(
      "Evidence",
    );
    await expect(form.getByLabel("In", { exact: true })).toHaveValue("0:03.0");
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:04.5");
    await expect(
      saved.getByRole("button", { name: "Ambient audio", exact: true }),
    ).toBeVisible();
    await player.evaluate((audio: HTMLAudioElement) => {
      audio.muted = true;
    });
    await play.click();
    await expect
      .poll(() =>
        player.evaluate((audio: HTMLAudioElement) => audio.currentTime),
      )
      .toBeGreaterThan(3);
    await expect
      .poll(() =>
        player.evaluate((audio: HTMLAudioElement) => ({
          paused: audio.paused,
          position: audio.currentTime,
        })),
      )
      .toEqual({ paused: true, position: 4.5 });
    expect(audioReads.manifest).toBe(beforeRetry.manifest);
    expect(sent).toHaveLength(0);
  });

  test(`audio manifest unavailable and retry recover without phantom metadata at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { audioReads, audioUnavailable, sent } = await research(page, {
      speech: "absent",
      audioManifestUnavailable: true,
    });
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Audio workspace" });
    const form = workspace.locator("form.audio-form");
    const waveform = workspace.getByRole("img", { name: /Waveform/ });
    const player = workspace.getByLabel("Audio playback", { exact: true });
    const saved = workspace.getByRole("region", {
      name: "Saved audio selections",
    });
    const retry = workspace.getByRole("button", {
      name: "Try again",
      exact: true,
    });
    await expect(retry).toBeVisible();
    await expect(
      workspace.getByText("Research could not complete this request.", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(waveform).toHaveCount(0);
    await expect(workspace.locator("form.audio-form")).toHaveCount(0);
    await expect(player).toHaveCount(0);
    await expect(
      workspace.getByRole("button", { name: "Log clip · C" }),
    ).toHaveCount(0);
    await expect(
      workspace.getByRole("button", { name: "Play selection" }),
    ).toHaveCount(0);
    await expect(
      saved.getByRole("button", { name: "Ambient audio", exact: true }),
    ).toBeVisible();
    await attachAudioEvidence(page, "manifest-unavailable");
    const beforeRetry = { ...audioReads };
    expect(beforeRetry.manifest).toBeGreaterThan(0);
    expect(beforeRetry.playback).toBe(0);
    audioUnavailable.manifest = false;
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(waveform).toHaveAttribute("aria-label", "Waveform, 0:12.000");
    await expectWaveformBars(waveform);
    await expect(form.getByLabel("In", { exact: true })).toHaveValue("0:00.0");
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:12.0");
    await expect(
      workspace.getByText("Transcript pending", { exact: true }),
    ).toBeVisible();
    await expect(
      workspace.getByRole("button", { name: "Play selection" }),
    ).toBeEnabled();
    await expect(
      saved.getByRole("button", { name: "Ambient audio", exact: true }),
    ).toBeVisible();
    await saved
      .getByRole("button", { name: "Ambient audio", exact: true })
      .click();
    await expect(form.getByLabel("In", { exact: true })).toHaveValue(
      "0:00.010",
    );
    await expect(form.getByLabel("Out", { exact: true })).toHaveValue("0:01.0");
    expect(audioReads.manifest).toBeGreaterThan(beforeRetry.manifest);
    expect(audioReads.playback).toBeGreaterThan(0);
    expect(sent).toHaveLength(0);
  });
}

test("audio reader retains playback and saved selections without draft writes", async ({
  page,
}) => {
  const { sent } = await research(page, { speech: "absent", reader: true });
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.url().includes("/cloud-api/") &&
      ["POST", "PATCH"].includes(request.method()) &&
      !isKeywordRead(request.url())
    )
      writes.push(request.url());
  });
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  await expect(
    workspace.getByLabel("Audio playback", { exact: true }),
  ).toBeAttached();
  await expect(
    workspace.getByRole("button", { name: "Play audio" }),
  ).toBeVisible();
  await expect(
    workspace.getByText("Transcript pending", { exact: true }),
  ).toBeVisible();
  await workspace
    .getByRole("button", { name: "Ambient audio", exact: true })
    .click();
  await expect(
    workspace.getByRole("button", { name: "Play selection" }),
  ).toBeEnabled();
  await expect(workspace.getByLabel("Source role")).toHaveCount(0);
  await expect(workspace.getByLabel("Name", { exact: true })).toHaveCount(0);
  await expect(
    workspace.getByRole("button", { name: "Log clip · C" }),
  ).toHaveCount(0);
  await expect(
    workspace.getByRole("button", { name: /Transcribe speech/ }),
  ).toHaveCount(0);
  await expect(workspace.locator("form.audio-form")).toHaveCount(0);
  expect(sent).toHaveLength(0);
  expect(
    writes.filter(
      (url) =>
        /\/(items|audio|sources\/[^/]+)$/.test(new URL(url).pathname) ||
        /\/transcript(?:\/[^/]+)?$/.test(new URL(url).pathname),
    ),
  ).toEqual([]);
});

test("audio rejects wrong-source receipt and retries with the same key", async ({
  page,
}) => {
  const { sent } = await research(page, {
    speech: "absent",
    wrongAudioReceipt: true,
  });
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  const form = workspace.locator("form.audio-form");
  const saved = workspace.getByRole("region", {
    name: "Saved audio selections",
  });
  await form.getByLabel("Name", { exact: true }).fill("Retry selection");
  await form.getByRole("button", { name: "Log clip · C" }).click();
  await expect(
    workspace.getByText(
      "Item does not belong to the selected project or source.",
    ),
  ).toBeVisible();
  await expect(
    workspace.getByText("Audio selection saved.", { exact: true }),
  ).toHaveCount(0);
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
    "Retry selection",
  );
  await expect(
    saved.getByRole("button", { name: "Retry selection", exact: true }),
  ).toHaveCount(0);
  await form.getByRole("button", { name: "Log clip · C" }).click();
  await expect(
    workspace.getByText("Audio selection saved.", { exact: true }),
  ).toBeVisible();
  await expect(
    saved.getByRole("button", { name: "Retry selection", exact: true }),
  ).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
});

test("1006 every Sound control works: handles, keys, sentences, zoom, playing and Open source", async ({
  page,
}) => {
  const { sent } = await research(page, { speech: true });
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  const form = workspace.locator("form.audio-form");
  const from = form.getByLabel("In", { exact: true });
  const to = form.getByLabel("Out", { exact: true });
  const audio = workspace.locator("audio");
  const at = () =>
    audio.evaluate((element: HTMLAudioElement) => element.currentTime);
  const seek = (seconds: number) =>
    audio.evaluate((element: HTMLAudioElement, time) => {
      element.currentTime = time;
    }, seconds);
  const shown = async () => [
    await workspace.locator(".audio-window-start").textContent(),
    await workspace.locator(".audio-window-end").textContent(),
  ];
  await expect(
    workspace.getByRole("button", { name: "Play audio" }),
  ).toBeEnabled();

  // A sentence selects itself, with its words.
  await workspace.getByRole("button", { name: "passage" }).first().click();
  await expect(from).toHaveValue("0:02.0");
  await expect(to).toHaveValue("0:04.0");
  await expect(workspace.locator(".transcript-token.selected")).toHaveText([
    "Alpha",
    "passage",
  ]);
  await expect.poll(at).toBeCloseTo(2, 1);

  // Small arrows, then both gold handles, then keys at the playhead.
  await form.getByRole("button", { name: "In a little later" }).click();
  await expect(from).toHaveValue("0:02.1");
  await form.getByRole("button", { name: "Out a little earlier" }).click();
  await expect(to).toHaveValue("0:03.9");
  const track = (await workspace
    .locator(".audio-editable-waveform")
    .boundingBox())!;
  const drag = async (name: string, seconds: number) => {
    const box = (await workspace
      .getByRole("slider", { name, exact: true })
      .boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(track.x + (track.width * seconds) / 12, y, {
      steps: 4,
    });
    await page.mouse.up();
  };
  const seconds = async (field: Locator) =>
    Number((await field.inputValue()).split(":")[1]);
  await drag("In handle", 6);
  // In cannot pass Out.
  expect(await seconds(from)).toBeLessThan(await seconds(to));
  // The brackets now stand side by side, so Out was grabbed a little to the
  // right of its time and moves by exactly as far as the pointer did.
  await drag("Out handle", 9);
  expect(Math.abs((await seconds(to)) - 9)).toBeLessThan(0.25);
  await drag("In handle", 3);
  expect(await seconds(from)).toBeCloseTo(3, 1);
  await workspace.locator(".audio-current-time").click();
  await workspace.focus();
  await seek(5);
  await page.keyboard.press("i");
  await expect(from).toHaveValue("0:05.0");
  await seek(6.5);
  await page.keyboard.press("o");
  await expect(to).toHaveValue("0:06.5");
  // In after the old Out starts a new selection instead of a sliver.
  await seek(10);
  await workspace.getByRole("button", { name: "In · I" }).click();
  await expect(from).toHaveValue("0:10.0");
  await expect(to).toHaveValue("0:12.0");

  // Zoom, the thin strip, Fit selection and Whole sound move only the view.
  await from.fill("0:05");
  await to.fill("0:05.5");
  expect(await shown()).toEqual(["0:00.0", "0:12.0"]);
  await workspace.getByRole("button", { name: "Zoom in" }).click();
  expect(await shown()).toEqual(["0:02.3", "0:08.3"]);
  await workspace.getByRole("button", { name: "Zoom out" }).click();
  expect(await shown()).toEqual(["0:00.0", "0:12.0"]);
  await workspace.getByRole("button", { name: "Fit selection" }).click();
  expect(await shown()).toEqual(["0:03.0", "0:07.5"]);
  const strip = (await workspace
    .getByRole("slider", { name: "Whole sound overview" })
    .boundingBox())!;
  await page.mouse.click(strip.x + strip.width - 2, strip.y + 8);
  expect(await shown()).toEqual(["0:07.5", "0:12.0"]);
  await workspace.getByRole("button", { name: "Whole sound" }).click();
  expect(await shown()).toEqual(["0:00.0", "0:12.0"]);
  await expect(from).toHaveValue("0:05.0");
  await expect(to).toHaveValue("0:05.5");

  // Play selection plays from In and stops at Out.
  await audio.evaluate((element: HTMLAudioElement) => {
    element.muted = true;
  });
  await form.getByRole("button", { name: "Play selection" }).click();
  await expect(
    workspace.getByRole("button", { name: "Pause audio" }),
  ).toBeVisible();
  await expect(
    workspace.getByRole("button", { name: "Play audio" }),
  ).toBeVisible();
  expect(await at()).toBeCloseTo(5.5, 2);

  // C is a letter in a field, and logs the clip once anywhere else.
  await form.getByLabel("Name", { exact: true }).fill("Shade");
  await form.getByLabel("Name", { exact: true }).press("c");
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue("Shadec");
  expect(sent).toHaveLength(0);
  await form.getByLabel("Speaker").fill("Fixture speaker");
  await form.getByLabel("Topics").fill("Evidence");
  await form.getByLabel("Note").fill("First line\nSecond line");
  await workspace.focus();
  await page.keyboard.press("c");
  await expect(
    workspace.getByText("Audio selection saved.", { exact: true }),
  ).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    content: {
      title: "Shadec",
      speaker: "Fixture speaker",
      startMs: 5000,
      endMs: 5500,
    },
    topics: ["Evidence"],
    notes: "First line\nSecond line",
  });

  // A logged clip plays by itself, and Library returns to exactly its range.
  await workspace.getByRole("button", { name: "Play Shadec" }).click();
  await expect(
    workspace.getByRole("button", { name: "Pause audio" }),
  ).toBeVisible();
  await expect(
    workspace.getByRole("button", { name: "Play audio" }),
  ).toBeVisible();
  expect(await at()).toBeCloseTo(5.5, 2);
  await workspace.getByRole("button", { name: "Whole sound" }).click();
  await from.fill("0:01");
  await page
    .getByRole("navigation", { name: "Research" })
    .getByRole("button", { name: /^Library/ })
    .click();
  await page.getByRole("option", { name: /Shadec/ }).click();
  const detail = page.getByRole("region", { name: "Library item detail" });
  await expect(detail).toContainText("Fixture speaker");
  await expect(detail).toContainText("Second line");
  await detail.getByRole("button", { name: "Open source" }).click();
  await expect(from).toHaveValue("0:05.0");
  await expect(to).toHaveValue("0:05.5");
  expect(sent).toHaveLength(1);
});

test("#795 a transcript word on the Sound screen stays readable under the mouse and in keyboard focus", async ({
  page,
}) => {
  await research(page, { speech: true });
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const words = page
    .getByRole("region", { name: "Audio workspace" })
    .locator(".transcript-token");
  await expect(words.nth(1)).toBeVisible();
  const contrast = (word: Locator) =>
    word.evaluate((element) => {
      const clear = "rgba(0, 0, 0, 0)";
      let sheet = element;
      while (getComputedStyle(sheet).backgroundColor === clear)
        sheet = sheet.parentElement!;
      const luminance = (color: string) => {
        const [r, g, b] = color
          .match(/[\d.]+/gu)!
          .slice(0, 3)
          .map((part) => {
            const c = Number(part) / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const [light, dark] = [
        luminance(getComputedStyle(sheet).backgroundColor),
        luminance(getComputedStyle(element).color),
      ];
      return (light + 0.05) / (dark + 0.05);
    });
  await page.mouse.move(0, 0);
  expect(await contrast(words.first())).toBeGreaterThan(4.5);
  await words.first().hover();
  await expect(words.first()).toHaveCSS("text-decoration-line", "underline");
  expect(await contrast(words.first())).toBeGreaterThan(4.5);
  await page.mouse.move(0, 0);
  await words.first().focus();
  await page.keyboard.press("Tab");
  const focused = page.locator(".transcript-token:focus-visible");
  await expect(focused).toHaveCount(1);
  expect(await contrast(focused)).toBeGreaterThan(4.5);
});

test("1006 the project's Text size still sets the transcript's words", async ({
  page,
}) => {
  await research(page, { speech: true });
  for (const [size, pixels] of [
    ["standard", "15px"],
    ["large", "17.25px"],
  ] as const) {
    await page
      .getByRole("combobox", { name: "Text size", exact: true })
      .selectOption(size);
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    await expect(page.locator(".transcript-text").first()).toHaveCSS(
      "font-size",
      pixels,
    );
    await page.getByRole("button", { name: "← Sources" }).click();
  }
});

// DOM snapshots walk the entire transcript for each mouse action and add
// browser work to the measured frames. Keep the action trace and screenshots.
const soundPerformanceTest = test.extend({
  trace: { mode: "retain-on-failure", snapshots: false },
});

const halfHourSoundTitle =
  "1006 a half-hour sound stays quick to trim, move, zoom and scroll, and both handles stay in reach";
soundPerformanceTest(halfHourSoundTitle, async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const recording = generatedAudio(1800);
  await research(page, {
    speech: true,
    async beforeOpen() {
      await page.route(/\/audio\/[^/]+$/u, async (route) => {
        return route.fulfill({
          json: {
            durationMs: 1_800_000,
            peaks: Array.from({ length: 256 }, (_, i) => (i % 8) / 8),
            playbackDurationMs: 1_800_000,
            mimeType: "audio/wav",
            playbackSha256: createHash("sha256")
              .update(recording)
              .digest("hex"),
            origin: { kind: "url" },
          },
        });
      });
      await page.route(/\/audio\/[^/]+\/playback$/u, (route) =>
        route.fulfill({ contentType: "audio/wav", body: recording }),
      );
      await page.route(/\/audio\/[^/]+\/transcript$/u, (route) =>
        route.fulfill({
          json: {
            transcript: {
              audioSha256: "a".repeat(64),
              language: "en",
              model: "fixture",
              segments: Array.from({ length: 1200 }, (_, i) => ({
                startMs: i * 1500,
                endMs: i * 1500 + 1400,
                text: `Sentence ${i} about the shade on this block and the next one over`,
              })),
            },
          },
        }),
      );
    },
  });
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  const form = workspace.locator("form.audio-form");
  const from = form.getByLabel("In", { exact: true });
  const to = form.getByLabel("Out", { exact: true });
  const words = workspace.locator(".transcript-list");
  await expect(words.locator(".transcript-row")).toHaveCount(1200);
  await expect(
    workspace.getByRole("button", { name: "Play audio" }),
  ).toBeEnabled({ timeout: 30_000 });
  await words
    .locator(".transcript-row")
    .nth(10)
    .locator(".transcript-token")
    .first()
    .click();
  await expect(from).toHaveValue("0:15.0");
  await expect(to).toHaveValue("0:16.4");
  await workspace.getByRole("button", { name: "Whole sound" }).click();

  await workspace
    .locator(".audio-overview")
    .evaluate((element) => element.scrollIntoView({ block: "center" }));
  // On the whole half hour this selection is a third of a pixel wide.
  const box = async (locator: Locator) => (await locator.boundingBox())!;
  const inHandle = workspace.locator(".audio-range-startMs");
  const outHandle = workspace.locator(".audio-range-endMs");
  const [left, right] = [await box(inHandle), await box(outHandle)];
  expect(left.x + left.width).toBeLessThanOrEqual(right.x + 0.5);

  await words.evaluate((element) => {
    const state = { frames: [] as number[], redraws: 0 };
    Reflect.set(window, "quick", state);
    new MutationObserver((records) => {
      state.redraws += records.length;
    }).observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    let last = performance.now();
    const tick = (now: number) => {
      state.frames.push(now - last);
      last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  // While a trace is recorded, as it is in CI, Playwright copies the whole page
  // around every page.mouse, page.evaluate and page.waitForTimeout call. With
  // 16,000 words that stalled every frame, so the clock timed the copying.
  // These are the browser commands page.mouse itself sends, without the copies.
  const browser = await page.context().newCDPSession(page);
  const mouse = (
    type: "mouseMoved" | "mousePressed" | "mouseReleased",
    at: { x: number; y: number },
    held = type !== "mouseMoved",
  ) =>
    browser.send("Input.dispatchMouseEvent", {
      type,
      x: at.x,
      y: at.y,
      button: held ? "left" : "none",
      buttons: held && type !== "mouseReleased" ? 1 : 0,
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  const pause = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  const quick = async (label: string, act: () => Promise<void>) => {
    await browser.send("Runtime.evaluate", {
      expression: "window.quick.frames = []",
    });
    await act();
    const { result } = await browser.send("Runtime.evaluate", {
      expression: "window.quick",
      returnByValue: true,
    });
    const state = result.value as { frames: number[]; redraws: number };
    const frames = state.frames.toSorted((a, b) => a - b);
    expect(frames.length, label).toBeGreaterThan(10);
    // Smooth is about 17 ms. This allows a slow test machine, not a stall.
    expect(frames[Math.floor(frames.length * 0.9)], label).toBeLessThan(100);
    // The half hour of words must not be drawn again.
    expect(state.redraws, label).toBe(0);
  };
  const drag = async (start: { x: number; y: number }, dx: number) => {
    await mouse("mouseMoved", start);
    await mouse("mousePressed", start);
    for (let step = 1; step <= 40; step++)
      await mouse(
        "mouseMoved",
        { x: start.x + (dx * step) / 40, y: start.y },
        true,
      );
    await mouse("mouseReleased", { x: start.x + dx, y: start.y });
  };
  const middle = (rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
  await quick("trim In", () => drag(middle(left), -2));
  await expect(from).not.toHaveValue("0:15.0");
  await expect(to).toHaveValue("0:16.4");
  // Finding an element among 16,000 words can stall a frame by itself, so look
  // everything up before the clock starts.
  const out = middle(await box(outHandle));
  await quick("trim Out", () => drag(out, 100));
  await expect(to).toHaveValue(/^[78]:/u);
  const strip = await box(workspace.locator(".audio-overview"));
  await workspace.getByRole("button", { name: "Fit selection" }).click();
  await quick("move along the strip", () =>
    drag({ x: strip.x + 40, y: strip.y + 10 }, 200),
  );
  const zoomIn = middle(await box(workspace.locator('[aria-label="Zoom in"]')));
  const zoomOut = middle(
    await box(workspace.locator('[aria-label="Zoom out"]')),
  );
  await quick("zoom", async () => {
    for (const at of [zoomIn, zoomOut, zoomIn, zoomOut])
      for (let press = 0; press < 4; press++) {
        await mouse("mouseMoved", at);
        await mouse("mousePressed", at);
        await mouse("mouseReleased", at);
        await pause(50);
      }
  });
  const list = middle(await box(words));
  await quick("scroll", async () => {
    await mouse("mouseMoved", list);
    for (let turn = 0; turn < 20; turn++)
      await browser.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: list.x,
        y: list.y,
        deltaX: 0,
        deltaY: 300,
      });
    await pause(300);
  });
  await expect
    .poll(() => words.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(2000);
});

test("1006 saving one clip keeps what is typed for the next", async ({
  page,
}) => {
  const { sent } = await research(page, { speech: true });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/items$/u, async (route) => {
    if (route.request().method() === "POST") await held;
    return route.fallback();
  });
  await page
    .getByRole("button", { name: "Fixture audio", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  const form = workspace.locator("form.audio-form");
  await form.getByLabel("Name", { exact: true }).fill("First");
  await form.getByLabel("Speaker").fill("First speaker");
  await form.getByLabel("Note").fill("First note");
  await form.getByRole("button", { name: "Log clip · C" }).click();
  await expect(form.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await form.getByLabel("Name", { exact: true }).fill("Second");
  await form.getByLabel("Speaker").fill("Second speaker");
  release();
  await expect(
    workspace.getByText("Audio selection saved.", { exact: true }),
  ).toBeVisible();
  expect(sent[0]).toMatchObject({
    content: { title: "First", speaker: "First speaker" },
    notes: "First note",
  });
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue("Second");
  await expect(form.getByLabel("Speaker")).toHaveValue("Second speaker");
  await expect(form.getByLabel("Note")).toHaveValue("");
  await form.getByRole("button", { name: "Log clip · C" }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect((sent[1] as { idempotencyKey: string }).idempotencyKey).not.toBe(
    (sent[0] as { idempotencyKey: string }).idempotencyKey,
  );
});

test("1006 Library says why a sound's saved range could not be opened", async ({
  page,
}) => {
  await research(page, { speech: true });
  await page.locator(LIBRARY_TAB).click();
  await page.getByRole("option", { name: /Ambient audio/ }).click();
  await page.route(/\/items\/[^/?]+$/u, (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  const detail = page.getByRole("region", { name: "Library item detail" });
  await detail.getByRole("button", { name: "Open source" }).click();
  await expect(
    detail.getByRole("status").filter({ hasText: /\S/u }).last(),
  ).toContainText(/unable|could not|unavailable|try again/iu);
});

test("1006 leaving Research does not stop a sound's transcript", async ({
  page,
}) => {
  let finish!: () => void;
  const completion = new Promise<void>((resolve) => {
    finish = resolve;
  });
  // The Mac app's local recognizer, standing in over the desktop bridge.
  const { audioReads } = await research(page, {
    desktop: true,
    speech: "absent",
    automaticAudio: { finish: completion },
    async beforeOpen() {
      await page.addInitScript(() => {
        const bridge = Reflect.get(
          window,
          "researchVideoDesktop",
        ) as unknown as {
          request(input: {
            target: string;
            path: string;
            method: string;
          }): Promise<unknown>;
          cancelAudioTranscript?(): Promise<void>;
        };
        Reflect.set(window, "canceled", 0);
        bridge.cancelAudioTranscript = async () => {
          Reflect.set(window, "canceled", 1);
        };
        const original = bridge.request.bind(bridge);
        bridge.request = (input) =>
          input.target === "local" &&
          input.method === "POST" &&
          input.path.endsWith("/transcript")
            ? original({
                ...input,
                target: "cloud",
                body: JSON.stringify({ mode: "url", retry: false }),
              } as typeof input)
            : original(input);
      });
    },
  });
  try {
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    await expect.poll(() => audioReads.recognition).toBe(1);
    // Research itself goes away here, as it does for Authoring.
    await page.getByRole("button", { name: "← Sources" }).click();
    await page
      .getByRole("navigation", { name: "Project tools" })
      .getByRole("button", { name: "Project Settings" })
      .click();
    await expect(
      page.getByRole("region", { name: "Research sources" }),
    ).toHaveCount(0);
    finish();
    expect(await page.evaluate(() => Reflect.get(window, "canceled"))).toBe(0);
    await page.locator(SOURCES_TAB).click();
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    await expect(
      page.getByRole("region", { name: "Speech transcript" }),
    ).toBeVisible();
    expect(audioReads.recognition).toBe(1);
    expect(await page.evaluate(() => Reflect.get(window, "canceled"))).toBe(0);
  } finally {
    finish();
  }
});

test("1006 hides a sound from its own menu and returns to Sources", async ({
  page,
}) => {
  await research(page, { speech: true });
  const source = page.getByRole("button", {
    name: "Fixture audio",
    exact: true,
  });
  await source.click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  const more = workspace.getByRole("button", { name: "More for this sound" });
  await more.click();
  const hide = workspace.getByRole("menuitem", { name: "Hide this source" });
  await expect(hide).toBeFocused();
  // This sound came from the web, so there is no original file to relink.
  await expect(workspace.getByRole("menuitem")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(hide).toHaveCount(0);
  await expect(more).toBeFocused();
  await more.click();
  await hide.click();
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toBeVisible();
  await expect(source).toHaveCount(0);
});

test("Sound starts recognition automatically and keeps logging while pending", async ({
  page,
}) => {
  let finish!: () => void;
  const completion = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { audioReads, sent } = await research(page, {
    speech: "absent",
    automaticAudio: { finish: completion },
  });
  try {
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Audio workspace" });
    const form = workspace.locator("form.audio-form");
    await expect.poll(() => audioReads.recognition).toBe(1);
    await expect(
      form.getByRole("button", { name: "Log clip · C" }),
    ).toBeVisible();
    await expect(
      workspace.getByRole("button", { name: /Transcribe speech/ }),
    ).toHaveCount(0);
    await form.getByLabel("Name", { exact: true }).fill("Logged while pending");
    await form.getByLabel("In", { exact: true }).fill("0:02.0");
    await form.getByLabel("Out", { exact: true }).fill("0:04.0");
    await form.getByRole("button", { name: "Log clip · C" }).click();
    await expect(
      workspace.getByText("Audio selection saved.", { exact: true }),
    ).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("content.role");
    await form.getByLabel("Name", { exact: true }).fill("Keep this draft");
    finish();
    await expect(
      workspace.getByRole("region", { name: "Speech transcript" }),
    ).toBeVisible();
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
      "Keep this draft",
    );
    await page.getByRole("button", { name: "← Sources" }).click();
    await page
      .getByRole("button", { name: "Fixture audio", exact: true })
      .click();
    await expect(
      workspace.getByRole("region", { name: "Speech transcript" }),
    ).toBeVisible();
    expect(audioReads.recognition).toBe(1);
  } finally {
    finish();
  }
});

test("moves through the r14 Library rows by keyboard and previews a still", async ({
  page,
}) => {
  await research(page);
  const picture = await readFile(
    new URL(
      "../../docs/design/claude-design/r14/assets/synthetic-frame-rc0152.png",
      import.meta.url,
    ),
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/stills/*/assets/thumbnail`,
    (route) => route.fulfill({ contentType: "image/png", body: picture }),
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const rows = page
    .getByRole("listbox", { name: "Library items, 3 shown" })
    .getByRole("option");
  await expect(rows).toHaveCount(3);
  const still = rows.filter({ hasText: "A retained still" });
  // The still's thumbnail, then its larger preview on hover.
  await expect(still.locator("img")).toHaveCount(1);
  await still.hover();
  await expect(still.locator("img")).toHaveCount(2);
  await page.mouse.move(0, 0);
  await expect(still.locator("img")).toHaveCount(1);

  // One row is in the tab order; arrows, Home and End move it (r14 listKey).
  await expect(rows.first()).toHaveAttribute("tabindex", "0");
  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await expect(rows.nth(1)).toHaveAttribute("tabindex", "0");
  await expect(rows.first()).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("End");
  await expect(still).toBeFocused();
  await expect(still.locator("img")).toHaveCount(2);
  await page.keyboard.press("Home");
  await expect(rows.first()).toBeFocused();
  await expect(still.locator("img")).toHaveCount(1);

  // Enter opens the detail beside the list, and focus stays on the row
  // (r14, docked); closing it returns to the row.
  await page.keyboard.press("Enter");
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  const detail = page.getByRole("region", {
    name: "Library item detail",
  });
  await expect(
    detail.getByRole("heading", { level: 2, name: "Clip", exact: true }),
  ).toBeVisible();
  await expect(rows.first()).toBeFocused();
  await detail.getByRole("button", { name: "Close detail" }).click();
  await expect(rows.first()).toBeFocused();

  // A kept still's picture is named by its kept copy's alt text (r14 D.alt),
  // read from the still's file details, not by its title (RS-DF-17).
  const asset = (width: number, height: number) => ({
    versionId: "v1",
    sha256: "a".repeat(64),
    byteCount: 1024,
    mimeType: "image/png",
    width,
    height,
  });
  const manifestRequests: string[] = [];
  await page.route(
    `**/cloud-api/api/projects/${projectId}/stills/*/assets`,
    (route) => {
      manifestRequests.push(new URL(route.request().url()).pathname);
      return route.fulfill({
        json: {
          assets: {
            original: asset(2400, 1600),
            display: asset(1200, 800),
            thumbnail: asset(320, 213),
          },
          provenance: {
            kind: "file",
            altText: "Fixture photographer's rooftop picture",
            inputSha256: "b".repeat(64),
          },
        },
      });
    },
  );
  await page.route(
    `**/cloud-api/api/projects/${projectId}/stills/*/assets/display`,
    (route) => route.fulfill({ contentType: "image/png", body: picture }),
  );
  await still.click();
  await expect(
    detail.getByRole("img", { name: "Fixture photographer's rooftop picture" }),
  ).toBeVisible();
  expect(manifestRequests).toHaveLength(1);
  expect(manifestRequests[0]).toMatch(/\/stills\/[^/]+\/assets$/u);
});

// The server changes only the source metadata; the item revision is unchanged.
for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`#1030 collaborator rename refreshes Library rows and open detail at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { sources, items } = await research(page);
    const clip = items.find((item) => item.kind === "clip")!;
    const duplicate = LibraryItemSchema.parse({
      ...clip,
      id: id(9301),
      content: { startMs: 2000, endMs: 4000, text: "Another saved excerpt" },
    });
    items.push(duplicate);
    const before = items.map((item) => ({ ...item }));
    const nav = page.getByRole("navigation", { name: "Research", exact: true });
    await nav.locator(LIBRARY_TAB).click();
    const library = page.getByRole("region", { name: "Research library" });
    const list = library.getByRole("listbox", { includeHidden: true });
    const first = list.locator(`[data-row="${clip.id}"]`);
    const second = list.locator(`[data-row="${duplicate.id}"]`);
    await expect(first).toContainText("A fixture video");
    await expect(second).toContainText("A fixture video");
    await first.click();
    const detail = library.getByRole("region", { name: "Library item detail" });
    await expect(detail).toContainText("A fixture video");
    if (viewport.width === 1024) await expect(list).toBeHidden();

    const index = sources.findIndex((source) => source.id === videoId);
    const original = sources[index]!;
    sources[index] = LibrarySourceSchema.parse({
      ...original,
      version: original.version + 1,
      bibliography: {
        ...original.bibliography,
        title: confirmed("Renamed source #1030"),
      },
    });
    await expect(detail).toContainText("Renamed source #1030", {
      timeout: 12_000,
    });
    await expect(detail).not.toContainText("A fixture video");
    await expect(detail).toContainText("A clip excerpt");
    await expect(detail.locator("dl")).toContainText("In0:00.0Out0:02.0");
    await expect(first).toHaveAttribute("aria-selected", "true");
    if (viewport.width === 1024) {
      await detail.getByRole("button", { name: "← Back to Library" }).click();
      await expect(list).toBeVisible();
      await expect(first).toBeFocused();
    }
    for (const row of [first, second]) {
      await expect(row).toContainText("Renamed source #1030");
      await expect(row).not.toContainText("A fixture video");
      await expect(row).toHaveAccessibleName(/From Renamed source #1030/);
    }
    expect(items).toEqual(before);
  });
}

test("#1030 one exact source read per Library refresh for shared rows and detail", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { sources, items } = await research(page);
  const clip = items.find((item) => item.kind === "clip")!;
  items.push(
    LibraryItemSchema.parse({
      ...clip,
      id: id(9302),
      content: { startMs: 2000, endMs: 4000, text: "Second excerpt" },
    }),
  );
  let reads = 0;
  await page.route(
    `**/cloud-api/api/projects/${projectId}/sources/${videoId}`,
    (route) => {
      expect(route.request().method()).toBe("GET");
      reads++;
      return route.fulfill({
        json: sources.find((source) => source.id === videoId),
      });
    },
  );
  await page.clock.install();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const rows = library.getByRole("option");
  const first = rows.filter({ hasText: "A clip excerpt" });
  await expect(first).toContainText("A fixture video");
  await expect(rows.filter({ hasText: "Second excerpt" })).toContainText(
    "A fixture video",
  );
  expect(reads).toBe(1);
  await first.click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  await expect(detail).toContainText("A fixture video");
  expect(reads).toBe(1);
  const index = sources.findIndex((source) => source.id === videoId);
  const original = sources[index]!;
  sources[index] = LibrarySourceSchema.parse({
    ...original,
    version: original.version + 1,
    bibliography: {
      ...original.bibliography,
      title: confirmed("Next source title"),
    },
  });
  await page.clock.fastForward(4_000);
  await expect(detail).toContainText("Next source title");
  await expect(first).toContainText("Next source title");
  expect(reads).toBe(2);
});

test("#1030 source refresh retains transient title, clears refusal and ignores a closed view's late answer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { sources } = await research(page);
  const original = sources.find((source) => source.id === videoId)!;
  const renamed = (title: string) =>
    LibrarySourceSchema.parse({
      ...original,
      version: original.version + 1,
      bibliography: { ...original.bibliography, title: confirmed(title) },
    });
  let mode: "ok" | "temporary" | "refused" | "held" | "fresh" = "ok";
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  let heldRequests = 0;
  await page.route(
    `**/cloud-api/api/projects/${projectId}/sources/${videoId}`,
    async (route) => {
      requests++;
      if (mode === "temporary") return route.fulfill({ status: 503, json: {} });
      if (mode === "refused") return route.fulfill({ status: 403, json: {} });
      if (mode === "held") {
        heldRequests++;
        await held;
        // The client may have canceled this intercepted response.
        await route
          .fulfill({ json: renamed("Obsolete held title") })
          .catch(() => {});
        return;
      }
      return route.fulfill({
        json: mode === "fresh" ? renamed("Current returned title") : original,
      });
    },
  );
  const nav = page.getByRole("navigation", { name: "Research", exact: true });
  await nav.locator(LIBRARY_TAB).click();
  const library = page.getByRole("region", { name: "Research library" });
  const row = library.getByRole("option").filter({ hasText: "A clip excerpt" });
  const other = library
    .getByRole("option")
    .filter({ hasText: "Ambient audio" });
  await expect(row).toContainText("A fixture video");
  await expect(other).toContainText("Fixture audio");
  await row.click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  await expect(detail).toContainText("A fixture video");
  mode = "temporary";
  const before = requests;
  await expect
    .poll(() => requests, { timeout: 12_000 })
    .toBeGreaterThan(before);
  await expect(row).toContainText("A fixture video");
  await expect(detail).toContainText("A fixture video");
  mode = "refused";
  await expect(row).not.toContainText("A fixture video", { timeout: 12_000 });
  await expect(detail).not.toContainText("A fixture video");
  await expect(other).toContainText("Fixture audio");
  mode = "held";
  await expect.poll(() => heldRequests, { timeout: 12_000 }).toBeGreaterThan(0);
  await nav.locator(SOURCES_TAB).click();
  mode = "fresh";
  release();
  await nav.locator(LIBRARY_TAB).click();
  await expect(row).toContainText("Current returned title", {
    timeout: 12_000,
  });
  await expect(library).not.toContainText("Obsolete held title");
});

test("Library sort is global and starts the new order at page one", async ({
  page,
}) => {
  const { items, itemQueries } = await research(page, { countFixture: true });
  // Give the last item a different timestamp; the mocked server orders before paging.
  items[items.length - 1]!.createdAt = "2026-01-01T00:00:00.000Z";
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const sort = library.getByRole("combobox", { name: "Sort", exact: true });
  const rows = library.getByRole("listbox").getByRole("option");
  await expect(rows).toHaveCount(30);
  await library.getByRole("button", { name: "Next" }).click();
  await expect(library.getByText("Page 2", { exact: true })).toBeVisible();
  await sort.selectOption("old");
  await expect(library.getByText("Page 1", { exact: true })).toBeVisible();
  await expect(rows.first()).toHaveAttribute("data-row", items.at(-1)!.id);
  expect(
    itemQueries.some((q) => q.get("sort") === "old" && q.get("offset") === "0"),
  ).toBe(true);
  const ordered = [...items].sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  for (let index = 0; index < 30; index++)
    await expect(rows.nth(index)).toHaveAttribute(
      "data-row",
      ordered[index]!.id,
    );
  await library.getByRole("button", { name: "Next" }).click();
  await expect(rows.first()).toHaveAttribute("data-row", ordered[30]!.id);
  await sort.selectOption("src");
  await expect(library.getByText("Page 1", { exact: true })).toBeVisible();
  await expect(library.locator('[data-f="shown"]')).toHaveText(
    `All ${items.length} items`,
  );
  expect(
    itemQueries.some((q) => q.get("sort") === "src" && q.get("offset") === "0"),
  ).toBe(true);
});

// Use the same mutable collection for the real paginated and snapshot routes.
// Seed exact page boundaries without relying on the other count fixtures.
function seedEmptyPageClips(items: LibraryItem[], matching: number, other = 0) {
  const clips = items
    .filter((item) => item.kind === "clip")
    .slice(0, matching + other);
  expect(clips).toHaveLength(matching + other);
  const rows = clips.map((item, index) => ({
    ...item,
    content: {
      ...item.content,
      text: index < matching ? "First cohort" : "Second cohort",
    },
  }));
  items.splice(0, items.length, ...rows);
  return rows;
}

async function openEmptyPageLibrary(page: Page) {
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const rows = library.getByRole("listbox").getByRole("option");
  const next = library.getByRole("button", { name: "Next", exact: true });
  return { library, rows, next };
}

test("#1032 Library empty page: teammate deletion recovers but a healthy page stays", async ({
  page,
}) => {
  const { items, itemQueries, libraryVisits } = await research(page, {
    countFixture: true,
  });
  const seeded = seedEmptyPageClips(items, libraryPageSize + 2);
  const { library, rows, next } = await openEmptyPageLibrary(page);
  await expect(rows).toHaveCount(libraryPageSize);
  await next.click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute(
    "data-row",
    seeded[libraryPageSize]!.id,
  );
  items.pop();
  await expect(rows).toHaveCount(1, { timeout: 12_000 });
  await expect(library.getByText("Page 2", { exact: true })).toBeVisible();
  await expect(rows.first()).toHaveAttribute(
    "data-row",
    seeded[libraryPageSize]!.id,
  );
  items.pop();
  await expect(rows).toHaveCount(libraryPageSize, { timeout: 12_000 });
  await expect(library.getByText("Page 1", { exact: true })).toBeVisible();
  expect(
    await rows.evaluateAll((elements) =>
      elements.map((row) => row.getAttribute("data-row")),
    ),
  ).toEqual(seeded.slice(0, libraryPageSize).map((item) => item.id));
  await expect(
    library.getByText("No logged items match this view."),
  ).toHaveCount(0);
  expect(
    itemQueries.some((q) => q.get("offset") === String(libraryPageSize)),
  ).toBe(true);
  expect(itemQueries.at(-1)?.get("offset")).toBe("0");
  expect(libraryVisits.count).toBe(1);
});

test("#1032 Library empty page: own Hide preserves receipt, Undo and focus", async ({
  page,
}) => {
  const { items, libraryVisits } = await research(page, { countFixture: true });
  const seeded = seedEmptyPageClips(items, libraryPageSize + 1);
  const last = seeded.at(-1)!;
  const { library, rows, next } = await openEmptyPageLibrary(page);
  await expect(rows).toHaveCount(libraryPageSize);
  await next.click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-row", last.id);
  await rows.first().click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  const writes: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().endsWith(`/items/${last.id}/hidden`)
    )
      writes.push(request.postDataJSON());
  });
  await detail.locator('[data-f="item-menu"]').click();
  await detail.getByRole("menuitem", { name: /^Hide/ }).click();
  await expect(detail).toHaveCount(0);
  await expect(rows).toHaveCount(libraryPageSize, { timeout: 12_000 });
  await expect(library.getByText("Page 1", { exact: true })).toBeVisible();
  await expect(library.locator('[data-f="shown"]')).toHaveText(
    `All ${libraryPageSize} items`,
  );
  const undo = library.locator('[data-f="lib-undo"]');
  await expect(undo).toBeFocused();
  await expect(library.locator('[data-f="libnote"]')).toHaveText(
    "Clip hidden from Library and Authoring pickers.Undo",
  );
  expect(items.find((item) => item.id === last.id)?.hidden).toBe(true);
  expect(writes).toEqual([{ hidden: true, includeHideReceipt: true }]);
  await undo.press("Enter");
  await expect(library.locator('[data-f="libnote"]')).toHaveCount(0);
  await expect(library.locator('[data-f="shown"]')).toHaveText(
    `All ${libraryPageSize + 1} items`,
  );
  await expect(library.getByText("Page 2", { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-row", last.id);
  await expect(rows.first()).toBeFocused();
  expect(writes).toEqual([
    { hidden: true, includeHideReceipt: true },
    { hidden: false, includeHideReceipt: true, undoHideId: itemHideId },
  ]);
  expect(items).toHaveLength(libraryPageSize + 1);
  expect(libraryVisits.count).toBe(1);
});

for (const remaining of [libraryPageSize + 1, libraryPageSize - 1, 0]) {
  test(`#1032 Library empty page: filtered deep collapse to ${remaining} matches`, async ({
    page,
  }) => {
    const { items, itemQueries, libraryVisits } = await research(page, {
      countFixture: true,
    });
    const matching = 2 * libraryPageSize + 1;
    const seeded = seedEmptyPageClips(items, matching, libraryPageSize + 1);
    const { library, rows, next } = await openEmptyPageLibrary(page);
    const search = library.getByRole("searchbox", { name: "Search Library" });
    const sort = library.getByRole("combobox", { name: "Sort", exact: true });
    const kind = library.getByRole("combobox", { name: "Kind", exact: true });
    await search.fill("first cohort");
    await sort.selectOption("old");
    await kind.selectOption("clip");
    await expect(library.locator('[data-f="shown"]')).toHaveText(
      `Showing ${matching} of ${seeded.length} items`,
    );
    const ordered = seeded
      .slice(0, matching)
      .sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
    await next.click();
    await expect(rows.first()).toHaveAttribute(
      "data-row",
      ordered[libraryPageSize]!.id,
    );
    await next.click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-row", ordered.at(-1)!.id);
    const removed = new Set(ordered.slice(remaining).map((item) => item.id));
    const before = itemQueries.length;
    items.splice(
      0,
      items.length,
      ...items.filter((item) => !removed.has(item.id)),
    );
    const offset =
      Math.max(0, Math.ceil(remaining / libraryPageSize) - 1) * libraryPageSize;
    const expected = ordered.slice(offset, remaining);
    // Wait for the corrected offset, including the zero-match case where
    // an empty interim page alone would not prove navigation.
    await expect
      .poll(
        () =>
          itemQueries
            .slice(before)
            .some(
              (q) =>
                q.get("offset") === String(offset) &&
                q.get("q") === "first cohort",
            ),
        { timeout: 12_000 },
      )
      .toBe(true);
    if (remaining >= libraryPageSize)
      await expect(
        library.getByText(`Page ${offset / libraryPageSize + 1}`, {
          exact: true,
        }),
      ).toBeVisible();
    else
      await expect(
        library.getByRole("button", { name: "Previous", exact: true }),
      ).toHaveCount(0);
    if (expected.length)
      await expect(rows.first()).toHaveAttribute("data-row", expected[0]!.id, {
        timeout: 12_000,
      });
    await expect(rows).toHaveCount(expected.length, { timeout: 12_000 });
    expect(
      await rows.evaluateAll((elements) =>
        elements.map((row) => row.getAttribute("data-row")),
      ),
    ).toEqual(expected.map((item) => item.id));
    await expect(search).toHaveValue("first cohort");
    await expect(sort).toHaveValue("old");
    await expect(kind).toHaveValue("clip");
    await expect(
      library.getByRole("button", { name: "Remove kind filter" }),
    ).toBeVisible();
    await expect(library.locator('[data-f="shown"]')).toHaveText(
      `Showing ${remaining} of ${items.length} items`,
    );
    await expect(
      library.getByText("No logged items match this view."),
    ).toHaveCount(remaining ? 0 : 1);
    const recovered = itemQueries
      .slice(before)
      .filter((q) => q.get("offset") !== String(2 * libraryPageSize));
    expect(recovered.length).toBeGreaterThan(0);
    expect(
      recovered.every(
        (q) =>
          q.get("offset") === String(offset) &&
          q.get("q") === "first cohort" &&
          q.get("kind") === "clip" &&
          q.get("sort") === "old" &&
          q.get("hidden") === "exclude",
      ),
    ).toBe(true);
    expect(libraryVisits.count).toBe(1);
  });
}

test("#1032 Library empty page: canceled snapshot cannot move a different search", async ({
  page,
}) => {
  const { items, itemQueries } = await research(page, { countFixture: true });
  const seeded = seedEmptyPageClips(
    items,
    libraryPageSize + 1,
    libraryPageSize + 1,
  );
  const { library, rows, next } = await openEmptyPageLibrary(page);
  const search = library.getByRole("searchbox", { name: "Search Library" });
  await search.fill("first cohort");
  await expect(library.locator('[data-f="shown"]')).toHaveText(
    `Showing ${libraryPageSize + 1} of ${seeded.length} items`,
  );
  await next.click();
  await expect(rows.first()).toHaveAttribute(
    "data-row",
    seeded[libraryPageSize]!.id,
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  let finished = false;
  // The ordinary matching snapshot omits default sort; the exceptional
  // snapshot preserves it. Hold only the latter, not the new search.
  await page.route(
    `**/cloud-api/api/projects/${projectId}/items/snapshot?**`,
    async (route) => {
      const q = new URL(route.request().url()).searchParams;
      if (q.get("q") !== "first cohort" || q.get("sort") !== "new")
        return route.fallback();
      started = true;
      await held;
      try {
        await route.fulfill({
          json: itemSnapshotRows(seeded.slice(0, libraryPageSize)),
        });
      } finally {
        finished = true;
      }
    },
  );
  try {
    items.splice(libraryPageSize, 1);
    await expect.poll(() => started, { timeout: 12_000 }).toBe(true);
    await search.fill("second cohort");
    await expect(rows).toHaveCount(libraryPageSize);
    await expect(rows.first()).toHaveAttribute(
      "data-row",
      seeded[libraryPageSize + 1]!.id,
    );
    await next.click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-row", seeded.at(-1)!.id);
    const before = itemQueries.length;
    release();
    await expect.poll(() => finished).toBe(true);
    // Observe another ordinary refresh of the new page after releasing the
    // old response, rather than relying on a fixed delay.
    await expect
      .poll(
        () =>
          itemQueries
            .slice(before)
            .some(
              (q) =>
                q.get("q") === "second cohort" &&
                q.get("offset") === String(libraryPageSize),
            ),
        { timeout: 12_000 },
      )
      .toBe(true);
    await expect(library.getByText("Page 2", { exact: true })).toBeVisible();
    await expect(rows.first()).toHaveAttribute("data-row", seeded.at(-1)!.id);
    await expect(search).toHaveValue("second cohort");
  } finally {
    release();
  }
});

test("Library New uses the previous visit cutoff and does not advance on filtering", async ({
  page,
}) => {
  const { items, libraryVisits, itemQueries } = await research(page, {
    reader: true,
  });
  const nav = page.getByRole("navigation", { name: "Research", exact: true });
  await nav.locator(LIBRARY_TAB).click();
  const library = page.getByRole("region", { name: "Research library" });
  const fresh = library
    .getByRole("group", { name: "Show" })
    .getByRole("button", { name: "New", exact: true });
  const rows = library.getByRole("listbox").getByRole("option");
  await expect(rows).toHaveCount(3);
  await expect.poll(() => libraryVisits.count).toBe(1);
  await fresh.click();
  await expect(rows).toHaveCount(0);
  await nav.locator(SOURCES_TAB).click();
  items[0]!.updatedAt = "2026-11-25T12:02:00.000Z";
  items[0]!.version = 2;
  // Own untouched item should not be counted as unread.
  items[1]!.updatedAt = "2026-11-25T12:02:00.000Z";
  libraryVisits.now = "2026-11-25T12:03:00.000Z";
  await nav.locator(LIBRARY_TAB).click();
  await expect(rows).toHaveCount(3);
  await expect.poll(() => libraryVisits.count).toBe(2);
  await fresh.click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-row", items[0]!.id);
  await expect(library.locator('[data-f="shown"]')).toHaveText(
    "Showing 1 of 3 items",
  );
  expect(
    itemQueries.some(
      (query) => query.get("updatedSince") === "2026-11-25T12:01:00.000Z",
    ),
  ).toBe(true);
  await fresh.click();
  await expect(rows).toHaveCount(3);
  await fresh.click();
  await expect(rows).toHaveCount(1);
  expect(libraryVisits.count).toBe(2);
  await nav.locator(SOURCES_TAB).click();
  libraryVisits.now = "2026-11-25T12:04:00.000Z";
  await nav.locator(LIBRARY_TAB).click();
  await expect(rows).toHaveCount(3);
  await expect.poll(() => libraryVisits.count).toBe(3);
  await fresh.click();
  await expect(rows).toHaveCount(0);
});

test("filters Library from the r14 toolbar: Show, Kind, Search, chips and Show all (RS-DF-19b)", async ({
  page,
}) => {
  await research(page);
  const itemQueries: URLSearchParams[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/items")) itemQueries.push(url.searchParams);
  });
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const show = library.getByRole("group", { name: "Show" });
  const all = show.getByRole("button", { name: "All", exact: true });
  const mine = show.getByRole("button", { name: "Mine", exact: true });
  const fresh = show.getByRole("button", { name: "New", exact: true });
  const kind = library.getByRole("combobox", { name: "Kind", exact: true });
  const sort = library.getByRole("combobox", { name: "Sort", exact: true });
  const search = library.getByRole("searchbox", { name: "Search Library" });
  const shown = library.locator('[data-f="shown"]');
  const rows = library.getByRole("listbox").getByRole("option");
  const showAll = library.getByRole("button", { name: "Show all" });
  const tooltip = page.getByRole("tooltip");

  // The default view: every item, All pressed, no chips.
  await expect(rows).toHaveCount(3);
  await expect(shown).toHaveText("All 3 items");
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(showAll).toHaveCount(0);

  // Kind narrows the list; its chip clears it and returns focus to Search.
  await kind.selectOption("still");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("A retained still");
  await expect(shown).toHaveText("Showing 1 of 3 items");
  await expect(all).toHaveAttribute("aria-pressed", "false");
  const kindChip = library.getByRole("button", { name: "Remove kind filter" });
  await expect(kindChip).toHaveText("Kind: Stills ×");
  await kindChip.click();
  await expect(rows).toHaveCount(3);
  await expect(shown).toHaveText("All 3 items");
  await expect(kindChip).toHaveCount(0);
  await expect(search).toBeFocused();

  // Search narrows the list and the count line follows.
  await search.fill("ambient");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Ambient audio");
  await expect(shown).toHaveText("Showing 1 of 3 items");
  expect(itemQueries.some((query) => query.get("q") === "ambient")).toBe(true);
  const searchChip = library.getByRole("button", { name: "Clear search" });
  await expect(searchChip).toHaveText("\u201Cambient\u201D ×");
  await searchChip.click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(shown).toHaveText("All 3 items");

  // Today's Topic filter keeps working, with a chip like the design's.
  await library
    .getByRole("combobox", { name: "Topic", exact: true })
    .selectOption("Evidence");
  await expect(
    library.getByRole("button", { name: "Remove topic filter" }),
  ).toHaveText("Topic: Evidence ×");
  await expect(shown).toHaveText("Showing 3 of 3 items");
  expect(itemQueries.some((query) => query.get("topic") === "Evidence")).toBe(
    true,
  );
  // Show all is the default view again, and Search takes focus.
  await showAll.click();
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(
    library.getByRole("combobox", { name: "Topic", exact: true }),
  ).toHaveValue("");
  await expect(shown).toHaveText("All 3 items");
  await expect(search).toBeFocused();

  // The first visit has no unread history; New is live and shows the normal empty state.
  await expect(tooltip).toHaveCount(0);
  await expect(fresh).not.toHaveAttribute("aria-disabled", "true");
  await fresh.click();
  await expect(fresh).toHaveAttribute("aria-pressed", "true");
  await expect(shown).toHaveText("Showing 0 of 3 items");
  await expect(rows).toHaveCount(0);
  await expect(
    library.getByText("No logged items match this view."),
  ).toBeVisible();
  await all.click();
  await expect(rows).toHaveCount(3);
  // Mine still needs a signed-in identity in the development credential fixture.
  await mine.focus();
  await expect(tooltip).toHaveText("Sign in to filter by your own items.");
  await expect(mine).toHaveAttribute("aria-disabled", "true");
  await mine.press("Enter");
  await expect(mine).toHaveAttribute("aria-pressed", "false");
  await expect(shown).toHaveText("All 3 items");
  await sort.focus();
  await expect(sort).not.toHaveAttribute("aria-disabled", "true");
  await sort.selectOption("src");
  await expect(sort).toHaveValue("src");
  await expect(rows.first()).toContainText("A clip excerpt");
  expect(
    itemQueries.some(
      (query) => query.get("sort") === "src" && query.get("offset") === "0",
    ),
  ).toBe(true);
  await sort.selectOption("old");
  await expect(sort).toHaveValue("old");
  await expect(rows).toHaveCount(3);
  expect(itemQueries.some((query) => query.get("sort") === "old")).toBe(true);
  await sort.selectOption("new");
  await expect(sort).toHaveValue("new");
  await search.focus();
  await expect(tooltip).toHaveCount(0);

  // Focus moves through the toolbar in reading order, then to the list.
  await all.focus();
  for (const next of [fresh, mine, kind, sort, search])
    await page.keyboard.press("Tab").then(() => expect(next).toBeFocused());
  await page.keyboard.press("Tab");
  await expect(
    library.getByRole("combobox", { name: "Topic", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    library.getByRole("combobox", { name: "Export status", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    library.getByRole("combobox", { name: "Logger", exact: true }),
  ).toBeFocused();
  // Text size shares this row since #812.
  await page.keyboard.press("Tab");
  await expect(
    library.getByRole("combobox", { name: "Text size", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(rows.first()).toBeFocused();
});

/** A local stand-in for the YouTube player API (no network in tests). */
const youtubeApiStub = `window.__veraSeekCalls=[];
  window.YT={PlayerState:{ENDED:0,PLAYING:1,PAUSED:2},Player:class{
    constructor(element,options){this.options=options;this.time=0;this.volume=100;this.muted=false;
      window.__veraPlayers=(window.__veraPlayers||[]).concat(this);
      setTimeout(()=>options.events.onReady(),0)}
    cueVideoById(){}
    loadVideoById(options){this.time=options.startSeconds}
    destroy(){}
    getCurrentTime(){return this.time}
    getDuration(){return 600}
    playVideo(){this.options.events.onStateChange({data:1})}
    pauseVideo(){this.options.events.onStateChange({data:2})}
    seekTo(seconds){this.time=seconds;window.__veraSeekCalls.push(seconds)}
    setVolume(volume){this.volume=volume}
    mute(){this.muted=true}
    unMute(){this.muted=false}
  }};window.onYouTubeIframeAPIReady?.();`;

const delayedYouTubeApiStub = `window.__veraSeekCalls=[];window.__veraPlayCalls=0;window.__veraEarlyCommands=[];
  window.YT={PlayerState:{ENDED:0,PLAYING:1,PAUSED:2},Player:class{
    constructor(element,options){this.options=options;this.time=0;this.ready=false;
      this.videoId=options.videoId;window.__veraPlayers=(window.__veraPlayers||[]).concat(this)}
    becomeReady(){this.ready=true;this.options.events.onReady()}
    fail(){this.options.events.onError({data:100})}
    cueVideoById(){} destroy(){} getCurrentTime(){return this.time} getDuration(){return 600}
    playVideo(){if(!this.ready)window.__veraEarlyCommands.push("play");window.__veraPlayCalls++;this.options.events.onStateChange({data:1})}
    pauseVideo(){this.options.events.onStateChange({data:2})}
    seekTo(seconds){if(!this.ready)window.__veraEarlyCommands.push("seek");this.time=seconds;window.__veraSeekCalls.push(seconds)}
    setVolume(){} mute(){} unMute(){}
  }};window.onYouTubeIframeAPIReady?.();`;

test("hides a Library item from the ⋯ menu, undoes it, shows hidden items and unhides (RS-DF-19d)", async ({
  page,
}) => {
  await research(page);
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const rows = library.getByRole("listbox").getByRole("option");
  await expect(rows).toHaveCount(3);
  await expect(library.getByText("All 3 items", { exact: true })).toBeVisible();
  // No hidden items yet: no Show hidden.
  await expect(library.locator('[data-f="lib-showhidden"]')).toHaveCount(0);
  // The source title arrives after the rows; the label compared below has it.
  await expect(rows.first()).toHaveAttribute("aria-label", /\. From [^.]/);
  const text = await rows.first().getAttribute("aria-label");
  await rows.first().click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  const more = detail.locator('[data-f="item-menu"]');
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  const menu = detail.getByRole("menu");
  const hide = menu.getByRole("menuitem", { name: /^Hide/ });
  await expect(hide).toBeFocused();
  await expect(hide).toHaveText("HideFrom Library and Authoring pickers");
  await page.keyboard.press("ArrowDown");
  const remove = menu.getByRole("menuitem", { name: /^Delete/ });
  await expect(remove).toBeFocused();
  // Every kind can be deleted (#1058).
  await expect(remove).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();
  await more.click();
  await expect(hide).toBeFocused();
  await page.keyboard.press("Enter");

  // Hidden: the detail closes, Undo takes focus, the counts follow.
  await expect(detail).toHaveCount(0);
  const note = library.locator('[data-f="libnote"]');
  await expect(note).toHaveText(
    /^(Clip|Quote|Still|Audio) hidden from Library and Authoring pickers\.Undo$/,
  );
  await expect(library.locator('[data-f="lib-undo"]')).toBeFocused();
  await expect(rows).toHaveCount(2);
  await expect(library.getByText("All 2 items", { exact: true })).toBeVisible();
  await expect(
    library.getByRole("button", { name: "Show hidden (1)" }),
  ).toHaveAttribute("aria-pressed", "false");
  const undoRequest = page.waitForRequest(
    (request) =>
      request.method() === "PUT" && request.url().endsWith("/hidden"),
  );
  await page.keyboard.press("Enter");
  expect((await undoRequest).postDataJSON()).toEqual({
    hidden: false,
    includeHideReceipt: true,
    undoHideId: itemHideId,
  });
  await expect(rows).toHaveCount(3);
  await expect(note).toHaveCount(0);
  await expect(rows.first()).toBeFocused();
  await expect(rows.first()).toHaveAttribute("aria-label", text ?? "");
  await expect(library.locator('[data-f="lib-showhidden"]')).toHaveCount(0);

  // Hide again, then Show hidden lists only it, tagged Hidden.
  await rows.first().click();
  await more.click();
  await page.keyboard.press("Enter");
  await library.getByRole("button", { name: "Show hidden (1)" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Hidden");
  await expect(
    library.getByText("1 hidden item", { exact: true }),
  ).toBeVisible();
  await expect(
    library.getByRole("button", { name: "← Back to Library" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    library.getByRole("button", { name: "Leave hidden items" }),
  ).toBeVisible();
  await expect(note).toHaveCount(0);
  await rows.first().click();
  await expect(detail.locator('[data-f="hiditemnote"]')).toHaveText(
    "Hidden from the default Library view and from Authoring pickers.Unhide",
  );
  await detail.locator('[data-f="unhide"]').click();
  // The last hidden item is back: Show hidden ends, focus goes to Search.
  await expect(note).toHaveText(
    /^(Clip|Quote|Still|Audio) is back in Library\.$/,
  );
  await expect(rows).toHaveCount(3);
  await expect(library.locator('[data-f="lib-showhidden"]')).toHaveCount(0);
  await expect(library.locator('[data-f="search"]')).toBeFocused();
});

for (const compact of [false, true]) {
  test(`Research #1031 delayed Library Hide preserves the next item and focus (${compact ? "compact" : "docked"})`, async ({
    page,
  }) => {
    await page.setViewportSize(
      compact ? { width: 1024, height: 768 } : { width: 1440, height: 900 },
    );
    const { items } = await research(page);
    const a = items[2]!;
    const b = items[1]!;
    const path = `**/cloud-api/api/projects/${projectId}/items/${a.id}/hidden`;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const writes: unknown[] = [];
    await page.route(path, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON();
      writes.push(body);
      if (body.hidden === true) {
        entered();
        await held;
      }
      return route.fallback();
    });
    try {
      await page
        .getByRole("navigation", { name: "Research", exact: true })
        .locator(LIBRARY_TAB)
        .click();
      const library = page.getByRole("region", { name: "Research library" });
      const list = library.getByRole("listbox", { includeHidden: true });
      const rows = list.getByRole("option", { includeHidden: true });
      const rowA = rows.and(page.locator(`[data-row="${a.id}"]`));
      const rowB = rows.and(page.locator(`[data-row="${b.id}"]`));
      const detail = library.getByRole("region", {
        name: "Library item detail",
      });
      const more = detail.locator('[data-f="item-menu"]');
      await expect(rows).toHaveCount(3);
      await rowA.click();
      await expect(detail).toBeVisible();
      await more.click();
      await detail.getByRole("menuitem", { name: /^Hide/ }).click();
      await started;
      await expect(rowA).toBeAttached(); // still held, not applied
      if (compact) {
        await expect(list).toBeHidden();
        await detail.getByRole("button", { name: "‹ Previous" }).click();
      } else {
        await expect(rowA).toBeVisible();
        await rowB.click();
      }
      await expect(rowB).toHaveAttribute("aria-selected", "true");
      await expect(detail).toContainText("Ambient audio");
      await more.focus();
      await expect(more).toBeFocused();

      release();
      const undo = library.locator('[data-f="lib-undo"]');
      await expect(undo).toBeVisible();
      await expect(rowA).toHaveCount(0);
      await expect(rows).toHaveCount(2);
      await expect(rowB).toHaveAttribute("aria-selected", "true");
      await expect(detail).toContainText("Ambient audio");
      await expect(more).toBeFocused();
      await expect(undo).not.toBeFocused();
      expect(writes).toEqual([{ hidden: true, includeHideReceipt: true }]);

      if (compact) {
        await detail.getByRole("button", { name: "← Back to Library" }).click();
        await expect(list).toBeVisible();
      }
      await undo.click();
      await expect(rowA).toBeVisible();
      await expect(rows).toHaveCount(3);
      await expect(undo).toHaveCount(0);
      await expect(rowA).toBeFocused();
      expect(writes).toEqual([
        { hidden: true, includeHideReceipt: true },
        { hidden: false, includeHideReceipt: true, undoHideId: itemHideId },
      ]);
    } finally {
      release();
    }
  });
}

test("Research #1031 hiding an off-page notification clip closes it and focuses Undo", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { items } = await research(page, { desktop: true, countFixture: true });
  const clip = LibraryItemSchema.parse({
    ...items[0]!,
    id: id(2300),
    content: { startMs: 1000, endMs: 2000, text: "Off-page notification clip" },
  });
  items.push(clip);
  await page.evaluate(
    (target) => {
      const notify = Reflect.get(window, "desktopCatalogNotify");
      if (typeof notify !== "function")
        throw new Error("Notification listener not installed.");
      notify(target);
    },
    {
      kind: "logged_export",
      projectId,
      clipId: clip.id,
      requestId: id(2301),
    },
  );
  const library = page.getByRole("region", { name: "Research library" });
  const rows = library.getByRole("listbox").getByRole("option");
  const detail = library.getByRole("region", { name: "Library item detail" });
  await expect(rows).toHaveCount(libraryPageSize);
  await expect(rows.and(page.locator(`[data-row="${clip.id}"]`))).toHaveCount(
    0,
  );
  await expect(detail).toContainText("Off-page notification clip");
  await expect(
    library.getByText("Opened the exact export notification clip."),
  ).toBeVisible();
  await detail.locator('[data-f="item-menu"]').click();
  const hideRequest = page.waitForRequest(
    (request) =>
      request.method() === "PUT" &&
      request.url().endsWith(`/items/${clip.id}/hidden`),
  );
  await detail.getByRole("menuitem", { name: /^Hide/ }).click();
  expect((await hideRequest).postDataJSON()).toEqual({
    hidden: true,
    includeHideReceipt: true,
  });
  const undo = library.locator('[data-f="lib-undo"]');
  await expect(undo).toBeFocused();
  await expect(detail).toHaveCount(0);
  await expect(
    library.getByText("Opened the exact export notification clip."),
  ).toHaveCount(0);
  const undoRequest = page.waitForRequest(
    (request) =>
      request.method() === "PUT" &&
      request.url().endsWith(`/items/${clip.id}/hidden`),
  );
  await undo.press("Enter");
  expect((await undoRequest).postDataJSON()).toEqual({
    hidden: false,
    includeHideReceipt: true,
    undoHideId: itemHideId,
  });
  await expect(undo).toHaveCount(0);
  await expect(detail).toHaveCount(0);
  await expect.poll(() => clip.hidden).toBe(false);
});

test("the Library item menu closes on a press or a Tab outside it (#793)", async ({
  page,
}) => {
  await research(page);
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  await library.getByRole("listbox").getByRole("option").first().click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  const more = detail.locator('[data-f="item-menu"]');
  const menu = detail.getByRole("menu");
  await more.click();
  await expect(menu.getByRole("menuitem", { name: /^Hide/ })).toBeFocused();
  await library.getByText("All 3 items", { exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");
  // The menu's own button still closes it rather than opening it again.
  await more.click();
  await expect(menu).toBeVisible();
  await more.click();
  await expect(menu).toHaveCount(0);
  await more.click();
  await menu.getByRole("menuitem", { name: /^Delete/ }).focus();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  // Focus goes where Tab took it, not back to the menu's button.
  await expect(more).not.toBeFocused();
  await expect(detail).toBeVisible();
});

test("RS-DF-24 quote Delete confirms the exact version, preserves conflicts, and refreshes Library", async ({
  page,
}) => {
  const { items } = await research(page);
  const retainedIds = items.map((item) => item.id);
  const quote = LibraryItemSchema.parse({
    ...items[0]!,
    id: id(6131),
    sourceId: articleId,
    kind: "quote",
    version: 7,
    content: { text: "Delete only this fixture quote" },
  });
  items.push(quote);
  const writes: unknown[] = [];
  let conflict = true;
  await page.route(
    `**/cloud-api/api/projects/${projectId}/items/${quote.id}`,
    async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      writes.push(route.request().postDataJSON());
      if (conflict)
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: "conflict",
              message: "The saved quote has changed.",
              retryable: false,
            },
          },
        });
      items.splice(
        items.findIndex((item) => item.id === quote.id),
        1,
      );
      return route.fulfill({ status: 204 });
    },
  );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  // Filter selects also contain options; count only the Library item rows.
  const rows = library.getByRole("listbox").getByRole("option");
  const row = rows.filter({ hasText: "Delete only this fixture quote" });
  await expect(rows).toHaveCount(4);
  await row.click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  const remove = detail.getByRole("menuitem", { name: /^Delete/ });
  async function clickDelete(accept: boolean) {
    await detail.locator('[data-f="item-menu"]').click();
    await expect(remove).toBeEnabled();
    page.once("dialog", (dialog) =>
      accept ? dialog.accept() : dialog.dismiss(),
    );
    await remove.click();
  }
  await clickDelete(false);
  await expect(row).toBeVisible();
  expect(writes).toEqual([]);
  await clickDelete(true);
  await expect(library.getByText("The saved quote has changed.")).toBeVisible();
  await expect(row).toBeVisible();
  expect(writes).toEqual([{ expectedVersion: 7 }]);
  conflict = false;
  await clickDelete(true);
  await expect(row).toHaveCount(0);
  await expect(detail).toHaveCount(0);
  await expect(library.getByText("Quote deleted from Library.")).toBeVisible();
  await expect(rows).toHaveCount(3);
  for (const retainedId of retainedIds) {
    await expect(
      rows.and(page.locator(`[data-row="${retainedId}"]`)),
    ).toBeVisible();
  }
  expect(writes).toEqual([{ expectedVersion: 7 }, { expectedVersion: 7 }]);
});

test("Delete asks first for every kind, and offers Hide when an item is kept (#1058)", async ({
  page,
}) => {
  const { items } = await research(page);
  const base = { ...items[0]!, sourceId: articleId, version: 3 };
  const added = [
    { kind: "clip", content: { startMs: 0, endMs: 1_000, title: "Used clip" } },
    { kind: "still", content: { title: "Unused still" } },
    {
      kind: "audio",
      content: { startMs: 0, endMs: 1_000, title: "Unchecked audio" },
    },
  ].map((item, index) =>
    LibraryItemSchema.parse({ ...base, ...item, id: id(6141 + index) }),
  );
  items.push(...added);
  const kept = [
    { code: "library_item_in_use", status: 409 },
    undefined,
    { code: "library_item_use_unknown", status: 503 },
  ];
  const writes: unknown[] = [];
  for (const [index, item] of added.entries())
    await page.route(
      `**/cloud-api/api/projects/${projectId}/items/${item.id}`,
      async (route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        writes.push([item.kind, route.request().postDataJSON()]);
        const refusal = kept[index];
        if (refusal)
          return route.fulfill({
            status: refusal.status,
            json: {
              error: { code: refusal.code, message: "Kept", retryable: false },
            },
          });
        items.splice(items.indexOf(item), 1);
        return route.fulfill({ status: 204 });
      },
    );
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const row = (index: number) =>
    library.locator(`[data-row="${added[index]!.id}"]`);
  const detail = library.getByRole("region", { name: "Library item detail" });
  const note = library.locator('[data-f="libnote"]');
  const asked: string[] = [];
  let answers: boolean[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    return answers.shift() ? dialog.accept() : dialog.dismiss();
  });
  async function clickDelete(index: number, ...next: boolean[]) {
    answers = next;
    await row(index).click();
    await detail.locator('[data-f="item-menu"]').click();
    await detail.getByRole("menuitem", { name: /^Delete/ }).click();
    await expect.poll(() => answers.length).toBe(0);
  }

  // Unused: asked once, then gone, also after a reload of the list.
  await clickDelete(1, true);
  await expect(note).toContainText("Still deleted from Library.");
  await expect(row(1)).toHaveCount(0);
  await expect(row(0)).toBeVisible();
  // Not checked: kept, and Hide may be declined.
  await clickDelete(2, true, false);
  await expect(note).toContainText("VERA couldn’t check whether a script uses");
  await expect(row(2)).toBeVisible();
  // Used: kept, and the offered Hide works.
  await clickDelete(0, true, true);
  await expect(note).toContainText(
    "Clip hidden from Library and Authoring pickers.",
  );
  await expect(row(0)).toHaveCount(0);
  await expect(
    library.getByRole("button", { name: "Show hidden (1)" }),
  ).toBeVisible();
  expect(asked.map((text) => text.split(/[?.]/u)[0])).toEqual([
    "Delete this still",
    "Delete this audio item",
    "VERA couldn’t check whether a script uses this audio item, so it wasn’t deleted",
    "Delete this clip",
    "A script uses this clip, so it can’t be deleted",
  ]);
  expect(writes).toEqual([
    ["still", { expectedVersion: 3 }],
    ["audio", { expectedVersion: 3 }],
    ["clip", { expectedVersion: 3 }],
  ]);
});

test("a viewer can show hidden items but not hide or unhide them (RS-DF-19d)", async ({
  page,
}) => {
  const { items } = await research(page, { role: "viewer" });
  const [hidden] = items;
  if (!hidden) throw new Error("Missing fixture item");
  hidden.hidden = true;
  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  const rows = library.getByRole("listbox").getByRole("option");
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  const detail = library.getByRole("region", { name: "Library item detail" });
  const more = detail.locator('[data-f="item-menu"]');
  await more.focus();
  await expect(library.getByRole("tooltip")).toHaveText(
    "Read-only — you cannot change Library items in this project.",
  );
  // The whole reason can be read, beside the window's right edge too (#793).
  await expect(library.getByRole("tooltip")).toBeInViewport({ ratio: 1 });
  await expect(more).toHaveAttribute("aria-disabled", "true");
  await more.press("Enter");
  await expect(detail.getByRole("menu")).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await library.getByRole("button", { name: "Show hidden (1)" }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expect(detail.locator('[data-f="hiditemnote"]')).toBeVisible();
  await expect(detail.locator('[data-f="unhide"]')).toBeHidden();
});

// This regression runs with ordinary enforced CSP. The two synthetic
// script responses exercise the browser's actual parent-document CSP.
test("Research #489 hosted YouTube CSP permits only required scripts", async ({
  page,
  baseURL,
}, testInfo) => {
  if (!baseURL) throw new Error("The hosted CSP regression needs a baseURL.");
  const appOrigin = new URL(baseURL).origin;
  const bootstrap = "https://www.youtube.com/iframe_api";
  const widget = "https://www.youtube.com/vera-test-widget.js";
  const denied = "https://not-allowed.invalid/vera-csp-test.js";
  let bootstrapHits = 0;
  let widgetHits = 0;
  let deniedHits = 0;
  let documentCsp: string | null | undefined;
  page.on("response", (response) => {
    if (
      response.request().isNavigationRequest() &&
      response.frame() === page.mainFrame() &&
      new URL(response.url()).origin === appOrigin
    ) {
      documentCsp = response.headers()["content-security-policy"] ?? null;
    }
  });
  // No external provider traffic. The later exact URL routes take precedence.
  await page.route(/^https?:\/\//u, async (route) => {
    const url = new URL(route.request().url());
    // The synthetic research() route handles cloud-api requests. Refuse
    // any fallthrough to either real loopback service, even on the app origin.
    if (
      url.origin === appOrigin &&
      !/^\/(?:cloud-api|local-agent)(?:\/|$)/u.test(url.pathname)
    )
      await route.fallback();
    else await route.abort();
  });
  await page.route(bootstrap, (route) => {
    bootstrapHits++;
    return route.fulfill({
      contentType: "application/javascript",
      body:
        "const s=document.createElement('script');s.src=" +
        JSON.stringify(widget) +
        ";document.head.append(s);",
    });
  });
  await page.route(widget, (route) => {
    widgetHits++;
    return route.fulfill({
      contentType: "application/javascript",
      body: youtubeApiStub,
    });
  });
  await page.route(denied, (route) => {
    deniedHits++;
    return route.fulfill({
      contentType: "application/javascript",
      body: "window.__veraForbiddenScriptRan=true;",
    });
  });
  type Violation = {
    directive: string;
    blocked: string;
    disposition: string;
  };
  await page.addInitScript(() => {
    const events: Violation[] = [];
    Reflect.set(window, "__veraCspEvents", events);
    document.addEventListener("securitypolicyviolation", (event) => {
      events.push({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
        disposition: event.disposition,
      });
    });
  });
  const events = () =>
    page.evaluate(() => Reflect.get(window, "__veraCspEvents") as Violation[]);
  const enforcedScript = (event: Violation, origin: string) =>
    event.disposition === "enforce" &&
    event.directive.startsWith("script-src") &&
    (event.blocked === origin || event.blocked.startsWith(origin + "/"));

  try {
    // Production always uses the browser-session path (import.meta.env.PROD),
    // even when VITE_BROWSER_AUTH is false. Keep the normal dev fixture too.
    await research(
      page,
      testInfo.project.name === "chromium-hosted-youtube"
        ? {
            attribution: {
              browserSession: true,
              roster: async (scope) => [
                {
                  projectId: scope,
                  userId,
                  role: "owner",
                  version: 1,
                  createdAt: now,
                  updatedAt: now,
                  user: {
                    id: userId,
                    handle: "fixture",
                    displayName: "Fixture Owner",
                  },
                },
              ],
            },
          }
        : {},
    );
    expect(
      await page.evaluate(() => Reflect.get(window, "researchVideoDesktop")),
    ).toBeUndefined();
    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    const rail = page.getByRole("complementary", { name: "Player" });
    // Report actual CSP evidence on strict baseline, not a generic
    // readiness timeout. Ready remains independently required.
    await expect
      .poll(async () => {
        const blocked = (await events()).filter((event) =>
          enforcedScript(event, "https://www.youtube.com"),
        );
        if (blocked.length) return { blocked };
        return {
          blocked,
          state: await rail
            .locator(".video-rail-embed")
            .getAttribute("data-player-state", { timeout: 1000 })
            .catch(() => null),
        };
      })
      .toEqual({ blocked: [], state: "ready" });
    await expect(
      rail.locator('.video-rail-embed[data-player-state="ready"]'),
    ).toBeVisible();
    expect(bootstrapHits).toBe(1);
    expect(widgetHits).toBe(1);
    await expect(rail.getByRole("slider", { name: "Seek" })).toHaveAttribute(
      "aria-valuemax",
      "600",
    );
    await rail.getByRole("button", { name: "Play", exact: true }).click();
    await expect(
      rail.getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    expect(
      (await events()).filter((event) =>
        enforcedScript(event, "https://www.youtube.com"),
      ),
    ).toEqual([]);

    await page.evaluate((url) => {
      const script = document.createElement("script");
      script.src = url;
      document.head.append(script);
    }, denied);
    await expect
      .poll(async () =>
        (await events()).some((event) =>
          enforcedScript(event, "https://not-allowed.invalid"),
        ),
      )
      .toBe(true);
    expect(
      await page.evaluate(() =>
        Reflect.get(window, "__veraForbiddenScriptRan"),
      ),
    ).toBeUndefined();
    expect(deniedHits).toBe(0);
    // Check the complete policy actually received, not just the tiny Vite
    // unit fixture. Preview deliberately serves the meta without a CSP header.
    expect(documentCsp).toBeNull();
    await expect(
      page.locator('meta[http-equiv="Content-Security-Policy"]'),
    ).toHaveAttribute(
      "content",
      "default-src 'self'; script-src 'self' https://www.youtube.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
  } finally {
    const evidence = {
      bootstrapHits,
      widgetHits,
      deniedHits,
      documentCsp,
      violations: await events().catch(() => null),
      meta: await page
        .locator('meta[http-equiv="Content-Security-Policy"]')
        .getAttribute("content", { timeout: 1000 })
        .catch(() => null),
    };
    await testInfo.attach("hosted-csp-evidence", {
      body: JSON.stringify(evidence, null, 2),
      contentType: "application/json",
    });
    console.log("Research #489 CSP evidence:", JSON.stringify(evidence));
  }
});

test.describe("video source player and transport (RS-DF-13b)", () => {
  test("plays, seeks and mutes a YouTube source from the lifted transport", async ({
    page,
  }) => {
    await research(page);
    await page.route("https://www.youtube.com/iframe_api", (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: youtubeApiStub,
      }),
    );
    await page.route(`**/sources/${videoId}/youtube-details`, (route) =>
      route.fulfill({
        json: {
          sourceId: videoId,
          title: "A fixture video",
          reason: null,
          moments: [103_000, 127_000].map((timecodeMs, index) => ({
            id: id(900 + index),
            timecodeMs,
            note: index ? null : "Street ambience",
            authorId: id(950),
            authorName: "Jun Park",
            createdAt: "2026-11-17T15:00:00.000Z",
          })),
          url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        },
      }),
    );
    const player = () =>
      page.evaluate(() => {
        const [first] = (
          window as unknown as {
            __veraPlayers: { time: number; volume: number; muted: boolean }[];
          }
        ).__veraPlayers;
        return {
          time: first?.time,
          volume: first?.volume,
          muted: first?.muted,
        };
      });
    const focusOnBody = () =>
      page.evaluate(() => document.activeElement === document.body);

    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { level: 2, name: "A fixture video" }),
    ).toBeFocused();
    const rail = page.getByRole("complementary", { name: "Player" });
    await expect(rail.locator('[data-f="player"]')).toBeVisible();
    await expect(rail.locator('[data-f="transport"]')).toBeVisible();
    // The embed covers the design's player box once it is ready.
    await expect(
      rail.locator('.video-rail-embed[data-player-state="ready"]'),
    ).toBeVisible();

    // The length comes from the player (the fixture source records none).
    const scrub = rail.getByRole("slider", { name: "Seek" });
    await expect(scrub).toHaveAttribute("aria-valuemax", "600");
    await expect(rail.locator('[data-f="elapsed"]')).toHaveText(
      "0:00.0 / 10:00",
    );
    // The player starts at the transport's volume, sound on.
    await expect.poll(player).toMatchObject({ volume: 70, muted: false });

    const play = rail.getByRole("button", { name: "Play", exact: true });
    await play.click();
    const pause = rail.getByRole("button", { name: "Pause", exact: true });
    await expect(pause).toBeFocused();
    await pause.click();
    await expect(play).toBeFocused();

    await scrub.focus();
    await page.keyboard.press("End");
    await expect(scrub).toHaveAttribute("aria-valuenow", "600");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await expect(scrub).toHaveAttribute("aria-valuetext", "0:05.0 of 10:00");
    await expect(scrub).toBeFocused();
    const box = await scrub.boundingBox();
    if (!box) throw new Error("the scrub has no box");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(scrub).toHaveAttribute("aria-valuenow", "300");
    await expect(scrub).toBeFocused();
    expect((await player()).time).toBe(300);

    const mute = rail.getByRole("button", { name: "Mute", exact: true });
    await mute.click();
    const unmute = rail.getByRole("button", { name: "Unmute", exact: true });
    await expect(unmute).toHaveText("Muted");
    await expect(unmute).toBeFocused();
    await expect.poll(player).toMatchObject({ muted: true });
    const volume = rail.getByRole("slider", { name: "Volume" });
    await volume.fill("35");
    await expect(volume).toHaveValue("35");
    await expect(rail.getByRole("button", { name: "Mute" })).toHaveText("Vol");
    await expect.poll(player).toMatchObject({ volume: 35, muted: false });

    // Capture Frame now marks an actual range; the former hover-only controls
    // must no longer report that they are unavailable.
    const tools = rail.locator('[data-f="tools"]');
    await expect(tools).toHaveCount(0);
    const markIn = rail.getByRole("button", { name: "Mark In at playhead" });
    await scrub.press("Home");
    await markIn.click();
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "0:00.0",
    );
    await scrub.press("ArrowRight");
    await rail.getByRole("button", { name: "Mark Out at playhead" }).click();
    await expect(tools.getByRole("textbox", { name: /^Out time/ })).toHaveValue(
      "0:05.0",
    );
    await expect(tools.getByRole("button", { name: /Preview/ })).toBeEnabled();
    await tools.getByRole("button", { name: "Clear" }).click();
    await expect(tools).toHaveCount(0);

    // "2 moments ↓" goes to the saved moments; a moment seeks the transport.
    // (RS-DF-13c moved the moments into the rail.)
    await rail.getByRole("button", { name: "2 moments ↓" }).click();
    await expect(
      rail.getByRole("heading", { name: "Moments (2)" }),
    ).toBeFocused();
    await rail.getByRole("button", { name: /^Cue the player to 1:43/ }).click();
    await expect(scrub).toHaveAttribute("aria-valuetext", "1:43.0 of 10:00");
    expect(await focusOnBody()).toBe(false);
  });

  test("lists logged clips and moments in the rail, cues a moment and plays a clip's range (RS-DF-13c)", async ({
    page,
  }) => {
    const { items } = await research(page);
    // Two more clips on the video, logged earlier by the session member and
    // by Jun Park; the fixture's own clip ("A clip excerpt") is the newest.
    items.push(
      ...[
        {
          by: secondMemberId,
          at: "2026-11-18T15:00:00.000Z",
          content: {
            startMs: 74_600,
            endMs: 80_700,
            text: "Eleven degrees cooler",
          },
          notes: "",
        },
        {
          by: userId,
          at: "2026-11-17T15:00:00.000Z",
          content: { startMs: 106_650, endMs: 114_650 },
          notes: "Survey crew crossing, no speech",
        },
      ].map(({ by, at, content, notes }, index) =>
        LibraryItemSchema.parse({
          kind: "clip",
          id: id(700 + index),
          projectId,
          sourceId: videoId,
          createdBy: by,
          content,
          topics: [],
          notes,
          version: 1,
          createdAt: at,
          updatedAt: at,
        }),
      ),
    );
    await page.route(`**/projects/${projectId}/members`, (route) =>
      route.fulfill({
        json: [userId, secondMemberId].map((member, index) => ({
          projectId,
          userId: member,
          role: index ? "researcher" : "owner",
          version: 1,
          createdAt: now,
          updatedAt: now,
          user: {
            id: member,
            handle: index ? "jun" : "fixture",
            displayName: index ? "Jun Park" : "Fixture Owner",
          },
        })),
      }),
    );
    await page.route("https://www.youtube.com/iframe_api", (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: youtubeApiStub,
      }),
    );
    await page.route(`**/sources/${videoId}/youtube-details`, (route) =>
      route.fulfill({
        json: {
          sourceId: videoId,
          title: "A fixture video",
          reason: null,
          moments: [127_000, 103_000].map((timecodeMs, index) => ({
            id: id(900 + index),
            timecodeMs,
            note: index ? "Street ambience" : null,
            topics: index ? ["Street sounds", "Evidence"] : [],
            authorId: id(950),
            authorName: "Maya Chen",
            createdAt: "2026-11-17T15:00:00.000Z",
          })),
          url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        },
      }),
    );
    const seekCalls = () =>
      page.evaluate(
        () =>
          (window as unknown as { __veraSeekCalls: number[] }).__veraSeekCalls,
      );
    const setPlayerTime = (seconds: number) =>
      page.evaluate((time) => {
        const [first] = (
          window as unknown as { __veraPlayers: { time: number }[] }
        ).__veraPlayers;
        if (first) first.time = time;
      }, seconds);
    const focusOnBody = () =>
      page.evaluate(() => document.activeElement === document.body);

    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    const rail = page.getByRole("complementary", { name: "Player" });
    await expect(
      rail.locator('.video-rail-embed[data-player-state="ready"]'),
    ).toBeVisible();
    const list = rail.locator('[data-f="list"]');
    await expect(list.getByRole("heading", { level: 3 }).first()).toHaveText(
      "Logged clips (3)",
    );
    await expect(list).toContainText("Newest first");
    // Newest first, each with its text (or what is on screen), who and range.
    const cards = list.locator("[data-open]");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText("\u201CA clip excerpt\u201D");
    await expect(cards.nth(1)).toContainText("Jun Park · 18 Nov");
    await expect(cards.nth(1)).toContainText("1:14.6 – 1:20.7");
    await expect(cards.nth(2)).toContainText(
      "No speech · Survey crew crossing, no speech",
    );
    // This session has no profile, so the rail names its member rather than
    // "You" (the unit tests cover "You").
    await expect(cards.nth(2)).toContainText("Fixture Owner · 17 Nov");
    // The old Saved moments card is gone: the rail lists them, in video order.
    await expect(
      page.getByRole("heading", { name: "Saved moments" }),
    ).toHaveCount(0);
    await expect(
      rail.getByRole("heading", { name: "Moments (2)" }),
    ).toBeVisible();
    const cues = rail.locator('[data-f="momcue"]');
    await expect(cues.nth(0)).toContainText("1:43");
    await expect(cues.nth(0)).toContainText("Street ambience");
    await expect(cues.nth(0)).toContainText("Street sounds · Evidence");
    await expect(cues.nth(1)).toContainText("No note");

    // A moment cues the player there, paused; focus stays on it.
    const scrub = rail.getByRole("slider", { name: "Seek" });
    await rail
      .getByRole("button", {
        name: "Cue the player to 2:07, no note. Stays paused",
      })
      .click();
    await expect(scrub).toHaveAttribute("aria-valuetext", "2:07.0 of 10:00");
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
    await expect(cues.nth(1)).toBeFocused();

    // A logged clip plays its range: from In, and it stops at Out.
    const junClip = rail.getByRole("button", {
      name: /^Clip 1:14\.6 to 1:20\.7, logged by Jun Park, 18 Nov/,
    });
    await junClip.click();
    await expect(junClip).toBeFocused();
    await expect(
      rail.getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    await expect(scrub).toHaveAttribute("aria-valuetext", "1:14.6 of 10:00");
    expect(await seekCalls()).toContain(74.6);
    await expect(junClip).toContainText("■");
    await expect(rail.locator('[data-f="player"]')).toContainText(
      "Jun Park\u2019s clip",
    );
    await setPlayerTime(80.9);
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
    await expect(scrub).toHaveAttribute("aria-valuetext", "1:20.7 of 10:00");
    expect((await seekCalls()).at(-1)).toBe(80.7);
    await expect(junClip).toContainText("▶");
    await expect(junClip).toBeFocused();

    // Switching clips mid-play starts the new clip at its own In, even when
    // that is past the playing clip's Out.
    await junClip.click();
    await expect(
      rail.getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    await cards.nth(2).click();
    await expect(scrub).toHaveAttribute("aria-valuetext", "1:46.7 of 10:00");
    expect((await seekCalls()).at(-1)).toBe(106.65);
    await expect(
      rail.getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    await cards.nth(2).click();
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();

    // By keyboard: Enter plays a clip, and Enter again stops it.
    const mine = cards.nth(2);
    await mine.focus();
    await page.keyboard.press("Enter");
    await expect(
      rail.getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    await expect(scrub).toHaveAttribute("aria-valuetext", "1:46.7 of 10:00");
    await expect(rail.locator('[data-f="player"]')).toContainText(
      "Fixture Owner\u2019s clip",
    );
    await page.keyboard.press("Enter");
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
    await expect(mine).toBeFocused();

    // Starting a moment replaces the prior draft, cues paused and leaves Out empty.
    const start = rail.getByRole("button", { name: /^Start a clip at 1:43/ });
    await start.hover();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await start.focus();
    await start.press("Enter");
    const tools = rail.locator('[data-f="tools"]');
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "1:43.0",
    );
    await expect(tools.getByRole("textbox", { name: /^Out time/ })).toHaveValue(
      "",
    );
    await expect(scrub).toHaveAttribute("aria-valuetext", "1:43.0 of 10:00");
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
    expect((await seekCalls()).at(-1)).toBe(103);
    await expect(start).toBeFocused();
    const topicInput = rail.getByRole("textbox", { name: /Topics/ });
    await expect(topicInput).toHaveValue("Street sounds, Evidence");
    await topicInput.fill("Evidence, Edited topic");
    await expect(topicInput).toHaveValue("Evidence, Edited topic");
    expect(await focusOnBody()).toBe(false);
  });

  test("shows the rail's empty states (RS-DF-13c)", async ({ page }) => {
    const { items } = await research(page);
    items.splice(
      0,
      items.length,
      ...items.filter((item) => item.sourceId !== videoId),
    );
    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    const list = page
      .getByRole("complementary", { name: "Player" })
      .locator('[data-f="list"]');
    await expect(list.getByRole("heading", { level: 3 })).toHaveText(
      "Logged clips (0)",
    );
    await expect(list.locator("[data-open]")).toHaveCount(0);
    // The design shows no Moments block on a video with none.
    await expect(list.locator('[data-f="moments"]')).toHaveCount(0);
  });
});

test("keeps Comments and Open transcript when the video's details cannot load (RS-DF-13c)", async ({
  page,
}) => {
  await research(page);
  await page.route(`**/sources/${videoId}/youtube-details`, (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  await page
    .getByRole("button", { name: "A fixture video", exact: true })
    .click();
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await expect(workspace.getByRole("alert")).toBeVisible();
  await expect(
    workspace.getByRole("button", { name: /^Comments/ }),
  ).toBeVisible();
});

test("keeps the design's player placeholder when the YouTube player cannot load (RS-DF-13b)", async ({
  page,
}) => {
  await research(page);
  await page.route("https://www.youtube.com/iframe_api", (route) =>
    route.abort("blockedbyclient"),
  );
  await page
    .getByRole("button", { name: "A fixture video", exact: true })
    .click();
  const rail = page.getByRole("complementary", { name: "Player" });
  // The rail's list has a status of its own (RS-DF-13c).
  await expect(
    rail
      .getByRole("status")
      .filter({ hasText: "The YouTube player is unavailable." }),
  ).toHaveCount(1);
  await expect(rail.locator('[data-f="player"]')).toHaveText("video");
  await expect(rail.locator(".video-rail-embed")).toHaveCSS(
    "visibility",
    "hidden",
  );
  // No length is recorded and the player never reported one.
  await expect(rail.locator('[data-f="elapsed"]')).toHaveText("0:00.0");
  await expect(rail.getByRole("slider", { name: "Seek" })).not.toHaveAttribute(
    "aria-valuemax",
  );
  await expect(
    page.getByRole("heading", { level: 2, name: "A fixture video" }),
  ).toBeFocused();
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 900, height: 800 },
]) {
  test(`#566 web Library export at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "chromium-attribution",
      "Requires the signed-in web fixture",
    );
    test.setTimeout(60_000);
    await page.setViewportSize(viewport);
    const { items } = await research(page, {
      attribution: {
        browserSession: true,
        roster: async (scope) => [
          {
            projectId: scope,
            userId,
            role: "owner",
            version: 1,
            createdAt: now,
            updatedAt: now,
            user: {
              id: userId,
              handle: "fixture",
              displayName: "Fixture Owner",
            },
          },
        ],
      },
    });
    const first = items.find((item) => item.kind === "clip");
    if (!first || first.kind !== "clip")
      throw new Error("Missing clip fixture");
    const second = LibraryItemSchema.parse({
      ...first,
      id: id(990),
      content: { ...first.content, text: "Second export fixture" },
    });
    if (second.kind !== "clip") throw new Error("Missing second clip fixture");
    items.push(second);
    const trackId = id(991);
    const native = {
      role: "native",
      language: "en",
      text: "Synthetic excerpt",
      trackId,
      trackVersion: 1,
      timingPrecision: "cue",
    };
    const clips = [first, second].map((item) =>
      ClipCandidateSchema.parse({
        id: item.id,
        projectId,
        catalogVideoId: videoId,
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "A fixture video",
        },
        selection: {
          trackId,
          transcriptVersion: 1,
          firstSegmentId: id(992),
          lastSegmentId: id(992),
          transcriptStartMs: 0,
          transcriptEndMs: 2000,
          exportStartMs: 0,
          exportEndMs: 2000,
          text: "Synthetic excerpt",
          timingPrecision: "cue",
        },
        languageEvidence: {
          schemaVersion: 2,
          native,
          english: { ...native, role: "english" },
        },
        notes: "",
        tags: [],
        researchStatus: "candidate",
        exportStatus: "not_requested",
        createdBy: userId,
        version: item.version,
        createdAt: now,
        updatedAt: now,
      }),
    );
    const preview = resolveExportSettings({
      context: "logged",
      sourceLanguageClass: "confirmed_english",
      useApplicationDefault: true,
      resolvedAt: now,
    });
    const rights = {
      schemaVersion: 1,
      source: "youtube",
      youtubeVideoId: "M7lc1UVf-VE",
      confirmation: "authorized_to_process",
      disclosureVersion: 1,
    };
    const requests = new Map<string, ExportRequest>();
    const collaboratorCanceledId = id(998);
    const completedHistoryId = id(999);
    let replaceOnRead = false;
    function receipt(
      clip: (typeof clips)[number],
      requestId: string,
      state: ExportRequest["state"],
      retryOfRequestId?: string,
    ) {
      return ExportRequestSchema.parse({
        id: requestId,
        jobId: id(993),
        mode: "logged",
        requestOrigin: "clip_library",
        projectId,
        clipId: clip.id,
        video: clip.video,
        selection: clip.selection,
        sourceLanguageClass: "confirmed_english",
        sourceRights: rights,
        preset: {
          presetVersion: 1,
          name: "Editing MP4",
          settings: preview.snapshot.settings,
        },
        state,
        createdAt: now,
        updatedAt: now,
        ...(retryOfRequestId ? { retryOfRequestId, retryOrdinal: 1 } : {}),
      });
    }
    await page.route(
      `**/cloud-api/api/projects/${projectId}/clip-library?**`,
      async (route) => {
        const clipId = new URL(route.request().url()).searchParams.get(
          "clipId",
        );
        const clip = clips.find((candidate) => candidate.id === clipId);
        if (!clip) return route.fallback();
        if (clip.id === second.id && replaceOnRead) {
          replaceOnRead = false;
          requests.set(
            clip.id,
            receipt(clip, collaboratorCanceledId, "canceled"),
          );
        }
        const current = requests.get(clip.id);
        return route.fulfill({
          json: {
            projectId,
            syncCursor: "0",
            fetchedAt: now,
            entries: [
              {
                clip: {
                  ...clip,
                  exportStatus: current?.state ?? "not_requested",
                },
                currentLeaves: current
                  ? [
                      {
                        requestId: current.id,
                        jobId: current.jobId,
                        state: current.state,
                        requestOrigin: "clip_library",
                        updatedAt: now,
                      },
                      ...(clip.id === second.id
                        ? [
                            {
                              requestId: completedHistoryId,
                              jobId: id(993),
                              state: "complete",
                              requestOrigin: "clip_library",
                              updatedAt: now,
                            },
                          ]
                        : []),
                    ]
                  : [],
                hasMoreLeaves: false,
                completedVersionCount: 0,
                recentArtifactVersions: [],
              },
            ],
          },
        });
      },
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/export-presets`,
      (route) =>
        route.fulfill({ json: { projectPresets: [], personalPresets: [] } }),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/export-settings/preview`,
      (route) => route.fulfill({ json: preview }),
    );
    let starts = 0;
    await page.route(
      `**/cloud-api/api/projects/${projectId}/clips/${first.id}/exports`,
      async (route) => {
        expect(route.request().method()).toBe("POST");
        const body = CreateClipExportRequestSchema.parse(
          route.request().postDataJSON(),
        );
        expect(body).toMatchObject({
          requestOrigin: "clip_library",
          sourceRights: rights,
          settingsSelection: { base: "application_default", overrides: {} },
          expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint,
        });
        starts += 1;
        const created = receipt(clips[0]!, id(994), "queued");
        requests.set(first.id, created);
        return route.fulfill({ json: created });
      },
    );
    const restartedId = id(997);
    let restarts = 0;
    await page.route(
      `**/cloud-api/api/projects/${projectId}/clips/${second.id}/exports`,
      async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(
          CreateClipExportRequestSchema.parse(route.request().postDataJSON()),
        ).toMatchObject({
          requestOrigin: "clip_library",
          sourceRights: rights,
          confirmedCanceledRequestId: collaboratorCanceledId,
        });
        restarts += 1;
        const created = receipt(clips[1]!, restartedId, "queued");
        requests.set(second.id, created);
        return route.fulfill({ json: created });
      },
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/export-requests/${id(995)}/retry`,
      async (route) => {
        const retried = receipt(clips[1]!, id(996), "queued", id(995));
        requests.set(second.id, retried);
        return route.fulfill({ json: { request: retried } });
      },
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/export-requests/${id(996)}/cancel`,
      async (route) => {
        const canceled = receipt(clips[1]!, id(996), "canceled", id(995));
        requests.set(second.id, canceled);
        return route.fulfill({
          json: { outcome: "canceled", request: canceled },
        });
      },
    );
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const rows = page
      .getByRole("listbox", { name: /^Library items/ })
      .getByRole("option");
    const detail = page.getByRole("region", { name: "Library item detail" });
    const panel = detail.locator('[data-f="platform-actions"]');
    const start = panel.getByRole("button", {
      name: "Start export",
      exact: true,
    });
    const checkbox = panel.getByRole("checkbox", {
      name: "I confirm I am authorized to process this exact YouTube source for export.",
    });
    async function open(text: string) {
      await rows.filter({ hasText: text }).click();
      await expect(panel).toBeVisible();
    }
    async function close() {
      await detail
        .getByRole("button", {
          name: viewport.width === 900 ? "← Back to Library" : "Close detail",
          exact: true,
        })
        .click();
      await expect(rows.first()).toBeVisible();
    }
    async function settings() {
      await panel.locator('[data-f="export"]').click();
      await expect(checkbox).toBeEnabled();
    }
    async function capture(state: string) {
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`web-export-${state}.png`),
      });
    }
    await open("A clip excerpt");
    await settings();
    await expect(start).toBeDisabled();
    await expect(panel.getByText("Destination", { exact: true })).toHaveCount(
      0,
    );
    await capture("ready");
    await checkbox.check();
    await expect(start).toBeEnabled();
    await capture("confirmed");
    await close();
    await open("Second export fixture");
    await settings();
    await expect(checkbox).not.toBeChecked();
    await expect(start).toBeDisabled();
    await close();
    await open("A clip excerpt");
    await settings();
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    await start.click();
    await expect(panel).toContainText("Waiting for VERA Desktop");
    await expect(
      panel.locator('[data-f="export-request-cancel"]'),
    ).toBeVisible();
    await capture("waiting");
    await close();
    await open("A clip excerpt");
    await expect(panel).toContainText("Waiting for VERA Desktop");
    expect(starts).toBe(1);
    requests.set(first.id, receipt(clips[0]!, id(994), "processing"));
    await expect(panel).toContainText("Exporting in VERA Desktop", {
      timeout: 10_000,
    });
    await capture("exporting");
    requests.set(first.id, receipt(clips[0]!, id(994), "complete"));
    await expect(panel).toContainText(
      "Done. The exported file is on that computer.",
      { timeout: 10_000 },
    );
    await capture("done");
    requests.set(second.id, receipt(clips[1]!, id(995), "failed"));
    await close();
    await open("Second export fixture");
    await expect(panel).toContainText("Export failed in VERA Desktop.");
    await capture("failed");
    await panel.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(checkbox).not.toBeChecked();
    await expect(start).toBeDisabled();
    await checkbox.check();
    await start.click();
    await expect(panel).toContainText("Waiting for VERA Desktop");
    await panel.locator('[data-f="export-request-cancel"]').click();
    await expect(panel).toContainText("Export canceled.");
    await capture("canceled");
    await close();
    await open("Second export fixture");
    await expect(panel).toContainText("Export canceled.");
    await settings();
    await expect(checkbox).not.toBeChecked();
    await expect(start).toBeDisabled();
    await checkbox.check();
    await expect(start).toBeEnabled();
    // A collaborator canceled another request since the panel was last read.
    replaceOnRead = true;
    await start.click();
    await expect(panel).toContainText("Refresh the current export");
    await expect(checkbox).not.toBeChecked();
    await expect(start).toBeDisabled();
    expect(restarts).toBe(0);
    await checkbox.check();
    // Two clicks before the status read for the new request can finish.
    await start.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(panel).toContainText("Waiting for VERA Desktop");
    expect(restarts).toBe(1);
    requests.set(second.id, receipt(clips[1]!, restartedId, "complete"));
    await expect(panel).toContainText(
      "Done. The exported file is on that computer.",
      {
        timeout: 10_000,
      },
    );
    expect(starts).toBe(1);
  });
}

test.describe("Library detail panel (RS-DF-19c)", () => {
  test("export filter opens the exact clip rather than another clip of the same source", async ({
    page,
  }) => {
    const { items } = await research(page);
    const first = items.find((item) => item.kind === "clip");
    if (!first || first.kind !== "clip")
      throw new Error("Missing fixture clip");
    const second = LibraryItemSchema.parse({
      ...first,
      id: id(990),
      content: {
        ...first.content,
        startMs: 3000,
        endMs: 4000,
        text: "A second clip excerpt",
      },
    });
    items.push(second);
    const receipt = ClipCandidateSchema.parse({
      id: second.id,
      projectId,
      catalogVideoId: videoId,
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "A fixture video",
      },
      selection: {
        selectionType: "player_time_range",
        sourceStartMs: 3000,
        sourceEndMs: 4000,
        exportStartMs: 3000,
        exportEndMs: 4000,
        origin: "manual_player",
        speechStatus: "transcript_unavailable",
      },
      notes: "",
      tags: ["Evidence"],
      researchStatus: "candidate",
      exportStatus: "queued",
      createdBy: userId,
      version: second.version,
      createdAt: now,
      updatedAt: now,
    });
    const detailReads: string[] = [];
    await page.route(
      `**/cloud-api/api/projects/${projectId}/clips/*`,
      async (route) => {
        const selected = new URL(route.request().url()).pathname
          .split("/")
          .at(-1);
        if (selected) detailReads.push(selected);
        return selected === second.id
          ? route.fulfill({ json: receipt })
          : route.fulfill({ status: 404, json: {} });
      },
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/items?**`,
      async (route) => {
        const status = new URL(route.request().url()).searchParams.get(
          "exportStatus",
        );
        if (!status) return route.fallback();
        return route.fulfill({ json: status === "queued" ? [second] : [] });
      },
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/items/snapshot?**`,
      async (route) => {
        const status = new URL(route.request().url()).searchParams.get(
          "exportStatus",
        );
        if (!status) return route.fallback();
        return route.fulfill({
          json: itemSnapshotRows(status === "queued" ? [second] : []),
        });
      },
    );
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const status = page
      .getByRole("region", { name: "Research library" })
      .getByRole("combobox", { name: "Export status", exact: true });
    await status.selectOption("queued");
    const rows = page.getByRole("listbox").getByRole("option");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("A second clip excerpt");
    await rows.first().click();
    const detail = page.getByRole("region", { name: "Library item detail" });
    await expect(
      detail.getByText("“A second clip excerpt”", { exact: true }),
    ).toBeVisible();
    await expect(detail.getByText("Export status: queued")).toBeVisible();
    expect(detailReads.length).toBeGreaterThan(0);
    expect(detailReads.every((id) => id === second.id)).toBe(true);
    await page
      .getByRole("button", { name: "Remove export status filter" })
      .click();
    await expect(status).toHaveValue("");
    await expect(rows.filter({ hasText: "A clip excerpt" })).toHaveCount(1);
  });

  test("Library edits exact clip metadata and reviews a stale version without replay", async ({
    page,
  }) => {
    const { items } = await research(page);
    const initial = items.find((item) => item.kind === "clip");
    if (!initial) throw new Error("Missing synthetic clip");
    const writes: unknown[] = [];
    await page.route(
      `**/cloud-api/api/projects/${projectId}/items/${initial.id}`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        const command = route.request().postDataJSON();
        writes.push(command);
        const index = items.findIndex((item) => item.id === initial.id);
        const current = items[index]!;
        if (writes.length === 1) {
          items[index] = LibraryItemSchema.parse({
            ...current,
            notes: "Another member's note",
            version: current.version + 1,
          });
          return route.fulfill({
            status: 409,
            json: {
              error: {
                code: "conflict",
                message: "Reload the updated item before saving edits.",
                retryable: false,
              },
            },
          });
        }
        expect(command.expectedVersion).toBe(current.version);
        const saved = LibraryItemSchema.parse({
          ...current,
          notes: command.notes,
          topics: command.topics,
          version: current.version + 1,
        });
        items[index] = saved;
        return route.fulfill({ json: saved });
      },
    );
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    await page
      .getByRole("listbox")
      .getByRole("option")
      .filter({ hasText: "A clip excerpt" })
      .click();
    const detail = page.getByRole("region", { name: "Library item detail" });
    const metadata = detail.getByRole("region", { name: "Clip metadata" });
    const editButton = metadata.getByRole("button", {
      name: "Edit notes and Topics",
    });
    await expect(editButton).toHaveCSS("height", "30px");
    await expect(editButton).toHaveCSS("font-size", "12.5px");
    await expect(editButton).toHaveCSS("justify-self", "start");
    await editButton.click();
    await expect(metadata.getByLabel("Notes", { exact: true })).toBeFocused();
    await metadata
      .getByLabel("Notes", { exact: true })
      .fill("My retained draft");
    await metadata.getByLabel("Topics", { exact: true }).fill("Research");
    await metadata.getByLabel("Add existing Topic").selectOption("Evidence");
    await expect(metadata.getByLabel("Topics", { exact: true })).toHaveValue(
      "Research, Evidence",
    );
    await metadata.getByRole("button", { name: "Save clip metadata" }).click();
    await expect(
      metadata.getByText("Your notes and Topics are retained."),
    ).toBeVisible();
    await expect(
      metadata.getByRole("button", { name: "Save clip metadata" }),
    ).toBeDisabled();
    expect(writes).toEqual([
      {
        expectedVersion: initial.version,
        notes: "My retained draft",
        topics: ["Research", "Evidence"],
      },
    ]);
    await metadata.getByRole("button", { name: "Reload latest clip" }).click();
    await expect(
      metadata.getByText("Saved notes: Another member's note"),
    ).toBeVisible();
    await metadata
      .getByRole("button", { name: "Keep my draft and edit reviewed version" })
      .click();
    await expect(
      metadata.getByRole("textbox", { name: "Notes", exact: true }),
    ).toHaveValue("My retained draft");
    await metadata.getByRole("button", { name: "Save clip metadata" }).click();
    await expect(metadata.getByText("Clip metadata saved.")).toBeVisible();
    await expect(detail.locator("dl")).toContainText("My retained draft");
    expect(writes).toHaveLength(2);
    expect(items.find((item) => item.id === initial.id)?.content).toEqual(
      initial.content,
    );
  });

  test("Library viewer cannot edit clip metadata", async ({ page }) => {
    await research(page, { role: "viewer" });
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    await page
      .getByRole("listbox")
      .getByRole("option")
      .filter({ hasText: "A clip excerpt" })
      .click();
    const detail = page.getByRole("region", { name: "Library item detail" });
    await expect(
      detail.getByRole("heading", { name: "Clip", exact: true }),
    ).toBeVisible();
    await expect(
      detail.getByRole("button", { name: "Edit notes and Topics" }),
    ).toHaveCount(0);
  });

  test("opens each kind's detail by mouse and keyboard, plays a clip's saved range and closes back to its row", async ({
    page,
  }) => {
    const { items } = await research(page);
    items.push(
      LibraryItemSchema.parse({
        kind: "quote",
        id: id(800),
        projectId,
        sourceId: articleId,
        createdBy: userId,
        content: {
          text: "Shade is infrastructure.",
          speaker: "Marisol Vega",
          speakerTitle: "organizer",
          location: "¶4",
        },
        topics: [],
        notes: "",
        version: 1,
        createdAt: now,
        updatedAt: now,
      }),
    );
    await page.route("https://www.youtube.com/iframe_api", (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: youtubeApiStub,
      }),
    );
    const picture = await readFile(
      new URL(
        "../../docs/design/claude-design/r14/assets/synthetic-frame-rc0152.png",
        import.meta.url,
      ),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/stills/*/assets/*`,
      (route) => route.fulfill({ contentType: "image/png", body: picture }),
    );
    const setPlayerTime = (seconds: number) =>
      page.evaluate((time) => {
        const [first] = (
          window as unknown as { __veraPlayers: { time: number }[] }
        ).__veraPlayers;
        if (first) first.time = time;
      }, seconds);
    const seekCalls = () =>
      page.evaluate(
        () =>
          (window as unknown as { __veraSeekCalls: number[] }).__veraSeekCalls,
      );

    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const rows = page
      .getByRole("listbox", { name: "Library items, 4 shown" })
      .getByRole("option");
    await expect(rows).toHaveCount(4);
    const detail = page.getByRole("region", { name: "Library item detail" });

    // A clip, by mouse: its range, source and the design's player. Docked
    // beside the list, focus stays on the row (r14).
    await rows.filter({ hasText: "A clip excerpt" }).click();
    await expect(
      detail.getByRole("heading", { level: 2, name: "Clip", exact: true }),
    ).toBeVisible();
    await expect(rows.filter({ hasText: "A clip excerpt" })).toBeFocused();
    await expect(detail).toContainText("1 of 4");
    await expect(detail).toContainText("A fixture video · YouTube");
    await expect(detail.locator("dl")).toContainText(
      "In0:00.0Out0:02.0Duration2.0 sTopicsEvidence",
    );
    await expect(
      detail.locator('.library-detail-embed[data-player-state="ready"]'),
    ).toBeAttached();
    await expect(detail.locator(".library-detail-embed")).toBeHidden();

    // Play runs from In and stops at Out (r14 pvPlay).
    await detail
      .getByRole("button", {
        name: "Play this clip from In 0:00.0 to Out 0:02.0",
      })
      .click();
    const pause = detail.getByRole("button", { name: "Pause" });
    await expect(pause).toBeFocused();
    expect((await seekCalls()).at(-1)).toBe(0);
    await expect(detail.locator(".library-detail-embed")).toBeVisible();
    await setPlayerTime(1);
    await expect(detail.locator('[data-f="pv-bar"]')).toContainText(
      "0:01.0 · Out 0:02.0",
    );
    // A real catalog refresh replaces the item object without changing its
    // saved range. Playback must keep using the same live player.
    const clip = items[0];
    if (clip?.kind !== "clip") throw new Error("Expected clip fixture");
    items[0] = LibraryItemSchema.parse({
      ...clip,
      content: { ...clip.content, text: "A clip excerpt refreshed" },
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      rows.filter({ hasText: "A clip excerpt refreshed" }),
    ).toBeVisible();
    await expect(pause).toBeFocused();
    await setPlayerTime(2.1);
    const play = detail.getByRole("button", { name: /^Play this clip/ });
    await expect(play).toBeFocused();
    await expect(detail.locator('[data-f="pv-bar"]')).toHaveCount(0);
    await expect(detail).toContainText(
      "Stopped at Out (0:02.0). Play starts again from In.",
    );
    // Past the Out nothing plays on: a later time changes nothing.
    await setPlayerTime(5);
    await expect(play).toBeVisible();
    await expect(detail.locator('[data-f="pv-bar"]')).toHaveCount(0);

    // Next and Previous step through the list.
    await detail.getByRole("button", { name: "Next ›" }).click();
    await expect(detail).toContainText("2 of 4");
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText("Audio");
    await expect(detail.locator("dl")).toContainText("In0:00.0Out0:01.0");
    await detail.getByRole("button", { name: "‹ Previous" }).click();
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText("Clip");

    // The Owner's ⋯ opens the menu (RS-DF-19d); Escape closes it.
    const menu = detail.getByRole("button", { name: "Actions for this clip" });
    await menu.hover();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await menu.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await page.mouse.move(0, 0);

    // Close returns focus to the clip's row.
    await detail.getByRole("button", { name: "Close detail" }).click();
    await expect(detail).toHaveCount(0);
    await expect(rows.filter({ hasText: "A clip excerpt" })).toBeFocused();

    // A still, by keyboard: its picture and credit.
    const still = rows.filter({ hasText: "A retained still" });
    await still.focus();
    await page.keyboard.press("Enter");
    await expect(
      detail.getByRole("heading", { level: 2, name: "Still", exact: true }),
    ).toBeVisible();
    await expect(still).toBeFocused();
    await expect(
      detail.getByRole("img", { name: "A retained still" }),
    ).toBeVisible();
    await expect(detail.locator("dl")).toContainText(
      "CreditPhoto: Fixture photographer",
    );
    await expect(detail.getByRole("button", { name: /^Play/ })).toHaveCount(0);
    await detail.getByRole("button", { name: "Close detail" }).focus();
    await page.keyboard.press("Enter");
    await expect(still).toBeFocused();

    // With the detail open, the arrows carry it along the list (r14).
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowUp");
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText("Audio");
    await expect(rows.nth(1)).toBeFocused();

    // A quote: its text, location and quoted person; Edit opens the scoped editor.
    await page.keyboard.press("End");
    await expect(
      detail.getByRole("heading", { level: 2, name: "Quote", exact: true }),
    ).toBeVisible();
    await expect(rows.last()).toBeFocused();
    await expect(detail).toContainText("Shade is infrastructure.");
    await expect(detail.locator("dl")).toContainText("Location¶4");
    await expect(detail.locator('[data-f="qp-block"]')).toContainText(
      "Quoted personMarisol Vega, organizer",
    );
    const edit = detail.getByRole("button", { name: "Edit" });
    await edit.click();
    const editor = detail.getByRole("region", { name: "Typed quotes" });
    await expect(editor.getByLabel("Speaker name")).toBeFocused();
    await expect(editor.getByLabel("Speaker name")).toHaveValue("Marisol Vega");
    await editor.getByRole("button", { name: "Cancel edit" }).click();
    await expect(editor).toHaveCount(0);
    await expect(edit).toBeFocused();
    await detail.getByRole("button", { name: "Close detail" }).click();
    await expect(rows.last()).toBeFocused();
  });

  test("an item opened far down the list shows its docked detail beside it (#793)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await research(page, { countFixture: true });
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const rows = page
      .getByRole("listbox", { name: /^Library items/ })
      .getByRole("option");
    const pageTop = await page.evaluate(() => scrollY);
    await rows.last().click();
    const detail = page.getByRole("region", { name: "Library item detail" });
    // The list scrolled down to the row; its detail must stay beside it.
    const seen = async () => {
      for (const name of ["Close detail", "‹ Previous"])
        await expect(detail.getByRole("button", { name })).toBeInViewport({
          ratio: 1,
        });
    };
    await seen();
    // r14: the list scrolls (its listColStyle is overflow:auto in a bounded
    // grid row), and the page does not (#746).
    expect(
      await page
        .getByRole("listbox", { name: /^Library items/ })
        .evaluate((list) => list.scrollTop),
    ).toBeGreaterThan(800);
    expect(await page.evaluate(() => scrollY)).toBe(pageTop);
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
    // In a short window the header stays on top of what scrolls beneath it:
    // nothing takes the press meant for the menu's button.
    await page.setViewportSize({ width: 1280, height: 420 });
    const more = detail.getByRole("button", { name: "Actions for this clip" });
    const play = detail.getByRole("button", { name: /^Play this clip/ });
    await detail.evaluate(
      (section, distance) => section.scrollTo(0, distance),
      (await play.boundingBox())!.y - (await more.boundingBox())!.y,
    );
    // Opening an item no longer scrolls the page (#746), so in a window this
    // short scroll to the detail first. It keeps its own place (below).
    await more.scrollIntoViewIfNeeded();
    expect(
      await detail.evaluate((section) => section.scrollTop),
    ).toBeGreaterThan(100);
    await expect
      .poll(() =>
        more.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return button.contains(
            document.elementFromPoint(box.right - 3, box.top + box.height / 2),
          );
        }),
      )
      .toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    // So it stays as the arrows carry it along the list.
    for (let step = 0; step < 12; step += 1)
      await page.keyboard.press("ArrowUp");
    const open = rows.nth((await rows.count()) - 13);
    await expect(open).toBeFocused();
    await seen();
    // Everything in it can be reached without scrolling the row away.
    const source = detail.getByRole("button", { name: "Open source" });
    await source.scrollIntoViewIfNeeded();
    await expect(source).toBeInViewport({ ratio: 1 });
    await expect(open).toBeInViewport({ ratio: 1 });
  });

  test("Next and Previous carry the open item across pages, in the whole list's order (#809)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { items, itemQueries } = await research(page, { countFixture: true });
    const total = items.length;
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    const rows = library.getByRole("listbox").getByRole("option");
    const detail = page.getByRole("region", { name: "Library item detail" });
    const next = detail.getByRole("button", { name: "Next ›" });
    const previous = detail.getByRole("button", { name: "‹ Previous" });
    const at = async (place: number, count: number, pageNumber: number) => {
      await expect(
        detail.getByText(`${place} of ${count}`, { exact: true }),
      ).toBeVisible();
      await expect(
        library.getByText(`Page ${pageNumber}`, { exact: true }),
      ).toBeVisible();
      const open = library.locator('[role="option"][aria-selected="true"]');
      await expect(open).toHaveCount(1);
      await expect(open).toBeInViewport({ ratio: 1 });
      return open.getAttribute("data-row");
    };

    await expect(rows).toHaveCount(30);
    await rows.last().click();
    expect(await at(30, total, 1)).toBe(items[29]!.id);
    await next.click();
    expect(await at(31, total, 2)).toBe(items[30]!.id);
    // Focus stays on the button that was pressed, so it can be pressed again.
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");
    expect(await at(32, total, 2)).toBe(items[31]!.id);
    await expect(next).toBeFocused();
    await previous.click();
    await previous.click();
    expect(await at(30, total, 1)).toBe(items[29]!.id);
    await expect(previous).toBeFocused();
    await expect(next).toBeEnabled();

    // The two ends of the whole list are still the ends.
    await rows.first().click();
    await at(1, total, 1);
    await expect(previous).toBeDisabled();
    const pages = library.locator(".research-pagination");
    for (let turn = 2; turn <= Math.ceil(total / 30); turn += 1) {
      await pages.getByRole("button", { name: "Next" }).click();
      await expect(pages.getByText(`Page ${turn}`)).toBeVisible();
    }
    await expect(rows.last()).toHaveAttribute("data-row", items.at(-1)!.id);
    await rows.last().click();
    await at(total, total, Math.ceil(total / 30));
    await expect(next).toBeDisabled();

    // Filters, search and sort stay on across the page.
    await library
      .getByRole("combobox", { name: "Sort", exact: true })
      .selectOption("old");
    await library
      .getByRole("combobox", { name: "Kind", exact: true })
      .selectOption("clip");
    await library
      .getByRole("searchbox", { name: /Search/ })
      .fill("clip excerpt");
    await expect(
      library.getByRole("button", { name: "Clear search" }),
    ).toBeVisible();
    await expect(rows).toHaveCount(30);
    const clips = items.filter((item) => item.kind === "clip").length;
    await rows.last().click();
    await at(30, clips, 1);
    await next.click();
    await at(31, clips, 2);
    const query = itemQueries.findLast((q) => q.get("offset") === "30")!;
    expect(Object.fromEntries(query)).toMatchObject({
      kind: "clip",
      q: "clip excerpt",
      sort: "old",
    });
  });

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ])
    test(`#808 a saved Page is in Library and opens on its picture at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { items } = await research(page, { countFixture: true });
      // Between the clips 2029 and 2030, which here end one page of the list
      // and start the next. The snapshot puts equal times in id order.
      items.splice(0, items.length - 102);
      const pageId = id(2029).slice(0, -1) + "a";
      expect(items[29]!.id).toBe(id(2029));
      const digest = (text: string) =>
        "sha256:" + createHash("sha256").update(text).digest("hex");
      const head = { revision: 5, revisionHash: digest("revision 5") };
      const raster = await sharp({
        create: { width: 600, height: 900, channels: 3, background: "#f9f8f5" },
      })
        .png()
        .toBuffer();
      const captureId = id(809);
      const groups = [
        { id: id(810), name: "Revenue figures", regions: [811, 812] },
        { id: id(813), name: "Top comment", regions: [814] },
      ];
      items.splice(
        30,
        0,
        LibraryEntrySchema.parse({
          kind: "page",
          id: pageId,
          projectId,
          sourceId: articleId,
          createdBy: userId,
          version: head.revision,
          createdAt: now,
          updatedAt: now,
          notes: "",
          topics: [],
          content: {
            ...head,
            savedAt: now,
            confirmedAt: now,
            groups: groups.map(({ name, regions }) => ({
              name,
              textRegions: 0,
              boxes: regions.length,
            })),
          },
        }) as unknown as LibraryItem,
      );
      const total = items.length;
      const api = `**/cloud-api/api/projects/${projectId}`;
      await page.route(`${api}/sources/${articleId}/page?*`, (route) =>
        route.fulfill({
          json: {
            kind: "page",
            id: pageId,
            projectId,
            sourceId: articleId,
            head,
            captureMetadata: { captureId, confirmedAt: now },
            revision: {
              schema: "vera.page-revision.v1",
              pageId,
              sourceId: articleId,
              ...head,
              capture: {
                captureId,
                rasterDigest:
                  "sha256:" + createHash("sha256").update(raster).digest("hex"),
                width: 600,
                height: 900,
              },
              groups: groups.map(({ regions, ...group }) => ({
                ...group,
                regions: regions.map((region, index) => ({
                  id: id(region),
                  kind: "box",
                  shape: "box",
                  box: { x: 20, y: 100 * index + 50, width: 200, height: 60 },
                })),
              })),
            },
          },
        }),
      );
      await page.route(`${api}/pages/${pageId}/revisions/5/raster?*`, (route) =>
        route.fulfill({ contentType: "image/png", body: raster }),
      );

      const tabs = page.getByRole("navigation", {
        name: "Research",
        exact: true,
      });
      const library = page.getByRole("region", { name: "Research library" });
      const rows = library.getByRole("listbox").getByRole("option");
      const row = library.locator(`[data-row="${pageId}"]`);
      const detail = page.getByRole("region", { name: "Library item detail" });
      const kind = library.getByRole("combobox", { name: "Kind", exact: true });
      const openLibrary = async () => {
        await tabs.locator(LIBRARY_TAB).click();
        await expect(rows).toHaveCount(30);
        await expect(library.getByText(`All ${total} items`)).toBeVisible();
      };
      const closeDetail = () =>
        detail
          .getByRole("button", { name: /^(Close|← Back to Library)/ })
          .click();
      await openLibrary();

      // In its place in the whole list, across the page's edge.
      await rows.last().click();
      await detail.getByRole("button", { name: "Next ›" }).click();
      await expect(
        detail.getByText(`31 of ${total}`, { exact: true }),
      ).toBeVisible();
      await expect(row).toHaveAttribute("aria-selected", "true");
      await expect(detail.locator('[data-f="page-pv"]')).toContainText(
        "Revenue figures — 2 regions (2 boxes); Top comment — 1 region (1 box)",
      );
      await expect(detail).toContainText("Revision 5 · saved 25 Nov 2026");
      await closeDetail();

      // Kind, search and the other orders find it, and the count agrees.
      await kind.selectOption({ label: "Pages" });
      await expect(rows).toHaveCount(1);
      await expect(row).toContainText(
        "2 highlight groups: Revenue figures, Top comment · revision 5",
      );
      await expect(
        library.getByText(`Showing 1 of ${total} items`),
      ).toBeVisible();
      await test.info().attach(`808-pages-${viewport.width}`, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await kind.selectOption({ label: "Any" });
      await library
        .getByRole("searchbox", { name: /Search/ })
        .fill("revenue figures");
      await expect(rows).toHaveCount(1);
      await expect(row).toBeVisible();
      await library.getByRole("button", { name: "Clear search" }).click();
      await library
        .getByRole("combobox", { name: "Sort", exact: true })
        .selectOption("src");
      await expect(row).toBeVisible();
      await library
        .getByRole("combobox", { name: "Sort", exact: true })
        .selectOption("new");

      // Hidden like any other item, listed by Show hidden, and brought back.
      await kind.selectOption({ label: "Pages" });
      await row.click();
      await detail.locator('[data-f="item-menu"]').click();
      await detail.getByRole("menuitem", { name: /^Hide/ }).click();
      await expect(
        library.getByText("Page hidden from Library and Authoring pickers."),
      ).toBeVisible();
      await expect(rows).toHaveCount(0);
      await kind.selectOption({ label: "Any" });
      await library.getByRole("button", { name: "Show hidden (1)" }).click();
      await expect(rows).toHaveCount(1);
      await row.click();
      await detail.getByRole("button", { name: "Unhide", exact: true }).click();
      await expect(library.getByText("Page is back in Library.")).toBeVisible();

      // Still there after a reload, and it opens on its picture.
      await page.reload();
      await page
        .getByLabel("Development session credential")
        .fill(`Bearer ${userId}|fixture:research`);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      await openLibrary();
      await kind.selectOption({ label: "Pages" });
      await row.click();
      await detail
        .getByRole("button", { name: "Open source in Page picture" })
        .click();
      const workspace = page.getByRole("region", { name: "Source workspace" });
      const picture = workspace.getByRole("button", {
        name: "Page picture",
        exact: true,
      });
      await expect(picture).toHaveAttribute("aria-pressed", "true");
      await expect(
        workspace.getByRole("img", { name: "Saved page picture" }),
      ).toBeVisible();
      await expect(workspace.getByText(/· revision 5/)).toBeVisible();
      for (const name of [/^Revenue figures, 2 regions/, /^Top comment, 1 reg/])
        await expect(workspace.getByRole("button", { name })).toBeVisible();

      // From Sources the same page starts on its text, as before.
      await workspace
        .getByRole("button", { name: "← Sources" })
        .first()
        .click();
      const sourceName = { name: "A fixture article", exact: true };
      await page.getByRole("button", sourceName).click();
      await expect(picture).toHaveAttribute("aria-pressed", "false");
    });

  test("the open item stays when the next page cannot load, and Try again finishes the move (#809)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { items } = await research(page, { countFixture: true });
    const refuse = (route: Route) => route.fulfill({ status: 503, json: {} });
    const pageTwo = /\/items\?.*offset=30/u;
    await page.route(pageTwo, refuse);
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    const rows = library.getByRole("listbox").getByRole("option");
    const detail = page.getByRole("region", { name: "Library item detail" });
    await expect(rows).toHaveCount(30);
    await rows.last().click();
    await detail.getByRole("button", { name: "Next ›" }).click();
    await expect(library.getByRole("alert")).toBeVisible();
    await expect(detail.getByText(`30 of ${items.length}`)).toBeVisible();
    await expect(rows).toHaveCount(30);
    await page.unroute(pageTwo, refuse);
    await library.getByRole("button", { name: "Try again" }).click();
    await expect(detail.getByText(`31 of ${items.length}`)).toBeVisible();
    await expect(library.getByRole("alert")).toHaveCount(0);
  });

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ])
    test(`Next skips nothing when the Library changes underneath it at ${viewport.width}x${viewport.height} (#809)`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { items } = await research(page, { countFixture: true });
      await page
        .getByRole("navigation", { name: "Research", exact: true })
        .locator(LIBRARY_TAB)
        .click();
      const library = page.getByRole("region", { name: "Research library" });
      const rows = library.getByRole("listbox").getByRole("option");
      const detail = page.getByRole("region", { name: "Library item detail" });
      const next = detail.getByRole("button", { name: "Next ›" });
      const expected = items.map((item) => item.id);
      const total = expected.length;
      await expect(rows).toHaveCount(30);
      await rows.last().click();
      await expect(detail.getByText(`30 of ${total}`)).toBeVisible();
      const openId = () =>
        library
          .locator('[role="option"][aria-selected="true"]')
          .getAttribute("data-row");
      expect(await openId()).toBe(expected[29]);

      // Two items above are deleted, so the next one slides back to page 1.
      items.splice(3, 2);
      await next.click();
      await expect(detail.getByText(`29 of ${total - 2}`)).toBeVisible();
      expect(await openId()).toBe(expected[30]);
      await next.click();
      await expect(detail.getByText(`30 of ${total - 2}`)).toBeVisible();
      expect(await openId()).toBe(expected[31]);

      // The next item itself is deleted: Next opens the one after it.
      items.splice(
        items.findIndex((item) => item.id === expected[32]),
        1,
      );
      await next.click();
      await expect(detail.getByText(`31 of ${total - 3}`)).toBeVisible();
      expect(await openId()).toBe(expected[33]);
      await expect(next).toBeFocused();
    });

  test("fills the frame at 1024 wide, says when a clip cannot play and goes back to Library", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await research(page);
    // The YouTube player API cannot load.
    await page.route("https://www.youtube.com/iframe_api", (route) =>
      route.abort(),
    );
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const list = page.getByRole("listbox", { name: /^Library items/ });
    const clip = list.getByRole("option").filter({ hasText: "A clip excerpt" });
    await clip.click();
    const detail = page.getByRole("region", { name: "Library item detail" });
    await expect(
      detail.getByRole("heading", { level: 2, name: "Clip", exact: true }),
    ).toBeFocused();
    await expect(list).toBeHidden();
    // The design's player box stays until Play, which then says why not.
    await expect(
      detail.locator('.library-detail-embed[data-player-state="error"]'),
    ).toBeAttached();
    await detail.getByRole("button", { name: /^Play this clip/ }).click();
    await expect(detail).toContainText(
      "Playback unavailableThis clip’s video can’t play here. The excerpt, range and citation are kept.",
    );
    await expect(detail.getByRole("button", { name: /^Play/ })).toHaveCount(0);
    await expect(detail.getByRole("heading", { level: 2 })).toBeFocused();
    await expect(detail.locator("dl")).toContainText("In0:00.0Out0:02.0");
    await expect(
      detail.getByRole("button", { name: "Close detail" }),
    ).toHaveCount(0);
    await detail.getByRole("button", { name: "← Back to Library" }).click();
    await expect(list).toBeVisible();
    await expect(clip).toBeFocused();
  });
});

test.describe("video source transcript column (RS-DF-13d)", () => {
  const lines = [
    { startMs: 14_000, text: "We measured canopy cover" },
    { startMs: 36_000, text: "Heat island data" },
  ];
  /** A word-timed transcript: each word 0.3 s after the last. */
  const transcript = {
    transcriptVersionId: id(800),
    transcript: {
      track: {
        id: id(801),
        videoId: "M7lc1UVf-VE",
        language: "en",
        kind: "english",
        source: "youtube-manual",
        provider: "fixture",
        timingPrecision: "word",
        schemaVersion: 1,
        contentSha256: "0".repeat(64),
        version: 1,
      },
      segments: lines.map((line, index) => ({
        id: id(810 + index),
        trackId: id(801),
        ordinal: index,
        startMs: line.startMs,
        endMs: line.startMs + 1_200,
        text: line.text,
      })),
      tokens: lines.flatMap((line, index) =>
        line.text.split(" ").map((text, k) => ({
          id: id(820 + index * 10 + k),
          segmentId: id(810 + index),
          ordinal: index * 10 + k,
          text,
          startMs: line.startMs + k * 300,
          endMs: line.startMs + k * 300 + 250,
        })),
      ),
    },
  };
  const actor = { userId, handle: "fixture", displayName: "Fixture Owner" };
  const keywords = {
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
    keywords: ["Canopy", "Council"].map((label, index) => ({
      id: id(860 + index),
      projectId,
      label,
      enabled: true,
      version: 1,
      matchCount: 0,
      sourceCount: 0,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      aliases: [
        {
          id: id(870 + index),
          projectId,
          keywordId: id(860 + index),
          language: "en",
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
  };
  async function openVideo(
    page: Page,
    withTranscript: boolean,
    fixture = transcript,
    signedIn = false,
    captureFixture?: {
      durationMs?: number;
      playerDuration: number;
      preferredLanguage?: string;
    },
    beforeOpen?: (items: LibraryItem[]) => Promise<void>,
    viewer = false,
  ) {
    const state = await research(
      page,
      viewer
        ? { role: "viewer" }
        : captureFixture
          ? {
              desktop: true,
              quoteSaveFailures: 1,
              preferredLanguage: captureFixture.preferredLanguage,
            }
          : signedIn
            ? {
                attribution: {
                  browserSession: true,
                  roster: async (scope) => [
                    {
                      projectId: scope,
                      userId,
                      role: "owner",
                      version: 1,
                      createdAt: now,
                      updatedAt: now,
                      user: {
                        id: userId,
                        handle: "fixture",
                        displayName: "Fixture Owner",
                      },
                    },
                  ],
                },
              }
            : {},
    );
    if (captureFixture) {
      const source = state.sources.find((source) => source.id === videoId)!;
      if (captureFixture.durationMs !== undefined)
        Object.assign(source.details, {
          durationMs: captureFixture.durationMs,
        });
      await page.route(`**/sources/${videoId}/youtube-details`, (route) =>
        route.fulfill({
          json: {
            sourceId: videoId,
            title: "A fixture video",
            reason: null,
            moments: [
              {
                id: id(901),
                timecodeMs: 103_000,
                note: "Street ambience",
                authorId: userId,
                authorName: "Fixture Researcher",
                createdAt: now,
              },
            ],
            url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          },
        }),
      );
      await page.route("https://www.youtube-nocookie.com/embed/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><script>
            window.addEventListener("message", ({ data, source, origin }) => {
              const message = JSON.parse(data);
              const reply = (value) => source.postMessage(JSON.stringify(value), origin);
              if (message.event === "listening") {
                reply({ event: "onReady", info: { duration: ${captureFixture.playerDuration} } });
              }
              if (message.event === "command" && message.func === "seekTo") {
                reply({ info: { currentTime: message.args[0] } });
              }
            });
          </script>`,
        }),
      );
    } else {
      await page.route("https://www.youtube.com/iframe_api", (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: youtubeApiStub,
        }),
      );
    }
    if (withTranscript) {
      await page.route("**/transcripts/clip-evidence/M7lc1UVf-VE*", (route) =>
        route.fulfill({
          json: {
            transcriptVersionId: fixture.transcriptVersionId,
            preferredLanguage: "en",
            english: fixture.transcript,
            original: fixture.transcript,
          },
        }),
      );
      await page.route(`**/projects/${projectId}/keywords`, (route) =>
        route.fulfill({ json: keywords }),
      );
    }
    await beforeOpen?.(state.items);
    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    await expect(
      page
        .getByRole("complementary", { name: "Player" })
        .locator('.video-rail-embed[data-player-state="ready"]'),
    ).toBeVisible();
    return page.getByRole("region", { name: "Transcript" });
  }
  const seeks = (page: Page) =>
    page.evaluate(
      () =>
        (window as unknown as { __veraSeekCalls: number[] }).__veraSeekCalls,
    );
  for (const scenario of ["latest", "switch", "failure"] as const) {
    test(`#167 rebuilt transcript deferred seek: ${scenario}`, async ({
      page,
    }) => {
      const secondId = id(995);
      const secondMedia = "abcdefghijk";
      await research(page, {
        extraSources: [
          LibrarySourceSchema.parse({
            projectId,
            id: secondId,
            kind: "youtube",
            version: 1,
            bibliography: { title: confirmed("Second fixture video") },
            sourceIdentity: {
              schemaVersion: 1,
              provider: "youtube",
              providerMediaId: secondMedia,
              canonicalUrl: `https://www.youtube.com/watch?v=${secondMedia}`,
            },
            details: {},
          }),
        ],
      });
      await page.route("https://www.youtube.com/iframe_api", (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: delayedYouTubeApiStub,
        }),
      );
      for (const [sourceId, media, title] of [
        [videoId, "M7lc1UVf-VE", "A fixture video"],
        [secondId, secondMedia, "Second fixture video"],
      ] as const) {
        await page.route(`**/sources/${sourceId}/youtube-details`, (route) =>
          route.fulfill({
            json: {
              sourceId,
              title,
              reason: null,
              moments: [
                {
                  id: id(996),
                  timecodeMs: 36000,
                  note: "Cue",
                  authorId: userId,
                  authorName: "Fixture",
                  createdAt: now,
                },
              ],
              url: `https://www.youtube.com/watch?v=${media}`,
            },
          }),
        );
        const track = {
          ...transcript.transcript,
          track: { ...transcript.transcript.track, videoId: media },
        };
        await page.route(`**/transcripts/clip-evidence/${media}*`, (route) =>
          route.fulfill({
            json: {
              transcriptVersionId: transcript.transcriptVersionId,
              preferredLanguage: "en",
              english: track,
              original: track,
            },
          }),
        );
      }
      const rail = page.getByRole("complementary", { name: "Player" });
      const player = rail.locator(".video-rail-embed");
      const text = page
        .getByRole("region", { name: "Transcript" })
        .getByRole("document", { name: /^Transcript\./ });
      const word = (name: string) => clickTranscriptWord(page, text, name);
      const cue = rail.getByRole("button", { name: /^Cue the player to 0:36/ });
      const counts = () =>
        page.evaluate(() => ({
          seeks: Reflect.get(window, "__veraSeekCalls"),
          plays: Reflect.get(window, "__veraPlayCalls"),
          early: Reflect.get(window, "__veraEarlyCommands"),
        }));
      const trigger = (index: number, method: "becomeReady" | "fail") =>
        page.evaluate(
          ({ index, method }) =>
            Reflect.get(window, "__veraPlayers")[index][method](),
          { index, method },
        );
      const playerCount = () =>
        page.evaluate(() => Reflect.get(window, "__veraPlayers")?.length ?? 0);
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
      await expect.poll(playerCount).toBe(1);
      await expect(player).toHaveAttribute("data-player-state", "loading");
      await word("canopy");
      await word("cover");
      expect(await counts()).toEqual({ seeks: [], plays: 0, early: [] });
      if (scenario === "latest") {
        await trigger(0, "becomeReady");
        await expect(player).toHaveAttribute("data-player-state", "ready");
        await expect
          .poll(counts)
          .toEqual({ seeks: [14.9], plays: 1, early: [] });
        await cue.click();
        await expect
          .poll(counts)
          .toEqual({ seeks: [14.9, 36], plays: 1, early: [] });
        await expect(
          rail.getByRole("button", { name: "Play", exact: true }),
        ).toBeVisible();
      } else if (scenario === "switch") {
        await page
          .getByRole("region", { name: "Source workspace" })
          .getByRole("button", { name: "← Sources", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Second fixture video", exact: true })
          .click();
        await expect.poll(playerCount).toBe(2);
        await trigger(0, "becomeReady");
        await expect(player).toHaveAttribute("data-player-state", "loading");
        await trigger(1, "becomeReady");
        await expect(player).toHaveAttribute("data-player-state", "ready");
        expect(await counts()).toEqual({ seeks: [], plays: 0, early: [] });
      } else {
        await trigger(0, "fail");
        await expect(player).toHaveAttribute("data-player-state", "error");
        await word("canopy");
        await trigger(0, "becomeReady");
        await expect(player).toHaveAttribute("data-player-state", "error");
        expect(await counts()).toEqual({ seeks: [], plays: 0, early: [] });
      }
    });
  }

  test("rebuilt Capture Frame stops a running preview when the selected passage changes", async ({
    page,
  }) => {
    const column = await openVideo(page, true);
    const text = column.getByRole("document", { name: /^Transcript\./ });
    const tools = page.locator('[data-f="tools"]');
    const rail = page.getByRole("complementary", { name: "Player" });
    await expect(text).toContainText("We measured canopy cover");
    await text.press("Shift+ArrowRight");
    await text.press("Shift+ArrowRight");
    await expect(tools.getByLabel("Selected text")).toHaveText("“We measured”");
    await tools.getByRole("button", { name: /Preview/ }).click();
    await expect(tools.getByRole("button", { name: /Stop/ })).toBeVisible();
    await expect.poll(() => seeks(page)).toEqual([14]);
    await text.press("Shift+ArrowRight");
    await expect(tools.getByLabel("Selected text")).toHaveText(
      "“We measured canopy”",
    );
    await expect(tools.getByRole("button", { name: /Preview/ })).toBeVisible();
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
    expect(await seeks(page)).toEqual([14]);
    await tools.getByRole("button", { name: /Preview/ }).click();
    await expect.poll(() => seeks(page)).toEqual([14, 14]);
    await text.press("Escape");
    await expect(tools).toHaveCount(0);
    await expect(
      rail.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
  });

  const focusOnBody = (page: Page) =>
    page.evaluate(() => document.activeElement === document.body);

  test.describe("a YouTube player that did not start (#716)", () => {
    const player = (page: Page) =>
      page
        .getByRole("complementary", { name: "Player" })
        .locator(".video-rail-embed");
    const open = async (page: Page) => {
      await research(page);
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
    };

    test("can be tried again without reopening the page", async ({ page }) => {
      let loads = 0;
      await page.route("https://www.youtube.com/iframe_api", (route) =>
        ++loads === 1
          ? route.abort("failed")
          : route.fulfill({
              contentType: "application/javascript",
              body: youtubeApiStub,
            }),
      );
      await open(page);
      await expect(player(page)).toHaveAttribute("data-player-state", "error");
      const rail = page.getByRole("complementary", { name: "Player" });
      await expect(rail.getByText("The video didn’t load.")).toBeVisible();
      await rail.getByRole("button", { name: "Try again" }).click();
      await expect(player(page)).toHaveAttribute("data-player-state", "ready");
      await expect(rail.getByRole("button", { name: "Try again" })).toHaveCount(
        0,
      );
      expect(loads).toBe(2);
    });

    test("stops waiting for a load that hangs", async ({ page }) => {
      await page.clock.install();
      await page.route("https://www.youtube.com/iframe_api", () => undefined);
      const asked = page.waitForRequest("https://www.youtube.com/iframe_api");
      await open(page);
      await asked;
      await expect(player(page)).toHaveAttribute(
        "data-player-state",
        "loading",
      );
      await page.clock.fastForward(20_000);
      await expect(player(page)).toHaveAttribute("data-player-state", "error");
      await expect(
        page.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
    });

    test("says so when YouTube will not play the video here", async ({
      page,
    }) => {
      await page.route("https://www.youtube.com/iframe_api", (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: delayedYouTubeApiStub,
        }),
      );
      await open(page);
      await expect
        .poll(() =>
          page.evaluate(() => Reflect.get(window, "__veraPlayers")?.length),
        )
        .toBe(1);
      await page.evaluate(() => Reflect.get(window, "__veraPlayers")[0].fail());
      const rail = page.getByRole("complementary", { name: "Player" });
      await expect(
        rail.getByText("YouTube doesn’t allow this video to play here."),
      ).toBeVisible();
      await expect(
        rail.getByRole("link", { name: "Open in YouTube" }),
      ).toHaveAttribute("href", "https://www.youtube.com/watch?v=M7lc1UVf-VE");
      await expect(rail.getByRole("button", { name: "Try again" })).toHaveCount(
        0,
      );
    });
  });

  test.describe("a foreign video is offered in English (#817)", () => {
    const track = {
      ...transcript.transcript.track,
      id: id(0x9201),
      language: "ko",
      kind: "original",
      timingPrecision: "cue",
      contentSha256: "d".repeat(64),
    };
    const lines = ["안녕하세요 여러분", "시장에 오신 것을 환영합니다"];
    const spoken = (over: object, words: string[], base: number) => {
      const own = { ...track, ...over };
      return {
        track: own,
        segments: words.map((text, i) => ({
          id: id(base + i),
          trackId: own.id,
          ordinal: i,
          startMs: 300_000 * i,
          endMs: 300_000 * (i + 1),
          text,
        })),
        tokens: words.flatMap((line, i) =>
          line.split(" ").map((text, k) => ({
            id: id(base + 100 + i * 20 + k),
            segmentId: id(base + i),
            ordinal: k,
            text,
          })),
        ),
      };
    };
    const original = spoken({}, lines, 0xc000);
    const english = spoken(
      {
        id: id(0x9202),
        language: "en",
        kind: "english",
        source: "generated",
        provider: "whisper.cpp",
        model: "ggml-large-v3-q5_0",
        sourceTrackId: track.id,
        contentSha256: "e".repeat(64),
      },
      ["Hello everyone", "Welcome to the market"],
      0xd000,
    );
    type Status = {
      state: string;
      progress?: { percent: number; reachedMs: number; elapsedMs: number };
      languageName?: string;
    };

    async function openForeign(
      page: Page,
      first: Status,
      preferredLanguage = "en",
    ) {
      let status = first;
      let published = false;
      const asked: string[] = [];
      let pausedReads = 0;
      let subtitles: unknown;
      let held: Promise<void> | undefined;
      const column = await openVideo(
        page,
        false,
        transcript,
        false,
        { durationMs: 600_000, playerDuration: 600, preferredLanguage },
        async () => {
          await page.route(
            "**/transcripts/clip-evidence/M7lc1UVf-VE*",
            (route) =>
              published
                ? route.fulfill({
                    // As the API answers a page that asks for it (#777).
                    json: encodeCompactClipEvidence({
                      transcriptVersionId: id(0x9203),
                      preferredLanguage,
                      english: NormalizedTranscriptSchema.parse(english),
                      original: NormalizedTranscriptSchema.parse(original),
                    }),
                  })
                : route.fulfill({ status: 404, json: {} }),
          );
          await page.route("**/transcripts/original/M7lc1UVf-VE", (route) =>
            route.fulfill({ json: original }),
          );
          await page.route(
            "**/transcripts/translation/M7lc1UVf-VE**",
            async (route) => {
              const request = route.request();
              if (request.method() === "POST") {
                asked.push("start");
                status = { state: "waiting" };
              }
              const json = {
                language: "ko",
                languageName: "Korean",
                ...status,
              };
              if (request.method() === "GET") {
                if (json.state === "paused") pausedReads += 1;
                await held;
              }
              // A held read may have been given up by then.
              await route.fulfill({ json }).catch(() => undefined);
            },
          );
          await page.route(
            "**/transcripts/translation/M7lc1UVf-VE/cancel",
            (route) => {
              asked.push("cancel");
              // A running translation stops at the worker's next check-in.
              status = {
                state: status.state === "translating" ? "canceling" : "offered",
              };
              return route.fulfill({
                json: { language: "ko", languageName: "Korean", ...status },
              });
            },
          );
          await page.route(
            "**/transcripts/translation/M7lc1UVf-VE/english-subtitles",
            (route) => {
              asked.push("subtitles");
              subtitles = route.request().postDataJSON();
              published = true;
              status = { state: "ready" };
              return route.fulfill({ status: 204 });
            },
          );
        },
      );
      const text = column.getByRole("document", { name: /^Transcript\./ });
      await expect(text).toContainText(lines[0]!);
      return {
        column,
        text,
        asked,
        pausedReads: () => pausedReads,
        strip: column.locator('[data-f="translation"]'),
        now: (next: Status) => (status = next),
        publish: () => {
          published = true;
          status = { state: "ready" };
        },
        subtitles: () => subtitles,
        /** Later status reads wait, then answer with what was true when asked. */
        holdReads: () => {
          let release = () => {};
          held = new Promise((resolve) => (release = resolve));
          return () => {
            held = undefined;
            release();
          };
        },
      };
    }

    test("Translate, its progress, Cancel and the finished English", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "offered" });
      const button = (name: string) =>
        f.strip.getByRole("button", { name, exact: true });
      await expect(f.strip).toContainText("This video is in Korean.");
      // Nothing starts by itself.
      expect(f.asked).toEqual([]);
      await button("Translate to English").click();
      await expect(f.strip).toContainText("Translation is waiting to start");
      await expect(f.text).toContainText(lines[0]!);
      await button("Cancel").click();
      await expect(button("Translate to English")).toBeVisible();
      await button("Translate to English").click();
      expect(f.asked).toEqual(["start", "cancel", "start"]);
      f.now({ state: "translating" });
      await expect(f.strip).toContainText("Translating to English", {
        timeout: 12_000,
      });
      // No time is promised before Whisper has finished a part.
      await expect(f.strip).not.toContainText("left");
      f.now({
        state: "translating",
        progress: { percent: 50, reachedMs: 420_000, elapsedMs: 420_000 },
      });
      await expect(f.strip).toContainText(
        "Translating to English · about 7 min left",
        { timeout: 12_000 },
      );
      await expect(f.strip.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "50",
      );
      f.publish();
      await expect(f.text).toContainText("Hello everyone", { timeout: 12_000 });
      await expect(f.strip).toContainText(
        "Translated from Korean by computer. Check quotes before using them.",
      );
      await expect(f.strip).not.toContainText("pick");
      await button("Show Korean").click();
      await expect(f.text).toContainText(lines[0]!);
      await expect(f.strip).not.toContainText("To pick a clip");
      await button("Show English").click();
      await expect(f.text).toContainText("Hello everyone");
    });

    test("Paused translation has no estimate and follows resumed work", async ({
      page,
    }) => {
      test.setTimeout(45_000);
      const f = await openForeign(page, {
        state: "translating",
        progress: { percent: 50, reachedMs: 420_000, elapsedMs: 420_000 },
      });
      await expect(f.strip).toContainText("about 7 min left");
      await expect(f.strip.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "50",
      );
      f.now({ state: "paused" });
      await expect(f.strip).toContainText("Translation is paused", {
        timeout: 12_000,
      });
      // Observe another actual status read rather than sleeping.
      await expect
        .poll(f.pausedReads, { timeout: 12_000 })
        .toBeGreaterThanOrEqual(2);
      await expect(f.strip).toContainText("Translation is paused");
      await expect(f.strip).not.toContainText("left");
      await expect(f.strip.getByRole("progressbar")).toHaveCount(0);
      await expect(f.text).toContainText(lines[0]!);
      await expect(
        f.strip.getByRole("button", { name: "Cancel" }),
      ).toBeVisible();
      await expect(f.strip.getByRole("button")).toHaveCount(1);
      f.now({
        state: "translating",
        progress: { percent: 25, reachedMs: 60_000, elapsedMs: 65_000 },
      });
      await expect(f.strip).toContainText("Translating to English", {
        timeout: 12_000,
      });
      await expect(f.strip.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "25",
      );
      expect(f.asked).toEqual([]);
      f.publish();
      await expect(f.text).toContainText("Hello everyone", { timeout: 12_000 });
      await expect(f.strip).toContainText(
        "Translated from Korean by computer.",
      );
      expect(f.asked).toEqual([]);
    });

    test("Paused translation has no estimate when first opened", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "paused" });
      await expect(f.strip).toContainText("Translation is paused");
      await expect(f.strip.getByRole("progressbar")).toHaveCount(0);
      await expect(f.strip).not.toContainText("left");
      await expect(f.text).toContainText(lines[0]!);
      f.now({ state: "translating" });
      await expect(f.strip).toContainText("Translating to English", {
        timeout: 12_000,
      });
      await expect(f.strip.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "0",
      );
      await expect(f.strip).not.toContainText("left");
      expect(f.asked).toEqual([]);
    });

    test("Cancel says so at once while the worker is still stopping", async ({
      page,
    }) => {
      const f = await openForeign(page, {
        state: "translating",
        progress: { percent: 40, reachedMs: 60_000, elapsedMs: 60_000 },
      });
      await expect(f.strip.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "40",
      );
      await f.strip.getByRole("button", { name: "Cancel" }).click();
      await expect(f.strip).toContainText("Canceling the translation…");
      await expect(f.strip).not.toContainText("Translating to English");
      await expect(f.strip.getByRole("button")).toHaveCount(0);
      await expect(f.strip.getByRole("progressbar")).toHaveCount(0);
      f.now({ state: "offered" });
      await expect(
        f.strip.getByRole("button", { name: "Translate to English" }),
      ).toBeVisible({ timeout: 12_000 });
      expect(f.asked).toEqual(["cancel"]);
    });

    test("Cancel and Translate show their own answer, not an older or later read", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "translating" });
      const button = (name: string) => f.strip.getByRole("button", { name });
      await expect(button("Cancel")).toBeVisible();
      const reading = page.waitForRequest(
        (request) =>
          request.method() === "GET" &&
          request.url().includes("/transcripts/translation/"),
      );
      const release = f.holdReads();
      // One read from before the click is on its way, still "translating".
      await reading;
      await button("Cancel").click();
      await expect(f.strip).toContainText("Canceling the translation…");
      f.now({ state: "offered" });
      release();
      await expect(button("Translate to English")).toBeVisible({
        timeout: 12_000,
      });
      await expect(f.strip).not.toContainText("Translating to English");
      const releaseAgain = f.holdReads();
      await button("Translate to English").click();
      await expect(f.strip).toContainText("Translation is waiting to start");
      releaseAgain();
    });

    test("no track is named when clips need a Spanish one that is missing", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "translating" }, "es");
      f.publish();
      await expect(f.text).toContainText("Hello everyone", { timeout: 12_000 });
      for (const other of ["Show Korean", "Show English"]) {
        await expect(f.strip).toContainText(
          "Clips can't be picked from these words yet because this video has no Spanish transcript.",
        );
        await expect(f.strip).not.toContainText("To pick a clip");
        await f.strip.getByRole("button", { name: other }).click();
      }
    });

    test("the English shows, and can be switched, when Korean is preferred", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "translating" }, "ko");
      f.publish();
      await expect(f.strip).toContainText(
        "Translated from Korean by computer. Check quotes before using them.",
        { timeout: 12_000 },
      );
      await expect(f.text).toContainText("Hello everyone");
      // Either published track can supply a clip.
      await expect(f.strip).not.toContainText("To pick a clip");
      const tools = page
        .getByRole("complementary", { name: "Player" })
        .locator('[data-f="tools"]');
      const sent: any[] = [];
      await page.route(`**/api/projects/${projectId}/items`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = route.request().postDataJSON();
        sent.push(body);
        const { exportStartMs, exportEndMs, text } = body.clip.selection;
        return route.fulfill({
          status: 201,
          json: LibraryItemSchema.parse({
            id: id(993 + sent.length),
            projectId,
            sourceId: videoId,
            kind: "clip",
            createdBy: userId,
            version: 1,
            createdAt: now,
            updatedAt: now,
            topics: [],
            notes: "",
            content: { startMs: exportStartMs, endMs: exportEndMs, text },
          }),
        });
      });
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value: string) => {
              Reflect.set(window, "copiedCapture", value);
            },
          },
        });
      });
      const logWords = async (
        expected: string,
        trackId: string,
        count: number,
      ) => {
        if (count === 1) {
          // Drag across the displayed English without switching to Korean.
          const start = await transcriptWordPoint(f.text, "Hello");
          const end = await transcriptWordPoint(f.text, "everyone");
          await page.mouse.move(start.x, start.y);
          await page.mouse.down();
          await page.mouse.move(end.x, end.y, { steps: 5 });
          await page.mouse.up();
        } else {
          await f.text.focus();
          await f.text.press("Shift+ArrowRight");
          await f.text.press("Shift+ArrowRight");
        }
        await expect(tools.getByLabel("Selected text")).toHaveText(
          `“${expected}”`,
        );
        await tools.getByRole("button", { name: "Copy with citation" }).click();
        await expect(
          page.getByText("Copied with citation.", { exact: true }),
        ).toBeVisible();
        expect(
          await page.evaluate(() => Reflect.get(window, "copiedCapture")),
        ).toBe(
          `“${expected}”\n0:00.0 – 5:00.0\nA fixture video. YouTube, https://www.youtube.com/watch?v=M7lc1UVf-VE&t=0`,
        );
        const log = tools.getByRole("button", { name: /Log clip/ });
        await expect(log).toBeEnabled();
        await log.click();
        await expect.poll(() => sent.length).toBe(count);
        expect(sent[count - 1].clip.selection).toMatchObject({
          trackId,
          transcriptStartMs: 0,
          transcriptEndMs: 300_000,
        });
        await expect(
          page.getByText(
            "Logged to Research fixture. No export was requested.",
          ),
        ).toBeVisible();
        await f.text.press("Escape");
      };
      await logWords("Hello everyone", english.track.id, 1);
      await f.strip.getByRole("button", { name: "Show Korean" }).click();
      await expect(f.text).toContainText(lines[0]!);
      await expect(f.strip).not.toContainText("To pick a clip");
      await logWords(lines[0]!, original.track.id, 2);
      expect(sent[0].clip.languageEvidence).toMatchObject({
        native: { trackId: original.track.id, text: lines[0] },
        english: { trackId: english.track.id, text: "Hello everyone" },
      });
      expect(sent[1].clip.languageEvidence).toEqual(
        sent[0].clip.languageEvidence,
      );
      await f.strip.getByRole("button", { name: "Show English" }).click();
      await expect(f.text).toContainText("Hello everyone");
      // Opened again later, the preferred language leads.
      await page.reload();
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
      await expect(f.text).toContainText(lines[0]!);
      await f.strip.getByRole("button", { name: "Show English" }).click();
      await expect(f.text).toContainText("Hello everyone");
    });

    test("a failure keeps the original and offers two ways on", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "failed" });
      await expect(f.strip).toContainText(
        "Translation didn't finish. The Korean transcript is still here.",
      );
      await expect(f.text).toContainText(lines[1]!);
      await expect(
        f.strip.getByRole("button", { name: "Add English subtitles" }),
      ).toBeVisible();
      await f.strip.getByRole("button", { name: "Try again" }).click();
      await expect(f.strip).toContainText("Translation is waiting to start");
      expect(f.asked).toEqual(["start"]);
    });

    test("an unsupported language takes English subtitles instead", async ({
      page,
    }) => {
      const f = await openForeign(page, {
        state: "unsupported",
        languageName: "Dzongkha",
      });
      await expect(f.strip).toContainText(
        "This video is in Dzongkha. Research can't translate it.",
      );
      await expect(
        f.strip.getByRole("button", { name: "Translate to English" }),
      ).toHaveCount(0);
      const srt = "1\n00:00:00,000 --> 00:00:02,000\nHello everyone\n";
      await f.strip.getByLabel("English subtitle file").setInputFiles({
        name: "market.srt",
        mimeType: "application/x-subrip",
        buffer: Buffer.from(srt),
      });
      await expect(f.text).toContainText("Hello everyone");
      expect(f.subtitles()).toEqual({ format: "srt", text: srt });
    });

    test("a saved clip opens at its range while the video has no English", async ({
      page,
    }) => {
      const rail = await openClipSource(
        page,
        { startMs: 14_000, endMs: 14_550, text: "A saved moment" },
        1,
        async () => {
          await page.route(
            "**/transcripts/clip-evidence/M7lc1UVf-VE",
            (route) => route.fulfill({ status: 404, json: {} }),
          );
          await page.route("**/transcripts/original/M7lc1UVf-VE", (route) =>
            route.fulfill({ json: original }),
          );
          await page.route("**/transcripts/translation/M7lc1UVf-VE", (route) =>
            route.fulfill({
              json: {
                language: "ko",
                languageName: "Korean",
                state: "offered",
              },
            }),
          );
        },
      );
      const tools = rail.locator('[data-f="tools"]');
      await expect(
        tools.getByRole("textbox", { name: /^In time/ }),
      ).toHaveValue("0:14.0");
      await expect(
        tools.getByRole("textbox", { name: /^Out time/ }),
      ).toHaveValue("0:14.55");
      // The Korean words are for reading: none are claimed as the clip's.
      await expect(tools.getByLabel("Selected text")).toHaveCount(0);
      await expect(
        page.getByText(/Exact transcript selection is unavailable/),
      ).toBeVisible();
      await expect(
        page.getByRole("document", { name: /^Transcript\./ }),
      ).toContainText(lines[0]!);
      await expect(page.locator('[data-f="translation"]')).toContainText(
        "This video is in Korean.",
      );
    });

    test("the message uses the strip's width and the buttons are readable", async ({
      page,
    }) => {
      const f = await openForeign(page, { state: "failed" });
      await expect(f.strip).toBeVisible();
      await expect(f.strip.getByLabel("English subtitle file")).toBeHidden();
      const measure = () =>
        f.strip.evaluate((node) => {
          const message = node.firstElementChild as HTMLElement;
          const strip = node.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(message);
          const words = [...range.getClientRects()];
          // Its length on one line, whatever the strip allows.
          const probe = message.cloneNode(true) as HTMLElement;
          probe.style.cssText =
            "position:absolute;visibility:hidden;white-space:nowrap";
          node.append(probe);
          const natural = probe.getBoundingClientRect().width;
          probe.remove();
          const style = getComputedStyle(node);
          const room =
            node.clientWidth -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight);
          return {
            lines: new Set(words.map((box) => Math.round(box.top))).size,
            fits: natural <= room,
            inside: [...node.querySelectorAll("button")].every((button) => {
              const box = button.getBoundingClientRect();
              return box.left >= strip.left && box.right <= strip.right;
            }),
          };
        });
      for (const width of [1600, 1280, 1000]) {
        await page.setViewportSize({ width, height: 800 });
        const seen = await measure();
        expect(seen.inside, `${width}: buttons inside`).toBe(true);
        if (seen.fits) expect(seen.lines, `${width}: one line`).toBe(1);
      }
      const contrast = await f.strip.locator("button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const style = getComputedStyle(button);
          const light = (color: string) => {
            const [r, g, b] = color
              .match(/[\d.]+/g)!
              .slice(0, 3)
              .map((part) => {
                const c = Number(part) / 255;
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
              }) as [number, number, number];
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const [a, b] = [
            light(style.color),
            light(style.backgroundColor),
          ].sort((x, y) => y - x) as [number, number];
          return (a + 0.05) / (b + 0.05);
        }),
      );
      expect(contrast).toHaveLength(2);
      for (const ratio of contrast) expect(ratio).toBeGreaterThan(4.5);
    });

    // The strip sits in the column that #794 keeps clear of the player.
    for (const [viewport, zoom] of [
      [{ width: 760, height: 768 }, "1"],
      [{ width: 760, height: 768 }, "1.25"],
      [{ width: 608, height: 614 }, "1"],
    ] as const)
      test(`the strip stays clear of the player at ${viewport.width}x${viewport.height}, zoom ${zoom}`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const f = await openForeign(page, { state: "failed" });
        await page.evaluate((value) => {
          document.documentElement.style.zoom = value;
        }, zoom);
        const covered = () =>
          f.column
            .locator(
              '[data-f="translation"] button, [data-f="translation"] > span, [data-f$="match"], [data-f="search"]',
            )
            .evaluateAll((parts) =>
              parts.flatMap((part) => {
                const box = part.getBoundingClientRect();
                const y = box.top + box.height / 2;
                return [box.left + 4, box.right - 4].every((x) =>
                  part.contains(document.elementFromPoint(x, y)),
                )
                  ? []
                  : [part.textContent || part.getAttribute("aria-label")];
              }),
            );
        const search = f.column.getByRole("textbox", {
          name: "Search transcript",
        });
        await search.fill(lines[0]!.split(" ")[0]!);
        await expect(f.column.getByText("1 of 1")).toBeVisible();
        await expect(f.strip.getByRole("button")).toHaveCount(2);
        expect(await covered(), "didn't finish").toEqual([]);
        await f.strip.getByRole("button", { name: "Try again" }).click();
        await expect(f.strip).toContainText("Translation is waiting to start");
        f.publish();
        await expect(f.strip).toContainText("Translated from Korean", {
          timeout: 12_000,
        });
        // The translation warning remains visible when showing the original.
        await f.strip.getByRole("button", { name: "Show Korean" }).click();
        await expect(f.strip).not.toContainText("To pick a clip");
        expect(await covered(), "translated").toEqual([]);
      });
  });

  test.describe("captions and measured words (#716)", () => {
    const count = 60;
    const phrase = (i: number, pauses = true) => [
      "Line",
      `number${i}`,
      i % 20 === 5 ? "canopy" : "shade",
      "cover",
      // Speech without pauses merges into tall blocks of about 40 seconds.
      ...(pauses
        ? []
        : "where people talk on and on without a break".split(" ")),
    ];
    /** Automatic captions, then the same words 100 ms later as measured. */
    const publish = (timed: boolean, pauses = true) => {
      const track = {
        ...transcript.transcript.track,
        id: id(timed ? 0x9002 : 0x9001),
        source: "youtube-auto",
        timingPrecision: timed ? "word" : "estimated",
        version: timed ? 2 : 1,
        contentSha256: (timed ? "b" : "a").repeat(64),
        ...(timed
          ? {
              alignment: {
                artifactId: "vera-word-timing/fixture",
                fingerprint: "c".repeat(64),
                sourceContentSha256: "a".repeat(64),
              },
            }
          : {}),
      };
      const step = pauses ? 500 : 300;
      const start = (i: number, k = 0) => 4_000 * i + step * k;
      const english = {
        track,
        segments: Array.from({ length: count }, (_, i) => ({
          id: id(0xa000 + i),
          trackId: track.id,
          ordinal: i,
          startMs: start(i),
          endMs: start(i) + (pauses ? 3_000 : 4_000),
          text: phrase(i, pauses).join(" "),
        })),
        tokens: Array.from({ length: count }, (_, i) =>
          phrase(i, pauses).map((text, k) => ({
            id: id(0xb000 + i * 20 + k),
            segmentId: id(0xa000 + i),
            ordinal: i * 20 + k,
            text,
            startMs: start(i, k) + (timed ? 100 : 0),
            endMs: start(i, k) + step,
            ...(timed
              ? { alignmentStatus: "acoustic" }
              : { endTiming: "derived" }),
          })),
        ).flat(),
      };
      return {
        transcriptVersionId: id(timed ? 0x9102 : 0x9101),
        preferredLanguage: "en",
        english,
        original: english,
      };
    };
    /** Open the video on its captions, or on words measured already. */
    async function openCaptions(
      page: Page,
      desktop = false,
      pauses = true,
      clip?: { startMs: number; endMs: number },
      timed = false,
    ) {
      const column = await openVideo(
        page,
        true,
        transcript,
        false,
        // Logging needs a verified member, which the desktop fixture has.
        desktop ? { durationMs: 600_000, playerDuration: 600 } : undefined,
        async (items) => {
          if (clip)
            items.push(
              LibraryItemSchema.parse({
                kind: "clip",
                id: id(700),
                projectId,
                sourceId: videoId,
                createdBy: userId,
                content: clip,
                topics: [],
                notes: "",
                version: 1,
                createdAt: now,
                updatedAt: now,
              }),
            );
          await page.route(
            "**/transcripts/clip-evidence/M7lc1UVf-VE*",
            (route) => route.fulfill({ json: publish(timed, pauses) }),
          );
        },
      );
      const text = column.getByRole("document", { name: /^Transcript\./ });
      await expect(text).toContainText("Line number0 shade cover");
      return {
        column,
        text,
        tools: page.locator('[data-f="tools"]'),
        rail: page.getByRole("complementary", { name: "Player" }),
        /** The next read finds the same words with measured times. */
        publishTiming() {
          timed = true;
        },
      };
    }
    // #1290: enough words to exceed the staged transcript draw, a genuine
    // silent gap, and room before/after the spoken transcript in the player.
    const longPublication = (timed: boolean) => {
      const publication = publish(timed);
      const track = timed
        ? publication.english.track
        : { ...publication.english.track, timingPrecision: "cue" };
      const words = (i: number) => [
        `caption${i}`,
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "seven",
        "eight",
        "nine",
      ];
      const start = (i: number) => 2_000 + i * 4_000 + (i >= 301 ? 6_000 : 0);
      const segments = Array.from({ length: 400 }, (_, i) => ({
        id: id(0xa000 + i),
        trackId: track.id,
        ordinal: i,
        startMs: start(i),
        endMs: start(i) + 3_000,
        text: words(i).join(" "),
      }));
      const english = {
        track,
        segments,
        tokens: segments.flatMap((segment, i) =>
          words(i).map((text, k) => ({
            id: id(0xb000 + i * 20 + k),
            segmentId: segment.id,
            ordinal: i * 20 + k,
            text,
            ...(timed
              ? {
                  startMs: start(i) + k * 250,
                  endMs: start(i) + (k + 1) * 250,
                  alignmentStatus: "acoustic",
                }
              : {}),
          })),
        ),
      };
      return { ...publication, english, original: english };
    };
    const momentTimes = [
      1_202_350, 1_206_000, 1_208_500, 1_211_000, 1_000, 1_700_000,
    ];
    async function openMomentTranscript(
      page: Page,
      timed: boolean,
      hold?: Promise<void>,
      desktop = false,
    ) {
      const column = await openVideo(
        page,
        true,
        transcript,
        false,
        desktop ? { durationMs: 1_800_000, playerDuration: 1800 } : undefined,
        async () => {
          if (!desktop)
            await page.route("https://www.youtube.com/iframe_api", (route) =>
              route.fulfill({
                contentType: "application/javascript",
                body: youtubeApiStub
                  .replace(
                    "getDuration(){return 600}",
                    "getDuration(){return 1800}",
                  )
                  .replace(
                    "window.__veraSeekCalls=[];",
                    "window.__veraSeekCalls=[];window.__veraPlayCalls=0;",
                  )
                  .replace(
                    "playVideo(){",
                    "playVideo(){window.__veraPlayCalls++;",
                  ),
              }),
            );
          await page.route(`**/sources/${videoId}/youtube-details`, (route) =>
            route.fulfill({
              json: {
                sourceId: videoId,
                title: "A fixture video",
                reason: null,
                url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
                moments: momentTimes.map((timecodeMs, i) => ({
                  id: id(900 + i),
                  timecodeMs,
                  note: `Moment ${i}`,
                  authorId: userId,
                  authorName: "Fixture Researcher",
                  createdAt: now,
                })),
              },
            }),
          );
          await page.route(
            "**/transcripts/clip-evidence/M7lc1UVf-VE*",
            async (route) => {
              await hold;
              await route.fulfill({ json: longPublication(timed) });
            },
          );
          // This immutable publication is still current on a refresh. Without
          // its version receipt the reader must rebuild the word map, which
          // legitimately invalidates an in-flight flash.
          await page.route(
            "**/transcripts/clip-evidence-version/M7lc1UVf-VE",
            (route) =>
              route.fulfill({
                json: {
                  transcriptVersionId: id(timed ? 0x9102 : 0x9101),
                  preferredLanguage: "en",
                  translationVersionIds: [],
                },
              }),
          );
        },
      );
      const text = column.getByRole("document", { name: /^Transcript\./ });
      const rail = page.getByRole("complementary", { name: "Player" });
      return {
        text,
        rail,
        scroller: text.locator("xpath=.."),
        amber: text.locator(
          '[data-c][style*="244, 225, 185"], [data-c][style*="#f4e1b9"]',
        ),
        cue: (i: number) =>
          rail.getByRole("button", {
            name: new RegExp(`^Cue the player to .*Moment ${i}(?:$|[,.])`),
          }),
      };
    }

    for (const timed of [false, true]) {
      test(`saved moment transcript: late paused cue, gap and endpoints (${timed ? "word" : "caption"} timing)`, async ({
        page,
      }) => {
        await page.emulateMedia({
          reducedMotion: timed ? "reduce" : "no-preference",
        });
        const f = await openMomentTranscript(page, timed);
        await expect(f.text).toContainText("caption0");
        const scrollTop = () => f.scroller.evaluate((node) => node.scrollTop);
        const resetScroll = () =>
          f.scroller.evaluate((node) => {
            node.scrollTop = 0;
          });
        const expected = (i: number) =>
          `caption${i} one two three four five six seven eight nine`;
        const flash = async (i: number, phrase: string) => {
          const cue = f.cue(i);
          await cue.click();
          // The amber phase lasts only 650 ms. Sample the text and geometry
          // together, before unrelated player assertions, so a fade between
          // separate browser calls cannot masquerade as a failed scroll.
          await expect
            .poll(
              () =>
                f.amber.evaluateAll((runs) => {
                  const view = runs[0]
                    ?.closest('[role="document"]')
                    ?.parentElement?.getBoundingClientRect();
                  return {
                    phrase: runs.map((run) => run.textContent).join(""),
                    visible:
                      !!view &&
                      runs.every((run) => {
                        const rect = run.getBoundingClientRect();
                        return (
                          rect.top >= view.top && rect.bottom <= view.bottom
                        );
                      }),
                  };
                }),
              { intervals: [20, 50, 100] },
            )
            .toEqual({ phrase, visible: true });
          await expect(cue).toBeFocused();
          await expect(
            f.rail.getByRole("button", { name: "Play", exact: true }),
          ).toBeVisible();
          await expect
            .poll(() => seeks(page).then((calls) => calls.at(-1)))
            .toBe(momentTimes[i]! / 1000);
        };
        await resetScroll();
        await flash(0, timed ? "one" : expected(300));
        expect(await scrollTop()).toBeGreaterThan(300);
        expect(
          await f.scroller.evaluate(
            (node) => getComputedStyle(node).scrollBehavior,
          ),
        ).toBe("auto");
        // The same moment restarts its flash, and the user may read elsewhere.
        await expect(f.amber).toHaveCount(0);
        await resetScroll();
        await flash(0, timed ? "one" : expected(300));
        await resetScroll();
        await expect(f.amber).toHaveCount(0);
        expect(await scrollTop()).toBe(0);
        await flash(1, expected(300));
        await flash(2, expected(300)); // equal gap distance: earlier line
        await flash(3, expected(301));
        await flash(4, expected(0));
        await flash(5, expected(399));
        expect(
          await page.evaluate(() => Reflect.get(window, "__veraPlayCalls")),
        ).toBe(0);
        expect(await seeks(page)).toEqual(
          [momentTimes[0], ...momentTimes].map((ms) => ms! / 1000),
        );
      });
    }

    test("saved moment transcript: selection and both marks survive a cue", async ({
      page,
    }) => {
      const f = await openMomentTranscript(page, true, undefined, true);
      await expect(f.text).toContainText("caption0");
      await f.text.focus();
      await f.text.press("Shift+ArrowRight");
      await f.text.press("Shift+ArrowRight");
      const tools = page.locator('[data-f="tools"]');
      const input = tools.getByRole("textbox", { name: /^In time/ });
      const output = tools.getByRole("textbox", { name: /^Out time/ });
      const blue = f.text.locator(
        '[data-c][style*="#b9d3f5"], [data-c][style*="185, 211, 245"]',
      );
      await expect(input).toBeVisible();
      await expect(output).toBeVisible();
      const selection = (await blue.allTextContents()).join("");
      expect(selection.trim()).not.toBe("");
      const marks = [await input.inputValue(), await output.inputValue()];
      await f.cue(0).click();
      await expect(f.amber).toHaveText("one");
      expect((await blue.allTextContents()).join("")).toBe(selection);
      // Before the first word cues the entire first caption, including the
      // selected words. Preserve blue and show the amber edge on that overlap.
      await f.cue(4).click();
      await expect
        .poll(() => f.amber.allTextContents().then((runs) => runs.join("")))
        .toBe("caption0 one two three four five six seven eight nine");
      await expect(blue.first()).toHaveCSS("box-shadow", /inset/);
      expect((await blue.allTextContents()).join("")).toBe(selection);
      await expect(input).toHaveValue(marks[0]!);
      await expect(output).toHaveValue(marks[1]!);
      await expect(
        f.rail.getByRole("button", { name: "Play", exact: true }),
      ).toBeVisible();
    });

    test("saved moment transcript: loading cue is never replayed on readiness", async ({
      page,
    }) => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        const f = await openMomentTranscript(page, false, hold);
        await expect(f.text).toHaveCount(0);
        await f.cue(0).click();
        await expect.poll(() => seeks(page)).toEqual([momentTimes[0]! / 1000]);
        release();
        await expect(f.text).toContainText("caption0");
        await expect(f.text).toContainText("caption399");
        await expect(f.amber).toHaveCount(0);
        expect(await f.scroller.evaluate((node) => node.scrollTop)).toBe(0);
        await f.cue(0).click();
        await expect(f.amber.first()).toBeVisible();
      } finally {
        release();
      }
    });

    const at = (page: Page, seconds: number) =>
      page.evaluate((time) => {
        Reflect.get(window, "__veraPlayers")[0].time = time;
      }, seconds);
    const highlighted = (page: Page) =>
      page
        .locator('.video-transcript [data-c][style*="#dfe3e8"]')
        .or(
          page.locator(
            '.video-transcript [data-c][style*="rgb(223, 227, 232)"]',
          ),
        );

    /** What the browser has shaded as the caption being spoken. */
    const playingLine = (page: Page) =>
      page.evaluate(() =>
        [...(CSS.highlights.get("playing-line") ?? [])].map(String).join(""),
      );

    test("the caption being spoken is shaded and followed", async ({
      page,
    }) => {
      const { text, rail } = await openCaptions(page);
      expect(await playingLine(page)).toBe("");
      await rail.getByRole("button", { name: "Play", exact: true }).click();
      await at(page, 160.7);
      await expect
        .poll(() => playingLine(page))
        .toBe("Line number40 shade cover");
      const scroller = text.locator("xpath=..");
      expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(
        300,
      );
      // Nothing is being said between this caption and the next.
      await at(page, 163.5);
      await expect.poll(() => playingLine(page)).toBe("");
      await at(page, 164.2);
      await expect
        .poll(() => playingLine(page))
        .toBe("Line number41 shade cover");
      // Scrolling away to read is respected until playback is sought again.
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      for (const [seconds, shown] of [
        [165.9, "2:45.9"],
        [167.2, "2:47.2"],
        [168.2, "2:48.2"],
      ] as const) {
        await at(page, seconds);
        await expect(rail).toContainText(shown);
      }
      await expect
        .poll(() => playingLine(page))
        .toBe("Line number42 shade cover");
      expect(await scroller.evaluate((node) => node.scrollTop)).toBe(0);
    });

    /** Whether the whole shaded caption is inside the scrolling transcript. */
    const lineShown = (page: Page) =>
      page.evaluate(() => {
        const ranges = [...(CSS.highlights.get("playing-line") ?? [])];
        const scroller = document.querySelector(
          '.video-transcript [role="document"]',
        )!.parentElement!;
        const view = scroller.getBoundingClientRect();
        return (
          ranges.length > 0 &&
          ranges.every((range) => {
            const box = (range as Range).getBoundingClientRect();
            return box.top >= view.top && box.bottom <= view.bottom;
          })
        );
      });

    test("the shaded caption stays in view through speech without pauses", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 520 });
      const { text, rail } = await openCaptions(page, false, false);
      await rail.getByRole("button", { name: "Play", exact: true }).click();
      const scroller = text.locator("xpath=..");
      for (let i = 0; i < 25; i++) {
        await at(page, 4 * i + 1);
        await expect
          .poll(() => playingLine(page))
          .toBe(phrase(i, false).join(" "));
        expect(await lineShown(page), `caption ${i}`).toBe(true);
      }
      expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(
        0,
      );
    });

    test("seeking into a pause follows the next caption", async ({ page }) => {
      const { text, rail } = await openCaptions(page);
      await rail.getByRole("button", { name: "Play", exact: true }).click();
      await at(page, 160.7);
      await expect
        .poll(() => playingLine(page))
        .toBe("Line number40 shade cover");
      await text.locator("xpath=..").evaluate((node) => {
        node.scrollTop = 0;
      });
      for (const [seconds, shown] of [
        [203.2, "3:23.2"],
        [203.8, "3:23.8"],
      ] as const) {
        await at(page, seconds);
        await expect(rail).toContainText(shown);
      }
      expect(await playingLine(page)).toBe("");
      await at(page, 204.3);
      await expect
        .poll(() => playingLine(page))
        .toBe("Line number51 shade cover");
      expect(await lineShown(page)).toBe(true);
    });

    test("Find and its match reach the caption without word times", async ({
      page,
    }) => {
      const { column, text } = await openCaptions(page);
      const find = column.getByRole("textbox", { name: "Search transcript" });
      await find.fill("line number45 canopy");
      await expect(column.getByText("1 of 1", { exact: true })).toBeVisible();
      const match = text.getByText(/number45/).first();
      await expect(match).not.toBeInViewport();
      expect(await seeks(page)).toEqual([]);
      await find.press("Enter");
      // Caption 45 starts at 180 s.
      await expect.poll(() => seeks(page)).toEqual([180]);
      await expect(match).toBeInViewport();
      await expect(find).toHaveValue("line number45 canopy");
      await expect(highlighted(page)).toHaveCount(0);
    });

    test("scrolling away while timed words play is respected until playback catches up", async ({
      page,
    }) => {
      const { text, rail } = await openCaptions(
        page,
        false,
        true,
        undefined,
        true,
      );
      await rail.getByRole("button", { name: "Play", exact: true }).click();
      await at(page, 160.7);
      await expect(highlighted(page)).toHaveText("number40");
      const scroller = text.locator("xpath=..");
      const top = () => scroller.evaluate((node) => node.scrollTop);
      const followed = await top();
      expect(followed).toBeGreaterThan(300);
      /** Scroll so the playing word sits `y` pixels below the top edge. */
      const place = async (y: number) => {
        const word = (await highlighted(page).boundingBox())!;
        const view = (await scroller.boundingBox())!;
        await scroller.evaluate(
          (node, by) => {
            node.scrollTop += by;
          },
          word.y - view.y - y,
        );
        return top();
      };
      // Steps stay under two seconds: a longer one would count as a seek.
      // No word plays in the pause between two captions.
      const playOn = async (words: [number, string?][]) => {
        for (const [seconds, word] of words) {
          await at(page, seconds);
          if (word) await expect(highlighted(page)).toHaveText(word);
          else await expect(highlighted(page)).toHaveCount(0);
        }
      };
      // Reading further up: every new word leaves the text where it is.
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      await playOn([
        [161.2, "shade"],
        [161.7, "cover"],
        [163.2],
        [164.2, "Line"],
      ]);
      expect(await top()).toBe(0);
      // A nudge that keeps the playing word on screen is not undone either.
      await playOn([[80.7, "number20"]]);
      const nudged = await place(10);
      await playOn([
        [81.2, "shade"],
        [81.7, "cover"],
      ]);
      expect(await top()).toBe(nudged);
      // Further down: playback comes in from the top edge without a jump.
      const ahead = await place(-30);
      expect(ahead).toBeGreaterThan(nudged);
      for (let i = 21; i < 27; i++) {
        await playOn([
          [4 * i - 0.8],
          [4 * i + 0.7, `number${i}`],
          [4 * i + 1.7, "cover"],
        ]);
        expect(await top()).toBe(ahead);
      }
      const word = (await highlighted(page).boundingBox())!;
      const view = (await scroller.boundingBox())!;
      expect(word.y).toBeGreaterThan(view.y);
      // Seeking is the reader asking to go there.
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      await playOn([[160.7, "number40"]]);
      expect(await top()).toBeGreaterThan(300);
    });

    test("replaying a short clip shows its words after scrolling away (#694)", async ({
      page,
    }) => {
      const { text, rail } = await openCaptions(
        page,
        false,
        true,
        { startMs: 160_600, endMs: 162_100 },
        true,
      );
      const scroller = text.locator("xpath=..");
      const clip = rail.getByRole("button", {
        name: /^Clip 2:40\.6 to 2:42\.1/,
      });
      const play = rail.getByRole("button", { name: "Play", exact: true });
      const wordShown = async () => {
        const word = (await highlighted(page).boundingBox())!;
        const view = (await scroller.boundingBox())!;
        return word.y >= view.y && word.y + word.height <= view.y + view.height;
      };
      await clip.click();
      await expect(highlighted(page)).toHaveText("number40");
      await expect.poll(wordShown).toBe(true);
      // It plays to its Out, only 1.5 seconds on, and stops there.
      await at(page, 161.7);
      await expect(highlighted(page)).toHaveText("cover");
      await at(page, 162.2);
      await expect(play).toBeVisible();
      await scroller.evaluate((node) => {
        node.scrollTop = 0;
      });
      await clip.click();
      await expect(highlighted(page)).toHaveText("number40");
      await expect.poll(wordShown).toBe(true);
    });

    test("a clip logged as timing arrives keeps its passage to log again", async ({
      page,
    }) => {
      const { text, tools, rail, publishTiming } = await openCaptions(
        page,
        true,
      );
      await text.focus();
      await text.press("Shift+ArrowRight");
      await text.press("Shift+ArrowRight");
      const topics = rail.getByRole("textbox", { name: /Topics/ });
      await topics.fill("Heat");
      const versions: string[] = [];
      await page.route(`**/api/projects/${projectId}/items`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = route.request().postDataJSON();
        versions.push(body.publication.transcriptVersionId);
        if (versions.length === 1)
          return route.fulfill({
            status: 409,
            json: {
              error: {
                code: "conflict",
                message:
                  "Published clip evidence changed or is unavailable. Reload the transcript and reselect before logging.",
                retryable: false,
              },
            },
          });
        const { exportStartMs, exportEndMs, text } = body.clip.selection;
        return route.fulfill({
          status: 201,
          json: LibraryItemSchema.parse({
            id: id(993),
            projectId,
            sourceId: videoId,
            kind: "clip",
            createdBy: userId,
            version: 1,
            createdAt: now,
            updatedAt: now,
            topics: [],
            notes: "",
            content: { startMs: exportStartMs, endMs: exportEndMs, text },
          }),
        });
      });
      const log = tools.getByRole("button", { name: /Log clip/ });
      await expect(log).toBeEnabled();
      const approximate = page.locator('[data-f="approximate-times"]');
      await expect(approximate).toHaveText(
        "Approximate times. Clips from English videos tighten overnight.",
      );
      publishTiming();
      await log.click();
      await expect(
        tools.getByRole("textbox", { name: /^In time/ }),
      ).toHaveValue("0:00.1");
      await expect(tools.getByLabel("Selected text")).toHaveText(
        "“Line number0”",
      );
      await expect(topics).toHaveValue("Heat");
      await expect(approximate).toHaveCount(0);
      await expect(
        page.getByText(/Word timing arrived.*not logged/u),
      ).toBeVisible();
      await log.click();
      await expect(
        rail.getByText("Logged to Research fixture. No export was requested."),
      ).toBeVisible();
      expect(versions).toEqual([id(0x9101), id(0x9102)]);
    });

    test("a publication the server refuses is read again although its version is the same (#694)", async ({
      page,
    }) => {
      const { text, tools } = await openCaptions(page, true);
      let evidence: ReturnType<typeof publish> | undefined = publish(false);
      let downloads = 0;
      await page.route("**/transcripts/clip-evidence/M7lc1UVf-VE*", (route) => {
        downloads += 1;
        return evidence
          ? route.fulfill({ json: evidence })
          : route.fulfill({
              status: 404,
              json: {
                error: {
                  code: "not_found",
                  message: "No active transcript found.",
                  retryable: false,
                },
              },
            });
      });
      await page.route(
        "**/transcripts/clip-evidence-version/M7lc1UVf-VE",
        (route) =>
          route.fulfill({
            json: {
              transcriptVersionId: id(0x9101),
              preferredLanguage: "en",
              translationVersionIds: [],
            },
          }),
      );
      await page.route(`**/api/projects/${projectId}/items`, (route) =>
        route.request().method() !== "POST"
          ? route.fallback()
          : route.fulfill({
              status: 409,
              json: {
                error: {
                  code: "conflict",
                  message:
                    "Published clip evidence changed or is unavailable. Reload the transcript and reselect before logging.",
                  retryable: false,
                },
              },
            }),
      );
      await text.focus();
      await text.press("Shift+ArrowRight");
      // Its stored files can no longer be read, so logging on it cannot work.
      evidence = undefined;
      await tools.getByRole("button", { name: /Log clip/ }).click();
      await expect.poll(() => downloads).toBeGreaterThan(0);
      await expect(text).toHaveCount(0);
    });

    test("a range marked while waiting for captions survives their arrival", async ({
      page,
    }) => {
      let ready = false;
      await openVideo(
        page,
        true,
        transcript,
        false,
        { durationMs: 600_000, playerDuration: 600 },
        async () => {
          await page.route(
            "**/transcripts/clip-evidence/M7lc1UVf-VE*",
            (route) =>
              ready
                ? route.fulfill({ json: publish(true) })
                : route.fulfill({ status: 503, json: {} }),
          );
        },
      );
      const rail = page.getByRole("complementary", { name: "Player" });
      const tools = rail.locator('[data-f="tools"]');
      await rail.getByRole("button", { name: "Mark In at playhead" }).click();
      await rail.getByRole("slider", { name: "Seek" }).press("ArrowRight");
      await rail.getByRole("button", { name: "Mark Out at playhead" }).click();
      const topics = rail.getByRole("textbox", { name: /Topics/ });
      await topics.fill("Heat");
      await expect(
        page.getByRole("region", { name: "Transcript" }),
      ).toContainText("Trying again automatically.");
      ready = true;
      // A failed publication read backs off to the four-second refresh
      // cadence, plus the polling tick and rendering. Keep the actual arrival
      // and all draft assertions, but allow multiple retry ticks on a busy host.
      await expect(
        page.getByRole("document", { name: /^Transcript\./ }),
      ).toContainText("Line number0 shade cover", { timeout: 12_000 });
      await expect(
        tools.getByRole("textbox", { name: /^In time/ }),
      ).toHaveValue("0:00.0");
      await expect(
        tools.getByRole("textbox", { name: /^Out time/ }),
      ).toHaveValue("0:05.0");
      await expect(topics).toHaveValue("Heat");
    });

    test("an uncertain save is retried on the captions it was made from", async ({
      page,
    }) => {
      const { text, tools, rail, publishTiming } = await openCaptions(
        page,
        true,
      );
      await text.focus();
      await text.press("Shift+ArrowRight");
      const writes: unknown[] = [];
      await page.route(`**/api/projects/${projectId}/items`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = route.request().postDataJSON();
        writes.push(body);
        if (writes.length === 1)
          return route.fulfill({ status: 503, json: {} });
        const { exportStartMs, exportEndMs, text } = body.clip.selection;
        return route.fulfill({
          status: 201,
          json: LibraryItemSchema.parse({
            id: id(993),
            projectId,
            sourceId: videoId,
            kind: "clip",
            createdBy: userId,
            version: 1,
            createdAt: now,
            updatedAt: now,
            topics: [],
            notes: "",
            content: { startMs: exportStartMs, endMs: exportEndMs, text },
          }),
        });
      });
      const log = tools.getByRole("button", { name: /Log clip/ });
      await log.click();
      const retry = rail.getByText(
        "Retry the unchanged clip to reconcile the previous save.",
      );
      await expect(retry).toBeVisible();
      publishTiming();
      await log.click();
      await expect(
        rail.getByText("Logged to Research fixture. No export was requested."),
      ).toBeVisible();
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
    });
  });

  test("logs a transcript passage when no video length is known (#271)", async ({
    page,
  }) => {
    // Offline: nothing was saved and the player never reports a length.
    const column = await openVideo(page, true, transcript, false, {
      playerDuration: 0,
    });
    const tools = page
      .getByRole("complementary", { name: "Player" })
      .locator('[data-f="tools"]');
    const transcriptText = column.getByRole("document", {
      name: /^Transcript\./,
    });
    await transcriptText.focus();
    await transcriptText.press("Shift+ArrowRight");
    await transcriptText.press("Shift+ArrowRight");
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "0:14.0",
    );
    await expect(tools.getByText(/known video duration/)).toHaveCount(0);
    await expect(tools.getByRole("button", { name: /Log clip/ })).toBeEnabled();
  });

  test("RS-DF-24 capture uses recorded duration and locks exact uncertain log draft", async ({
    page,
  }) => {
    const column = await openVideo(page, true, transcript, false, {
      durationMs: 600_000,
      playerDuration: 0,
    });
    const rail = page.getByRole("complementary", { name: "Player" });
    const markIn = rail.getByRole("button", { name: "Mark In at playhead" });
    const markOut = rail.getByRole("button", { name: "Mark Out at playhead" });
    const scrub = rail.getByRole("slider", { name: "Seek" });
    const tools = rail.locator('[data-f="tools"]');
    await expect(scrub).toHaveAttribute("aria-valuemax", "600");
    await expect(markIn).not.toHaveAttribute("aria-disabled", "true");
    await markIn.click();
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "0:00.0",
    );
    await scrub.press("ArrowRight");
    await markOut.click();
    await expect(tools.getByRole("textbox", { name: /^Out time/ })).toHaveValue(
      "0:05.0",
    );
    await tools.getByRole("button", { name: "Clear" }).click();
    const transcriptText = column.getByRole("document", {
      name: /^Transcript\./,
    });
    await transcriptText.focus();
    await transcriptText.press("Shift+ArrowRight");
    await transcriptText.press("Shift+ArrowRight");
    const input = tools.getByRole("textbox", { name: /^In time/ });
    const output = tools.getByRole("textbox", { name: /^Out time/ });
    const log = tools.getByRole("button", { name: /Log clip/ });
    await expect(input).toHaveValue("0:14.0");
    await expect(output).toHaveValue("0:14.55");
    await expect(log).toBeEnabled();
    const writes: unknown[] = [];
    await page.route(`**/api/projects/${projectId}/items`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postDataJSON();
      writes.push(body);
      if (writes.length === 1) return route.fulfill({ status: 503, json: {} });
      const item = LibraryItemSchema.parse({
        id: id(993),
        projectId,
        sourceId: videoId,
        kind: "clip",
        createdBy: userId,
        version: 1,
        createdAt: now,
        updatedAt: now,
        topics: [],
        notes: "",
        content: { startMs: 14000, endMs: 14550, text: "We measured" },
      });
      return route.fulfill({ status: 201, json: item });
    });
    await log.click();
    await expect(
      rail.getByText(
        "Retry the unchanged clip to reconcile the previous save.",
      ),
    ).toBeVisible();
    await expect(markIn).toHaveAttribute("aria-disabled", "true");
    await expect(markOut).toHaveAttribute("aria-disabled", "true");
    const start = rail.locator('[data-f="startclip"]').first();
    await expect(start).toHaveAttribute("aria-disabled", "true");
    await start.hover();
    await expect(rail.getByRole("tooltip")).toHaveText(
      "Retry the unchanged clip before starting another.",
    );
    await start.press("Enter");
    await expect(
      rail.getByRole("status").filter({
        hasText: "Retry the unchanged clip before starting another.",
      }),
    ).toBeVisible();
    await markIn.focus();
    await markIn.press("Enter");
    await expect(input).toHaveValue("0:14.0");
    await expect(output).toHaveValue("0:14.55");
    expect(writes).toHaveLength(1);
    // Keep the same uncertain idempotency key and payload on explicit retry.
    await log.click();
    await expect(
      rail.getByText("Logged to Research fixture. No export was requested."),
    ).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
  });

  /** Whether a person can see all of an element, not only that it exists. */
  const inFullView = (target: Locator) =>
    target.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].every(({ left, right, top, bottom }) =>
        [left + 2, (left + right) / 2, right - 2].every((x) => {
          const hit = document
            .elementsFromPoint(x, (top + bottom) / 2)
            .find((seen) => getComputedStyle(seen).pointerEvents !== "none");
          return (
            x < innerWidth &&
            (node.contains(hit!) ||
              // A tip lets the pointer through, so ask its own box instead.
              (getComputedStyle(node).pointerEvents === "none" &&
                x < node.parentElement!.getBoundingClientRect().right))
          );
        }),
      );
    });

  for (const [name, viewport, zoom] of [
    ["760x768", { width: 760, height: 768 }, "1"],
    // As the whole-window check imitates zoom, and as browser zoom does it.
    ["760x768 with 125% zoom", { width: 760, height: 768 }, "1.25"],
    ["760x768 with 125% browser zoom", { width: 608, height: 614 }, "1"],
  ] as const)
    test(`#794 nothing in the transcript column is under the player at ${name}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const column = await openVideo(page, true);
      await page.evaluate((value) => {
        document.documentElement.style.zoom = value;
      }, zoom);
      const search = column.getByRole("textbox", { name: "Search transcript" });
      await search.fill("canopy");
      await expect(column.getByText("1 of 1")).toBeVisible();
      await search.scrollIntoViewIfNeeded();
      const covered = await column
        .locator('[data-f$="match"], [data-f="search"], [data-kw]')
        .evaluateAll((controls) =>
          controls.flatMap((control) => {
            const box = control.getBoundingClientRect();
            const y = box.top + box.height / 2;
            return [box.left + 4, box.right - 4].every((x) =>
              control.contains(document.elementFromPoint(x, y)),
            )
              ? []
              : [control.getAttribute("aria-label")];
          }),
        );
      expect(covered).toEqual([]);
      const rowOf = (target: Locator) =>
        target.evaluate((node) => node.getBoundingClientRect().top);
      for (const name of ["Previous match", "Next match"])
        expect(
          Math.abs(
            (await rowOf(column.getByRole("button", { name }))) -
              (await rowOf(search)),
          ),
          `${name} is beside the search field`,
        ).toBeLessThan(4);
      const edges = await page.evaluate(() => ({
        text: document
          .querySelector('.video-transcript [data-text="1"]')!
          .getBoundingClientRect().right,
        rail: document.querySelector(".video-rail")!.getBoundingClientRect()
          .left,
      }));
      expect(edges.text).toBeLessThanOrEqual(edges.rail);
    });

  test("#794 a Viewer can read why In and Out are off", async ({ page }) => {
    await openVideo(page, true, transcript, false, undefined, undefined, true);
    const rail = page.getByRole("complementary", { name: "Player" });
    for (const name of ["Mark In at playhead", "Mark Out at playhead"]) {
      const mark = rail.getByRole("button", { name });
      await expect(mark).toHaveAccessibleDescription(
        "Read-only — you cannot log clips in this project.",
      );
      await mark.hover();
      const tip = rail.getByRole("tooltip");
      await expect(tip).toHaveText(
        "Read-only — you cannot log clips in this project.",
      );
      expect(await inFullView(tip), name).toBe(true);
      const [reason, control] = [
        await tip.boundingBox(),
        await mark.boundingBox(),
      ];
      expect(reason!.y).toBeGreaterThanOrEqual(control!.y + control!.height);
    }
  });

  test("#794 a Viewer can read why the Why note cannot be edited", async ({
    page,
  }) => {
    // A Viewer has a Why note to open only when someone has written one (#836).
    const noteShown = async () => {
      await page.route(
        `**/api/projects/${projectId}/sources/${videoId}/reason`,
        (route) =>
          route.fulfill({
            json: {
              projectId,
              sourceId: videoId,
              reasonVersion: 1,
              reason: {
                text: "Main explainer",
                updatedBy: userId,
                updatedByName: "Fixture Owner",
                updatedAt: now,
              },
            },
          }),
      );
    };
    await openVideo(page, true, transcript, false, undefined, noteShown, true);
    const opener = page.locator('[data-f="why"]');
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", {
      name: "Why this source is here",
    });
    await expect(dialog).toBeVisible();
    // The locked design keeps focus on Why added while the note is read.
    await expect(opener).toBeFocused();
    const note = page.getByText(
      "Only project members with write access can edit the Why note.",
    );
    await expect(note).toBeVisible();
    expect(await inFullView(note)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(note).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test("#794 what New clip says lines up with the rest of the panel", async ({
    page,
  }) => {
    await openVideo(page, true, transcript, false, undefined, undefined, true);
    const rail = page.getByRole("complementary", { name: "Player" });
    const text = page.getByRole("document", { name: /^Transcript\./ });
    await text.focus();
    await text.press("Shift+ArrowRight");
    const said = rail.getByText(/^Read-only/);
    await expect(said).toBeVisible();
    const left = (target: Locator) =>
      target.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().left;
      });
    expect(await left(said)).toBeCloseTo(
      await left(rail.getByRole("heading", { name: "New clip" })),
      0,
    );
  });

  for (const desktop of [false, true])
    test(`#826 View in Library opens the exact clip just logged (${desktop ? "Desktop" : "Web"})`, async ({
      page,
    }) => {
      const signedIn = test.info().project.name === "chromium-attribution";
      test.skip(
        signedIn === desktop,
        "Only a signed-in member can log on the Web",
      );
      const logged = id(993);
      const column = await openVideo(
        page,
        true,
        transcript,
        signedIn,
        desktop ? { durationMs: 600_000, playerDuration: 600 } : undefined,
        async (items) => {
          const first = items[0]!;
          await page.route(
            `**/api/projects/${projectId}/items`,
            async (route) => {
              if (route.request().method() !== "POST") return route.fallback();
              const saved = {
                ...first,
                id: logged,
                notes: "",
                topics: [],
                content: {
                  startMs: 14_000,
                  endMs: 14_550,
                  text: "We measured",
                },
              };
              // Forty more clips, one of the same words, come before it: it
              // is on Library's second page, and only its id tells it apart.
              items.splice(
                0,
                items.length,
                ...Array.from({ length: 40 }, (_, index) =>
                  LibraryItemSchema.parse({ ...saved, id: id(700 + index) }),
                ),
                LibraryItemSchema.parse(saved),
              );
              return route.fulfill({ status: 201, json: items.at(-1) });
            },
          );
        },
      );
      const rail = page.getByRole("complementary", { name: "Player" });
      const view = rail.getByRole("button", { name: "View in Library" });
      const log = async () => {
        const text = column.getByRole("document", { name: /^Transcript\./ });
        await text.press("Shift+ArrowRight");
        await text.press("Shift+ArrowRight");
        await rail.getByRole("button", { name: /Log clip/ }).click();
        await expect(rail.getByText(/^Logged to /)).toBeVisible();
      };
      await expect(rail.getByText("Newest first")).toBeVisible();
      await expect(view).toHaveCount(0);
      await log();
      await expect(view).toBeVisible();
      await expect(rail.getByText("Newest first")).toHaveCount(0);

      // It is about this visit to this source, and ends with it.
      await page.getByRole("button", { name: "← Sources" }).click();
      await page
        .getByRole("button", { name: "A fixture article", exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: "A fixture article" }).first(),
      ).toBeVisible();
      await page.getByRole("button", { name: "← Sources" }).click();
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
      await expect(rail.getByText("Newest first")).toBeVisible();
      await expect(view).toHaveCount(0);

      await log();
      await view.click();
      const library = page.getByRole("region", { name: "Research library" });
      const row = library.locator(`[data-row="${logged}"]`);
      await expect(row).toHaveAttribute("aria-selected", "true");
      await expect(row).toBeFocused();
      await expect(library.getByText("Page 2", { exact: true })).toBeVisible();
      await expect(
        library.getByRole("region", { name: "Library item detail" }),
      ).toContainText("We measured");
    });

  /** Put the video's clip in Library, open its detail and press Open source. */
  async function openClipSource(
    page: Page,
    clip: { startMs: number; endMs: number; text: string },
    savedVersion: number | undefined,
    /** Serves a transcript other than the usual English one. */
    ownTranscript?: () => Promise<void>,
    /** Runs before the press on Open source; what it returns runs after it. */
    aroundOpen?: () => Promise<() => Promise<void>>,
  ) {
    const column = await openVideo(
      page,
      !ownTranscript,
      transcript,
      // The signed-in run is a real Web session; the ordinary one is its shell.
      test.info().project.name === "chromium-attribution",
      undefined,
      async (items) => {
        await ownTranscript?.();
        const item = LibraryItemSchema.parse({ ...items[0]!, content: clip });
        items[0] = item;
        await page.route(
          `**/cloud-api/api/projects/${projectId}/clips/${item.id}`,
          (route) =>
            savedVersion === undefined
              ? route.fulfill({ status: 404, json: {} })
              : route.fulfill({
                  json: ClipCandidateSchema.parse({
                    id: item.id,
                    projectId,
                    catalogVideoId: videoId,
                    video: {
                      youtubeVideoId: "M7lc1UVf-VE",
                      canonicalUrl:
                        "https://www.youtube.com/watch?v=M7lc1UVf-VE",
                      title: "A fixture video",
                    },
                    selection: {
                      trackId: id(801),
                      transcriptVersion: savedVersion,
                      firstSegmentId: id(810),
                      lastSegmentId: id(810),
                      firstTokenId: id(820),
                      lastTokenId: id(821),
                      transcriptStartMs: clip.startMs,
                      transcriptEndMs: clip.endMs,
                      exportStartMs: clip.startMs,
                      exportEndMs: clip.endMs,
                      text: clip.text,
                      timingPrecision: "word",
                    },
                    notes: "",
                    tags: ["Evidence"],
                    researchStatus: "candidate",
                    exportStatus: "not_requested",
                    createdBy: userId,
                    version: item.version,
                    createdAt: now,
                    updatedAt: now,
                  }),
                }),
        );
      },
    );
    const tabs = page.getByRole("navigation", {
      name: "Research",
      exact: true,
    });
    await tabs.locator(LIBRARY_TAB).click();
    const library = page.getByRole("region", { name: "Research library" });
    await library.getByRole("option").filter({ hasText: clip.text }).click();
    const open = library
      .getByRole("region", { name: "Library item detail" })
      .getByRole("button", { name: "Open source" });
    await expect(open).toBeEnabled();
    const afterOpen = await aroundOpen?.();
    await open.click();
    await afterOpen?.();
    await expect(column).toBeVisible();
    return page.getByRole("complementary", { name: "Player" });
  }
  const measured = { startMs: 14_000, endMs: 14_550, text: "We measured" };

  for (const [name, savedVersion] of [
    ["the same transcript", 1],
    ["a later transcript", 2],
    ["no logged transcript", undefined],
  ] as const)
    test(`#825 Open source on the Web opens the clip's range: ${name}`, async ({
      page,
    }) => {
      const rail = await openClipSource(page, measured, savedVersion);
      const tools = rail.locator('[data-f="tools"]');
      await expect(
        tools.getByRole("textbox", { name: /^In time/ }),
      ).toHaveValue("0:14.0");
      await expect(
        tools.getByRole("textbox", { name: /^Out time/ }),
      ).toHaveValue("0:14.55");
      await expect
        .poll(() =>
          page.evaluate(() => Reflect.get(window, "__veraPlayers").at(-1).time),
        )
        .toBe(14);
      const words = tools.getByLabel("Selected text");
      if (savedVersion === 1) await expect(words).toHaveText("“We measured”");
      else await expect(words).toHaveCount(0);
      await expect(
        page.getByText(
          savedVersion === 1
            ? /Exact transcript selection was restored/
            : /Exact transcript selection is unavailable/,
        ),
      ).toBeVisible();
      // Opening the source itself, later, does not bring the range back.
      await page.getByRole("button", { name: "← Sources" }).click();
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
      await expect(
        rail.locator('.video-rail-embed[data-player-state="ready"]'),
      ).toBeVisible();
      await expect(tools).toHaveCount(0);
    });

  test("#825 edits to a clip opened from Library survive an expired session", async ({
    page,
  }) => {
    test.skip(
      test.info().project.name !== "chromium-attribution",
      "Requires the signed-in web fixture",
    );
    const rail = await openClipSource(page, measured, 1);
    const tools = rail.locator('[data-f="tools"]');
    const words = tools.getByLabel("Selected text");
    await expect(words).toHaveText("“We measured”");
    await rail.getByLabel("Context (optional)").fill("Not saved yet");
    // The words change last: that is what an open target used to discard.
    await page
      .getByRole("document", { name: /^Transcript\./ })
      .press("Shift+ArrowRight");
    const edited = await words.textContent();
    expect(edited).not.toBe("“We measured”");
    const session = "**/cloud-api/api/session";
    const focus = () =>
      page.evaluate(() => window.dispatchEvent(new Event("focus")));
    // An outage keeps the same draft as an expired session.
    for (const [status, heading] of [
      [401, "Your session has ended"],
      [500, "VERA is unavailable"],
    ] as const) {
      await page.route(session, (route) => route.fulfill({ status, json: {} }));
      await focus();
      await expect(page.getByRole("heading", { name: heading })).toBeVisible();
      await page.unroute(session);
      await focus();
      await expect(words).toHaveText(edited!);
      await expect(rail.getByLabel("Context (optional)")).toHaveValue(
        "Not saved yet",
      );
    }
  });

  test("#825 Open source on the Web says when the clip's range no longer fits", async ({
    page,
  }) => {
    const rail = await openClipSource(
      page,
      { startMs: 599_000, endMs: 601_000, text: "Past the end" },
      undefined,
    );
    await expect(
      page.getByText(
        "The saved source range is outside the known video duration or has changed.",
      ),
    ).toBeVisible();
    await expect(rail.locator('[data-f="tools"]')).toHaveCount(0);
  });

  test("shows the transcript, plays from a chosen word and searches it", async ({
    page,
  }) => {
    const column = await openVideo(page, true);
    const text = column.getByRole("document", { name: /^Transcript\./ });
    await expect(text).toContainText("We measured canopy cover");
    // Chunked at the silence, with the design's times.
    await expect(text).toContainText("0:14");
    await expect(text).toContainText("No speech · 21 s");
    await expect(text).toContainText("0:36");
    // Keywords: a chip with its count, the one with no hits named, bold text.
    await expect(
      column.getByRole("button", { name: "Canopy, 1 mention. Jump to next" }),
    ).toHaveText("Canopy1");
    await expect(column.locator('[title^="No hits here"]')).toHaveAttribute(
      "title",
      "No hits here: Council",
    );
    const canopy = text.locator("[data-c]", { hasText: /^canopy$/ });
    await expect(canopy).toHaveCSS("font-weight", "700");

    // Hover a word, then click it: the player goes to that word's start.
    await canopy.hover();
    await canopy.click();
    await expect.poll(() => seeks(page)).toEqual([14.6]);
    // It plays from there.
    await expect(
      page
        .getByRole("complementary", { name: "Player" })
        .getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    const scrub = page
      .getByRole("complementary", { name: "Player" })
      .getByRole("slider", { name: "Seek" });
    await expect(scrub).toHaveAttribute("aria-valuetext", "0:14.6 of 10:00");
    // The text keeps focus, so the keyboard carries on from the word.
    await expect(text).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect.poll(() => seeks(page)).toEqual([14.6, 14.9]);
    await expect(text).toBeFocused();
    // Select cover, then extend backwards, avoiding the synthetic gap endpoint.
    await page.keyboard.press("Shift+ArrowLeft");
    const tools = page.locator('[data-f="tools"]');
    await expect(tools).toBeVisible();
    await expect(tools.getByLabel("Selected text")).toHaveText(
      "\u201Ccover\u201D",
    );
    await page.keyboard.press("Shift+ArrowLeft");
    await expect(tools.getByLabel("Selected text")).toHaveText(
      "\u201Ccanopy cover\u201D",
    );
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "0:14.6",
    );
    await expect(tools.getByRole("textbox", { name: /^Out time/ })).toHaveValue(
      "0:15.15",
    );
    await page.keyboard.press("Escape");
    await expect(tools).toHaveCount(0);

    // Search: whole words, the last a prefix; Enter steps through.
    const search = column.getByRole("textbox", { name: "Search transcript" });
    await search.fill("heat isl");
    await expect(column.getByText("1 of 1")).toBeVisible();
    await search.press("Enter");
    await expect(search).toBeFocused();
    await expect.poll(() => seeks(page)).toEqual([14.6, 14.9, 36]);
    await search.fill("zebra");
    await expect(column.getByText("None")).toBeVisible();
    await expect(
      column.getByRole("button", { name: "Next match" }),
    ).toBeDisabled();
    await search.press("Escape");
    await expect(search).toHaveValue("zebra");
    await expect(text).toBeFocused();
    await search.fill("");

    // A keyword chip jumps to its next mention and counts it.
    const chip = column.getByRole("button", {
      name: "Canopy, 1 mention. Jump to next",
    });
    await chip.click();
    await expect(chip).toHaveText("Canopy1/1");
    // The mention flashes amber, then fades (the playhead is on "Heat").
    await expect.poll(() => seeks(page)).toEqual([14.6, 14.9, 36]);
    await expect(canopy).toHaveCSS("background-color", "rgb(244, 225, 185)");
    await expect(canopy).toHaveCSS("background-color", "rgba(0, 0, 0, 0)", {
      timeout: 5_000,
    });
    await expect(chip).toBeFocused();
    expect(await focusOnBody(page)).toBe(false);
  });

  test("#695 admits transcription promptly and keeps saved-video Find usable during background processing", async ({
    page,
  }, testInfo) => {
    const { sources } = await research(page);
    const sourceId = id(970);
    const batchId = id(971);
    const itemId = id(972);
    const mediaId = "abcdefghijk";
    const canonicalUrl = `https://www.youtube.com/watch?v=${mediaId}`;
    const source = LibrarySourceSchema.parse({
      id: sourceId,
      projectId,
      kind: "youtube",
      version: 1,
      bibliography: { title: confirmed("Background fixture video") },
      sourceIdentity: {
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId: mediaId,
        canonicalUrl,
      },
      details: {},
    });
    let admitted = false;
    let creates = 0;
    let batchName = "";
    let completed = false;
    let readyReads = 0;
    let item = {
      ...processingItem(sourceId, itemId, "queued", 1, batchId),
      input: canonicalUrl,
      youtubeVideoId: mediaId,
      canonicalUrl,
    };
    await page.route(
      `**/api/projects/${projectId}/videos/preflight`,
      (route) => {
        const { inputs, ...options } = BatchPreflightRequestSchema.parse(
          route.request().postDataJSON(),
        );
        expect(inputs).toEqual([canonicalUrl]);
        return route.fulfill({
          json: {
            projectId,
            options,
            items: [
              {
                input: canonicalUrl,
                inputIndex: 0,
                status: "ready",
                processingNeed: "transcription",
              },
            ],
            summary: {
              total: 1,
              ready: 1,
              existingTranscripts: 0,
              duplicates: 0,
              unsupported: 0,
              metadataFailed: 0,
            },
          },
        });
      },
    );
    await page.route(
      `**/api/projects/${projectId}/transcription-batches`,
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        creates++;
        const { inputs, name } = route.request().postDataJSON();
        expect(inputs).toEqual([canonicalUrl]);
        batchName = name;
        const receipt = processingBatch(projectId, [item]);
        sources.unshift(source);
        admitted = true;
        await route.fulfill({
          status: 201,
          json: { ...receipt, batch: { ...receipt.batch, name: batchName } },
        });
      },
    );
    await page.route(`**/api/projects/${projectId}/worklist?**`, (route) => {
      if (completed) readyReads++;
      const work = processingWorklistItem(projectId, {
        ...item,
        state: completed ? "queued" : item.state,
      });
      return route.fulfill({
        json: {
          items: admitted
            ? [
                {
                  ...work,
                  video: {
                    ...work.video,
                    youtubeVideoId: mediaId,
                    canonicalUrl,
                    title: "Background fixture video",
                  },
                  processing: {
                    ...work.processing,
                    state: completed ? "ready" : work.processing.state,
                  },
                },
              ]
            : [],
          total: admitted ? 1 : 0,
        },
      });
    });
    await page.route(
      `**/api/projects/${projectId}/transcription-batches/${batchId}`,
      (route) => {
        const receipt = processingBatch(projectId, [item]);
        return route.fulfill({
          json: {
            ...receipt,
            batch: { ...receipt.batch, name: batchName },
            progress: {
              ...receipt.progress,
              queued: item.state === "queued" ? 1 : 0,
              active: item.state === "transcribing" ? 1 : 0,
              readyForReview: completed ? 1 : 0,
            },
          },
        });
      },
    );
    await page.route("https://www.youtube.com/iframe_api", (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: youtubeApiStub,
      }),
    );
    await page.route("**/transcripts/clip-evidence/M7lc1UVf-VE*", (route) =>
      route.fulfill({
        json: {
          transcriptVersionId: transcript.transcriptVersionId,
          preferredLanguage: "en",
          english: transcript.transcript,
          original: transcript.transcript,
        },
      }),
    );
    await page.route(`**/projects/${projectId}/keywords`, (route) =>
      route.fulfill({ json: keywords }),
    );

    const catalog = page.getByRole("region", { name: "Research sources" });
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const add = catalog.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    await add.getByLabel("Link", { exact: true }).fill(canonicalUrl);
    await add.getByRole("button", { name: "Bulk add", exact: true }).click();
    const bulk = catalog.getByRole("dialog", {
      name: "Add a source — Bulk add",
    });
    await bulk.getByRole("button", { name: "Preflight 1" }).click();
    const create = bulk.getByRole("button", { name: "Create batch" });
    await expect(create).toBeEnabled();
    const start = performance.now();
    await create.click();
    await expect(bulk).toHaveCount(0);
    const acknowledgmentMs = performance.now() - start;
    expect(creates).toBe(1);
    expect(completed).toBe(false);
    const row = catalog.locator(`[data-srow="${sourceId}"]`);
    await expect(row.getByText("Queued", { exact: true })).toBeVisible();
    item = { ...item, state: "transcribing", version: 2 };
    await expect(row.getByText("Transcribing", { exact: true })).toBeVisible({
      timeout: 10_000,
    });

    const interactionStarted = performance.now();
    await catalog
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    await expect(
      page
        .getByRole("complementary", { name: "Player" })
        .locator('.video-rail-embed[data-player-state="ready"]'),
    ).toBeVisible();
    const column = page.getByRole("region", { name: "Transcript" });
    const search = column.getByRole("textbox", { name: "Search transcript" });
    await search.fill("heat isl");
    await expect(column.getByText("1 of 1")).toBeVisible();
    await search.press("Enter");
    await expect.poll(() => seeks(page)).toContain(36);
    const savedFindMs = performance.now() - interactionStarted;
    expect(completed).toBe(false);
    expect(creates).toBe(1);

    // The rebuilt video workspace has a framed header, unlike the legacy
    // audio workspace. Return through its actual accessible navigation.
    await page
      .getByRole("region", { name: "Source workspace" })
      .getByRole("button", { name: "← Sources", exact: true })
      .click();
    await expect(
      page.getByRole("region", { name: "Source workspace" }),
    ).toHaveCount(0);
    await expect(row.getByText("Transcribing", { exact: true })).toBeVisible();
    const readyStarted = performance.now();
    completed = true;
    item = { ...item, state: "ready_for_review", version: 3 };
    await expect(row.getByText("Transcribing", { exact: true })).toHaveCount(
      0,
      { timeout: 10_000 },
    );
    await expect(row).toBeVisible();
    await expect.poll(() => readyReads).toBeGreaterThan(0);
    const readyVisibilityMs = performance.now() - readyStarted;
    await testInfo.attach("transcript-latency-695", {
      body: JSON.stringify({
        acknowledgmentMs,
        savedFindMs,
        readyVisibilityMs,
        targetMs: 500,
        acknowledgmentTargetMet: acknowledgmentMs < 500,
        fixture: "mocked-network-browser",
        creates,
      }),
      contentType: "application/json",
    });
  });

  const dispatchFind = (page: Page, modifier: "ctrlKey" | "metaKey") =>
    page.evaluate((modifier) => {
      const event = new KeyboardEvent("keydown", {
        key: "f",
        [modifier]: true,
        bubbles: true,
        cancelable: true,
      });
      document.activeElement?.dispatchEvent(event);
      return event.defaultPrevented;
    }, modifier);

  test("Find keyboard focuses the existing field and Escape retains query and capture", async ({
    page,
  }) => {
    const column = await openVideo(page, true);
    const text = column.getByRole("document", { name: /^Transcript\./ });
    const search = column.getByRole("textbox", { name: "Search transcript" });
    const heading = page.getByRole("heading", {
      level: 2,
      name: "A fixture video",
    });
    await text.focus();
    await text.press("Shift+ArrowRight");
    const tools = page.locator('[data-f="tools"]');
    await expect(tools.getByLabel("Selected text")).toHaveText("“We”");
    await page.keyboard.press("Control+f");
    await expect(search).toBeFocused();
    await search.fill("heat isl");
    await expect(column.getByText("1 of 1")).toBeVisible();
    await page.keyboard.press("Meta+f");
    await expect(search).toBeFocused();
    expect(
      await search.evaluate((el: HTMLInputElement) => [
        el.selectionStart,
        el.selectionEnd,
      ]),
    ).toEqual([0, 8]);
    expect(await dispatchFind(page, "ctrlKey")).toBe(true);
    await page.keyboard.press("Escape");
    await expect(text).toBeFocused();
    await expect(search).toHaveValue("heat isl");
    await expect(tools.getByLabel("Selected text")).toHaveText("“We”");
    await expect(search).toHaveCount(1);
    await heading.focus();
    await page.keyboard.press("Meta+f");
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(heading).toBeFocused();
    await search.focus();
    await search.press("Escape");
    await expect(text).toBeFocused();
    await expect(search).toHaveValue("heat isl");
  });

  test("Find leaves the Sources list shortcut alone", async ({ page }) => {
    await research(page);
    const source = page.getByRole("button", {
      name: "A fixture video",
      exact: true,
    });
    await source.focus();
    for (const modifier of ["ctrlKey", "metaKey"] as const) {
      expect(await dispatchFind(page, modifier)).toBe(false);
      await expect(source).toBeFocused();
    }
  });

  test("Find leaves the native shortcut alone for an empty published transcript", async ({
    page,
  }) => {
    const column = await openVideo(page, true, {
      ...transcript,
      transcript: { ...transcript.transcript, segments: [], tokens: [] },
    });
    const search = column.getByRole("textbox", { name: "Search transcript" });
    await expect(search).toBeVisible();
    const heading = page.getByRole("heading", {
      level: 2,
      name: "A fixture video",
    });
    await heading.focus();
    for (const modifier of ["ctrlKey", "metaKey"] as const) {
      expect(await dispatchFind(page, modifier)).toBe(false);
      await expect(heading).toBeFocused();
    }
  });

  test("Find leaves a modal's keyboard focus and native shortcut alone", async ({
    page,
  }) => {
    const column = await openVideo(page, true);
    const search = column.getByRole("textbox", { name: "Search transcript" });
    // Synthetic native modal: no extra app route or real user data required.
    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.setAttribute("aria-label", "Fixture modal");
      const input = document.createElement("input");
      input.setAttribute("aria-label", "Modal field");
      dialog.append(input);
      document.body.append(dialog);
      dialog.showModal();
      input.focus();
    });
    const modalField = page.getByRole("textbox", { name: "Modal field" });
    await expect(modalField).toBeFocused();
    for (const modifier of ["ctrlKey", "metaKey"] as const) {
      expect(await dispatchFind(page, modifier)).toBe(false);
      await expect(modalField).toBeFocused();
    }
    await page.evaluate(() => {
      document.querySelector('dialog[aria-label="Fixture modal"]')?.remove();
      // The rebuilt app also uses ARIA dialogs without native focus trapping.
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-label", "Fixture ARIA modal");
      const input = document.createElement("input");
      input.setAttribute("aria-label", "ARIA modal field");
      dialog.append(input);
      document.body.append(dialog);
      input.focus();
    });
    const ariaField = page.getByRole("textbox", { name: "ARIA modal field" });
    await expect(ariaField).toBeFocused();
    for (const modifier of ["ctrlKey", "metaKey"] as const) {
      expect(await dispatchFind(page, modifier)).toBe(false);
      await expect(ariaField).toBeFocused();
    }
    await page.evaluate(() =>
      document.querySelector('[aria-label="Fixture ARIA modal"]')?.remove(),
    );
    await column.getByRole("document").focus();
    expect(await dispatchFind(page, "metaKey")).toBe(true);
    await expect(search).toBeFocused();
  });

  test("Find highlights and seeks both Cyrillic transcript occurrences", async ({
    page,
  }, testInfo) => {
    const words = ["Привет", "мир", "привет"];
    const original = transcript.transcript;
    const column = await openVideo(
      page,
      true,
      {
        ...transcript,
        transcript: {
          ...original,
          segments: [{ ...original.segments[0]!, text: words.join(" ") }],
          tokens: original.tokens.slice(0, 3).map((token, i) => ({
            ...token,
            text: words[i]!,
          })),
        },
      },
      testInfo.project.name === "chromium-attribution",
    );
    const text = column.getByRole("document");
    const search = column.getByRole("textbox", { name: "Search transcript" });
    await search.fill("Привет");
    await expect(column.getByText("1 of 2", { exact: true })).toBeVisible();
    await expect(text).toContainText(words.join(" "));
    const hits = text.locator("[data-c]", { hasText: /^привет$/i });
    await expect(hits).toHaveCount(2);
    await expect(hits.first()).toHaveCSS(
      "background-color",
      "rgb(201, 206, 214)",
    );
    await expect(hits.last()).toHaveCSS(
      "background-color",
      "rgb(230, 232, 235)",
    );
    expect(await seeks(page)).toEqual([]);
    await search.press("Enter");
    await expect(column.getByText("2 of 2", { exact: true })).toBeVisible();
    await expect.poll(() => seeks(page)).toEqual([14.6]);
    await search.press("Enter");
    await expect(column.getByText("1 of 2", { exact: true })).toBeVisible();
    await expect.poll(() => seeks(page)).toEqual([14.6, 14]);
    await search.press("Shift+Enter");
    await expect(column.getByText("2 of 2", { exact: true })).toBeVisible();
    await expect.poll(() => seeks(page)).toEqual([14.6, 14, 14.6]);
  });

  // Many separated chunks ensure the final occurrence starts offscreen at
  // either viewport. The first phrase crosses two adjacent caption cues.
  function longTranscript(timingPrecision: "word" | "cue") {
    const lines = Array.from({ length: 24 }, (_, index) => ({
      startMs: index === 1 ? 15_200 : 14_000 + index * 8_000,
      text:
        index === 0
          ? "We measured canopy heat"
          : index === 1
            ? "island data here"
            : index === 12 || index === 23
              ? "Later HEAT island data"
              : "More ordinary transcript words",
    }));
    return {
      ...transcript,
      transcript: {
        ...transcript.transcript,
        track: { ...transcript.transcript.track, timingPrecision },
        segments: lines.map((line, index) => ({
          id: id(1000 + index),
          trackId: id(801),
          ordinal: index,
          startMs: line.startMs,
          endMs: line.startMs + 1200,
          text: line.text,
        })),
        tokens:
          timingPrecision === "cue"
            ? []
            : lines.flatMap((line, index) =>
                line.text.split(" ").map((text, k) => ({
                  id: id(1100 + index * 4 + k),
                  segmentId: id(1000 + index),
                  ordinal: index * 4 + k,
                  text,
                  startMs: line.startMs + k * 300,
                  endMs: line.startMs + k * 300 + 250,
                })),
              ),
      },
    };
  }

  // Read the actual word's Range geometry without scrolling it into view.
  // Generated runs can merge words and contain nested interpolation spans.
  const matchInViewport = (
    text: import("@playwright/test").Locator,
    ordinal: number,
  ) =>
    text.evaluate((documentNode, ordinal) => {
      const sc = documentNode.parentElement!;
      const viewport = sc.getBoundingClientRect();
      const ranges: DOMRect[] = [];
      for (const run of documentNode.querySelectorAll("[data-c]")) {
        const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const match of (node.textContent ?? "").matchAll(/\bheat\b/gi)) {
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            ranges.push(range.getBoundingClientRect());
          }
        }
      }
      const rect = ranges[ordinal];
      return Boolean(
        rect && rect.top >= viewport.top && rect.bottom <= viewport.bottom,
      );
    }, ordinal);

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ]) {
    test(`Find wraps, seeks and scrolls without changing capture at ${viewport.width}x${viewport.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      const signedIn = testInfo.project.name === "chromium-attribution";
      const column = await openVideo(
        page,
        true,
        longTranscript("word"),
        signedIn,
      );
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname.endsWith(
            `/projects/${projectId}/items`,
          )
        )
          writes.push(request.url());
      });
      const text = column.getByRole("document");
      const search = column.getByRole("textbox", { name: "Search transcript" });
      const tools = page.locator('[data-f="tools"]');
      const player = page.getByRole("complementary", { name: "Player" });
      await text.focus();
      await text.press("Shift+ArrowRight");
      await text.press("Shift+ArrowRight");
      const excerpt = tools.getByLabel("Selected text");
      const input = tools.getByRole("textbox", { name: /^In time/ });
      const output = tools.getByRole("textbox", { name: /^Out time/ });
      const log = tools.getByRole("button", { name: /Log clip/ });
      await expect(excerpt).toHaveText("“We measured”");
      await expect(input).toHaveValue("0:14.0");
      await expect(output).toHaveValue("0:14.55");
      if (signedIn) await expect(log).toBeEnabled();
      else await expect(log).toBeDisabled();
      await page.keyboard.press("Control+f");
      await search.fill("heat");
      await expect(column.getByText("1 of 3", { exact: true })).toBeVisible();
      await expect(text).toContainText("More ordinary transcript words");
      await expect(
        text.locator("[data-c]", { hasText: /^heat$/i }).first(),
      ).toHaveCSS("background-color", "rgb(201, 206, 214)");
      await expect(
        text.locator("[data-c]", { hasText: /^heat$/i }).last(),
      ).toHaveCSS("background-color", "rgb(230, 232, 235)");
      expect(await seeks(page)).toEqual([]);
      expect(await matchInViewport(text, 2)).toBe(false);
      await page.screenshot({ path: testInfo.outputPath("find-focused.png") });
      const pageScroll = await page.evaluate(() => window.scrollY);
      const expected: number[] = [];
      for (const [chord, index, seconds, time] of [
        ["Enter", 1, 110.3, "1:50.3"],
        ["Enter", 2, 198.3, "3:18.3"],
        ["Enter", 0, 14.9, "0:14.9"],
        ["Shift+Enter", 2, 198.3, "3:18.3"],
        ["Shift+Enter", 1, 110.3, "1:50.3"],
      ] as const) {
        await search.press(chord);
        expected.push(seconds);
        await expect.poll(() => seeks(page)).toEqual(expected);
        await expect(
          column.getByText(`${index + 1} of 3`, { exact: true }),
        ).toBeVisible();
        await expect(
          player.getByRole("slider", { name: "Seek" }),
        ).toHaveAttribute("aria-valuetext", `${time} of 10:00`);
        await expect.poll(() => matchInViewport(text, index)).toBe(true);
        await expect(search).toBeFocused();
        expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
        if (index === 2 && chord === "Enter")
          await page.screenshot({
            path: testInfo.outputPath("find-offscreen-match.png"),
          });
      }
      await player.getByRole("button", { name: "Pause", exact: true }).click();
      await column.getByRole("button", { name: "Next match" }).click();
      expected.push(198.3);
      await expect.poll(() => seeks(page)).toEqual(expected);
      await expect(column.getByText("3 of 3", { exact: true })).toBeVisible();
      await column.getByRole("button", { name: "Previous match" }).click();
      expected.push(110.3);
      await expect.poll(() => seeks(page)).toEqual(expected);
      await expect(column.getByText("2 of 3", { exact: true })).toBeVisible();
      await search.fill("zebra");
      await expect(column.getByText("None", { exact: true })).toBeVisible();
      await expect(
        column.getByRole("button", { name: "Next match" }),
      ).toBeDisabled();
      await expect(
        column.getByRole("button", { name: "Previous match" }),
      ).toBeDisabled();
      await search.press("Enter");
      await search.press("Escape");
      await expect(search).toHaveValue("zebra");
      await expect(text).toBeFocused();
      await expect(excerpt).toHaveText("“We measured”");
      await expect(input).toHaveValue("0:14.0");
      await expect(output).toHaveValue("0:14.55");
      if (signedIn) await expect(log).toBeEnabled();
      else await expect(log).toBeDisabled();
      await page.screenshot({
        path: testInfo.outputPath("find-none-retained-capture.png"),
      });
      expect(writes).toEqual([]);
      await search.fill("");
      await expect(column.getByText("None", { exact: true })).toHaveCount(0);
      await expect(
        column.getByRole("button", { name: "Next match" }),
      ).toBeDisabled();
      expect(await seeks(page)).toEqual(expected);
      await text.focus();
      await text.press("Escape");
      await expect(tools).toHaveCount(0);
    });

    test(`Find cross-cue phrases use honest cue timing and scroll at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const column = await openVideo(page, true, longTranscript("cue"));
      const text = column.getByRole("document");
      const search = column.getByRole("textbox", { name: "Search transcript" });
      await search.fill("HEAT   isl");
      await expect(column.getByText("1 of 3", { exact: true })).toBeVisible();
      expect(await matchInViewport(text, 2)).toBe(false);
      await search.press("Shift+Enter");
      await expect(column.getByText("3 of 3", { exact: true })).toBeVisible();
      await expect.poll(() => seeks(page)).toEqual([198]);
      await expect.poll(() => matchInViewport(text, 2)).toBe(true);
      await search.press("Enter");
      await expect(column.getByText("1 of 3", { exact: true })).toBeVisible();
      await expect.poll(() => seeks(page)).toEqual([198, 14]);
      await expect.poll(() => matchInViewport(text, 0)).toBe(true);
      // The cue-timed transcript has no playing-word follow: Find itself
      // must move the exact occurrence into view.
      await expect(search).toBeFocused();
      await expect(text).toContainText("More ordinary transcript words");
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      const source = page.getByRole("button", {
        name: "A fixture video",
        exact: true,
      });
      await source.focus();
      expect(await dispatchFind(page, "ctrlKey")).toBe(false);
      await source.click();
      await expect(search).toHaveValue("");
    });
  }

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ]) {
    test(`capture range and explicit refusal at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const column = await openVideo(page, true);
      const text = column.getByRole("document", { name: /^Transcript\./ });
      const tools = page.locator('[data-f="tools"]');
      await expect(tools).toHaveCount(0);
      await expect(text).toContainText("We measured canopy cover");
      await text.focus();
      // As the design's textKey: the first Shift+arrow selects the caret's
      // own word, the next extends the selection.
      await text.press("Shift+ArrowRight");
      const excerpt = tools.getByLabel("Selected text");
      await expect(excerpt).toHaveText("\u201CWe\u201D");
      const input = tools.getByRole("textbox", { name: /^In time/ });
      const output = tools.getByRole("textbox", { name: /^Out time/ });
      await expect(input).toHaveValue("0:14.0");
      await expect(output).toHaveValue("0:14.25");
      await expect(tools).toContainText("starts at \u201CWe\u201D");
      await expect(tools).toContainText("ends after \u201CWe\u201D");
      await text.press("Shift+ArrowRight");
      await expect(excerpt).toHaveText("\u201CWe measured\u201D");
      await expect(output).toHaveValue("0:14.55");
      await expect(tools).toContainText("ends after \u201Cmeasured\u201D");
      // Exercise the real click/keyboard handler against a synthetic clipboard.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value: string) => {
              (window as unknown as { copiedCapture: string }).copiedCapture =
                value;
            },
          },
        });
      });
      const copy = tools.getByRole("button", { name: "Copy with citation" });
      await copy.hover();
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await copy.focus();
      await copy.press("Enter");
      await expect(
        page.getByText("Copied with citation.", { exact: true }),
      ).toBeVisible();
      const copied = await page.evaluate(
        () => (window as unknown as { copiedCapture: string }).copiedCapture,
      );
      expect(copied).toContain("“We measured”\n0:14.0 – 0:14.55");
      expect(copied).toContain(
        "A fixture video. YouTube, https://www.youtube.com/watch?v=",
      );
      await text.focus();
      await output.fill("0:14.0");
      await output.press("Enter");
      await expect(
        tools.getByRole("button", { name: /Preview/ }),
      ).toBeDisabled();
      await expect(
        tools.getByRole("button", { name: /Log clip/ }),
      ).toBeDisabled();
      await tools.getByRole("button", { name: "Clear" }).click();
      await expect(tools).toHaveCount(0);
      await expect(text).toBeFocused();
    });
  }

  test("#714 finished captions appear in the open source", async ({
    page,
  }, testInfo) => {
    let ready = false;
    let evidenceReads = 0;
    const media = "M7lc1UVf-VE";
    const work = processingWorklistItem(
      projectId,
      processingItem(videoId, id(899)),
    );
    const column = await openVideo(
      page,
      false,
      transcript,
      testInfo.project.name === "chromium-attribution",
      undefined,
      async () => {
        await page.route(`**/api/projects/${projectId}/worklist?**`, (route) =>
          route.fulfill({ json: { items: [work], total: 1 } }),
        );
        await page.route(`**/transcripts/clip-evidence/${media}*`, (route) => {
          evidenceReads++;
          return ready
            ? route.fulfill({
                json: {
                  transcriptVersionId: transcript.transcriptVersionId,
                  preferredLanguage: "en",
                  english: {
                    ...transcript.transcript,
                    track: {
                      ...transcript.transcript.track,
                      timingPrecision: "cue",
                    },
                    tokens: [],
                  },
                  original: {
                    ...transcript.transcript,
                    track: {
                      ...transcript.transcript.track,
                      timingPrecision: "cue",
                    },
                    tokens: [],
                  },
                },
              })
            : route.fulfill({ status: 404, json: {} });
        });
        await page.route(`**/projects/${projectId}/keywords`, (route) =>
          route.fulfill({ json: keywords }),
        );
      },
    );
    // Pending is an announced status, not the ready transcript region.
    await expect(
      page.getByRole("status", { name: "Transcript", exact: true }),
    ).toContainText("Transcript pending");
    const playerCount = () =>
      page.evaluate(() => Reflect.get(window, "__veraPlayers")?.length ?? 0);
    expect(await playerCount()).toBe(1);
    ready = true;
    const search = column.getByRole("textbox", { name: "Search transcript" });
    await expect(search).toBeVisible({ timeout: 2_000 });
    await search.fill("heat isl");
    await expect(column.getByText("1 of 1")).toBeVisible();
    await search.press("Enter");
    await expect.poll(() => seeks(page)).toContain(36);
    expect(await playerCount()).toBe(1);
    const finishedReads = evidenceReads;
    await page.waitForTimeout(1200);
    expect(evidenceReads).toBe(finishedReads);
  });

  for (const answer of ["same video", "refusal", "another video"] as const) {
    test(`a listed video's transcript is read while its source loads: ${answer} (#777)`, async ({
      page,
    }) => {
      const { sources } = await research(page);
      const listed = sources.find((source) => source.id === videoId)!;
      const otherMedia = "abcdefghijk";
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        `**/api/projects/${projectId}/sources/${videoId}`,
        async (route) => {
          await held;
          if (answer === "refusal")
            return route.fulfill({ status: 404, json: {} });
          return route.fulfill({
            json:
              answer === "same video"
                ? listed
                : {
                    ...listed,
                    sourceIdentity: {
                      ...listed.sourceIdentity,
                      providerMediaId: otherMedia,
                      canonicalUrl: `https://www.youtube.com/watch?v=${otherMedia}`,
                    },
                  },
          });
        },
      );
      const downloads: string[] = [];
      await page.route("**/transcripts/clip-evidence/*", (route) => {
        const media = new URL(route.request().url()).pathname.split("/").at(-1);
        downloads.push(media!);
        return media === otherMedia
          ? route.fulfill({ status: 404, json: {} })
          : route.fulfill({
              json: {
                transcriptVersionId: transcript.transcriptVersionId,
                preferredLanguage: "en",
                english: transcript.transcript,
                original: transcript.transcript,
              },
            });
      });
      const received = page.waitForResponse(
        "**/transcripts/clip-evidence/M7lc1UVf-VE*",
      );
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
      await (await received).finished();
      // The words are here, but nothing shows before the source has answered.
      const workspace = page.getByRole("region", { name: "Source workspace" });
      const text = page.getByRole("document", { name: /^Transcript\./ });
      await expect(workspace.getByText("Opening source…")).toBeVisible();
      await expect(text).toHaveCount(0);
      await expect(page.locator(".video-rail-embed")).toHaveCount(0);
      release();
      if (answer === "same video") {
        await expect(text).toContainText("We measured canopy cover");
        expect(downloads).toEqual(["M7lc1UVf-VE"]);
        return;
      }
      if (answer === "refusal")
        await expect(workspace.getByRole("alert")).toBeVisible();
      else await expect.poll(() => downloads).toContain(otherMedia);
      await expect(workspace.getByText("Opening source…")).toHaveCount(0);
      await expect(text).toHaveCount(0);
      expect(downloads.filter((media) => media !== otherMedia)).toHaveLength(1);
    });
  }

  test("a saved clip's transcript is read once, while its source loads, and opens at its range (#777)", async ({
    page,
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const downloads: string[] = [];
    const rail = await openClipSource(
      page,
      measured,
      1,
      undefined,
      async () => {
        // Library has read the source by now. Hold only the read that opens it.
        await page.route(
          `**/api/projects/${projectId}/sources/${videoId}`,
          async (route) => {
            await held;
            return route.fallback();
          },
        );
        page.on("request", (request) => {
          if (request.url().includes("/transcripts/clip-evidence/M7lc1UVf-VE"))
            downloads.push(request.url());
        });
        const received = page.waitForResponse(
          "**/transcripts/clip-evidence/M7lc1UVf-VE*",
        );
        return async () => {
          await (await received).finished();
          const workspace = page.getByRole("region", {
            name: "Source workspace",
          });
          await expect(workspace.getByText("Opening source…")).toBeVisible();
          await expect(
            page.getByRole("document", { name: /^Transcript\./ }),
          ).toHaveCount(0);
          release();
        };
      },
    );
    const tools = rail.locator('[data-f="tools"]');
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "0:14.0",
    );
    await expect(tools.getByLabel("Selected text")).toHaveText("“We measured”");
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toContain("?form=compact");
  });

  test("a listed foreign video asks about English only once its source has answered (#777)", async ({
    page,
  }) => {
    const { sources } = await research(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      `**/api/projects/${projectId}/sources/${videoId}`,
      async (route) => {
        await held;
        return route.fulfill({
          json: sources.find((source) => source.id === videoId),
        });
      },
    );
    await page.route("**/transcripts/clip-evidence/*", (route) =>
      route.fulfill({ status: 404, json: {} }),
    );
    await page.route("**/transcripts/original/M7lc1UVf-VE", (route) =>
      route.fulfill({
        json: {
          ...transcript.transcript,
          track: {
            ...transcript.transcript.track,
            language: "ko",
            kind: "original",
          },
        },
      }),
    );
    const asked: string[] = [];
    await page.route("**/transcripts/translation/**", (route) => {
      asked.push(new URL(route.request().url()).pathname.split("/").at(-1)!);
      return route.fulfill({
        json: { language: "ko", languageName: "Korean", state: "offered" },
      });
    });
    const received = page.waitForResponse("**/transcripts/original/*");
    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    await (await received).finished();
    // Long enough for the page to draw what it received.
    await page.waitForTimeout(300);
    expect(asked).toEqual([]);
    release();
    await expect(
      page.getByRole("document", { name: /^Transcript\./ }),
    ).toContainText("We measured canopy cover");
    await expect.poll(() => new Set(asked)).toEqual(new Set(["M7lc1UVf-VE"]));
  });

  test("shows Transcript unavailable and keeps the player and records", async ({
    page,
  }) => {
    const column = await openVideo(page, false);
    await expect(column.locator('[data-f="other-pill"]')).toHaveText(
      "Transcript unavailable",
    );
    await expect(column).toContainText(
      "This project has no published English transcript for this video yet.",
    );
    await expect(column.getByRole("document")).toHaveCount(0);
    for (const modifier of ["ctrlKey", "metaKey"] as const) {
      expect(await dispatchFind(page, modifier)).toBe(false);
      await expect(
        column.getByRole("textbox", { name: "Search transcript" }),
      ).toHaveCount(0);
    }
    // The player and Comments still work; no old transcript fallback.
    await expect(
      page
        .getByRole("complementary", { name: "Player" })
        .getByRole("slider", { name: "Seek" }),
    ).toBeVisible();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(
      workspace.getByRole("button", { name: /^Comments/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "A fixture video" }),
    ).toBeFocused();
  });

  test("says when the video is unavailable, with no transcript column", async ({
    page,
  }) => {
    await research(page);
    await page.route(`**/sources/${videoId}/youtube-details`, (route) =>
      route.fulfill({ status: 404, json: {} }),
    );
    await page
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(workspace.getByRole("alert")).toHaveText(
      "This YouTube source is not available in the selected project.",
    );
    await expect(page.locator(".video-rail-embed")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Transcript" })).toHaveCount(
      0,
    );
    await expect(
      workspace.getByRole("button", { name: /^Comments/ }),
    ).toBeVisible();
    await expect(
      workspace.getByRole("button", { name: "Open transcript and log clips" }),
    ).toHaveCount(0);
    expect(await focusOnBody(page)).toBe(false);
  });
});

test.describe("RS-DF-17 still Library and source operations", () => {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ]) {
    test(`opens a retained still and its exact source at ${viewport.width}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { items } = await research(page);
      const retained = items.find((item) => item.kind === "still")!;
      const other = LibraryItemSchema.parse({
        ...retained,
        id: id(880),
        sourceId: articleId,
        content: { title: "Other source picture" },
      });
      items.push(other);
      const picture = await readFile(
        new URL(
          "../../docs/design/claude-design/r14/assets/synthetic-frame-rc0152.png",
          import.meta.url,
        ),
      );
      await page.route(
        `**/cloud-api/api/projects/${projectId}/stills/*/assets/*`,
        (route) => route.fulfill({ contentType: "image/png", body: picture }),
      );
      await page.route(
        `**/cloud-api/api/projects/${projectId}/stills/${other.id}/assets/*`,
        (route) => route.fulfill({ status: 404 }),
      );
      const cropRequests: unknown[] = [];
      await page.route(
        `**/cloud-api/api/projects/${projectId}/stills/${retained.id}/crop`,
        (route) => {
          cropRequests.push(route.request().postDataJSON());
          // Valid schema but a receipt from another source is not accepted.
          return route.fulfill({ status: 201, json: other });
        },
      );
      await page
        .getByRole("navigation", { name: "Research", exact: true })
        .locator(LIBRARY_TAB)
        .click();
      const library = page.getByRole("region", { name: "Research library" });
      await library
        .getByRole("combobox", { name: "Kind", exact: true })
        .selectOption("still");
      await library
        .getByRole("option")
        .filter({ hasText: "A retained still" })
        .click();
      const detail = library.getByRole("region", {
        name: "Library item detail",
      });
      await expect(
        detail.getByRole("img", { name: "A retained still" }),
      ).toBeVisible();
      await expect(detail.getByText(/Fixture photographer/)).toBeVisible();
      await detail.getByRole("button", { name: "Next ›" }).click();
      await expect(detail.getByText("Picture unavailable.")).toBeVisible();
      await expect(
        detail.getByRole("img", { name: "A retained still" }),
      ).toHaveCount(0);
      await detail.getByRole("button", { name: "‹ Previous" }).click();
      await expect(
        detail.getByRole("img", { name: "A retained still" }),
      ).toBeVisible();
      await detail.getByRole("button", { name: "Open source" }).click();
      const stills = page.getByRole("region", { name: "Stills", exact: true });
      await expect(
        stills.getByRole("button", { name: /A retained still/ }),
      ).toBeVisible();
      await expect(stills.getByText("Other source picture")).toHaveCount(0);
      const cropButton = stills.getByRole("button", {
        name: "Crop this still",
      });
      // The button is off until the picture loads, and press() does not wait.
      await expect(cropButton).toBeEnabled();
      await cropButton.press("Enter");
      await expect(
        stills.getByRole("heading", { name: "Crop a saved still" }),
      ).toBeFocused();
      // Escape from the initial focus, without focusing a crop input first.
      await page.keyboard.press("Escape");
      await expect(
        stills.getByRole("button", { name: "Save cropped still" }),
      ).toHaveCount(0);
      await expect(cropButton).toBeFocused();
      expect(cropRequests).toHaveLength(0);
      await cropButton.press("Enter");
      const width = stills.getByLabel("Width", { exact: true });
      await width.press("ArrowDown");
      await expect(width).toHaveValue("0.99");
      await width.press("Escape");
      await expect(
        stills.getByRole("button", { name: "Save cropped still" }),
      ).toHaveCount(0);
      await expect(cropButton).toBeFocused();
      expect(cropRequests).toHaveLength(0);
      await cropButton.press("Enter");
      await expect(width).toHaveValue("1");
      await width.fill("0.5");
      await stills.getByRole("button", { name: "Save cropped still" }).click();
      await expect(stills.getByRole("alert")).toContainText(
        "Item does not belong",
      );
      expect(cropRequests).toHaveLength(1);
      await expect(stills.getByText("Other source picture")).toHaveCount(0);
    });
  }

  test("viewer can read the retained still but cannot import or edit it", async ({
    page,
  }) => {
    await research(page, { reader: true });
    const picture = await readFile(
      new URL(
        "../../docs/design/claude-design/r14/assets/synthetic-frame-rc0152.png",
        import.meta.url,
      ),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/stills/*/assets/*`,
      (route) => route.fulfill({ contentType: "image/png", body: picture }),
    );
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    await page
      .getByRole("option")
      .filter({ hasText: "A retained still" })
      .click();
    await page
      .getByRole("region", { name: "Library item detail" })
      .getByRole("button", { name: "Open source" })
      .click();
    const stills = page.getByRole("region", { name: "Stills", exact: true });
    await expect(
      stills.getByRole("img", { name: "A retained still" }),
    ).toBeVisible();
    await expect(
      stills.getByRole("button", { name: "Edit metadata" }),
    ).toBeDisabled();
    await expect(
      stills.getByRole("button", { name: "Crop this still" }),
    ).toBeDisabled();
    await expect(stills.locator(".stills-import-panel")).toHaveCount(0);
  });

  test("a page picture is pinned to its existing page source", async ({
    page,
  }) => {
    await research(page);
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    const stills = page.getByRole("region", { name: "Stills", exact: true });
    await stills.getByRole("button", { name: "Open stills" }).click();
    const source = stills.getByLabel("Existing web-page source");
    await expect(source).toHaveValue(articleId);
    await expect(source).toBeDisabled();
    await expect(stills.getByLabel("Page URL (optional)")).toHaveValue(
      "https://example.org/article",
    );
    await expect(
      stills.getByRole("tab", { name: "Public image URL" }),
    ).toHaveCount(0);
  });
});

test.describe("saved Chrome picture crop (#97)", () => {
  test.describe.configure({ timeout: 90_000 });
  const captureId = id(891);
  const quoteId = id(892);
  const highlight = { x: 0.2, y: 0.3, width: 0.5, height: 0.15 };
  const quoteText = "followed by a quote.";
  const assets = [
    {
      role: "top",
      revisionId: id(893),
      width: 100,
      height: 300,
      normalizedRectangles: [],
    },
    {
      role: "passage",
      revisionId: id(894),
      width: 240,
      height: 120,
      normalizedRectangles: [highlight],
    },
  ] as const;
  type Role = (typeof assets)[number]["role"];
  type Crop = { x: number; y: number; width: number; height: number };
  type Write = {
    idempotencyKey: string;
    title: string;
    sourceId: string;
    captureId: string;
    role: Role;
    revisionId: string;
    crop: Crop;
  };
  const prefix = `/cloud-api/api/projects/${projectId}`;

  async function connect(
    page: Page,
    reader = false,
    options: { savedPage?: boolean; storedPageUrl?: string } = {},
  ) {
    const { items, sent } = await research(page, { reader });
    const quote = LibraryItemSchema.parse({
      id: quoteId,
      kind: "quote",
      projectId,
      sourceId: articleId,
      createdBy: userId,
      version: 1,
      createdAt: now,
      updatedAt: now,
      topics: [],
      notes: "",
      content: { text: quoteText, highlight: { rectangles: [highlight] } },
    });
    items.push(quote);
    // Synthetic clean rasters. The top image has a conspicuous red banner
    // above its green body; the passage is deliberately a different aspect ratio.
    const top = await sharp({
      create: { width: 100, height: 300, channels: 3, background: "#21a840" },
    })
      .composite([
        {
          input: {
            create: {
              width: 100,
              height: 150,
              channels: 3,
              background: "#db1833",
            },
          },
          top: 0,
          left: 0,
        },
      ])
      .png()
      .toBuffer();
    const passage = await sharp({
      create: { width: 240, height: 120, channels: 3, background: "#175bbb" },
    })
      .png()
      .toBuffer();
    const originals = { top, passage };
    const receipt = { captureId, sourceId: articleId, itemId: quoteId, assets };
    const reads: Role[] = [];
    const topReceiptRequests: string[] = [];
    const passageReceiptRequests: string[] = [];
    const writes: Write[] = [];
    const derived = new Map<string, Buffer>();
    const state: {
      preview: "ok" | "mime" | "dimensions" | "missing";
      save: "ok" | "stale" | "wrong-source";
      hold?: { wait: Promise<void>; finished: () => void };
      holdPreview?: { role: Role; wait: Promise<void>; finished: () => void };
    } = { preview: "ok", save: "ok" };
    const pageId = id(890);
    const revisionHash = "sha256:" + "a".repeat(64);
    const head = { revision: 1, revisionHash };
    await page.route(
      `**${prefix}/sources/${articleId}/page?includeCaptureMetadata=1`,
      (route) =>
        route.fulfill({
          json: options.savedPage
            ? {
                kind: "page",
                id: pageId,
                projectId,
                sourceId: articleId,
                head,
                revision: {
                  schema: "vera.page-revision.v1",
                  pageId,
                  sourceId: articleId,
                  ...head,
                  capture: {
                    captureId,
                    rasterDigest:
                      "sha256:" +
                      createHash("sha256").update(top).digest("hex"),
                    width: 100,
                    height: 300,
                  },
                  groups: [],
                },
              }
            : null,
        }),
    );
    await page.route(
      `**${prefix}/pages/${pageId}/revisions/1/raster?*`,
      (route) => route.fulfill({ contentType: "image/png", body: top }),
    );
    await page.route(
      `**${prefix}/sources/${articleId}/extension-captures?*`,
      (route) => {
        const url = new URL(route.request().url());
        topReceiptRequests.push(url.search);
        expect([...url.searchParams]).toEqual([["role", "top"]]);
        return route.fulfill({ json: [receipt] });
      },
    );
    await page.route(
      `**${prefix}/items/${quoteId}/extension-capture`,
      (route) => {
        passageReceiptRequests.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: receipt });
      },
    );
    await page.route(
      `**${prefix}/extension-captures/${captureId}/assets/*`,
      async (route) => {
        const url = new URL(route.request().url());
        const asset = assets.find((candidate) =>
          url.pathname.endsWith("/" + candidate.role),
        );
        expect(asset).toBeDefined();
        expect(route.request().method()).toBe("GET");
        expect([...url.searchParams]).toEqual([
          ["revisionId", asset!.revisionId],
        ]);
        reads.push(asset!.role);
        const holdPreview = state.holdPreview;
        if (holdPreview?.role === asset!.role) {
          await holdPreview.wait;
          try {
            await route.fulfill({
              contentType: "image/png",
              body: originals[asset!.role],
            });
          } finally {
            holdPreview.finished();
          }
          return;
        }
        if (state.preview === "missing") return route.fulfill({ status: 404 });
        return route.fulfill({
          contentType:
            state.preview === "mime" ? "application/octet-stream" : "image/png",
          body:
            state.preview === "dimensions"
              ? originals[asset!.role === "top" ? "passage" : "top"]
              : originals[asset!.role],
        });
      },
    );
    await page.route(
      `**${prefix}/stills/from-capture-picture`,
      async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().headers()["content-type"]).toBe(
          "application/json",
        );
        const body = route.request().postDataJSON() as Write;
        writes.push(body);
        const asset = assets.find((candidate) => candidate.role === body.role)!;
        expect(body).toEqual({
          idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u),
          title: expect.any(String),
          sourceId: articleId,
          captureId,
          role: asset.role,
          revisionId: asset.revisionId,
          crop: {
            x: expect.any(Number),
            y: expect.any(Number),
            width: expect.any(Number),
            height: expect.any(Number),
          },
        });
        const hold = state.hold;
        if (hold) {
          await hold.wait;
          // A delayed success from a retired context must not be selected.
          try {
            await route.fulfill({
              status: 201,
              json: LibraryItemSchema.parse({
                ...quote,
                kind: "still",
                id: id(899),
                content: { title: "Retired crop response" },
              }),
            });
          } finally {
            hold.finished();
          }
          return;
        }
        if (state.save === "stale")
          return route.fulfill({
            status: 409,
            json: {
              error: {
                code: "conflict",
                message: "Saved picture revision changed",
                retryable: false,
              },
            },
          });
        const child = LibraryItemSchema.parse({
          ...quote,
          kind: "still",
          id: id(895 + writes.length),
          sourceId: state.save === "wrong-source" ? videoId : articleId,
          content: { title: body.title },
        });
        if (state.save === "ok") {
          // Mock the retained assets with a pixel crop, not an unrelated thumbnail.
          // Real server publication/pixel integrity is verified separately in phase 4.
          const left = Math.floor(body.crop.x * asset.width);
          const top = Math.floor(body.crop.y * asset.height);
          const right = Math.min(
            asset.width,
            Math.ceil((body.crop.x + body.crop.width) * asset.width),
          );
          const bottom = Math.min(
            asset.height,
            Math.ceil((body.crop.y + body.crop.height) * asset.height),
          );
          derived.set(
            child.id,
            await sharp(originals[body.role])
              .extract({ left, top, width: right - left, height: bottom - top })
              .png()
              .toBuffer(),
          );
          items.unshift(child);
        }
        return route.fulfill({ status: 201, json: child });
      },
    );
    await page.route(`**${prefix}/stills/*/assets`, async (route) => {
      const itemId = new URL(route.request().url()).pathname.split("/").at(-2)!;
      const raster = derived.get(itemId);
      if (!raster) return route.fulfill({ status: 404 });
      const { width, height } = await sharp(raster).metadata();
      const asset = {
        versionId: "v1",
        sha256: createHash("sha256").update(raster).digest("hex"),
        byteCount: raster.length,
        mimeType: "image/png",
        width,
        height,
      };
      return route.fulfill({
        json: {
          assets: { original: asset, display: asset, thumbnail: asset },
          provenance: {
            kind: "page_picture",
            ...(options.storedPageUrl
              ? { pageUrl: options.storedPageUrl }
              : {}),
            inputSha256: createHash("sha256").update(top).digest("hex"),
          },
        },
      });
    });
    await page.route(`**${prefix}/stills/*/assets/*`, (route) => {
      const itemId = new URL(route.request().url()).pathname.split("/").at(-3)!;
      const body = derived.get(itemId);
      return body
        ? route.fulfill({ contentType: "image/png", body })
        : route.fulfill({ status: 404 });
    });
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Page picture", exact: true })
      .click();
    await expect(
      page.getByRole("img", {
        name: options.savedPage
          ? "Saved page picture"
          : "Saved picture of the top of the article",
      }),
    ).toBeVisible();
    const cropButton = page.getByRole("button", {
      name: options.savedPage
        ? "Crop saved Chrome top picture"
        : "Crop picture",
      exact: true,
    });
    const stills = page.getByRole("region", { name: "Stills", exact: true });
    const form = stills.locator(".stills-import-panel");
    const save = form.getByRole("button", { name: "Save cropped still" });
    async function openCrop(role: Role) {
      await cropButton.click();
      await expect(
        form.getByRole("heading", { name: "Crop a saved picture" }),
      ).toBeVisible();
      await expect(
        form.getByText(new RegExp("Saved " + role + " picture")),
      ).toBeVisible();
      await expect(form.getByLabel("Image file")).toHaveCount(0);
      await expect(form.getByLabel("Page URL (optional)")).toHaveCount(0);
    }
    async function selectPassage() {
      await page
        .getByRole("region", { name: "Saved quotes", exact: true })
        .getByRole("button", { name: quoteText, exact: true })
        .click();
      await expect(
        page.getByRole("img", { name: "Saved picture of the quoted passage" }),
      ).toBeVisible();
      const overlay = page.locator(
        '.research-page-picture > span[aria-hidden="true"]',
      );
      await expect(overlay).toHaveCount(1);
      await expect(overlay).toHaveCSS("pointer-events", "none");
      expect(
        await overlay.evaluate((node) => {
          const style = (node as HTMLElement).style;
          return [style.left, style.top, style.width, style.height];
        }),
      ).toEqual(["20%", "30%", "50%", "15%"]);
    }
    return {
      items,
      sent,
      reads,
      topReceiptRequests,
      passageReceiptRequests,
      writes,
      state,
      cropButton,
      stills,
      form,
      save,
      openCrop,
      selectPassage,
    };
  }

  test("saved picture discovery uses one top receipt and the exact selected passage (#696)", async ({
    page,
  }) => {
    const { topReceiptRequests, passageReceiptRequests, selectPassage, reads } =
      await connect(page);
    expect(topReceiptRequests).toEqual(["?role=top"]);
    expect(passageReceiptRequests).toEqual([]);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((role) => role === "top")).toBe(true);
    const initialTopReads = reads.length;
    // Neither picture has Draw box, so neither explanation offers drawing.
    const note = page.locator(".web-page-source-note");
    await expect(note).toHaveText(
      "The top of the page as captured, for viewing only. Quotes can be logged in Text.",
    );
    await selectPassage();
    await expect(note).toHaveText(
      "The quoted passage as captured, for viewing only. Quotes can be logged in Text.",
    );
    await expect(page.getByRole("button", { name: "Draw box" })).toHaveCount(0);
    expect(topReceiptRequests).toEqual(["?role=top"]);
    expect(passageReceiptRequests).toEqual([
      `${prefix}/items/${quoteId}/extension-capture`,
    ]);
    // The existing image renderer may remount the selected raster (React
    // StrictMode). The receipt count above is exact; no unselected role may
    // be fetched even if the selected raster is requested again.
    expect(reads.length).toBeGreaterThan(initialTopReads);
    expect(
      reads.slice(initialTopReads).every((role) => role === "passage"),
    ).toBe(true);
  });

  test("saved picture discovery reports a failure and retires a delayed receipt on source change (#696)", async ({
    page,
  }) => {
    const { selectPassage, reads } = await connect(page);
    const initialTopReads = reads.length;
    expect(initialTopReads).toBeGreaterThan(0);
    expect(reads.every((role) => role === "top")).toBe(true);
    await selectPassage();
    const path = `**${prefix}/sources/${articleId}/extension-captures?*`;
    let failures = 0;
    await page.route(path, (route) => {
      expect(new URL(route.request().url()).search).toBe("?role=top");
      failures++;
      return route.fulfill({ status: 503, json: {} });
    });
    const topButton = page.getByRole("button", {
      name: "Top picture",
      exact: true,
    });
    const topImage = page.getByRole("img", {
      name: "Saved picture of the top of the article",
    });
    await topButton.click();
    await expect(page.getByText(/Picture could not be loaded/)).toBeVisible();
    await expect(
      page.getByText("No page picture for this source"),
    ).toBeVisible();
    await expect(topImage).toHaveCount(0);
    expect(failures).toBe(1);
    expect(reads.filter((role) => role === "top")).toHaveLength(
      initialTopReads,
    );
    // Re-enter the top-picture selection after a failed discovery, without
    // requiring a new retry control in the retained Page design.
    await page
      .getByRole("button", { name: "Quote picture", exact: true })
      .click();
    await expect(
      page.getByRole("img", { name: "Saved picture of the quoted passage" }),
    ).toBeVisible();

    let release!: () => void;
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await page.route(path, async (route) => {
      expect(new URL(route.request().url()).search).toBe("?role=top");
      await waiting;
      try {
        await route.fulfill({
          json: [{ captureId, sourceId: articleId, itemId: quoteId, assets }],
        });
      } catch {
        // Chromium may cancel the intercepted request when its view unmounts.
      } finally {
        finish();
      }
    });
    const requested = page.waitForRequest((request) =>
      request
        .url()
        .includes(`/sources/${articleId}/extension-captures?role=top`),
    );
    try {
      await topButton.click();
      await requested;
      await expect(topImage).toHaveCount(0);
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      await page
        .getByRole("button", { name: "A fixture video", exact: true })
        .click();
    } finally {
      release();
    }
    await finished;
    await expect(page).toHaveURL(new RegExp("sourceId=" + videoId));
    await expect(topImage).toHaveCount(0);
    expect(reads.filter((role) => role === "top")).toHaveLength(
      initialTopReads,
    );
  });

  for (const storedPageUrl of [
    "https://example.org/captured-page",
    undefined,
  ]) {
    test(`crops a saved Page's Chrome top picture and links provenance (${storedPageUrl ? "stored URL" : "citation fallback"})`, async ({
      page,
    }) => {
      const { form, save, stills, writes, openCrop } = await connect(
        page,
        false,
        {
          savedPage: true,
          ...(storedPageUrl ? { storedPageUrl } : {}),
        },
      );
      await openCrop("top");
      await form.getByLabel("Width", { exact: true }).fill("0.5");
      await expect(save).toBeEnabled();
      const manifestResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith("/stills/" + id(896) + "/assets") &&
          response.ok(),
      );
      await save.click();
      await expect(
        stills.getByRole("button", { name: /Top picture crop/ }),
      ).toHaveAttribute("aria-pressed", "true");
      await manifestResponse;
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        sourceId: articleId,
        captureId,
        role: "top",
        revisionId: assets[0].revisionId,
        crop: { x: 0, y: 0, width: 0.5, height: 1 },
      });
      await expect(
        stills.getByRole("link", { name: "Open source link" }),
      ).toHaveAttribute("href", storedPageUrl ?? "https://example.org/article");
    });
  }

  for (const finish of ["save", "cancel"] as const) {
    test(`finished Chrome crop preserves a newer draft across view and quote changes (${finish})`, async ({
      page,
    }) => {
      const { form, save, stills, writes, openCrop, selectPassage } =
        await connect(page);
      await openCrop("top");
      await expect(save).toBeEnabled();
      if (finish === "save") {
        await save.click();
        await expect(
          stills.getByRole("status").filter({ hasText: "Still saved" }),
        ).toBeVisible();
        expect(writes).toHaveLength(1);
      } else {
        await form.getByRole("button", { name: "Cancel crop" }).click();
        expect(writes).toHaveLength(0);
      }
      await expect(
        form.getByRole("heading", { name: "Save a new still" }),
      ).toBeVisible();
      const title = form.getByLabel("Title", { exact: true });
      await title.fill("New independent draft");
      await selectPassage();
      await expect(
        stills.getByRole("button", { name: "Close stills" }),
      ).toBeVisible();
      await expect(title).toHaveValue("New independent draft");
      const views = page.getByRole("group", { name: "Source view" });
      await views.getByRole("button", { name: "Text", exact: true }).click();
      await expect(title).toHaveValue("New independent draft");
      await views.getByRole("button", { name: "Page picture" }).click();
      await expect(title).toHaveValue("New independent draft");
      await openCrop("passage");
      await expect(title).toHaveValue("Passage picture crop");
    });
  }

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ]) {
    test(`top banner and passage crop retain exact picture identity at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const {
        items,
        sent,
        reads,
        writes,
        form,
        save,
        openCrop,
        selectPassage,
        stills,
      } = await connect(page);
      await openCrop("top");
      const surface = form.locator(".stills-crop-surface");
      await expect(surface).toBeVisible();
      await surface.scrollIntoViewIfNeeded();
      const bounds = (await surface.boundingBox())!;
      const image = (await form
        .locator(".stills-crop-preview img")
        .boundingBox())!;
      expect(bounds.width / bounds.height).toBeCloseTo(1 / 3, 2);
      expect(bounds.x - image.x).toBeGreaterThan(10);
      expect(
        Math.abs(bounds.x + bounds.width / 2 - image.x - image.width / 2),
      ).toBeLessThan(2);
      // Drag below the banner using the raster bounds, never the containing box.
      await page.mouse.move(
        bounds.x + bounds.width * 0.1,
        bounds.y + bounds.height * 0.55,
      );
      await page.mouse.down();
      await page.mouse.move(
        bounds.x + bounds.width * 0.9,
        bounds.y + bounds.height * 0.95,
        { steps: 8 },
      );
      await page.mouse.up();
      await expect
        .poll(async () => Number(await form.getByLabel("Top (y)").inputValue()))
        .toBeGreaterThan(0.5);
      await expect(save).toBeEnabled();
      await save.click();
      await expect(
        stills.getByRole("status").filter({ hasText: "Still saved" }),
      ).toBeVisible();
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        role: "top",
        revisionId: assets[0].revisionId,
        title: "Top picture crop",
      });
      for (const [key, value] of Object.entries({
        x: 0.1,
        y: 0.55,
        width: 0.8,
        height: 0.4,
      }))
        expect(
          Math.abs(writes[0]!.crop[key as keyof Crop] - value),
        ).toBeLessThan(0.02);
      await expect(
        stills.getByRole("button", { name: /Top picture crop/ }),
      ).toHaveAttribute("aria-pressed", "true");

      await selectPassage();
      await openCrop("passage");
      await expect(surface).toBeVisible();
      // The crop surface is the clean PNG, not the article's highlight overlay.
      await expect(form.locator(".research-page-picture > span")).toHaveCount(
        0,
      );
      await expect
        .poll(() =>
          form
            .locator(".stills-crop-preview img")
            .evaluate((img: HTMLImageElement) => [
              img.naturalWidth,
              img.naturalHeight,
            ]),
        )
        .toEqual([240, 120]);
      await form.getByLabel("Width", { exact: true }).fill("0.5");
      await expect(save).toBeEnabled();
      await save.click();
      await expect(
        stills.getByRole("status").filter({ hasText: "Still saved" }),
      ).toBeVisible();
      expect(writes[1]).toMatchObject({
        role: "passage",
        revisionId: assets[1].revisionId,
        crop: { x: 0, y: 0, width: 0.5, height: 1 },
      });
      expect(writes[1]!.idempotencyKey).not.toBe(writes[0]!.idempotencyKey);
      await selectPassage();
      await page
        .getByRole("button", { name: "Top picture", exact: true })
        .click();
      await expect(
        page.getByRole("img", {
          name: "Saved picture of the top of the article",
        }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Quote picture", exact: true })
        .click();
      await selectPassage();
      expect(new Set(reads)).toEqual(new Set(["top", "passage"]));
      expect(sent).toEqual([]);
      expect(items.find((item) => item.id === quoteId)?.content).toEqual({
        text: quoteText,
        highlight: { rectangles: [highlight] },
      });

      await page
        .getByRole("navigation", { name: "Research", exact: true })
        .locator(LIBRARY_TAB)
        .click();
      const library = page.getByRole("region", { name: "Research library" });
      await library
        .getByRole("combobox", { name: "Kind", exact: true })
        .selectOption("still");
      await library
        .getByRole("option")
        .filter({ hasText: "Passage picture crop" })
        .click();
      const detail = library.getByRole("region", {
        name: "Library item detail",
      });
      const retained = detail.getByRole("img", {
        name: "Passage picture crop",
      });
      await expect(retained).toBeVisible();
      await expect
        .poll(() =>
          retained.evaluate((img: HTMLImageElement) => [
            img.naturalWidth,
            img.naturalHeight,
          ]),
        )
        .toEqual([120, 120]);
      await detail.getByRole("button", { name: "Open source" }).click();
      await expect(page).toHaveURL(new RegExp("sourceId=" + articleId));
    });

    test(`preview failures, stale retry and late role/source switch at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const {
        items,
        writes,
        state,
        cropButton,
        form,
        save,
        openCrop,
        selectPassage,
        stills,
      } = await connect(page);
      state.preview = "mime";
      await openCrop("top");
      const retry = form.getByRole("button", { name: "Try picture again" });
      for (const failure of ["dimensions", "missing", "ok"] as const) {
        await expect(retry).toBeVisible();
        await expect(save).toBeDisabled();
        await expect(form.locator(".stills-crop-surface")).toHaveCount(0);
        state.preview = failure;
        await Promise.all([
          page.waitForResponse((response) =>
            response
              .url()
              .includes(`/extension-captures/${captureId}/assets/top?`),
          ),
          retry.click(),
        ]);
      }
      await expect(save).toBeEnabled();
      await form.getByLabel("Width", { exact: true }).fill("0.5");
      await form.getByRole("button", { name: "Cancel crop" }).click();
      expect(writes).toEqual([]);
      await openCrop("top");
      await expect(save).toBeEnabled();
      await expect(form.getByLabel("Width", { exact: true })).toHaveValue("1");
      await form.getByLabel("Width", { exact: true }).fill("0.5");
      state.save = "stale";
      await save.click();
      await expect(form.getByRole("alert")).toContainText(
        "Saved picture revision changed",
      );
      expect(
        items.filter(
          (item) => item.sourceId === articleId && item.kind === "still",
        ),
      ).toHaveLength(0);
      state.save = "wrong-source";
      await save.click();
      await expect(form.getByRole("alert")).toContainText(
        "Item does not belong",
      );
      expect(writes[1]).toEqual(writes[0]);
      await expect(form.getByLabel("Width", { exact: true })).toHaveValue(
        "0.5",
      );

      let release!: () => void;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      state.hold = {
        wait: new Promise<void>((resolve) => {
          release = resolve;
        }),
        finished: finish,
      };
      try {
        await save.click();
        await expect.poll(() => writes.length).toBe(3);
        expect(writes[2]).toEqual(writes[0]);
        await selectPassage();
        await expect(
          form.getByRole("heading", { name: "Crop a saved picture" }),
        ).toHaveCount(0);
        await openCrop("passage");
        await expect(save).toBeEnabled();
        await expect(form.getByLabel("Width", { exact: true })).toHaveValue(
          "1",
        );
      } finally {
        release();
      }
      await finished;
      await expect(form.getByText(/Saved passage picture/)).toBeVisible();
      await expect(save).toBeEnabled();
      await expect(stills.getByText("Retired crop response")).toHaveCount(0);

      // Retire a pinned raster read too, independently from the delayed POST.
      let releasePreview!: () => void;
      let finishPreview!: () => void;
      const previewFinished = new Promise<void>((resolve) => {
        finishPreview = resolve;
      });
      state.holdPreview = {
        role: "top",
        wait: new Promise<void>((resolve) => {
          releasePreview = resolve;
        }),
        finished: finishPreview,
      };
      const requested = page.waitForRequest((request) =>
        request.url().includes(`/extension-captures/${captureId}/assets/top?`),
      );
      try {
        await page
          .getByRole("button", { name: "Top picture", exact: true })
          .click();
        await requested;
        const cropRequested = page.waitForRequest((request) =>
          request
            .url()
            .includes(`/extension-captures/${captureId}/assets/top?`),
        );
        await openCrop("top");
        await cropRequested;
        await expect(save).toBeDisabled();
        await page
          .getByRole("button", { name: "← Sources", exact: true })
          .click();
        await page
          .getByRole("button", { name: "A fixture video", exact: true })
          .click();
      } finally {
        releasePreview();
      }
      await previewFinished;
      await expect(page).toHaveURL(new RegExp("sourceId=" + videoId));
      await expect(page.getByText("Retired crop response")).toHaveCount(0);
      await expect(cropButton).toHaveCount(0);
      await expect(stills).toHaveCount(0);
      expect(writes).toHaveLength(3);
    });

    test(`viewer cannot crop saved Chrome pictures at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { cropButton, form, writes, selectPassage } = await connect(
        page,
        true,
      );
      await expect(cropButton).toHaveCount(0);
      await selectPassage();
      await expect(cropButton).toHaveCount(0);
      await expect(form).toHaveCount(0);
      expect(writes).toEqual([]);
    });
  }
});

for (const desktop of [false, true]) {
  test(`Add YouTube link keeps the list and its existing row opens without a legacy Review route (${desktop ? "Desktop" : "Web"})`, async ({
    page,
  }) => {
    const { sent } = await research(page, { desktop });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const existing = catalog.locator(`[data-srow="${videoId}"]`);
    await expect(existing).toHaveCount(1);
    await expect(existing).toContainText("A fixture video");
    const sourceCount = await catalog.locator("[data-srow]").count();
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const dialog = catalog.getByRole("dialog", { name: "Add a source" });
    await dialog
      .getByLabel("Link", { exact: true })
      .fill("https://youtu.be/M7lc1UVf-VE?t=15");
    await dialog
      .getByRole("button", { name: "Add source", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(workspace).toHaveCount(0);
    await existing
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    await expect(
      workspace.getByRole("heading", { name: "A fixture video" }),
    ).toBeVisible();
    await expect(
      workspace.getByRole("button", { name: "Open transcript and log clips" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Load video", exact: true }),
    ).toBeHidden();
    await expect(page.locator("#video-url")).toBeHidden();
    await workspace
      .getByRole("button", { name: "← Sources", exact: true })
      .click();
    await expect(existing).toHaveCount(1);
    await expect(catalog.locator("[data-srow]")).toHaveCount(sourceCount);
    await existing
      .getByRole("button", { name: "A fixture video", exact: true })
      .click();
    await expect(
      workspace.getByRole("heading", { name: "A fixture video" }),
    ).toBeVisible();
    expect(sent).toEqual([]);
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-DF-24 Add existing Why retains a refused draft and saves exact source at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { addedSources, sent } = await research(page);
    const text = "Inspect the canopy evidence";
    const writes: unknown[] = [];
    let saved = false;
    await page.route(
      `**/api/projects/${projectId}/sources/${videoId}/reason`,
      async (route) => {
        const request = route.request();
        if (request.method() === "PATCH") {
          writes.push(request.postDataJSON());
          if (writes.length === 1)
            return route.fulfill({ status: 503, json: {} });
          saved = true;
        } else expect(request.method()).toBe("GET");
        return route.fulfill({
          json: {
            projectId,
            sourceId: videoId,
            reasonVersion: saved ? 1 : 0,
            reason: saved
              ? {
                  text,
                  updatedBy: userId,
                  updatedByName: "Fixture Researcher",
                  updatedAt: now,
                }
              : null,
          },
        });
      },
    );
    const catalog = page.getByRole("region", { name: "Research sources" });
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const add = catalog.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    await add
      .getByLabel("Link", { exact: true })
      .fill("https://youtu.be/M7lc1UVf-VE");
    await add.getByLabel(/^Why this\?/).fill(text);
    expect(writes).toEqual([]);
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    await expect(add).toHaveCount(0);
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(workspace).toHaveCount(0);
    await catalog.locator(`[data-srow="${videoId}"] [data-f="stitle"]`).click();
    await expect(
      workspace.getByRole("heading", { name: "A fixture video" }),
    ).toBeVisible();
    const why = page.getByRole("dialog", { name: "Why this source is here" });
    const field = why.getByRole("textbox");
    await expect(field).toHaveValue(text);
    await expect(
      page.locator("[data-why-status]").getByRole("alert"),
    ).toBeVisible();
    await field.press("Escape");
    await expect(field).toHaveValue(text);
    await expect(
      why.getByRole("button", { name: "Save", exact: true }),
    ).toBeEnabled();
    await why.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator('[data-f="why"]')).toContainText(text);
    expect(writes).toEqual([
      { reason: text, expectedReasonVersion: 0 },
      { reason: text, expectedReasonVersion: 0 },
    ]);
    expect(addedSources).toEqual([]);
    expect(sent).toEqual([]);
  });

  test(`RS-DF-24 Add web page attaches Why only to verified created identity at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { addedSources, sources } = await research(page);
    const sourceId = id(951);
    const text = "Compare the policy with the video";
    const writes: unknown[] = [];
    await page.route(
      `**/api/projects/${projectId}/sources/${sourceId}/reason`,
      async (route) => {
        expect(sources.some((source) => source.id === sourceId)).toBe(true);
        if (route.request().method() === "PATCH") {
          writes.push(route.request().postDataJSON());
        } else expect(route.request().method()).toBe("GET");
        const saved = writes.length > 0;
        return route.fulfill({
          json: {
            projectId,
            sourceId,
            reasonVersion: saved ? 1 : 0,
            reason: saved
              ? {
                  text,
                  updatedBy: userId,
                  updatedByName: "Fixture Researcher",
                  updatedAt: now,
                }
              : null,
          },
        });
      },
    );
    const catalog = page.getByRole("region", { name: "Research sources" });
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const add = catalog.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    const url = "https://example.org/why-fixture";
    await add.getByLabel("Link", { exact: true }).fill(url);
    await add.getByLabel(/^Why this\?/).fill(text);
    expect(addedSources).toEqual([]);
    expect(writes).toEqual([]);
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    await expect(add).toHaveCount(0);
    await catalog
      .locator(`[data-srow="${sourceId}"] [data-f="stitle"]`)
      .click();
    await expect(page.locator('[data-f="why"]')).toContainText(text);
    expect(addedSources).toHaveLength(1);
    expect(writes).toEqual([{ reason: text, expectedReasonVersion: 0 }]);
  });
}

test("RS-682 retains refused Why drafts independently across reused sources", async ({
  page,
}) => {
  const secondId = id(982);
  const secondTitle = "Second fixture video";
  const secondMedia = "abcdefghijk";
  const existing = [
    {
      sourceId: videoId,
      title: "A fixture video",
      media: "M7lc1UVf-VE",
      shared: "Shared A",
      draft: "Replacement A",
    },
    {
      sourceId: secondId,
      title: secondTitle,
      media: secondMedia,
      shared: "Shared B",
      draft: "Replacement B",
    },
  ] as const;
  const { addedSources, sent } = await research(page, {
    extraSources: [
      LibrarySourceSchema.parse({
        projectId,
        id: secondId,
        kind: "youtube",
        version: 1,
        bibliography: { title: confirmed(secondTitle) },
        sourceIdentity: {
          schemaVersion: 1,
          provider: "youtube",
          providerMediaId: secondMedia,
          canonicalUrl: `https://www.youtube.com/watch?v=${secondMedia}`,
        },
        details: {},
      }),
    ],
  });
  const writes: unknown[] = [];
  for (const source of existing) {
    let text = source.shared;
    let version = 1;
    await page.route(
      `**/api/projects/${projectId}/sources/${source.sourceId}/reason`,
      async (route) => {
        if (route.request().method() === "PATCH") {
          const body = route.request().postDataJSON();
          writes.push({ sourceId: source.sourceId, ...body });
          expect(body.expectedReasonVersion).toBe(version);
          text = body.reason;
          version++;
        } else expect(route.request().method()).toBe("GET");
        return route.fulfill({
          json: {
            projectId,
            sourceId: source.sourceId,
            reasonVersion: version,
            reason: {
              text,
              updatedBy: userId,
              updatedByName: "Fixture Researcher",
              updatedAt: now,
            },
          },
        });
      },
    );
  }
  const catalog = page.getByRole("region", { name: "Research sources" });
  const workspace = page.getByRole("region", { name: "Source workspace" });
  const why = page.getByRole("dialog", { name: "Why this source is here" });
  const back = async () => {
    await workspace.locator('[data-f="back"]').click();
    await expect(catalog).toBeVisible();
  };
  const expectDraft = async (source: (typeof existing)[number]) => {
    await expect(
      workspace.getByRole("heading", { name: source.title }),
    ).toBeVisible();
    await expect(why.getByRole("textbox")).toHaveValue(source.draft);
    await expect(page.locator("[data-why-status]")).toContainText(
      `Current shared note: ${source.shared}`,
    );
  };
  const reopen = async (source: (typeof existing)[number]) => {
    await catalog
      .getByRole("button", { name: source.title, exact: true })
      .click();
    await expect(
      workspace.getByRole("heading", { name: source.title }),
    ).toBeVisible();
  };

  const addDraft = async (source: (typeof existing)[number]) => {
    await catalog.getByRole("button", { name: "+ Add source" }).click();
    const add = catalog.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    await add
      .getByLabel("Link", { exact: true })
      .fill(`https://youtu.be/${source.media}`);
    await add.getByLabel(/^Why this\?/).fill(source.draft);
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    await expect(add).toHaveCount(0);
    await expect(workspace).toHaveCount(0);
    await catalog
      .getByRole("button", { name: source.title, exact: true })
      .click();
    await expectDraft(source);
  };
  for (const source of existing) {
    await addDraft(source);
    await back();
  }
  expect(writes).toEqual([]);
  const [a, b] = existing;
  await reopen(a);
  await expectDraft(a);
  await back();
  await reopen(b);
  await expectDraft(b);
  // Discard B while A is still pending, then re-add B for the save test.
  await why.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(why).toHaveCount(0);
  await expect(page.locator('[data-f="why"]')).toContainText(b.shared);
  await back();
  await reopen(b);
  await expect(page.locator('[data-f="why"]')).toContainText(b.shared);
  await expect(why).toHaveCount(0);
  await back();
  await reopen(a);
  await expectDraft(a);
  await back();
  await addDraft(b);
  await back();

  // A deliberate save must not erase B's refused draft or write to B.
  await reopen(a);
  await expectDraft(a);
  await why.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator('[data-f="why"]')).toContainText(a.draft);
  await expect(why.getByRole("textbox")).toHaveCount(0);
  await back();
  await reopen(b);
  await expectDraft(b);
  await why.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(why).toHaveCount(0);
  await expect(page.locator('[data-f="why"]')).toContainText(b.shared);
  await back();

  // Neither resolved draft should reopen automatically.
  await reopen(a);
  await expect(page.locator('[data-f="why"]')).toContainText(a.draft);
  await expect(why.getByRole("textbox")).toHaveCount(0);
  await back();
  await reopen(b);
  await expect(page.locator('[data-f="why"]')).toContainText(b.shared);
  await expect(why).toHaveCount(0);
  expect(writes).toEqual([
    { sourceId: a.sourceId, reason: a.draft, expectedReasonVersion: 1 },
  ]);
  expect(addedSources).toEqual([]);
  expect(sent).toEqual([]);
});

test("#713 pasted YouTube hit and miss use one exact read in a 2,000-source project", async ({
  page,
}) => {
  const extraSources = Array.from({ length: 1892 }, (_, i) =>
    LibrarySourceSchema.parse({
      projectId,
      id: id(10000 + i),
      kind: "offline",
      version: 1,
      bibliography: { title: confirmed(`Synthetic source ${i}`) },
      details: { subtype: "book" },
    }),
  );
  const { sources } = await research(page, {
    extraSources,
    lookupLatencyMs: 100,
  });
  expect(sources).toHaveLength(2000);
  const catalog = page.getByRole("region", { name: "Research sources" });
  const workspace = page.getByRole("region", { name: "Source workspace" });
  const samples: Record<"hit" | "miss", number[]> = { hit: [], miss: [] };
  const reads: string[] = [];
  const writes: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      request.method() === "GET" &&
      (url.pathname.endsWith("/sources/youtube-lookup") ||
        (url.pathname.endsWith("/sources") &&
          url.searchParams.get("limit") === "100"))
    )
      reads.push(url.pathname + url.search);
    if (
      request.method() === "POST" &&
      /\/(?:sources|transcription-batches)$/.test(url.pathname)
    )
      writes.push(url.pathname);
  });
  // A miss now enters ordinary admission immediately. Stop at a typed atomic
  // refusal, which creates no job, so each repeated lookup is independent.
  let admissionAt = 0;
  await page.route(
    `**/api/projects/${projectId}/transcription-batches`,
    (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      admissionAt = performance.now();
      expect(route.request().postDataJSON().inputs).toEqual([
        "https://www.youtube.com/watch?v=abcdefghijk",
      ]);
      return route.fulfill({
        status: 429,
        json: {
          error: {
            code: "transcription_queue_limit",
            message: "Fixture queue full",
            retryable: true,
          },
        },
      });
    },
  );
  for (const mode of ["hit", "miss"] as const) {
    for (let i = 0; i < 10; i++) {
      await catalog.getByRole("button", { name: "+ Add source" }).click();
      const dialog = catalog.getByRole("dialog", {
        name: "Add a source",
        exact: true,
      });
      const videoId = mode === "hit" ? "M7lc1UVf-VE" : "abcdefghijk";
      await dialog
        .getByLabel("Link", { exact: true })
        .fill(`https://youtu.be/${videoId}`);
      const start = performance.now();
      const before = reads.length;
      await dialog
        .getByRole("button", { name: "Add source", exact: true })
        .click();
      if (mode === "hit") {
        await dialog.waitFor({ state: "hidden" });
        samples[mode].push(performance.now() - start);
      } else {
        await expect(dialog.getByRole("alert")).toContainText(
          "Fixture queue full",
        );
        samples[mode].push(admissionAt - start);
      }
      expect(reads.slice(before)).toEqual([
        `/cloud-api/api/projects/${projectId}/sources/youtube-lookup?videoId=${videoId}`,
      ]);
      if (mode === "hit") {
        await expect(workspace).toHaveCount(0);
      } else {
        await expect(dialog.getByLabel("Link", { exact: true })).toHaveValue(
          `https://youtu.be/${videoId}`,
        );
        await dialog
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await expect(dialog).toHaveCount(0);
      }
    }
    const sorted = samples[mode].toSorted((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
    console.log(
      `#713 ${mode} p95=${p95.toFixed(1)}ms samples=${JSON.stringify(samples[mode])}`,
    );
    expect(p95).toBeLessThan(500);
  }
  expect(writes).toEqual(
    Array.from(
      { length: 10 },
      () => `/cloud-api/api/projects/${projectId}/transcription-batches`,
    ),
  );
});

test("explicit YouTube bulk review prepares batch inputs without creating a job", async ({
  page,
}) => {
  await research(page);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/transcription-batches(?:$|\?)/.test(request.url())
    )
      writes.push(request.url());
  });
  const catalog = page.getByRole("region", { name: "Research sources" });
  await catalog.getByRole("button", { name: "+ Add source" }).click();
  const dialog = catalog.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await dialog
    .getByLabel("Link", { exact: true })
    .fill("https://www.youtube.com/watch?v=abcdefghijk");
  await dialog.getByRole("button", { name: "Bulk add", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const bulk = catalog.getByRole("dialog", {
    name: "Add a source — Bulk add",
    exact: true,
  });
  await expect(
    bulk.getByLabel("YouTube URLs or video IDs, one per line"),
  ).toHaveValue("https://www.youtube.com/watch?v=abcdefghijk");
  await expect(
    bulk.getByRole("button", { name: "Create batch" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("region", { name: "Source workspace" }),
  ).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("RS-DF-24 admitted batch retries exact Why handoff without creating twice", async ({
  page,
}) => {
  const { sources, addedSources } = await research(page);
  const sourceId = id(990);
  const batchId = id(991);
  const itemId = id(992);
  const canonicalUrl = "https://www.youtube.com/watch?v=abcdefghijk";
  const text = "A new exact video reason";
  let creates = 0;
  let reads = 0;
  let preflights = 0;
  const writes: unknown[] = [];
  const source = LibrarySourceSchema.parse({
    id: sourceId,
    projectId,
    kind: "youtube",
    version: 1,
    bibliography: { title: confirmed("Admitted fixture video") },
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: "abcdefghijk",
      canonicalUrl,
    },
    details: {},
  });
  await page.route(`**/api/projects/${projectId}/videos/preflight`, (route) => {
    preflights++;
    const { inputs, ...options } = BatchPreflightRequestSchema.parse(
      route.request().postDataJSON(),
    );
    expect(inputs).toEqual([canonicalUrl]);
    return route.fulfill({
      json: {
        projectId,
        options,
        items: inputs.map((input, inputIndex) => ({
          input,
          inputIndex,
          status: "ready",
          processingNeed: "transcription",
        })),
        summary: {
          total: 1,
          ready: 1,
          existingTranscripts: 0,
          duplicates: 0,
          unsupported: 0,
          metadataFailed: 0,
        },
      },
    });
  });
  await page.route(
    `**/api/projects/${projectId}/transcription-batches`,
    (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      creates++;
      const { inputs, name, reviewId } = route.request().postDataJSON();
      expect(reviewId).toBeUndefined();
      expect(inputs).toEqual([canonicalUrl]);
      const receipt = processingBatch(projectId, [
        {
          ...processingItem(sourceId, itemId, "queued", 1, batchId),
          input: canonicalUrl,
          youtubeVideoId: "abcdefghijk",
          canonicalUrl,
        },
      ]);
      sources.unshift(source);
      return route.fulfill({
        status: 201,
        json: { ...receipt, batch: { ...receipt.batch, name } },
      });
    },
  );
  await page.route(
    `**/api/projects/${projectId}/sources/${sourceId}`,
    (route) => {
      expect(route.request().method()).toBe("GET");
      reads++;
      return reads === 1
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: source });
    },
  );
  await page.route(
    `**/api/projects/${projectId}/sources/${sourceId}/reason`,
    (route) => {
      if (route.request().method() === "PATCH")
        writes.push(route.request().postDataJSON());
      else expect(route.request().method()).toBe("GET");
      return route.fulfill({
        json: {
          projectId,
          sourceId,
          reasonVersion: writes.length ? 1 : 0,
          reason: writes.length
            ? {
                text,
                updatedBy: userId,
                updatedByName: "Fixture Researcher",
                updatedAt: now,
              }
            : null,
        },
      });
    },
  );
  const catalog = page.getByRole("region", { name: "Research sources" });
  await catalog.getByRole("button", { name: "+ Add source" }).click();
  const add = catalog.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await add.getByLabel("Link", { exact: true }).fill(canonicalUrl);
  await add.getByLabel(/^Why this\?/).fill(text);
  await add.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(add.getByRole("alert")).toContainText(
    "without creating another batch",
  );
  await expect(add.getByLabel("Link", { exact: true })).toHaveValue(
    canonicalUrl,
  );
  await expect(add.getByLabel(/^Why this\?/)).toHaveValue(text);
  await expect(
    add.getByRole("button", { name: "Bulk add", exact: true }),
  ).toBeDisabled();
  expect(creates).toBe(1);
  expect(preflights).toBe(0);
  expect(writes).toEqual([]);
  await add.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(add).toHaveCount(0);
  await catalog.locator(`[data-srow="${sourceId}"] [data-f="stitle"]`).click();
  await expect(page.locator('[data-f="why"]')).toContainText(text);
  expect(creates).toBe(1);
  expect(preflights).toBe(0);
  expect(writes).toEqual([{ reason: text, expectedReasonVersion: 0 }]);
  expect(addedSources).toEqual([]);
});

for (const failure of [
  "none",
  "quota",
  "lost receipt",
  "untyped 429",
  "invalid receipt",
] as const) {
  test(
    failure === "none"
      ? "bulk add reviews the exact draft inside Sources before creating"
      : `bulk add reviews the exact draft inside Sources before creating (${failure})`,
    async ({ page }) => {
      await research(page);
      const preflights: string[][] = [];
      const creates: string[][] = [];
      const reviewIds: string[] = [];
      const createReviewIds: string[] = [];
      const quotaMessage =
        "Per-person outstanding transcription limit (1) reached. Try again when outstanding work finishes.";
      const batchId = id(990);
      const itemId = id(991);
      await page.route(
        `**/api/projects/${projectId}/videos/preflight`,
        async (route) => {
          const { inputs, ...options } = BatchPreflightRequestSchema.parse(
            route.request().postDataJSON(),
          );
          preflights.push(inputs);
          const reviewId = id(980 + preflights.length);
          reviewIds.push(reviewId);
          await route.fulfill({
            json: {
              projectId,
              reviewId,
              options,
              items: inputs.map((input, inputIndex) => ({
                input,
                inputIndex,
                status: "ready",
                processingNeed: "transcription",
              })),
              summary: {
                total: inputs.length,
                ready: inputs.length,
                existingTranscripts: 0,
                duplicates: 0,
                unsupported: 0,
                metadataFailed: 0,
              },
            },
          });
        },
      );
      await page.route(
        `**/api/projects/${projectId}/transcription-batches`,
        async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          const { inputs, ...body } = route.request().postDataJSON() as {
            inputs: string[];
            name: string;
            reviewId: string;
          };
          creates.push(inputs);
          createReviewIds.push(body.reviewId);
          expect(body.reviewId).toBe(reviewIds.at(-1));
          if (creates.length === 1) {
            if (failure === "quota")
              return route.fulfill({
                status: 429,
                json: {
                  error: {
                    code: "transcription_queue_limit",
                    message: quotaMessage,
                    retryable: true,
                  },
                },
              });
            if (failure === "lost receipt") return route.abort("failed");
            if (failure === "untyped 429")
              return route.fulfill({ status: 429, body: quotaMessage });
            if (failure === "invalid receipt")
              return route.fulfill({ status: 201, json: {} });
          }
          const receipt = processingBatch(
            projectId,
            inputs.map((input, inputIndex) => ({
              ...processingItem(videoId, itemId, "queued", 1, batchId),
              input,
              inputIndex,
            })),
          );
          await route.fulfill({
            status: 201,
            json: { ...receipt, batch: { ...receipt.batch, name: body.name } },
          });
        },
      );
      const catalog = page.getByRole("region", { name: "Research sources" });
      await catalog.getByRole("button", { name: "+ Add source" }).click();
      await catalog
        .getByRole("dialog", { name: "Add a source", exact: true })
        .getByRole("button", { name: "Bulk add", exact: true })
        .click();
      const dialog = catalog.getByRole("dialog", {
        name: "Add a source — Bulk add",
        exact: true,
      });
      const links = dialog.getByLabel(
        "YouTube URLs or video IDs, one per line",
      );
      await expect(links).toBeFocused();
      await links.fill("abcdefghijk");
      const create = dialog.getByRole("button", { name: "Create batch" });
      await expect(create).toBeDisabled();
      await dialog.getByRole("button", { name: "Preflight 1" }).click();
      await expect(
        dialog.getByText("1 to transcribe", { exact: false }),
      ).toBeVisible();
      await expect(create).toBeEnabled();
      expect(creates).toEqual([]);
      await links.fill("lmnopqrstuv");
      await expect(create).toBeDisabled();
      await dialog.getByRole("button", { name: "Preflight 1" }).click();
      await expect(create).toBeEnabled();
      await create.click();
      if (failure === "quota") {
        await expect(dialog.getByRole("alert")).toHaveText(quotaMessage);
        await expect(links).toBeEnabled();
        await expect(links).toHaveValue("lmnopqrstuv");
        await expect(dialog.getByLabel("Batch name")).toBeEditable();
        await expect(create).toBeEnabled();
        expect(creates).toEqual([["lmnopqrstuv"]]);
        await create.click();
      } else if (failure !== "none") {
        await expect(dialog.getByRole("alert")).toContainText(
          "Check Sources and batch status before starting another batch",
        );
        await expect(links).toBeDisabled();
        await expect(create).toBeDisabled();
        await expect(
          dialog.getByRole("button", { name: "Preflight 1" }),
        ).toBeDisabled();
        expect(creates).toEqual([["lmnopqrstuv"]]);
        return;
      }
      await expect(dialog).toHaveCount(0);
      expect(preflights).toEqual([["abcdefghijk"], ["lmnopqrstuv"]]);
      expect(createReviewIds).toEqual(creates.map(() => reviewIds[1]));
      expect(creates).toEqual(
        failure === "quota"
          ? [["lmnopqrstuv"], ["lmnopqrstuv"]]
          : [["lmnopqrstuv"]],
      );
    },
  );
}

test("desktop frame switches authorized projects and opens scoped Members and account setup", async ({
  page,
}) => {
  await research(page, {
    desktop: true,
    role: "viewer",
    attribution: {
      browserSession: false,
      roster: async (scope) => [
        {
          projectId: scope,
          userId,
          role: "viewer",
          displayName: scope === projectId ? "First member" : "Second member",
          version: 1,
          createdAt: now,
          updatedAt: now,
          user: {
            id: userId,
            handle: scope === projectId ? "first" : "second",
            displayName: "Fixture Researcher",
          },
        },
      ],
    },
  });
  const header = page.locator(".research-frame-header");
  const picker = header.getByLabel("Target project");
  await expect(header.locator("[data-toptitle]")).toHaveText(
    "Research fixture",
  );
  await expect(page.locator(".vera-header")).toHaveCount(0);
  await expect(
    page.getByRole("navigation", { name: "Research", exact: true }),
  ).toHaveCount(1);
  await picker.focus();
  await expect(picker).toBeFocused();
  await picker.selectOption(otherProjectId);
  await expect(header.locator("[data-toptitle]")).toHaveText("Other fixture");
  await expect(
    page.getByRole("button", { name: "Other project article", exact: true }),
  ).toBeVisible();
  const gear = header.getByRole("button", {
    name: "Project settings",
    exact: true,
  });
  await gear.click();
  const members = header.locator('[data-pop="settings"]');
  await expect(members.locator("[data-mem-name]")).toHaveText([
    "Second member (you)",
  ]);
  await expect(members.locator("[data-set-close]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(gear).toBeFocused();
  await expect(members).toHaveCount(0);
  await header.locator("[data-acct-btn]").click();
  await header
    .getByRole("menuitem", { name: /Account and local setup/ })
    .click();
  const account = header.getByRole("dialog", {
    name: "Account and local setup",
  });
  await expect(account).toBeVisible();
  await account.getByText("Personal and local setup", { exact: true }).click();
  await expect(account.getByLabel("New project name")).toBeVisible();
  await account.getByRole("button", { name: "Close", exact: true }).click();
  await expect(header.locator("[data-acct-btn]")).toBeFocused();
});

test("the Desktop account menu follows the keyboard and closes when focus leaves it (#791)", async ({
  page,
}) => {
  await research(page, { desktop: true });
  const header = page.locator(".research-frame-header");
  const button = header.locator("[data-acct-btn]");
  const menu = header.getByRole("menu", { name: "Account" });
  const setup = menu.getByRole("menuitem", { name: /Account and local/ });
  const signOut = menu.getByRole("menuitem", { name: "Sign out" });
  await button.press("Enter");
  await expect(setup).toBeFocused();
  for (const [key, item] of [
    ["ArrowDown", signOut],
    ["ArrowDown", setup],
    ["ArrowUp", signOut],
    ["Home", setup],
    ["End", signOut],
  ] as const) {
    await page.keyboard.press(key);
    await expect(item).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(header.locator('[data-restab="sources"]')).toBeFocused();
  await button.press("Enter");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();
});

test("the Desktop header spans the window from its top edge on every screen (#791)", async ({
  page,
}) => {
  await research(page, { desktop: true });
  const header = page.locator(".research-frame-header");
  const settings = page
    .getByRole("navigation", { name: "Project tools" })
    .getByRole("button", { name: "Project Settings" });
  for (const width of [1280, 1024, 760]) {
    await page.setViewportSize({ width, height: width > 760 ? 800 : 768 });
    for (const open of [
      () => header.locator('[data-restab="library"]').click(),
      () => settings.click(),
      () => header.locator('[data-restab="sources"]').click(),
    ]) {
      await open();
      await page.evaluate(() => {
        scrollTo(0, 0);
        document.querySelector("main")!.scrollTo(0, 0);
      });
      const box = await header.evaluate((node) => {
        const { left, top, right } = node.getBoundingClientRect();
        return { left, top, right };
      });
      expect(box).toEqual({ left: 0, top: 0, right: width });
    }
  }
});

// The longest role and sync text together, which no one had seen (#791).
test("the header fits its longest role, name and Sync failed at every size (#791)", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  for (const role of ["viewer", "researcher", "owner"] as const) {
    await page.evaluate(async (role) => {
      const path = "/src/test-support/frame-header-harness.tsx";
      const { mountFrameHeader } = await import(path);
      const main = document.createElement("main");
      main.className = "shell";
      document.body.replaceChildren(main);
      mountFrameHeader(main, {
        projectName: "Neighborhood shade and the long summer of Fairmount",
        role,
        sync: "failed",
      });
    }, role);
    const header = page.locator(".research-frame-header");
    const retry = header.getByRole("button", { name: "Try again" });
    await expect(header.locator("[data-sync]")).toHaveText("Sync failed");
    for (const [width, height, zoom] of [
      [1280, 800, 1],
      [1024, 768, 1],
      [1600, 900, 1],
      [760, 768, 1],
      [760, 768, 1.25],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate((to) => {
        document.documentElement.style.zoom = String(to);
      }, zoom);
      const label = `${role} ${width} ${zoom}`;
      // Polled: a width change also re-renders the compact header.
      await expect
        .poll(
          () =>
            header.evaluate((node) => {
              const boxes = [
                ...node.querySelectorAll(
                  "[data-topline1] > *, [data-topstatus] > *",
                ),
              ]
                .filter(
                  (part) =>
                    part.checkVisibility({ visibilityProperty: true }) &&
                    part.getAttribute("aria-hidden") !== "true",
                )
                .map((part) => ({ part, box: part.getBoundingClientRect() }));
              const wrong = boxes
                .filter(
                  ({ box }) => box.left < -1 || box.right > innerWidth + 1,
                )
                .map(({ part }) => `outside: ${part.textContent}`);
              for (const [i, a] of boxes.entries())
                for (const b of boxes.slice(i + 1)) {
                  if (a.part.contains(b.part)) continue;
                  const across =
                    Math.min(a.box.right, b.box.right) -
                    Math.max(a.box.left, b.box.left);
                  const down =
                    Math.min(a.box.bottom, b.box.bottom) -
                    Math.max(a.box.top, b.box.top);
                  if (across > 2 && down > 2)
                    wrong.push(
                      `overlap: ${a.part.textContent} / ${b.part.textContent}`,
                    );
                }
              if (document.documentElement.scrollWidth > innerWidth)
                wrong.push("page is wider than the window");
              return wrong;
            }),
          { message: label },
        )
        .toEqual([]);
      await testInfo.attach(`header-sync-failed-${label}`, {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
    }
    await retry.click();
    await expect(page.locator("main[data-retried]")).toBeVisible();
  }
});

// #1171: exercise the real header in both branches without a host-wide write.
test("1171 fixture account menu uses only host authority and keeps the editor mounted", async ({
  page,
}) => {
  const endsAt = new Date(Date.now() + 86_400_000).toISOString();
  for (const discord of [false, true]) {
    for (const canManage of [false, true]) {
      await page.goto("/");
      await page.evaluate(
        async ({ discord, canManage }) => {
          const path = "/src/test-support/frame-header-harness.tsx";
          const { mountFrameHeader } = await import(path);
          const main = document.createElement("main");
          main.className = "shell";
          document.body.replaceChildren(main);
          const props = {
            projectName: "Synthetic project",
            role: canManage ? "viewer" : "owner",
            sync: "synced",
            discord,
            downtime: {
              scopeKey: "fixture-account",
              projection: { canManage, notice: null },
            },
          } as const;
          const fixture = mountFrameHeader(main, props);
          // Change the account projection without replacing the header instance.
          main.addEventListener("fixture-revoke", () =>
            fixture.render({
              ...props,
              downtime: {
                ...props.downtime,
                projection: { canManage: false, notice: null },
              },
            }),
          );
          main.addEventListener("fixture-restore", () => fixture.render(props));
          main.addEventListener("fixture-switch-account", () =>
            fixture.render({
              ...props,
              downtime: { ...props.downtime, scopeKey: "different-account" },
            }),
          );
        },
        { discord, canManage },
      );
      const main = page.locator("main.shell");
      const trigger = page.locator("[data-acct-btn]");
      const menu = page.getByRole("menu", { name: "Account" });
      const item = menu.locator("[data-acct-downtime]");
      const dialog = page.getByRole("dialog", {
        name: "Planned downtime notice",
      });
      await trigger.click();
      await expect(
        menu.getByRole("menuitem", { name: /Sign out/ }),
      ).toBeVisible();
      if (discord)
        await expect(
          menu.getByRole("menuitem", { name: "Your settings" }),
        ).toBeVisible();
      if (!canManage) {
        await expect(item).toHaveCount(0);
        await expect(dialog).toHaveCount(0);
        continue;
      }
      await expect(item).toContainText("Only you see this item.");
      await item.click();
      await expect(menu).toHaveCount(0);
      await expect(dialog).toBeVisible();
      const message = dialog.getByLabel("Message");
      await expect(message).toBeFocused();
      await message.fill("Synthetic offline notice");
      await dialog.getByLabel("Show until").fill(endsAt);
      await main.evaluate((el) => {
        el.dataset.failDowntimeSave = "true";
      });
      await dialog.getByRole("button", { name: "Show notice" }).click();
      await expect(dialog.getByRole("alert")).toContainText("Unable to update");
      await expect(message).toHaveValue("Synthetic offline notice");
      await main.evaluate((el) => {
        el.dataset.failDowntimeSave = "false";
      });
      await dialog.getByRole("button", { name: "Show notice" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(main).toHaveAttribute(
        "data-downtime-saved",
        JSON.stringify({ message: "Synthetic offline notice", endsAt }),
      );
      await trigger.click();
      await item.click();
      await expect(dialog).toBeVisible();
      await main.dispatchEvent("fixture-revoke");
      await expect(dialog).toHaveCount(0);
      await main.dispatchEvent("fixture-restore");
      await expect(dialog).toHaveCount(0);
      await trigger.click();
      await expect(item).toBeVisible();
      await item.click();
      await message.fill("Previous account draft");
      await main.dispatchEvent("fixture-switch-account");
      await expect(dialog).toHaveCount(0);
      await main.dispatchEvent("fixture-restore");
      await expect(dialog).toHaveCount(0);
      await trigger.click();
      await item.click();
      await expect(message).toHaveValue("");
      await dialog.getByRole("button", { name: "Cancel" }).click();
    }
  }
});

test("fields in Account and local setup are dark with pale text (#791)", async ({
  page,
}) => {
  await research(page, { desktop: true });
  const header = page.locator(".research-frame-header");
  await header.locator("[data-acct-btn]").click();
  await header.getByRole("menuitem", { name: /Account and local/ }).click();
  const dialog = header.getByRole("dialog", {
    name: "Account and local setup",
  });
  await dialog.getByText("Personal and local setup", { exact: true }).click();
  const fields = await dialog
    .locator("select:visible, input:visible, textarea:visible")
    .evaluateAll((nodes) =>
      nodes
        // A field that is off is dimmer on purpose.
        .filter(
          (node) =>
            !node.matches(':disabled, [type="checkbox"], [type="radio"]'),
        )
        .map((node) => {
          const style = getComputedStyle(node);
          const light = (color: string) => {
            const [r = 0, g = 0, b = 0] = color.match(/[\d.]+/gu)!.map(Number);
            return (r * 2 + g * 5 + b) / 8;
          };
          return light(style.color) - light(style.backgroundColor);
        }),
    );
  expect(fields.length).toBeGreaterThan(1);
  for (const contrast of fields) expect(contrast).toBeGreaterThan(90);
});

for (const surface of ["Desktop", "Web"] as const)
  for (const [size, viewport] of Object.entries({
    "1280x800": { width: 1280, height: 800 },
    "1024x768": { width: 1024, height: 768 },
    "1600x900": { width: 1600, height: 900 },
    "760x768": { width: 760, height: 768 },
    "760x768 at 125%": { width: 760, height: 768, zoom: "1.25" },
  }))
    test(`#820 Tab follows the header as it is on screen at ${size} (${surface})`, async ({
      page,
    }, testInfo) => {
      const desktop = surface === "Desktop";
      // Only a signed-in Web page has this header: playwright.attribution.config.ts.
      test.skip(
        !desktop && testInfo.project.name !== "chromium-attribution",
        "Needs the signed-in browser session.",
      );
      const { zoom = "", ...box } = viewport as typeof viewport & {
        zoom?: string;
      };
      await page.setViewportSize(box);
      await research(
        page,
        desktop
          ? { desktop }
          : { attribution: { browserSession: true, roster: async () => [] } },
      );
      await page.evaluate((value) => {
        document.documentElement.style.zoom = value;
      }, zoom);
      const header = page.locator(".research-frame-header");
      const stops = [
        header.locator("[data-vera-home]"),
        header.getByLabel("Target project"),
        header.locator('[data-mode="research"]'),
        header.locator('[data-mode="authoring"]'),
        header.locator("[data-gear]"),
        header.locator("[data-vs-btn]"),
        header.locator("[data-acct-btn]"),
        header.locator('[data-restab="sources"]'),
        header.locator('[data-restab="library"]'),
      ];
      await stops[0]!.focus();
      for (const stop of stops.slice(1)) {
        await page.keyboard.press("Tab");
        await expect(stop).toBeFocused();
      }
      // The ring is the switcher's own, over the project's name.
      await page.keyboard.press("Tab");
      await expect(header.locator(":focus")).toHaveCount(0);
      for (const stop of [...stops].reverse()) {
        await page.keyboard.press("Shift+Tab");
        await expect(stop).toBeFocused();
        if (stop !== stops[1]) continue;
        const ring = await header
          .locator(".research-project-switcher")
          .evaluate((node) => getComputedStyle(node).outlineStyle);
        expect(ring).toBe("solid");
        await testInfo.attach(`820-switcher-${surface}-${size}`, {
          body: await page.screenshot(),
          contentType: "image/png",
        });
      }
    });

for (const surface of ["Desktop", "Web"] as const)
  test(`#819 the header says when the project's reads fail and recovers by itself (${surface})`, async ({
    page,
  }, testInfo) => {
    const desktop = surface === "Desktop";
    // Only a signed-in Web page has this header: playwright.attribution.config.ts.
    test.skip(
      !desktop && testInfo.project.name !== "chromium-attribution",
      "Needs the signed-in browser session.",
    );
    await page.clock.install({ time: now });
    await research(
      page,
      desktop
        ? { desktop }
        : {
            attribution: { browserSession: true, roster: async () => [] },
          },
    );
    const header = page.locator(".research-frame-header");
    const sync = header.locator("[data-sync]");
    const again = header.getByRole("button", { name: "Try again" });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const row = catalog.getByRole("button", {
      name: "Fixture offline",
      exact: true,
    });
    await expect(sync).toHaveText("Synced");
    await catalog.getByLabel("Search sources").fill("Fixture");
    await expect(row).toBeVisible();

    // Every read of the open project fails, or the next round of them. The
    // Web page is replaced when it is offline, so there VERA answers 503.
    let failing: "all" | "once" | "refused" | undefined;
    const rounds = { count: 0 };
    await page.route(`**/cloud-api/api/projects/**`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const counts = new URL(route.request().url()).pathname.endsWith(
        "/item-count",
      );
      if (counts) rounds.count += 1;
      if (!failing) return route.fallback();
      if (failing === "refused")
        return counts
          ? route.fulfill({ status: 403, json: {} })
          : route.fallback();
      if (failing === "once" && counts) failing = undefined;
      return desktop
        ? route.abort("connectionfailed")
        : route.fulfill({ status: 503, json: {} });
    });
    const nextRound = async () => {
      const before = rounds.count;
      await expect
        .poll(async () => {
          await page.clock.runFor(2_000);
          return rounds.count;
        })
        .toBeGreaterThan(before);
      // Let the answer reach the page.
      await page.evaluate(() => Promise.resolve());
    };
    await page.evaluate(() => {
      const label = document.querySelector("[data-sync]")!;
      const seen: string[] = [];
      Reflect.set(window, "syncSeen", seen);
      new MutationObserver(() => seen.push(label.textContent!)).observe(label, {
        characterData: true,
        childList: true,
        subtree: true,
      });
    });

    // One dropped round, and refusals, change nothing.
    failing = "once";
    await nextRound();
    await nextRound();
    failing = "refused";
    await nextRound();
    await nextRound();
    await nextRound();
    failing = undefined;
    await nextRound();
    await expect(sync).toHaveText("Synced");
    expect(await page.evaluate(() => Reflect.get(window, "syncSeen"))).toEqual(
      [],
    );

    failing = "all";
    await nextRound();
    await nextRound();
    await expect(sync).toHaveText("Sync failed");
    await test.info().attach(`819-sync-failed-${surface}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });

    // Try again asks at once, and a failure keeps the screen as it was.
    const asked = rounds.count;
    await again.click();
    await expect.poll(() => rounds.count).toBeGreaterThan(asked);
    await expect(sync).toHaveText("Sync failed");
    await expect(catalog.getByLabel("Search sources")).toHaveValue("Fixture");
    await expect(row).toBeVisible();

    // It goes back by itself.
    failing = undefined;
    await nextRound();
    await expect(sync).toHaveText("Synced");
    await expect(again).toHaveCount(0);

    // And at once when Try again succeeds, without dropping the keyboard. Time
    // stands still, so the page's own next round can't bring it back first.
    failing = "all";
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
    await nextRound();
    await nextRound();
    await expect(sync).toHaveText("Sync failed");
    failing = undefined;
    await again.press("Enter");
    await expect(sync).toHaveText("Synced");
    await page.clock.resume();
    await expect(header.locator('[data-mode="research"]')).toBeFocused();
    await expect(row).toBeVisible();

    if (!desktop) return;
    // Project Settings shows neither list, and is still told.
    await page
      .getByRole("navigation", { name: "Project tools" })
      .getByRole("button", { name: "Project Settings" })
      .click();
    failing = "all";
    await nextRound();
    await nextRound();
    await expect(sync).toHaveText("Sync failed");
    failing = undefined;
    await nextRound();
    await expect(sync).toHaveText("Synced");
  });

test("RS-DF-24 Desktop Home and header refusal use mounted navigation", async ({
  page,
}) => {
  await research(page, { desktop: true });
  const header = page.locator(".research-frame-header");
  const deferred = header.locator('[data-mode="authoring"]');
  await expect(deferred).toHaveAttribute("aria-disabled", "true");
  await deferred.focus();
  await expect(header.getByRole("tooltip")).toHaveText("Coming later");
  expect(
    await deferred.evaluate((link) =>
      link.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      ),
    ),
  ).toBe(false);
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toBeVisible();
  const title = page.locator('[data-srow] [data-f="stitle"]').first();
  await expect(title).toHaveCSS("font-size", "13px");
  const view = header.getByRole("button", { name: /View settings/ });
  await view.press("Enter");
  const settings = header.getByRole("dialog", { name: "View settings" });
  const size = settings.getByRole("slider");
  await expect(size).toBeFocused();
  await size.press("ArrowRight");
  await expect(size).toHaveValue("105");
  await expect(page.locator(".research-project")).toHaveCSS(
    "--research-text-size",
    "1.05rem",
  );
  await expect(title).toHaveCSS("font-size", "13.65px");
  await size.dblclick();
  await expect(size).toHaveValue("100");
  await expect(title).toHaveCSS("font-size", "13px");
  await size.press("Escape");
  await expect(view).toBeFocused();
  await expect(settings).toHaveCount(0);
  const home = header.getByRole("link", { name: "VERA home" });
  await home.click();
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toHaveCount(0);
  const picker = page.getByLabel("Active project", { exact: true });
  await expect(picker).toHaveValue("");
  await picker.selectOption(projectId);
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toBeVisible();
});

test("desktop retains live interim panels without dropped navigation, CSV or pause actions", async ({
  page,
}) => {
  const legacyInboxRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/review-inbox"))
      legacyInboxRequests.push(request.url());
  });
  await research(page, { desktop: true });
  const tools = page.getByRole("navigation", { name: "Project tools" });
  await expect(
    tools.getByRole("button", { name: "Review", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".vera-source-navigation")).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toBeVisible();

  await tools
    .getByRole("button", { name: "Project Settings", exact: true })
    .click();
  const processing = page.getByRole("article", {
    name: "Local processing policy",
  });
  await expect(processing).toBeVisible();
  await expect(
    processing.getByRole("button", { name: "Pause new local starts" }),
  ).toHaveCount(0);

  await page
    .getByRole("navigation", { name: "Research", exact: true })
    .locator(LIBRARY_TAB)
    .click();
  const queue = page.getByRole("article", { name: "Clip Library" });
  await expect(queue).toBeVisible();
  await expect(
    queue.getByRole("button", { name: "Export CSV", exact: true }),
  ).toHaveCount(0);
  await expect(
    queue.getByRole("button", { name: "Refresh", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".review-card")).toHaveCount(0);
  expect(legacyInboxRequests).toEqual([]);
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-630 Sources row badges, pictures and scoped refresh at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const imageId = id(10);
    const posterPath = `/api/projects/${projectId}/library-reference-pictures/source/${videoId}/thumbnail`;
    const publicPoster = "https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg";
    const imagePath = `/api/projects/${projectId}/local-files/${imageId}/thumbnail`;
    const png = (width: number, height: number, background: string) =>
      sharp({ create: { width, height, channels: 3, background } })
        .png()
        .toBuffer();
    const thumbnail = await png(48, 24, "#226688");
    let refuse = false;
    let imageReads = 0;
    let unsupportedPosterReads = 0;
    let worklistReads = 0;
    const item = processingItem(videoId, id(967), "transcribing", 3, id(968));
    const published = {
      ...processingWorklistItem(projectId, item),
      activeTranscriptVersionId: id(969),
      processing: { state: "ready", attempt: 1, updatedAt: item.updatedAt },
    };
    const { sources } = await research(page, {
      localImage: true,
      speech: true,
      failedArticle: true,
      attribution: { browserSession: false, roster: async () => [] },
      beforeOpen: async (sources) => {
        const video = sources.find((source) => source.id === videoId)!;
        video.details = { durationMs: 9_667_000, sourceLanguage: "es" };
        // The public poster must not use the scoped offline picture route.
        await page.route(publicPoster, (route) =>
          route.fulfill({ contentType: "image/png", body: thumbnail }),
        );
        await page.route("**" + posterPath, (route) => {
          unsupportedPosterReads++;
          return route.fulfill({ status: 404, json: {} });
        });
        await page.route("**" + imagePath, (route) => {
          imageReads++;
          return refuse
            ? route.fulfill({ status: 403, json: {} })
            : route.fulfill({ contentType: "image/png", body: thumbnail });
        });
        await page.route(
          `**/api/projects/${projectId}/worklist?**`,
          (route) => {
            worklistReads++;
            return refuse
              ? route.fulfill({ status: 403, json: {} })
              : route.fulfill({ json: { items: [published], total: 1 } });
          },
        );
      },
    });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const row = (sourceId: string) =>
      catalog.locator(`[data-srow="${sourceId}"]`);
    const article = row(articleId);
    const video = row(videoId);
    const image = row(imageId);
    const expectPicture = async (
      row: Locator,
      width: number,
      height: number,
      src: string | RegExp = /^blob:/,
    ) => {
      const picture = row.locator('img[alt=""]');
      await expect(picture).toHaveAttribute("src", src);
      await expect
        .poll(() =>
          picture.evaluate((element: HTMLImageElement) => [
            element.naturalWidth,
            element.naturalHeight,
          ]),
        )
        .toEqual([width, height]);
    };
    await expect(
      article.getByText("Text not found", { exact: true }),
    ).toBeVisible();
    await expect(article).toContainText("access blocked");
    await expect(article).not.toContainText(/paywall|subscriber.only/i);
    await expect(
      video.getByText("Transcript ready", { exact: true }),
    ).toBeVisible();
    await expect(video).toContainText("2:41:07");
    await expect(video).toContainText("Spanish captions");
    await expect(video).not.toContainText("Translation pack needed");
    await expect(image).toContainText("480 × 240");
    await expect(image.getByText("Ready", { exact: true })).toBeVisible();
    await expect(
      row(audioId).getByText("Transcript ready", { exact: true }),
    ).toBeVisible();
    await expectPicture(video, 48, 24, publicPoster);
    expect(unsupportedPosterReads).toBe(0);
    await expectPicture(image, 48, 24);

    // A newer saved row revision triggers a new scoped picture read. An
    // authoritative refusal must clear both the previous image and readiness.
    const previousImageReads = imageReads;
    const previousWorklistReads = worklistReads;
    refuse = true;
    sources.find((source) => source.id === imageId)!.version++;
    await expect
      .poll(() => imageReads, { timeout: 12_000 })
      .toBeGreaterThan(previousImageReads);
    await expect(image.locator("img")).toHaveCount(0);
    await expect(image.getByText("Ready", { exact: true })).toHaveCount(0);
    await expect
      .poll(() => worklistReads, { timeout: 12_000 })
      .toBeGreaterThan(previousWorklistReads);
    await expect(
      video.getByText("Transcript ready", { exact: true }),
    ).toHaveCount(0);

    // The same article UUID in the other project never receives our pictures
    // or transcript readiness, and reentering re-reads the original scope.
    const picker = page.getByLabel("Target project");
    await picker.selectOption(otherProjectId);
    await expect(article).toContainText("Other project article");
    await expect(video).toHaveCount(0);
    await expect(image).toHaveCount(0);
    await expect(catalog.locator('img[src^="blob:"]')).toHaveCount(0);
    await expect(
      catalog.getByText("Transcript ready", { exact: true }),
    ).toHaveCount(0);
    refuse = false;
    await picker.selectOption(projectId);
    await expectPicture(image, 48, 24);
    await expectPicture(video, 48, 24, publicPoster);
    expect(unsupportedPosterReads).toBe(0);
    await expect(image.getByText("Ready", { exact: true })).toBeVisible();
    await expect(
      video.getByText("Transcript ready", { exact: true }),
    ).toBeVisible();

    // Kind filtering unmounts the media row, and returning preserves the
    // ordinary source title action rather than making thumbnails controls.
    await catalog.locator('[data-f="skind"]').selectOption("Web page");
    await expect(video).toHaveCount(0);
    await expect(image).toHaveCount(0);
    await catalog.locator('[data-f="skind"]').selectOption("any");
    await expectPicture(image, 48, 24);
    await article
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    await expect(
      page.getByRole("region", { name: "Source workspace" }),
    ).toBeVisible();
  });
}

test("#836 Kind offers PDF when the only PDF is past the first page", async ({
  page,
}) => {
  await research(page, {
    extraSources: Array.from({ length: 30 }, (_, index) =>
      LibrarySourceSchema.parse({
        projectId,
        id: id(3000 + index),
        kind: "offline",
        version: 1,
        details: {},
        bibliography: { title: confirmed(`Earlier source ${index + 1}`) },
      }),
    ),
  });
  const catalog = page.getByRole("region", { name: "Research sources" });
  const rows = catalog.locator("[data-srow]");
  await expect(rows).toHaveCount(30);
  await expect(rows.filter({ hasText: "Fixture pdf" })).toHaveCount(0);
  await catalog.locator('[data-f="skind"]').selectOption("PDF");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Fixture pdf");
});

for (const reader of [false, true]) {
  test(`Sources row shows exact transcription progress and scoped cancel (${reader ? "viewer" : "writer"})`, async ({
    page,
  }) => {
    await research(page, { reader });
    const batchId = id(960);
    const itemId = id(961);
    let item = processingItem(videoId, itemId, "transcribing", 3, batchId);
    const cancelWrites: unknown[] = [];
    await page.route(`**/api/projects/${projectId}/worklist?**`, (route) =>
      route.fulfill({
        json: {
          items: [
            {
              ...processingWorklistItem(projectId, item),
              activeTranscriptVersionId: id(969),
            },
          ],
          total: 1,
        },
      }),
    );
    await page.route(
      `**/api/projects/${projectId}/transcription-batches/${batchId}`,
      (route) => route.fulfill({ json: processingBatch(projectId, [item]) }),
    );
    await page.route(
      `**/api/projects/${projectId}/transcription-batches/${batchId}/items/${itemId}/cancel`,
      (route) => {
        cancelWrites.push(route.request().postDataJSON());
        item = { ...item, state: "canceling", version: 4 };
        return route.fulfill({
          json: {
            projectId,
            batchId,
            item,
            outcome: "canceling",
            jobCancellationRequested: true,
          },
        });
      },
    );
    const row = page
      .getByRole("region", { name: "Research sources" })
      .locator(`[data-srow="${videoId}"]`);
    await expect(row.getByText("Transcribing", { exact: true })).toBeVisible();
    await expect(
      row.getByText("Transcript ready", { exact: true }),
    ).toHaveCount(0);
    const cancel = row.getByRole("button", {
      name: "Cancel transcription for A fixture video",
    });
    if (reader) {
      await expect(cancel).toHaveCount(0);
      await expect(
        row.getByRole("button", {
          name: "Cancel batch containing A fixture video",
        }),
      ).toHaveCount(0);
      expect(cancelWrites).toEqual([]);
    } else {
      await cancel.click();
      await expect(row.getByText("Canceling…", { exact: true })).toBeVisible();
      await expect(cancel).toHaveCount(0);
      expect(cancelWrites).toEqual([
        expect.objectContaining({
          expectedVersion: 3,
          idempotencyKey: expect.any(String),
        }),
      ]);
      await expect(
        page.getByRole("region", { name: "Source workspace" }),
      ).toHaveCount(0);
    }
  });
}

// Generated signed-in fixture only: no provider, worker, or real batch.
for (const mode of [
  "writer",
  "reader",
  "terminal",
  "switch",
  "stale",
] as const) {
  test(`#719 Sources exact failed-row Retry (${mode})`, async ({ page }) => {
    const batchId = id(970);
    const aId = id(971);
    const cId = id(972);
    const itemId = id(973);
    const extra = (sourceId: string, title: string, media: string) =>
      LibrarySourceSchema.parse({
        projectId,
        id: sourceId,
        kind: "youtube",
        version: 1,
        bibliography: { title: confirmed(title) },
        sourceIdentity: {
          schemaVersion: 1,
          provider: "youtube",
          providerMediaId: media,
          canonicalUrl: `https://www.youtube.com/watch?v=${media}`,
        },
        details: {},
      });
    await research(page, {
      role: mode === "reader" ? "viewer" : "researcher",
      extraSources: [
        extra(aId, "Completed sibling", "abcdefghijk"),
        extra(cId, "Queued sibling", "bcdefghijkl"),
      ],
    });
    const a = processingItem(aId, id(974), "ready_for_review", 2, batchId);
    const c = processingItem(cId, id(975), "queued", 5, batchId);
    const b = {
      ...processingItem(videoId, itemId, "failed", 3, batchId),
      error: {
        code: "transient",
        message: "Synthetic retry failure",
        retryable: mode !== "terminal",
      },
    };
    let current: typeof a = b;
    const items = () => [a, current, c];
    const completedWork = processingWorklistItem(projectId, {
      ...a,
      state: "queued",
    });
    completedWork.processing.state = "ready";
    await page.route(`**/api/projects/${projectId}/worklist?**`, (route) =>
      route.fulfill({
        json: {
          items: [
            completedWork,
            processingWorklistItem(projectId, current),
            processingWorklistItem(projectId, c),
          ],
          total: 3,
        },
      }),
    );
    await page.route(
      `**/api/projects/${projectId}/transcription-batches/${batchId}`,
      (route) => route.fulfill({ json: processingBatch(projectId, items()) }),
    );
    const writes: { path: string; body: unknown }[] = [];
    const batchWrites: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() === "POST" &&
        path.includes("/transcription-batches")
      )
        batchWrites.push(path);
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = processingItem(videoId, itemId, "queued", 4, batchId);
    await page.route(
      `**/api/projects/${projectId}/transcription-batches/${batchId}/items/*/retry`,
      async (route) => {
        const path = new URL(route.request().url()).pathname;
        expect(path).toContain(`/items/${itemId}/retry`);
        expect(route.request().method()).toBe("POST");
        writes.push({ path, body: route.request().postDataJSON() });
        if (mode === "switch") {
          await held;
          await route
            .fulfill({
              json: { projectId, batchId, item: queued, outcome: "queued" },
            })
            .catch(() => {
              // The scoped client may have aborted.
            });
          return;
        }
        if (mode === "stale") {
          if (writes.length === 1) {
            current = {
              ...b,
              version: 4,
              error: { ...b.error, code: "source_unavailable" },
            };
            return route.fulfill({ status: 409, json: {} });
          }
          current = { ...queued, version: 5 };
          return route.fulfill({
            json: { projectId, batchId, item: current, outcome: "queued" },
          });
        }
        if (writes.length === 1)
          return route.fulfill({ status: 409, json: {} });
        if (writes.length === 2)
          return route.fulfill({ status: 503, json: {} });
        if (writes.length === 3)
          return route.fulfill({
            json: {
              projectId,
              batchId,
              item: { ...queued, version: 3 },
              outcome: "queued",
            },
          });
        current = queued;
        return route.fulfill({
          json: { projectId, batchId, item: current, outcome: "queued" },
        });
      },
    );
    const catalog = page.getByRole("region", { name: "Research sources" });
    const row = (sourceId: string) =>
      catalog.locator(`[data-srow="${sourceId}"]`);
    const failed = row(videoId);
    const retry = failed.getByRole("button", {
      name: "Retry transcription for A fixture video",
    });
    await expect(failed.getByText("Failed", { exact: true })).toBeVisible();
    await expect(row(aId)).toBeVisible();
    await expect(row(cId).getByText("Queued", { exact: true })).toBeVisible();
    for (const sibling of [aId, cId])
      await expect(
        row(sibling).getByRole("button", { name: /Retry transcription/ }),
      ).toHaveCount(0);
    if (mode === "reader" || mode === "terminal") {
      await expect(retry).toHaveCount(0);
      expect(writes).toEqual([]);
      expect(batchWrites).toEqual([]);
      return;
    }
    await expect(retry).toBeEnabled();
    // Dispatch both clicks in the same turn, before React can repaint disabled.
    await retry.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect.poll(() => writes.length).toBe(1);
    const nav = page.getByRole("navigation", { name: "Research", exact: true });
    if (mode === "switch") {
      try {
        await expect(retry).toBeDisabled();
        await nav.locator(LIBRARY_TAB).click();
        await expect(
          page.getByRole("region", { name: "Research library" }),
        ).toBeVisible();
        await expect(catalog).toHaveCount(0);
        await nav.locator(SOURCES_TAB).click();
        await expect(retry).toBeEnabled();
      } finally {
        release();
      }
      await expect(retry).toBeEnabled();
      expect(writes).toHaveLength(1);
      expect(batchWrites).toEqual(writes.map(({ path }) => path));
      await expect(failed.getByText("Failed", { exact: true })).toBeVisible();
      return;
    }
    if (mode === "stale") {
      await expect(
        failed.getByText(
          "YouTube says this video is unavailable. It may be private, removed or blocked in this country.",
        ),
      ).toBeVisible();
      await retry.click();
      await expect(failed.getByText("Queued", { exact: true })).toBeVisible();
      expect(writes).toHaveLength(2);
      expect(writes[0]!.body).toEqual(
        expect.objectContaining({ expectedVersion: 3 }),
      );
      expect(writes[1]!.body).toEqual(
        expect.objectContaining({ expectedVersion: 4 }),
      );
      expect(writes[1]!.body).not.toEqual(writes[0]!.body);
      expect(batchWrites).toEqual(writes.map(({ path }) => path));
      return;
    }
    await expect(failed.getByRole("status")).toHaveText(
      "Retry was refused. Refreshing processing status.",
    );
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(failed.getByRole("status")).toHaveText(
      "Unable to apply the change. Refreshing processing status.",
    );
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(failed.getByRole("status")).toHaveText(
      "Retry receipt does not match this source.",
    );
    await expect(retry).toBeEnabled();
    await retry.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(failed.getByText("Queued", { exact: true })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(row(aId)).toBeVisible();
    await expect(row(aId).getByText("Queued", { exact: true })).toHaveCount(0);
    await expect(row(cId).getByText("Queued", { exact: true })).toBeVisible();
    expect(writes).toHaveLength(4);
    expect(batchWrites).toEqual(writes.map(({ path }) => path));
    expect(writes[0]!.body).toEqual({
      expectedVersion: 3,
      idempotencyKey: expect.stringMatching(
        /^source-transcription-retry:[a-f0-9]{64}$/,
      ),
    });
    expect(
      writes.every(
        (write) => JSON.stringify(write) === JSON.stringify(writes[0]),
      ),
    ).toBe(true);
    await expect(
      page.getByRole("region", { name: "Source workspace" }),
    ).toHaveCount(0);
  });
}

test("Sources confirms the exact manual batch and refreshes server cancellation", async ({
  page,
}) => {
  await research(page);
  const batchId = id(962);
  const itemId = id(963);
  const completed = processingItem(
    id(964),
    id(965),
    "ready_for_review",
    3,
    batchId,
  );
  let item = processingItem(videoId, itemId, "transcribing", 3, batchId);
  let detail = processingBatch(projectId, [item, completed]);
  const writes: unknown[] = [];
  await page.route(`**/api/projects/${projectId}/worklist?**`, (route) =>
    route.fulfill({
      json: { items: [processingWorklistItem(projectId, item)], total: 1 },
    }),
  );
  await page.route(
    `**/api/projects/${projectId}/transcription-batches`,
    (route) =>
      route.fulfill({
        json: { batches: [{ batch: detail.batch, progress: detail.progress }] },
      }),
  );
  await page.route(
    `**/api/projects/${projectId}/transcription-batches/${batchId}`,
    (route) => route.fulfill({ json: detail }),
  );
  await page.route(
    `**/api/projects/${projectId}/transcription-batches/${batchId}/control`,
    (route) => {
      writes.push(route.request().postDataJSON());
      item = { ...item, state: "canceling", version: 4 };
      detail = {
        ...detail,
        batch: { ...detail.batch, dispatchStatus: "canceled", version: 2 },
        items: [item, completed],
      };
      return route.fulfill({ json: detail });
    },
  );
  const row = page
    .getByRole("region", { name: "Research sources" })
    .locator(`[data-srow="${videoId}"]`);
  const cancel = row.getByRole("button", {
    name: "Cancel batch containing A fixture video",
  });
  await expect(cancel).toBeVisible();
  const prompts: string[] = [];
  page.once("dialog", async (dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await cancel.click();
  await expect(cancel).toBeEnabled();
  expect(writes).toEqual([]);
  page.once("dialog", async (dialog) => {
    prompts.push(dialog.message());
    await dialog.accept();
  });
  await cancel.click();
  await expect(row.getByText("Canceling…", { exact: true })).toBeVisible();
  expect(prompts).toEqual([
    "Cancel incomplete work in batch “Synthetic processing” (1 item)? Completed work will be kept.",
    "Cancel incomplete work in batch “Synthetic processing” (1 item)? Completed work will be kept.",
  ]);
  expect(writes).toEqual([{ action: "cancel_all", expectedVersion: 1 }]);
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-615 scoped replacement review at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    const pageId = id(915);
    const groupId = id(916);
    const first = id(917);
    const second = id(918);
    const base = `/cloud-api/api/projects/${projectId}`;
    const routeBase = `${base}/pages/${pageId}`;
    const png = async (width: number, height: number, background: string) =>
      sharp({
        create: { width, height, channels: 3, background },
      })
        .png()
        .toBuffer();
    const old = await png(600, 800, "#ffffff");
    const replacement = await png(400, 500, "#c6dded");
    const wrong = await png(400, 500, "#cebbbc");
    const hash = (bytes: Buffer) =>
      "sha256:" + createHash("sha256").update(bytes).digest("hex");
    const capture = {
      captureId: id(919),
      rasterDigest: hash(old),
      width: 600,
      height: 800,
    };
    const newCapture = {
      captureId: id(920),
      rasterDigest: hash(replacement),
      width: 400,
      height: 500,
    };
    const head = { revision: 1, revisionHash: "sha256:" + "1".repeat(64) };
    const nextHead = { revision: 2, revisionHash: "sha256:" + "2".repeat(64) };
    const box = { x: 10, y: 20, width: 30, height: 40 };
    const groups = [
      {
        id: groupId,
        name: "Earlier regions",
        regions: [first, second].map((id) => ({
          id,
          kind: "box",
          shape: "box",
          box,
        })),
      },
    ];
    const makePage = (
      savedHead: typeof head,
      savedCapture: typeof capture,
      savedGroups: typeof groups,
    ) => ({
      kind: "page",
      id: pageId,
      projectId,
      sourceId: articleId,
      head: savedHead,
      revision: {
        schema: "vera.page-revision.v1",
        pageId,
        sourceId: articleId,
        ...savedHead,
        capture: savedCapture,
        groups: savedGroups,
      },
    });
    const initial = makePage(head, capture, groups);
    const nextBox = { x: 40, y: 50, width: 80, height: 90 };
    const saved = makePage(nextHead, newCapture, [
      {
        ...groups[0]!,
        regions: [{ id: second, kind: "box", shape: "box", box: nextBox }],
      },
    ]);
    let current = initial;
    let own: {
      projectId: string;
      sourceId: string;
      pageId: string;
      reviewId: string;
      expectedSourceVersion: number;
      review: {
        baseHead: typeof head;
        capture: typeof capture;
        regions: { regionId: string; outcome: string }[];
      };
    } | null = {
      projectId,
      sourceId: articleId,
      pageId,
      reviewId: id(921),
      expectedSourceVersion: 1,
      review: {
        baseHead: head,
        capture: newCapture,
        regions: [first, second].map((regionId) => ({
          regionId,
          outcome: "missing",
        })),
      },
    };
    let wrongRaster = true;
    let wrongScope = true;
    let denied = false;
    let failSavedRaster = true;
    const writes: unknown[] = [];
    await page.route(
      `**${base}/sources/${articleId}/page?includeCaptureMetadata=1`,
      (route) => route.fulfill({ json: current }),
    );
    await page.route(`**${routeBase}/revisions/*/raster?*`, (route) => {
      const earlier = route.request().url().includes("/revisions/1/");
      if (!earlier && failSavedRaster)
        return route.fulfill({ status: 503, json: {} });
      return route.fulfill({
        contentType: "image/png",
        body: earlier ? old : replacement,
      });
    });
    await page.route(`**${routeBase}/refresh/reviews`, (route) =>
      denied
        ? route.fulfill({ status: 403, json: {} })
        : route.fulfill({
            json: wrongScope && own ? { ...own, sourceId: id(999) } : own,
          }),
    );
    await page.route(`**${routeBase}/refresh/reviews/*/raster`, (route) => {
      expect(route.request().url()).toContain(`/${own?.reviewId}/raster`);
      return route.fulfill({
        contentType: "image/png",
        body: wrongRaster ? wrong : replacement,
      });
    });
    await page.route(`**${routeBase}/refresh`, (route) => {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (body.action === "save") {
        expect(body.expected).toEqual(head);
        expect(body.capture).toEqual(newCapture);
        expect(body.decisions).toEqual([
          { regionId: first, decision: "remove" },
          { regionId: second, decision: "redraw", box: nextBox },
        ]);
        expect(body.confirmationDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
        if (writes.length === 1)
          return route.fulfill({ status: 503, json: {} });
        expect(body).toEqual(writes[0]);
        current = saved;
        own = null;
        return route.fulfill({ json: saved });
      }
      expect(body).toEqual({ action: "cancel", reviewId: id(922) });
      own = null;
      return route.fulfill({ json: { cancelled: true } });
    });
    await page
      .getByRole("button", { name: "A fixture article", exact: true })
      .click();
    const pictureTab = page.getByRole("button", {
      name: "Page picture",
      exact: true,
    });
    await pictureTab.click();
    const panel = page.locator(".research-page-workspace");
    const savedImage = panel.getByRole("img", { name: "Saved page picture" });
    const reviewImage = panel.getByRole("img", {
      name: "Replacement page picture",
    });
    const start = panel.getByRole("button", {
      name: "Review recapture",
      exact: true,
    });
    const use = panel.getByRole("button", { name: "Use as revision 2" });
    const row = (id: string) => panel.locator(`[data-rv="${id}"]`);
    const progress = panel.locator('[data-f="reviewlist"] h3');
    await expect(savedImage).toBeVisible();
    await expect(
      panel.getByRole("button", { name: "Refresh review" }),
    ).toBeVisible();
    await expect(start).toHaveCount(0);
    wrongScope = false;
    await panel.getByRole("button", { name: "Refresh review" }).click();
    await expect(start).toBeEnabled();
    expect(writes).toHaveLength(0);
    await start.click();
    await expect(
      panel.getByText(/does not match its capture digest/),
    ).toBeVisible();
    await expect(use).toBeDisabled();
    await expect(
      row(first).getByRole("button", { name: "Remove" }),
    ).toBeDisabled();
    wrongRaster = false;
    await panel
      .getByRole("button", { name: "Try replacement picture again" })
      .click();
    await expect(reviewImage).toBeVisible();
    await expect(savedImage).toHaveCount(0);
    await expect(panel.locator("[data-review-raster] svg rect")).toHaveCount(0);
    await expect(progress).toHaveText("Review recapture · 0 of 2 decided");
    await row(first).getByRole("button", { name: "Remove" }).click();
    await expect(progress).toHaveText("Review recapture · 1 of 2 decided");
    await row(second).getByRole("button", { name: "Redraw as box" }).click();
    await expect(
      panel.getByRole("button", { name: "Confirm redraw" }),
    ).toBeDisabled();
    await panel.locator('[data-f="pane"]').evaluate((element) => {
      element.scrollTop = 0;
      element.scrollLeft = 0;
    });
    const bounds = await reviewImage.boundingBox();
    if (!bounds) throw new Error("replacement not laid out");
    await page.mouse.move(
      bounds.x + bounds.width * 0.1,
      bounds.y + bounds.height * 0.1,
    );
    await page.mouse.down();
    await page.mouse.move(
      bounds.x + bounds.width * 0.3,
      bounds.y + bounds.height * 0.28,
    );
    await page.mouse.up();
    await expect(panel.locator("[data-review-draft]")).toHaveCount(1);
    await expect(progress).toHaveText("Review recapture · 1 of 2 decided");
    await expect(use).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(panel.locator("[data-review-draft]")).toHaveCount(0);
    await row(second).getByRole("button", { name: "Redraw as box" }).click();
    const fields = panel.getByRole("group", {
      name: "Replacement box in native pixels",
    });
    for (const [name, value] of Object.entries(nextBox)) {
      await fields
        .getByRole("spinbutton", {
          name:
            name === "x"
              ? "X"
              : name === "y"
                ? "Y"
                : name === "width"
                  ? "Width"
                  : "Height",
          exact: true,
        })
        .fill(String(value));
    }
    await panel.getByRole("button", { name: "Confirm redraw" }).click();
    await expect(progress).toHaveText("Review recapture · 2 of 2 decided");
    await expect(
      panel.locator(`[data-review-confirmed="${second}"]`),
    ).toHaveAttribute("width", "80");
    expect(writes).toHaveLength(0);
    await use.click();
    await expect(
      panel.getByRole("button", { name: "Retry save" }),
    ).toBeVisible();
    await expect(
      row(first).getByRole("button", { name: "Remove" }),
    ).toBeDisabled();
    await expect(
      panel.getByRole("button", { name: "Discard recapture" }),
    ).toBeDisabled();
    await panel.getByRole("button", { name: "Retry save" }).click();
    await expect(savedImage).toBeVisible();
    await expect(
      panel.getByText(/displayed revision is unchanged/),
    ).toBeVisible();
    await expect(savedImage).toHaveJSProperty("naturalWidth", 600);
    failSavedRaster = false;
    await panel
      .getByRole("button", { name: /view latest saved revision/i })
      .click();
    await expect(savedImage).toHaveJSProperty("naturalWidth", 400);
    await expect(
      panel.getByText(/all changes saved · revision 2/),
    ).toBeVisible();
    await expect(start).toHaveCount(0);
    expect(writes).toHaveLength(2);
    // A second prepared review can be discarded without changing the saved head.
    own = {
      projectId,
      sourceId: articleId,
      pageId,
      reviewId: id(922),
      expectedSourceVersion: 1,
      review: {
        baseHead: nextHead,
        capture,
        regions: [{ regionId: second, outcome: "missing" }],
      },
    };
    // The second review raster must match its own receipt.
    await page.route(
      `**${routeBase}/refresh/reviews/${id(922)}/raster`,
      (route) => route.fulfill({ contentType: "image/png", body: old }),
    );
    await page.getByRole("button", { name: "Text", exact: true }).click();
    await pictureTab.click();
    await expect(start).toBeEnabled();
    await start.click();
    await expect(reviewImage).toBeVisible();
    denied = true;
    await expect(reviewImage).toHaveCount(0, { timeout: 20_000 });
    await expect(savedImage).toBeVisible();
    await expect(start).toHaveCount(0);
    expect(writes).toHaveLength(2);
    denied = false;
    await panel.getByRole("button", { name: "Refresh review" }).click();
    await expect(start).toBeEnabled();
    await start.click();
    await expect(reviewImage).toBeVisible();
    await panel.getByRole("button", { name: "Discard recapture" }).click();
    await expect(savedImage).toBeVisible();
    await expect(
      panel.getByText(/all changes saved · revision 2/),
    ).toBeVisible();
    await expect(start).toHaveCount(0);
    expect(writes).toHaveLength(3);
    await page.getByRole("button", { name: "Text", exact: true }).click();
    await pictureTab.click();
    await expect(savedImage).toBeVisible();
    await expect(start).toHaveCount(0);
    expect(writes).toHaveLength(3);
  });
}

test("Research #720 adopted empty recapture keeps its exact confirmation date", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await research(page);
  const pageId = id(72001);
  const reviewId = id(72002);
  const base = `/cloud-api/api/projects/${projectId}`;
  const routeBase = `${base}/pages/${pageId}`;
  const png = (width: number, height: number, background: string) =>
    sharp({ create: { width, height, channels: 3, background } })
      .png()
      .toBuffer();
  const old = await png(600, 800, "#ffffff");
  const replacement = await png(400, 500, "#c6dded");
  const makePage = (
    revision: number,
    raster: Buffer,
    width: number,
    height: number,
  ) => {
    const head = {
      revision,
      revisionHash: "sha256:" + String(revision).repeat(64),
    };
    return {
      kind: "page",
      id: pageId,
      projectId,
      sourceId: articleId,
      head,
      revision: {
        schema: "vera.page-revision.v1",
        pageId,
        sourceId: articleId,
        ...head,
        capture: {
          captureId: id(72010 + revision),
          rasterDigest:
            "sha256:" + createHash("sha256").update(raster).digest("hex"),
          width,
          height,
        },
        groups: [],
      },
    };
  };
  const initial = makePage(1, old, 600, 800);
  const saved = makePage(2, replacement, 400, 500);
  const confirmed = {
    ...saved,
    captureMetadata: {
      captureId: saved.revision.capture.captureId,
      confirmedAt: "2026-12-20T06:12:00.000Z",
    },
  };
  const original = {
    ...initial,
    captureMetadata: {
      captureId: initial.revision.capture.captureId,
      confirmedAt: "2026-11-20T14:05:00.000Z",
    },
  };
  const mismatched = {
    ...confirmed,
    captureMetadata: { ...confirmed.captureMetadata, captureId: id(72099) },
    revision: {
      ...confirmed.revision,
      capture: { ...saved.revision.capture, captureId: id(72099) },
    },
  };
  let mode: "old" | "mismatch" | "matching" = "old";
  let committed = false;
  const sourceReads: string[] = [];
  const rasterReads: number[] = [];
  let replacementReads = 0;
  let writes = 0;
  await page.route(
    `**${base}/sources/${articleId}/page?includeCaptureMetadata=1`,
    (route) => {
      sourceReads.push(mode);
      return route.fulfill({
        json:
          mode === "old"
            ? original
            : mode === "mismatch"
              ? mismatched
              : confirmed,
      });
    },
  );
  await page.route(`**${routeBase}/revisions/*/raster?*`, (route) => {
    const url = new URL(route.request().url());
    const revision = Number(url.pathname.split("/").at(-2));
    expect(url.searchParams.get("revisionHash")).toBe(
      revision === 1 ? initial.head.revisionHash : saved.head.revisionHash,
    );
    rasterReads.push(revision);
    return route.fulfill({
      contentType: "image/png",
      body: revision === 1 ? old : replacement,
    });
  });
  await page.route(`**${routeBase}/refresh/reviews`, (route) =>
    route.fulfill({
      json: committed
        ? null
        : {
            projectId,
            sourceId: articleId,
            pageId,
            reviewId,
            expectedSourceVersion: 1,
            review: {
              baseHead: initial.head,
              capture: saved.revision.capture,
              regions: [],
            },
          },
    }),
  );
  await page.route(
    `**${routeBase}/refresh/reviews/${reviewId}/raster`,
    (route) => {
      replacementReads++;
      return route.fulfill({ contentType: "image/png", body: replacement });
    },
  );
  await page.route(`**${routeBase}/refresh`, (route) => {
    writes++;
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({
      action: "save",
      expected: initial.head,
      capture: saved.revision.capture,
      reviewId,
      decisions: [],
    });
    committed = true;
    // The write receipt deliberately lacks captureMetadata, as on the server.
    return route.fulfill({ json: saved });
  });
  await page
    .getByRole("button", { name: "A fixture article", exact: true })
    .click();
  const pictureTab = page.getByRole("button", {
    name: "Page picture",
    exact: true,
  });
  await pictureTab.click();
  const panel = page.locator(".research-page-workspace");
  const subtitle = panel.locator('[data-f="picline"]');
  const image = panel.getByRole("img", { name: "Saved page picture" });
  await expect(image).toHaveJSProperty("naturalWidth", 600);
  await expect(subtitle).toHaveText(
    "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
  );
  const initialRasterReads = [...rasterReads];
  expect(initialRasterReads.length).toBeGreaterThan(0);
  expect(initialRasterReads.every((revision) => revision === 1)).toBe(true);
  await panel
    .getByRole("button", { name: "Review recapture", exact: true })
    .click();
  await expect(
    panel.getByRole("img", { name: "Replacement page picture" }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Use as revision 2" }).click();
  await expect(image).toHaveJSProperty("naturalWidth", 400);
  await expect(subtitle).toHaveText("Page picture · revision 2");

  mode = "mismatch";
  await expect
    .poll(() => sourceReads.includes("mismatch"), { timeout: 10_000 })
    .toBe(true);
  await expect(subtitle).toHaveText("Page picture · revision 2");

  mode = "matching";
  await expect
    .poll(() => sourceReads.includes("matching"), { timeout: 10_000 })
    .toBe(true);
  const confirmation =
    "Page picture · Picture confirmed, 20 Dec 2026, 6:12 am UTC";
  await expect(subtitle).toHaveText(confirmation);
  expect(rasterReads).toEqual([...initialRasterReads, 2]);
  expect(replacementReads).toBe(1);

  // An old head returned by a later ordinary poll cannot replace the date.
  const readsBeforeStale = sourceReads.length;
  mode = "old";
  await expect
    .poll(() => sourceReads.slice(readsBeforeStale).includes("old"), {
      timeout: 10_000,
    })
    .toBe(true);
  await expect(subtitle).toHaveText(confirmation);
  await expect(image).toHaveJSProperty("naturalWidth", 400);
  expect(rasterReads).toEqual([...initialRasterReads, 2]);

  mode = "matching";
  const readsBeforeReopen = sourceReads.length;
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await pictureTab.click();
  await expect(subtitle).toHaveText(confirmation);
  await expect(image).toHaveJSProperty("naturalWidth", 400);
  await expect
    .poll(() => sourceReads.length)
    .toBeGreaterThan(readsBeforeReopen);
  // The admitted immutable raster stays mounted across reading modes. Refresh
  // the head, but never refetch or replace an already decoded matching pin.
  expect(rasterReads).toEqual([...initialRasterReads, 2]);
  expect(replacementReads).toBe(1);
  expect(writes).toBe(1);
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
])
  test(`the wheel scrolls the desktop Library to its last item at ${viewport.width}x${viewport.height} (#793)`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page, { desktop: true, countFixture: true });
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const rows = page
      .getByRole("listbox", { name: /^Library items/ })
      .getByRole("option");
    await expect(rows.first()).toBeInViewport();
    await page.mouse.move(viewport.width / 3, viewport.height - 200);
    // By wheel only: Playwright's own scrolling also moves a frame that the
    // person cannot scroll.
    await expect(async () => {
      await page.mouse.wheel(0, 700);
      await expect(rows.last()).toBeInViewport({ ratio: 1, timeout: 200 });
    }).toPass({ timeout: 10_000 });
    const box = (await rows.last().boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const detail = page.getByRole("region", { name: "Library item detail" });
    await expect(
      detail.getByRole("button", {
        name: /^(Close detail|← Back to Library)$/,
      }),
    ).toBeInViewport({ ratio: 1 });
  });

for (const desktop of [false, true]) {
  test(`Library clip export capability is ${desktop ? "desktop-only and unavailable without a candidate" : "absent from hosted Library"}`, async ({
    page,
  }) => {
    await research(page, { desktop });
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    await page
      .getByRole("listbox", { name: /^Library items/ })
      .getByRole("option")
      .filter({ hasText: "A clip excerpt" })
      .click();
    const detail = page.getByRole("region", { name: "Library item detail" });
    const exportToggle = detail.locator('[data-f="export"]');
    if (desktop) {
      await expect(exportToggle).toBeVisible();
      await exportToggle.click();
      await expect(
        detail.getByRole("button", { name: "Start export" }),
      ).toBeDisabled();
    } else {
      await expect(exportToggle).toHaveCount(0);
    }
  });
}

// #747: independent app-only transient evidence, not new reference baselines.
// r14 owns centered modal placement and the scrollable Typed dialog.
async function attachTransientOverlay(
  page: Page,
  state: string,
  overlay?: Locator,
  centered = false,
) {
  const viewport = page.viewportSize()!;
  const rect = overlay ? await overlay.boundingBox() : null;
  const name = `r747-web-${viewport.width}x${viewport.height}-${state}`;
  await test.info().attach(name, {
    body: await page.screenshot({ animations: "disabled", fullPage: false }),
    contentType: "image/png",
  });
  if (overlay) {
    const issues = overlayPlacementIssues(rect, viewport, centered);
    await test.info().attach(`${name}-geometry`, {
      body: JSON.stringify({
        state,
        viewport,
        rect,
        issues,
        renderer: "Chromium web",
        role: "owner",
      }),
      contentType: "application/json",
    });
    expect(issues, state).toEqual([]);
  }
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 1100, height: 780 },
]) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`R747 transient atlas: Add dialog placement, scroll and return focus at ${size}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    const catalog = page.getByRole("region", { name: "Research sources" });
    const trigger = catalog.getByRole("button", { name: "+ Add source" });
    await trigger.click();
    const dialog = catalog.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    await expect(dialog.getByLabel("Link", { exact: true })).toBeFocused();
    await expect(
      dialog.getByRole("button", { name: "Add source", exact: true }),
    ).toBeDisabled();
    await attachTransientOverlay(page, "link-empty", dialog, true);

    // Displace the real overlay; the acceptance predicate must reject it.
    const original = await dialog.evaluate(
      (node: HTMLElement) => node.style.transform,
    );
    try {
      await dialog.evaluate((node: HTMLElement) => {
        node.style.transform = "translateX(100vw)";
      });
      const issues = overlayPlacementIssues(
        await dialog.boundingBox(),
        viewport,
        true,
      );
      expect(issues).toContain("right edge clipped");
      expect(issues).toContain("not horizontally centered");
      await test.info().attach(`r747-${size}-negative-misplaced`, {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
    } finally {
      await dialog.evaluate((node: HTMLElement, transform) => {
        node.style.transform = transform;
      }, original);
    }
    expect(
      overlayPlacementIssues(await dialog.boundingBox(), viewport, true),
    ).toEqual([]);

    await dialog.getByRole("tab", { name: "File", exact: true }).click();
    const openDesktop = dialog.getByRole("button", {
      name: "Open in Desktop",
      exact: true,
    });
    await expect(openDesktop).toHaveAttribute("aria-disabled", "true");
    await openDesktop.focus();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    await attachTransientOverlay(page, "file-disabled-tooltip", tooltip);
    const anchor = await openDesktop.boundingBox();
    const tip = await tooltip.boundingBox();
    expect(anchor).not.toBeNull();
    expect(tip).not.toBeNull();
    expect(Math.abs(tip!.x - anchor!.x)).toBeLessThanOrEqual(1);
    expect(
      Math.abs(tip!.y - (anchor!.y + anchor!.height + 6)),
    ).toBeLessThanOrEqual(1);

    await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
    await expect(tooltip).toHaveCount(0);
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    await attachTransientOverlay(page, "typed-empty", dialog, true);
    await dialog.getByLabel("Article title · required").fill("Synthetic title");
    await dialog
      .getByLabel("Quote · required")
      .fill("Synthetic quote ".repeat(40));
    await expect(save).toBeEnabled();
    await save.scrollIntoViewIfNeeded();
    await expect(save).toBeInViewport({ ratio: 1 });
    await attachTransientOverlay(page, "typed-footer", dialog, true);
    expect(
      await dialog.evaluate((node) => getComputedStyle(node).overflowY),
    ).toBe("auto");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await attachTransientOverlay(page, "closed-return-focus");
  });

  test(`R747 transient atlas: Add dialog held loading and recoverable refusal at ${size}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await research(page);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    await page.route(
      `**/api/projects/${projectId}/transcription-batches`,
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        requests++;
        await hold;
        return route.fulfill({
          status: 429,
          json: {
            error: {
              code: "transcription_queue_limit",
              message: "Fixture queue full",
              retryable: true,
            },
          },
        });
      },
    );
    const catalog = page.getByRole("region", { name: "Research sources" });
    const trigger = catalog.getByRole("button", { name: "+ Add source" });
    await trigger.click();
    const dialog = catalog.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    const input = dialog.getByLabel("Link", { exact: true });
    const submit = dialog.getByRole("button", {
      name: "Add source",
      exact: true,
    });
    const url = "https://youtu.be/abcdefghijk";
    try {
      await input.fill(url);
      await submit.click();
      await expect.poll(() => requests).toBe(1);
      await expect(
        dialog.getByRole("status").filter({ hasText: "Saving…" }),
      ).toBeVisible();
      await expect(submit).toBeDisabled();
      await expect(
        dialog.getByRole("button", { name: "Bulk add", exact: true }),
      ).toBeDisabled();
      await attachTransientOverlay(page, "link-loading", dialog, true);
    } finally {
      release();
    }
    await expect(dialog.getByRole("alert")).toContainText("Fixture queue full");
    await expect(input).toHaveValue(url);
    await expect(submit).toBeEnabled();
    await attachTransientOverlay(
      page,
      "link-recoverable-refusal",
      dialog,
      true,
    );
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    expect(requests).toBe(1);
  });
}

/** #746: measure the loaded catalog, not a hand-built DOM or an image baseline. */
async function catalogStressMeasurements(list: Locator, mutateRow?: string) {
  return list.evaluate((element, mutateRow): CatalogHorizontalMeasurement[] => {
    const root = document.documentElement;
    const listBox = element.getBoundingClientRect();
    const viewport = { left: 0, right: root.clientWidth };
    const measurement = (
      label: string,
      node: Element,
      container: { left: number; right: number },
    ) => {
      const box = node.getBoundingClientRect();
      return {
        label,
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth,
        left: box.left,
        right: box.right,
        containerLeft: container.left,
        containerRight: container.right,
      };
    };
    const target = mutateRow
      ? element.querySelector<HTMLElement>(`[data-row="${mutateRow}"]`)
      : null;
    if (mutateRow && !target) throw new Error("Missing mutation target");
    const priorStyle = target?.getAttribute("style");
    try {
      // Mutate and measure in one browser turn; a React refresh cannot reset
      // the inline style between the negative control and its measurement.
      target?.style.setProperty("min-width", "400vw", "important");
      return [
        measurement("document", root, viewport),
        measurement("list", element, viewport),
        ...Array.from(
          element.querySelectorAll(
            ":scope > [role=listitem], :scope > [role=option]",
          ),
          (row) =>
            measurement(
              row.getAttribute("data-srow") ??
                row.getAttribute("data-row") ??
                "row",
              row,
              listBox,
            ),
        ),
      ];
    } finally {
      if (target) {
        if (priorStyle == null) target.removeAttribute("style");
        else target.setAttribute("style", priorStyle);
      }
    }
  }, mutateRow);
}

async function attachCatalogStress(page: Page, state: string) {
  const viewport = page.viewportSize()!;
  await test
    .info()
    .attach(`r746-${state}-web-owner-${viewport.width}x${viewport.height}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1152, height: 768 },
  { width: 1024, height: 768 },
]) {
  test(`R746 Sources content stress at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const stressSources = [
      LibrarySourceSchema.parse({
        projectId,
        id: id(7460),
        version: 1,
        kind: "web_page",
        bibliography: {
          title: confirmed(stressTitle),
          authors: { value: [stressMetadata], state: "confirmed" },
          url: confirmed(stressUrl),
        },
        details: {},
      }),
      LibrarySourceSchema.parse({
        projectId,
        id: id(7461),
        version: 1,
        kind: "web_page",
        bibliography: { url: confirmed(stressUrl) },
        details: {},
      }),
    ];
    await research(page, { extraSources: stressSources });
    const catalog = page.getByRole("region", { name: "Research sources" });
    const list = catalog.getByRole("list", { name: "Sources", exact: true });
    const title = list.getByRole("button", { name: stressTitle, exact: true });
    const url = list.getByRole("button", { name: stressUrl, exact: true });
    await expect(title).toBeVisible();
    await expect(url).toBeVisible();
    const add = catalog.getByRole("button", {
      name: "+ Add source",
      exact: true,
    });
    await expect(add).toBeEnabled();
    // The development Web Connect action scrolls to legacy tools below
    // Sources. Start at the actual whole-window opening position (#749).
    await page.evaluate(() =>
      window.scrollTo({ top: 0, left: 0, behavior: "instant" }),
    );
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect.soft(add).toBeInViewport();
    await title.scrollIntoViewIfNeeded();
    await expect.soft(await page.evaluate(() => window.scrollY)).toBe(0);
    await attachCatalogStress(page, "sources-long-title");
    await expect(title).toHaveAttribute("title", stressTitle);
    await expect(url).toHaveAttribute("title", stressUrl);
    await expect.soft(add).toBeInViewport();
    await expect
      .soft(
        catalog.getByRole("button", {
          name: `Hide source: ${stressTitle}`,
          exact: true,
        }),
      )
      .toBeInViewport();
    await expect.soft
      .poll(async () =>
        catalogHorizontalViolations(await catalogStressMeasurements(list)),
      )
      .toEqual([]);

    await url.scrollIntoViewIfNeeded();
    await attachCatalogStress(page, "sources-long-url");
    const kind = catalog.getByRole("combobox", { name: "Kind", exact: true });
    await kind.selectOption("YouTube");
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(
      list.getByRole("button", { name: "A fixture video", exact: true }),
    ).toBeInViewport();
    await attachCatalogStress(page, "sources-single");
    await expect.soft
      .poll(async () =>
        catalogHorizontalViolations(await catalogStressMeasurements(list)),
      )
      .toEqual([]);
    await kind.selectOption("any");
    await expect(title).toBeVisible();
  });

  test(`R746 Library content stress at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { items } = await research(page, { articleTitle: stressTitle });
    const base = {
      projectId,
      createdBy: userId,
      version: 1,
      createdAt: now,
      updatedAt: now,
      topics: ["Evidence"],
      notes: "",
    };
    const quote = LibraryItemSchema.parse({
      ...base,
      id: id(7462),
      sourceId: articleId,
      kind: "quote",
      content: {
        text: stressQuote,
        speaker: stressMetadata,
        speakerTitle: "研究者 — مؤلف",
      },
    });
    const still = LibraryItemSchema.parse({
      ...base,
      id: id(7463),
      sourceId: id(10),
      kind: "still",
      content: { title: stressStillTitle, credit: stressMetadata },
    });
    items.unshift(quote, still);
    items.push(
      ...Array.from({ length: stressDenseCount }, (_, index) =>
        LibraryItemSchema.parse({
          ...base,
          id: id(7470 + index),
          sourceId: articleId,
          kind: "quote",
          content: { text: `Dense fixture ${index} — ${"字".repeat(100)}` },
        }),
      ),
    );
    const thumbnailRequests = new Set<string>();
    await page.route(
      `**/cloud-api/api/projects/${projectId}/stills/*/assets/thumbnail`,
      (route) => {
        const pathname = new URL(route.request().url()).pathname;
        thumbnailRequests.add(pathname);
        // Distinguish missing (404) from malformed raster (200).
        return pathname.includes(still.id)
          ? route.fulfill({ contentType: "image/png", body: "not an image" })
          : route.fulfill({ status: 404 });
      },
    );
    await page.locator(LIBRARY_TAB).click();
    const library = page.getByRole("region", { name: "Research library" });
    const list = library.getByRole("listbox");
    const rows = list.getByRole("option");
    await expect(rows).toHaveCount(stressDenseCount + 5);
    const quoteRow = list.locator(`[data-row="${quote.id}"]`);
    const broken = list.locator(`[data-row="${still.id}"]`);
    const missing = rows.filter({ hasText: "A retained still" });
    await expect(quoteRow).toHaveAccessibleName(/stress-quote/);
    await expect(
      quoteRow.getByText(stressTitle, { exact: true }),
    ).toBeVisible();
    await broken.scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        [...thumbnailRequests].some((path) => path.includes(still.id)),
      )
      .toBe(true);
    await expect(broken.locator("img")).toHaveCount(0);
    await expect(broken.locator("svg rect")).toBeVisible();
    await missing.scrollIntoViewIfNeeded();
    await expect.poll(() => thumbnailRequests.size).toBeGreaterThanOrEqual(2);
    await expect(missing.locator("img")).toHaveCount(0);
    await expect(missing.locator("svg rect")).toBeVisible();
    await quoteRow.scrollIntoViewIfNeeded();
    await attachCatalogStress(page, "library-dense");
    await expect.soft
      .poll(async () =>
        catalogHorizontalViolations(await catalogStressMeasurements(list)),
      )
      .toEqual([]);

    // A browser-only mutation, restored even when the guard fails. It must
    // trip the exact same geometry checker as the unmodified catalog.
    const originalOverflow =
      catalogHorizontalViolations(await catalogStressMeasurements(list)).find(
        (failure) => failure.label === quote.id,
      )?.overflow ?? 0;
    expect(
      catalogHorizontalViolations(
        await catalogStressMeasurements(list, quote.id),
      ).some(
        (failure) =>
          failure.label === quote.id &&
          failure.overflow > originalOverflow + 100,
      ),
    ).toBe(true);
    await expect.soft
      .poll(async () =>
        catalogHorizontalViolations(await catalogStressMeasurements(list)),
      )
      .toEqual([]);

    // Scroll to a real final card; clicking the thumbnail side must open that
    // exact row, and closing the detail must return focus to that row.
    const search = library.getByRole("searchbox", { name: "Search Library" });
    const last = rows.last();
    const documentY = await page.evaluate(() => window.scrollY);
    const searchBox = await search.boundingBox();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    const listY = await list.evaluate((element) => element.scrollTop);
    expect
      .soft(listY, "r14 Library list owns vertical scrolling")
      .toBeGreaterThan(0);
    expect.soft(await page.evaluate(() => window.scrollY)).toBe(documentY);
    expect(await search.boundingBox()).toEqual(searchBox);
    await attachCatalogStress(page, "library-bottom");
    const idBefore = await last.getAttribute("data-row");
    const selected = items.find((item) => item.id === idBefore);
    if (selected?.kind !== "quote") throw new Error("Expected a dense quote");
    await last.click({ position: { x: 25, y: 25 } });
    const detail = page.getByRole("region", { name: "Library item detail" });
    await expect(
      detail.getByRole("heading", { level: 2, name: "Quote", exact: true }),
    ).toBeVisible();
    await expect(detail).toContainText(selected.content.text);
    await attachCatalogStress(page, "library-detail");
    // Its long source title wraps or clips inside the detail, not past it.
    await expect
      .soft(
        await detail.evaluate((node) => node.scrollWidth - node.clientWidth),
      )
      .toBeLessThanOrEqual(1);
    if (await list.isVisible()) {
      await expect(last).toHaveAttribute("aria-selected", "true");
      await detail.getByRole("button", { name: "Close detail" }).click();
    } else {
      await detail.getByRole("button", { name: "← Back to Library" }).click();
    }
    await expect(list).toBeVisible();
    await expect(list.locator(`[data-row="${idBefore}"]`)).toBeFocused();
    await expect(last).toBeInViewport();
    await expect.soft
      .poll(async () =>
        Math.abs((await list.evaluate((element) => element.scrollTop)) - listY),
      )
      .toBeLessThanOrEqual(2);
    await search.fill("stress-still");
    await expect(rows).toHaveCount(1);
    await expect(broken).toBeInViewport();
    await expect(search).toBeInViewport();
    await attachCatalogStress(page, "library-single");
    // r14's list fills the frame however few items it holds.
    await expect.soft
      .poll(() =>
        list.evaluate((node) =>
          Math.abs(
            node.getBoundingClientRect().bottom +
              window.scrollY -
              window.innerHeight,
          ),
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect.soft
      .poll(async () =>
        catalogHorizontalViolations(await catalogStressMeasurements(list)),
      )
      .toEqual([]);
    await library.getByRole("button", { name: "Clear search" }).click();
    await expect(rows).toHaveCount(stressDenseCount + 5);
  });
}

for (const desktop of [false, true]) {
  test(`RS-1046 ${desktop ? "desktop" : "hosted"} opens first selected keyword and ordinary title separately`, async ({
    page,
  }) => {
    const body =
      "Canopy. " +
      Array.from(
        { length: 100 },
        (_, i) => `Paragraph ${i}: words in the article.\n\n`,
      ).join("") +
      "Council appears here. Council again.";
    await research(page, { desktop, articleBody: body, keywordFixture: true });
    await page
      .locator(".source-keyword-chip")
      .filter({ hasText: "Council" })
      .click();
    await page
      .getByRole("button", { name: "Open first of 2 keyword hits" })
      .click();
    await expect(
      page.getByText("Opened first keyword hit.", { exact: true }),
    ).toBeVisible();
    const article = page.getByRole("document", { name: /^Article text/ });
    await expect(article).toContainText("Council appears here.");
    await expect(
      article.getByText("Council appears here. Council again.", {
        exact: true,
      }),
    ).toBeInViewport();
    await page
      .getByRole("button", { name: /^(← Sources|Back to Sources)$/ })
      .click();
    await page.locator(`[data-srow="${articleId}"] [data-f="stitle"]`).click();
    await expect(
      page.getByText("Opened first keyword hit.", { exact: true }),
    ).toHaveCount(0);
  });
}

test("RS-1046 refuses a first hit that becomes stale before workspace mount", async ({
  page,
}) => {
  await research(page, {
    articleBody: "Canopy. Council passage.",
    keywordFixture: true,
    keywordStaleOnMount: true,
  });
  await page
    .locator(".source-keyword-chip")
    .filter({ hasText: "Council" })
    .click();
  await page
    .locator('[data-srow="' + articleId + '"]')
    .getByRole("button", { name: "Open first of 1 keyword hits" })
    .click();
  await expect(
    page.getByText(
      "The keyword hit is no longer available in this exact source. Return to Sources and try again.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText("Opened first keyword hit.", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("document", { name: /^Article text/ }),
  ).toContainText("Council passage.");
});

test("RS-1046 retained speech opens the exact cue without autoplay or logging", async ({
  page,
}) => {
  const { sent } = await research(page, {
    speech: true,
    keywordFixture: true,
    keywordAudio: true,
  });
  await page
    .locator(".source-keyword-chip")
    .filter({ hasText: "Council" })
    .click();
  await page
    .locator('[data-srow="' + audioId + '"]')
    .getByRole("button", { name: "Open first of 1 keyword hits" })
    .click();
  const workspace = page.getByRole("region", { name: "Audio workspace" });
  await expect(
    workspace.getByText("Opened first keyword hit.", { exact: true }),
  ).toBeVisible();
  const audio = workspace.locator("audio");
  await expect
    .poll(() =>
      audio.evaluate((el: HTMLAudioElement) => ({
        paused: el.paused,
        position: el.currentTime,
      })),
    )
    .toEqual({ paused: true, position: 8 });
  await expect(
    workspace.getByText("Council passage", { exact: true }),
  ).toBeInViewport();
  expect(sent).toEqual([]);
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS#292 exact imported Library view at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "chromium-attribution",
      "Requires signed-in browser fixture",
    );
    await page.setViewportSize(viewport);
    const { items, sources } = await research(page, {
      attribution: { browserSession: true, roster: async () => [] },
    });
    const origin = {
      id: otherProjectId,
      name: "Other fixture",
      role: "owner" as const,
    };
    const source = { ...sources[0]!, projectId: otherProjectId };
    const originItem = LibraryItemSchema.parse({
      id: id(7001),
      projectId: otherProjectId,
      sourceId: source.id,
      kind: "quote",
      content: {
        text: "Cross-project exact quotation",
        speaker: "Fixture speaker",
        location: "¶3",
      },
      notes: "Keep this exact quotation.",
      topics: ["Fixture topic"],
      version: 1,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    const extraOriginItems = [id(7004), id(7005)].map((itemId, index) =>
      LibraryItemSchema.parse({
        ...originItem,
        id: itemId,
        notes: "",
        topics: [],
        ...(index === 0
          ? {
              kind: "clip",
              content: {
                text: "Cross-project timed clip",
                startMs: 760_000,
                endMs: 772_500,
              },
            }
          : { content: { text: "Cross-project range item 2" } }),
      }),
    );
    const copy = LibraryItemSchema.parse({
      ...originItem,
      id: id(7002),
      projectId,
      sourceId: sources[0]!.id,
    });
    // Same-time non-receipt record must not appear.
    const decoy = LibraryItemSchema.parse({
      ...copy,
      id: id(7003),
      content: { text: "Not in receipt" },
    });
    const prefix = `**/cloud-api/api/projects/${projectId}/library`;
    await page.route(prefix + "/import-search?**", (route) => {
      const query = new URL(route.request().url()).searchParams.get("q");
      const already = query === "already imported";
      const results =
        query === "unmatched"
          ? []
          : already
            ? [originItem]
            : [originItem, ...extraOriginItems];
      return route.fulfill({
        json: {
          targetProjectId: projectId,
          targetRole: "owner",
          projects: [origin],
          loggers: [{ id: userId, name: "Fixture Owner" }],
          hasMoreLoggers: false,
          results: results.map((item) => ({
            project: origin,
            item,
            source,
            loggerName: "Fixture Owner",
            canImport: !already,
            copyStatus: already ? "already" : "new",
          })),
          hasMore: false,
        },
      });
    });
    let posts = 0;
    let sent: unknown;
    await page.route(prefix + "/imports", async (route) => {
      posts++;
      const body = route.request().postDataJSON();
      // The retry after the dropped connection is the very same import.
      if (posts === 2) sent = body;
      if (posts === 3) expect(body).toEqual(sent);
      expect(body.items).toEqual([
        { originProjectId: otherProjectId, itemId: originItem.id, version: 1 },
      ]);
      if (posts === 1) {
        await route.fulfill({
          status: 400,
          json: {
            error: {
              code: "invalid_request",
              message: "Fixture refusal",
              retryable: false,
            },
          },
        });
        return;
      }
      if (posts === 2) {
        await route.abort("failed");
        return;
      }
      items.push(copy, decoy);
      await route.fulfill({
        json: {
          kind: "dialog",
          operationId: body.operationId,
          targetProjectId: projectId,
          importedBy: userId,
          importedAt: now,
          imported: 1,
          already: 0,
          deleted: 0,
          unavailable: 0,
          changed: 0,
          items: [
            {
              status: "imported",
              originProjectId: otherProjectId,
              originItemId: originItem.id,
              requestedVersion: 1,
              originVersion: 1,
              targetItemId: copy.id,
              targetVersion: 1,
            },
          ],
        },
      });
    });
    await page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB)
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    await page.route(prefix + "/imports/*", (route) =>
      route.fulfill({ json: { status: "unknown" } }),
    );
    const entry = library.getByRole("button", {
      name: "Import from other projects…",
      exact: true,
    });
    await entry.focus();
    await entry.press("Enter");
    const dialog = page.getByRole("dialog", {
      name: "Import from other projects",
    });
    await expect(
      dialog.getByText("Cross-project exact quotation"),
    ).toBeVisible();
    const search = dialog.locator("[data-imp-q]");
    const close = dialog.locator("[data-imp-close]");
    const cancel = dialog.locator("[data-imp-cancel]");
    // Real keyboard events: modal wrap in both directions and Escape restores entry focus.
    await expect(search).toBeFocused();
    await close.focus();
    await close.press("Shift+Tab");
    await expect(cancel).toBeFocused();
    await cancel.press("Tab");
    await expect(close).toBeFocused();
    await close.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(entry).toBeFocused();
    await entry.press("Enter");
    await expect(dialog.locator("[data-imp-shown]")).toHaveText(
      "3 results in 1 project",
    );
    const go = dialog.locator("[data-imp-go]");
    await expect(go).toBeDisabled();
    await expect(dialog.getByText("You: Producer")).toHaveCSS(
      "font-size",
      "11.5px",
    );
    await expect(dialog.getByText("You: Producer")).toHaveCSS(
      "font-weight",
      "600",
    );
    await expect(dialog.getByText("You: Producer")).toHaveCSS(
      "color",
      "rgb(154, 161, 171)",
    );
    await expect(cancel).toHaveCSS("height", "30px");
    await expect(cancel).toHaveCSS("font-size", "12.5px");
    await expect(dialog.locator(".ri-label-clip")).toHaveCSS(
      "font-size",
      "11px",
    );
    await expect(dialog.locator(".ri-label-clip")).toHaveCSS(
      "color",
      "rgb(143, 184, 214)",
    );
    await expect(dialog.locator(".ri-row-source").first()).toHaveCSS(
      "font-size",
      "12.5px",
    );
    await expect(dialog.getByText("Tick all 3 results")).toHaveCSS(
      "color",
      "rgb(231, 228, 221)",
    );
    await expect(go).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(
      dialog.getByText(originItem.id, { exact: true }),
    ).toBeVisible();
    const ticks = dialog.locator("[data-tick]");
    await search.fill("already imported");
    const alreadyStatus = dialog.getByText("Already in this Library", {
      exact: true,
    });
    await expect(alreadyStatus).toHaveCSS("font-weight", "600");
    await expect(alreadyStatus).toHaveCSS("color", "rgb(231, 228, 221)");
    await expect(ticks).toHaveCount(1);
    await expect(ticks.first()).toBeDisabled();
    await expect(ticks.first()).toHaveCSS("opacity", "1");
    await expect(ticks.first()).toHaveCSS("width", "16px");
    await expect(ticks.first()).toHaveCSS(
      "border-top-color",
      "rgb(107, 114, 124)",
    );
    await expect(ticks.first()).toHaveCSS(
      "background-color",
      "rgb(27, 30, 36)",
    );
    await expect(dialog.getByText(copy.id, { exact: true })).toHaveCount(0);
    await dialog.locator("[data-imp-clear]").press("Enter");
    await expect(ticks).toHaveCount(3);
    await ticks.first().press("Space");
    await expect(dialog.getByRole("listitem").first()).toHaveCSS(
      "background-color",
      "rgb(22, 25, 28)",
    );
    await expect(dialog.locator("[data-imp-count]")).toHaveCSS(
      "font-weight",
      "600",
    );
    await expect(dialog.locator("[data-imp-count]")).toHaveCSS(
      "font-size",
      "12.5px",
    );
    await ticks.last().press("Shift+Space");
    for (let index = 0; index < 3; index++)
      await expect(ticks.nth(index)).toBeChecked();
    await dialog
      .getByRole("button", { name: "Show ticked (3)" })
      .press("Enter");
    await expect(search).toBeDisabled();
    await dialog.locator("[data-imp-clear]").press("Enter");
    await expect(search).toBeEnabled();
    await expect(search).toBeFocused();
    await search.fill("unmatched");
    await expect(dialog.locator("[data-imp-none]")).toContainText(
      "No items match “unmatched” in your other projects",
    );
    await dialog.locator("[data-imp-none] button").press("Enter");
    await expect(search).toBeFocused();
    await expect(ticks).toHaveCount(3);
    // Undo the range, then import just the exact receipt item.
    await ticks.last().press("Space");
    await ticks.nth(1).press("Space");
    await expect(ticks.first()).toBeChecked();
    await expect(ticks.last()).not.toBeChecked();
    const previewClose = dialog.locator(
      viewport.width === 1280 ? "[data-pv-close]" : "[data-pv-back]",
    );
    await dialog
      .getByRole("button", { name: /Preview .*Cross-project timed clip/ })
      .press("Enter");
    await expect(dialog.locator(".ri-preview-head")).toHaveCSS(
      "position",
      "sticky",
    );
    await expect(dialog.getByText("12:40.0", { exact: true })).toBeVisible();
    await expect(dialog.getByText("12:52.5", { exact: true })).toBeVisible();
    const preview = dialog.getByRole("complementary", {
      name: "Preview from Other fixture",
    });
    await expect(preview.locator(".ri-preview-text")).toHaveCSS(
      "font-size",
      "15px",
    );
    await expect(preview.locator(".ri-preview-text")).toHaveCSS(
      "line-height",
      "23.25px",
    );
    await expect(preview.locator(".ri-source-detail")).toHaveCSS(
      "font-size",
      "12.5px",
    );
    await expect(preview.locator(".ri-source-detail")).toHaveCSS(
      "font-weight",
      "400",
    );
    await expect(preview.locator(".ri-source-detail")).toHaveCSS(
      "color",
      "rgb(217, 220, 226)",
    );
    await expect(preview.getByText("Topics", { exact: true })).toHaveCount(0);
    await expect(preview.getByText("Note", { exact: true })).toHaveCount(0);
    await expect(previewClose).toBeVisible();
    await previewClose.press("Enter");
    const row = dialog.locator("[data-res-open]").first();
    await row.press("Enter");
    await expect(dialog.locator("[data-pv-title]")).toBeFocused();
    await expect(dialog.locator(".ri-kind-tag")).toHaveText("Quote");
    await expect(preview.getByText("¶3", { exact: true })).toBeVisible();
    await expect(preview.getByText("Fixture topic")).toBeVisible();
    await expect(preview.getByText("Keep this exact quotation.")).toBeVisible();
    await expect(
      preview.getByText("Quoted person", { exact: true }),
    ).toHaveCount(0);
    await expect(dialog.locator(".ri-source-box")).toBeVisible();
    await expect(previewClose).toBeVisible();
    await previewClose.press("Enter");
    await expect(row).toBeFocused();
    await go.press("Enter");
    await expect(dialog.locator("[data-imp-banner]")).toContainText(
      "Fixture refusal",
    );
    await expect(dialog.locator("[data-imp-banner] strong")).toHaveText(
      "Nothing was imported.",
    );
    await expect(dialog.locator("[data-imp-banner]")).toHaveCSS(
      "font-size",
      "12.5px",
    );
    await expect(go).toHaveText("Try again");
    await expect(go).toBeFocused();
    await go.press("Enter");
    // A dropped connection hides the whole page. Once the server confirms the
    // same person, the import that was waiting comes back with it.
    const reconnect = page.getByRole("button", { name: "Try now" });
    await expect(reconnect).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Cross-project exact quotation")).toHaveCount(
      0,
    );
    await reconnect.click();
    await expect(go).toHaveText("Check again");
    await expect(go).toBeFocused();
    await expect(dialog.locator("[data-imp-banner]")).toContainText(
      "The import may have finished",
    );
    await expect(ticks.first()).toBeChecked();
    await expect(ticks.last()).not.toBeChecked();
    expect(posts).toBe(2);
    await go.press("Enter");
    await expect(go).toHaveText("Try again");
    await expect(go).toBeFocused();
    await go.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(
      library.getByRole("button", { name: "Remove imported just now filter" }),
    ).toContainText("Imported just now (1)");
    const rows = library.getByRole("listbox").getByRole("option");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-row", copy.id);
    await expect(rows.first()).toBeFocused();
    await expect(
      library.getByRole("status").filter({ hasText: "Imported 1 item" }),
    ).toBeVisible();
    expect(posts).toBe(3);
    await library
      .getByRole("button", { name: "Show all", exact: true })
      .click();
    await expect(rows).toHaveCount(5);
  });
}

// The import held through a dropped connection belongs to one person. Signing
// out, or someone else signing in, must leave nothing of it behind.
for (const next of ["signed out", "another account"] as const) {
  test(`RS#292 exact imported Library view keeps nothing for ${next}`, async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "chromium-attribution",
      "Requires signed-in browser fixture",
    );
    const { sources } = await research(page, {
      attribution: { browserSession: true, roster: async () => [] },
    });
    const origin = {
      id: otherProjectId,
      name: "Other fixture",
      role: "owner" as const,
    };
    const source = { ...sources[0]!, projectId: otherProjectId };
    const item = LibraryItemSchema.parse({
      id: id(7001),
      projectId: otherProjectId,
      sourceId: source.id,
      kind: "quote",
      content: { text: "Cross-project exact quotation" },
      notes: "",
      topics: [],
      version: 1,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    const prefix = `**/cloud-api/api/projects/${projectId}/library`;
    await page.route(prefix + "/import-search?**", (route) =>
      route.fulfill({
        json: {
          targetProjectId: projectId,
          targetRole: "owner",
          projects: [origin],
          loggers: [{ id: userId, name: "Fixture Owner" }],
          hasMoreLoggers: false,
          results: [
            {
              project: origin,
              item,
              source,
              loggerName: "Fixture Owner",
              canImport: true,
              copyStatus: "new",
            },
          ],
          hasMore: false,
        },
      }),
    );
    let posts = 0;
    let checks = 0;
    await page.route(prefix + "/imports", (route) => {
      posts++;
      return route.abort("failed");
    });
    await page.route(prefix + "/imports/*", (route) => {
      checks++;
      return route.fulfill({ json: { status: "unknown" } });
    });
    const libraryTab = page
      .getByRole("navigation", { name: "Research", exact: true })
      .locator(LIBRARY_TAB);
    await libraryTab.click();
    const entry = page.getByRole("button", {
      name: "Import from other projects…",
      exact: true,
    });
    await entry.click();
    const dialog = page.getByRole("dialog", {
      name: "Import from other projects",
    });
    await dialog.locator("[data-tick]").first().check();
    await dialog.locator("[data-imp-go]").click();
    const lost = page.getByRole("heading", { name: "VERA is unavailable" });
    await expect(lost).toBeVisible();
    let who: "first account" | typeof next = "first account";
    await page.route("**/cloud-api/api/session", (route) =>
      route.fulfill({
        json:
          who === "signed out"
            ? { authenticated: false, registered: false }
            : {
                authenticated: true,
                registered: true,
                canStartProjects: true,
                csrfToken: "A".repeat(43),
                user: {
                  id: who === "another account" ? id(7999) : userId,
                  displayName: who,
                },
              },
      }),
    );
    const recheck = async () => {
      const answered = page.waitForResponse("**/cloud-api/api/session");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await answered;
    };
    if (next === "signed out") {
      // Sign out while the import is held and open again. This tab loses the
      // answer, so only the next check of the session confirms it.
      await recheck();
      await expect(dialog.locator("[data-imp-go]")).toHaveText("Check again");
      await page.route("**/cloud-api/auth/logout", (route) =>
        route.abort("failed"),
      );
      // The open dialog covers the menu, so press its controls directly.
      await page.locator("[data-acct-btn]").dispatchEvent("click");
      await page
        .locator('[role="menuitem"]', { hasText: /^Sign out/ })
        .dispatchEvent("click");
      await expect(lost).toBeVisible();
    }
    who = next;
    await recheck();
    await expect(lost).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Cross-project exact quotation")).toHaveCount(
      0,
    );
    // Nor does it come back when the first person returns to the same Library.
    who = "first account";
    await recheck();
    await page
      .getByRole("link", { name: /^Open Research fixture in Research/ })
      .click();
    await libraryTab.click();
    await expect(entry).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect({ posts, checks }).toEqual({ posts: 1, checks: 0 });
  });
}
