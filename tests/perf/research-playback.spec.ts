import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance as nodePerformance } from "node:perf_hooks";
import {
  CreateTranscriptClipItemRequestSchema,
  LibraryItemSchema,
  ProjectKeywordCatalogSchema,
} from "@research-video/contracts";
import {
  DURATION_MS,
  FIXTURE_SEED,
  FIXTURE_VERSION,
  findOrdinals,
  findWord,
  lastWord,
  now,
  projectId,
  providerMediaId,
  userId,
  videoTitle,
  WORD_COUNT,
} from "./fixtures/large-project.ts";
import { serveFixturePoster } from "./fixtures/poster.ts";
import { PERF_ORIGIN, SAMPLE_COUNT, VIEWPORT } from "./measurement.ts";
import {
  SCROLL_ROUNDS,
  summarizePlayback,
  summarizeScroll,
  type PlaybackSample,
  type ProviderPoll,
  type ScrollSample,
} from "./playback-measurement.ts";

import {
  fixture,
  media2,
  offsets,
  offsets2,
  playbackRoute,
  scope,
  sentinel,
  title2,
  words,
  words2,
} from "./fixtures/playback-project.ts";

const wordMs = DURATION_MS / WORD_COUNT;
const downloadPath = `${scope}/transcripts/clip-evidence/${providerMediaId}`;
const versionPath = `${scope}/transcripts/clip-evidence-version/${providerMediaId}`;
type Report = {
  media: string;
  ordinal: number;
  at: number;
  /** When the word was seen highlighted: on screen, unless `anywhere`. */
  painted?: number;
  scrollTop?: number;
};
type Seek = { media: string; seconds: number; latency: number };
type FrameWindow = {
  start: number;
  end?: number;
  frames: number[];
  polls: ProviderPoll[];
};
type Probe = {
  advance: boolean;
  collect: boolean;
  /** Accept the highlight off screen, while someone reads elsewhere. */
  anywhere: boolean;
  /** From each wheel turn to the first frame that shows the text moved. */
  wheelMs: number[];
  wheels: number;
  /** Every position the transcript has scrolled to. */
  tops: number[];
  reports: Report[];
  seeks: Seek[];
  lastInput: number;
  findPaintMs?: number;
  windows: Record<string, FrameWindow>;
  tasks: { at: number; duration: number }[];
  start(name: string): void;
  stop(): void;
};

// All times below are Chromium's monotonic clock, not Node or simulated
// media time. The clock advances one fixture word at each real provider poll.
function installClock(data: {
  duration: number;
  stepMs: number;
  find: string;
  tracks: Record<string, { words: string[]; offsets: number[] }>;
}) {
  type Events = {
    onReady(): void;
    onStateChange(event: { data: number }): void;
  };
  const probe: Probe = {
    advance: false,
    collect: false,
    anywhere: false,
    wheelMs: [],
    wheels: 0,
    tops: [],
    reports: [],
    seeks: [],
    lastInput: 0,
    windows: {},
    tasks: [],
    start(name) {
      current = probe.windows[name] = {
        start: performance.now(),
        frames: [],
        polls: [],
      };
      previousFrame = undefined;
    },
    stop() {
      if (current) current.end = performance.now();
      current = undefined;
    },
  };
  let current: FrameWindow | undefined;
  let previousFrame: number | undefined;
  let inputAt = 0;
  const transcript = () => document.querySelector('[aria-label="Transcript"]');
  for (const event of ["mousedown", "keydown", "input"])
    document.addEventListener(
      event,
      (e) => {
        if (!(e.target instanceof Element) || !transcript()?.contains(e.target))
          return;
        if (event === "input") {
          if (
            !(e.target instanceof HTMLInputElement) ||
            e.target.dataset.f !== "search" ||
            e.target.value !== data.find
          )
            return;
          const field = e.target;
          const start = performance.now();
          probe.lastInput = start;
          const ready = () =>
            field.isConnected &&
            field.value === data.find &&
            Array.from(
              transcript()?.querySelectorAll('[role="status"]') ?? [],
            ).some(
              (status) =>
                status.textContent?.trim() === "1 of 3" &&
                status.getBoundingClientRect().width > 0,
            );
          const check = () => {
            if (performance.now() - start > 1000) return;
            if (!ready()) {
              requestAnimationFrame(check);
              return;
            }
            requestAnimationFrame(() => {
              if (ready()) probe.findPaintMs = performance.now() - start;
            });
          };
          requestAnimationFrame(check);
        } else inputAt = performance.now();
      },
      true,
    );
  document.addEventListener(
    "wheel",
    (event) => {
      const scroller =
        transcript()?.querySelector('[role="document"]')?.parentElement;
      if (!(event.target instanceof Node) || !scroller?.contains(event.target))
        return;
      probe.wheels++;
      const start = event.timeStamp;
      // The browser may scroll before it reports the wheel, so compare with
      // the last position the page was told about.
      const from = probe.tops.at(-1);
      const check = () => {
        if (performance.now() - start > 1000) return;
        if (scroller.scrollTop === from) {
          requestAnimationFrame(check);
          return;
        }
        requestAnimationFrame(() =>
          probe.wheelMs.push(performance.now() - start),
        );
      };
      requestAnimationFrame(check);
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "scroll",
    (event) => {
      const scrolled = event.target;
      if (
        scrolled instanceof Element &&
        scrolled.querySelector(':scope > [role="document"]') &&
        transcript()?.contains(scrolled)
      )
        probe.tops.push(scrolled.scrollTop);
    },
    { capture: true, passive: true },
  );
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries())
      probe.tasks.push({ at: entry.startTime, duration: entry.duration });
  }).observe({ entryTypes: ["longtask"] });

  const isHighlighted = (report: Report) => {
    const track = data.tracks[report.media]!;
    const run = transcript()?.querySelector<HTMLElement>(
      `[data-c="${track.offsets[report.ordinal]}"]`,
    );
    if (
      !run ||
      run.textContent !== track.words[report.ordinal] ||
      getComputedStyle(run).backgroundColor !== "rgb(223, 227, 232)"
    )
      return false;
    const scroller = run.closest('[role="document"]')?.parentElement;
    if (!scroller) return false;
    report.scrollTop = scroller.scrollTop;
    if (probe.anywhere) return true;
    const bounds = scroller.getBoundingClientRect();
    const rect = run.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.top >= Math.max(bounds.top, 0) &&
      rect.bottom <= Math.min(bounds.bottom, innerHeight)
    );
  };
  const frame = (at: number) => {
    if (current) {
      if (previousFrame !== undefined) current.frames.push(at - previousFrame);
      previousFrame = at;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  class Player {
    private time = 0;
    private playing = false;
    private disposed = false;
    constructor(
      _element: HTMLElement,
      private options: { videoId: string; events: Events },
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
      this.playing = false;
    }
    getCurrentTime() {
      if (probe.advance && this.playing && !this.disposed) {
        const ordinal = Math.min(
          data.tracks[this.options.videoId]!.words.length - 1,
          Math.floor((this.time * 1000 + 0.001) / data.stepMs) + 1,
        );
        // Interior position, outside the design's previous-word 50 ms tail.
        this.time = (ordinal * data.stepMs + 100) / 1000;
        const at = performance.now();
        current?.polls.push({ media: this.options.videoId, at });
        if (probe.collect) {
          const report: Report = {
            media: this.options.videoId,
            ordinal,
            at,
          };
          probe.reports.push(report);
          const stillCurrent = () =>
            !this.disposed &&
            performance.now() - report.at <= 1000 &&
            probe.reports.at(-1) === report;
          const check = () => {
            if (!stillCurrent()) return;
            if (!isHighlighted(report)) {
              requestAnimationFrame(check);
              return;
            }
            // Confirm after this frame's render, before it can be replaced.
            // Keep the next-frame timestamp used for the latency budget.
            setTimeout(() => {
              if (!stillCurrent()) return;
              if (isHighlighted(report)) {
                requestAnimationFrame(() => {
                  report.painted = performance.now();
                });
              } else {
                requestAnimationFrame(check);
              }
            }, 0);
          };
          requestAnimationFrame(check);
        }
      }
      return this.time;
    }
    getDuration() {
      return data.duration;
    }
    playVideo() {
      this.playing = true;
      this.options.events.onStateChange({ data: 1 });
    }
    pauseVideo() {
      this.playing = false;
      this.options.events.onStateChange({ data: 2 });
    }
    seekTo(seconds: number) {
      this.time = seconds;
      if (inputAt <= 0) throw new Error("Seek has no transcript input");
      probe.seeks.push({
        media: this.options.videoId,
        seconds,
        latency: performance.now() - inputAt,
      });
      inputAt = 0;
    }
    setVolume() {}
    mute() {}
    unMute() {}
  }
  Object.assign(window, {
    __playbackProbe: probe,
    YT: { Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 } },
  });
}

declare global {
  interface Window {
    __playbackProbe: Probe;
  }
}

const paint = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
const transcript = (page: Page) =>
  page.getByRole("region", { name: "Transcript" });
const documentText = (page: Page) => transcript(page).getByRole("document");

/** Independently locate the fixture character, even when merged into a run. */
async function wordRect(page: Page, word: string, offset: number) {
  return documentText(page).evaluate(
    (doc, target) => {
      let run: HTMLElement | undefined;
      for (const candidate of doc.querySelectorAll<HTMLElement>("[data-c]")) {
        if (Number(candidate.dataset.c) <= target.offset) run = candidate;
        else break;
      }
      if (!run) return null;
      let relative = target.offset - Number(run.dataset.c);
      if (
        run.textContent?.slice(relative, relative + target.word.length) !==
        target.word
      )
        return null;
      const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent?.length ?? 0;
        if (relative >= length) {
          relative -= length;
          continue;
        }
        const range = document.createRange();
        range.setStart(node, relative);
        range.setEnd(node, relative + 1);
        const rect = range.getBoundingClientRect();
        const bounds = doc.parentElement!.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          visible:
            rect.width > 0 &&
            rect.top >= Math.max(bounds.top, 0) &&
            rect.bottom <= Math.min(bounds.bottom, innerHeight),
        };
      }
      return null;
    },
    { word, offset },
  );
}
/** Every word is in the page: a long transcript draws its first ones first. */
const wholeText = (page: Page) =>
  page.waitForFunction(
    (length) => {
      const runs = document.querySelectorAll<HTMLElement>(
        '[aria-label="Transcript"] [data-c]',
      );
      const last = runs[runs.length - 1];
      return (
        last !== undefined &&
        Number(last.dataset.c) + last.textContent!.length >= length
      );
    },
    words.join(" ").length - 200,
  );
async function visibleWord(page: Page, word: string, offset: number) {
  await expect
    .poll(async () => (await wordRect(page, word, offset))?.visible, {
      intervals: [10, 20, 50],
      timeout: 10_000,
    })
    .toBe(true);
  await paint(page);
  expect((await wordRect(page, word, offset))?.visible).toBe(true);
}
async function clickWord(page: Page, word: string, offset: number) {
  const rect = await wordRect(page, word, offset);
  expect(rect?.visible).toBe(true);
  await page.mouse.click(rect!.x, rect!.y);
}
async function exactSeeks(
  page: Page,
  expected: { media: string; seconds: number }[],
) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__playbackProbe.seeks.map(({ media, seconds }) => ({
          media,
          seconds,
        })),
      ),
    )
    .toEqual(expected);
}
async function firstWordPlaying(page: Page) {
  await expect(transcript(page).locator('[data-c="0"]')).toHaveCSS(
    "background-color",
    "rgb(223, 227, 232)",
  );
  await paint(page);
}
async function collectReports(page: Page, count: number) {
  const start = await page.evaluate(() => {
    const p = window.__playbackProbe;
    p.collect = true;
    p.advance = true;
    return p.reports.length;
  });
  await page.waitForFunction(
    ({ start, count }) =>
      window.__playbackProbe.reports.length >= start + count,
    { start, count },
    { timeout: 15_000 },
  );
  // Stop collecting before another provider poll; keep playback advancing.
  await page.evaluate(() => {
    window.__playbackProbe.collect = false;
  });
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ start, count }) => {
            const reports = window.__playbackProbe.reports.slice(
              start,
              start + count,
            );
            const missing = reports
              .filter((r) => r.painted === undefined)
              .map(({ media, ordinal }) => ({ media, ordinal }));
            return { count: reports.length, missing };
          },
          { start, count },
        ),
      { intervals: [10, 20, 50], timeout: 2_000 },
    )
    .toEqual({ count, missing: [] });
  const reports = await page.evaluate(
    ({ start, count }) =>
      window.__playbackProbe.reports.slice(start, start + count),
    { start, count },
  );
  for (let i = 1; i < reports.length; i++) {
    expect(reports[i]!.ordinal).toBe(reports[i - 1]!.ordinal + 1);
    expect(reports[i]!.media).toBe(reports[0]!.media);
  }
  return reports;
}

/** Answer everything from the synthetic project, and block the rest. */
async function isolate(
  context: BrowserContext,
  blocked: string[],
  handlers: {
    onRead?(path: string): void;
    /** Without it, logging a clip is blocked like any other write. */
    onLog?(
      command: ReturnType<typeof CreateTranscriptClipItemRequestSchema.parse>,
    ): unknown;
  } = {},
) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // Only this exact synthetic log command can write. No network fallthrough.
    if (
      handlers.onLog &&
      url.origin === PERF_ORIGIN &&
      url.pathname === scope + "/items" &&
      !url.search &&
      request.method() === "POST"
    ) {
      const command = CreateTranscriptClipItemRequestSchema.parse(
        request.postDataJSON(),
      );
      return route.fulfill({ status: 201, json: handlers.onLog(command) });
    }
    const result = playbackRoute({
      url: request.url(),
      method: request.method(),
      body: request.postData(),
    });
    if (result.kind === "asset") return route.continue();
    if (url.pathname === downloadPath || url.pathname === versionPath)
      handlers.onRead?.(url.pathname);
    if (result.kind === "blocked") {
      blocked.push(
        request.method() + " " + url.pathname + ": " + result.reason,
      );
      return route.abort("blockedbyclient");
    }
    return route.fulfill({ status: result.status, json: result.json });
  });
  await serveFixturePoster(context);
  await serveFixturePoster(context, media2);
  await context.routeWebSocket("**/*", async (socket) => {
    blocked.push("WebSocket " + socket.url());
    await socket.close();
  });
  await context.addInitScript(installClock, {
    duration: DURATION_MS / 1000,
    stepMs: wordMs,
    find: findWord,
    tracks: {
      [providerMediaId]: { words, offsets },
      [media2]: { words: words2, offsets: offsets2 },
    },
  });
}

test("production 30k-word playback, distant seeks, typed Find, selection and source switch", async ({
  browser,
}, testInfo) => {
  const samples: PlaybackSample[] = [];
  const browserWork: {
    idle: Record<string, number>;
    active: Record<string, number>;
  }[] = [];
  const path = testInfo.outputPath("playback-receipt.json");
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    const blocked: string[] = [];
    const errors: string[] = [];
    let saved: unknown;
    let diagnosticPage: Page | undefined;
    const logged: unknown[] = [];
    const transcriptReads: string[] = [];
    try {
      await isolate(context, blocked, {
        onRead: (path) => transcriptReads.push(path),
        onLog(command) {
          logged.push(command);
          const selection = command.clip.selection;
          const item = LibraryItemSchema.parse({
            id: "019fbd01-1c70-72ea-8dbc-000000090001",
            kind: "clip",
            projectId,
            sourceId: command.sourceId,
            content: {
              startMs: selection.exportStartMs,
              endMs: selection.exportEndMs,
            },
            notes: command.clip.notes,
            topics: command.clip.tags,
            createdBy: userId,
            version: 1,
            createdAt: now,
            updatedAt: now,
          });
          saved = item;
          return item;
        },
      });
      const page = await context.newPage();
      diagnosticPage = page;
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      const counters = [
        "ScriptDuration",
        "LayoutDuration",
        "RecalcStyleDuration",
        "TaskDuration",
        "LayoutCount",
        "RecalcStyleCount",
      ];
      const work = async () =>
        Object.fromEntries(
          (await cdp.send("Performance.getMetrics")).metrics
            .filter((m) => counters.includes(m.name))
            .map((m) => [m.name, m.value]),
        );
      const delta = (
        before: Record<string, number>,
        after: Record<string, number>,
      ) =>
        Object.fromEntries(
          counters.map((name) => {
            if (before[name] === undefined || after[name] === undefined)
              throw new Error("Missing Chromium work metric: " + name);
            return [name, after[name] - before[name]];
          }),
        );
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("response", (response) => {
        if (response.status() >= 400)
          errors.push("HTTP " + response.status() + " " + response.url());
      });
      await page.goto(PERF_ORIGIN);
      await page.locator(`[data-popen="${projectId}"]`).click();
      const open = async (title: string, first: string) => {
        const source = page
          .getByRole("region", { name: "Research sources" })
          .getByRole("button", { name: title, exact: true });
        // Start the saved-source budget once the Sources list offers the click.
        await expect(source).toBeVisible({ timeout: 30_000 });
        const started = nodePerformance.now();
        await source.click();
        await visibleWord(page, first, 0);
        const elapsed = nodePerformance.now() - started;
        await wholeText(page);
        const whole = nodePerformance.now() - started;
        await expect(
          page
            .getByRole("complementary", { name: "Player" })
            .locator('.video-rail-embed[data-player-state="ready"]'),
        ).toBeVisible();
        return { elapsed, whole };
      };
      const opened = await open(videoTitle, words[0]!);
      const idleBefore = await work();
      await page.evaluate(() => window.__playbackProbe.start("idle"));
      await page.waitForTimeout(1500);
      await page.evaluate(() => window.__playbackProbe.stop());
      const idleWork = delta(idleBefore, await work());
      await clickWord(page, words[0]!, 0);
      const expected = [{ media: providerMediaId, seconds: 0 }];
      await exactSeeks(page, expected);
      await firstWordPlaying(page);
      const activeBefore = await work();
      await page.evaluate(() => window.__playbackProbe.start("active"));
      const initialReports = await collectReports(page, 10);
      expect(initialReports.every((r) => r.media === providerMediaId)).toBe(
        true,
      );

      const search = transcript(page).getByRole("textbox", {
        name: "Search transcript",
      });
      await page.keyboard.press("Control+f");
      await expect(search).toBeFocused();
      await search.pressSequentially(findWord);
      await expect(search).toHaveValue(findWord);
      await expect(
        transcript(page).getByText("1 of 3", { exact: true }),
      ).toBeVisible();
      await page.waitForFunction(
        () => window.__playbackProbe.findPaintMs !== undefined,
      );
      const findMs = await page.evaluate(
        () => window.__playbackProbe.findPaintMs!,
      );
      for (const index of [1, 2]) {
        await search.press("Enter");
        expected.push({
          media: providerMediaId,
          seconds: (findOrdinals[index]! * wordMs) / 1000,
        });
        await exactSeeks(page, expected);
        await expect(
          transcript(page).getByText(`${index + 1} of 3`, { exact: true }),
        ).toBeVisible();
        await visibleWord(page, findWord, offsets[findOrdinals[index]!]!);
      }
      // The latest player reports near the distant match must paint there.
      const distantReports = await collectReports(page, 8);
      expect(distantReports[0]!.ordinal).toBeGreaterThan(findOrdinals[2]);
      // Exercise keyboard selection while playback continues at the far end.
      const doc = documentText(page);
      await doc.focus();
      await doc.press("ArrowLeft");
      await doc.press("Shift+ArrowRight");
      await doc.press("Shift+ArrowRight");
      const tools = page
        .locator('[data-f="tools"]')
        .filter({ has: page.getByLabel("Selected text") });
      const selected = `“${words.slice(0, 2).join(" ")}”`;
      await expect(tools.getByLabel("Selected text")).toHaveText(selected);
      await expect(
        tools.getByRole("textbox", { name: /^In time/ }),
      ).toHaveValue("0:00.0");
      await expect(
        tools.getByRole("textbox", { name: /^Out time/ }),
      ).toHaveValue("0:00.72");
      await page.waitForTimeout(1000);
      await expect(tools.getByLabel("Selected text")).toHaveText(selected);
      const log = tools.getByRole("button", { name: /Log clip/ });
      await expect(log).toBeEnabled();
      const readsBeforeLog = transcriptReads.length;
      const refreshed = page.waitForResponse((response) =>
        [downloadPath, versionPath].includes(new URL(response.url()).pathname),
      );
      await log.click();
      await expect.poll(() => logged.length).toBe(1);
      expect(logged[0]).toMatchObject({
        sourceId: fixture.sources[0]!.id,
        publication: {
          transcriptVersionId: fixture.published.transcriptVersionId,
        },
        clip: { selection: { exportStartMs: 0, exportEndMs: 720 } },
      });
      expect(saved).toMatchObject({
        kind: "clip",
        sourceId: fixture.sources[0]!.id,
      });
      await expect(tools).toHaveCount(0);
      // Logging refreshes the project. Keep recording past the transcript read
      // it causes, and past any work on the answer: eight more player reports.
      await (await refreshed).finished();
      const pollsAtRefresh = await page.evaluate(
        () => window.__playbackProbe.windows.active!.polls.length,
      );
      await page.waitForFunction(
        (count) => window.__playbackProbe.windows.active!.polls.length >= count,
        pollsAtRefresh + 8,
        { timeout: 15_000 },
      );
      const readsAfterLog = transcriptReads.slice(readsBeforeLog);
      await page.evaluate(() => {
        const p = window.__playbackProbe;
        p.stop();
        p.advance = false;
      });
      browserWork.push({
        idle: idleWork,
        active: delta(activeBefore, await work()),
      });
      await page
        .getByRole("navigation", { name: "Research" })
        .locator('[data-restab="sources"], button:text-is("Sources")')
        .click();
      const switched = await open(title2, sentinel);
      expect(await wordRect(page, words[0]!, 0)).toBeNull();
      await clickWord(page, sentinel, 0);
      expected.push({ media: media2, seconds: 0 });
      await exactSeeks(page, expected);
      await firstWordPlaying(page);
      await page.evaluate(() => window.__playbackProbe.start("switched"));
      const switchedReports = await collectReports(page, 8);
      expect(switchedReports.every((r) => r.media === media2)).toBe(true);
      await page.evaluate(() => {
        window.__playbackProbe.stop();
        window.__playbackProbe.advance = false;
      });
      const evidence = await page.evaluate(() => {
        const p = window.__playbackProbe;
        const tasks = (name: string) => {
          const w = p.windows[name]!;
          return p.tasks
            .filter((t) => t.at >= w.start && t.at < w.end!)
            .map((t) => t.duration);
        };
        return {
          seeks: p.seeks,
          idle: p.windows.idle!.frames,
          active: p.windows.active!.frames,
          idleTasks: tasks("idle"),
          activeTasks: tasks("active"),
          switched: p.windows.switched!.frames,
          switchedTasks: tasks("switched"),
          providerWindows: {
            active: {
              start: p.windows.active!.start,
              end: p.windows.active!.end!,
              polls: p.windows.active!.polls,
            },
            switched: {
              start: p.windows.switched!.start,
              end: p.windows.switched!.end!,
              polls: p.windows.switched!.polls,
            },
          },
        };
      });
      const reportGroups = [initialReports, distantReports, switchedReports];
      samples.push({
        openMs: opened.elapsed,
        switchMs: switched.elapsed,
        openWholeMs: opened.whole,
        switchWholeMs: switched.whole,
        seekMs: evidence.seeks.map((s) => s.latency),
        findMs,
        highlightMs: reportGroups.flatMap((group) =>
          group.map((r) => r.painted! - r.at),
        ),
        providerWindows: evidence.providerWindows,
        switchedFramesMs: evidence.switched,
        switchedLongTasksMs: evidence.switchedTasks,
        idleFramesMs: evidence.idle,
        activeFramesMs: evidence.active,
        idleLongTasksMs: evidence.idleTasks,
        activeLongTasksMs: evidence.activeTasks,
        afterLog: {
          transcriptReads: readsAfterLog.length,
          transcriptDownloads: readsAfterLog.filter(
            (path) => path === downloadPath,
          ).length,
        },
      });
      expect(blocked).toEqual([]);
      expect(errors).toEqual([]);
    } catch (error) {
      const probe = await diagnosticPage
        ?.evaluate(() => {
          const { reports, seeks, windows, tasks, findPaintMs } =
            window.__playbackProbe;
          return { reports, seeks, windows, tasks, findPaintMs };
        })
        .catch(() => undefined);
      const diagnosticPath = testInfo.outputPath(
        `sample-${i + 1}-diagnostics.json`,
      );
      await mkdir(dirname(diagnosticPath), { recursive: true });
      await writeFile(
        diagnosticPath,
        JSON.stringify(
          { blocked, errors, logged, samples, probe, browserWork },
          null,
          2,
        ),
      );
      await testInfo.attach(`sample-${i + 1}-diagnostics`, {
        path: diagnosticPath,
        contentType: "application/json",
      });
      throw error;
    } finally {
      await context.close();
    }
  }
  const summary = summarizePlayback(samples);
  const receipt = {
    schemaVersion: 2,
    fixtureSeed: FIXTURE_SEED,
    fixtureVersion: FIXTURE_VERSION,
    environment: {
      node: process.version,
      browser: browser.version(),
      viewport: VIEWPORT,
      platform: process.platform,
      arch: process.arch,
    },
    samples,
    browserWork,
    summary,
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(receipt, null, 2) + "\n", {
    flag: "wx",
  });
  await testInfo.attach("playback-receipt", {
    path,
    contentType: "application/json",
  });
  console.log("PLAYBACK #694", JSON.stringify(summary));
  expect(
    summary.targets.filter((target) => !target.pass),
    "Playback targets missed (raw receipt retained)",
  ).toEqual([]);
});

/** The transcript's scroller, and the edges of what it shows on screen: the
 * column runs past the bottom of this window. */
const scrollView = (page: Page) =>
  documentText(page).evaluate((doc) => {
    const scroller = doc.parentElement!;
    const box = scroller.getBoundingClientRect();
    return {
      scrollTop: scroller.scrollTop,
      top: Math.max(box.top, 0),
      bottom: Math.min(box.bottom, innerHeight),
      left: box.left,
      right: box.right,
    };
  });
/** The word drawn at a point, by its position in the fixture. */
async function wordAtPoint(page: Page, x: number, y: number) {
  const offset = await page.evaluate(
    ({ x, y }) => {
      const range = document.caretRangeFromPoint(x, y);
      const node = range?.startContainer;
      const run = node?.parentElement?.closest<HTMLElement>("[data-c]");
      return run && node?.nodeType === Node.TEXT_NODE
        ? Number(run.dataset.c) + range!.startOffset
        : undefined;
    },
    { x, y },
  );
  expect(offset, "a transcript word at the point").toBeDefined();
  return offsets.findLastIndex((start) => start <= offset!);
}
/** Turn the wheel over the transcript, as a hand does, and let it settle. */
async function scrollByHand(page: Page, deltas: number[]) {
  const view = await scrollView(page);
  await page.mouse.move((view.left + view.right) / 2, view.top + 150);
  await page.evaluate((top) => {
    window.__playbackProbe.tops = [top];
  }, view.scrollTop);
  for (const delta of deltas) {
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(50);
  }
  let settled = (await scrollView(page)).scrollTop;
  await expect
    .poll(
      async () => {
        const previous = settled;
        settled = (await scrollView(page)).scrollTop;
        return settled === previous;
      },
      { intervals: [50] },
    )
    .toBe(true);
  const tops = await page.evaluate(() => window.__playbackProbe.tops);
  // Nothing pulled the text the other way while the hand was scrolling.
  const direction = Math.sign(deltas[0]!);
  for (let i = 1; i < tops.length; i++)
    expect((tops[i]! - tops[i - 1]!) * direction).toBeGreaterThanOrEqual(0);
  return settled;
}
const playingRect = async (page: Page) => {
  const ordinal = await page.evaluate(
    () => window.__playbackProbe.reports.at(-1)!.ordinal,
  );
  return {
    ordinal,
    rect: (await wordRect(page, words[ordinal]!, offsets[ordinal]!))!,
  };
};
const setAnywhere = (page: Page, anywhere: boolean) =>
  page.evaluate((value) => {
    window.__playbackProbe.anywhere = value;
  }, anywhere);

/** Reports while playback runs off the bottom of the visible text: the view
 * must move once, forward, and keep the passage being spoken on screen. */
async function crossBottomEdge(page: Page) {
  const reports = await collectReports(page, 36);
  const tops = reports.map((report) => report.scrollTop!);
  const moves = tops.flatMap((top, i) =>
    i > 0 && top !== tops[i - 1] ? [i] : [],
  );
  expect(moves).toHaveLength(1);
  const crossed = moves[0]!;
  expect(tops[crossed]!).toBeGreaterThan(tops[crossed - 1]!);
  const before = reports[crossed - 1]!.ordinal;
  const { rect } = await playingRect(page);
  const view = await scrollView(page);
  expect(rect.visible).toBe(true);
  expect(rect.y).toBeLessThan((view.top + view.bottom) / 2);
  expect(
    (await wordRect(page, words[before]!, offsets[before]!))?.visible,
    "the words spoken before the move are still on screen",
  ).toBe(true);
  return reports;
}

test("hand scrolling and playback past the visible edge keep the reader's place", async ({
  browser,
}, testInfo) => {
  const samples: ScrollSample[] = [];
  for (let round = 0; round < SCROLL_ROUNDS; round++) {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    const blocked: string[] = [];
    const errors: string[] = [];
    try {
      await isolate(context, blocked);
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(PERF_ORIGIN);
      await page.locator(`[data-popen="${projectId}"]`).click();
      await page
        .getByRole("region", { name: "Research sources" })
        .getByRole("button", { name: videoTitle, exact: true })
        .click();
      await visibleWord(page, words[0]!, 0);
      await expect(
        page
          .getByRole("complementary", { name: "Player" })
          .locator('.video-rail-embed[data-player-state="ready"]'),
      ).toBeVisible();

      // Playback crosses the edge of the visible text by itself.
      const opened = await scrollView(page);
      expect(opened.scrollTop).toBe(0);
      const point = { x: opened.left + 200, y: opened.bottom - 80 };
      const near = await wordAtPoint(page, point.x, point.y);
      await page.mouse.click(point.x, point.y);
      await exactSeeks(page, [
        { media: providerMediaId, seconds: Math.round(near * wordMs) / 1000 },
      ]);
      await page.evaluate(() => window.__playbackProbe.start("scroll"));
      const edge = await crossBottomEdge(page);
      expect(edge[0]!.ordinal).toBe(near + 1);
      expect(edge[0]!.scrollTop).toBe(0);

      // Scroll on by hand to read further down while it keeps playing.
      const followed = (await scrollView(page)).scrollTop;
      await setAnywhere(page, true);
      const reading = await scrollByHand(page, Array(12).fill(100));
      expect(reading).toBeGreaterThan(followed + 1000);
      const view = await scrollView(page);
      const middle = { x: view.left + 200, y: (view.top + view.bottom) / 2 };
      const passage = await wordAtPoint(page, middle.x, middle.y);
      const place = () => wordRect(page, words[passage]!, offsets[passage]!);
      const held = await place();
      const away = await collectReports(page, 12);
      expect(away.map((report) => report.scrollTop)).toEqual(
        away.map(() => reading),
      );
      expect(await place()).toEqual(held);
      expect((await playingRect(page)).rect.visible).toBe(false);

      // Scroll back to just below the spoken line. Playback comes in from the
      // top edge without moving the text.
      const spoken = (await playingRect(page)).rect;
      const caughtAt = await scrollByHand(page, [spoken.y - view.top + 25]);
      expect((await playingRect(page)).rect.visible).toBe(false);
      await page.waitForFunction(
        () => {
          const run = [
            ...document.querySelectorAll<HTMLElement>(
              '[aria-label="Transcript"] [data-c]',
            ),
          ].find(
            (each) =>
              getComputedStyle(each).backgroundColor === "rgb(223, 227, 232)",
          );
          const box = run
            ?.closest('[role="document"]')
            ?.parentElement?.getBoundingClientRect();
          return (
            box !== undefined && run!.getBoundingClientRect().top > box.top + 45
          );
        },
        undefined,
        { polling: 100, timeout: 20_000 },
      );
      await setAnywhere(page, false);
      const caught = await collectReports(page, 4);
      expect(caught.map((report) => report.scrollTop)).toEqual(
        caught.map(() => caughtAt),
      );

      // Leave the spoken line near the bottom by hand: it is still followed.
      const { rect } = await playingRect(page);
      await scrollByHand(page, [rect.y - (view.bottom - 85)]);
      expect((await playingRect(page)).rect.visible).toBe(true);
      const resumed = await crossBottomEdge(page);

      const evidence = await page.evaluate(() => {
        const p = window.__playbackProbe;
        p.stop();
        p.advance = false;
        const w = p.windows.scroll!;
        return {
          wheels: p.wheels,
          wheelMs: p.wheelMs,
          framesMs: w.frames,
          longTasksMs: p.tasks
            .filter((t) => t.at >= w.start && t.at < w.end!)
            .map((t) => t.duration),
          providerWindow: { start: w.start, end: w.end!, polls: w.polls },
        };
      });
      samples.push({
        ...evidence,
        highlightMs: [...edge, ...away, ...caught, ...resumed].map(
          (report) => report.painted! - report.at,
        ),
      });
      expect(blocked).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
  const summary = summarizeScroll(samples);
  const path = testInfo.outputPath("scroll-receipt.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify(
      {
        schemaVersion: 1,
        fixtureSeed: FIXTURE_SEED,
        fixtureVersion: FIXTURE_VERSION,
        environment: {
          node: process.version,
          browser: browser.version(),
          viewport: VIEWPORT,
          platform: process.platform,
          arch: process.arch,
        },
        samples,
        summary,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx" },
  );
  await testInfo.attach("scroll-receipt", {
    path,
    contentType: "application/json",
  });
  console.log("SCROLL #694", JSON.stringify(summary));
  expect(
    summary.targets.filter((target) => !target.pass),
    "Scroll targets missed (raw receipt retained)",
  ).toEqual([]);
});

const keywordId = "019fbd01-1c70-72ea-8dbc-000000090010";
const written = {
  enabled: true,
  version: 1,
  createdBy: { userId, handle: "fixture", displayName: "Fixture" },
  createdAt: now,
  updatedAt: now,
};
const lastWordKeyword = {
  ...written,
  id: keywordId,
  projectId,
  label: lastWord,
  matchCount: 1,
  sourceCount: 1,
  aliases: [
    {
      ...written,
      id: "019fbd01-1c70-72ea-8dbc-000000090011",
      projectId,
      keywordId,
      language: "en",
      phrase: lastWord,
      normalizedPhrase: lastWord,
    },
  ],
};

/** Opens the long transcript and holds back the drawing of everything past its
 * first screens, until the returned function lets it happen. */
async function openHeld(context: BrowserContext) {
  // Registered later, so it answers first: a keyword whose only mention is the last word.
  await context.route(`**${scope}/keywords`, (route) =>
    route.fulfill({
      json: ProjectKeywordCatalogSchema.parse({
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
        keywords: [lastWordKeyword],
        suggestions: [],
      }),
    }),
  );
  await context.addInitScript(() => {
    const later = window.setTimeout.bind(window);
    let waiting: (() => void)[] | undefined = [];
    Object.assign(window, {
      __drawRest: () => {
        const held = waiting;
        waiting = undefined;
        held?.forEach((draw) => draw());
      },
      // The step that draws more words, as the production build writes it. If
      // it stops matching, the count of words drawn below fails.
      setTimeout: (handler: () => void, ...rest: [number?, ...unknown[]]) =>
        waiting && /\?\w+:(?:1\/0|Infinity)\)$/u.test(String(handler))
          ? waiting.push(handler)
          : later(handler, ...rest),
    });
  });
  const page = await context.newPage();
  await page.goto(PERF_ORIGIN);
  await page.locator(`[data-popen="${projectId}"]`).click();
  await page
    .getByRole("region", { name: "Research sources" })
    .getByRole("button", { name: videoTitle, exact: true })
    .click();
  await visibleWord(page, words[0]!, 0);
  await expect(
    page
      .getByRole("complementary", { name: "Player" })
      .locator('.video-rail-embed[data-player-state="ready"]'),
  ).toBeVisible();
  const chip = transcript(page).getByRole("button", {
    name: new RegExp(`^${lastWord}, 1 mention\\.`, "u"),
  });
  await expect(chip).toBeVisible();
  const drawn = (await documentText(page).innerText()).split(/\s+/u).length;
  expect(drawn, "only the first screens are drawn").toBeGreaterThan(1_000);
  expect(drawn).toBeLessThan(2_000);
  return { page, chip };
}

test("a long transcript is whole as soon as anyone uses it", async ({
  browser,
}) => {
  const uses: Record<string, (page: Page, chip: Locator) => Promise<unknown>> =
    {
      "nothing: the rest follows by itself": async (page) => {
        const before = await wordRect(page, words[40]!, offsets[40]!);
        await page.evaluate(() =>
          (window as unknown as { __drawRest(): void }).__drawRest(),
        );
        await wholeText(page);
        expect(await wordRect(page, words[40]!, offsets[40]!)).toEqual(before);
      },
      "Find jumps to a distant match": async (page) => {
        await page.keyboard.press("Control+f");
        await page.keyboard.type(findWord);
        await expect(
          transcript(page).getByText("1 of 3", { exact: true }),
        ).toBeVisible();
        await page.keyboard.press("Enter");
        await visibleWord(page, findWord, offsets[findOrdinals[1]]!);
      },
      "a keyword jumps to its only mention, at the end": async (page, chip) => {
        await chip.click();
        await visibleWord(page, lastWord, offsets[WORD_COUNT - 1]!);
      },
      "the keyboard moves and selects": async (page) => {
        await documentText(page).focus();
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("Shift+ArrowRight");
        await page.keyboard.press("Shift+ArrowRight");
        await expect(page.getByLabel("Selected text")).toHaveText(
          `“${words.slice(1, 3).join(" ")}”`,
        );
      },
      "a turn of the wheel scrolls on": async (page) => {
        const view = await scrollView(page);
        await page.mouse.move(view.left + 200, view.top + 100);
        await page.mouse.wheel(0, 300);
        await expect
          .poll(async () => (await scrollView(page)).scrollTop)
          .toBe(300);
      },
      "the player's own button plays": async (page) => {
        await page
          .getByRole("complementary", { name: "Player" })
          .getByRole("button", { name: /^Play\b/u })
          .first()
          .click();
      },
      "a click plays, and the text follows": async (page) => {
        await clickWord(page, words[20]!, offsets[20]!);
        await exactSeeks(page, [
          { media: providerMediaId, seconds: (20 * wordMs) / 1000 },
        ]);
        await collectReports(page, 4);
      },
    };
  for (const [name, use] of Object.entries(uses))
    await test.step(name, async () => {
      const context = await browser.newContext({
        viewport: VIEWPORT,
        serviceWorkers: "block",
      });
      const blocked: string[] = [];
      try {
        await isolate(context, blocked);
        const { page, chip } = await openHeld(context);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await use(page, chip);
        await wholeText(page);
        // It stays whole afterwards, paused or not.
        await page.keyboard.press("Escape");
        await paint(page);
        await wholeText(page);
        expect(errors).toEqual([]);
        expect(blocked).toEqual([]);
      } finally {
        await context.close();
      }
    });
});

test("a drag across a long range is selected, copied and logged whole", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    serviceWorkers: "block",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const blocked: string[] = [];
  const logged: ReturnType<
    typeof CreateTranscriptClipItemRequestSchema.parse
  >[] = [];
  try {
    await isolate(context, blocked, {
      onLog(command) {
        logged.push(command);
        return LibraryItemSchema.parse({
          id: "019fbd01-1c70-72ea-8dbc-000000090002",
          kind: "clip",
          projectId,
          sourceId: command.sourceId,
          content: {
            startMs: command.clip.selection.exportStartMs,
            endMs: command.clip.selection.exportEndMs,
          },
          notes: command.clip.notes,
          topics: command.clip.tags,
          createdBy: userId,
          version: 1,
          createdAt: now,
          updatedAt: now,
        });
      },
    });
    const { page } = await openHeld(context);
    // Press on a word, turn the wheel far past the first words drawn while
    // holding it, and let go on another.
    const from = (await wordRect(page, words[30]!, offsets[30]!))!;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await wholeText(page);
    for (let turn = 0; turn < 8; turn++) await page.mouse.wheel(0, 800);
    await expect
      .poll(async () => (await scrollView(page)).scrollTop)
      .toBeGreaterThan(5_000);
    const view = await scrollView(page);
    const end = { x: view.left + 250, y: (view.top + view.bottom) / 2 };
    await page.mouse.move(end.x, end.y, { steps: 3 });
    const last = await wordAtPoint(page, end.x, end.y);
    expect(last).toBeGreaterThan(1_500);
    await page.mouse.up();
    const passage = words.slice(30, last + 1).join(" ");
    const tools = page
      .locator('[data-f="tools"]')
      .filter({ has: page.getByLabel("Selected text") });
    await expect(tools.getByLabel("Selected text")).toHaveText(`“${passage}”`);
    await tools.getByRole("button", { name: "Copy with citation" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain(passage);
    await tools.getByRole("button", { name: /Log clip/ }).click();
    await expect.poll(() => logged.length).toBe(1);
    expect(logged[0]!.clip.selection).toMatchObject({
      text: passage,
      transcriptStartMs: 30 * wordMs,
      transcriptEndMs: (last + 1) * wordMs,
      firstTokenId: fixture.published.transcript.tokens[30]!.id,
      lastTokenId: fixture.published.transcript.tokens[last]!.id,
    });
    expect(blocked).toEqual([]);
  } finally {
    await context.close();
  }
});
