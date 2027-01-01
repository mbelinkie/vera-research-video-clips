import {
  isKeywordRead,
  sourcesWithoutKeywords,
} from "../fixtures/keyword-page-delta.ts";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { webOrigin } from "./web-origin.ts";
import { clickTranscriptWord } from "./transcript-word.ts";
import { expect, test, type Page } from "@playwright/test";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  CreateClipCandidateRequestSchema,
  CreateClipExportRequestSchema,
  CreateExportOnlyRequestSchema,
  CreateProjectVideoLanguageDecisionRequestSchema,
  CreateTranscriptionBatchResponseSchema,
  LanguageGateSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  type LibraryItem,
  type LibrarySource,
  type DesktopNotificationNavigationTarget,
  TranscriptWorkspaceResponseSchema,
  ProjectVideoLanguageDecisionResponseSchema,
  ProjectVideoWorklistItemSchema,
  ProjectKeywordMatchArtifactSchema,
  ProjectKeywordCatalogSchema,
  PublishedClipEvidenceTracksSchema,
  type PublishedClipEvidenceTracks,
} from "@research-video/contracts";
import {
  itemSnapshotRows,
  sourceSnapshotRows,
} from "../fixtures/catalog-snapshot.ts";
import { processingWorklistItem } from "../fixtures/batches/source-processing.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import captionFixture from "../fixtures/transcripts/auto-word-timed.json" with { type: "json" };
import englishFixture from "../fixtures/transcripts/english-word.json" with { type: "json" };

const unexpectedPageErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  unexpectedPageErrors.set(page, errors);
  page.on("pageerror", (error) => errors.push(error.message));
  // Specific synthetic routes registered by each test take precedence.
  // No unhandled API request may reach a backend, even if one is running.
  const isBackend = (url: URL) =>
    url.pathname.startsWith("/cloud-api/") ||
    url.pathname.startsWith("/local-agent/");
  await page.route(
    (url) => url.origin !== webOrigin || isBackend(url),
    (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== webOrigin) return route.abort();
      return route.fulfill({ status: 404, json: {} });
    },
  );
});

test.afterEach(({ page }) => {
  expect(unexpectedPageErrors.get(page)).toEqual([]);
});

async function waitForHostedPlayer(page: Page) {
  await expect(page.locator(".player-frame")).toHaveAttribute(
    "data-player-state",
    "ready",
  );
}

const liveProject = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const secondProject = "019fbb95-cd76-7920-93fa-e23ba755ee48";
const liveBatch = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const liveItem = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const catalogVideo = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const liveVersion = "019fbb95-cd76-7920-93fa-e23ba755ee44";
const liveVideo = "M7lc1UVf-VE";
const liveTime = "2026-11-12T12:00:00.000Z";
const desktopUserId = "019fbb95-cd76-7920-93fa-e23ba755ee36";

type DesktopFixtureRequest = {
  target: "cloud" | "local";
  method: string;
  path: string;
  body?: string;
};

type DesktopFixtureResponse = {
  status: number;
  body: string;
  contentType: string;
};

type DesktopWorkspaceFixture = {
  request(
    request: DesktopFixtureRequest,
  ): DesktopFixtureResponse | Promise<DesktopFixtureResponse>;
  pickLocalFile?(input: { projectId: string }): Promise<{
    token: string;
    name: string;
  } | null>;
  commitLocalFile?(input: {
    projectId: string;
    token: string;
  }): Promise<LibrarySource>;
  discardLocalFile?(input: { projectId: string; token: string }): Promise<void>;
  chooseLocalFile?(input: {
    projectId: string;
    sourceId: string;
  }): Promise<LibrarySource | null>;
};

function desktopFixtureReply(
  status: number,
  value: unknown,
): DesktopFixtureResponse {
  return {
    status,
    body: JSON.stringify(value),
    contentType: "application/json",
  };
}

function desktopProjectRows(projects: readonly string[]) {
  return projects.map((id, index) => ({
    id,
    name: index === 0 ? "Desktop Sources project" : "Desktop second project",
    description: "",
    kind: "shared",
    visibility: "invitation_only",
    version: 1,
    createdAt: liveTime,
    updatedAt: liveTime,
    currentUserRole: "owner",
    memberCount: 1,
  }));
}

async function installDesktopWorkspaceBridge(
  page: Page,
  fixture: DesktopWorkspaceFixture,
  projects = [liveProject],
) {
  await page.exposeFunction(
    "desktopWorkspaceFixtureRequest",
    (request: DesktopFixtureRequest) => fixture.request(request),
  );
  if (fixture.pickLocalFile)
    await page.exposeFunction(
      "desktopWorkspacePickLocalFile",
      (input: { projectId: string }) => fixture.pickLocalFile!(input),
    );
  if (fixture.commitLocalFile)
    await page.exposeFunction(
      "desktopWorkspaceCommitLocalFile",
      (input: { projectId: string; token: string }) =>
        fixture.commitLocalFile!(input),
    );
  if (fixture.discardLocalFile)
    await page.exposeFunction(
      "desktopWorkspaceDiscardLocalFile",
      (input: { projectId: string; token: string }) =>
        fixture.discardLocalFile!(input),
    );
  if (fixture.chooseLocalFile)
    await page.exposeFunction(
      "desktopWorkspaceChooseLocalFile",
      (input: { projectId: string; sourceId: string }) =>
        fixture.chooseLocalFile!(input),
    );
  await page.addInitScript(
    ({ now, userId, projectId, hasPicker, hasRelink }) => {
      if (window.location.origin !== "null")
        localStorage.setItem(`vera:recent-project:${userId}`, projectId);
      const fixture = window as unknown as {
        desktopWorkspaceFixtureRequest(request: unknown): Promise<unknown>;
        desktopWorkspacePickLocalFile?(input: unknown): Promise<unknown>;
        desktopWorkspaceCommitLocalFile?(input: unknown): Promise<unknown>;
        desktopWorkspaceDiscardLocalFile?(input: unknown): Promise<unknown>;
        desktopWorkspaceChooseLocalFile?(input: unknown): Promise<unknown>;
      };
      const bridge: Record<string, unknown> = {
        async getStatus() {
          return {
            auth: { state: "signed_in", expiresAt: now },
            services: [],
          };
        },
        async signOut() {
          return { state: "signed_out" };
        },
        async getSetup() {
          return {
            setup: {
              schemaVersion: 1,
              rightsAcknowledged: true,
              privacyAcknowledged: false,
              workerEnabled: false,
              translationConsent: false,
              captionProvider: "disabled",
              mediaProvider: "disabled",
              exportSourceProvider: "disabled",
              speechToTextProvider: "disabled",
              translationProvider: "disabled",
              updatedAt: now,
            },
            activeComponents: [],
          };
        },
        async getReadiness() {
          return {
            schemaVersion: 1,
            generatedAt: now,
            components: [],
            operations: [],
          };
        },
        onModelDownloadProgress() {
          return () => undefined;
        },
        onNotificationNavigation(listener: (target: unknown) => void) {
          Reflect.set(window, "desktopWorkspaceNotify", listener);
          return () => {
            if (Reflect.get(window, "desktopWorkspaceNotify") === listener)
              Reflect.deleteProperty(window, "desktopWorkspaceNotify");
          };
        },
        async getNotificationSupport() {
          throw new Error("fixture unavailable");
        },
        async request(request: unknown) {
          return fixture.desktopWorkspaceFixtureRequest(request);
        },
      };
      if (hasPicker) {
        Object.assign(bridge, {
          async pickLocalFile(input: unknown) {
            return fixture.desktopWorkspacePickLocalFile?.(input) ?? null;
          },
          async commitLocalFile(input: unknown) {
            return fixture.desktopWorkspaceCommitLocalFile?.(input);
          },
          async discardLocalFile(input: unknown) {
            return fixture.desktopWorkspaceDiscardLocalFile?.(input);
          },
        });
      }
      if (hasRelink)
        bridge.chooseLocalFile = (input: unknown) =>
          fixture.desktopWorkspaceChooseLocalFile?.(input);
      Object.defineProperty(window, "researchVideoDesktop", {
        configurable: true,
        value: bridge,
      });
    },
    {
      now: liveTime,
      userId: desktopUserId,
      projectId: projects[0] ?? liveProject,
      hasRelink: Boolean(fixture.chooseLocalFile),
      hasPicker: Boolean(
        fixture.pickLocalFile &&
        fixture.commitLocalFile &&
        fixture.discardLocalFile,
      ),
    },
  );
  await page.goto("/");
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    projects[0] ?? liveProject,
  );
}

function desktopCatalogRead(
  request: DesktopFixtureRequest,
  projectId: string,
  sources: readonly LibrarySource[],
  items: readonly LibraryItem[] = [],
  batches: readonly unknown[] = [],
): DesktopFixtureResponse | undefined {
  if (request.target !== "cloud") return undefined;
  if (
    request.method === "POST" &&
    request.path === `/api/projects/${projectId}/sources/keyword-hits`
  )
    return desktopFixtureReply(
      200,
      sourcesWithoutKeywords(
        projectId,
        sources,
        JSON.parse(request.body ?? "null"),
      ),
    );
  if (request.method !== "GET") return undefined;
  const url = new URL(request.path, "http://fixture.invalid");
  const path = url.pathname;
  const prefix = `/api/projects/${projectId}`;
  if (path === `${prefix}/sources/youtube-lookup`)
    return desktopFixtureReply(200, youtubeLookupRows(url, projectId, sources));
  if (path === `${prefix}/sources`)
    return desktopFixtureReply(
      200,
      sources.map((source) => ({ ...source, loggedCounts: [] })),
    );
  if (path === `${prefix}/sources/snapshot`)
    return desktopFixtureReply(200, sourceSnapshotRows(sources));
  if (path === `${prefix}/source-counts`)
    return desktopFixtureReply(200, {
      visible: sources.filter((source) => !source.hidden).length,
      hidden: sources.filter((source) => source.hidden).length,
    });
  if (path === `${prefix}/items`) return desktopFixtureReply(200, items);
  if (path === `${prefix}/items/snapshot`)
    return desktopFixtureReply(200, itemSnapshotRows(items));
  if (path === `${prefix}/item-count`)
    return desktopFixtureReply(200, { total: items.length });
  if (path === `${prefix}/worklist`)
    return desktopFixtureReply(200, { items: [], total: 0 });
  if (path === `${prefix}/review-inbox`)
    return desktopFixtureReply(200, { items: [] });
  if (path === `${prefix}/transcription-batches`)
    return desktopFixtureReply(200, { batches });
  if (path === `${prefix}/videos`) return desktopFixtureReply(200, []);
  for (const source of sources) {
    if (path === `${prefix}/sources/${source.id}`)
      return desktopFixtureReply(200, source);
    if (path === `${prefix}/sources/${source.id}/youtube-details`)
      return desktopFixtureReply(200, {
        sourceId: source.id,
        title: source.bibliography.title?.value ?? "Synthetic video",
        reason: null,
        moments: [],
        url: source.sourceIdentity?.canonicalUrl ?? "",
      });
  }
  return undefined;
}

function fakeBatch(
  projectId: string,
  batchId: string,
  youtubeVideoId: string,
  state: "ready_for_review" | "transcribing" | "failed",
  overrides: Record<string, unknown> = {},
) {
  return {
    batch: {
      id: batchId,
      projectId,
      name: "Immediate review",
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
      priority: "high",
      dispatchStatus: "active",
      createdBy: "019fbb95-cd76-7920-93fa-e23ba755ee36",
      version: 1,
      createdAt: liveTime,
      updatedAt: liveTime,
    },
    items: [
      {
        id: liveItem,
        batchId,
        inputIndex: 0,
        input: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
        youtubeVideoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
        catalogVideoId: catalogVideo,
        status: "ready",
        processingNeed: "transcription",
        state,
        ...(state === "ready_for_review"
          ? { activeTranscriptVersionId: liveVersion }
          : {}),
        reviewStatus: "unreviewed",
        attempt: 0,
        version: 1,
        createdAt: liveTime,
        updatedAt: liveTime,
        ...overrides,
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
    progress: {
      total: 1,
      queued: 0,
      active: state === "transcribing" ? 1 : 0,
      readyForReview: state === "ready_for_review" ? 1 : 0,
      blocked: 0,
      failed: state === "failed" ? 1 : 0,
      retryableFailed: 0,
      canceled: 0,
      unreviewed: 1,
      reviewing: 0,
      reviewed: 0,
      skipped: 0,
    },
  };
}

function verifiedFixture(videoId: string, kind: "caption" | "asr") {
  const original = kind === "caption" ? captionFixture : englishFixture;
  const transcript = normalizeTranscriptFixture({
    ...original,
    track: {
      ...original.track,
      videoId,
      ...(kind === "asr" ? { timingPrecision: "cue" } : {}),
    },
    tokens:
      kind === "asr"
        ? original.tokens.map(
            ({ startMs: _start, endMs: _end, ...token }) => token,
          )
        : original.tokens,
  });
  return {
    transcriptVersionId: liveVersion,
    source: "verified-local-cache",
    transcript,
  };
}

async function connectFakeProject(page: Page, projects = [liveProject]) {
  await page.route("**/cloud-api/api/projects", (route) =>
    route.fulfill({
      json: projects.map((id, index) => ({
        id,
        name: index === 0 ? "Personal research" : "Second research",
        description: "",
        kind: "shared",
        visibility: "invitation_only",
        version: 1,
        createdAt: liveTime,
        updatedAt: liveTime,
      })),
    }),
  );
  await page.goto("/");
  await page
    .getByLabel("Development session credential")
    .fill("Bearer 019fbb95-cd76-7920-93fa-e23ba755ee36|fixture:web");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByLabel("Target project")).toHaveValue(projects[0]!);
}

function scopedVideo(
  projectId: string,
  media: string,
  id: string,
  title: string,
) {
  return LibrarySourceSchema.parse({
    id,
    projectId,
    kind: "youtube",
    version: 1,
    bibliography: { title: { value: title, state: "confirmed" } },
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: media,
      canonicalUrl: `https://www.youtube.com/watch?v=${media}`,
    },
    details: { durationMs: 4_000_000 },
  });
}

function youtubeLookupRows(
  url: URL,
  projectId: string,
  rows: readonly LibrarySource[],
) {
  const videoId = url.searchParams.get("videoId");
  expect(videoId).toMatch(/^[A-Za-z0-9_-]{11}$/);
  return rows
    .filter(
      (row) =>
        row.projectId === projectId &&
        row.kind === "youtube" &&
        (row.sourceIdentity
          ? row.sourceIdentity.provider === "youtube" &&
            row.sourceIdentity.providerMediaId === videoId &&
            row.sourceIdentity.canonicalUrl ===
              `https://www.youtube.com/watch?v=${videoId}`
          : row.providerMediaId === videoId),
    )
    .slice(0, 2);
}

// Synthetic project-scoped reads only; per-test receipt and publication routes
// override these defaults. Never let an unhandled request reach a real backend.
async function scopedVideoRows(page: Page, rows: LibrarySource[]) {
  await page.route("**/cloud-api/api/projects/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const scope = path.split("/")[4];
    const scoped = rows.filter((row) => row.projectId === scope);
    if (path.endsWith("/sources/keyword-hits"))
      return route.fulfill({
        json: sourcesWithoutKeywords(
          scope!,
          scoped,
          route.request().postDataJSON(),
        ),
      });
    if (route.request().method() !== "GET") return route.fallback();
    if (path.endsWith("/sources/youtube-lookup"))
      return route.fulfill({ json: youtubeLookupRows(url, scope!, scoped) });
    if (path.endsWith("/source-counts"))
      return route.fulfill({ json: { visible: scoped.length, hidden: 0 } });
    if (path.endsWith("/sources/snapshot"))
      return route.fulfill({ json: sourceSnapshotRows(scoped) });
    if (path.endsWith("/sources"))
      return route.fulfill({
        json: scoped.map((row) =>
          url.searchParams.get("includeLoggedCounts") === "true"
            ? { ...row, loggedCounts: [] }
            : row,
        ),
      });
    if (path.endsWith("/items") || path.endsWith("/items/snapshot"))
      return route.fulfill({ json: [] });
    if (path.endsWith("/item-count"))
      return route.fulfill({ json: { total: 0 } });
    if (path.endsWith("/worklist"))
      return route.fulfill({ json: { items: [], total: 0 } });
    if (path.endsWith("/review-inbox"))
      return route.fulfill({ json: { items: [] } });
    if (path.endsWith("/transcription-batches"))
      return route.fulfill({ json: { batches: [] } });
    for (const row of scoped) {
      if (path.endsWith(`/sources/${row.id}`))
        return route.fulfill({ json: row });
      if (path.endsWith(`/sources/${row.id}/youtube-details`))
        return route.fulfill({
          json: {
            sourceId: row.id,
            title: row.bibliography.title!.value,
            reason: null,
            moments: [],
            url: row.sourceIdentity!.canonicalUrl,
          },
        });
    }
    return route.fallback();
  });
}

function publication(media: string, kind: "caption" | "asr") {
  const fixture = verifiedFixture(media, kind);
  return {
    transcriptVersionId: fixture.transcriptVersionId,
    preferredLanguage: "en",
    english: fixture.transcript,
    original: fixture.transcript,
  };
}

async function openVideoBulk(page: Page, url: string) {
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add a source", exact: true });
  await add.getByLabel("Link", { exact: true }).fill(url);
  await add.getByRole("button", { name: "Bulk add", exact: true }).click();
  const bulk = page.getByRole("dialog", {
    name: "Add a source — Bulk add",
    exact: true,
  });
  await expect(
    bulk.getByLabel("YouTube URLs or video IDs, one per line"),
  ).toHaveValue(url);
  return bulk;
}

async function reviewedVideoBulk(page: Page, url: string) {
  const bulk = await openVideoBulk(page, url);
  const create = bulk.getByRole("button", { name: "Create batch" });
  await expect(create).toBeDisabled();
  await bulk.getByRole("button", { name: "Preflight 1" }).click();
  await expect(create).toBeEnabled();
  return { bulk, create };
}

async function syntheticPreflight(page: Page, scope = liveProject) {
  await page.route(`**/api/projects/${scope}/videos/preflight`, (route) => {
    const { inputs, ...options } = route.request().postDataJSON();
    return route.fulfill({
      json: {
        projectId: scope,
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
}

test("Add source search checks real candidate inputs after Continue, requires creation confirmation, and clears picks across projects", async ({
  page,
}) => {
  const canonicalUrl = `https://www.youtube.com/watch?v=${liveVideo}`;
  const writes: string[] = [];
  await page.route("**/cloud-api/api/projects/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const target = path.split("/")[4];
    if (path.endsWith("/source-capabilities"))
      return route.fulfill({
        json: {
          providers: ["youtube", "tiktok", "instagram", "facebook"].map(
            (provider) => ({
              provider,
              operations: [
                {
                  operation: "search",
                  state: provider === "youtube" ? "available" : "unsupported",
                  configured: provider === "youtube",
                },
                {
                  operation: "embed-preview",
                  state: "unavailable",
                  configured: false,
                },
              ],
            }),
          ),
        },
      });
    if (path.endsWith("/source-search")) {
      writes.push(`search:${target}`);
      expect(request.postDataJSON().query).toBe("synthetic query");
      return route.fulfill({
        json: {
          outcomes: [
            {
              provider: "youtube",
              state: "success",
              candidates: [
                {
                  sourceIdentity: {
                    schemaVersion: 1,
                    provider: "youtube",
                    providerMediaId: liveVideo,
                    canonicalUrl,
                  },
                  title: "Synthetic search candidate",
                  durationMs: 8_073_000,
                  availability: "available",
                  provenance: { provider: "youtube", resultPosition: 0 },
                },
              ],
            },
          ],
        },
      });
    }
    if (path.endsWith("/videos/preflight")) {
      writes.push(`preflight:${target}`);
      const { inputs, ...options } = request.postDataJSON();
      expect(inputs).toEqual([canonicalUrl]);
      return route.fulfill({
        json: {
          projectId: target,
          options,
          items: [
            {
              inputIndex: 0,
              input: canonicalUrl,
              status: "ready",
              processingNeed: "transcription",
              title: "Preflight fixture",
              durationMs: 8_073_000,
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
    }
    if (path.endsWith("/transcription-batches")) {
      if (request.method() === "POST") {
        writes.push(`create:${target}`);
        const body = request.postDataJSON();
        expect(body.inputs).toEqual([canonicalUrl]);
        const created = fakeBatch(
          liveProject,
          liveBatch,
          liveVideo,
          "transcribing",
        );
        return route.fulfill({
          json: { ...created, batch: { ...created.batch, name: body.name } },
        });
      }
      return route.fulfill({
        json: {
          batches: writes.includes(`create:${target}`)
            ? [fakeBatch(liveProject, liveBatch, liveVideo, "transcribing")]
            : [],
        },
      });
    }
    if (path.endsWith(`/transcription-batches/${liveBatch}`))
      return route.fulfill({
        json: fakeBatch(liveProject, liveBatch, liveVideo, "transcribing"),
      });
    if (path.endsWith("/review-inbox"))
      return route.fulfill({ json: { items: [] } });
    if (path.endsWith("/item-count"))
      return route.fulfill({ json: { total: 0 } });
    if (path.endsWith("/sources/keyword-hits"))
      return route.fulfill({
        json: sourcesWithoutKeywords(
          path.split("/")[4]!,
          [],
          route.request().postDataJSON(),
        ),
      });
    if (path.endsWith("/source-counts"))
      return route.fulfill({ json: { visible: 0, hidden: 0 } });
    if (
      path.endsWith("/sources") ||
      path.endsWith("/sources/youtube-lookup") ||
      path.endsWith("/items") ||
      path.endsWith("/sources/snapshot") ||
      path.endsWith("/items/snapshot")
    )
      return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: {} });
  });
  await connectFakeProject(page, [liveProject, secondProject]);
  const bulk = page.getByRole("dialog", {
    name: "Add a source — Bulk add",
    exact: true,
  });
  const inputs = bulk.getByLabel("YouTube URLs or video IDs, one per line");
  const create = bulk.getByRole("button", { name: "Create batch" });
  const check = page.getByRole("dialog", {
    name: "Check and add",
    exact: true,
  });
  const add = check.getByRole("button", { name: "Add 1 video", exact: true });
  async function selectCandidate() {
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    await dialog.getByLabel("Link", { exact: true }).fill("synthetic query");
    await dialog.getByLabel("Link", { exact: true }).press("Enter");
    await expect(
      dialog.getByRole("searchbox", { name: "Search YouTube", exact: true }),
    ).toHaveValue("synthetic query");
    await expect(dialog.getByText("Synthetic search candidate")).toBeVisible();
    await expect(
      dialog.getByRole("list", { name: "YouTube results" }),
    ).toContainText("2:14:33");
    // The fixture reports embedded preview as unavailable.
    await expect(
      dialog.getByRole("button", { name: "Preview", exact: true }),
    ).toBeDisabled();
    await dialog
      .getByRole("checkbox", { name: "Pick Synthetic search candidate" })
      .check();
    await dialog.getByRole("button", { name: "Continue with 1 video" }).click();
    await expect(check.getByLabel("Name for this group")).toHaveValue(
      "YouTube: synthetic query",
    );
    await expect(add).toBeEnabled();
    await expect(
      check.getByRole("list", { name: "Videos to add" }),
    ).toContainText("2:14:33");
  }
  await selectCandidate();
  expect(writes).toEqual([`search:${liveProject}`, `preflight:${liveProject}`]);
  await check.getByRole("button", { name: "Back to search" }).click();
  const search = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await expect(
    search.getByRole("checkbox", { name: "Pick Synthetic search candidate" }),
  ).toBeChecked();
  // Every unrelated exit must ask before dispatching or discarding picks.
  const picked = search.getByRole("checkbox", {
    name: "Pick Synthetic search candidate",
  });
  async function keepPicking() {
    await expect(
      search.getByText("Close without adding your pick?"),
    ).toBeVisible();
    await search.getByRole("button", { name: "Keep picking" }).click();
    await expect(picked).toBeChecked();
    expect(writes).toEqual([
      `search:${liveProject}`,
      `preflight:${liveProject}`,
    ]);
  }
  for (const link of ["https://example.org/story", canonicalUrl]) {
    await search.getByRole("tab", { name: "Link", exact: true }).click();
    await search.getByLabel("Link", { exact: true }).fill(link);
    await search
      .getByRole("button", { name: "Add source", exact: true })
      .click();
    await keepPicking();
  }
  await search.getByRole("tab", { name: "PDF", exact: true }).click();
  await search.getByRole("radio", { name: "Public URL" }).click();
  await search.getByLabel("PDF URL").fill("https://example.org/report.pdf");
  await search.getByRole("button", { name: "Add source", exact: true }).click();
  await keepPicking();
  await search.getByRole("tab", { name: "Typed", exact: true }).click();
  await search.getByLabel("Article title · required").fill("Fixture article");
  await search.getByLabel("Quote · required").fill("Fixture quote.");
  await search.getByRole("button", { name: "Save", exact: true }).click();
  await keepPicking();
  await search.getByRole("tab", { name: "Link", exact: true }).click();
  await search.getByRole("button", { name: "Bulk add", exact: true }).click();
  await keepPicking();
  await search.getByRole("button", { name: "Continue with 1 video" }).click();
  await expect(add).toBeEnabled();
  await check.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    check.getByText("Close without adding your pick?"),
  ).toBeVisible();
  await check.getByRole("button", { name: "Keep picking" }).click();
  await expect(add).toBeEnabled();
  await check.getByRole("button", { name: "Cancel", exact: true }).click();
  await check.getByRole("button", { name: "Close and lose picks" }).click();
  await expect(check).toHaveCount(0);
  await page.getByLabel("Target project").selectOption(secondProject);
  await page.getByLabel("Target project").selectOption(liveProject);
  await selectCandidate();
  expect(writes).toEqual([
    `search:${liveProject}`,
    `preflight:${liveProject}`,
    `preflight:${liveProject}`,
    `search:${liveProject}`,
    `preflight:${liveProject}`,
  ]);
  await add.click();
  await expect.poll(() => writes.at(-1)).toBe(`create:${liveProject}`);
  await expect(check).toHaveCount(0);
  const batchWrites = [...writes];
  // Explicit Bulk add of an unmatched link retains the same preflight.
  // Ordinary Link submit is now the separate direct-admission path (#715).
  await page.getByLabel("Target project").selectOption(secondProject);
  await page.getByLabel("Target project").selectOption(liveProject);
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await dialog.getByLabel("Link", { exact: true }).fill("synthetic query");
  await dialog.getByLabel("Link", { exact: true }).press("Enter");
  await dialog
    .getByRole("checkbox", { name: "Pick Synthetic search candidate" })
    .check();
  await dialog.getByRole("tab", { name: "Link", exact: true }).click();
  await dialog.getByLabel("Link", { exact: true }).fill(canonicalUrl);
  expect(writes).toEqual([...batchWrites, `search:${liveProject}`]);
  await dialog.getByRole("button", { name: "Bulk add", exact: true }).click();
  await expect(
    dialog.getByText("Close without adding your pick?"),
  ).toBeVisible();
  await expect(bulk).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close and lose picks" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(inputs).toHaveValue(canonicalUrl);
  await expect(create).toBeDisabled();
  expect(writes).toEqual([...batchWrites, `search:${liveProject}`]);
});

/** Synthetic YouTube search, batch check and batch creation for #776. Three
 * videos; `alreadyHere` holds the ones the project gained since the search. */
async function searchAndCheckFixture(page: Page) {
  const videos = [
    { id: liveVideo, title: "Kept candidate" },
    { id: "AAAAAAAAAA1", title: "First candidate" },
    { id: "AAAAAAAAAA2", title: "Second candidate" },
  ].map((video) => ({
    ...video,
    url: `https://www.youtube.com/watch?v=${video.id}`,
  }));
  const alreadyHere = new Set<string>();
  const searches: string[] = [];
  const checks: Record<string, unknown>[] = [];
  const created: Record<string, unknown>[] = [];
  await scopedVideoRows(page, []);
  await page.route("**/source-capabilities", (route) =>
    route.fulfill({
      json: {
        providers: ["youtube", "tiktok", "instagram", "facebook"].map(
          (provider) => ({
            provider,
            operations: [
              {
                operation: "search",
                state: provider === "youtube" ? "available" : "unsupported",
                configured: provider === "youtube",
              },
            ],
          }),
        ),
      },
    }),
  );
  let held = Promise.resolve();
  await page.route("**/source-search", async (route) => {
    searches.push(route.request().postDataJSON().query);
    await held;
    return route.fulfill({
      json: {
        outcomes: [
          {
            provider: "youtube",
            state: "success",
            candidates: videos.map(({ id, title, url }, resultPosition) => ({
              sourceIdentity: {
                schemaVersion: 1,
                provider: "youtube",
                providerMediaId: id,
                canonicalUrl: url,
              },
              title,
              availability: "available",
              provenance: { provider: "youtube", resultPosition },
            })),
          },
        ],
      },
    });
  });
  await page.route("**/videos/preflight", (route) => {
    const body = route.request().postDataJSON();
    checks.push(body);
    const { inputs, ...options } = body;
    return route.fulfill({
      json: {
        projectId: liveProject,
        options,
        items: inputs.map((input: string, inputIndex: number) => ({
          input,
          inputIndex,
          status: "ready",
          processingNeed: "transcription",
          ...(alreadyHere.has(input)
            ? {
                error: {
                  code: "already_in_project",
                  message: "Already in this project.",
                },
              }
            : {}),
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
  await page.route("**/transcription-batches", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    created.push(body);
    const batch = fakeBatch(liveProject, liveBatch, liveVideo, "transcribing");
    return route.fulfill({
      json: { ...batch, batch: { ...batch.batch, name: body.name } },
    });
  });
  await connectFakeProject(page);
  const dialog = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  const check = page.getByRole("dialog", {
    name: "Check and add",
    exact: true,
  });
  return {
    urls: videos.map((video) => video.url),
    alreadyHere,
    searches,
    checks,
    created,
    dialog,
    check,
    async search(query: string) {
      await page
        .getByRole("button", { name: "+ Add source", exact: true })
        .click();
      // Hold the answer so the window is seen while it is still searching.
      let answer = () => {};
      held = new Promise((resolve) => (answer = resolve));
      await dialog.getByLabel("Link", { exact: true }).fill(query);
      await dialog.getByLabel("Link", { exact: true }).press("Enter");
      const searching = dialog.getByText("Searching YouTube…", { exact: true });
      await expect(searching).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "Search", exact: true }),
      ).toBeDisabled();
      answer();
      await expect(
        dialog.getByRole("list", { name: "YouTube results" }),
      ).toBeVisible();
      await expect(searching).toBeHidden();
    },
    pick: (title: string) =>
      dialog.getByRole("checkbox", { name: `Pick ${title}`, exact: true }),
  };
}

test("Back to search keeps the group name and every option until the batch is added (#776)", async ({
  page,
}) => {
  const fixture = await searchAndCheckFixture(page);
  const { dialog, check, checks, created, pick } = fixture;
  const name = check.getByLabel("Name for this group");
  const back = check.getByRole("button", { name: "Back to search" });
  const next = dialog.getByRole("button", { name: /^Continue with/ });
  await fixture.search("first words");
  await pick("First candidate").check();
  await next.click();
  await expect(name).toHaveValue("YouTube: first words");

  // Until it is renamed, the name follows the latest search.
  await back.click();
  await dialog
    .getByRole("searchbox", { name: "Search YouTube" })
    .fill("second words");
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect(
    dialog.getByText("YouTube results for “second words”"),
  ).toBeVisible();
  await next.click();
  await expect(name).toHaveValue("YouTube: second words");

  await name.fill("Hearings to watch");
  await check.getByRole("button", { name: "Options" }).click();
  await check
    .getByLabel("Source policy")
    .selectOption("captions-then-generate");
  await check.getByLabel("Worker").selectOption("hosted");
  await check.getByLabel("Priority").selectOption("high");
  await back.click();
  await pick("First candidate").uncheck();
  await pick("Kept candidate").check();
  await next.click();
  await expect(name).toHaveValue("Hearings to watch");
  await expect(
    check.getByRole("button", { name: "Hide options" }),
  ).toBeVisible();
  await expect(check.getByLabel("Source policy")).toHaveValue(
    "captions-then-generate",
  );
  await expect(check.getByLabel("Worker")).toHaveValue("hosted");
  await expect(check.getByLabel("Priority")).toHaveValue("high");
  await check.getByRole("button", { name: "Add 1 video", exact: true }).click();
  await expect(check).toHaveCount(0);
  const chosen = {
    inputs: [fixture.urls[0]],
    sourcePolicy: "captions-then-generate",
    executionLocation: "hosted",
    priority: "high",
  };
  expect(checks.at(-1)).toMatchObject(chosen);
  expect(created).toEqual([
    expect.objectContaining({ ...chosen, name: "Hearings to watch" }),
  ]);

  // The next batch starts from the defaults.
  await fixture.search("third words");
  await pick("Kept candidate").check();
  await next.click();
  await expect(name).toHaveValue("YouTube: third words");
  await check.getByRole("button", { name: "Options" }).click();
  await expect(check.getByLabel("Source policy")).toHaveValue(
    "prefer-existing",
  );
  await expect(check.getByLabel("Worker")).toHaveValue("local");
  await expect(check.getByLabel("Priority")).toHaveValue("normal");
});

test("Check and add skips a pick the project gained since the search (#776)", async ({
  page,
}) => {
  const fixture = await searchAndCheckFixture(page);
  const { dialog, check, checks, created, pick } = fixture;
  const [kept, first] = fixture.urls;
  await fixture.search("synthetic query");
  await pick("First candidate").check();
  await pick("Kept candidate").check();
  // A teammate, or a second window, adds it now. It waits for transcription.
  fixture.alreadyHere.add(first!);
  await dialog.getByRole("button", { name: "Continue with 2 videos" }).click();
  const rows = check
    .getByRole("list", { name: "Videos to add" })
    .getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("First candidate");
  await expect(rows.nth(0)).toContainText(
    "Already in this project or group. It will be skipped.",
  );
  await expect(rows.nth(1)).toContainText("Ready");
  await check.getByRole("button", { name: "Add 1 video", exact: true }).click();
  await expect(check).toHaveCount(0);
  expect(checks.map((body) => body.inputs)).toEqual([[first, kept], [kept]]);
  expect(created.map((body) => body.inputs)).toEqual([[kept]]);

  // With nothing left to add, the check says so and offers no batch.
  fixture.alreadyHere.add(kept!);
  await fixture.search("synthetic query");
  await pick("Kept candidate").check();
  await dialog.getByRole("button", { name: "Continue with 1 video" }).click();
  await expect(rows).toContainText(["Duplicate"]);
  await expect(
    check.getByRole("button", { name: "Add 0 videos" }),
  ).toBeDisabled();
});

test("Open in YouTube on a picked result opens a new tab and keeps the search and picks (#776)", async ({
  page,
  context,
}) => {
  const fixture = await searchAndCheckFixture(page);
  const { dialog, pick } = fixture;
  // No live request: the new tab gets a local stand-in page.
  await context.route("https://www.youtube.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Stand-in</h1>" }),
  );
  await fixture.search("synthetic query");
  await pick("First candidate").check();
  const before = page.url();
  const opened = context.waitForEvent("page");
  await dialog
    .getByRole("listitem")
    .filter({ hasText: "First candidate" })
    .getByRole("link", { name: "Open in YouTube" })
    .click();
  const tab = await opened;
  await expect(tab).toHaveURL(fixture.urls[1]!);
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  await tab.close();
  expect(page.url()).toBe(before);
  await expect(
    dialog.getByRole("searchbox", { name: "Search YouTube" }),
  ).toHaveValue("synthetic query");
  await expect(pick("First candidate")).toBeChecked();
  await expect(dialog.getByText("Your picks: 1")).toBeVisible();
  expect(fixture.searches).toEqual(["synthetic query"]);
});

for (const delayed of [false, true]) {
  test(`batch preflight resets on project switch (${delayed ? "late" : "completed"} response)`, async ({
    page,
  }) => {
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const requests: string[] = [];
    const titleA = "First project preflight fixture";
    const titleB = "Second project preflight fixture";
    await page.route("**/cloud-api/api/projects/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/review-inbox"))
        return route.fulfill({ json: { items: [] } });
      if (path.endsWith("/transcription-batches"))
        return route.fulfill({ json: { batches: [] } });
      if (path.endsWith("/videos/preflight")) {
        const projectId = path.split("/")[4]!;
        const { inputs, ...options } = request.postDataJSON();
        requests.push(projectId);
        expect(inputs).toEqual([liveVideo]);
        expect(options.priority).toBe("high");
        if (delayed && projectId === liveProject) await holdFirst;
        return route.fulfill({
          json: {
            projectId,
            options,
            items: [
              {
                inputIndex: 0,
                input: liveVideo,
                status: "ready",
                processingNeed: "transcription",
                title: projectId === liveProject ? titleA : titleB,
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
      }
      return route.fulfill({ status: 404, json: {} });
    });

    await connectFakeProject(page, [liveProject, secondProject]);
    const queue = page.getByRole("region", { name: "Transcription queue" });
    const inputs = queue.getByLabel("YouTube URLs or video IDs, one per line");
    const preflight = queue.getByRole("button", { name: "Preflight 1" });
    const create = queue.getByRole("button", { name: "Create batch" });
    await inputs.fill(liveVideo);
    await queue.getByLabel("Priority").selectOption("high");
    await expect(create).toBeDisabled();
    await preflight.click();
    await expect.poll(() => requests).toEqual([liveProject]);
    if (!delayed) {
      await expect(queue.getByText(titleA)).toBeVisible();
      await expect(create).toBeEnabled();
    }

    await page.getByLabel("Target project").selectOption(secondProject);
    if (delayed) releaseFirst();
    await expect(preflight).toBeEnabled();
    await expect(queue.getByText(titleA)).toHaveCount(0);
    await expect(create).toBeDisabled();
    await expect(inputs).toHaveValue(liveVideo);
    await expect(queue.getByLabel("Priority")).toHaveValue("high");
    await preflight.click();
    await expect.poll(() => requests).toEqual([liveProject, secondProject]);
    await expect(queue.getByText(titleB)).toBeVisible();
    await expect(create).toBeEnabled();

    // Existing input and option invalidation still requires a fresh preflight.
    await queue.getByLabel("Priority").selectOption("normal");
    await expect(queue.getByText(titleB)).toHaveCount(0);
    await expect(create).toBeDisabled();
  });
}

test("a normal launch never substitutes the API demo transcript", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByText(/navigation fixture/i)).toHaveCount(0);
  await expect(
    page.getByText("This fixture has accurate word timing."),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Transcript", exact: true }),
  ).toHaveCount(0);
});

for (const source of ["caption", "asr", "failed"] as const) {
  test(`rebuilt ${source} intake uses exact batch and scoped published transcript`, async ({
    page,
  }) => {
    const rows: LibrarySource[] = [];
    const url = `https://www.youtube.com/watch?v=${liveVideo}`;
    let postCount = 0;
    let exactPolls = 0;
    let evidenceReads = 0;
    let localGets = 0;
    let completed = source === "caption";
    const initial = fakeBatch(
      liveProject,
      liveBatch,
      liveVideo,
      source === "failed"
        ? "failed"
        : source === "asr"
          ? "transcribing"
          : "ready_for_review",
      source === "failed"
        ? {
            error: {
              code: "worker_execution_failed",
              message: "/private/model/token SECRET",
            },
          }
        : {},
    );
    await scopedVideoRows(page, rows);
    await syntheticPreflight(page);
    await page.route(
      `**/api/projects/${liveProject}/transcription-batches`,
      (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        postCount++;
        const body = route.request().postDataJSON();
        expect(body).toMatchObject({
          inputs: [url],
          targetLanguage: "en",
          executionLocation: "local",
        });
        expect(body).not.toHaveProperty("sourcePolicy");
        rows.push(
          scopedVideo(liveProject, liveVideo, catalogVideo, "Admitted video"),
        );
        return route.fulfill({
          status: 201,
          json: { ...initial, batch: { ...initial.batch, name: body.name } },
        });
      },
    );
    await page.route(`**/api/projects/${liveProject}/worklist?**`, (route) =>
      route.fulfill({
        json: {
          items:
            rows.length && !completed
              ? [
                  processingWorklistItem(
                    liveProject,
                    CreateTranscriptionBatchResponseSchema.parse(initial)
                      .items[0]!,
                  ),
                ]
              : [],
          total: rows.length && !completed ? 1 : 0,
        },
      }),
    );
    await page.route(
      `**/api/projects/${liveProject}/transcription-batches/${liveBatch}`,
      (route) => {
        exactPolls++;
        return route.fulfill({
          json: completed
            ? fakeBatch(liveProject, liveBatch, liveVideo, "ready_for_review")
            : initial,
        });
      },
    );
    await page.route(
      `**/api/projects/${liveProject}/transcripts/clip-evidence/${liveVideo}*`,
      (route) => {
        evidenceReads++;
        return completed
          ? route.fulfill({
              json: publication(
                liveVideo,
                source === "asr" ? "asr" : "caption",
              ),
            })
          : route.fulfill({ status: 404, json: {} });
      },
    );
    await page.route("**/local-agent/api/projects/**", (route) => {
      localGets++;
      return route.fulfill({ status: 404, json: {} });
    });
    await connectFakeProject(page);
    const { bulk, create } = await reviewedVideoBulk(page, url);
    expect(postCount).toBe(0);
    await create.click();
    await expect(bulk).toHaveCount(0);
    const row = page.locator(`[data-srow="${catalogVideo}"]`);
    await expect(row).toBeVisible();
    if (source === "failed") {
      await expect(row.getByText("Failed", { exact: true })).toBeVisible();
      expect(exactPolls).toBeGreaterThan(0);
      expect(evidenceReads).toBe(0);
      await expect(page.getByText("/private/model/token SECRET")).toHaveCount(
        0,
      );
      await row
        .getByRole("button", { name: "Admitted video", exact: true })
        .click();
      const column = page.getByRole("region", {
        name: "Transcript",
        exact: true,
      });
      await expect(column).toContainText("Transcript unavailable");
      await expect(column.getByRole("document")).toHaveCount(0);
    } else {
      if (source === "asr") {
        await expect(
          row.getByText("Transcribing", { exact: true }),
        ).toBeVisible();
        expect(exactPolls).toBeGreaterThan(0);
        completed = true;
      }
      await row
        .getByRole("button", { name: "Admitted video", exact: true })
        .click();
      const text = page
        .getByRole("region", { name: "Transcript", exact: true })
        .getByRole("document", { name: /^Transcript\./ });
      await expect(text).toContainText(
        source === "caption" ? "Look closely now please" : "Click any word",
      );
      await expect(
        page.locator('.video-rail-embed[data-player-state="ready"]'),
      ).toBeVisible();
      await clickTranscriptWord(
        page,
        text,
        source === "caption" ? "closely" : "any",
      );
      await expect
        .poll(() =>
          page.evaluate(() => Reflect.get(window, "__lastSeekSeconds")),
        )
        .toBe(source === "caption" ? 11.84 : 1.8);
      expect(evidenceReads).toBeGreaterThan(0);
      await expect(
        page.getByText(/test fixture—not|Navigation fixture for the API demo/),
      ).toHaveCount(0);
    }
    expect(localGets).toBe(0);
    expect(postCount).toBe(1);
  });
}

test("resubmitting a failed video through Add source requires explicit Retry", async ({
  page,
}) => {
  const secondBatch = "019fbb95-cd76-7920-93fa-e23ba755ee45";
  const jobId = "019fbb95-cd76-7920-93fa-e23ba755ee46";
  const failed = (batchId: string) => {
    const result = fakeBatch(liveProject, batchId, liveVideo, "failed", {
      jobId,
      attempt: 1,
      error: {
        code: "worker_execution_failed",
        message: "Synthetic failure",
        retryable: true,
      },
    });
    result.progress.retryableFailed = 1;
    return result;
  };
  let submits = 0;
  let retryRequests = 0;
  let showBatch = false;
  const preflights: string[][] = [];
  const canonicalUrl = `https://www.youtube.com/watch?v=${liveVideo}`;
  let retried = false;
  const second = failed(secondBatch);
  const retryResult = fakeBatch(
    liveProject,
    secondBatch,
    liveVideo,
    "transcribing",
    {
      jobId,
      attempt: 2,
    },
  );
  retryResult.batch.version = 2;
  await page.route("**/cloud-api/api/projects/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/videos/preflight")) {
      const { inputs, ...options } = request.postDataJSON();
      expect(inputs).toEqual([canonicalUrl]);
      preflights.push(inputs);
      return route.fulfill({
        json: {
          projectId: liveProject,
          options,
          items: [
            {
              inputIndex: 0,
              input: canonicalUrl,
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
    }
    if (path.endsWith("/item-count"))
      return route.fulfill({ json: { total: 0 } });
    if (path.endsWith("/sources/keyword-hits"))
      return route.fulfill({
        json: sourcesWithoutKeywords(
          path.split("/")[4]!,
          [],
          route.request().postDataJSON(),
        ),
      });
    if (path.endsWith("/source-counts"))
      return route.fulfill({ json: { visible: 0, hidden: 0 } });
    if (
      path.endsWith("/sources") ||
      path.endsWith("/sources/youtube-lookup") ||
      path.endsWith("/items") ||
      path.endsWith("/sources/snapshot") ||
      path.endsWith("/items/snapshot")
    )
      return route.fulfill({ json: [] });
    if (path.endsWith("/review-inbox"))
      return route.fulfill({ json: { items: [] } });
    if (path.endsWith("/transcription-batches") && request.method() === "GET") {
      const current = retried ? retryResult : second;
      return route.fulfill({
        json: {
          batches: showBatch
            ? [{ batch: current.batch, progress: current.progress }]
            : [],
        },
      });
    }
    if (
      path.endsWith("/transcription-batches") &&
      request.method() === "POST"
    ) {
      submits += 1;
      expect(request.postDataJSON().inputs).toEqual([
        `https://www.youtube.com/watch?v=${liveVideo}`,
      ]);
      const receipt = submits === 1 ? failed(liveBatch) : second;
      return route.fulfill({
        status: 201,
        json: {
          ...receipt,
          batch: { ...receipt.batch, name: request.postDataJSON().name },
        },
      });
    }
    if (path.endsWith(`/transcription-batches/${secondBatch}/control`)) {
      retryRequests += 1;
      expect(request.postDataJSON()).toEqual({
        action: "retry_failed",
        expectedVersion: 1,
      });
      retried = true;
      return route.fulfill({ json: retryResult });
    }
    if (path.endsWith(`/transcription-batches/${secondBatch}`)) {
      return route.fulfill({ json: retried ? retryResult : second });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await connectFakeProject(page);
  const submit = async () => {
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "Add a source", exact: true });
    await add.getByLabel("Link", { exact: true }).fill(canonicalUrl);
    // Exercise the unchanged reviewed bulk path, not ordinary Link admission.
    await add.getByRole("button", { name: "Bulk add", exact: true }).click();
    const bulk = page.getByRole("dialog", {
      name: "Add a source — Bulk add",
      exact: true,
    });
    await expect(
      bulk.getByLabel("YouTube URLs or video IDs, one per line"),
    ).toHaveValue(canonicalUrl);
    const create = bulk.getByRole("button", { name: "Create batch" });
    await expect(create).toBeDisabled();
    await bulk.getByRole("button", { name: "Preflight 1" }).click();
    await expect(create).toBeEnabled();
    await create.click();
    await expect(bulk).toHaveCount(0);
  };
  expect(submits).toBe(0);
  await submit();
  await expect.poll(() => submits).toBe(1);
  await submit();
  await expect.poll(() => submits).toBe(2);
  expect(preflights).toEqual([[canonicalUrl], [canonicalUrl]]);
  expect(retryRequests).toBe(0);
  showBatch = true;
  const retry = page.getByRole("button", { name: "Retry failed" });
  await expect(retry).toBeVisible({ timeout: 10_000 });
  const row = page.locator(".batch-detail tbody tr", { hasText: liveVideo });
  await expect(row.getByRole("cell").nth(1)).toHaveText("failed");
  await expect(row.getByRole("cell").nth(2)).toHaveText("1");
  await retry.click();
  await expect.poll(() => retryRequests).toBe(1);
  await expect(retry).toHaveCount(0);
  await expect(row.getByRole("cell").nth(1)).toHaveText("transcribing");
  await expect(row.getByRole("cell").nth(2)).toHaveText("2");
  expect(submits).toBe(2);
});

test("RS-DF-12 hosted batch: confirms an unknown spoken language and refreshes the item", async ({
  page,
}) => {
  const actorId = "019fbb95-cd76-7920-93fa-e23ba755ee36";
  const evidenceId = "019fbb95-cd76-7920-93fa-e23ba755ee55";
  const decisionId = "019fbb95-cd76-7920-93fa-e23ba755ee56";
  const evidence = {
    id: evidenceId,
    projectId: liveProject,
    videoId: catalogVideo,
    source: "speech_detection" as const,
    provider: "fixture-speech",
    createdAt: liveTime,
  };
  const gate = LanguageGateSchema.parse({
    state: "needs_language_confirmation",
    status: "unknown",
    providerEvidence: evidence,
    decision: {
      id: decisionId,
      projectId: liveProject,
      videoId: catalogVideo,
      decisionVersion: 3,
      status: "unknown",
      basis: "speech_detection",
      evidenceId,
      actorId,
      createdAt: liveTime,
    },
    remediationReason: "confirm_language",
  });
  const confirmation = ProjectVideoLanguageDecisionResponseSchema.parse({
    decision: {
      ...gate.decision,
      id: "019fbb95-cd76-7920-93fa-e23ba755ee57",
      decisionVersion: 4,
      status: "confirmed",
      basis: "user_confirmation",
      resolvedLanguage: "zh-Hant",
    },
    gate: {
      state: "ready",
      status: "confirmed",
      remediationReason: "none",
    },
  });
  const waiting = fakeBatch(liveProject, liveBatch, liveVideo, "transcribing", {
    title: "Unknown language interview",
    state: "needs_language_confirmation",
    attempt: 1,
    version: 7,
    languageGate: gate,
  });
  waiting.progress.active = 0;
  waiting.progress.blocked = 1;
  const resumed = fakeBatch(liveProject, liveBatch, liveVideo, "transcribing", {
    title: "Unknown language interview",
    state: "queued",
    attempt: 1,
    version: 8,
    languageGate: confirmation.gate,
  });
  resumed.progress.active = 0;
  resumed.progress.queued = 1;
  const pendingBatch = CreateTranscriptionBatchResponseSchema.parse(waiting);
  const resumedBatch = CreateTranscriptionBatchResponseSchema.parse(resumed);
  const commands: unknown[] = [];
  let confirmed = false;
  let refreshed = 0;
  const projectPath = `/cloud-api/api/projects/${liveProject}`;
  const batchPath = `${projectPath}/transcription-batches`;
  const decisionPath = `${projectPath}/videos/${catalogVideo}/language-decisions`;
  await page.route("**/cloud-api/api/projects/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const current = confirmed ? resumedBatch : pendingBatch;
    if (path === `${projectPath}/review-inbox`)
      return route.fulfill({ json: { items: [] } });
    if (path === batchPath && request.method() === "GET")
      return route.fulfill({
        json: {
          batches: [{ batch: current.batch, progress: current.progress }],
        },
      });
    if (path === `${batchPath}/${liveBatch}` && request.method() === "GET") {
      if (confirmed) refreshed += 1;
      return route.fulfill({ json: current });
    }
    if (path === decisionPath) {
      expect(request.method()).toBe("POST");
      const command = request.postDataJSON();
      expect(
        CreateProjectVideoLanguageDecisionRequestSchema.parse(command),
      ).toEqual(command);
      commands.push(command);
      // A retry of the same draft must preserve its idempotency key and versions.
      if (commands.length === 1)
        return route.fulfill({
          status: 503,
          json: {
            error: {
              code: "unavailable",
              message: "Synthetic confirmation unavailable",
              retryable: true,
            },
          },
        });
      confirmed = true;
      return route.fulfill({ json: confirmation });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await connectFakeProject(page);
  const row = page.locator(".batch-detail tbody tr", {
    hasText: "Unknown language interview",
  });
  const fieldset = row.getByRole("group", {
    name: "Language confirmation required",
  });
  const language = fieldset.getByLabel(
    "Confirmed spoken language for Unknown language interview",
  );
  const confirm = fieldset.getByRole("button", {
    name: "Confirm language and retry",
  });
  await expect(row.getByRole("cell").nth(1)).toHaveText(
    "needs_language_confirmation",
  );
  await expect(language).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await language.fill("not a language!");
  await expect(fieldset.getByRole("alert")).toContainText(
    "Enter a valid BCP-47 language tag",
  );
  await expect(confirm).toBeDisabled();
  await language.fill("");
  await expect(confirm).toBeDisabled();
  expect(commands).toHaveLength(0);
  await language.fill("ZH-hant");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(fieldset.getByRole("alert")).toContainText(
    "Synthetic confirmation unavailable",
  );
  await expect(confirm).toBeEnabled();
  expect(commands).toEqual([
    {
      idempotencyKey: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      expectedDecisionVersion: 3,
      resolvedLanguage: "zh-Hant",
      basis: "user_confirmation",
      evidenceId,
      batchItemId: liveItem,
      expectedBatchItemVersion: 7,
    },
  ]);
  await confirm.click();
  await expect(fieldset).toHaveCount(0);
  await expect(row.getByRole("cell").nth(1)).toHaveText("queued");
  expect(commands).toEqual([commands[0], commands[0]]);
  expect(refreshed).toBeGreaterThan(0);
});

test("switching project and video discards late scoped publication responses", async ({
  page,
}) => {
  const otherVideo = "abcdefghijk";
  const otherSource = "019fbb95-cd76-7920-93fa-e23ba755ee49";
  const rows = [
    scopedVideo(liveProject, liveVideo, catalogVideo, "First project video"),
    scopedVideo(secondProject, liveVideo, catalogVideo, "Second project video"),
    scopedVideo(secondProject, otherVideo, otherSource, "Other video"),
  ];
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const reads: string[] = [];
  await scopedVideoRows(page, rows);
  await page.route("**/transcripts/clip-evidence/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const scope = path.split("/")[4]!;
    const media = path.split("/").at(-1)!;
    reads.push(`${scope}:${media}`);
    if (scope === liveProject) {
      await holdFirst;
      try {
        await route.fulfill({ json: publication(media, "caption") });
      } catch {
        /* retired request */
      }
    } else {
      await route.fulfill({
        json: publication(media, media === otherVideo ? "caption" : "asr"),
      });
    }
  });
  await connectFakeProject(page, [liveProject, secondProject]);
  await page
    .getByRole("button", { name: "First project video", exact: true })
    .click();
  await expect.poll(() => reads).toContain(`${liveProject}:${liveVideo}`);
  try {
    await page.getByLabel("Target project").selectOption(secondProject);
    await page
      .getByRole("button", { name: "Second project video", exact: true })
      .click();
    const column = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    const text = column.getByRole("document", { name: /^Transcript\./ });
    await expect(text).toContainText("This fixture has accurate word timing.");
    await expect(text).not.toContainText("closely");
    releaseFirst();
    await expect(text).toContainText("This fixture has accurate word timing.");
    await expect(text).not.toContainText("closely");
    await page
      .getByRole("region", { name: "Source workspace" })
      .getByRole("button", { name: "← Sources", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Other video", exact: true })
      .click();
    await expect(text).toContainText("closely");
    await expect(text).not.toContainText(
      "This fixture has accurate word timing.",
    );
    expect([...new Set(reads)]).toEqual([
      `${liveProject}:${liveVideo}`,
      `${secondProject}:${liveVideo}`,
      `${secondProject}:${otherVideo}`,
    ]);
  } finally {
    releaseFirst();
  }
});

test("1119 Load video reopens a finished transcript with the project captions preference off", async ({
  page,
}) => {
  const database = await createMigratedCloudTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const actor = { userId: desktopUserId, externalSubject: "fixture:load" };
  const app = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    videoMetadataProvider: {
      resolve: async (videoId) => ({
        videoId,
        title: "Finished video",
        sourceLanguage: "en",
      }),
    },
  });
  try {
    await catalog.registerUser(actor, "Fixture researcher");
    const project = await catalog.createProject(actor, { name: "Fixture" });
    await catalog.updateProjectSourceCaptions(actor, project.id, {
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: "preference-off",
    });
    const video = await catalog.addVideo(actor, project.id, {
      youtubeVideoId: liveVideo,
      canonicalUrl: `https://www.youtube.com/watch?v=${liveVideo}`,
      title: "Finished video",
    });
    // Batch admission reads the active pointer. The local-agent stub below
    // serves the matching verified transcript that the loader would open.
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_sha256, finalized_at)
       VALUES ($1, $2, $3, $1, 1, 1, 'en', 'en', 'cue', $4, $5, now())`,
      [
        liveVersion,
        project.id,
        video.id,
        "fixture/manifest.json",
        "a".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id=$1
       WHERE project_id=$2 AND video_id=$3`,
      [liveVersion, project.id, video.id],
    );
    const path = `/api/projects/${project.id}/transcription-batches`;
    await page.route(`**/cloud-api${path}`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await app.inject({
        method: "POST",
        url: path,
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
        payload: route.request().postDataJSON(),
      });
      await route.fulfill({
        status: response.statusCode,
        json: response.json(),
      });
    });
    await page.route(
      `**/local-agent/api/projects/${project.id}/videos/${video.id}/transcript`,
      (route) => route.fulfill({ json: verifiedFixture(liveVideo, "asr") }),
    );
    await connectFakeProject(page, [project.id]);
    await page.getByLabel("YouTube URL or video ID").fill(liveVideo);
    const admission = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/cloud-api" + path &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Load video" }).click();
    const response = await admission;
    expect(response.status()).toBe(201);
    const { items } = CreateTranscriptionBatchResponseSchema.parse(
      await response.json(),
    );
    expect(items[0]).toMatchObject({
      state: "ready_for_review",
      activeTranscriptVersionId: liveVersion,
    });
    expect(items[0]?.jobId).toBeUndefined();
    await expect(
      page.getByTestId("transcript-window-row").first(),
    ).toContainText("This fixture has accurate word timing.");
    const jobs = await database.query(
      "SELECT id FROM jobs WHERE kind='transcription'",
    );
    expect(jobs.rows).toEqual([]);
  } finally {
    await app.close();
    await database.close();
  }
});

// #566
test("#212 hosted export rights reset when the source selection changes", async ({
  page,
}) => {
  const otherVideo = "abcdefghijk";
  let requestedVideo = liveVideo;
  await page.route("**/cloud-api/api/projects/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/review-inbox"))
      return route.fulfill({ json: { items: [] } });
    if (path.endsWith("/transcription-batches")) {
      if (request.method() === "GET")
        return route.fulfill({ json: { batches: [] } });
      const body = request.postDataJSON();
      expect(body).not.toHaveProperty("sourcePolicy");
      expect(body).not.toHaveProperty("reviewedSourcePolicy");
      requestedVideo = new URL(body.inputs[0]).searchParams.get("v")!;
      return route.fulfill({
        json: fakeBatch(
          path.split("/")[4]!,
          liveBatch,
          requestedVideo,
          "ready_for_review",
        ),
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.route("**/local-agent/api/projects/**", (route) =>
    route.fulfill({ json: verifiedFixture(requestedVideo, "caption") }),
  );
  const exportRequests: string[] = [];
  await page.route("**/local-agent/api/exports", (route) => {
    const body = CreateExportOnlyRequestSchema.parse(
      route.request().postDataJSON(),
    );
    expect(body.video.youtubeVideoId).toBe(otherVideo);
    expect(body.sourceRights?.youtubeVideoId).toBe(otherVideo);
    exportRequests.push(body.video.youtubeVideoId);
    return route.fulfill({
      status: 201,
      json: {
        id: liveItem,
        jobId: liveBatch,
        mode: "export_only",
        video: body.video,
        selection: body.selection,
        sourceLanguageClass: body.sourceLanguageClass,
        sourceRights: body.sourceRights,
        preset: body.preset,
        state: "queued",
        createdAt: liveTime,
        updatedAt: liveTime,
      },
    });
  });

  await connectFakeProject(page, [liveProject, secondProject]);
  const load = async (id: string) => {
    await page.getByLabel("YouTube URL or video ID").fill(id);
    await page.getByRole("button", { name: "Load video" }).click();
    await expect(page.getByRole("button", { name: "closely" })).toBeVisible();
    await waitForHostedPlayer(page);
  };
  const selectRange = async (anchorText: string, focusText: string) => {
    await page.evaluate(
      ({ anchorText, focusText }) => {
        const words = Array.from(
          document.querySelectorAll<HTMLElement>("[data-transcript-token-id]"),
        );
        const anchor = words.find((word) => word.textContent === anchorText);
        const focus = words.find((word) => word.textContent === focusText);
        if (!anchor?.firstChild || !focus?.firstChild || !focus.textContent)
          throw new Error("Missing transcript words for selection.");
        const range = document.createRange();
        range.setStart(anchor.firstChild, 0);
        range.setEnd(focus.firstChild, focus.textContent.length);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        focus.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      },
      { anchorText, focusText },
    );
  };
  const panel = page.getByLabel("Clip selection");
  const rights = panel.getByLabel(
    /I confirm I am authorized to process this exact YouTube source/,
  );
  const loggedExport = panel.getByRole("button", { name: "Export + log" });
  const exportOnly = panel.getByRole("button", { name: "Export only" });
  const expectUnconfirmed = async () => {
    await expect(rights).not.toBeChecked();
    await expect(loggedExport).toBeDisabled();
    await expect(exportOnly).toBeDisabled();
  };
  const confirm = async () => {
    await rights.check();
    await expect(loggedExport).toBeEnabled();
    await expect(exportOnly).toBeEnabled();
  };

  await load(liveVideo);
  await selectRange("closely", "please");
  await expect(panel).toContainText("Transcript selection: 11.840s–13.100s");
  await expectUnconfirmed();
  await confirm();

  await load(otherVideo);
  await selectRange("closely", "please");
  await expect(panel).toContainText("Transcript selection: 11.840s–13.100s");
  await expectUnconfirmed();
  await confirm();

  await selectRange("Résumé", "José");
  await expect(panel).toContainText("Transcript selection: 13.200s–14.700s");
  await expectUnconfirmed();
  await confirm();

  await panel.getByRole("button", { name: "Add 0.5s handles" }).click();
  await expect(panel.getByLabel("Export start (seconds)")).toHaveValue(
    "12.700",
  );
  await expectUnconfirmed();
  await confirm();

  await panel.getByLabel("Logging project").selectOption(secondProject);
  await expectUnconfirmed();
  await expect(page.getByRole("button", { name: "closely" })).toBeVisible();
  expect(exportRequests).toEqual([]);

  await confirm();
  await exportOnly.click();
  await expect(panel).toContainText("Queued a local export-only job");
  expect(exportRequests).toEqual([otherVideo]);
});

// The legacy local-cache immutable-version comparison remains covered by
// immediate-transcript.test.ts. The rebuilt source reads a single authoritative
// publication (not a local cache paired to the worker's batch version).
test("rebuilt source rejects a mismatched published video without showing any transcript", async ({
  page,
}) => {
  await scopedVideoRows(page, [
    scopedVideo(liveProject, liveVideo, catalogVideo, "Scoped video"),
  ]);
  await page.route(
    `**/api/projects/${liveProject}/transcripts/clip-evidence/${liveVideo}*`,
    (route) => route.fulfill({ json: publication("abcdefghijk", "caption") }),
  );
  await connectFakeProject(page);
  await page.getByRole("button", { name: "Scoped video", exact: true }).click();
  const column = page.getByRole("region", { name: "Transcript", exact: true });
  await expect(column).toContainText(
    "The published transcript is for another video.",
  );
  await expect(column.getByRole("document")).toHaveCount(0);
  await expect(column.getByText("closely", { exact: true })).toHaveCount(0);
});

for (const { refusals, ...viewport } of [
  { width: 1280, height: 800, refusals: 1 },
  { width: 1024, height: 768, refusals: 2 },
]) {
  test(`#1028 #1181 direct YouTube add after ${refusals} metadata refusal(s) at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const url = `https://www.youtube.com/watch?v=${liveVideo}`;
    const linkText = `https://youtu.be/${liveVideo}`;
    const note = "Check the fixture evidence";
    const rows: LibrarySource[] = [];
    const source = scopedVideo(
      liveProject,
      liveVideo,
      catalogVideo,
      "Retry fixture video",
    );
    const base = fakeBatch(liveProject, liveBatch, liveVideo, "transcribing");
    const receipt = { ...base, batch: { ...base.batch, priority: "normal" } };
    let posts = 0;
    let preflights = 0;
    let reasonWrites = 0;
    let listReads = 0;
    let admitted = false;
    await scopedVideoRows(page, rows);
    await page.route(
      `**/api/projects/${liveProject}/videos/preflight`,
      (route) => {
        preflights++;
        return route.fulfill({ status: 500, json: {} });
      },
    );
    await page.route(
      `**/api/projects/${liveProject}/transcription-batches`,
      (route) => {
        if (route.request().method() === "GET") {
          listReads++;
          return route.fulfill({
            json: {
              batches: admitted
                ? [{ batch: receipt.batch, progress: receipt.progress }]
                : [],
            },
          });
        }
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toMatchObject({
          name: "Immediate review",
          inputs: [url],
          directAdd: true,
          priority: "normal",
          executionLocation: "local",
        });
        expect(route.request().postDataJSON().reviewId).toBeUndefined();
        posts++;
        if (posts <= refusals)
          return route.fulfill({
            status: 422,
            json: {
              error: {
                code: "direct_youtube_metadata_unavailable",
                message: "Video details are unavailable.",
                retryable: false,
              },
            },
          });
        expect(posts).toBe(refusals + 1);
        admitted = true;
        rows.push(source);
        return route.fulfill({ status: 201, json: receipt });
      },
    );
    await page.route(
      `**/api/projects/${liveProject}/transcription-batches/${liveBatch}`,
      (route) => route.fulfill({ json: receipt }),
    );
    await page.route(
      `**/api/projects/${liveProject}/sources/${catalogVideo}/reason`,
      (route) => {
        if (route.request().method() === "PATCH") {
          expect(admitted).toBe(true);
          expect(route.request().postDataJSON()).toEqual({
            reason: note,
            expectedReasonVersion: 0,
          });
          reasonWrites++;
        } else expect(route.request().method()).toBe("GET");
        return route.fulfill({
          json: {
            projectId: liveProject,
            sourceId: catalogVideo,
            reasonVersion: reasonWrites ? 1 : 0,
            reason: reasonWrites
              ? {
                  text: note,
                  updatedBy: desktopUserId,
                  updatedByName: "Fixture researcher",
                  updatedAt: liveTime,
                }
              : null,
          },
        });
      },
    );
    await page.route(
      `**/api/projects/${liveProject}/transcripts/clip-evidence/${liveVideo}*`,
      (route) => route.fulfill({ json: publication(liveVideo, "caption") }),
    );
    await connectFakeProject(page);
    const queue = page.getByRole("region", { name: "Transcription queue" });
    const listed = queue.getByRole("button", { name: /^Immediate review/ });
    await expect.poll(() => listReads).toBeGreaterThan(0);
    await expect(listed).toHaveCount(0);
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "Add a source", exact: true });
    const link = add.getByLabel("Link", { exact: true });
    const why = add.getByLabel(/^Why this\?/);
    const submit = add.getByRole("button", { name: "Add source", exact: true });
    await link.fill(linkText);
    await why.fill(note);
    await submit.click();
    if (refusals === 2) {
      await expect(add.getByRole("alert")).toBeVisible();
      await expect(add.getByRole("alert")).toContainText(
        "YouTube did not return this video. Try again.",
      );
      await expect(link).toHaveValue(linkText);
      await expect(why).toHaveValue(note);
      await expect(submit).toBeEnabled();
      await expect(
        page.getByRole("region", { name: "Source workspace" }),
      ).toHaveCount(0);
      await expect(listed).toHaveCount(0);
      expect({ posts, preflights, reasonWrites, admitted }).toEqual({
        posts: 2,
        preflights: 0,
        reasonWrites: 0,
        admitted: false,
      });
      await submit.click();
    }
    await expect(add).toHaveCount(0);
    const workspace = page.getByRole("region", { name: "Source workspace" });
    await expect(workspace).toHaveCount(0);
    await page
      .locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`)
      .click();
    await expect(
      workspace.getByRole("heading", {
        name: "Retry fixture video",
        exact: true,
      }),
    ).toBeVisible();
    await expect.poll(() => reasonWrites).toBe(1);
    await workspace.locator('[data-f="back"]').click();
    await expect(listed).toHaveCount(1);
    const beforeReload = listReads;
    await page.reload();
    // Development credentials are held in memory; reconnect the same fixture
    // project rather than treating the freshly signed-out page as an empty list.
    await page
      .getByLabel("Development session credential")
      .fill("Bearer 019fbb95-cd76-7920-93fa-e23ba755ee36|fixture:web");
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByLabel("Target project")).toHaveValue(liveProject);
    await expect.poll(() => listReads).toBeGreaterThan(beforeReload);
    await expect(listed).toHaveCount(1);
    expect({ posts, preflights, reasonWrites }).toEqual({
      posts: refusals + 1,
      preflights: 0,
      reasonWrites: 1,
    });
  });
}

test("#1028 uncertain direct YouTube failure reconciles without another POST", async ({
  page,
}) => {
  let posts = 0;
  let lookups = 0;
  await scopedVideoRows(page, []);
  await page.route(
    `**/api/projects/${liveProject}/sources/youtube-lookup?*`,
    (route) => {
      lookups++;
      return route.fallback();
    },
  );
  await page.route(
    `**/api/projects/${liveProject}/transcription-batches`,
    (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posts++;
      return route.abort("failed");
    },
  );
  await connectFakeProject(page);
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add a source", exact: true });
  await add
    .getByLabel("Link", { exact: true })
    .fill(`https://youtu.be/${liveVideo}`);
  const submit = add.getByRole("button", { name: "Add source", exact: true });
  await submit.click();
  await expect(add.getByRole("alert")).toContainText(
    "without creating another batch",
  );
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(add.getByRole("alert")).toContainText(
    "previous admission is unconfirmed",
  );
  expect(posts).toBe(1);
  expect(lookups).toBe(2);
  await expect(
    page.getByRole("region", { name: "Source workspace" }),
  ).toHaveCount(0);
});

for (const refusal of [
  "none",
  "row-forbidden",
  "details-not-found",
  "details-mismatch",
  "details-malformed",
] as const) {
  test(
    refusal === "none"
      ? "hosted single pasted YouTube opens the exact player before optional metadata and worker"
      : `hosted single pasted YouTube revokes the admitted player on ${refusal}`,
    async ({ page }) => {
      const url = `https://www.youtube.com/watch?v=${liveVideo}`;
      const rows: LibrarySource[] = [];
      const source = scopedVideo(
        liveProject,
        liveVideo,
        catalogVideo,
        "Direct hosted fixture",
      );
      const writes: string[] = [];
      let lookupCount = 0;
      let detailReads = 0;
      let youtubeReads = 0;
      let workerReads = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await scopedVideoRows(page, rows);
      await page.route(
        `**/api/projects/${liveProject}/sources/youtube-lookup?*`,
        (route) => {
          lookupCount++;
          return route.fallback();
        },
      );
      await page.route(
        `**/api/projects/${liveProject}/videos/preflight`,
        (route) => {
          writes.push("preflight");
          return route.fulfill({ status: 500, json: {} });
        },
      );
      await page.route(
        `**/api/projects/${liveProject}/transcription-batches`,
        async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          writes.push("admission");
          const body = route.request().postDataJSON();
          expect(body.inputs).toEqual([url]);
          expect(body.reviewId).toBeUndefined();
          expect(body.executionLocation).toBe("local");
          expect(body).not.toHaveProperty("sourcePolicy");
          await new Promise((resolve) => setTimeout(resolve, 600));
          rows.push(source);
          const receipt = fakeBatch(
            liveProject,
            liveBatch,
            liveVideo,
            "transcribing",
          );
          return route.fulfill({
            status: 201,
            json: {
              ...receipt,
              batch: {
                ...receipt.batch,
                name: body.name,
                priority: body.priority,
              },
            },
          });
        },
      );
      await page.route(
        `**/api/projects/${liveProject}/sources/${catalogVideo}`,
        async (route) => {
          detailReads++;
          await held;
          if (refusal === "row-forbidden")
            return route.fulfill({
              status: 403,
              json: {
                error: {
                  code: "forbidden",
                  message: "Fixture source refused",
                  retryable: false,
                },
              },
            });
          return route.fallback();
        },
      );
      await page.route(
        `**/api/projects/${liveProject}/sources/${catalogVideo}/youtube-details`,
        async (route) => {
          youtubeReads++;
          await held;
          if (refusal === "details-not-found")
            return route.fulfill({ status: 404, json: {} });
          if (refusal === "details-malformed")
            return route.fulfill({ json: {} });
          if (refusal === "details-mismatch")
            return route.fulfill({
              json: {
                sourceId: catalogVideo,
                title: "Mismatched fixture",
                reason: null,
                moments: [],
                url: "https://www.youtube.com/watch?v=abcdefghijk",
              },
            });
          return route.fallback();
        },
      );
      await page.route(
        `**/api/projects/${liveProject}/transcripts/clip-evidence/${liveVideo}*`,
        async (route) => {
          workerReads++;
          await held;
          return route.fulfill({ json: publication(liveVideo, "caption") });
        },
      );
      await connectFakeProject(page);
      await page
        .getByRole("button", { name: "+ Add source", exact: true })
        .click();
      const add = page.getByRole("dialog", {
        name: "Add a source",
        exact: true,
      });
      await add
        .getByLabel("Link", { exact: true })
        .fill("https://youtu.be/" + liveVideo);
      await add
        .getByRole("button", { name: "Add source", exact: true })
        .click();
      await expect(add).toHaveCount(0);
      await expect(
        page.getByRole("region", { name: "Source workspace" }),
      ).toHaveCount(0);
      await page
        .locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`)
        .click();
      try {
        await expect.poll(() => detailReads).toBeGreaterThan(0);
        await expect.poll(() => youtubeReads).toBeGreaterThan(0);
        await expect.poll(() => workerReads).toBeGreaterThan(0);
        await expect(page.locator(".video-rail-embed")).toHaveAttribute(
          "data-player-state",
          "ready",
        );
        await page
          .getByRole("complementary", { name: "Player" })
          .getByRole("button", { name: "Play", exact: true })
          .click();
        await expect
          .poll(() => page.evaluate(() => Reflect.get(window, "__playCalls")))
          .toBe(1);
        // Development React can dispose and replay an initial player effect.
        // Check the real lifetime invariant, not historical constructor count:
        // only one live exact player, no overlap or wrong identity, and no
        // replacement of the acknowledged player during hydration.
        const players = () =>
          page.evaluate(() =>
            (
              Reflect.get(window, "__mockPlayers") as {
                videoId: string;
                destroyed: boolean;
                overlapped: boolean;
              }[]
            ).map(({ videoId, destroyed, overlapped }) => ({
              videoId,
              destroyed,
              overlapped,
            })),
          );
        const initial = await players();
        expect(initial.map(({ videoId }) => videoId)).toEqual(
          initial.map(() => liveVideo),
        );
        expect(initial.some(({ overlapped }) => overlapped)).toBe(false);
        expect(initial.filter(({ destroyed }) => !destroyed)).toEqual([
          { videoId: liveVideo, destroyed: false, overlapped: false },
        ]);
        expect(writes).toEqual(["admission"]);
        expect(lookupCount).toBe(1);
        release();
        if (refusal !== "none") {
          await expect(
            page
              .getByRole("region", { name: "Source workspace" })
              .getByRole("alert"),
          ).toContainText(
            /refused|not available|identity changed|could not be verified/i,
          );
          await expect(page.locator(".video-rail-embed")).toHaveCount(0);
          await expect(
            page.getByRole("region", { name: "Transcript", exact: true }),
          ).toHaveCount(0);
          expect(await players()).toEqual(
            initial.map((player) => ({ ...player, destroyed: true })),
          );
          expect(writes).toEqual(["admission"]);
          return;
        }
        await expect(
          page
            .getByRole("region", { name: "Transcript", exact: true })
            .getByRole("document"),
        ).toContainText("Look closely now please");
        await expect(
          page.getByRole("heading", {
            name: "Direct hosted fixture",
            exact: true,
          }),
        ).toBeAttached();
        await expect(
          page.getByText("Loading source details…", { exact: true }),
        ).toHaveCount(0);
        expect(await players()).toEqual(initial);
      } finally {
        release();
      }
      await page
        .getByRole("region", { name: "Source workspace" })
        .locator('[data-f="back"]')
        .click();
      await page
        .getByRole("button", { name: "+ Add source", exact: true })
        .click();
      await add.getByLabel("Link", { exact: true }).fill(url);
      await add
        .getByRole("button", { name: "Add source", exact: true })
        .click();
      await expect(add).toHaveCount(0);
      await page
        .locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`)
        .click();
      await expect(page.locator(".video-rail-embed")).toHaveAttribute(
        "data-player-state",
        "ready",
      );
      expect(writes).toEqual(["admission"]);
      expect(lookupCount).toBe(2);
    },
  );
}

for (const mismatch of ["project", "video", "batch"] as const) {
  test(`rebuilt intake refuses a ${mismatch} identity mismatch without opening a transcript`, async ({
    page,
  }) => {
    const url = `https://www.youtube.com/watch?v=${liveVideo}`;
    let posts = 0;
    let reads = 0;
    await scopedVideoRows(page, []);
    await syntheticPreflight(page);
    await page.route("**/transcripts/clip-evidence/**", (route) => {
      reads++;
      return route.fulfill({ status: 404, json: {} });
    });
    await page.route("**/local-agent/api/projects/**", (route) => {
      reads++;
      return route.fulfill({ status: 404, json: {} });
    });
    await page.route(
      `**/api/projects/${liveProject}/transcription-batches`,
      (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        posts++;
        const ready = fakeBatch(
          liveProject,
          liveBatch,
          liveVideo,
          "ready_for_review",
        );
        return route.fulfill({
          status: 201,
          json: {
            ...ready,
            batch: {
              ...ready.batch,
              name: route.request().postDataJSON().name,
              priority: route.request().postDataJSON().priority,
              ...(mismatch === "project" ? { projectId: secondProject } : {}),
            },
            items: ready.items.map((item) => ({
              ...item,
              ...(mismatch === "video"
                ? { youtubeVideoId: "abcdefghijk" }
                : {}),
              ...(mismatch === "batch" ? { batchId: secondProject } : {}),
            })),
          },
        });
      },
    );
    await connectFakeProject(page);
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    const direct = page.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    await direct.getByLabel("Link", { exact: true }).fill(url);
    await direct
      .getByRole("button", { name: "Add source", exact: true })
      .click();
    await expect(direct.getByRole("alert")).toContainText(
      /could not be verified|does not match/,
    );
    await expect(
      page.getByRole("region", { name: "Source workspace" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: "Transcript", exact: true }),
    ).toHaveCount(0);
    expect(posts).toBe(1);
    expect(reads).toBe(0);
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    class MockPlayer {
      private currentTime = 0;
      private ready = false;
      private record?: { destroyed: boolean };

      constructor(
        _element: HTMLElement,
        options: {
          videoId: string;
          events: {
            onReady(): void;
            onStateChange(event: { data: number }): void;
            onError(event: { data: number }): void;
          };
        },
      ) {
        const ready = () => {
          this.ready = true;
          options.events.onReady();
        };
        const controls = (Reflect.get(window, "__mockPlayers") ?? []) as {
          videoId: string;
          destroyed: boolean;
          overlapped: boolean;
          ready(): void;
          fail(): void;
        }[];
        const record = {
          videoId: options.videoId,
          destroyed: false,
          overlapped: controls.some((player) => !player.destroyed),
          ready,
          fail: () => options.events.onError({ data: 100 }),
        };
        this.record = record;
        controls.push(record);
        Object.assign(window, { __mockPlayers: controls });
        if (!new URLSearchParams(location.search).has("delayPlayer"))
          queueMicrotask(ready);
        Object.assign(window, {
          __triggerYouTubeEnded: () =>
            options.events.onStateChange({ data: 0 }),
        });
      }

      cueVideoById() {}
      destroy() {
        if (this.record) this.record.destroyed = true;
      }
      setVolume(_volume: number) {}
      mute() {}
      unMute() {}
      loadVideoById(options: {
        videoId: string;
        startSeconds: number;
        endSeconds: number;
      }) {
        this.currentTime = options.startSeconds;
        const calls = (Reflect.get(window, "__loadVideoByIdCalls") ??
          []) as (typeof options)[];
        calls.push(options);
        Object.assign(window, {
          __loadVideoByIdCalls: calls,
          __lastSeekSeconds: options.startSeconds,
          __playCalls: Number(Reflect.get(window, "__playCalls") ?? 0) + 1,
        });
      }
      getDuration() {
        return 4000; // synthetic duration includes the last timed-caption cue
      }
      getCurrentTime() {
        return this.currentTime;
      }
      seekTo(seconds: number) {
        if (!this.ready) {
          Object.assign(window, { __earlyPlayerCommand: "seekTo" });
          return;
        }
        const calls = (Reflect.get(window, "__seekCalls") ?? []) as number[];
        calls.push(seconds);
        Object.assign(window, { __seekCalls: calls });
        this.currentTime = seconds;
        Object.assign(window, { __lastSeekSeconds: seconds });
      }
      pauseVideo() {
        Object.assign(window, {
          __pauseCalls: Number(Reflect.get(window, "__pauseCalls") ?? 0) + 1,
        });
      }
      playVideo() {
        if (!this.ready) {
          Object.assign(window, { __earlyPlayerCommand: "playVideo" });
          return;
        }
        Object.assign(window, {
          __playCalls: Number(Reflect.get(window, "__playCalls") ?? 0) + 1,
        });
      }
    }

    Object.assign(window, {
      YT: {
        Player: MockPlayer,
        PlayerState: { ENDED: 0, PAUSED: 2, PLAYING: 1 },
      },
    });
  });
});

// #797: with no project open, Desktop said "Create your first project" when
// the list had only failed to load.
test("Desktop says the project list failed, and Connect loads it", async ({
  page,
}) => {
  const now = "2026-12-04T15:00:00.000Z";
  const userId = "019fbb95-cd76-7920-93fa-e23ba755ee90";
  await page.addInitScript(
    ({ now, userId }) => {
      const reply = (status: number, value: unknown) => ({
        status,
        body: JSON.stringify(value),
        contentType: "application/json",
      });
      const flags = window as typeof window & { listWorks?: boolean };
      Object.defineProperty(window, "researchVideoDesktop", {
        value: {
          getStatus: async () => ({
            auth: { state: "signed_in", expiresAt: now },
            services: [],
          }),
          onNotificationNavigation: () => () => undefined,
          onModelDownloadProgress: () => () => undefined,
          getNotificationSupport: async () => ({
            available: false,
            reason: "unsupported_platform",
          }),
          getSetup: async () => {
            throw new Error("not used");
          },
          getReadiness: async () => {
            throw new Error("not used");
          },
          async request({ path }: { path: string }) {
            if (path === "/api/session/profile")
              return reply(200, {
                id: userId,
                externalSubject: "cognito:fixture:researcher",
                handle: "researcher",
                displayName: "Alex Rivera",
                preferredLanguage: "en",
                createdAt: now,
                updatedAt: now,
              });
            if (path === "/api/projects" && flags.listWorks)
              return reply(200, []);
            return reply(500, {});
          },
        },
      });
    },
    { now, userId },
  );
  await page.goto("/");
  await expect(page.locator(".account-menu")).toContainText("Alex Rivera");
  const failed = page.getByText(
    "Your projects didn’t load. Choose Connect to try again.",
  );
  const empty = page.getByText(/Create your first project/);
  await expect(failed).toBeVisible();
  await expect(empty).toHaveCount(0);

  const connect = page.getByRole("button", { name: "Connect", exact: true });
  await connect.click();
  await expect(page.getByText("Cloud request failed.")).toBeVisible();
  await expect(empty).toHaveCount(0);

  await page.evaluate(() => {
    (window as typeof window & { listWorks?: boolean }).listWorks = true;
  });
  await connect.click();
  await expect(empty).toBeVisible();
  await expect(failed).toHaveCount(0);
});

for (const signedIn of [false, true])
  test(`803 Desktop with no project ${signedIn ? "signed in" : "signed out"} names Account and speaks to the person`, async ({
    page,
  }) => {
    const now = "2026-12-04T15:00:00.000Z";
    const displayName = "Alexandra Rivera-Montgomery Castellanos";
    await page.addInitScript(
      ({ now, displayName, signedIn }) => {
        const reply = (status: number, value: unknown) => ({
          status,
          body: JSON.stringify(value),
          contentType: "application/json",
        });
        Object.defineProperty(window, "researchVideoDesktop", {
          value: {
            getStatus: async () => ({
              auth: signedIn
                ? { state: "signed_in", expiresAt: now }
                : { state: "signed_out" },
              services: [],
            }),
            onNotificationNavigation: () => () => undefined,
            onModelDownloadProgress: () => () => undefined,
            getNotificationSupport: async () => ({
              available: false,
              reason: "unsupported_platform",
            }),
            getSetup: async () => {
              throw new Error("not used");
            },
            getReadiness: async () => {
              throw new Error("not used");
            },
            async request({ path }: { path: string }) {
              if (path === "/api/session/profile")
                return reply(200, {
                  id: "019fbb95-cd76-7920-93fa-e23ba755ee90",
                  externalSubject: "cognito:fixture:researcher",
                  handle: "researcher",
                  displayName,
                  preferredLanguage: "en",
                  createdAt: now,
                  updatedAt: now,
                });
              if (path === "/api/projects") return reply(200, []);
              return reply(500, {});
            },
          },
        });
      },
      { now, displayName, signedIn },
    );
    await page.goto("/");
    const name = signedIn ? displayName : "Account";
    const button = page.locator(".account-menu > summary");
    const label = button.getByText(name, { exact: true });
    await expect(label).toHaveCount(1);
    // The five window sizes of #797; the last is 760×768 at 125% zoom.
    for (const [width, height] of [
      [1280, 800],
      [1024, 768],
      [1600, 900],
      [760, 768],
      [608, 614],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(label, `at ${width}`).toBeVisible();
      await expect(button).toMatchAriaSnapshot(`- text: ${name}`);
      const box = (await button.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      // It covers neither the VERA name nor the project choice.
      for (const other of [
        page.locator(".vera-brand strong"),
        page.getByLabel("Active project", { exact: true }),
      ]) {
        const next = (await other.boundingBox())!;
        const across =
          Math.min(box.x + box.width, next.x + next.width) -
          Math.max(box.x, next.x);
        const down =
          Math.min(box.y + box.height, next.y + next.height) -
          Math.max(box.y, next.y);
        expect(across > 0 && down > 0, `covered at ${width}`).toBe(false);
      }
    }
    await expect(page.getByText(/Milestone/u)).toHaveCount(0);
    await expect(page.getByText(/credential/iu)).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Transcription queue" }),
    ).toHaveCount(0);
    if (signedIn) {
      await expect(
        page.getByRole("heading", { name: "Choose or create a project" }),
      ).toBeVisible();
    } else {
      await expect(
        page.getByRole("heading", { name: "Sign in to VERA" }),
      ).toBeVisible();
      await expect(
        page.getByText("Sign in to see your projects.", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Sign in", exact: true }),
      ).toBeVisible();
    }
  });

test("onboards a first Cognito desktop user, creates a project, and persists setup", async ({
  page,
}) => {
  const now = "2026-08-24T23:10:00.000Z";
  const userId = "019fbb95-cd76-7920-93fa-e23ba755ee90";
  const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee91";
  await page.addInitScript(
    ({ now, userId, projectId }) => {
      const profile = {
        id: userId,
        externalSubject: "cognito:fixture:first-user",
        canStartProjects: true,
        handle: "first_researcher",
        displayName: "First Researcher",
        preferredLanguage: "en",
        createdAt: now,
        updatedAt: now,
      };
      const readProjects = () =>
        JSON.parse(localStorage.getItem("desktop-first-run-projects") ?? "[]");
      const response = (status: number, value: unknown) => ({
        status,
        body: JSON.stringify(value),
        contentType: "application/json",
      });
      const readSetup = () => ({
        setup: {
          schemaVersion: 1,
          rightsAcknowledged:
            localStorage.getItem("desktop-first-run-rights") === "true",
          privacyAcknowledged: false,
          workerEnabled: false,
          translationConsent: false,
          captionProvider: "disabled",
          mediaProvider: "disabled",
          exportSourceProvider: "disabled",
          speechToTextProvider: "disabled",
          translationProvider: "disabled",
          updatedAt: now,
        },
        activeComponents: [],
      });
      Object.defineProperty(window, "researchVideoDesktop", {
        configurable: true,
        value: {
          async getStatus() {
            return {
              auth: { state: "signed_in", expiresAt: now },
              services: [
                { service: "local_agent", state: "healthy", restartCount: 0 },
                {
                  service: "transcription_worker",
                  state: "stopped",
                  restartCount: 0,
                },
              ],
            };
          },
          async signIn() {
            return { state: "signed_in", expiresAt: now };
          },
          async signOut() {
            return { state: "signed_out" };
          },
          async getSetup() {
            return readSetup();
          },
          async getReadiness() {
            return {
              schemaVersion: 1,
              generatedAt: now,
              components: [
                {
                  component: "cloud_api",
                  state: "ready",
                  reason: "ready",
                  remediation: "none",
                  checkedAt: now,
                },
              ],
              operations: [
                "project_browsing",
                "verified_cached_review",
                "project_logging",
                "transcript_processing",
                "export_processing",
              ].map((operation) => ({
                operation,
                state: "ready",
                blockingComponents: [],
              })),
            };
          },
          async updateSetup(action: {
            action: string;
            acknowledged?: boolean;
          }) {
            if (action.action === "set_rights_acknowledgement") {
              localStorage.setItem(
                "desktop-first-run-rights",
                String(action.acknowledged === true),
              );
            }
            return readSetup();
          },
          async checkRecommendedSetup() {
            return {
              state: "ready_to_setup",
              roots: [
                {
                  target: "output_root",
                  displayName: "Movies exports folder",
                  state: "will_create",
                },
                {
                  target: "cache_root",
                  displayName: "Private transcript cache",
                  state: "will_create",
                },
              ],
              tools: [
                {
                  target: "ffmpeg",
                  displayName: "FFmpeg",
                  state: "detected",
                  version: "8.1.2",
                },
                {
                  target: "ffprobe",
                  displayName: "FFprobe media inspector",
                  state: "detected",
                  version: "8.1.2",
                },
                {
                  target: "yt_dlp",
                  displayName: "Authorized source helper",
                  state: "detected",
                  version: "2026.08.19",
                },
                {
                  target: "whisper_cli",
                  displayName: "whisper.cpp speech engine",
                  state: "detected",
                },
              ],
              model: {
                displayName: "Whisper large-v3-turbo",
                byteSize: 1624555275,
                state: "download_required",
              },
              enables: ["create_transcripts", "export_clips"],
            };
          },
          async applyRecommendedSetup() {
            const plan = await this.checkRecommendedSetup();
            localStorage.setItem("desktop-first-run-local-setup", "true");
            return {
              ...plan,
              state: "completed",
              roots: plan.roots.map(
                (root: {
                  target: string;
                  displayName: string;
                  state: string;
                }) => ({
                  ...root,
                  state: "active",
                }),
              ),
              tools: plan.tools.map(
                (tool: {
                  target: string;
                  displayName: string;
                  state: string;
                  version?: string;
                }) => ({ ...tool, state: "active" }),
              ),
            };
          },
          async chooseSetupTarget() {
            return readSetup();
          },
          async startModelDownload() {
            throw new Error("not configured");
          },
          async cancelModelDownload() {
            throw new Error("not active");
          },
          onModelDownloadProgress() {
            return () => undefined;
          },
          async request(request: {
            method: string;
            path: string;
            body?: string;
          }) {
            if (request.path === "/api/session/profile") {
              return localStorage.getItem("desktop-first-run-registered")
                ? response(200, profile)
                : response(404, {
                    error: {
                      code: "not_found",
                      message: "User is not registered.",
                      retryable: false,
                    },
                  });
            }
            if (
              request.path === "/api/session/register" &&
              request.method === "POST"
            ) {
              localStorage.setItem("desktop-first-run-registered", "true");
              return response(200, profile);
            }
            if (request.path === "/api/projects" && request.method === "GET") {
              return response(200, readProjects());
            }
            if (request.path === "/api/projects" && request.method === "POST") {
              const input = JSON.parse(request.body ?? "{}") as {
                name?: string;
                description?: string;
                kind?: "personal" | "shared";
              };
              const project = {
                id: projectId,
                name: input.name ?? "First project",
                description: input.description ?? "",
                kind: input.kind ?? "shared",
                visibility:
                  input.kind === "personal" ? "private" : "invitation_only",
                version: 1,
                createdAt: now,
                updatedAt: now,
              };
              localStorage.setItem(
                "desktop-first-run-projects",
                JSON.stringify([
                  { ...project, currentUserRole: "owner", memberCount: 1 },
                ]),
              );
              return response(200, project);
            }
            return response(503, {
              error: {
                code: "unavailable",
                message: "Fixture unavailable.",
                retryable: true,
              },
            });
          },
          async uploadTimedTranscript() {
            throw new Error("not configured");
          },
          async getNotificationPreferences() {
            throw new Error("not configured");
          },
          async updateNotificationPreferences() {
            throw new Error("not configured");
          },
          async getNotificationSupport() {
            throw new Error("not configured");
          },
          onNotificationNavigation() {
            return () => undefined;
          },
        },
      });
    },
    { now, userId, projectId },
  );

  await page.goto("/");
  await page.locator("details.account-menu > summary").click();
  await page.locator("details.local-setup-menu > summary").click();
  await expect(page.getByLabel("Account display name")).toBeVisible();
  // No account capability has been returned yet; the create controls are hidden.
  await expect(
    page.getByRole("button", { name: "Create", exact: true }),
  ).toHaveCount(0);

  await page.getByLabel("Account display name").fill("First Researcher");
  await page.getByRole("button", { name: "Create account profile" }).click();
  await expect(page.getByLabel("Account display name")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Create", exact: true }),
  ).toBeDisabled();
  await page.getByLabel("New project name").fill("First research project");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const activeProject = page.getByLabel("Target project", { exact: true });
  await expect(activeProject).toHaveValue(projectId);
  await expect(activeProject).toContainText("First research project");

  await page.locator("[data-acct-btn]").click();
  await page.getByRole("menuitem", { name: /Account and local setup/ }).click();
  await page.locator("details.local-setup-menu > summary").click();
  const rights = page.getByLabel(
    "I will process only sources I am authorized to use.",
  );
  await rights.check();
  await expect(rights).toBeChecked();

  await page.getByRole("button", { name: "Set up this Mac" }).click();
  await expect(
    page.getByText("Ready to set up", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Whisper large-v3-turbo")).toBeVisible();
  await expect(page.getByText("1.5 GiB", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Confirm local setup" }).click();
  await expect(page.getByText("Local setup active")).toBeVisible();
  await expect(page.getByText("Advanced setup")).toBeVisible();

  await page.reload();
  await page.locator("[data-acct-btn]").click();
  await page.getByRole("menuitem", { name: /Account and local setup/ }).click();
  await page.locator("details.local-setup-menu > summary").click();
  await expect(page.getByLabel("Account display name")).toHaveCount(0);
  await expect(
    page.getByLabel("I will process only sources I am authorized to use."),
  ).toBeChecked();
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    projectId,
  );
});

test("desktop direct YouTube admission opens the rebuilt Sources view and retries only the receipt", async ({
  page,
}) => {
  const url = `https://www.youtube.com/watch?v=${liveVideo}`;
  const source = scopedVideo(
    liveProject,
    liveVideo,
    catalogVideo,
    "Desktop admitted video",
  );
  const userId = "019fbb95-cd76-7920-93fa-e23ba755ee36";
  const writes: string[] = [];
  let admitted = false;
  let failFirstDetail = true;
  let detailReads = 0;
  let youtubeDetailReads = 0;
  let workerReads = 0;
  let releaseSource!: () => void;
  let releaseYouTube!: () => void;
  let releaseWorker!: () => void;
  const sourceGate = new Promise<void>((resolve) => {
    releaseSource = resolve;
  });
  const youtubeGate = new Promise<void>((resolve) => {
    releaseYouTube = resolve;
  });
  const workerGate = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  let playerDocuments = 0;
  await page.route("https://www.youtube-nocookie.com/embed/**", (route) => {
    playerDocuments++;
    expect(new URL(route.request().url()).pathname).toBe("/embed/" + liveVideo);
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><body><script>
        document.body.dataset.ready = "false";
        window.addEventListener("message", ({ data, source, origin }) => {
          const message = JSON.parse(data);
          if (message.event === "listening") {
            document.body.dataset.ready = "true";
            source.postMessage(JSON.stringify({event:"onReady",info:{duration:4000}}), origin);
          }
          if (message.event === "command" && message.func === "playVideo") {
            document.body.dataset.played = "true";
            source.postMessage(JSON.stringify({info:{playerState:1}}), origin);
          }
        });
      </script>`,
    });
  });
  const reply = (status: number, value: unknown) => ({
    status,
    body: JSON.stringify(value),
    contentType: "application/json",
  });
  await page.exposeFunction(
    "desktopAdmissionFixture",
    async (request: { method: string; path: string; body?: string }) => {
      const path = request.path.split("?")[0]!;
      const prefix = `/api/projects/${liveProject}`;
      if (path === "/api/session/profile")
        return reply(200, {
          id: userId,
          externalSubject: "cognito:fixture:desktop-admission",
          handle: "desktop_researcher",
          displayName: "Desktop Researcher",
          preferredLanguage: "en",
          createdAt: liveTime,
          updatedAt: liveTime,
        });
      if (path === "/api/projects")
        return reply(200, [
          {
            id: liveProject,
            name: "Desktop admission project",
            description: "",
            kind: "shared",
            visibility: "invitation_only",
            version: 1,
            createdAt: liveTime,
            updatedAt: liveTime,
            currentUserRole: "owner",
            memberCount: 1,
          },
        ]);
      if (path === prefix + "/sources/keyword-hits")
        return reply(
          200,
          sourcesWithoutKeywords(
            liveProject,
            admitted ? [source] : [],
            JSON.parse(request.body ?? "null"),
          ),
        );
      if (request.method === "POST") {
        writes.push(path);
        const body = JSON.parse(request.body ?? "{}");
        if (path === prefix + "/videos/preflight") {
          const { inputs, ...options } = body;
          expect(inputs).toEqual([url]);
          return reply(200, {
            projectId: liveProject,
            options,
            items: [
              {
                input: url,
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
          });
        }
        if (path === prefix + "/transcription-batches") {
          expect(body.inputs).toEqual([url]);
          admitted = true;
          const receipt = fakeBatch(
            liveProject,
            liveBatch,
            liveVideo,
            "transcribing",
          );
          return reply(200, {
            ...receipt,
            batch: {
              ...receipt.batch,
              name: body.name,
              priority: body.priority,
            },
          });
        }
      }
      if (request.method === "GET" && path.startsWith(prefix + "/")) {
        const rows = admitted ? [{ ...source, loggedCounts: [] }] : [];
        if (path === prefix + "/sources/youtube-lookup")
          return reply(
            200,
            youtubeLookupRows(
              new URL(request.path, "http://fixture.invalid"),
              liveProject,
              rows,
            ),
          );
        if (path === prefix + "/sources") return reply(200, rows);
        if (path === prefix + "/sources/snapshot")
          return reply(200, sourceSnapshotRows(rows));
        if (path === prefix + "/source-counts")
          return reply(200, { visible: rows.length, hidden: 0 });
        if (path === prefix + "/sources/" + catalogVideo) {
          detailReads++;
          await sourceGate;
          if (failFirstDetail) {
            failFirstDetail = false;
            return reply(503, {
              error: {
                code: "unavailable",
                message: "Fixture detail temporarily unavailable.",
                retryable: true,
              },
            });
          }
          return reply(200, source);
        }
        if (path === prefix + "/sources/" + catalogVideo + "/youtube-details") {
          youtubeDetailReads++;
          await youtubeGate;
          return reply(200, {
            sourceId: catalogVideo,
            title: "Desktop admitted video",
            reason: null,
            moments: [],
            url,
          });
        }
        if (path.includes("/transcripts/clip-evidence/")) {
          workerReads++;
          await workerGate;
          return reply(404, {});
        }
        if (path.endsWith("/item-count")) return reply(200, { total: 0 });
        if (path.endsWith("/worklist"))
          return reply(200, { items: [], total: 0 });
        if (path.endsWith("/review-inbox")) return reply(200, { items: [] });
        if (path.endsWith("/transcription-batches"))
          return reply(200, { batches: [] });
        if (
          path.endsWith("/items") ||
          path.endsWith("/items/snapshot") ||
          path.endsWith("/videos")
        )
          return reply(200, []);
      }
      return reply(404, {
        error: {
          code: "not_found",
          message: "Fixture endpoint unavailable.",
          retryable: false,
        },
      });
    },
  );
  // Install the bridge before main.tsx selects its entrypoint.
  await page.addInitScript(
    ({ now, userId, projectId }) => {
      if (window.location.origin !== "null")
        localStorage.setItem(`vera:recent-project:${userId}`, projectId);
      const fixture = window as unknown as {
        desktopAdmissionFixture(request: unknown): Promise<unknown>;
      };
      Object.defineProperty(window, "researchVideoDesktop", {
        configurable: true,
        value: {
          async getStatus() {
            return {
              auth: { state: "signed_in", expiresAt: now },
              services: [],
            };
          },
          async getSetup() {
            return {
              setup: {
                schemaVersion: 1,
                rightsAcknowledged: true,
                privacyAcknowledged: false,
                workerEnabled: false,
                translationConsent: false,
                captionProvider: "disabled",
                mediaProvider: "disabled",
                exportSourceProvider: "disabled",
                speechToTextProvider: "disabled",
                translationProvider: "disabled",
                updatedAt: now,
              },
              activeComponents: [],
            };
          },
          async getReadiness() {
            return {
              schemaVersion: 1,
              generatedAt: now,
              components: [],
              operations: [],
            };
          },
          onModelDownloadProgress() {
            return () => undefined;
          },
          onNotificationNavigation() {
            return () => undefined;
          },
          async getNotificationSupport() {
            throw new Error("fixture unavailable");
          },
          async request(request: unknown) {
            return fixture.desktopAdmissionFixture(request);
          },
        },
      });
    },
    { now: liveTime, userId, projectId: liveProject },
  );
  await page.goto("/");
  await expect(page.locator(".workbench-ingest")).toHaveCount(0);
  await expect(page.locator(".source-ingest-panel")).toHaveCount(0);
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    liveProject,
  );
  const projectTools = page.getByRole("navigation", { name: "Project tools" });
  await expect(
    projectTools.getByRole("button", { name: "Project Settings", exact: true }),
  ).toBeVisible();
  await expect(
    projectTools.getByRole("button", {
      name: "Review",
      exact: true,
      includeHidden: true,
    }),
  ).toHaveCount(0);
  await expect(page.locator('[aria-label="Source navigation"]')).toHaveCount(0);
  await expect(
    page.locator(".review-layout, .layout-controls, .workspace-resizer"),
  ).toHaveCount(0);
  const selected = page.locator('[data-restab="sources"]');
  await expect(selected).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const direct = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await direct.getByLabel("Link", { exact: true }).fill(url);
  await direct.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(direct).toHaveCount(0);
  await page.locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`).click();
  try {
    await expect.poll(() => detailReads).toBeGreaterThan(0);
    await expect.poll(() => youtubeDetailReads).toBeGreaterThan(0);
    await expect.poll(() => workerReads).toBeGreaterThan(0);
    await expect(
      page.getByLabel("YouTube source view", { exact: true }),
    ).toBeVisible();
    const player = page.frameLocator('iframe[title="YouTube video player"]');
    await expect(player.locator("body")).toHaveAttribute("data-ready", "true");
    await page
      .getByRole("complementary", { name: "Player" })
      .getByRole("button", { name: "Play", exact: true })
      .click();
    await expect(player.locator("body")).toHaveAttribute("data-played", "true");
    expect(writes).toEqual([
      `/api/projects/${liveProject}/transcription-batches`,
    ]);
    expect(playerDocuments).toBe(1);
    await expect(selected).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".review-layout")).toHaveCount(0);
    releaseSource();
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect.poll(() => detailReads).toBeGreaterThanOrEqual(2);
    releaseYouTube();
    releaseWorker();
    await expect(page.locator('[data-f="back"]')).toBeVisible();
    await expect(player.locator("body")).toHaveAttribute("data-played", "true");
    expect(playerDocuments).toBe(1);
    expect(writes).toEqual([
      `/api/projects/${liveProject}/transcription-batches`,
    ]);
  } finally {
    releaseSource();
    releaseYouTube();
    releaseWorker();
  }
  await page
    .getByRole("region", { name: "Source workspace" })
    .locator('[data-f="back"]')
    .click();
  await expect(
    page.getByRole("button", { name: "+ Add source", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Desktop admitted video", { exact: true }),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add a source", exact: true });
  await add.getByLabel("Link", { exact: true }).fill(url);
  await add.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(add).toHaveCount(0);
  await page.locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`).click();
  await expect(
    page.getByLabel("YouTube source view", { exact: true }),
  ).toBeVisible();
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".review-layout")).toHaveCount(0);
  expect(writes).toHaveLength(1);
});

test("desktop YouTube search and bulk admission stay embedded in Sources and preserve the queue", async ({
  page,
}) => {
  const canonicalUrl = `https://www.youtube.com/watch?v=${liveVideo}`;
  const writes: string[] = [];
  let batchReceipt: ReturnType<typeof fakeBatch> | undefined;
  const prefix = `/api/projects/${liveProject}`;
  await installDesktopWorkspaceBridge(page, {
    async request(request) {
      const path = new URL(request.path, "http://fixture.invalid").pathname;
      if (path === "/api/session/profile")
        return desktopFixtureReply(200, {
          id: desktopUserId,
          externalSubject: "cognito:fixture:desktop-search",
          handle: "desktop_searcher",
          displayName: "Desktop Searcher",
          preferredLanguage: "en",
          createdAt: liveTime,
          updatedAt: liveTime,
        });
      if (path === "/api/projects")
        return desktopFixtureReply(200, desktopProjectRows([liveProject]));
      const catalog = desktopCatalogRead(
        request,
        liveProject,
        [],
        [],
        batchReceipt ? [batchReceipt.batch] : [],
      );
      if (catalog) return catalog;
      if (path === `${prefix}/source-capabilities`)
        return desktopFixtureReply(200, {
          providers: ["youtube", "tiktok", "instagram", "facebook"].map(
            (provider) => ({
              provider,
              operations: [
                {
                  operation: "search",
                  state: provider === "youtube" ? "available" : "unsupported",
                  configured: provider === "youtube",
                },
                {
                  operation: "embed-preview",
                  state: "unavailable",
                  configured: false,
                },
              ],
            }),
          ),
        });
      if (path === `${prefix}/source-search` && request.method === "POST") {
        writes.push("search");
        expect(JSON.parse(request.body ?? "{}").query).toBe("synthetic query");
        return desktopFixtureReply(200, {
          outcomes: [
            {
              provider: "youtube",
              state: "success",
              candidates: [
                {
                  sourceIdentity: {
                    schemaVersion: 1,
                    provider: "youtube",
                    providerMediaId: liveVideo,
                    canonicalUrl,
                  },
                  title: "Synthetic desktop search candidate",
                  availability: "available",
                  provenance: { provider: "youtube", resultPosition: 0 },
                },
              ],
            },
          ],
        });
      }
      if (path === `${prefix}/videos/preflight` && request.method === "POST") {
        writes.push("preflight");
        const { inputs, ...options } = JSON.parse(request.body ?? "{}");
        expect(inputs).toEqual([canonicalUrl]);
        return desktopFixtureReply(200, {
          projectId: liveProject,
          options,
          items: [
            {
              input: canonicalUrl,
              inputIndex: 0,
              status: "ready",
              processingNeed: "transcription",
              title: "Desktop search candidate",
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
        });
      }
      if (
        path === `${prefix}/transcription-batches` &&
        request.method === "POST"
      ) {
        writes.push("create");
        const body = JSON.parse(request.body ?? "{}");
        expect(body.inputs).toEqual([canonicalUrl]);
        const receipt = fakeBatch(
          liveProject,
          liveBatch,
          liveVideo,
          "transcribing",
        );
        batchReceipt = {
          ...receipt,
          batch: { ...receipt.batch, name: body.name },
        };
        return desktopFixtureReply(200, batchReceipt);
      }
      return desktopFixtureReply(404, {
        error: {
          code: "not_found",
          message: "Desktop search fixture endpoint unavailable.",
          retryable: false,
        },
      });
    },
  });

  const sourcesTab = page.locator('[data-restab="sources"]');
  await expect(sourcesTab).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".workbench-ingest")).toHaveCount(0);
  await expect(page.locator(".source-ingest-panel")).toHaveCount(0);
  const queue = page.locator(".batch-workspace");
  await expect(queue).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Transcription queue" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  const link = dialog.getByLabel("Link", { exact: true });
  await link.fill("synthetic query");
  await link.press("Enter");
  await expect(
    dialog.getByRole("searchbox", { name: "Search YouTube", exact: true }),
  ).toHaveValue("synthetic query");
  await expect(
    dialog.getByText("Synthetic desktop search candidate"),
  ).toBeVisible();
  await dialog
    .getByRole("checkbox", { name: "Pick Synthetic desktop search candidate" })
    .check();
  await dialog.getByRole("button", { name: "Continue with 1 video" }).click();
  const bulk = page.getByRole("dialog", { name: "Check and add", exact: true });
  await bulk.getByLabel("Name for this group").fill("Desktop search batch");
  const create = bulk.getByRole("button", { name: "Add 1 video", exact: true });
  await expect(create).toBeEnabled();
  expect(writes).toEqual(["search", "preflight"]);
  await create.click();
  await expect(bulk).toHaveCount(0);
  await expect(sourcesTab).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByLabel("YouTube source view", { exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".review-layout")).toHaveCount(0);
  await expect(queue).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Transcription queue" }),
  ).toBeVisible();
  expect(writes).toEqual(["search", "preflight", "create"]);
});

test("desktop staged file picker commits only the selected receipt and opens its local source", async ({
  page,
}) => {
  const localSource = LibrarySourceSchema.parse({
    id: catalogVideo,
    projectId: liveProject,
    kind: "local_video",
    version: 1,
    bibliography: {
      title: { value: "Synthetic local video", state: "confirmed" },
    },
    details: {
      localFile: {
        sha256: "a".repeat(64),
        byteSize: 100,
        format: "mp4",
      },
      width: 640,
      height: 360,
      durationMs: 4_000,
    },
  });
  const originalPath = `/api/projects/${liveProject}/local-files/${catalogVideo}/original`;
  const syntheticMedia = await readFile(
    new URL("../fixtures/media/synthetic-4s.mp4", import.meta.url),
  );
  await page.route(
    (url) => url.pathname === originalPath,
    (route) =>
      route.fulfill({ contentType: "video/mp4", body: syntheticMedia }),
  );
  const picks: { projectId: string }[] = [];
  const commits: { projectId: string; token: string }[] = [];
  const discards: { projectId: string; token: string }[] = [];
  let savedSource: LibrarySource | undefined;
  await installDesktopWorkspaceBridge(page, {
    async request(request) {
      const path = new URL(request.path, "http://fixture.invalid").pathname;
      if (path === "/api/session/profile")
        return desktopFixtureReply(200, {
          id: desktopUserId,
          externalSubject: "cognito:fixture:desktop-file",
          handle: "desktop_file_user",
          displayName: "Desktop File User",
          preferredLanguage: "en",
          createdAt: liveTime,
          updatedAt: liveTime,
        });
      if (path === "/api/projects")
        return desktopFixtureReply(200, desktopProjectRows([liveProject]));
      const catalog = desktopCatalogRead(
        request,
        liveProject,
        savedSource ? [savedSource] : [],
      );
      if (catalog) return catalog;
      if (request.target === "local" && path.endsWith("/availability"))
        return desktopFixtureReply(200, { status: "available" });
      if (path.endsWith("/transcript"))
        return desktopFixtureReply(200, { transcript: null });
      return desktopFixtureReply(404, {
        error: {
          code: "not_found",
          message: "Desktop file fixture endpoint unavailable.",
          retryable: false,
        },
      });
    },
    async chooseLocalFile(input) {
      expect(input).toEqual({ projectId: liveProject, sourceId: catalogVideo });
      return localSource;
    },
    async pickLocalFile(input) {
      picks.push(input);
      return { token: liveItem, name: "synthetic-4s.mp4" };
    },
    async commitLocalFile(input) {
      commits.push(input);
      savedSource = localSource;
      return localSource;
    },
    async discardLocalFile(input) {
      discards.push(input);
    },
  });

  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await dialog.getByRole("tab", { name: "File", exact: true }).click();
  const panel = dialog.getByRole("group", {
    name: "Choose a file on this Mac",
    exact: true,
  });
  await expect(panel).toBeVisible();
  const pick = panel.getByRole("button", { name: "File from this Mac" });
  await pick.click();
  await expect(panel.getByText("Selected: synthetic-4s.mp4")).toBeVisible();
  expect(picks).toEqual([{ projectId: liveProject }]);
  expect(commits).toEqual([]);
  await dialog
    .getByRole("button", { name: "Add by reference", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await expect(workspace).toHaveCount(0);
  await page.locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`).click();
  await expect(
    workspace.getByRole("heading", { name: "Synthetic local video" }),
  ).toBeVisible();
  const original = workspace.getByLabel("Original video", { exact: true });
  await expect(original).toHaveAttribute("src", originalPath);
  await expect
    .poll(() =>
      original.evaluate((element: HTMLVideoElement) => element.readyState),
    )
    .toBeGreaterThan(0);
  await original.evaluate(async (element: HTMLVideoElement) => {
    await element.play();
  });
  await expect
    .poll(() =>
      original.evaluate((element: HTMLVideoElement) => element.currentTime),
    )
    .toBeGreaterThan(0);
  await original.evaluate((element: HTMLVideoElement) => element.pause());
  expect(commits).toEqual([{ projectId: liveProject, token: liveItem }]);
  expect(discards).toEqual([]);
  await expect(page.locator(".review-layout")).toHaveCount(0);
});

test("desktop typed offline add saves its quote and opens the rebuilt source workspace", async ({
  page,
}) => {
  let offlineSource: LibrarySource | undefined;
  let offlineQuote: LibraryItem | undefined;
  const writes: string[] = [];
  const prefix = `/api/projects/${liveProject}`;
  await installDesktopWorkspaceBridge(page, {
    async request(request) {
      const path = new URL(request.path, "http://fixture.invalid").pathname;
      if (path === "/api/session/profile")
        return desktopFixtureReply(200, {
          id: desktopUserId,
          externalSubject: "cognito:fixture:desktop-offline",
          handle: "desktop_offline_user",
          displayName: "Desktop Offline User",
          preferredLanguage: "en",
          createdAt: liveTime,
          updatedAt: liveTime,
        });
      if (path === "/api/projects")
        return desktopFixtureReply(200, desktopProjectRows([liveProject]));
      if (path === `${prefix}/sources` && request.method === "POST") {
        writes.push("source");
        const body = JSON.parse(request.body ?? "{}");
        offlineSource = LibrarySourceSchema.parse({
          id: catalogVideo,
          projectId: liveProject,
          kind: "offline",
          version: 1,
          bibliography: body.bibliography,
          details: body.details,
        });
        return desktopFixtureReply(201, offlineSource);
      }
      if (path === `${prefix}/items` && request.method === "POST") {
        writes.push("quote");
        const body = JSON.parse(request.body ?? "{}");
        offlineQuote = LibraryItemSchema.parse({
          id: liveItem,
          projectId: liveProject,
          sourceId: body.sourceId,
          kind: "quote",
          content: body.content,
          topics: body.topics,
          notes: body.notes,
          createdBy: desktopUserId,
          version: 1,
          createdAt: liveTime,
          updatedAt: liveTime,
        });
        return desktopFixtureReply(201, offlineQuote);
      }
      const catalog = desktopCatalogRead(
        request,
        liveProject,
        offlineSource ? [offlineSource] : [],
        offlineQuote ? [offlineQuote] : [],
      );
      if (catalog) return catalog;
      return desktopFixtureReply(404, {
        error: {
          code: "not_found",
          message: "Desktop offline fixture endpoint unavailable.",
          retryable: false,
        },
      });
    },
  });

  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
  await dialog
    .getByLabel("Article title · required")
    .fill("Desktop offline source");
  await dialog
    .getByLabel("Quote · required")
    .fill("A synthetic offline quotation.");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await expect(workspace).toHaveCount(0);
  await page.locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`).click();
  await expect(
    workspace.getByRole("heading", { name: "Desktop offline source" }),
  ).toBeVisible();
  await expect(
    workspace.getByText("A synthetic offline quotation."),
  ).toBeVisible();
  await expect(
    page.getByLabel("YouTube source view", { exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".review-layout")).toHaveCount(0);
  expect(writes).toEqual(["source", "quote"]);
});

test("735 desktop General keeps the project open when refreshing its description fails", async ({
  page,
}) => {
  const [initial] = desktopProjectRows([liveProject]);
  const project = { ...initial, description: "Last saved outline" };
  const source = scopedVideo(
    liveProject,
    liveVideo,
    catalogVideo,
    "Synthetic source in the open project",
  );
  let offline = false;
  let refreshFailed = false;
  let current = project;
  await installDesktopWorkspaceBridge(page, {
    request(request) {
      if (request.path === "/api/session/profile")
        return desktopFixtureReply(200, {
          id: desktopUserId,
          externalSubject: "cognito:fixture:desktop-description",
          handle: "desktop_description",
          displayName: "Desktop Description Fixture",
          preferredLanguage: "en",
          createdAt: liveTime,
          updatedAt: liveTime,
        });
      if (request.path === "/api/projects") {
        if (offline) {
          refreshFailed = true;
          return desktopFixtureReply(503, {});
        }
        return desktopFixtureReply(200, [current]);
      }
      return (
        desktopCatalogRead(request, liveProject, [source]) ??
        desktopFixtureReply(404, {})
      );
    },
  });

  const sourceRow = page.getByText("Synthetic source in the open project", {
    exact: true,
  });
  await expect(sourceRow).toBeVisible();
  const gear = page.locator("[data-gear]");
  const settings = page.locator("#tl-settings");
  const general = settings.locator('[data-set-nav="general"]');
  const description = settings.getByLabel("Description", { exact: true });
  offline = true;
  await gear.click();
  await general.click();
  await expect.poll(() => refreshFailed).toBe(true);
  await expect(description).toHaveValue(project.description);
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    liveProject,
  );
  await expect(sourceRow).toBeVisible();

  offline = false;
  current = { ...project, description: "New saved outline", version: 2 };
  await gear.click();
  await general.click();
  await expect(description).toHaveValue(current.description);
});

test("desktop late YouTube detail cannot navigate after the selected project changes", async ({
  page,
}) => {
  const url = `https://www.youtube.com/watch?v=${liveVideo}`;
  const source = scopedVideo(
    liveProject,
    liveVideo,
    catalogVideo,
    "Late desktop source",
  );
  const prefix = `/api/projects/${liveProject}`;
  const writes: string[] = [];
  let batchReceipt: ReturnType<typeof fakeBatch> | undefined;
  let detailStarted = false;
  let detailSettled = false;
  let releaseDetail!: () => void;
  const detailGate = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  await installDesktopWorkspaceBridge(
    page,
    {
      async request(request) {
        const path = new URL(request.path, "http://fixture.invalid").pathname;
        if (path === "/api/session/profile")
          return desktopFixtureReply(200, {
            id: desktopUserId,
            externalSubject: "cognito:fixture:desktop-stale",
            handle: "desktop_stale_user",
            displayName: "Desktop Stale User",
            preferredLanguage: "en",
            createdAt: liveTime,
            updatedAt: liveTime,
          });
        if (path === "/api/projects")
          return desktopFixtureReply(
            200,
            desktopProjectRows([liveProject, secondProject]),
          );
        if (
          request.method === "GET" &&
          path === `${prefix}/sources/${catalogVideo}`
        ) {
          detailStarted = true;
          await detailGate;
          detailSettled = true;
          return desktopFixtureReply(200, source);
        }
        if (path === `${prefix}/sources/${catalogVideo}/youtube-details`)
          return desktopFixtureReply(200, {
            sourceId: catalogVideo,
            title: "Desktop stale fixture",
            reason: null,
            moments: [],
            url,
          });
        const catalog =
          desktopCatalogRead(
            request,
            liveProject,
            batchReceipt ? [source] : [],
            [],
            batchReceipt ? [batchReceipt.batch] : [],
          ) ?? desktopCatalogRead(request, secondProject, [], []);
        if (catalog) return catalog;
        if (
          path === `${prefix}/videos/preflight` &&
          request.method === "POST"
        ) {
          writes.push("preflight");
          const { inputs, ...options } = JSON.parse(request.body ?? "{}");
          expect(inputs).toEqual([url]);
          return desktopFixtureReply(200, {
            projectId: liveProject,
            options,
            items: [
              {
                input: url,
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
          });
        }
        if (
          path === `${prefix}/transcription-batches` &&
          request.method === "POST"
        ) {
          writes.push("create");
          const body = JSON.parse(request.body ?? "{}");
          const receipt = fakeBatch(
            liveProject,
            liveBatch,
            liveVideo,
            "transcribing",
          );
          batchReceipt = {
            ...receipt,
            batch: {
              ...receipt.batch,
              name: body.name,
              priority: body.priority,
            },
          };
          return desktopFixtureReply(200, batchReceipt);
        }
        return desktopFixtureReply(404, {
          error: {
            code: "not_found",
            message: "Desktop stale fixture endpoint unavailable.",
            retryable: false,
          },
        });
      },
    },
    [liveProject, secondProject],
  );

  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const direct = page.getByRole("dialog", {
    name: "Add a source",
    exact: true,
  });
  await direct.getByLabel("Link", { exact: true }).fill(url);
  await direct.getByRole("button", { name: "Add source", exact: true }).click();
  await expect(direct).toHaveCount(0);
  // Opening the new row starts the detail read that finishes late.
  await page.locator(`[data-srow="${catalogVideo}"] [data-f="stitle"]`).click();
  await expect.poll(() => detailStarted).toBe(true);
  const projectPicker = page.getByLabel("Target project", { exact: true });
  await projectPicker.selectOption(secondProject, { force: true });
  await expect(projectPicker).toHaveValue(secondProject);
  await expect(direct).toHaveCount(0);
  releaseDetail();
  await expect.poll(() => detailSettled).toBe(true);
  await expect(
    page.getByLabel("YouTube source view", { exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".review-layout")).toHaveCount(0);
  await expect(page.locator(".research-bulk-overlay")).toHaveCount(0);
  await expect(page.locator('[data-restab="sources"]')).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(writes).toEqual(["create"]);
});

test("rebuilt desktop player waits for readiness and plays from a transcript word", async ({
  page,
}) => {
  await page.route("https://www.youtube-nocookie.com/embed/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><body><script>
        document.body.dataset.listens = "0";
        document.body.dataset.ready = "false";
        window.__receivedPlayerCommands = [];
        window.addEventListener("message", ({ data, source, origin }) => {
          const message = JSON.parse(data);
          if (message.event === "listening") {
            const attempts = Number(document.body.dataset.listens) + 1;
            document.body.dataset.listens = String(attempts);
            if (attempts === 2) {
              document.body.dataset.ready = "true";
              source.postMessage(JSON.stringify({ event: "onReady" }), origin);
            }
          }
          if (message.event === "command") {
            if (document.body.dataset.ready !== "true") {
              document.body.dataset.earlyCommand = message.func;
            }
            window.__receivedPlayerCommands.push(message);
            if (message.func === "playVideo") {
              source.postMessage(
                JSON.stringify({ info: { playerState: 1 } }),
                origin,
              );
            }
          }
        });
      </script>`,
    }),
  );
  await scopedVideoRows(page, [
    scopedVideo(liveProject, liveVideo, catalogVideo, "Desktop fixture video"),
  ]);
  const fixture = normalizeTranscriptFixture(englishFixture);
  await page.route(
    `**/api/projects/${liveProject}/transcripts/clip-evidence/${liveVideo}*`,
    (route) =>
      route.fulfill({
        json: {
          transcriptVersionId: liveVersion,
          preferredLanguage: "en",
          english: fixture,
          original: fixture,
        },
      }),
  );
  await connectFakeProject(page);
  await page.evaluate(() => {
    Object.assign(window, {
      researchVideoDesktop: {
        async request(input: {
          target: "cloud" | "local";
          path: string;
          method: string;
        }) {
          const response = await fetch(
            (input.target === "cloud" ? "/cloud-api" : "/local-agent") +
              input.path,
            { method: input.method },
          );
          return {
            status: response.status,
            body: await response.text(),
            contentType:
              response.headers.get("content-type") ?? "application/json",
          };
        },
      },
    });
  });
  await page
    .getByRole("button", { name: "Desktop fixture video", exact: true })
    .click();

  const player = page.frameLocator('iframe[title="YouTube video player"]');
  await expect(
    page
      .getByRole("complementary", { name: "Player" })
      .getByRole("button", { name: "Play", exact: true }),
  ).toBeEnabled();
  await expect(player.locator("body")).toHaveAttribute("data-ready", "true");
  await expect(player.locator("body")).not.toHaveAttribute(
    "data-early-command",
    /./u,
  );
  const text = page
    .getByRole("region", { name: "Transcript", exact: true })
    .getByRole("document", { name: /^Transcript\./ });
  await clickTranscriptWord(page, text, "any");
  await expect
    .poll(() =>
      player.locator("body").evaluate((body) => {
        const commands = Reflect.get(
          body.ownerDocument.defaultView!,
          "__receivedPlayerCommands",
        ) as Array<{ func?: string; args?: unknown[] }> | undefined;
        return commands?.filter((command) =>
          ["seekTo", "playVideo"].includes(command.func ?? ""),
        );
      }),
    )
    .toEqual([
      { event: "command", func: "seekTo", args: [2.2, true] },
      { event: "command", func: "playVideo", args: [] },
    ]);
});

test("rebuilt YouTube bulk preflight identifies a non-YouTube URL without replacing the workspace", async ({
  page,
}) => {
  const input = "https://example.com/video";
  const rows = [
    scopedVideo(liveProject, liveVideo, catalogVideo, "Existing source"),
  ];
  let creates = 0;
  await scopedVideoRows(page, rows);
  await page.route(
    `**/api/projects/${liveProject}/videos/preflight`,
    (route) => {
      const { inputs, ...options } = route.request().postDataJSON();
      expect(inputs).toEqual([input]);
      return route.fulfill({
        json: {
          projectId: liveProject,
          options,
          items: [
            {
              inputIndex: 0,
              input,
              status: "unsupported",
              processingNeed: "none",
            },
          ],
          summary: {
            total: 1,
            ready: 0,
            existingTranscripts: 0,
            duplicates: 0,
            unsupported: 1,
            metadataFailed: 0,
          },
        },
      });
    },
  );
  await page.route(
    `**/api/projects/${liveProject}/transcription-batches`,
    (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      creates++;
      return route.fulfill({ status: 400, json: {} });
    },
  );
  await connectFakeProject(page);
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Add a source", exact: true })
    .getByRole("button", { name: "Bulk add", exact: true })
    .click();
  const bulk = page.getByRole("dialog", {
    name: "Add a source — Bulk add",
    exact: true,
  });
  await bulk.getByLabel("YouTube URLs or video IDs, one per line").fill(input);
  await expect(
    bulk.getByRole("button", { name: "Create batch" }),
  ).toBeDisabled();
  await bulk.getByRole("button", { name: "Preflight 1" }).click();
  await expect(bulk.getByRole("status")).toContainText("1 blocked");
  await expect(bulk.getByRole("row").filter({ hasText: input })).toContainText(
    "unsupported",
  );
  await bulk.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(bulk).toHaveCount(0);
  await expect(page.locator(`[data-srow="${catalogVideo}"]`)).toContainText(
    "Existing source",
  );
  await expect(
    page.getByRole("region", { name: "Source workspace" }),
  ).toHaveCount(0);
  expect(creates).toBe(0);
});

// #566
test("timed auto-caption fixture seeks exact starts and retains derived-end selection through queue and export", async ({
  page,
}) => {
  const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
  const now = "2026-08-01T12:00:00.000Z";
  let loggedSelection: Record<string, unknown> | undefined;
  let exportedSelection: Record<string, unknown> | undefined;
  let loggedExportRequests = 0;
  await page.route("**/cloud-api/api/projects**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/cloud-api/api/projects") {
      return route.fulfill({
        json: [
          {
            id: projectId,
            name: "Caption evidence",
            description: "",
            kind: "shared",
            visibility: "invitation_only",
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
    }
    if (
      path === `/cloud-api/api/projects/${projectId}/clips` &&
      route.request().method() === "POST"
    ) {
      const body = CreateClipCandidateRequestSchema.parse(
        route.request().postDataJSON(),
      );
      expect(body.languageEvidence).toMatchObject({
        schemaVersion: 2,
        native: {
          role: "native",
          language: "en",
          trackId: captionFixture.track.id,
          trackVersion: 1,
        },
        english: {
          role: "english",
          language: "en",
          trackId: captionFixture.track.id,
          trackVersion: 1,
        },
      });
      expect(body.languageEvidence?.english.text).toContain(
        "closely now please",
      );
      loggedSelection = body.selection;
      return route.fulfill({
        status: 201,
        json: {
          id: "019fbb95-cd76-7920-93fa-e23ba755ee42",
          projectId,
          catalogVideoId: "019fbb95-cd76-7920-93fa-e23ba755ee43",
          video: body.video,
          selection: body.selection,
          languageEvidence: body.languageEvidence,
          notes: body.notes,
          tags: body.tags,
          researchStatus: "candidate",
          exportStatus: "not_requested",
          createdBy: "019fbb95-cd76-7920-93fa-e23ba755ee36",
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    if (path.endsWith("/exports") && route.request().method() === "POST") {
      loggedExportRequests += 1;
      const body = CreateClipExportRequestSchema.parse(
        route.request().postDataJSON(),
      );
      return route.fulfill({
        status: 201,
        json: {
          id: "019fbb95-cd76-7920-93fa-e23ba755ee44",
          jobId: "019fbb95-cd76-7920-93fa-e23ba755ee45",
          mode: "logged",
          projectId,
          clipId: "019fbb95-cd76-7920-93fa-e23ba755ee42",
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "YouTube IFrame API demo",
          },
          selection: loggedSelection,
          sourceLanguageClass: body.sourceLanguageClass,
          sourceRights: body.sourceRights,
          preset: body.preset,
          state: "queued",
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    if (path.endsWith("/transcription-batches"))
      return route.fulfill({ json: { batches: [] } });
    if (path.endsWith("/review-inbox"))
      return route.fulfill({ json: { items: [] } });
    if (path.endsWith("/clips")) return route.fulfill({ json: [] });
    if (path.endsWith("/clip-tags")) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: { error: "not found" } });
  });
  await page.route("**/local-agent/api/exports", async (route) => {
    const body = CreateExportOnlyRequestSchema.parse(
      route.request().postDataJSON(),
    );
    exportedSelection = body.selection;
    return route.fulfill({
      status: 201,
      json: {
        id: "019fbb95-cd76-7920-93fa-e23ba755ee46",
        jobId: "019fbb95-cd76-7920-93fa-e23ba755ee47",
        mode: "export_only",
        video: body.video,
        selection: body.selection,
        sourceLanguageClass: body.sourceLanguageClass,
        sourceRights: body.sourceRights,
        preset: body.preset,
        state: "queued",
        createdAt: now,
        updatedAt: now,
      },
    });
  });
  await page.goto("/?fixture=auto-word-timed");
  await page.getByRole("button", { name: "Load video" }).click();
  await expect(
    page.getByText("Exact caption word starts · derived ends (estimates)"),
  ).toBeVisible();
  await expect(page.getByText(/Timed auto-caption test fixture/)).toBeVisible();
  await expect(page.getByRole("button", { name: "closely" })).toHaveAttribute(
    "title",
    "Exact caption word start 11.840s; derived end (estimate) 12.030s",
  );
  await waitForHostedPlayer(page);
  await page.getByRole("button", { name: "closely" }).click();
  await expect(
    page.getByText(/Exact caption start requested 11.840s/),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "__lastSeekSeconds")))
    .toBe(11.84);

  await page.evaluate(() => {
    const words = Array.from(
      document.querySelectorAll<HTMLElement>("[data-transcript-token-id]"),
    );
    const anchor = words.find((word) => word.textContent === "closely");
    const focus = words.find((word) => word.textContent === "please");
    if (!anchor?.firstChild || !focus?.firstChild || !focus.textContent)
      throw new Error("Missing timed-caption words");
    const range = document.createRange();
    range.setStart(anchor.firstChild, 0);
    range.setEnd(focus.firstChild, focus.textContent.length);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    focus.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  const panel = page.getByLabel("Clip selection");
  await expect(panel).toContainText("closely now please");
  await expect(panel).toContainText(
    "Exact caption start · derived end (estimate)",
  );
  await expect(panel).toContainText("Transcript selection: 11.840s–13.100s");
  await expect(page.getByLabel("Export start (seconds)")).toHaveValue("11.840");
  await expect(page.getByLabel("Export end (seconds)")).toHaveValue("13.100");
  const rangeLoads = () =>
    page.evaluate(
      () =>
        (Reflect.get(window, "__loadVideoByIdCalls") ?? []) as Array<{
          videoId: string;
          startSeconds: number;
          endSeconds: number;
        }>,
    );
  const expectRangeLoadCount = async (count: number) =>
    expect.poll(async () => (await rangeLoads()).length).toBe(count);

  await page.getByRole("button", { name: "Loop preview" }).click();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "__lastSeekSeconds")))
    .toBe(11.84);
  await expectRangeLoadCount(1);
  expect((await rangeLoads()).at(-1)).toEqual({
    videoId: "M7lc1UVf-VE",
    startSeconds: 11.84,
    endSeconds: 13.1,
  });
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.getByRole("button", { name: "now" }).click();
  await expectRangeLoadCount(2);
  expect((await rangeLoads()).at(-1)).toEqual({
    videoId: "M7lc1UVf-VE",
    startSeconds: 12.03,
    endSeconds: 13.1,
  });
  await page.evaluate(() => {
    const triggerEnded = Reflect.get(window, "__triggerYouTubeEnded");
    if (typeof triggerEnded !== "function")
      throw new Error("Missing YouTube ended event mock.");
    triggerEnded();
  });
  await expectRangeLoadCount(3);
  expect((await rangeLoads()).at(-1)).toEqual({
    videoId: "M7lc1UVf-VE",
    startSeconds: 11.84,
    endSeconds: 13.1,
  });
  await page.getByRole("button", { name: "Add 0.5s handles" }).click();
  await expect(page.getByLabel("Export start (seconds)")).toHaveValue("11.340");
  await expect(page.getByLabel("Export end (seconds)")).toHaveValue("13.600");
  await expectRangeLoadCount(4);
  expect((await rangeLoads()).at(-1)).toEqual({
    videoId: "M7lc1UVf-VE",
    startSeconds: 11.34,
    endSeconds: 13.6,
  });
  await page.getByRole("button", { name: "Stop preview" }).click();
  await page
    .getByLabel("Development session credential")
    .fill("Bearer 019fbb95-cd76-7920-93fa-e23ba755ee36|fixture:web");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByLabel("Logging project")).toHaveValue(projectId);
  await page.getByRole("button", { name: "Queue / log only" }).click();
  await expect(panel).toContainText(
    "Logged to Caption evidence. No export was requested.",
  );
  expect(loggedSelection).toMatchObject({
    transcriptStartMs: 11_840,
    transcriptEndMs: 13_100,
    exportStartMs: 11_340,
    exportEndMs: 13_600,
    timingPrecision: "estimated",
    endTiming: "derived",
  });
  await page
    .getByLabel(
      /I confirm I am authorized to process this exact YouTube source/,
    )
    .check();
  await page.getByRole("button", { name: "Export + log" }).click();
  await expect(panel).toContainText("queued an export");
  expect(loggedExportRequests).toBe(1);
  await page.getByRole("button", { name: "Export only" }).click();
  await expect(panel).toContainText("Queued a local export-only job");
  expect(exportedSelection).toEqual(loggedSelection);
});

// #566
test("maps transcript text selection to stable source and export bounds", async ({
  page,
}) => {
  const now = "2026-08-01T12:00:00.000Z";
  const existingProjectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
  const createdProjectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
  let clipPostCount = 0;
  let loggedExportPostCount = 0;
  let exportOnlyPostCount = 0;
  let loggedClip: Record<string, unknown> | undefined;
  await page.route("**/cloud-api/api/projects**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/cloud-api/api/projects") {
      return route.fulfill({
        json:
          request.method() === "POST"
            ? {
                id: createdProjectId,
                name: "New essay",
                description: "Created without losing the selection",
                kind: "shared",
                visibility: "invitation_only",
                version: 1,
                createdAt: now,
                updatedAt: now,
              }
            : [
                {
                  id: existingProjectId,
                  name: "Existing essay",
                  description: "",
                  kind: "shared",
                  visibility: "invitation_only",
                  version: 1,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
      });
    }
    if (path === `/cloud-api/api/projects/${createdProjectId}/clips`) {
      if (request.method() === "GET") {
        return route.fulfill({ json: loggedClip ? [loggedClip] : [] });
      }
      clipPostCount += 1;
      const body = CreateClipCandidateRequestSchema.parse(
        request.postDataJSON(),
      );
      expect(body.languageEvidence).toMatchObject({
        schemaVersion: 2,
        native: {
          role: "native",
          language: "en",
          trackId: englishFixture.track.id,
          trackVersion: 1,
        },
        english: {
          role: "english",
          language: "en",
          trackId: englishFixture.track.id,
          trackVersion: 1,
        },
      });
      expect(body.languageEvidence?.english.text).toContain(
        "fixture has accurate word timing. Click any word",
      );
      loggedClip = {
        id: "019fbb95-cd76-7920-93fa-e23ba755ee42",
        projectId: createdProjectId,
        catalogVideoId: "019fbb95-cd76-7920-93fa-e23ba755ee43",
        video: body.video,
        selection: body.selection,
        languageEvidence: body.languageEvidence,
        notes: body.notes,
        tags: ["Opening", "Person: Ada"],
        researchStatus: "candidate",
        exportStatus: "not_requested",
        createdBy: "019fbb95-cd76-7920-93fa-e23ba755ee36",
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      return route.fulfill({
        status: 201,
        json: loggedClip,
      });
    }
    if (path === `/cloud-api/api/projects/${createdProjectId}/clip-tags`) {
      return route.fulfill({
        json: ["Opening", "Person: Ada", "Theme: Institutions"],
      });
    }
    if (
      path ===
      `/cloud-api/api/projects/${createdProjectId}/clips/019fbb95-cd76-7920-93fa-e23ba755ee42`
    ) {
      const body = request.postDataJSON();
      loggedClip = {
        ...loggedClip,
        notes: body.notes,
        tags: body.tags,
        version: Number(loggedClip?.version ?? 1) + 1,
        updatedAt: now,
      };
      return route.fulfill({ json: loggedClip });
    }
    if (
      path ===
      `/cloud-api/api/projects/${createdProjectId}/clips/019fbb95-cd76-7920-93fa-e23ba755ee42/exports`
    ) {
      loggedExportPostCount += 1;
      const body = CreateClipExportRequestSchema.parse(request.postDataJSON());
      return route.fulfill({
        status: 201,
        json: {
          id: "019fbb95-cd76-7920-93fa-e23ba755ee44",
          jobId: "019fbb95-cd76-7920-93fa-e23ba755ee45",
          mode: "logged",
          projectId: createdProjectId,
          clipId: "019fbb95-cd76-7920-93fa-e23ba755ee42",
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "YouTube IFrame API demo",
          },
          selection: loggedClip?.selection,
          sourceLanguageClass: body.sourceLanguageClass,
          sourceRights: body.sourceRights,
          preset: body.preset,
          state: "queued",
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    if (path.endsWith("/transcription-batches")) {
      return route.fulfill({ json: { batches: [] } });
    }
    if (path.endsWith("/review-inbox")) {
      return route.fulfill({ json: { items: [] } });
    }
    return route.fulfill({ status: 404, json: { error: "not found" } });
  });
  await page.route("**/local-agent/api/exports", async (route) => {
    exportOnlyPostCount += 1;
    const body = CreateExportOnlyRequestSchema.parse(
      route.request().postDataJSON(),
    );
    return route.fulfill({
      status: 201,
      json: {
        id: "019fbb95-cd76-7920-93fa-e23ba755ee46",
        jobId: "019fbb95-cd76-7920-93fa-e23ba755ee47",
        mode: "export_only",
        video: body.video,
        selection: body.selection,
        sourceLanguageClass: body.sourceLanguageClass,
        sourceRights: body.sourceRights,
        preset: body.preset,
        state: "queued",
        createdAt: now,
        updatedAt: now,
      },
    });
  });
  await page.goto("/?fixture=english-word");
  await page.getByRole("button", { name: "Load video" }).click();

  await waitForHostedPlayer(page);
  await expect(page.getByTestId("transcript-window-row")).toHaveCount(2);
  await page.evaluate(() => {
    const anchor = Array.from(
      document.querySelectorAll<HTMLElement>("[data-transcript-token-id]"),
    ).find((token) => token.textContent === "fixture");
    const focus = Array.from(
      document.querySelectorAll<HTMLElement>("[data-transcript-token-id]"),
    ).find((token) => token.textContent === "any word");
    if (!anchor?.firstChild || !focus?.firstChild || !focus.textContent) {
      throw new Error("Expected selection fixture tokens.");
    }
    const range = document.createRange();
    range.setStart(anchor.firstChild, 0);
    range.setEnd(focus.firstChild, focus.textContent.length);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    focus.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });

  const panel = page.getByLabel("Clip selection");
  await expect(panel).toContainText(
    "fixture has accurate word timing. Click any word",
  );
  await expect(panel).toContainText("Transcript selection: 0.300s–2.900s");
  await expect(page.getByLabel("Export start (seconds)")).toHaveValue("0.300");
  await expect(page.getByLabel("Export end (seconds)")).toHaveValue("2.900");

  await page.getByRole("button", { name: "Loop preview" }).click();
  await expect(
    page.getByRole("button", { name: "Stop preview" }),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "__lastSeekSeconds")))
    .toBe(0.3);
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "__playCalls")))
    .toBe(1);
  await page.getByRole("button", { name: "Stop preview" }).click();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "__pauseCalls")))
    .toBeGreaterThan(0);

  await page.getByRole("button", { name: "Add 0.5s handles" }).click();
  await expect(page.getByLabel("Export start (seconds)")).toHaveValue("0.000");
  await expect(page.getByLabel("Export end (seconds)")).toHaveValue("3.400");
  await expect(panel).toContainText("Transcript selection: 0.300s–2.900s");

  await page
    .getByLabel("Development session credential")
    .fill("Bearer 019fbb95-cd76-7920-93fa-e23ba755ee36|fixture:web");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByLabel("Logging project")).toHaveValue(
    existingProjectId,
  );
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await page.getByLabel("Project name").fill("New essay");
  await page
    .getByLabel("Description (optional)")
    .fill("Created without losing the selection");
  await page.getByRole("button", { name: "Create and select project" }).click();
  await expect(page.getByLabel("Logging project")).toHaveValue(
    createdProjectId,
  );
  await expect(panel).toContainText(
    "fixture has accurate word timing. Click any word",
  );
  await page
    .getByLabel("Notes / intended use")
    .fill("Use this to establish the central argument.");
  await page.getByLabel("Clip tags").fill("Person: Ada, Opening, person: ada");
  await page.getByRole("button", { name: "Queue / log only" }).click();
  await expect(panel).toContainText(
    "Logged to New essay. No export was requested.",
  );
  await expect(
    page.getByRole("button", { name: "Library", exact: true }),
  ).toBeEnabled();
  expect(clipPostCount).toBe(1);

  const clipQueue = page.getByRole("article", { name: /clip queue/i });
  await clipQueue.getByRole("button", { name: "Refresh" }).click();
  await expect(clipQueue).toContainText("YouTube IFrame API demo");
  await expect(clipQueue).toContainText(
    "Use this to establish the central argument.",
  );
  await clipQueue.getByRole("button", { name: "Edit notes/tags" }).click();
  await page
    .getByLabel("Notes for YouTube IFrame API demo")
    .fill("Use this in the revised opening.");
  await page
    .getByLabel("Tags for YouTube IFrame API demo")
    .fill("Opening, Theme: Institutions");
  await clipQueue.getByRole("button", { name: "Save clip" }).click();
  await expect(clipQueue).toContainText("Clip notes and tags saved.");
  await clipQueue.getByLabel("Filter tag").selectOption("Theme: Institutions");
  await expect(clipQueue).toContainText("Use this in the revised opening.");
  await clipQueue.getByLabel("Search clips").fill("institutions");
  await expect(clipQueue).toContainText("YouTube IFrame API demo");
  await expect(
    clipQueue.getByRole("button", { name: "Export CSV", exact: true }),
  ).toHaveCount(0);

  await page.getByText("Export settings — Editing MP4").click();
  await expect(
    page.getByLabel("Omit subtitle files for confirmed-English videos"),
  ).not.toBeChecked();
  await page
    .getByLabel("Omit subtitle files for confirmed-English videos")
    .check();
  await page
    .getByLabel(
      /I confirm I am authorized to process this exact YouTube source/,
    )
    .check();
  await page.getByRole("button", { name: "Export + log" }).click();
  await expect(panel).toContainText(
    "Logged to New essay and queued an export with the Editing MP4 snapshot.",
  );
  await expect(
    page.getByRole("button", { name: "Export queued" }),
  ).toBeDisabled();
  expect(loggedExportPostCount).toBe(1);

  await page.getByRole("button", { name: "Export only" }).click();
  await expect(panel).toContainText(
    "Queued a local export-only job with the Editing MP4 snapshot. Nothing was added to a project.",
  );
  await expect(
    page.getByRole("button", { name: "Export-only queued" }),
  ).toBeDisabled();
  expect(exportOnlyPostCount).toBe(1);
});

test("connects an explicit project, controls a batch, and updates review state", async ({
  page,
}) => {
  const now = "2026-08-01T12:00:00.000Z";
  const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee30";
  const batchId = "019fbb95-cd76-7920-93fa-e23ba755ee31";
  let batchVersion = 1;
  let dispatchStatus = "active";
  let reviewVersion = 1;
  let reviewStatus = "unreviewed";
  const progress = {
    total: 1,
    queued: 0,
    active: 0,
    readyForReview: 1,
    blocked: 0,
    failed: 0,
    retryableFailed: 0,
    canceled: 0,
    unreviewed: 1,
    reviewing: 0,
    reviewed: 0,
    skipped: 0,
  };
  const batch = () => ({
    id: batchId,
    projectId,
    name: "Interview research",
    targetLanguage: "en",
    transcriptionProfile: "default",
    sourcePolicy: "prefer-existing",
    executionLocation: "local",
    transcriptionExecutionPolicy: {
      schemaVersion: 1,
      execution: "local",
      fallback: "local",
    },
    priority: "normal",
    dispatchStatus,
    createdBy: "019fbb95-cd76-7920-93fa-e23ba755ee36",
    version: batchVersion,
    createdAt: now,
    updatedAt: now,
  });
  const item = () => ({
    id: "019fbb95-cd76-7920-93fa-e23ba755ee32",
    batchId,
    inputIndex: 0,
    input: "https://youtu.be/M7lc1UVf-VE",
    status: "existing-transcript",
    processingNeed: "reuse-shared",
    youtubeVideoId: "M7lc1UVf-VE",
    canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    title: "Fixture review video",
    channel: "Fixture channel",
    catalogVideoId: "019fbb95-cd76-7920-93fa-e23ba755ee33",
    activeTranscriptVersionId: "019fbb95-cd76-7920-93fa-e23ba755ee34",
    state: "ready_for_review",
    reviewStatus,
    attempt: 0,
    version: reviewVersion,
    createdAt: now,
    updatedAt: now,
  });
  const batchResponse = () => ({
    batch: batch(),
    items: [item()],
    summary: {
      total: 1,
      ready: 0,
      existingTranscripts: 1,
      duplicates: 0,
      unsupported: 0,
      metadataFailed: 0,
    },
    progress,
  });

  await page.route("**/cloud-api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/cloud-api", "");
    if (path === "/api/projects") {
      return route.fulfill({
        json: [
          {
            id: projectId,
            name: "Essay project",
            description: "",
            kind: "shared",
            visibility: "invitation_only",
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
    }
    if (path === `/api/projects/${projectId}/transcription-batches`) {
      return route.fulfill({
        json: { batches: [{ batch: batch(), progress }] },
      });
    }
    if (path === `/api/projects/${projectId}/review-inbox`) {
      return route.fulfill({
        json: { items: [{ ...item(), batchName: "Interview research" }] },
      });
    }
    if (
      path === `/api/projects/${projectId}/transcription-batches/${batchId}` &&
      request.method() === "GET"
    ) {
      return route.fulfill({ json: batchResponse() });
    }
    if (path.endsWith(`/transcription-batches/${batchId}/control`)) {
      dispatchStatus = "paused";
      batchVersion += 1;
      return route.fulfill({ json: batchResponse() });
    }
    if (path.includes("/review-inbox/") && request.method() === "PATCH") {
      reviewStatus = String(request.postDataJSON().reviewStatus);
      reviewVersion += 1;
      progress.unreviewed = 0;
      progress.reviewing = 1;
      return route.fulfill({
        json: { ...item(), batchName: "Interview research" },
      });
    }
    return route.fulfill({ status: 404, json: { error: "not found" } });
  });

  await page.goto("/");
  await page
    .getByLabel("Development session credential")
    .fill("Bearer 019fbb95-cd76-7920-93fa-e23ba755ee36|fixture:web");
  await page.getByRole("button", { name: "Connect" }).click();

  await expect(page.getByLabel("Target project")).toHaveValue(projectId);
  await page.getByLabel("Import CSV").setInputFiles({
    name: "research.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Title,YouTube URL\nFirst,ReadyVideo1\nSecond,https://youtu.be/ReadyVideo2\n",
    ),
  });
  await expect(page.getByLabel("YouTube URL column")).toHaveValue("1");
  await page.getByRole("button", { name: "Use CSV values" }).click();
  await expect(
    page.getByLabel("YouTube URLs or video IDs, one per line"),
  ).toHaveValue("ReadyVideo1\nhttps://youtu.be/ReadyVideo2");
  await expect(
    page.getByText("Interview research", { exact: true }),
  ).toBeVisible();
  await expect(
    page.locator(".review-card").getByText("Fixture review video", {
      exact: true,
    }),
  ).toBeVisible();

  await page
    .getByLabel("Review status for Fixture review video")
    .selectOption("reviewing");
  await expect(
    page.getByLabel("Review status for Fixture review video"),
  ).toHaveValue("reviewing");

  await page.getByRole("button", { name: "Pause pending" }).click();
  await expect(page.getByText(/paused · 1 ready/)).toBeVisible();
});

test("RS-DF-12 hosted batch: Add search submits three videos, cancel the 2nd while it runs; the other two finish", async ({
  page,
}) => {
  const ids = [
    "019fbb95-cd76-7920-93fa-e23ba755ee51",
    "019fbb95-cd76-7920-93fa-e23ba755ee52",
    "019fbb95-cd76-7920-93fa-e23ba755ee53",
  ] as const;
  const titles = ["Alpha interview", "Beta interview", "Gamma interview"];
  const videoIds = [liveVideo, "BetaVideo02", "GammaVid003"];
  const urls = videoIds.map((id) => `https://www.youtube.com/watch?v=${id}`);
  const base = fakeBatch(liveProject, liveBatch, liveVideo, "transcribing");
  const template = base.items[0]!;
  const items = ids.map((id, index) => ({
    ...template,
    id,
    inputIndex: index,
    title: titles[index],
    input: urls[index],
    canonicalUrl: urls[index],
    youtubeVideoId: videoIds[index],
    catalogVideoId: `019fbb95-cd76-7920-93fa-e23ba755ee6${index}`,
    state: index === 2 ? "queued" : "transcribing",
    attempt: index === 2 ? 0 : 1,
  })) as Record<string, unknown>[];
  const cancelBodies: unknown[] = [];
  let controlCalls = 0;
  const submissions: string[] = [];
  let created = false;
  let heldOldList = false;
  let releaseOldList!: () => void;
  const oldList = new Promise<void>((resolve) => {
    releaseOldList = resolve;
  });
  let oldListDelivered = false;
  const current = () => {
    const states = items.map((item) => item.state as string);
    const count = (...wanted: string[]) =>
      states.filter((state) => wanted.includes(state)).length;
    return {
      ...base,
      items,
      summary: { ...base.summary, total: 3, ready: 3 },
      progress: {
        ...base.progress,
        total: 3,
        queued: count("queued"),
        active: count("transcribing", "canceling"),
        readyForReview: count("ready_for_review"),
        canceled: count("canceled"),
        unreviewed: count("ready_for_review"),
      },
    };
  };
  await page.route("**/cloud-api/api/projects/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/source-capabilities"))
      return route.fulfill({
        json: {
          providers: ["youtube", "tiktok", "instagram", "facebook"].map(
            (provider) => ({
              provider,
              operations: [
                {
                  operation: "search",
                  state: provider === "youtube" ? "available" : "unsupported",
                  configured: provider === "youtube",
                },
              ],
            }),
          ),
        },
      });
    if (path.endsWith("/source-search")) {
      expect(request.method()).toBe("POST");
      expect(request.postDataJSON().query).toBe("three interviews");
      submissions.push("search");
      return route.fulfill({
        json: {
          outcomes: [
            {
              provider: "youtube",
              state: "success",
              candidates: videoIds.map((id, index) => ({
                sourceIdentity: {
                  schemaVersion: 1,
                  provider: "youtube",
                  providerMediaId: id,
                  canonicalUrl: urls[index],
                },
                title: titles[index],
                availability: "available",
                provenance: { provider: "youtube", resultPosition: index },
              })),
            },
          ],
        },
      });
    }
    if (path.endsWith("/videos/preflight")) {
      expect(request.method()).toBe("POST");
      const { inputs, ...options } = request.postDataJSON();
      expect(inputs).toEqual(urls);
      submissions.push("preflight");
      return route.fulfill({
        json: {
          projectId: liveProject,
          options,
          items: urls.map((input, inputIndex) => ({
            input,
            inputIndex,
            status: "ready",
            processingNeed: "transcription",
            title: titles[inputIndex],
          })),
          summary: current().summary,
        },
      });
    }
    if (path.endsWith("/review-inbox"))
      return route.fulfill({
        json: {
          items: items
            .filter((item) => item.state === "ready_for_review")
            .map((item) => ({ ...item, batchName: "Immediate review" })),
        },
      });
    if (path.endsWith("/transcription-batches")) {
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        expect(body.inputs).toEqual(urls);
        expect(created).toBe(false);
        submissions.push("create");
        created = true;
        const receipt = current();
        return route.fulfill({
          json: { ...receipt, batch: { ...receipt.batch, name: body.name } },
        });
      }
      if (!created && !heldOldList) {
        heldOldList = true;
        await oldList;
        await route.fulfill({ json: { batches: [] } });
        oldListDelivered = true;
        return;
      }
      return route.fulfill({
        json: {
          batches: created
            ? [{ batch: current().batch, progress: current().progress }]
            : [],
        },
      });
    }
    if (path.endsWith(`/items/${ids[1]}/cancel`)) {
      expect(request.method()).toBe("POST");
      cancelBodies.push(request.postDataJSON());
      items[1] = { ...items[1], state: "canceling", version: 2 };
      return route.fulfill({
        json: {
          projectId: liveProject,
          batchId: liveBatch,
          item: items[1],
          outcome: "canceling",
          jobCancellationRequested: true,
        },
      });
    }
    if (path.endsWith("/control")) controlCalls += 1;
    if (path.endsWith(`/transcription-batches/${liveBatch}`))
      return route.fulfill({ json: current() });
    return route.fulfill({ status: 404, json: {} });
  });
  await connectFakeProject(page);
  await expect.poll(() => heldOldList).toBe(true);
  const queue = page.getByRole("region", { name: "Transcription queue" });
  await page.getByRole("button", { name: "+ Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add a source" });
  const link = dialog.getByLabel("Link", { exact: true });
  await expect(link).toBeFocused();
  await link.fill("three interviews");
  expect(submissions).toEqual([]);
  await link.press("Enter");
  await expect(
    dialog.getByRole("searchbox", { name: "Search YouTube", exact: true }),
  ).toHaveValue("three interviews");
  for (const title of titles)
    await dialog
      .getByRole("checkbox", { name: "Pick " + title, exact: true })
      .check();
  await dialog.getByRole("button", { name: "Continue with 3 videos" }).click();
  const bulk = page.getByRole("dialog", { name: "Check and add", exact: true });
  const create = bulk.getByRole("button", {
    name: "Add 3 videos",
    exact: true,
  });
  await expect(create).toBeEnabled();
  expect(submissions).toEqual(["search", "preflight"]);
  await create.click();
  await expect
    .poll(() => submissions)
    .toEqual(["search", "preflight", "create"]);
  await expect(bulk).toHaveCount(0);
  // The queue learns of the batch from its list poll. A pre-creation poll
  // that returns late (empty) must not hide it once it is listed.
  releaseOldList();
  await expect.poll(() => oldListDelivered).toBe(true);
  const listed = queue.getByRole("button", { name: /^Immediate review/ });
  await expect(listed).toBeVisible({ timeout: 10_000 });
  if ((await page.locator(".batch-detail").count()) === 0) await listed.click();
  const row = (index: number) =>
    page.locator(".batch-detail tbody tr", { hasText: titles[index]! });
  for (const index of [0, 1, 2]) {
    await expect(row(index).getByRole("cell").nth(1)).toHaveText(
      index === 2 ? "queued" : "transcribing",
    );
    await expect(row(index).getByRole("cell").nth(2)).toHaveText(
      index === 2 ? "0" : "1",
    );
  }
  // Observe the list until the end of the journey so even a temporary
  // regression to an empty list is detected (not just the eventual state).
  await expect(
    queue.getByRole("button", { name: /^Immediate review/ }),
  ).toContainText("2 active");
  await queue.evaluate((element) => {
    const list = element.querySelector(".batch-list");
    if (!list) throw new Error("Expected the created batch list");
    const observer = new MutationObserver(() => {
      if (!element.contains(list))
        element.setAttribute("data-lost-batch", "true");
    });
    observer.observe(element, { childList: true, subtree: true });
  });
  await expect(
    queue.getByRole("button", { name: /^Immediate review/ }),
  ).toContainText("2 active");
  // The batch-level control is kept as it is.
  await expect(
    page.getByRole("button", { name: "Cancel unstarted" }),
  ).toBeVisible();

  await row(1).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(row(1).getByRole("button")).toHaveText("Canceling…");
  await expect(row(1).getByRole("button")).toBeDisabled();
  await expect(
    page.getByText(
      "Cancellation requested. The worker will stop at its next safe checkpoint.",
    ),
  ).toBeVisible();
  expect(cancelBodies).toEqual([
    {
      idempotencyKey: expect.stringMatching(
        /^transcription-batch-item-cancel:[0-9a-f]{64}$/,
      ),
      expectedVersion: 1,
    },
  ]);
  for (const index of [0, 2])
    await expect(
      row(index).getByRole("button", { name: "Cancel", exact: true }),
    ).toBeEnabled();

  // The worker stops the 2nd at a safe checkpoint; the 1st and 3rd finish.
  items[1] = { ...items[1], state: "canceled", version: 3 };
  for (const index of [0, 2])
    items[index] = {
      ...items[index],
      state: "ready_for_review",
      attempt: 1,
      activeTranscriptVersionId: liveVersion,
      version: 2,
    };
  await expect(row(1).getByRole("button")).toHaveText("Canceled", {
    timeout: 10_000,
  });
  await expect(row(1).getByRole("button")).toBeDisabled();
  await expect(row(1).getByRole("cell").nth(1)).toHaveText("canceled");
  await expect(row(1).getByRole("cell").nth(2)).toHaveText("1");
  for (const index of [0, 2]) {
    await expect(row(index).getByRole("cell").nth(1)).toHaveText(
      "ready_for_review",
    );
    await expect(row(index).getByRole("cell").nth(2)).toHaveText("1");
    await expect(
      row(index).getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveCount(0);
  }
  const review = page.locator(".review-list .review-item");
  await expect(review).toHaveCount(2);
  await expect(review.filter({ hasText: titles[0]! })).toHaveCount(1);
  await expect(review.filter({ hasText: titles[2]! })).toHaveCount(1);
  await expect(review.filter({ hasText: titles[1]! })).toHaveCount(0);
  expect(cancelBodies).toHaveLength(1);
  expect(controlCalls).toBe(0);
  await expect(queue).not.toHaveAttribute("data-lost-batch", "true");
});

test("RS-411 hosted batch: stale Cancel refreshes completed work and failed rows offer no Cancel", async ({
  page,
}) => {
  const failedId = "019fbb95-cd76-7920-93fa-e23ba755ee54";
  const running = fakeBatch(liveProject, liveBatch, liveVideo, "transcribing", {
    title: "Finishing interview",
    attempt: 1,
  });
  const failed = {
    ...fakeBatch(liveProject, liveBatch, "FailedVid01", "failed", {
      id: failedId,
      title: "Failed interview",
      inputIndex: 1,
      attempt: 1,
      version: 2,
      error: {
        code: "worker_execution_failed",
        message: "Synthetic failure",
        retryable: true,
      },
    }).items[0]!,
    catalogVideoId: "019fbb95-cd76-7920-93fa-e23ba755ee64",
  };
  const completed = fakeBatch(
    liveProject,
    liveBatch,
    liveVideo,
    "ready_for_review",
    {
      title: "Finishing interview",
      attempt: 1,
      version: 2,
    },
  );
  let finished = false;
  const cancelBodies: unknown[] = [];
  const conflict =
    "The transcription batch item changed; reload it before canceling.";
  const current = () => {
    const base = finished ? completed : running;
    return {
      ...base,
      items: [...base.items, failed],
      summary: { ...base.summary, total: 2, ready: 2 },
      progress: {
        ...base.progress,
        total: 2,
        failed: 1,
        retryableFailed: 1,
        unreviewed: finished ? 1 : 0,
      },
    };
  };
  await page.route("**/cloud-api/api/projects/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/review-inbox"))
      return route.fulfill({
        json: {
          items: finished
            ? [{ ...completed.items[0], batchName: "Immediate review" }]
            : [],
        },
      });
    if (path.endsWith("/transcription-batches"))
      return route.fulfill({
        json: {
          batches: [{ batch: current().batch, progress: current().progress }],
        },
      });
    if (path.endsWith(`/items/${liveItem}/cancel`)) {
      expect(request.method()).toBe("POST");
      cancelBodies.push(request.postDataJSON());
      // Commit completion after the screen was read, before the stale request is evaluated.
      finished = true;
      return route.fulfill({
        status: 409,
        json: {
          error: { code: "conflict", message: conflict, retryable: false },
        },
      });
    }
    if (path.endsWith(`/transcription-batches/${liveBatch}`))
      return route.fulfill({ json: current() });
    return route.fulfill({ status: 404, json: {} });
  });
  await connectFakeProject(page);
  const row = (title: string) =>
    page.locator(".batch-detail tbody tr", { hasText: title });
  const failedRow = row("Failed interview");
  const finishingRow = row("Finishing interview");
  await expect(failedRow).toContainText("failed");
  await expect(failedRow).toContainText("Transcript processing failed");
  await expect(
    failedRow.getByRole("button", { name: "Cancel", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".review-list .review-item")).toHaveCount(0);
  await expect(finishingRow).toContainText("transcribing");
  await finishingRow
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(page.getByText(conflict, { exact: true })).toBeVisible();
  await expect(finishingRow).toContainText("ready_for_review");
  await expect(
    finishingRow.getByRole("button", { name: "Cancel", exact: true }),
  ).toHaveCount(0);
  await expect(failedRow).toContainText("failed");
  await expect(failedRow).toContainText("Transcript processing failed");
  await expect(
    failedRow.getByRole("button", { name: "Cancel", exact: true }),
  ).toHaveCount(0);
  const review = page.locator(".review-list .review-item");
  await expect(review).toHaveCount(1);
  await expect(review).toContainText("Finishing interview");
  expect(cancelBodies).toEqual([
    {
      expectedVersion: 1,
      idempotencyKey: expect.stringMatching(
        /^transcription-batch-item-cancel:[0-9a-f]{64}$/,
      ),
    },
  ]);
});

// R625: actual rebuilt Library entry, not the retired Review/queue action.
// The final phase runs these cases with the shared browser acceptance gate.
for (const candidateState of ["exact", "library-only", "stale"] as const) {
  test(`desktop Library opens the scoped clip range (${candidateState})`, async ({
    page,
  }) => {
    const source = scopedVideo(
      liveProject,
      liveVideo,
      catalogVideo,
      "R625 clip source",
    );
    const clip = LibraryItemSchema.parse({
      id: liveItem,
      projectId: liveProject,
      sourceId: catalogVideo,
      createdBy: desktopUserId,
      kind: "clip",
      version: 1,
      content: { startMs: 1000, endMs: 2000, text: "R625 saved passage" },
      notes: "Synthetic description",
      topics: [],
      createdAt: liveTime,
      updatedAt: liveTime,
    });
    const fixture = normalizeTranscriptFixture(englishFixture);
    const prefix = `/api/projects/${liveProject}`;
    let candidateReads = 0;
    const writes: string[] = [];
    await page.route("https://www.youtube-nocookie.com/embed/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body><script>
          document.body.dataset.listens = "0";
          document.body.dataset.ready = "false";
          window.__receivedPlayerCommands = [];
          window.addEventListener("message", ({data, source, origin}) => {
            const message = JSON.parse(data);
            if (message.event === "listening") {
              const attempts = Number(document.body.dataset.listens) + 1;
              document.body.dataset.listens = String(attempts);
              if (attempts === 2) {
                document.body.dataset.ready = "true";
                source.postMessage(JSON.stringify({event: "onReady"}), origin);
              }
            }
            if (message.event === "command") {
              if (document.body.dataset.ready !== "true") document.body.dataset.earlyCommand = message.func;
              window.__receivedPlayerCommands.push(message);
              if (message.func === "playVideo") source.postMessage(JSON.stringify({info: {playerState: 1}}), origin);
            }
          });
        </script>`,
      }),
    );
    await installDesktopWorkspaceBridge(page, {
      async request(request) {
        const path = new URL(request.path, "http://fixture.invalid").pathname;
        if (path === "/api/session/profile")
          return desktopFixtureReply(200, {
            id: desktopUserId,
            externalSubject: "cognito:fixture:r625",
            handle: "r625_fixture",
            displayName: "R625 Fixture",
            preferredLanguage: "en",
            createdAt: liveTime,
            updatedAt: liveTime,
          });
        if (path === "/api/projects")
          return desktopFixtureReply(200, desktopProjectRows([liveProject]));
        if (
          request.target === "cloud" &&
          (request.method === "GET" || isKeywordRead(request.path))
        ) {
          if (path === `${prefix}/items/${liveItem}`)
            return desktopFixtureReply(200, clip);
          if (path === `${prefix}/clips/${liveItem}`) {
            candidateReads++;
            if (candidateState === "library-only")
              return desktopFixtureReply(404, {});
            return desktopFixtureReply(200, {
              id: liveItem,
              projectId: liveProject,
              catalogVideoId: catalogVideo,
              video: {
                youtubeVideoId: liveVideo,
                canonicalUrl: source.sourceIdentity!.canonicalUrl,
                title: "R625 clip source",
              },
              selection: {
                selectionType: "player_time_range",
                origin: "manual_player",
                speechStatus: "transcript_unavailable",
                sourceStartMs: 1000,
                sourceEndMs: 2000,
                exportStartMs: 1000,
                exportEndMs: 2000,
              },
              notes: clip.notes,
              tags: [],
              researchStatus: "candidate",
              exportStatus: "queued",
              createdBy: desktopUserId,
              version: candidateState === "stale" ? 2 : 1,
              createdAt: liveTime,
              updatedAt: liveTime,
            });
          }
          if (path === `${prefix}/transcripts/clip-evidence/${liveVideo}`)
            return desktopFixtureReply(200, {
              transcriptVersionId: liveVersion,
              preferredLanguage: "en",
              english: fixture,
              original: fixture,
            });
          const catalog = desktopCatalogRead(
            request,
            liveProject,
            [source],
            [clip],
          );
          if (catalog) return catalog;
        }
        if (
          request.method !== "GET" &&
          path.startsWith(`${prefix}/items`) &&
          !path.endsWith("/seen")
        )
          writes.push(path);
        return desktopFixtureReply(404, {
          error: {
            code: "not_found",
            message: "R625 fixture endpoint unavailable.",
            retryable: false,
          },
        });
      },
    });
    await page.locator('[data-restab="library"]').click();
    const library = page.getByRole("region", { name: "Research library" });
    await library
      .getByRole("option")
      .filter({ hasText: "R625 saved passage" })
      .click();
    const detail = library.getByRole("region", { name: "Library item detail" });
    await expect(
      detail.getByText("R625 clip source", { exact: true }).first(),
    ).toBeVisible();
    await detail.getByRole("button", { name: "Open source" }).click();
    await expect.poll(() => candidateReads).toBeGreaterThan(0);
    const view = page.getByLabel("YouTube source view", { exact: true });
    if (candidateState === "stale") {
      await expect(
        detail
          .getByRole("status")
          .filter({ hasText: "no longer matches this Library item" }),
      ).toBeVisible();
      await expect(view).toHaveCount(0);
    } else {
      await expect(
        view.getByRole("status").filter({
          hasText: "Opened the authorized source at the saved clip range.",
        }),
      ).toBeVisible();
      if (candidateState === "library-only")
        await expect(
          view.getByText(/This Library clip has no legacy candidate/),
        ).toBeVisible();
      const player = view.frameLocator('iframe[title="YouTube video player"]');
      await expect(player.locator("body")).not.toHaveAttribute(
        "data-early-command",
        /./u,
      );
      await expect
        .poll(() =>
          player.locator("body").evaluate((body) => {
            const commands = Reflect.get(
              body.ownerDocument.defaultView!,
              "__receivedPlayerCommands",
            ) as Array<{ func?: string; args?: unknown[] }> | undefined;
            return commands?.some(
              (command) => command.func === "seekTo" && command.args?.[0] === 1,
            );
          }),
        )
        .toBe(true);
    }
    await expect(page.locator(".review-layout")).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

async function emitDesktopNotification(
  page: Page,
  target: DesktopNotificationNavigationTarget,
) {
  await page.evaluate((target) => {
    const notify = Reflect.get(window, "desktopWorkspaceNotify");
    if (typeof notify !== "function")
      throw new Error("Notification listener not installed.");
    notify(target);
  }, target);
}

test("desktop notifications resolve an exact Library item, refuse stale targets and keep local exports projectless", async ({
  page,
}) => {
  const source = scopedVideo(
    liveProject,
    liveVideo,
    catalogVideo,
    "Notification source",
  );
  const clip = LibraryItemSchema.parse({
    id: liveItem,
    projectId: liveProject,
    sourceId: catalogVideo,
    createdBy: desktopUserId,
    kind: "clip",
    version: 1,
    content: { startMs: 1000, endMs: 2000, text: "Exact notification passage" },
    notes: "",
    topics: [],
    createdAt: liveTime,
    updatedAt: liveTime,
  });
  const unrelated = LibraryItemSchema.parse({
    ...clip,
    id: liveVersion,
    content: { startMs: 1000, endMs: 2000, text: "Unrelated passage" },
  });
  const commentId = "019fbb95-cd76-7920-93fa-e23ba755ee66";
  const requestId = "019fbb95-cd76-7920-93fa-e23ba755ee67";
  const missingProject = "019fbb95-cd76-7920-93fa-e23ba755ee68";
  const mention = {
    kind: "mention",
    projectId: liveProject,
    clipId: liveItem,
    commentId,
    sourceTimeMs: 1500,
  } as const;
  const logged = {
    kind: "logged_export",
    projectId: liveProject,
    clipId: liveItem,
    requestId,
  } as const;
  let wrongComment = false;
  let held = false;
  let heldRead = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const writes: string[] = [];
  let unscopedReads = 0;
  let localNotificationReads = 0;
  const prefix = `/api/projects/${liveProject}`;
  await installDesktopWorkspaceBridge(
    page,
    {
      async request(request) {
        const path = new URL(request.path, "http://fixture.invalid").pathname;
        if (path === "/api/session/profile")
          return desktopFixtureReply(200, {
            id: desktopUserId,
            externalSubject: "cognito:fixture:r625-notification",
            handle: "notification_fixture",
            displayName: "Notification Fixture",
            preferredLanguage: "en",
            createdAt: liveTime,
            updatedAt: liveTime,
          });
        if (path === "/api/projects")
          return desktopFixtureReply(
            200,
            desktopProjectRows([liveProject, secondProject]),
          );
        if (path === "/api/exports") unscopedReads++;
        if (request.target === "local" && path === "/api/notifications") {
          localNotificationReads++;
          return desktopFixtureReply(200, {
            events: [
              {
                id: commentId,
                kind: "local_export_terminal",
                status: "completed",
                createdAt: liveTime,
                navigation: { kind: "local_export", requestId },
              },
            ],
            fetchedAt: liveTime,
          });
        }
        if (
          request.target === "cloud" &&
          (request.method === "GET" || isKeywordRead(request.path))
        ) {
          if (path === `${prefix}/items/${liveItem}`) {
            if (held) {
              heldRead = true;
              await gate;
            }
            return desktopFixtureReply(200, clip);
          }
          if (path === `${prefix}/clips/${liveItem}/comments/${commentId}`)
            return desktopFixtureReply(200, {
              id: wrongComment ? liveVersion : commentId,
              projectId: liveProject,
              clipId: liveItem,
              status: "active",
              body: "Exact mentioned comment",
              sourceTimeMs: 1500,
              version: 1,
              author: {
                id: desktopUserId,
                handle: "notification_fixture",
                displayName: "Notification Fixture",
              },
              createdAt: liveTime,
              updatedAt: liveTime,
            });
          const catalog =
            desktopCatalogRead(
              request,
              liveProject,
              [source],
              [unrelated, clip],
            ) ?? desktopCatalogRead(request, secondProject, [], []);
          if (catalog) return catalog;
        }
        if (
          request.method !== "GET" &&
          path.includes("/items") &&
          !path.endsWith("/seen")
        )
          writes.push(path);
        return desktopFixtureReply(404, {
          error: {
            code: "not_found",
            message: "Notification fixture unavailable.",
            retryable: false,
          },
        });
      },
    },
    [liveProject, secondProject],
  );
  const library = page.getByRole("region", { name: "Research library" });
  const detail = library.getByRole("region", { name: "Library item detail" });
  await emitDesktopNotification(page, logged);
  await expect(detail).toContainText("Exact notification passage");
  await expect(detail).not.toContainText("Unrelated passage");
  await emitDesktopNotification(page, mention);
  await expect(
    library.getByText(/Mentioned clip comment: Exact mentioned comment/),
  ).toBeVisible();
  wrongComment = true;
  await emitDesktopNotification(page, mention);
  await expect(
    library.getByText("The notification target is no longer available.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(detail).toHaveCount(0);
  await emitDesktopNotification(page, { ...logged, projectId: missingProject });
  await expect(
    page.getByText(
      /This notification belongs to a project that is no longer available/,
    ),
  ).toBeVisible();
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    liveProject,
  );
  await emitDesktopNotification(page, { kind: "local_export", requestId });
  await expect(
    page.getByText(/Local export notification: completed/),
  ).toBeVisible();
  await expect(detail).toHaveCount(0);
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    liveProject,
  );
  await expect.poll(() => localNotificationReads).toBe(1);
  await page.locator("[data-vera-home]").click();
  // Home unmounts the rebuilt project header. The shell's Active project
  // picker, not the project-only Target project picker, must be empty.
  const homeProject = page.getByLabel("Active project", { exact: true });
  const targetProject = page.getByLabel("Target project", { exact: true });
  await expect(homeProject).toHaveValue("");
  await expect(targetProject).toHaveCount(0);
  await emitDesktopNotification(page, { kind: "local_export", requestId });
  await expect.poll(() => localNotificationReads).toBe(2);
  await expect(
    page.getByText(/Local export notification: completed/),
  ).toBeVisible();
  await expect(homeProject).toHaveValue("");
  await expect(targetProject).toHaveCount(0);
  await expect(detail).toHaveCount(0);
  // Deliver a project notification from home, then switch projects while its exact read is held.
  held = true;
  await emitDesktopNotification(page, logged);
  await expect.poll(() => heldRead).toBe(true);
  await expect(targetProject).toHaveValue(liveProject);
  await page
    .getByLabel("Target project", { exact: true })
    .selectOption(secondProject, { force: true });
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(
    secondProject,
  );
  release();
  await expect(page.locator(".review-layout")).toHaveCount(0);
  await expect(detail).toHaveCount(0);
  expect(unscopedReads).toBe(0);
  expect(writes).toEqual([]);
});

test("#1032 Undo after hiding a clip opened from a desktop notification focuses its restored row", async ({
  page,
}) => {
  const source = scopedVideo(
    liveProject,
    liveVideo,
    catalogVideo,
    "Notification source",
  );
  const clip = LibraryItemSchema.parse({
    id: liveItem,
    projectId: liveProject,
    sourceId: catalogVideo,
    createdBy: desktopUserId,
    kind: "clip",
    version: 1,
    content: { startMs: 1000, endMs: 2000, text: "Exact notification passage" },
    notes: "",
    topics: [],
    createdAt: liveTime,
    updatedAt: liveTime,
  });
  const unrelated = LibraryItemSchema.parse({
    ...clip,
    id: liveVersion,
    content: { startMs: 1000, endMs: 2000, text: "Unrelated passage" },
  });
  const hideId = "019fbb95-cd76-7920-93fa-e23ba755ee69";
  const itemPath = `/api/projects/${liveProject}/items/${liveItem}`;
  let hidden = false;
  const writes: unknown[] = [];
  await installDesktopWorkspaceBridge(
    page,
    {
      async request(request) {
        const path = new URL(request.path, "http://fixture.invalid").pathname;
        if (path === "/api/session/profile")
          return desktopFixtureReply(200, {
            id: desktopUserId,
            externalSubject: "cognito:fixture:rs1032-notification",
            handle: "notification_fixture",
            displayName: "Notification Fixture",
            preferredLanguage: "en",
            createdAt: liveTime,
            updatedAt: liveTime,
          });
        if (path === "/api/projects")
          return desktopFixtureReply(200, desktopProjectRows([liveProject]));
        if (request.target === "cloud" && path === `${itemPath}/hidden`) {
          const body = JSON.parse(request.body ?? "") as { hidden: boolean };
          writes.push({ method: request.method, body });
          hidden = body.hidden;
          return desktopFixtureReply(200, {
            item: { ...clip, hidden },
            hideId: hidden ? hideId : null,
          });
        }
        if (
          request.target === "cloud" &&
          request.method === "GET" &&
          path === itemPath
        )
          return desktopFixtureReply(200, { ...clip, hidden });
        return (
          desktopCatalogRead(
            request,
            liveProject,
            [source],
            hidden ? [unrelated] : [unrelated, clip],
          ) ??
          desktopFixtureReply(404, {
            error: {
              code: "not_found",
              message: "Notification fixture unavailable.",
              retryable: false,
            },
          })
        );
      },
    },
    [liveProject],
  );
  const library = page.getByRole("region", { name: "Research library" });
  const detail = library.getByRole("region", { name: "Library item detail" });
  const row = library.locator(`[data-row="${liveItem}"]`);
  await emitDesktopNotification(page, {
    kind: "logged_export",
    projectId: liveProject,
    clipId: liveItem,
    requestId: "019fbb95-cd76-7920-93fa-e23ba755ee67",
  });
  await expect(detail).toContainText("Exact notification passage");
  // The wide layout keeps the list beside the detail.
  await expect(row).toBeVisible();
  await detail.locator('[data-f="item-menu"]').click();
  await detail.getByRole("menuitem", { name: /^Hide/ }).click();
  await expect(row).toHaveCount(0);
  const undo = library.locator('[data-f="lib-undo"]');
  await undo.press("Enter");
  await expect(undo).toHaveCount(0);
  await expect(row).toBeFocused();
  expect(writes).toEqual([
    { method: "PUT", body: { hidden: true, includeHideReceipt: true } },
    {
      method: "PUT",
      body: { hidden: false, includeHideReceipt: true, undoHideId: hideId },
    },
  ]);
});

for (const scenario of [
  "legacy",
  "rebuilt",
  "missing",
  "wrong-account",
  "wrong-project",
  "wrong-catalog",
  "wrong-provider",
  "denied",
  "refused-language",
  "late",
  "late-project",
  "late-tab",
  "late-signout",
  "late-role",
  "reconnect",
  "reconnect-switch",
] as const) {
  test(`R728 desktop verified offline cache (${scenario})`, async ({
    page,
  }) => {
    const source = scopedVideo(
      liveProject,
      liveVideo,
      catalogVideo,
      "Offline cached source",
    );
    const normalized = verifiedFixture(liveVideo, "caption").transcript;
    // Exact valid local legacy workspace exists; this is not a typed offline book.
    const cache = TranscriptWorkspaceResponseSchema.parse({
      schemaVersion: 1,
      projectId: liveProject,
      catalogVideoId: catalogVideo,
      youtubeVideoId: liveVideo,
      transcriptVersionId: liveVersion,
      source: "verified-local-cache",
      catalogState: "offline_cached",
      original: normalized,
      english: normalized,
      preferred: { state: "ready", source: "original", transcript: normalized },
    });
    const wrongProvider = verifiedFixture("abcdefghijk", "caption").transcript;
    const wrongProviderCache = TranscriptWorkspaceResponseSchema.parse({
      ...cache,
      youtubeVideoId: "abcdefghijk",
      original: wrongProvider,
      english: wrongProvider,
      preferred: {
        state: "ready",
        source: "original",
        transcript: wrongProvider,
      },
    });
    if (scenario === "legacy") {
      await r625Player(page);
      await page.addInitScript(
        ({ userId, projectId, catalogId, media, version }) => {
          if (window !== window.top || window.location.origin === "null")
            return;
          localStorage.setItem(
            `vera:navigation:v1:${userId}:${projectId}`,
            JSON.stringify({
              schemaVersion: 1,
              current: {
                schemaVersion: 1,
                projectId,
                catalogVideoId: catalogId,
                youtubeVideoId: media,
                canonicalUrl: `https://www.youtube.com/watch?v=${media}`,
                title: "Offline cached source",
                transcriptVersionId: version,
                currentMs: 0,
                transcriptView: "preferred",
                query: "",
                matchIndex: 0,
              },
              backStack: [],
            }),
          );
        },
        {
          userId: desktopUserId,
          projectId: liveProject,
          catalogId: catalogVideo,
          media: liveVideo,
          version: liveVersion,
        },
      );
    }
    const prefix = `/api/projects/${liveProject}`;
    let localCacheReads = 0;
    let localSettled = 0;
    let cloudSourceReads = 0;
    const writes: string[] = [];
    const localPaths: string[] = [];
    let releaseLocal!: () => void;
    const localHeld = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    let cloudOnline = false;
    let sourceDenied = true;
    let preferredLanguage = scenario === "refused-language" ? "es" : "en";
    const playerRequests: string[] = [];
    const playerCommands: string[] = [];
    const playerListeners: string[] = [];
    if (scenario === "reconnect-switch") {
      await page.exposeFunction(
        "r728PlayerCommand",
        (media: string, command: string) => {
          if (command === "listening") playerListeners.push(media);
          if (["seekTo", "playVideo"].includes(command))
            playerCommands.push(`${media}:${command}`);
        },
      );
      await page.route("https://www.youtube-nocookie.com/embed/**", (route) => {
        const media = new URL(route.request().url()).pathname.split("/").pop()!;
        playerRequests.push(media);
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><body><script>
          window.addEventListener("message", ({data, source, origin}) => {
            const message = JSON.parse(data);
            if (message.event === "listening") {
              window.r728PlayerCommand?.(${JSON.stringify(media)}, "listening");
              source.postMessage(JSON.stringify({event: "onReady"}), origin);
            }
            if (message.event === "command") window.r728PlayerCommand?.(${JSON.stringify(media)}, message.func);
          });
        </script>`,
        });
      });
    }
    let reconnectStarted = 0;
    let reconnectSettled = 0;
    let releaseReconnect!: () => void;
    const reconnectHeld = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    let viewer = false;
    const nextSource = scopedVideo(
      liveProject,
      "abcdefghijk",
      liveItem,
      "Other source",
    );

    await installDesktopWorkspaceBridge(
      page,
      {
        async request(request) {
          const path = new URL(request.path, "http://fixture.invalid").pathname;
          if (request.method !== "GET" && !isKeywordRead(request.path))
            writes.push(request.path);
          if (
            scenario === "late-tab" &&
            request.target === "cloud" &&
            request.method === "POST" &&
            path === `${prefix}/library/seen`
          )
            return desktopFixtureReply(200, {
              previousSeenAt: null,
              seenAt: liveTime,
            });
          if (path === "/api/session/profile") {
            if (request.method === "PATCH") preferredLanguage = "en";
            return desktopFixtureReply(200, {
              id: desktopUserId,
              externalSubject: "cognito:fixture:r625-cache",
              handle: "cache_fixture",
              displayName: "Cache Fixture",
              preferredLanguage,
              createdAt: liveTime,
              updatedAt: liveTime,
            });
          }
          if (path === "/api/projects")
            return desktopFixtureReply(
              200,
              desktopProjectRows([liveProject, secondProject]).map((project) =>
                viewer && project.id === liveProject
                  ? { ...project, currentUserRole: "viewer" }
                  : project,
              ),
            );
          if (request.target === "cloud" && path === `${prefix}/videos`)
            return desktopFixtureReply(200, [
              {
                id: catalogVideo,
                youtubeVideoId: liveVideo,
                canonicalUrl: `https://www.youtube.com/watch?v=${liveVideo}`,
                title: "Offline cached source",
                createdAt: liveTime,
                updatedAt: liveTime,
              },
            ]);
          if (
            request.target === "local" &&
            path === `${prefix}/videos/${catalogVideo}/transcript`
          ) {
            localCacheReads++;
            localPaths.push(request.path);
            if (scenario.startsWith("late")) await localHeld;
            localSettled++;
            if (scenario === "missing" || scenario === "wrong-account")
              return desktopFixtureReply(
                scenario === "wrong-account" ? 403 : 503,
                {
                  error: {
                    code: "offline_transcript_not_authorized",
                    message: "Exact cache unavailable.",
                    retryable: false,
                  },
                },
              );
            return desktopFixtureReply(
              200,
              scenario === "wrong-project"
                ? { ...cache, projectId: liveItem }
                : scenario === "wrong-catalog"
                  ? { ...cache, catalogVideoId: liveItem }
                  : scenario === "wrong-provider"
                    ? wrongProviderCache
                    : cache,
            );
          }
          if (
            request.target === "cloud" &&
            path === `${prefix}/sources/${catalogVideo}`
          ) {
            cloudSourceReads++;
            if (cloudOnline) {
              if (scenario === "reconnect-switch") {
                reconnectStarted++;
                await reconnectHeld;
                reconnectSettled++;
              }
              return desktopFixtureReply(200, source);
            }
            return desktopFixtureReply(
              scenario === "denied" ||
                (scenario === "refused-language" && sourceDenied)
                ? 403
                : 503,
              {
                error: {
                  code: "unavailable",
                  message: "Cloud source unavailable in offline fixture.",
                  retryable: true,
                },
              },
            );
          }
          const catalog = desktopCatalogRead(request, liveProject, [
            source,
            nextSource,
          ]);
          if (catalog) return catalog;
          const otherCatalog = desktopCatalogRead(request, secondProject, []);
          if (otherCatalog) return otherCatalog;
          return desktopFixtureReply(404, {
            error: {
              code: "not_found",
              message: "Offline fixture unavailable.",
              retryable: false,
            },
          });
        },
      },
      [liveProject, secondProject],
    );

    if (scenario === "legacy") {
      // A stored pre-retirement navigation snapshot must not mount Review
      // or issue a transcript read. The explicit Sources entry still opens
      // the same exact verified cache, subject to current scope.
      await expect(
        page.getByRole("region", { name: "Research sources" }),
      ).toBeVisible();
      await expect(page.locator(".review-layout")).toHaveCount(0);
      await expect(
        page.getByRole("region", { name: "Source workspace" }),
      ).toHaveCount(0);
      expect(localCacheReads).toBe(0);
      expect(writes).toEqual([]);
    }
    await page
      .getByRole("region", { name: "Research sources" })
      .getByText("Offline cached source", { exact: true })
      .click();
    const workspace = page.getByRole("region", { name: "Source workspace" });
    const offline = workspace.getByRole("region", {
      name: "Verified offline transcript",
    });
    if (scenario === "refused-language") {
      await expect(workspace.getByRole("alert")).toBeVisible();
      expect(localCacheReads).toBe(0);
      const before = cloudSourceReads;
      sourceDenied = false;
      await page.locator("[data-acct-btn]").click();
      await page
        .getByRole("menuitem", { name: /Account and local setup/ })
        .click();
      await page
        .getByLabel("Preferred translation language")
        .selectOption("en");
      await page.getByRole("button", { name: "Save preference" }).click();
      await expect(page.getByText(/Saved en\./)).toBeVisible();
      await expect.poll(() => cloudSourceReads).toBeGreaterThan(before);
      await expect(workspace.getByRole("alert")).toBeVisible();
      expect(localCacheReads).toBe(0);
      await expect(offline).toHaveCount(0);
      expect(writes).toEqual(["/api/session/profile"]);
      await page.keyboard.press("Escape");
      await workspace.getByRole("button", { name: "Back to Sources" }).click();
      await page
        .getByRole("region", { name: "Research sources" })
        .getByText("Offline cached source", { exact: true })
        .click();
      await expect(offline).toContainText("Look closely now please");
      expect(localCacheReads).toBeGreaterThan(0);
      expect(writes).toEqual(["/api/session/profile"]);
      return;
    } else if (scenario.startsWith("late")) {
      await expect.poll(() => localCacheReads).toBeGreaterThan(0);
      if (scenario === "late") {
        await workspace
          .getByRole("button", { name: "Back to Sources" })
          .click();
        await page
          .getByRole("region", { name: "Research sources" })
          .getByText("Other source", { exact: true })
          .click();
        await expect(
          workspace.getByRole("heading", { name: "Other source" }),
        ).toBeAttached();
      } else if (scenario === "late-project") {
        await page
          .getByLabel("Target project", { exact: true })
          .selectOption(secondProject, { force: true });
        await expect(
          page.getByLabel("Target project", { exact: true }),
        ).toHaveValue(secondProject);
      } else if (scenario === "late-tab") {
        expect(writes).toEqual([]);
        await page.locator('[data-restab="library"]').click();
        await expect(
          page.getByRole("region", { name: "Research library" }),
        ).toBeVisible();
        // The explicit Library visit advances its cloud arrival marker. It
        // must occur before the held offline Source response is released.
        await expect
          .poll(() => [...writes])
          .toEqual([`${prefix}/library/seen`]);
      } else if (scenario === "late-role") {
        viewer = true;
        await page.locator("[data-acct-btn]").click();
        await page
          .getByRole("menuitem", { name: /Account and local setup/ })
          .click();
        await page.locator("details.local-setup-menu > summary").click();
        await page.getByRole("button", { name: "Refresh projects" }).click();
        await expect(
          page.getByLabel("Your role: Viewer, read only"),
        ).toBeVisible();
        await expect(
          page.getByLabel("Target project", { exact: true }),
        ).toHaveValue(liveProject);
        await expect(workspace).toHaveCount(0);
      } else {
        await page.locator("[data-acct-btn]").click();
        await page.getByRole("menuitem", { name: "Sign out" }).click();
        await expect(
          page.getByLabel("Target project", { exact: true }),
        ).toHaveCount(0);
      }
      releaseLocal();
      await expect.poll(() => localSettled).toBeGreaterThan(0);
      await expect(
        page.getByRole("region", { name: "Verified offline transcript" }),
      ).toHaveCount(0);
      await expect(
        page.getByText("Look closely now please", { exact: true }),
      ).toHaveCount(0);
    } else if (
      scenario === "legacy" ||
      scenario === "rebuilt" ||
      scenario === "reconnect" ||
      scenario === "reconnect-switch"
    ) {
      await expect(offline).toBeVisible();
      await expect(offline).toContainText("Look closely now please");
      await expect(offline).toContainText("read-only");
      await expect(offline).toContainText(liveVersion);
      await expect(offline.getByRole("button")).toHaveCount(0);
      await expect(
        page.getByLabel("YouTube source view", { exact: true }),
      ).toHaveCount(0);
      expect(localCacheReads).toBeGreaterThan(0);
      if (scenario === "reconnect") {
        cloudOnline = true;
        await expect(offline).toHaveCount(0, { timeout: 10000 });
        await expect(
          workspace.getByRole("heading", { name: "Offline cached source" }),
        ).toBeAttached();
      } else if (scenario === "reconnect-switch") {
        // Observe settlement on the renderer side of the synthetic IPC bridge,
        // not merely the server fixture releasing its held promise.
        await page.evaluate((path) => {
          const bridge = window.researchVideoDesktop;
          if (!bridge) throw new Error("Synthetic desktop bridge missing");
          const original = bridge.request.bind(bridge);
          const observeRequest = async (
            request: Parameters<typeof original>[0],
          ) => {
            try {
              return await original(request);
            } finally {
              if (
                request.target === "cloud" &&
                new URL(request.path, location.origin).pathname === path
              )
                Reflect.set(window, "r728ReconnectDelivered", true);
            }
          };
          if (!Reflect.set(bridge, "request", observeRequest))
            throw new Error("Could not install synthetic IPC observer");
        }, `${prefix}/sources/${catalogVideo}`);
        cloudOnline = true;
        await expect
          .poll(() => reconnectStarted, { timeout: 10000 })
          .toBeGreaterThan(0);
        try {
          await workspace
            .getByRole("button", { name: "Back to Sources" })
            .click();
          await page
            .getByRole("region", { name: "Research sources" })
            .getByText("Other source", { exact: true })
            .click();
          await expect(
            workspace.getByRole("heading", { name: "Other source" }),
          ).toBeAttached();
          await expect.poll(() => playerListeners).toContain("abcdefghijk");
          expect(reconnectSettled).toBe(0);
          expect(writes).toEqual([]);
        } finally {
          releaseReconnect();
        }
        await expect.poll(() => reconnectSettled).toBeGreaterThan(0);
        await expect
          .poll(() =>
            page.evaluate(() => Reflect.get(window, "r728ReconnectDelivered")),
          )
          .toBe(true);
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        // Inspect immediately after renderer settlement; a subsequent polling
        // refresh of B must not be able to conceal a stale A publication.
        expect(
          await workspace
            .getByRole("heading", { name: "Other source" })
            .count(),
        ).toBe(1);
        expect(
          await workspace
            .getByRole("heading", { name: "Offline cached source" })
            .count(),
        ).toBe(0);
        expect(await offline.count()).toBe(0);
        expect(
          await workspace
            .getByText("Look closely now please", { exact: true })
            .count(),
        ).toBe(0);
        const player = workspace.locator(
          'iframe[title="YouTube video player"]',
        );
        await expect(player).toHaveAttribute("src", /\/embed\/abcdefghijk\?/);
        expect(playerRequests).toContain("abcdefghijk");
        expect(playerRequests).not.toContain(liveVideo);
        expect(playerCommands).toEqual([]);
        expect(writes).toEqual([]);
      }
    } else {
      await expect(workspace.getByRole("alert")).toBeVisible();
      await expect(offline).toHaveCount(0);
      await expect(
        page.getByLabel("YouTube source view", { exact: true }),
      ).toHaveCount(0);
      if (scenario === "denied") expect(localCacheReads).toBe(0);
      else expect(localCacheReads).toBeGreaterThan(0);
    }
    expect(cloudSourceReads).toBeGreaterThan(0);
    expect(
      localPaths.every(
        (path) =>
          path ===
          `${prefix}/videos/${catalogVideo}/transcript?preferredLanguage=en`,
      ),
    ).toBe(true);
    expect(writes).toEqual(
      scenario === "late-tab" ? [`${prefix}/library/seen`] : [],
    );
    await expect(page.locator(".review-layout")).toHaveCount(0);
  });
}

// R625: independent transcript roles with synthetic, immutable publication
// identities. No translation, service calls or real media are involved.
const r625Id = (n: number) =>
  "019fbb95-cd76-7920-93fa-" + n.toString().padStart(12, "0");

function r625Publication(ready: boolean): PublishedClipEvidenceTracks {
  const normalized = normalizeTranscriptFixture(englishFixture);
  const originalId = r625Id(62501);
  const preferredId = r625Id(62502);
  const original = normalizeTranscriptFixture({
    track: {
      ...normalized.track,
      id: originalId,
      kind: "original",
      language: "ro",
      timingPrecision: "cue",
      contentSha256: "2".repeat(64),
    },
    segments: [
      {
        id: r625Id(62503),
        ordinal: 0,
        startMs: 1000,
        endMs: 2000,
        text: "Acesta este un exemplu.",
      },
    ],
  });
  const preferred = normalizeTranscriptFixture({
    track: {
      ...normalized.track,
      id: preferredId,
      kind: "translation",
      language: "es",
      sourceTrackId: originalId,
      timingPrecision: "estimated",
      contentSha256: "3".repeat(64),
    },
    segments: [
      {
        id: r625Id(62504),
        ordinal: 0,
        startMs: 1000,
        endMs: 2000,
        text: "Este es un ejemplo.",
      },
    ],
  });
  return PublishedClipEvidenceTracksSchema.parse({
    transcriptVersionId: liveVersion,
    preferredLanguage: "es",
    original,
    english: {
      ...normalized,
      track: { ...normalized.track, sourceTrackId: originalId },
    },
    ...(ready
      ? { preferred, preferredTranslationVersionId: r625Id(62505) }
      : {}),
  });
}

async function r625Player(page: Page) {
  await page.route("https://www.youtube-nocookie.com/embed/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><body><script>
        window.__receivedPlayerCommands = [];
        let attempts = 0;
        window.addEventListener("message", ({data, source, origin}) => {
          const message = JSON.parse(data);
          if (message.event === "listening" && ++attempts === 2) {
            source.postMessage(JSON.stringify({event: "onReady"}), origin);
          }
          if (message.event === "command") {
            window.__receivedPlayerCommands.push(message);
          }
        });
      </script>`,
    }),
  );
}

const r625Profile = {
  id: desktopUserId,
  externalSubject: "cognito:fixture:r625-language",
  handle: "r625_fixture",
  displayName: "R625 Fixture",
  preferredLanguage: "es",
  createdAt: liveTime,
  updatedAt: liveTime,
};

for (const role of [
  "original",
  "english",
  "preferred",
  "missing",
  "stale",
  "offline-stale-version",
] as const) {
  test(`desktop keyword worklist opens only exact published evidence (${role})`, async ({
    page,
  }) => {
    const publication = r625Publication(true);
    const track =
      role === "original"
        ? publication.original!
        : role === "preferred"
          ? publication.preferred!
          : publication.english;
    const alias =
      role === "original"
        ? "exemplu"
        : role === "preferred"
          ? "ejemplo"
          : "fixture";
    const seekMs = role === "original" || role === "preferred" ? 1000 : 300;
    const timingPrecision = track.track.timingPrecision;
    const evidence = {
      keywordId: r625Id(62510),
      aliasId: r625Id(62511),
      trackId: role === "missing" ? r625Id(62512) : track.track.id,
      language: track.track.language,
      segmentIds: [track.segments[0]!.id],
      startMs: seekMs,
      endMs: seekMs + 400,
      timingPrecision,
      context: track.segments[0]!.text,
    };
    const artifact = ProjectKeywordMatchArtifactSchema.parse({
      schemaVersion: 1,
      projectId: liveProject,
      projectVideoId: catalogVideo,
      transcriptVersionId: role === "stale" ? r625Id(62513) : liveVersion,
      keywordSetVersion: 1,
      scannerSchemaVersion: 1,
      occurrences: [
        {
          id: r625Id(62514),
          keywordId: evidence.keywordId,
          startMs: evidence.startMs,
          endMs: evidence.endMs,
          timingPrecision,
          evidence: [evidence],
        },
      ],
    });
    const bytes = JSON.stringify(artifact);
    const descriptor = {
      objectKey: "fixture/keyword.json",
      objectVersionId: "synthetic-version",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: Buffer.byteLength(bytes),
      schemaVersion: 1,
    };
    const scanId = r625Id(62515);
    const actor = {
      userId: desktopUserId,
      handle: r625Profile.handle,
      displayName: r625Profile.displayName,
    };
    const catalog = ProjectKeywordCatalogSchema.parse({
      projectId: liveProject,
      keywordSetVersion: 1,
      counts: {
        updating: false,
        pendingSourceCount: 0,
        failedSourceCount: 0,
        notCurrentSourceCount: 0,
        countedSourceCount: 1,
      },
      phraseConflicts: [],
      suggestions: [],
      keywords: [
        {
          id: evidence.keywordId,
          projectId: liveProject,
          label: "Fixture",
          enabled: true,
          version: 1,
          createdBy: actor,
          createdAt: liveTime,
          updatedAt: liveTime,
          matchCount: 1,
          sourceCount: 1,
          aliases: [
            {
              id: evidence.aliasId,
              projectId: liveProject,
              keywordId: evidence.keywordId,
              language: evidence.language,
              phrase: alias,
              normalizedPhrase: alias,
              enabled: true,
              version: 1,
              createdBy: actor,
              createdAt: liveTime,
              updatedAt: liveTime,
            },
          ],
        },
      ],
    });
    const worklist = ProjectVideoWorklistItemSchema.parse({
      ...processingWorklistItem(
        liveProject,
        CreateTranscriptionBatchResponseSchema.parse(
          fakeBatch(liveProject, liveBatch, liveVideo, "transcribing"),
        ).items[0]!,
      ),
      activeTranscriptVersionId: liveVersion,
      processing: { state: "ready", attempt: 1, updatedAt: liveTime },
      keywordScan: {
        projectId: liveProject,
        projectVideoId: catalogVideo,
        scanId,
        status: role === "stale" ? "stale" : "current",
        transcriptVersionId: artifact.transcriptVersionId,
        keywordSetVersion: 1,
        scannerSchemaVersion: 1,
        occurrenceCount: 1,
        matchedKeywordCount: 1,
        approvedKeywordCount: 1,
        artifact: descriptor,
        completedAt: liveTime,
      },
    });
    const source = scopedVideo(
      liveProject,
      liveVideo,
      catalogVideo,
      "R625 keyword source",
    );
    const prefix = `/api/projects/${liveProject}`;
    let artifactReads = 0;
    let offlineReads = 0;
    const writes: string[] = [];
    await r625Player(page);
    const downloadUrl = `${webOrigin}/r625-keyword-artifact.json`;
    await page.route(downloadUrl, (route) => {
      artifactReads++;
      return route.fulfill({ contentType: "application/json", body: bytes });
    });
    await installDesktopWorkspaceBridge(page, {
      request(request) {
        const path = new URL(request.path, "http://fixture.invalid").pathname;
        if (path === "/api/session/profile")
          return desktopFixtureReply(200, r625Profile);
        if (path === "/api/projects")
          return desktopFixtureReply(200, desktopProjectRows([liveProject]));
        if (role === "offline-stale-version") {
          if (
            request.target === "cloud" &&
            path === `${prefix}/sources/${catalogVideo}`
          )
            return desktopFixtureReply(503, {
              error: {
                code: "unavailable",
                message: "Cloud source unavailable.",
                retryable: true,
              },
            });
          if (
            request.target === "local" &&
            path === `${prefix}/videos/${catalogVideo}/transcript`
          ) {
            offlineReads++;
            const cachedEnglish = verifiedFixture(
              liveVideo,
              "caption",
            ).transcript;
            return desktopFixtureReply(
              200,
              TranscriptWorkspaceResponseSchema.parse({
                schemaVersion: 1,
                projectId: liveProject,
                catalogVideoId: catalogVideo,
                youtubeVideoId: liveVideo,
                transcriptVersionId: r625Id(62513),
                source: "verified-local-cache",
                catalogState: "offline_cached",
                // A schema-valid English workspace with the requested Spanish
                // preference, but the wrong pinned transcript version.
                original: cachedEnglish,
                english: cachedEnglish,
                preferred: { state: "needs_translation", targetLanguage: "es" },
              }),
            );
          }
        }
        if (
          request.target === "cloud" &&
          (request.method === "GET" || isKeywordRead(request.path))
        ) {
          if (path === `${prefix}/worklist`)
            return desktopFixtureReply(200, { items: [worklist], total: 1 });
          if (path === `${prefix}/keywords`)
            return desktopFixtureReply(200, catalog);
          if (path === `${prefix}/local-processing`)
            return desktopFixtureReply(200, {
              projectId: liveProject,
              policy: { state: "automatic", version: 1 },
              workload: {
                queuedJobs: 0,
                activeJobs: 0,
                queuedKnownDurationMs: 0,
                activeKnownDurationMs: 0,
                queuedUnknownDurationCount: 0,
                activeUnknownDurationCount: 0,
                unprocessedActiveVideoCount: 0,
              },
            });
          if (path === `${prefix}/keyword-scans/${scanId}/artifact-download`)
            return desktopFixtureReply(200, {
              scanId,
              artifact: descriptor,
              downloadUrl,
              expiresAt: liveTime,
            });
          if (path === `${prefix}/transcripts/clip-evidence/${liveVideo}`)
            return desktopFixtureReply(200, publication);
          const read = desktopCatalogRead(request, liveProject, [source]);
          if (read) return read;
        }
        if (request.method !== "GET" && path === `${prefix}/items`)
          writes.push(path);
        return desktopFixtureReply(404, {});
      },
    });
    await page
      .getByRole("button", { name: "Show verified keyword evidence" })
      .click();
    await page
      .locator(".keyword-context-button")
      .filter({ hasText: evidence.context })
      .click();
    const view = page.getByLabel("YouTube source view", { exact: true });
    if (role === "offline-stale-version") {
      await expect(
        page
          .getByRole("region", { name: "Source workspace" })
          .getByRole("alert"),
      ).toContainText("does not match the selected source or language");
      expect(offlineReads).toBeGreaterThan(0);
      await expect(
        page.getByRole("region", { name: "Verified offline transcript" }),
      ).toHaveCount(0);
      await expect(view).toHaveCount(0);
      expect(artifactReads).toBe(1);
      expect(writes).toEqual([]);
      await expect(page.locator(".review-layout")).toHaveCount(0);
      return;
    }
    await expect(view).toBeVisible();
    const player = view.frameLocator('iframe[title="YouTube video player"]');
    const seeks = () =>
      player.locator("body").evaluate((body) => {
        const commands = Reflect.get(
          body.ownerDocument.defaultView!,
          "__receivedPlayerCommands",
        ) as Array<{ func?: string; args?: unknown[] }> | undefined;
        return (commands ?? [])
          .filter((command) => command.func === "seekTo")
          .map((command) => command.args?.[0]);
      });
    if (role === "missing" || role === "stale") {
      await expect(
        view.getByText(
          "The matched evidence track is not available in this exact published transcript.",
        ),
      ).toBeVisible();
      expect(await seeks()).toEqual([]);
    } else {
      await expect(
        view.getByText(
          `Opened verified keyword evidence with ${timingPrecision} timing.`,
        ),
      ).toBeVisible();
      await expect(
        view.getByRole("textbox", { name: "Search transcript" }),
      ).toHaveValue(alias);
      await expect(view.getByRole("document")).toContainText(evidence.context);
      await expect.poll(seeks).toEqual([seekMs / 1000]);
    }
    expect(artifactReads).toBe(1);
    expect(writes).toEqual([]);
    await expect(page.locator(".review-layout")).toHaveCount(0);
  });
}

for (const ready of [false, true]) {
  test(`desktop preferred evidence ${ready ? "authorizes exact logging" : "refuses logging before any write"}`, async ({
    page,
  }) => {
    const publication = r625Publication(ready);
    const source = scopedVideo(
      liveProject,
      liveVideo,
      catalogVideo,
      "R625 language source",
    );
    const prefix = `/api/projects/${liveProject}`;
    const writes: unknown[] = [];
    await r625Player(page);
    await installDesktopWorkspaceBridge(page, {
      request(request) {
        const path = new URL(request.path, "http://fixture.invalid").pathname;
        if (path === "/api/session/profile")
          return desktopFixtureReply(200, r625Profile);
        if (path === "/api/projects")
          return desktopFixtureReply(200, desktopProjectRows([liveProject]));
        if (
          request.target === "cloud" &&
          (request.method === "GET" || isKeywordRead(request.path))
        ) {
          if (path === `${prefix}/transcripts/clip-evidence/${liveVideo}`)
            return desktopFixtureReply(200, publication);
          const read = desktopCatalogRead(request, liveProject, [source]);
          if (read) return read;
        }
        if (request.method === "POST" && path === `${prefix}/items`) {
          const body = JSON.parse(request.body ?? "{}");
          writes.push(body);
          return desktopFixtureReply(
            201,
            LibraryItemSchema.parse({
              id: liveItem,
              projectId: liveProject,
              sourceId: catalogVideo,
              createdBy: desktopUserId,
              kind: "clip",
              version: 1,
              content: {
                startMs: body.clip.selection.exportStartMs,
                endMs: body.clip.selection.exportEndMs,
                text: "Synthetic range",
              },
              notes: body.clip.notes,
              topics: [],
              createdAt: liveTime,
              updatedAt: liveTime,
            }),
          );
        }
        return desktopFixtureReply(404, {});
      },
    });
    await page
      .getByRole("region", { name: "Research sources" })
      .getByText("R625 language source", { exact: true })
      .click();
    const view = page.getByLabel("YouTube source view", { exact: true });
    const transcript = view.getByRole("document");
    await expect(transcript).toContainText(
      ready ? "Este es un ejemplo." : "This fixture has accurate word timing.",
    );
    const rail = view.getByRole("complementary", { name: "Player" });
    await rail.getByRole("button", { name: "Mark In at playhead" }).click();
    await rail.getByRole("slider", { name: "Seek" }).press("ArrowRight");
    await rail.getByRole("button", { name: "Mark Out at playhead" }).click();
    const tools = rail.locator('[data-f="tools"]');
    await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
      "0:00.0",
    );
    await expect(tools.getByRole("textbox", { name: /^Out time/ })).toHaveValue(
      "0:05.0",
    );
    await rail.getByLabel("Speech status").selectOption("speech");
    await rail.getByLabel("Attach verified overlapping transcript").check();
    const log = tools.getByRole("button", { name: /Log clip/ });
    if (ready) {
      await expect(log).toBeEnabled();
      await log.click();
      await expect(
        rail.getByText(
          "Logged to Desktop Sources project. No export was requested.",
        ),
      ).toBeVisible();
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        sourceId: catalogVideo,
        publication: {
          transcriptVersionId: liveVersion,
          preferredTranslationVersionId:
            publication.preferredTranslationVersionId,
        },
        clip: {
          selection: {
            speechStatus: "speech",
            sourceStartMs: 0,
            sourceEndMs: 5000,
          },
        },
      });
    } else {
      await expect(
        rail.getByText(
          /Logging requires the verified preferred-language transcript/,
        ),
      ).toBeVisible();
      await expect(log).toBeDisabled();
      await transcript.press("c");
      await expect(log).toBeDisabled();
      expect(writes).toEqual([]);
    }
    await expect(page.locator(".review-layout")).toHaveCount(0);
  });
}

// The same test-only harness is overlaid on the pinned merge base by the
// timing comparison runner. Each repeat gets a fresh context and empty catalog.
for (const runtime of ["desktop", "hosted"] as const) {
  test(`R715 controlled timings ${runtime}`, async ({ page }) => {
    test.skip(
      !process.env.R715_TIMING,
      "Explicit repeated timing comparison only",
    );
    const baseline = process.env.R715_TIMING === "baseline";
    await page.setViewportSize({ width: 1280, height: 800 });
    const prefix = `/api/projects/${liveProject}`;
    const url = `https://www.youtube.com/watch?v=${liveVideo}`;
    const rows: LibrarySource[] = [];
    const source = scopedVideo(
      liveProject,
      liveVideo,
      catalogVideo,
      "Timing fixture video",
    );
    let providerMs = 0;
    let sourceRead = false;
    let detailsRead = false;
    let sourceReleased = false;
    let detailsReleased = false;
    let workerStarted = false;
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const requests: string[] = [];
    const pause = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    const injectProvider = async () => {
      const start = performance.now();
      await pause(600);
      providerMs = performance.now() - start;
    };
    async function fixture(request: DesktopFixtureRequest) {
      const path = new URL(request.path, "http://fixture.invalid").pathname;
      if (path === "/api/session/profile")
        return desktopFixtureReply(200, {
          id: desktopUserId,
          externalSubject: "cognito:fixture:timing",
          handle: "timing_researcher",
          displayName: "Timing Researcher",
          preferredLanguage: "en",
          createdAt: liveTime,
          updatedAt: liveTime,
        });
      if (path === "/api/projects")
        return desktopFixtureReply(200, desktopProjectRows([liveProject]));
      if (request.method === "POST" && path === prefix + "/videos/preflight") {
        requests.push("preflight");
        expect(baseline).toBe(true);
        const { inputs, ...options } = JSON.parse(request.body ?? "{}");
        expect(inputs).toEqual([url]);
        await injectProvider();
        return desktopFixtureReply(200, {
          projectId: liveProject,
          options,
          items: [
            {
              input: url,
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
        });
      }
      if (
        request.method === "POST" &&
        path === prefix + "/transcription-batches"
      ) {
        requests.push("admission");
        const body = JSON.parse(request.body ?? "{}");
        expect(body.inputs).toEqual([url]);
        if (!baseline) {
          expect(body.reviewId).toBeUndefined();
          await injectProvider();
        }
        rows.push(source);
        const receipt = fakeBatch(
          liveProject,
          liveBatch,
          liveVideo,
          "transcribing",
        );
        return desktopFixtureReply(201, {
          ...receipt,
          batch: { ...receipt.batch, name: body.name, priority: body.priority },
        });
      }
      if (path === prefix + "/sources/youtube-lookup") requests.push("lookup");
      if (path === prefix + "/sources/" + catalogVideo) {
        sourceRead = true;
        await pause(4000);
        sourceReleased = true;
      }
      if (path === prefix + "/sources/" + catalogVideo + "/youtube-details") {
        detailsRead = true;
        await pause(4000);
        detailsReleased = true;
      }
      if (path === prefix + "/transcripts/clip-evidence/" + liveVideo) {
        workerStarted = true;
        await workerGate;
        return desktopFixtureReply(404, {});
      }
      return (
        desktopCatalogRead(request, liveProject, rows) ??
        desktopFixtureReply(404, {})
      );
    }
    await page.addInitScript(() => {
      document.addEventListener("input", (event) => {
        const target = event.target;
        if (
          target instanceof HTMLInputElement &&
          target.value.includes("youtu.be/")
        )
          Reflect.set(window, "__r715Paste", performance.now());
      });
      const original = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (
          response.ok &&
          response.url.endsWith("/transcription-batches") &&
          (args[1]?.method === "POST" ||
            (args[0] instanceof Request && args[0].method === "POST"))
        )
          Reflect.set(window, "__r715Admission", performance.now());
        return response;
      };
    });
    if (runtime === "desktop") {
      await page.route("https://www.youtube-nocookie.com/embed/**", (route) => {
        expect(new URL(route.request().url()).pathname).toBe(
          "/embed/" + liveVideo,
        );
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><body><script>
          window.addEventListener("message", ({ data, source, origin }) => {
            const message = JSON.parse(data);
            if (message.event === "listening")
              source.postMessage(JSON.stringify({event:"onReady",info:{duration:4000}}), origin);
            if (message.event === "command" && message.func === "playVideo") {
              document.body.dataset.played = "true";
              source.postMessage(JSON.stringify({info:{playerState:1}}), origin);
            }
          });
        </script>`,
        });
      });
      await installDesktopWorkspaceBridge(page, { request: fixture });
      await page.evaluate(() => {
        const bridge = Reflect.get(window, "researchVideoDesktop") as {
          request(input: {
            method: string;
            path: string;
          }): Promise<{ status: number }>;
        };
        const original = bridge.request.bind(bridge);
        bridge.request = async (input) => {
          const response = await original(input);
          if (
            input.method === "POST" &&
            input.path.endsWith("/transcription-batches") &&
            response.status === 201
          )
            Reflect.set(window, "__r715Admission", performance.now());
          return response;
        };
      });
    } else {
      await page.route("**/cloud-api/api/projects/**", async (route) => {
        const request = route.request();
        const response = await fixture({
          target: "cloud",
          method: request.method(),
          path: request.url().split("/cloud-api")[1]!,
          ...(request.postData() ? { body: request.postData()! } : {}),
        });
        return route.fulfill(response);
      });
      await connectFakeProject(page);
    }
    try {
      await page
        .getByRole("button", { name: "+ Add source", exact: true })
        .click();
      const add = page.getByRole("dialog", {
        name: "Add a source",
        exact: true,
      });
      await add
        .getByLabel("Link", { exact: true })
        .fill("https://youtu.be/" + liveVideo);
      const submitAt = await page.evaluate(() => performance.now());
      await add
        .getByRole("button", { name: "Add source", exact: true })
        .click();
      if (baseline) {
        const bulk = page.getByRole("dialog", {
          name: "Add a source — Bulk add",
        });
        await bulk.getByRole("button", { name: "Preflight 1" }).click();
        const create = bulk.getByRole("button", { name: "Create batch" });
        await expect(create).toBeEnabled();
        await create.click();
        await expect(bulk).toHaveCount(0);
      }
      // Adding stays on Sources (#1176): open the row the way a person would.
      if (!baseline || runtime === "hosted")
        await page
          .getByRole("button", { name: "Timing fixture video", exact: true })
          .click();
      await expect(page.locator(".video-rail-embed")).toHaveAttribute(
        "data-player-state",
        "ready",
        { timeout: 20_000 },
      );
      await page
        .getByRole("complementary", { name: "Player" })
        .getByRole("button", { name: "Play", exact: true })
        .click();
      if (runtime === "desktop")
        await expect(
          page
            .frameLocator('iframe[title="YouTube video player"]')
            .locator("body"),
        ).toHaveAttribute("data-played", "true");
      else {
        await expect
          .poll(() => page.evaluate(() => Reflect.get(window, "__playCalls")))
          .toBe(1);
        const players = await page.evaluate(() =>
          (
            Reflect.get(window, "__mockPlayers") as {
              videoId: string;
              destroyed: boolean;
              overlapped: boolean;
            }[]
          ).map(({ videoId, destroyed, overlapped }) => ({
            videoId,
            destroyed,
            overlapped,
          })),
        );
        expect(players.map(({ videoId }) => videoId)).toEqual(
          players.map(() => liveVideo),
        );
        expect(players.some(({ overlapped }) => overlapped)).toBe(false);
        expect(players.filter(({ destroyed }) => !destroyed)).toEqual([
          { videoId: liveVideo, destroyed: false, overlapped: false },
        ]);
      }
      const clock = await page.evaluate(() => ({
        paste: Number(Reflect.get(window, "__r715Paste")),
        admission: Number(Reflect.get(window, "__r715Admission")),
        ready: performance.now(),
      }));
      expect(
        Number.isFinite(clock.paste) && Number.isFinite(clock.admission),
      ).toBe(true);
      expect(clock.paste).toBeLessThanOrEqual(submitAt);
      expect(submitAt).toBeLessThan(clock.admission);
      expect(clock.admission).toBeLessThan(clock.ready);
      expect(requests).toEqual(
        baseline
          ? ["lookup", "preflight", "admission"]
          : ["lookup", "admission"],
      );
      if (!baseline) {
        expect(sourceReleased).toBe(false);
        expect(detailsReleased).toBe(false);
      }
      expect(providerMs).toBeGreaterThanOrEqual(590);
      await expect
        .poll(() => sourceRead && detailsRead && workerStarted)
        .toBe(true);
      console.log(
        "R715_TIMING " +
          JSON.stringify({
            runtime,
            baseline,
            pasteMs: clock.ready - clock.paste,
            submitMs: clock.ready - submitAt,
            admissionMs: clock.ready - clock.admission,
            providerMs,
            userSteps: baseline ? (runtime === "hosted" ? 4 : 3) : 1,
          }),
      );
      releaseWorker();
      await expect
        .poll(() => sourceReleased && detailsReleased, { timeout: 10_000 })
        .toBe(true);
    } finally {
      releaseWorker();
    }
  });
}
