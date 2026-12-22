import { expect, test, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance as nodePerformance } from "node:perf_hooks";
import {
  CreateTranscriptClipItemRequestSchema,
  LibraryItemSchema,
} from "@research-video/contracts";
import {
  DURATION_MS,
  FIXTURE_SEED,
  FIXTURE_VERSION,
  findOrdinals,
  findWord,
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
  summarizePlayback,
  type PlaybackSample,
  type ProviderPoll,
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
type Report = { media: string; ordinal: number; at: number; painted?: number };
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
    const bounds = scroller.getBoundingClientRect();
    const rect = run.getBoundingClientRect();
    return (
      rect.width > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom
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
          const check = () => {
            if (
              this.disposed ||
              performance.now() - report.at > 1000 ||
              probe.reports.at(-1) !== report
            )
              return;
            if (!isHighlighted(report)) {
              requestAnimationFrame(check);
              return;
            }
            requestAnimationFrame(() => {
              if (isHighlighted(report) && probe.reports.at(-1) === report)
                report.painted = performance.now();
            });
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
            rect.top >= bounds.top &&
            rect.bottom <= bounds.bottom,
        };
      }
      return null;
    },
    { word, offset },
  );
}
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
          ({ start, count }) =>
            window.__playbackProbe.reports
              .slice(start, start + count)
              .filter((r) => r.painted !== undefined).length,
          { start, count },
        ),
      { intervals: [10, 20, 50], timeout: 2_000 },
    )
    .toBe(count);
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
      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        // Only this exact synthetic log command can write. No network fallthrough.
        if (
          url.origin === PERF_ORIGIN &&
          url.pathname === scope + "/items" &&
          !url.search &&
          request.method() === "POST"
        ) {
          const command = CreateTranscriptClipItemRequestSchema.parse(
            request.postDataJSON(),
          );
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
          return route.fulfill({ status: 201, json: item });
        }
        const result = playbackRoute({
          url: request.url(),
          method: request.method(),
        });
        if (result.kind === "asset") return route.continue();
        if (url.pathname === downloadPath || url.pathname === versionPath)
          transcriptReads.push(url.pathname);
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
        const started = nodePerformance.now();
        await page
          .getByRole("region", { name: "Research sources" })
          .getByRole("button", { name: title, exact: true })
          .click();
        await visibleWord(page, first, 0);
        const elapsed = nodePerformance.now() - started;
        await expect(
          page
            .getByRole("complementary", { name: "Player" })
            .locator('.video-rail-embed[data-player-state="ready"]'),
        ).toBeVisible();
        return elapsed;
      };
      const openMs = await open(videoTitle, words[0]!);
      const idleBefore = await work();
      await page.evaluate(() => window.__playbackProbe.start("idle"));
      await page.waitForTimeout(1500);
      await page.evaluate(() => window.__playbackProbe.stop());
      const idleWork = delta(idleBefore, await work());
      await clickWord(page, words[0]!, 0);
      const expected = [{ media: providerMediaId, seconds: 0 }];
      await exactSeeks(page, expected);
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
      const switchMs = await open(title2, sentinel);
      expect(await wordRect(page, words[0]!, 0)).toBeNull();
      await clickWord(page, sentinel, 0);
      expected.push({ media: media2, seconds: 0 });
      await exactSeeks(page, expected);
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
        openMs,
        switchMs,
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
