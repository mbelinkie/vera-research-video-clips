import { webOrigin } from "./web-origin.ts";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import {
  ClipLibraryExportSubmissionSchema,
  ExportStoragePreflightSchema,
  ExportStorageSafetyReserveBytes,
  LocalClipLibraryPageSchema,
  LocalClipLibrarySelectionSchema,
  UpdateLocalClipLibrarySelectionSchema,
  type ClipCandidate,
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

function readyPreflight(unknown = false) {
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
      unknownSourceCount: unknown ? 1 : 0,
      outputEstimatedBytes: 100,
      promotionReserveBytes: 100,
      activeCheckpointReserveBytes: 0,
      safetyReserveBytes: ExportStorageSafetyReserveBytes,
      knownRequiredBytes,
      decision: unknown ? "confirmation_required" : "ready",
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
  detail = false,
  acceptSubmission = false,
  rejectSelection = false,
) {
  const requests: DesktopApiRequest[] = [];
  const setupTargets: string[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.exposeFunction("fixtureChooseSetupTarget", (target: string) => {
    setupTargets.push(target);
    return { activeComponents: [] };
  });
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
        if (
          request.path ===
            `/api/projects/${project}/clips/${payload.entries[0]!.clip.id}` &&
          request.method === "GET"
        )
          return response(200, payload.entries[0]!.clip);
        if (
          request.path === `/api/projects/${project}/export-presets` &&
          request.method === "GET"
        )
          return response(200, { projectPresets: [], personalPresets: [] });
        if (request.path === prefix + "/exports" && request.method === "POST") {
          if (!acceptSubmission) return relink();
          const clip = payload.entries[0]!.clip;
          const settings = ExportStoragePreflightSchema.parse(
            JSON.parse(readyPreflight().body!),
          ).items[0]!.resolvedSettingsSnapshot.settings;
          const receipt = ClipLibraryExportSubmissionSchema.parse({
            kind: "individual",
            request: {
              id: "019fbb95-cd76-7920-93fa-e23ba755ee51",
              jobId: "019fbb95-cd76-7920-93fa-e23ba755ee52",
              mode: "logged",
              projectId: project,
              clipId: clip.id,
              video: clip.video,
              selection: clip.selection,
              sourceLanguageClass: "foreign",
              preset: { presetVersion: 1, name: "Editing MP4", settings },
              state: "queued",
              createdAt: now,
              updatedAt: now,
            },
          });
          clip.exportStatus = "queued";
          clip.version++;
          return response(201, receipt);
        }
        if (
          request.path === prefix + "/selection" &&
          request.method === "PUT"
        ) {
          const command = UpdateLocalClipLibrarySelectionSchema.parse(
            JSON.parse(request.body!),
          );
          expect(request.target).toBe("local");
          expect(command.pageClipIds).toEqual([payload.entries[0]!.clip.id]);
          if (rejectSelection)
            return error(409, "conflict", "Selection rejected.");
          payload.selectedClipIds = [
            ...payload.selectedClipIds.filter(
              (id) => !command.pageClipIds.includes(id),
            ),
            ...command.selectedClipIds,
          ];
          return response(
            200,
            LocalClipLibrarySelectionSchema.parse({
              selectedClipIds: payload.selectedClipIds,
            }),
          );
        }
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
  await page.goto("/__test-export-preflight" + (detail ? "?detail" : ""));
  if (detail)
    await expect(page.locator('[data-f="export"]')).toContainText(
      "Project default",
    );
  else
    await expect(
      page.getByRole("button", { name: "Preflight 1 clip" }),
    ).toBeEnabled();
  return {
    requests,
    setupTargets,
    pageErrors,
    setStatus(status: ClipCandidate["exportStatus"]) {
      const candidate = pages.get(projectId)!.entries[0]!.clip;
      candidate.exportStatus = status;
      candidate.version++;
    },
  };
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

async function waitForFixtureCompletion(
  page: Page,
  path: string,
  count: number,
) {
  await page.waitForFunction(
    ({ path, count }) =>
      (
        window as unknown as { fixtureCompleted: string[] }
      ).fixtureCompleted.filter((completed) => completed === path).length >=
      count,
    { path, count },
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

const selectionPath = `/api/projects/${projectId}/clip-library/selection`;
const preflightPath = `/api/projects/${projectId}/clip-library/export-preflight`;

async function changeSelection(
  page: Page,
  requests: DesktopApiRequest[],
  checked: boolean,
  count: number,
) {
  const checkbox = page.getByRole("checkbox", {
    name: "Select Synthetic clip",
  });
  await checkbox.setChecked(checked);
  await waitForFixtureCompletion(page, selectionPath, count);
  const writes = requests.filter((request) => request.path === selectionPath);
  expect(writes).toHaveLength(count);
  expect(writes[count - 1]).toMatchObject({ target: "local", method: "PUT" });
  expect(JSON.parse(writes[count - 1]!.body!)).toEqual({
    pageClipIds: [clipId],
    selectedClipIds: checked ? [clipId] : [],
  });
  if (checked) await expect(checkbox).toBeChecked();
  else await expect(checkbox).not.toBeChecked();
}

test("export preflight selection clears only the relink alert", async ({
  page,
}) => {
  const replies = [
    relink(),
    error(409, "conflict", "Ordinary storage conflict."),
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
  await expect(page.getByRole("alert")).toHaveText(relinkText);
  await changeSelection(page, requests, false, 1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(message).toHaveAttribute("role", "status");
  await expect(message).toHaveText("1 cached result; 0 selected.");
  await assertNoSubmit(page, requests);
  await changeSelection(page, requests, true, 2);
  await expect(button).toBeEnabled();
  await button.click();
  await expect(message).toHaveText("Ordinary storage conflict.");
  await changeSelection(page, requests, false, 3);
  await expect(message).toHaveAttribute("role", "status");
  await expect(message).toHaveText("Ordinary storage conflict.");
  await changeSelection(page, requests, true, 4);
  await expect(message).toHaveText("Ordinary storage conflict.");
  await expect(button).toBeEnabled();
  await assertNoSubmit(page, requests);
  expect(replies).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

for (const [kind, staleReply] of [
  ["relink", relink()],
  ["review", readyPreflight()],
  ["ordinary error", error(409, "conflict", "Obsolete storage conflict.")],
] as const) {
  test(`export preflight selection ignores delayed ${kind}`, async ({
    page,
  }) => {
    let release!: (value: DesktopApiResponse) => void;
    const delayed = new Promise<DesktopApiResponse>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { requests, pageErrors } = await mount(page, async (request) => {
      assertPreflight(request, projectId, clipId);
      calls++;
      if (calls === 1) return delayed;
      if (calls === 2) return readyPreflight();
      throw new Error("Unexpected additional preflight");
    });
    const button = page.getByRole("button", { name: "Preflight 1 clip" });
    const message = page.locator(".clip-queue > .form-message");
    try {
      await button.click();
      await expect(button).toBeDisabled();
      await expect.poll(() => calls).toBe(1);
      await changeSelection(page, requests, false, 1);
      // Return to the same IDs; equality of IDs cannot revive an old review.
      await changeSelection(page, requests, true, 2);
      await expect(button).toBeDisabled();
      release(staleReply);
      await waitForFixtureCompletion(page, preflightPath, 1);
      await expect(button).toBeEnabled();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await assertNoSubmit(page, requests);
      await expect(message).toHaveAttribute("role", "status");
      await expect(message).toHaveText("1 cached result; 1 selected.");
      await expect(
        page.getByRole("checkbox", { name: "Select Synthetic clip" }),
      ).toBeChecked();
      await button.click();
      await expect(
        page.getByRole("button", { name: /Submit durable/ }),
      ).toBeDisabled();
      await expect(message).toHaveText(
        "Storage preflight passed. Review the immutable settings before submitting.",
      );
      expect(calls).toBe(2);
      expect(
        requests.filter((request) => request.path.endsWith("/exports")),
      ).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      release(staleReply);
    }
  });
}

test("export preflight selection preserves newer selection failure on settlement", async ({
  page,
}) => {
  let release!: (value: DesktopApiResponse) => void;
  const delayed = new Promise<DesktopApiResponse>((resolve) => {
    release = resolve;
  });
  const { requests, pageErrors } = await mount(
    page,
    async (request) => {
      assertPreflight(request, projectId, clipId);
      return delayed;
    },
    false,
    false,
    true,
  );
  const button = page.getByRole("button", { name: "Preflight 1 clip" });
  const message = page.locator(".clip-queue > .form-message");
  try {
    await button.click();
    await expect
      .poll(() => requests.filter((r) => r.path === preflightPath).length)
      .toBe(1);
    await changeSelection(page, requests, false, 1);
    await expect(message).toHaveText("Unable to persist clip selection.");
    release(relink());
    await waitForFixtureCompletion(page, preflightPath, 1);
    await expect(message).toHaveAttribute("role", "status");
    await expect(message).toHaveText("Unable to persist clip selection.");
    await assertNoSubmit(page, requests);
    expect(pageErrors).toEqual([]);
  } finally {
    release(relink());
  }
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

test("export preflight relink ignores old project without another preflight", async ({
  page,
}) => {
  let release!: (value: DesktopApiResponse) => void;
  const delayed = new Promise<DesktopApiResponse>((resolve) => {
    release = resolve;
  });
  const { requests, pageErrors } = await mount(page, async (request) => {
    assertPreflight(request, projectId, clipId);
    return delayed;
  });
  const button = page.getByRole("button", { name: "Preflight 1 clip" });
  const message = page.locator(".clip-queue > .form-message");
  try {
    await button.click();
    await expect(button).toBeDisabled();
    await expect
      .poll(() => requests.filter((r) => r.path === preflightPath).length)
      .toBe(1);
    await page.getByRole("button", { name: "Switch fixture project" }).click();
    await waitForFixtureCompletion(
      page,
      `/api/projects/${otherProjectId}/clip-library/latest`,
      1,
    );
    await expect(button).toBeEnabled();
    await expect(message).toHaveText("1 cached result; 1 selected.");
    // No new preflight or selection change: only the project generation differs.
    release(relink());
    await waitForFixtureCompletion(page, preflightPath, 1);
    await expect(message).toHaveAttribute("role", "status");
    await expect(message).toHaveText("1 cached result; 1 selected.");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await assertNoSubmit(page, requests);
    expect(
      requests.filter((r) => r.path.endsWith("/export-preflight")),
    ).toHaveLength(1);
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

test("desktop Library Export uses the queue protocol and invalidates review when access changes", async ({
  page,
}) => {
  const { requests, pageErrors } = await mount(
    page,
    async (request) => {
      assertPreflight(request, projectId, clipId);
      return readyPreflight();
    },
    true,
  );
  const toggle = page.locator('[data-f="export"]');
  await toggle.click();
  const start = page.getByRole("button", { name: "Start export" });
  await expect(start).toBeDisabled();
  await page
    .getByRole("checkbox", { name: /I confirm I am authorized/ })
    .check();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(
    page.getByText("Relink it, then export again.", { exact: true }),
  ).toBeVisible();
  const submitted = requests.filter(
    (r) => r.method === "POST" && r.path.endsWith("/exports"),
  );
  expect(submitted).toHaveLength(1);
  expect(JSON.parse(submitted[0]!.body!)).toEqual({
    clipIds: [clipId],
    settingsSelection: { base: "context_default", overrides: {} },
    expectedPreflightFingerprint: "a".repeat(64),
    confirmUnknownSourceSizes: false,
    sourceRights: [
      {
        clipId,
        sourceRights: {
          schemaVersion: 1,
          source: "youtube",
          youtubeVideoId: "abcdefghijk",
          confirmation: "authorized_to_process",
          disclosureVersion: 1,
        },
      },
    ],
  });
  await expect(start).toBeDisabled();
  await page.getByRole("button", { name: "Make read-only" }).click();
  await expect(toggle).toContainText("Read-only");
  const posts = requests.filter((r) => r.method === "POST").length;
  await toggle.click();
  await expect(start).toBeDisabled();
  expect(requests.filter((r) => r.method === "POST")).toHaveLength(posts);
  expect(pageErrors).toEqual([]);
  const queuePage = await page.context().newPage();
  try {
    const queue = await mount(queuePage, async (request) => {
      assertPreflight(request, projectId, clipId);
      return readyPreflight();
    });
    await queuePage.getByRole("button", { name: "Preflight 1 clip" }).click();
    await queuePage
      .getByRole("checkbox", { name: /I confirm I am authorized/ })
      .check();
    await queuePage.getByRole("button", { name: /Submit durable/ }).click();
    await expect
      .poll(
        () =>
          queue.requests.filter(
            (r) => r.method === "POST" && r.path.endsWith("/exports"),
          ).length,
      )
      .toBe(1);
    const old = queue.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/exports"),
    )!;
    expect(JSON.parse(old.body!)).toEqual(JSON.parse(submitted[0]!.body!));
    expect(queue.pageErrors).toEqual([]);
  } finally {
    await queuePage.close();
  }
});

test("desktop Library Export invalidates a reviewed receipt when the candidate status/version changes", async ({
  page,
}) => {
  const { requests, setStatus } = await mount(
    page,
    async (request) => {
      assertPreflight(request, projectId, clipId);
      return readyPreflight();
    },
    true,
  );
  const toggle = page.locator('[data-f="export"]');
  await toggle.click();
  await page
    .getByRole("checkbox", { name: /I confirm I am authorized/ })
    .check();
  await expect(
    page.getByRole("button", { name: "Start export" }),
  ).toBeEnabled();
  for (const [status, label] of [
    ["queued", "Waiting"],
    ["processing", "Running"],
    ["complete", "Done"],
    ["failed", "Failed"],
  ] as const) {
    setStatus(status);
    await expect(
      page.getByText(`Export status: ${label}`, { exact: true }),
    ).toBeVisible({ timeout: 10000 });
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(
    page.getByRole("button", { name: "Start export" }),
  ).toBeDisabled();
  expect(
    requests.filter((r) => r.method === "POST" && r.path.endsWith("/exports")),
  ).toEqual([]);
});

test("desktop Library Export refreshes an accepted durable request and does not replay it", async ({
  page,
}) => {
  const { requests } = await mount(
    page,
    async (request) => {
      assertPreflight(request, projectId, clipId);
      return readyPreflight();
    },
    true,
    true,
  );
  const toggle = page.locator('[data-f="export"]');
  await toggle.click();
  await page
    .getByRole("checkbox", { name: /I confirm I am authorized/ })
    .check();
  await page.getByRole("button", { name: "Start export" }).click();
  await expect(
    page.getByText("Export status: Waiting", { exact: true }),
  ).toBeVisible();
  const writes = requests.filter(
    (r) => r.method === "POST" && r.path.endsWith("/exports"),
  );
  expect(writes).toHaveLength(1);
  const submissionIndex = requests.indexOf(writes[0]!);
  expect(
    requests
      .slice(submissionIndex + 1)
      .some(
        (r) =>
          r.method === "GET" &&
          r.path === `/api/projects/${projectId}/clips/${clipId}`,
      ),
  ).toBe(true);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(
    page.getByRole("button", { name: "Start export" }),
  ).toBeDisabled();
  expect(
    requests.filter((r) => r.method === "POST" && r.path.endsWith("/exports")),
  ).toHaveLength(1);
});

test("desktop Library Export keeps both confirmation labels aligned and keyboard operable", async ({
  page,
}) => {
  const { requests, pageErrors } = await mount(
    page,
    async (request) => {
      assertPreflight(request, projectId, clipId);
      return readyPreflight(true);
    },
    true,
  );
  await page.locator('[data-f="export"]').click();
  const start = page.getByRole("button", { name: "Start export" });
  const unknown = page.getByRole("checkbox", {
    name: /Continue with unknown source sizes/,
  });
  const rights = page.getByRole("checkbox", {
    name: /I confirm I am authorized/,
  });
  // The fidelity opener waits for the exact seeded receipt, not the rounded
  // visible byte count. Both representations must remain available.
  await expect(
    page
      .getByRole("group", { name: "Export settings" })
      .getByTitle(
        `${(ExportStorageSafetyReserveBytes + 400).toLocaleString("en-US")} bytes available`,
        { exact: true },
      ),
  ).toHaveText(/^\d+(?:\.\d+)? (?:KiB|MiB|GiB) available$/);
  await expect(start).toBeDisabled();
  for (const width of [454, 734]) {
    await expect(unknown).toBeVisible();
    await page.evaluate((width) => {
      const review = document.querySelector(".library-export-review")!;
      (review.parentElement as HTMLElement).style.width = width + "px";
    }, width);
    for (const checkbox of [unknown, rights]) {
      await expect(checkbox).toBeVisible();
      const geometry = await checkbox.evaluate((input) => {
        const label = input.closest("label")!;
        const text = label.querySelector("span")!;
        const a = input.getBoundingClientRect(),
          b = text.getBoundingClientRect(),
          l = label.getBoundingClientRect();
        return {
          left: a.left - l.left,
          gap: b.left - a.right,
          top: Math.abs(a.top - b.top),
          width: a.width,
          right: b.right - l.right,
        };
      });
      expect(geometry.left).toBeLessThanOrEqual(2);
      expect(geometry.gap).toBeGreaterThanOrEqual(4);
      expect(geometry.gap).toBeLessThanOrEqual(10);
      expect(geometry.top).toBeLessThanOrEqual(4);
      expect(geometry.width).toBeLessThanOrEqual(18);
      expect(geometry.right).toBeLessThanOrEqual(1);
    }
  }
  await expect(
    page.getByRole("button", { name: "Change export destination" }),
  ).toBeEnabled();
  await unknown.focus();
  await page.keyboard.press("Space");
  await expect(unknown).toBeChecked();
  await expect(start).toBeDisabled();
  await rights.locator("..").locator("span").click();
  await expect(rights).toBeChecked();
  await expect(start).toBeEnabled();
  await rights.focus();
  await page.keyboard.press("Space");
  await expect(start).toBeDisabled();
  expect(
    requests.filter((r) => r.method === "POST" && r.path.endsWith("/exports")),
  ).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("desktop Library Export recovers from an invalid folder after changing the destination", async ({
  page,
}) => {
  const { requests, setupTargets, pageErrors } = await mount(
    page,
    async () =>
      setupTargets.length
        ? readyPreflight()
        : error(
            400,
            "invalid_root",
            "The selected folder is not a canonical writable folder.",
          ),
    true,
  );
  await page.locator('[data-f="export"]').click();
  await expect(
    page.getByText("The selected folder is not a canonical writable folder."),
  ).toBeVisible();
  const start = page.getByRole("button", { name: "Start export" });
  await expect(start).toBeDisabled();
  await page.getByRole("button", { name: "Change export destination" }).click();
  const rights = page.getByRole("checkbox", {
    name: /I confirm I am authorized/,
  });
  await expect(rights).toBeVisible();
  await expect(start).toBeDisabled();
  await rights.check();
  await expect(start).toBeEnabled();
  expect(setupTargets).toEqual(["output_root"]);
  expect(
    requests.filter((request) => request.path === preflightPath),
  ).toHaveLength(2);
  expect(pageErrors).toEqual([]);
});
