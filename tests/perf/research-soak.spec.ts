import { expect, test, type Page, type Request } from "@playwright/test";
import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import {
  buildLargeProject,
  DURATION_MS,
  findWord,
  projectId,
  videoTitle,
} from "./fixtures/large-project.ts";
import { isMissingFixturePoster } from "./fixtures/routes.ts";
import { createSoakRouteModel } from "./soak-routes.ts";
import { PERF_ORIGIN, VIEWPORT } from "./measurement.ts";
import { installSoakBrowser } from "./soak-browser.ts";
import {
  compareSoak,
  SAMPLE_CYCLES,
  SOAK_CYCLES,
  type SoakSample,
  type SoakTiming,
} from "./soak-measurement.ts";

const scope = `/cloud-api/api/projects/${projectId}`;
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQbzrxHwAEtgJxRyzuwQAAAABJRU5ErkJggg==",
  "base64",
);

async function painted(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function time(page: Page, action: () => Promise<void>) {
  const start = performance.now();
  await action();
  await painted(page);
  return performance.now() - start;
}

test("one production browser session survives 100 complete Research cycles", async ({
  browser,
}, testInfo) => {
  const fixture = buildLargeProject();
  const model = createSoakRouteModel(fixture, PERF_ORIGIN);
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
  });
  const samples: SoakSample[] = [];
  const timings: SoakTiming[] = [];
  const idleChecks: unknown[] = [];
  const blocked: string[] = [];
  const pageErrors: string[] = [];
  const pending = new Set<Request>();
  const requests = new Map<string, number>();
  const quoteIds = new Set(fixture.quotes.map((quote) => quote.id));
  let comparison: ReturnType<typeof compareSoak> | undefined;
  let gcUnavailable: string | undefined;
  const count = (predicate: (path: string) => boolean) =>
    [...requests].reduce(
      (sum, [path, n]) => sum + (predicate(path) ? n : 0),
      0,
    );
  const disposedPath = (path: string) =>
    path.startsWith(scope + "/transcripts/") ||
    path.startsWith(scope + "/sources/") ||
    path.startsWith(scope + "/library-reference-pictures/") ||
    path === scope + "/items/snapshot" ||
    path === scope + "/items" ||
    path === scope + "/sources/snapshot" ||
    path === scope + "/sources";
  try {
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (
        url.origin === PERF_ORIGIN &&
        !url.search &&
        !url.username &&
        !url.password
      ) {
        if (method === "POST" && url.pathname === scope + "/library/seen")
          return route.fulfill({
            json: { previousSeenAt: null, seenAt: fixture.sources[0]!.addedAt },
          });
        const picture = url.pathname.match(
          new RegExp(
            `^${scope}/library-reference-pictures/quote/([^/]+)/display$`,
            "u",
          ),
        );
        if (method === "GET" && picture && quoteIds.has(picture[1]!))
          return route.fulfill({ contentType: "image/png", body: pixel });
      }
      const decision = model({ url: request.url(), method });
      if (decision.kind === "asset") return route.continue();
      if (decision.kind === "blocked") {
        blocked.push(`${method} ${request.url()}: ${decision.reason}`);
        return route.abort("blockedbyclient");
      }
      return route.fulfill({ status: decision.status, json: decision.json });
    });
    await context.routeWebSocket("**/*", async (socket) => {
      blocked.push(`WebSocket ${socket.url()}`);
      await socket.close();
    });
    await context.addInitScript(installSoakBrowser, {
      duration: DURATION_MS / 1000,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("response", (response) => {
      if (
        response.status() >= 400 &&
        !isMissingFixturePoster(
          response.url(),
          response.request().method(),
          response.status(),
          PERF_ORIGIN,
        )
      )
        pageErrors.push(`HTTP ${response.status()} ${response.url()}`);
    });
    page.on("request", (request) => {
      pending.add(request);
      const path = new URL(request.url()).pathname;
      requests.set(path, (requests.get(path) ?? 0) + 1);
    });
    const settled = (request: Request) => {
      pending.delete(request);
    };
    page.on("requestfinished", settled);
    page.on("requestfailed", settled);
    const cdp = await context.newCDPSession(page);
    await page.goto(PERF_ORIGIN);
    const project = page.locator(`[data-popen="${projectId}"]`);
    const catalog = page.getByRole("region", { name: "Research sources" });
    const transcript = page.getByRole("region", { name: "Transcript" });
    const player = page.getByRole("complementary", { name: "Player" });
    const library = page.getByRole("region", { name: "Research library" });
    const counters = () =>
      page.evaluate(() => window.__researchSoak.counters());
    const quiet = () => expect.poll(() => pending.size).toBe(0);
    const visibility = (state: DocumentVisibilityState) =>
      page.evaluate((value) => window.__researchSoak.visibility(value), state);
    for (let cycle = 1; cycle <= SOAK_CYCLES; cycle++) {
      await test.step(`Cycle ${cycle}`, async () => {
        const cycleStart = await counters();
        await project.click();
        await expect(
          catalog.getByRole("button", { name: videoTitle, exact: true }),
        ).toBeVisible();
        const openMs = await time(page, async () => {
          await catalog
            .getByRole("button", { name: videoTitle, exact: true })
            .click();
          await expect(transcript.getByRole("document")).toBeVisible();
          await expect(
            player.locator('.video-rail-embed[data-player-state="ready"]'),
          ).toBeVisible();
        });
        const play = player.getByRole("button", { name: "Play", exact: true });
        const pause = player.getByRole("button", {
          name: "Pause",
          exact: true,
        });
        await expect(play).toBeVisible();
        const beforeFind = await counters();
        const findMs = await time(page, async () => {
          await page.keyboard.press("Control+f");
          const search = transcript.getByRole("textbox", {
            name: "Search transcript",
          });
          await search.fill(findWord);
          await expect(
            transcript.getByText("1 of 3", { exact: true }),
          ).toBeVisible();
          await search.press("Enter");
          await expect(
            transcript.getByText("2 of 3", { exact: true }),
          ).toBeVisible();
          // Find navigation seeks AND starts playback in the shipped UI.
          await expect(pause).toBeVisible();
        });
        expect((await counters()).plays).toBeGreaterThan(beforeFind.plays);
        await pause.click();
        await expect(play).toBeVisible();
        // Exercise the explicit transport separately from Find playback.
        const beforePlay = await counters();
        await play.click();
        await expect(pause).toBeVisible();
        expect((await counters()).plays).toBeGreaterThan(beforePlay.plays);
        await expect
          .poll(async () => (await counters()).playerReads)
          .toBeGreaterThan(beforePlay.playerReads);
        await pause.click();
        await expect(play).toBeVisible();
        expect((await counters()).pauses).toBeGreaterThan(beforePlay.pauses);
        await page.locator('button[data-f="back"]').click();
        await expect(transcript).toHaveCount(0);
        await expect.poll(async () => (await counters()).players).toBe(0);
        await expect(catalog).toBeVisible();
        await quiet();
        await visibility("hidden");
        if ((SAMPLE_CYCLES as readonly number[]).includes(cycle)) {
          const before = count((path) => path === scope + "/sources/snapshot");
          // Real wall time crosses one four-second reader tick. Visibility
          // events are simulated, not OS background timer throttling.
          await page.waitForTimeout(4_200);
          const after = count((path) => path === scope + "/sources/snapshot");
          idleChecks.push({ cycle, phase: "hidden sources", before, after });
          expect(after, "hidden catalog must not poll").toBe(before);
        }
        await visibility("visible");
        const libraryMs = await time(page, async () => {
          await page.locator('[data-restab="library"]').click();
          // Native filter selects also expose options (including hidden Any).
          // Restrict the workload to an actual generated Library item row.
          const row = library.getByRole("listbox").getByRole("option").first();
          await expect(row).toBeVisible();
          expect(quoteIds.has((await row.getAttribute("data-row")) ?? "")).toBe(
            true,
          );
          await row.click();
          await expect(row).toHaveAttribute("aria-selected", "true");
          const picture = library.getByRole("img", { name: "Quote photo" });
          await expect(picture).toBeVisible();
          await expect
            .poll(() =>
              picture.evaluate((img) => (img as HTMLImageElement).naturalWidth),
            )
            .toBeGreaterThan(0);
        });
        await library.getByRole("button", { name: "Close detail" }).click();
        await expect(
          library.getByRole("img", { name: "Quote photo" }),
        ).toHaveCount(0);
        await page.getByRole("link", { name: "VERA home" }).click();
        await expect(project).toBeVisible();
        await expect(library).toHaveCount(0);
        await painted(page);
        await quiet();
        const cycleEnd = await counters();
        expect(cycleEnd.players).toBe(0);
        expect(cycleEnd.urls).toBe(0);
        expect(cycleEnd.createdPlayers).toBeGreaterThan(
          cycleStart.createdPlayers,
        );
        expect(cycleEnd.createdUrls).toBeGreaterThan(cycleStart.createdUrls);
        expect(cycleEnd.plays).toBeGreaterThan(cycleStart.plays);
        expect(cycleEnd.pauses).toBeGreaterThan(cycleStart.pauses);
        timings.push({ cycle, openMs, findMs, libraryMs });
        if ((SAMPLE_CYCLES as readonly number[]).includes(cycle)) {
          const before = count(disposedPath);
          const beforeReads = (await counters()).playerReads;
          await page.waitForTimeout(4_200);
          await quiet();
          const after = count(disposedPath);
          const afterReads = (await counters()).playerReads;
          idleChecks.push({
            cycle,
            phase: "home",
            before,
            after,
            beforeReads,
            afterReads,
          });
          expect(after, "disposed catalog or source continued to read").toBe(
            before,
          );
          expect(afterReads, "disposed player continued to poll").toBe(
            beforeReads,
          );
          let heapBytes: number | null = null;
          try {
            await cdp.send("HeapProfiler.collectGarbage");
            heapBytes = (await cdp.send("Runtime.getHeapUsage")).usedSize;
          } catch (error) {
            gcUnavailable = String(error);
          }
          const dom = await cdp.send("Memory.getDOMCounters");
          samples.push({
            cycle,
            ...(await counters()),
            documents: dom.documents,
            nodes: dom.nodes,
            listeners: dom.jsEventListeners,
            heapBytes,
            pendingRequests: pending.size,
          });
        }
        expect(blocked, "unexpected request").toEqual([]);
        expect(pageErrors, "browser errors").toEqual([]);
      });
    }
    comparison = compareSoak(samples, timings);
    expect(comparison.failures).toEqual([]);
  } finally {
    // Persist even a partial run before context disposal; no baseline rewrite.
    const receipt = {
      version: 1,
      browser: browser.version(),
      expectedCycles: SOAK_CYCLES,
      completedCycles: timings.length,
      samples,
      timings,
      idleChecks,
      requests: Object.fromEntries(requests),
      blocked,
      pageErrors,
      gcUnavailable,
      comparison,
    };
    const path = testInfo.outputPath("research-soak.json");
    try {
      await writeFile(path, JSON.stringify(receipt, null, 2) + "\n");
      await testInfo.attach("research-soak", {
        path,
        contentType: "application/json",
      });
      console.log("RESEARCH SOAK", JSON.stringify(receipt));
    } finally {
      await context.close();
    }
  }
});
