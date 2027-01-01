import { expect, test, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import {
  buildLargeProject,
  DURATION_MS,
  filterTerm,
  findOrdinals,
  findWord,
  firstWord,
  lastWord,
  projectId,
  videoTitle,
  WORD_COUNT,
} from "./fixtures/large-project.ts";
import { serveFixturePoster } from "./fixtures/poster.ts";
import { createRouteModel, projectName } from "./fixtures/routes.ts";
import {
  isSourcePageRequest,
  PERF_ORIGIN,
  rawReceipt,
  RECEIPT_ENV,
  SAMPLE_COUNT,
  VIEWPORT,
  wordOffsets,
  type TimingSample,
} from "./measurement.ts";

type SourceEndpoint = {
  kind: "sources";
  titles: string[];
  project: string;
  countLabel: string;
  query: string;
};
type WordEndpoint = {
  kind: "word";
  word: string;
  offset: number;
  visible: boolean;
  scroll?: "top" | "end";
  /** Default true. False: visible within the transcript scroller only. */
  clipToWindow?: boolean;
  matchLabel?: string;
  seeks?: number[];
  pageScroll?: number;
};
type Endpoint = SourceEndpoint | WordEndpoint;

/**
 * Evaluated in Chromium, not Node. Check the real DOM and word Range without
 * an actionability assertion (which could scroll a target into view). Recheck
 * after two animation frames, giving the browser a paint opportunity.
 */
function paintedEndpoint(endpoint: Endpoint): boolean {
  function visible(element: Element | null): boolean {
    if (!element || !element.checkVisibility()) return false;
    const rect = element.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.top < innerHeight &&
      rect.right > 0 &&
      rect.left < innerWidth
    );
  }

  function check(): boolean {
    if (endpoint.kind === "sources") {
      const catalog = Array.from(
        document.querySelectorAll('[aria-label="Research sources"]'),
      ).find(visible);
      if (!catalog) return false;
      const rows = Array.from(catalog.querySelectorAll('[data-f="stitle"]'));
      const title = document.querySelector('h1[data-toptitle="1"]');
      const sources = document.querySelector('[data-restab="sources"]');
      const library = document.querySelector('[data-restab="library"]');
      const search = catalog.querySelector<HTMLInputElement>(
        'input[aria-label="Search sources"]',
      );
      return (
        visible(title) &&
        title?.textContent?.trim() === endpoint.project &&
        visible(sources) &&
        sources?.lastElementChild?.textContent?.trim() === "2000" &&
        sources.getAttribute("aria-current") === "page" &&
        visible(library) &&
        library?.lastElementChild?.textContent?.trim() === "300" &&
        search?.value === endpoint.query &&
        Array.from(catalog.querySelectorAll("span")).some(
          (span) =>
            span.textContent?.trim() === endpoint.countLabel && visible(span),
        ) &&
        rows.length === endpoint.titles.length &&
        rows.every(
          (row, i) => row.textContent?.trim() === endpoint.titles[i],
        ) &&
        visible(rows[0] ?? null)
      );
    }

    const column = document.querySelector('[aria-label="Transcript"]');
    const doc = column?.querySelector<HTMLElement>(
      '[role="document"][data-text="1"]',
    );
    const scroller = doc?.parentElement;
    if (
      !doc ||
      !scroller ||
      !visible(scroller) ||
      getComputedStyle(scroller).overflowY !== "auto" ||
      scroller.scrollHeight <= scroller.clientHeight
    )
      return false;
    if (endpoint.scroll === "top" && scroller.scrollTop > 2) return false;
    if (
      endpoint.scroll === "end" &&
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2
    )
      return false;
    if (endpoint.pageScroll !== undefined && scrollY !== endpoint.pageScroll)
      return false;
    if (
      endpoint.matchLabel !== undefined &&
      !Array.from(column!.querySelectorAll('[role="status"]')).some(
        (status) =>
          status.textContent?.trim() === endpoint.matchLabel && visible(status),
      )
    )
      return false;
    if (endpoint.seeks !== undefined) {
      const calls = (window as Window & { __perfSeekCalls?: number[] })
        .__perfSeekCalls;
      if (
        !calls ||
        calls.length !== endpoint.seeks.length ||
        calls.some((value, index) => value !== endpoint.seeks![index])
      )
        return false;
    }

    // data-c is the global transcript character index of a rendered run.
    // Find the run containing the independently calculated fixture word offset.
    let run: HTMLElement | undefined;
    for (const candidate of doc.querySelectorAll<HTMLElement>("[data-c]")) {
      if (Number(candidate.dataset.c) <= endpoint.offset) run = candidate;
      else break;
    }
    if (!run) return false;
    const relative = endpoint.offset - Number(run.dataset.c);
    if (
      run.textContent?.slice(relative, relative + endpoint.word.length) !==
      endpoint.word
    )
      return false;
    const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
    let start: { node: Node; offset: number } | undefined;
    let position = 0;
    const end = relative + endpoint.word.length;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (!start && relative >= position && relative < position + length)
        start = { node, offset: relative - position };
      if (start && end <= position + length) {
        const range = document.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(node, end - position);
        const rect = range.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        const inViewport =
          rect.width > 0 &&
          rect.height > 0 &&
          rect.top >= Math.max(0, viewport.top) &&
          rect.bottom <=
            (endpoint.clipToWindow === false
              ? viewport.bottom
              : Math.min(innerHeight, viewport.bottom)) &&
          rect.left >= Math.max(0, viewport.left) &&
          rect.right <= Math.min(innerWidth, viewport.right);
        return inViewport === endpoint.visible;
      }
      position += length;
    }
    return false;
  }

  return check();
}

async function waitForPaint(page: Page, endpoint: Endpoint) {
  // Playwright does not re-poll an async predicate (the returned Promise is
  // truthy), so poll the synchronous check, then require it to still hold
  // after two animation frames, giving the browser a paint opportunity.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const remaining = deadline - Date.now();
    const result = await page.waitForFunction(paintedEndpoint, endpoint, {
      polling: "raf",
      timeout: Math.max(1, remaining),
    });
    await result.dispose();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const stable = await page.evaluate(paintedEndpoint, endpoint);
    if (stable) return;
    if (Date.now() >= deadline)
      throw new Error("Endpoint did not stay painted");
  }
}

async function measure(
  action: () => Promise<unknown>,
  endpoint: () => Promise<void>,
) {
  const started = performance.now();
  await action();
  await endpoint();
  return performance.now() - started;
}

test("five isolated production Research browser measurements", async ({
  browser,
}, testInfo) => {
  const fixture = buildLargeProject();
  const routeModel = createRouteModel(fixture, PERF_ORIGIN);
  const titles = fixture.sources.map(
    (source) => source.bibliography.title!.value,
  );
  const unfiltered: SourceEndpoint = {
    kind: "sources",
    titles: titles.slice(0, 30),
    project: projectName,
    countLabel: "2000 sources",
    query: "",
  };
  const filtered: SourceEndpoint = {
    ...unfiltered,
    titles: titles.filter((title) => title.includes(filterTerm)),
    countLabel: "Showing 29 of 2000 sources",
    query: filterTerm,
  };
  const offsets = wordOffsets(
    fixture.published.transcript.tokens.map((token) => token.text),
  );
  const first: WordEndpoint = {
    kind: "word",
    word: firstWord,
    offset: offsets[0]!,
    visible: true,
    scroll: "top",
  };
  const last: WordEndpoint = {
    kind: "word",
    word: lastWord,
    offset: offsets[WORD_COUNT - 1]!,
    visible: true,
    scroll: "end",
    // At 1280x800 the transcript pane extends below the window fold, so the
    // end of the scroller is not inside the window; the metric is the
    // transcript's own end-of-scroll render, not page scrolling.
    clipToWindow: false,
  };
  const second: WordEndpoint = {
    kind: "word",
    word: findWord,
    offset: offsets[findOrdinals[1]]!,
    visible: true,
  };
  const nextSeek = (findOrdinals[1] * DURATION_MS) / WORD_COUNT / 1000;
  expect(filtered.titles).toHaveLength(29);
  expect(
    filtered.titles.some((title) => unfiltered.titles.includes(title)),
  ).toBe(false);
  const rows: TimingSample[] = [];

  for (let sample = 0; sample < SAMPLE_COUNT; sample++) {
    await test.step(`Fresh context ${sample + 1}/${SAMPLE_COUNT}`, async () => {
      const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: "en-US",
        timezoneId: "UTC",
        serviceWorkers: "block",
      });
      const blocked: string[] = [];
      const pageErrors: string[] = [];
      const sourceRequests: { url: string; body: string | null }[] = [];
      try {
        await context.route("**/*", async (route) => {
          const request = route.request();
          const decision = routeModel({
            url: request.url(),
            method: request.method(),
            body: request.postData(),
          });
          if (decision.kind === "asset") return route.continue();
          if (decision.kind === "blocked") {
            blocked.push(
              `${request.method()} ${request.url()}: ${decision.reason}`,
            );
            return route.abort("blockedbyclient");
          }
          if (
            [
              `/cloud-api/api/projects/${projectId}/sources`,
              `/cloud-api/api/projects/${projectId}/sources/keyword-hits`,
            ].includes(new URL(request.url()).pathname)
          )
            sourceRequests.push({
              url: request.url(),
              body: request.postData(),
            });
          return route.fulfill({
            status: decision.status,
            json: decision.json,
          });
        });
        await serveFixturePoster(context);
        await context.routeWebSocket("**/*", async (socket) => {
          blocked.push(`WebSocket ${socket.url()}`);
          await socket.close();
        });
        // The hosted player recognizes an already loaded YT namespace. This
        // keeps the production CSP in force and never loads an external script.
        await context.addInitScript(
          ({ duration }) => {
            const calls: number[] = [];
            type Events = {
              onReady(): void;
              onStateChange(event: { data: number }): void;
            };
            class Player {
              private time = 0;
              private disposed = false;
              constructor(
                _element: HTMLElement,
                private options: { events: Events },
              ) {
                queueMicrotask(() => {
                  if (!this.disposed) this.options.events.onReady();
                });
              }
              cueVideoById() {}
              loadVideoById(options: { startSeconds: number }) {
                this.time = options.startSeconds;
              }
              destroy() {
                this.disposed = true;
              }
              getCurrentTime() {
                return this.time;
              }
              getDuration() {
                return duration;
              }
              playVideo() {
                this.options.events.onStateChange({ data: 1 });
              }
              pauseVideo() {
                this.options.events.onStateChange({ data: 2 });
              }
              seekTo(seconds: number) {
                this.time = seconds;
                calls.push(seconds);
              }
              setVolume() {}
              mute() {}
              unMute() {}
            }
            Object.assign(window, {
              __perfSeekCalls: calls,
              YT: { Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 } },
            });
          },
          { duration: DURATION_MS / 1000 },
        );
        const page = await context.newPage();
        page.setDefaultTimeout(30_000);
        page.setDefaultNavigationTimeout(30_000);
        page.on("pageerror", (error) => pageErrors.push(error.message));
        page.on("response", (response) => {
          if (response.status() >= 400)
            pageErrors.push(`HTTP ${response.status()} ${response.url()}`);
        });

        const sourcesColdMs = await measure(
          // Sign-in lands on Home; opening the project is part of the
          // ordinary cold path to the Sources catalog.
          async () => {
            await page.goto(PERF_ORIGIN, { waitUntil: "commit" });
            await page.locator(`[data-popen="${projectId}"]`).click();
          },
          () => waitForPaint(page, unfiltered),
        );
        expect(
          sourceRequests.some(({ url, body }) =>
            isSourcePageRequest(url, projectId, "", body),
          ),
        ).toBe(true);

        const catalog = page.getByRole("region", { name: "Research sources" });
        const sourceSearch = catalog.getByRole("searchbox", {
          name: "Search sources",
        });
        const filterRequestStart = sourceRequests.length;
        // A single fill is the same deliberate input action for every sample;
        // the real UI's debounce and subsequent render are inside the timer.
        const sourcesFilterMs = await measure(
          () => sourceSearch.fill(filterTerm),
          () => waitForPaint(page, filtered),
        );
        expect(
          sourceRequests
            .slice(filterRequestStart)
            .some(({ url, body }) =>
              isSourcePageRequest(url, projectId, filterTerm, body),
            ),
        ).toBe(true);
        const clearStart = sourceRequests.length;
        await sourceSearch.fill("");
        await waitForPaint(page, unfiltered);
        expect(
          sourceRequests
            .slice(clearStart)
            .some(({ url, body }) =>
              isSourcePageRequest(url, projectId, "", body),
            ),
        ).toBe(true);

        const transcriptOpenMs = await measure(
          () =>
            catalog
              .getByRole("button", { name: videoTitle, exact: true })
              .click(),
          () => waitForPaint(page, first),
        );
        const column = page.getByRole("region", { name: "Transcript" });
        const doc = column.getByRole("document");
        await expect(
          page
            .getByRole("complementary", { name: "Player" })
            .locator('.video-rail-embed[data-player-state="ready"]'),
        ).toBeVisible();
        const pageScroll = await page.evaluate(() => scrollY);
        await waitForPaint(page, {
          ...last,
          visible: false,
          scroll: "top",
          pageScroll,
        });
        const transcriptEndScrollMs = await measure(
          () =>
            doc.evaluate((node) => {
              const scroller = node.parentElement!;
              scroller.scrollTop = scroller.scrollHeight;
            }),
          () => waitForPaint(page, { ...last, pageScroll }),
        );
        await doc.evaluate((node) => {
          node.parentElement!.scrollTop = 0;
        });
        await waitForPaint(page, first);

        const search = column.getByRole("textbox", {
          name: "Search transcript",
        });
        await page.keyboard.press("Control+f");
        await expect(search).toBeFocused();
        await search.fill(findWord);
        await expect(column.getByText("1 of 3", { exact: true })).toBeVisible();
        await expect(
          column.getByRole("button", { name: "Next match" }),
        ).toBeEnabled();
        const findScroll = await page.evaluate(() => scrollY);
        await waitForPaint(page, {
          ...second,
          visible: false,
          matchLabel: "1 of 3",
          seeks: [],
          pageScroll: findScroll,
        });
        const transcriptNextMatchMs = await measure(
          () => search.press("Enter"),
          () =>
            waitForPaint(page, {
              ...second,
              matchLabel: "2 of 3",
              seeks: [nextSeek],
              pageScroll: findScroll,
            }),
        );
        await expect(search).toBeFocused();
        // Check the other application shortcut outside the measured interval.
        await doc.focus();
        await page.keyboard.press("Meta+f");
        await expect(search).toBeFocused();

        expect(blocked, "Unexpected network or fixture requests").toEqual([]);
        expect(pageErrors, "Browser exceptions or failed responses").toEqual(
          [],
        );
        rows.push({
          sourcesColdMs,
          sourcesFilterMs,
          transcriptOpenMs,
          transcriptEndScrollMs,
          transcriptNextMatchMs,
        });
      } catch (error) {
        await testInfo.attach(`sample-${sample + 1}-diagnostics`, {
          body: JSON.stringify(
            { blocked, pageErrors, sourceRequests, completedSamples: rows },
            null,
            2,
          ),
          contentType: "application/json",
        });
        throw error;
      } finally {
        await context.close();
      }
    });
  }

  const receipt = rawReceipt(rows, browser.version());
  const path =
    process.env[RECEIPT_ENV] ?? testInfo.outputPath("raw-timings.json");
  await mkdir(dirname(path), { recursive: true });
  // Never silently overwrite an earlier receipt; the runner supplies a fresh path.
  await writeFile(path, JSON.stringify(receipt, null, 2) + "\n", {
    flag: "wx",
  });
  await testInfo.attach("raw-timings", {
    path,
    contentType: "application/json",
  });
});
