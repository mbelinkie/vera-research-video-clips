import {
  chromium,
  expect,
  test as base,
  type BrowserContext,
  type Page,
  type Worker,
} from "@playwright/test";
import {
  readSavedPageRequest,
  type SavedPageRequest,
} from "@research-video/contracts";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";

import { servePages, wordColor, type PageServer } from "./pages.ts";

/** [file, exact text in it, replacement]: a fault put back on purpose. */
export type Fault = [file: string, from: string, to: string];

export type Outcome = {
  page?: SavedPageRequest;
  stopped?: string;
  /** A picture it stopped waiting for has begun to arrive. */
  coming?: boolean;
  timings?: Record<string, number>;
  ms: number;
};

type Lab = {
  context: BrowserContext;
  worker: Worker;
  id: string;
  server: PageServer;
  /** Relaunch Chrome using the very same on-disk profile. */
  restart: () => Promise<Worker>;
  /** Opens a page in front, at a browser zoom. */
  open: (name: string, zoom?: number) => Promise<Page>;
  /** Saves the page in front, as the save window does. */
  capture: (page: Page, options?: { quote?: boolean }) => Promise<Outcome>;
};

/**
 * A copy of the extension. `engine` lets a test run the capture directly from
 * the service worker; that alone needs wider access than the real manifest.
 */
async function stage(directory: string, faults: Fault[], engine: boolean) {
  await cp(resolve("apps/chrome-extension"), directory, {
    recursive: true,
    filter: (source) => !source.includes("/chrome-extension/test"),
  });
  for (const [file, from, to] of faults) {
    const text = await readFile(join(directory, file), "utf8");
    // A control that no longer matches the code would prove nothing.
    if (text.split(from).length !== 2)
      throw new Error(`Expected once in ${file}: ${from}`);
    await writeFile(
      join(directory, file),
      text.replace(from, () => to),
    );
  }
  const path = join(directory, "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.host_permissions = engine ? ["<all_urls>"] : ["http://127.0.0.1/*"];
  await writeFile(path, JSON.stringify(manifest));
  if (engine) {
    const background = join(directory, "background.js");
    await writeFile(
      background,
      `${await readFile(background, "utf8")}
import { captureLongPage as labCapture } from "./src/long-page.mjs";
import { openPage as labOpen } from "./src/whole-page.mjs";
globalThis.lab = { captureLongPage: labCapture, openPage: labOpen };\n`,
    );
  }
}

export async function openLab({
  faults = [],
  density = 1,
  engine = true,
}: { faults?: Fault[]; density?: number; engine?: boolean } = {}): Promise<
  Lab & { close: () => Promise<void> }
> {
  const root = await mkdtemp(join(tmpdir(), "vera-long-page-"));
  const extension = join(root, "extension");
  await stage(extension, faults, engine);
  const server = await servePages();
  const launch = () =>
    chromium.launchPersistentContext(join(root, "chrome"), {
      channel: "chromium",
      headless: process.env.VERA_LONG_PAGE_HEADED !== "1",
      viewport: null,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        "--enable-unsafe-extension-debugging",
        // The real density. Playwright's own setting only pretends.
        `--force-device-scale-factor=${density}`,
        "--window-size=1000,800",
        "--disable-background-networking",
        "--no-first-run",
      ],
    });
  let context = await launch();
  const serviceWorker = () =>
    context.serviceWorkers()[0] ?? context.waitForEvent("serviceworker");
  let worker = await serviceWorker();
  const id = new URL(worker.url()).hostname;
  // A fresh install opens the real welcome page. Finish that startup journey
  // before choosing a source tab, otherwise it can steal focus mid-capture.
  const welcomeUrl = `chrome-extension://${id}/welcome.html`;
  await expect
    .poll(
      () => context.pages().filter((page) => page.url() === welcomeUrl).length,
    )
    .toBe(1);
  const welcome = context.pages().find((page) => page.url() === welcomeUrl)!;
  if (context.pages().length === 1) await context.newPage();
  await welcome.close();
  return {
    get context() {
      return context;
    },
    get worker() {
      return worker;
    },
    id,
    server,
    async restart() {
      await context.close();
      context = await launch();
      worker = await serviceWorker();
      if (new URL(worker.url()).hostname !== id)
        throw new Error("Extension identity changed after Chrome restart");
      return worker;
    },
    async open(name, zoom = 1) {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(server.url(name));
      await page.bringToFront();
      await worker.evaluate(async (factor) => {
        const { chrome } = globalThis as any;
        const [tab] = await chrome.tabs.query({ active: true });
        await chrome.tabs.setZoom(tab.id, factor);
      }, zoom);
      await page.waitForTimeout(150);
      return page;
    },
    async capture(page, { quote = false } = {}) {
      await page.bringToFront();
      const started = Date.now();
      const outcome = await worker.evaluate(async (withQuote) => {
        const { chrome, lab } = globalThis as any;
        const [tab] = await chrome.tabs.query({ active: true });
        const [{ result: navigationKey }] =
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () =>
              `${location.href}|${performance.timeOrigin}|${(performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).type}`,
          });
        let opened: any;
        const timings: Record<string, number> = {};
        let coming = false;
        try {
          opened = await lab.openPage({
            tabId: tab.id,
            windowId: tab.windowId,
            navigationKey,
          });
          return {
            page: await lab.captureLongPage({
              page: opened.page,
              photograph: (taken: () => void) => opened.photograph(taken),
              quote: withQuote,
              onPicturesComing: () => (coming = true),
              timings,
            }),
            timings,
            coming,
          };
        } catch (error: any) {
          return { stopped: error.reason ?? String(error.stack ?? error) };
        } finally {
          opened?.close();
        }
      }, quote);
      return { ...outcome, ms: Date.now() - started };
    },
    async close() {
      await context.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Each test gets its own browser; `use.faults` and `use.density` shape it. */
export const test = base.extend<{ lab: Lab }, object>({
  lab: async ({}, use, info) => {
    const lab = await openLab({
      density: Number(
        info.annotations.find(({ type }) => type === "density")?.description ??
          1,
      ),
    });
    await use(lab);
    await lab.close();
  },
});
export { expect };

/** The same check, on an extension with one fault put back. */
export async function withFaults<T>(
  faults: Fault[],
  run: (lab: Lab) => Promise<T>,
): Promise<T> {
  const lab = await openLab({ faults });
  try {
    return await run(lab);
  } finally {
    await lab.close();
  }
}

export type Raster = {
  data: Buffer;
  width: number;
  height: number;
  at: (x: number, y: number) => [number, number, number];
};

/** The saved strips, joined as a reader joins them, and checked on the way. */
export async function joined(saved: SavedPageRequest): Promise<Raster> {
  const parts: Buffer[] = [];
  for (const strip of saved.strips) {
    const { data, info } = await sharp(Buffer.from(strip.data, "base64"))
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([
      saved.raster.width,
      strip.height,
    ]);
    parts.push(data);
  }
  const data = Buffer.concat(parts);
  const { width, height } = saved.raster;
  return {
    data,
    width,
    height,
    at: (x, y) => {
      const offset = 3 * (y * width + x);
      return [data[offset]!, data[offset + 1]!, data[offset + 2]!];
    },
  };
}

/** The page as the contract reads it. Fails when the server would refuse it. */
export function accepted(outcome: Outcome): SavedPageRequest {
  expect(outcome.stopped).toBeUndefined();
  const read = readSavedPageRequest(outcome.page);
  expect(read.status === "refused" ? read.reason : read.status).toBe(
    "accepted",
  );
  return outcome.page!;
}

type Expected = {
  index: number;
  text: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
};

/** The words the page holds now, read independently of the extension. */
export const wordsOn = (page: Page): Promise<Expected[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-w]")].map((element) => {
      const box = element.getBoundingClientRect();
      return {
        index: Number(element.dataset.w),
        text: element.innerText,
        top: box.top + scrollY,
        bottom: box.bottom + scrollY,
        left: box.left,
        right: box.right,
      };
    }),
  );

/**
 * Judges the save from the picture alone. Each recorded word must lie on the
 * background color of the word it claims to be, in the page's own order.
 */
export async function judge(saved: SavedPageRequest, words: Expected[]) {
  const raster = await joined(saved);
  const { scale } = saved;
  let wrong = 0;
  let next = 0;
  const found = new Set<number>();
  for (const word of saved.words) {
    const color = commonColor(raster, word, scale);
    // Look a little ahead, past words that were not saved. Chrome can split
    // an unspaced run into several words, so one span can hold a few.
    const at = words.findIndex(
      ({ text, index }, position) =>
        position >= next &&
        position < next + 30 &&
        text.includes(word.text) &&
        near(color, wordColor(index)),
    );
    if (at < 0) {
      // One letter can fill its own box, and leaves no background to read.
      if ([...word.text].length > 1) wrong++;
      continue;
    }
    found.add(words[at]!.index);
    next = at;
  }
  const bottom = saved.raster.height / scale;
  const missing = words.filter(
    ({ index, bottom: end }) => end <= bottom - 2 && !found.has(index),
  );
  return { wrong, missing: missing.length, found: found.size, raster };
}

/**
 * Only the saved words that lie where the page has a colored one. The others
 * have no color to judge, and over a photograph can pass for one by chance.
 */
export const onColor = (
  saved: SavedPageRequest,
  words: Expected[],
): SavedPageRequest => ({
  ...saved,
  words: saved.words.filter((word) => {
    const x = word.x + word.width / 2;
    const y = word.y + word.height / 2;
    return words.some(
      ({ left, right, top, bottom }) =>
        x > left && x < right && y > top && y < bottom,
    );
  }),
});

/** The color most of a word's box has in the picture: its background. */
function commonColor(
  raster: Raster,
  word: { x: number; y: number; width: number; height: number },
  scale: number,
) {
  const seen = new Map<string, { count: number; sum: number[] }>();
  const right = Math.floor((word.x + word.width) * scale);
  // The color reaches a little above and below the letters.
  const top = Math.max(0, Math.ceil((word.y - 2) * scale));
  const bottom = Math.min(
    raster.height,
    Math.floor((word.y + word.height + 2) * scale),
  );
  let best = { count: 0, sum: [0, 0, 0] };
  for (let y = top; y < bottom; y++)
    for (let x = Math.ceil(word.x * scale); x < right; x++) {
      const pixel = raster.at(x, y);
      const key = pixel.map((value) => Math.round(value / 24)).join();
      const entry = seen.get(key) ?? { count: 0, sum: [0, 0, 0] };
      entry.count++;
      pixel.forEach((value, index) => (entry.sum[index]! += value));
      seen.set(key, entry);
      if (entry.count > best.count) best = entry;
    }
  return best.sum.map((value) => value / Math.max(1, best.count));
}

const near = (a: number[], b: number[]) =>
  a.every((value, index) => Math.abs(value - b[index]!) <= 27);

export const codes = (saved: SavedPageRequest) =>
  saved.warnings.map(({ code }) => code).sort();
