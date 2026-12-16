import { webOrigin } from "./web-origin.ts";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import {
  ExportStoragePreflightSchema,
  ExportStorageSafetyReserveBytes,
  LocalClipLibraryPageSchema,
  type DesktopApiRequest,
  type DesktopApiResponse,
} from "@research-video/contracts";
import { resolveExportSettings } from "@research-video/export-settings";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const otherProjectId = "019fbb95-cd76-7920-93fa-e23ba755ee44";
const clipId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const otherClipId = "019fbb95-cd76-7920-93fa-e23ba755ee45";
const nativeTrackId = "019fbb95-cd76-7920-93fa-e23ba755ee46";
const englishTrackId = "019fbb95-cd76-7920-93fa-e23ba755ee47";
const now = "2026-11-20T12:00:00.000Z";
const relinkText =
  "The original video file for this clip can't be found on this Mac. Relink it in the Library, then export again.";

function libraryPage(project: string, id: string) {
  return LocalClipLibraryPageSchema.parse({
    projectId: project,
    entries: [
      {
        clip: {
          id,
          projectId: project,
          catalogVideoId: "019fbb95-cd76-7920-93fa-e23ba755ee48",
          video: {
            youtubeVideoId: "abcdefghijk",
            canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
            title: "Synthetic clip",
            sourceLanguage: "es",
          },
          selection: {
            trackId: nativeTrackId,
            transcriptVersion: 1,
            firstSegmentId: "019fbb95-cd76-7920-93fa-e23ba755ee49",
            lastSegmentId: "019fbb95-cd76-7920-93fa-e23ba755ee50",
            transcriptStartMs: 1000,
            transcriptEndMs: 11000,
            exportStartMs: 0,
            exportEndMs: 12000,
            text: "Synthetic selection",
            timingPrecision: "cue",
          },
          languageEvidence: {
            schemaVersion: 2,
            native: {
              role: "native",
              language: "es",
              text: "Texto",
              trackId: nativeTrackId,
              trackVersion: 1,
              timingPrecision: "cue",
            },
            english: {
              role: "english",
              language: "en",
              text: "Text",
              trackId: englishTrackId,
              trackVersion: 1,
              sourceTrackId: nativeTrackId,
              timingPrecision: "cue",
            },
          },
          englishText: "Text",
          originalText: "Texto",
          notes: "",
          tags: [],
          researchStatus: "candidate",
          exportStatus: "not_requested",
          createdBy: "019fbb95-cd76-7920-93fa-e23ba755ee36",
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
        currentLeaves: [],
        hasMoreLeaves: false,
        completedVersionCount: 0,
        recentArtifactVersions: [],
      },
    ],
    syncCursor: "9",
    fetchedAt: now,
    query: { limit: 25, completed: "any" },
    freshness: "fresh",
    cachedAt: now,
    cacheCoverage: "cached_subset",
    selectedClipIds: [id],
    localAvailability: [],
  });
}

function response(status: number, value: unknown): DesktopApiResponse {
  return {
    status,
    body: JSON.stringify(value),
    contentType: "application/json",
  };
}

function error(status: number, code: string, message: string) {
  return response(status, { error: { code, message, retryable: false } });
}

const relink = () =>
  error(409, "local_original_relink_required", "Relink it, then export again.");

function readyPreflight() {
  const preview = resolveExportSettings({
    context: "logged",
    sourceLanguageClass: "foreign",
    useApplicationDefault: true,
    resolvedAt: now,
  });
  const knownRequiredBytes = ExportStorageSafetyReserveBytes + 300;
  return response(
    200,
    ExportStoragePreflightSchema.parse({
      schemaVersion: 1,
      projectId,
      preflightFingerprint: "a".repeat(64),
      checkedAt: now,
      availableBytes: knownRequiredBytes + 100,
      uniqueSourceCount: 1,
      sourceSharingAssurance: "same_worker_profile_only",
      knownSourceBytes: 100,
      unknownSourceCount: 0,
      outputEstimatedBytes: 100,
      promotionReserveBytes: 100,
      activeCheckpointReserveBytes: 0,
      safetyReserveBytes: ExportStorageSafetyReserveBytes,
      knownRequiredBytes,
      decision: "ready",
      items: [
        {
          clipId,
          sourceLanguageClass: "foreign",
          resolvedSettingsSnapshot: preview.snapshot,
          outputEstimatedBytes: 100,
        },
      ],
    }),
  );
}

async function mount(
  page: Page,
  preflight: (request: DesktopApiRequest) => Promise<DesktopApiResponse>,
) {
  const requests: DesktopApiRequest[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const pages = new Map([
    [projectId, libraryPage(projectId, clipId)],
    [otherProjectId, libraryPage(otherProjectId, otherClipId)],
  ]);
  await page.exposeFunction(
    "fixtureRequest",
    async (request: DesktopApiRequest) => {
      requests.push(request);
      for (const [project, payload] of pages) {
        const prefix = `/api/projects/${project}/clip-library`;
        if (request.path === prefix + "/latest" && request.method === "GET")
          return response(200, payload);
        if (
          request.path === prefix + "/export-preflight" &&
          request.method === "POST"
        )
          return preflight(request);
      }
      if (request.path === "/api/artifact-roots" && request.method === "GET")
        return response(200, { roots: [] });
      throw new Error("Unexpected fixture request: " + request.path);
    },
  );
  const fixtureUrl =
    "/@fs" +
    fileURLToPath(new URL("./fixtures/export-preflight.ts", import.meta.url));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== webOrigin ||
      /^\/(cloud-api|local-agent)(\/|$)/.test(url.pathname)
    )
      return route.abort();
    if (url.pathname === "/__test-export-preflight")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body><div id="root"></div>
<script type="module">
import { injectIntoGlobalHook } from "/@react-refresh";
injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => (type) => type;
window.__vite_plugin_react_preamble_installed__ = true;
await import(${JSON.stringify(fixtureUrl)});
</script></body></html>`,
      });
    return route.continue();
  });
  await page.goto("/__test-export-preflight");
  await expect(
    page.getByRole("button", { name: "Preflight 1 clip" }),
  ).toBeEnabled();
  return { requests, pageErrors };
}

function assertPreflight(
  request: DesktopApiRequest,
  project: string,
  id: string,
) {
  expect(request).toMatchObject({
    target: "local",
    method: "POST",
    path: `/api/projects/${project}/clip-library/export-preflight`,
  });
  expect(JSON.parse(request.body!)).toEqual({
    clipIds: [id],
    settingsSelection: { base: "context_default", overrides: {} },
  });
}

async function assertNoSubmit(page: Page, requests: DesktopApiRequest[]) {
  await expect(
    page.getByRole("button", { name: /Submit durable/ }),
  ).toHaveCount(0);
  expect(
    requests.filter((request) => /\/exports(?:\/|$)/.test(request.path)),
  ).toEqual([]);
}

test("export preflight relink alert, retry, ordinary errors and malformed JSON", async ({
  page,
}) => {
  const replies = [
    relink(),
    error(409, "conflict", "Ordinary storage conflict."),
    error(404, "not_found", "Clip candidate not found"),
    { status: 409, body: "not JSON", contentType: "application/json" },
    error(500, "local_original_relink_required", "Ordinary server failure."),
  ];
  const { requests, pageErrors } = await mount(page, async (request) => {
    assertPreflight(request, projectId, clipId);
    const next = replies.shift();
    if (!next) throw new Error("Unexpected additional preflight");
    return next;
  });
  const button = page.getByRole("button", { name: "Preflight 1 clip" });
  const message = page.locator(".clip-queue > .form-message");
  await button.click();
  await expect(message).toHaveAttribute("role", "alert");
  await expect(page.getByRole("alert")).toHaveText(relinkText);
  await expect(
    page.getByText("Relink it, then export again.", { exact: true }),
  ).toHaveCount(0);
  await expect(button).toBeEnabled();
  await expect(
    page.getByRole("checkbox", { name: "Select Synthetic clip" }),
  ).toBeChecked();
  await assertNoSubmit(page, requests);
  for (const copy of [
    "Ordinary storage conflict.",
    "Clip candidate not found",
    "Unable to preflight export.",
    "Ordinary server failure.",
  ]) {
    await button.click();
    await expect(message).toHaveAttribute("role", "status");
    await expect(message).toHaveText(copy);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(button).toBeEnabled();
    await assertNoSubmit(page, requests);
  }
  expect(replies).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

test("export preflight relink ignores a delayed old-project response", async ({
  page,
}) => {
  let release!: (value: DesktopApiResponse) => void;
  const delayed = new Promise<DesktopApiResponse>((resolve) => {
    release = resolve;
  });
  const { requests, pageErrors } = await mount(page, async (request) => {
    if (request.path.includes(projectId)) {
      assertPreflight(request, projectId, clipId);
      return delayed;
    }
    assertPreflight(request, otherProjectId, otherClipId);
    return error(404, "not_found", "New project status.");
  });
  const button = page.getByRole("button", { name: "Preflight 1 clip" });
  const message = page.locator(".clip-queue > .form-message");
  try {
    await button.click();
    await expect(button).toBeDisabled();
    await expect
      .poll(() =>
        requests.some(
          (request) =>
            request.path ===
            `/api/projects/${projectId}/clip-library/export-preflight`,
        ),
      )
      .toBe(true);
    await page.getByRole("button", { name: "Switch fixture project" }).click();
    await expect(button).toBeEnabled();
    await button.click();
    await expect(message).toHaveText("New project status.");
    release(relink());
    // Wait until the real bridge promise returned, then give the renderer
    // a chance to parse the response and commit any (incorrect) stale state.
    await page.waitForFunction(
      (path) =>
        (
          window as unknown as { fixtureCompleted: string[] }
        ).fixtureCompleted.includes(path),
      `/api/projects/${projectId}/clip-library/export-preflight`,
    );
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(message).toHaveAttribute("role", "status");
    await expect(message).toHaveText("New project status.");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(button).toBeEnabled();
    await assertNoSubmit(page, requests);
    expect(pageErrors).toEqual([]);
  } finally {
    release(relink());
  }
});

test("export preflight relink clears a previously reviewed export", async ({
  page,
}) => {
  const replies = [readyPreflight(), relink()];
  const { requests, pageErrors } = await mount(page, async (request) => {
    assertPreflight(request, projectId, clipId);
    const next = replies.shift();
    if (!next) throw new Error("Unexpected additional preflight");
    return next;
  });
  const button = page.getByRole("button", { name: "Preflight 1 clip" });
  await button.click();
  const submit = page.getByRole("button", { name: /Submit durable/ });
  await expect(submit).toBeDisabled();
  await page
    .getByRole("checkbox", { name: /I confirm I am authorized/ })
    .check();
  await expect(submit).toBeEnabled();
  await button.click();
  await expect(page.getByRole("alert")).toHaveText(relinkText);
  await assertNoSubmit(page, requests);
  await expect(button).toBeEnabled();
  expect(replies).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});
