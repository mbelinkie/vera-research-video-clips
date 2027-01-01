/* global document, getComputedStyle, Node, window */

// Browser half of the Research design-fidelity gate (RS-DF-01, #249), ported
// from the Timeline repository's DF-01 gate. Renders each locked design and the
// real app in the locked Chromium, compares them at three levels (structure and
// values, pixels, interaction routes) and writes the evidence: images, contact
// sheets, report.json and summary.md.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { arch, platform, release } from "node:os";
import path from "node:path";
import { setTimeout, clearTimeout } from "node:timers";
import { pathToFileURL, URL } from "node:url";

import { chromium } from "@playwright/test";

import {
  REPOSITORY_ROOT,
  VIEWPORTS,
  acceptedSize,
  appContentViewport,
  blockingFailures,
  cropImage,
  captureAppSide,
  compareRgba,
  compareStructure,
  exceptionsFor,
  loadFidelityInputs,
  maskRectangles,
  regionAt,
  selectPairs,
  validateMembersRosterPreset,
  validatePageWorkspacePreset,
  verifyReferences,
} from "./visual-fidelity.mjs";

// The PNG codec Playwright itself ships, so the gate adds no dependency.
const { PNG } = createRequire(import.meta.url)(
  "playwright-core/lib/utilsBundle",
);

// A fixed clock, en-US, sRGB, no LCD text, reduced motion, scale 1.
const FIXED_TIME = new Date("2026-12-04T15:00:00.000Z");
const SETTLE_CLOCK_MS = 20_000;
const STEP_CLOCK_MS = 2_000;
// The design is rendered this many times per viewport, each in a fresh
// browser context. Every repeat must match the first to the pixel: no retry,
// no tie-breaker, no tolerance (see Timeline #1245 for why a retry hides a flake).
export const DESIGN_RENDERS = 3;
const CONTEXT_OPTIONS = {
  deviceScaleFactor: 1,
  colorScheme: "light",
  locale: "en-US",
  timezoneId: "America/New_York",
  reducedMotion: "reduce",
};
// Software rendering with whole-tile redraws: with GPU or partial raster the
// corners of rounded boxes came out a colour level different between renders
// (Timeline DF-02, #1110).
export const LAUNCH_ARGS = [
  "--disable-gpu",
  "--disable-partial-raster",
  "--disable-lcd-text",
  "--force-color-profile=srgb",
  "--font-render-hinting=none",
];
const APP_HOST = "tests/fidelity/fidelity-app-host.ts";

// Computed values compared at level 1. Layout boxes are compared separately.
const STYLE_PROPERTIES = [
  "display",
  "position",
  "visibility",
  "opacity",
  "overflow-x",
  "overflow-y",
  "z-index",
  "color",
  "background-color",
  "background-image",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration-line",
  "text-transform",
  "white-space",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "box-shadow",
  "outline-style",
  "outline-width",
  "outline-color",
  "cursor",
  "flex-direction",
  "flex-wrap",
  "align-items",
  "justify-content",
  "gap",
  "transform",
];

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function errorLine(error) {
  return (error instanceof Error ? error.message : String(error)).split(
    "\n",
  )[0];
}

function mimeType(file) {
  return (
    {
      ".css": "text/css; charset=utf-8",
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".svg": "image/svg+xml",
      ".webp": "image/webp",
    }[path.extname(file).toLowerCase()] || "application/octet-stream"
  );
}

/** Serves only the locked design folders, read-only, on loopback. */
export async function startStaticServer(roots) {
  const resolvedRoots = roots.map((root) => path.resolve(root));
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(
        new URL(request.url, "http://127.0.0.1").pathname,
      );
      const requested = path.resolve(REPOSITORY_ROOT, `.${pathname}`);
      invariant(
        resolvedRoots.some((root) =>
          requested.startsWith(`${root}${path.sep}`),
        ),
        "path is outside the locked designs",
      );
      const info = await stat(requested);
      invariant(info.isFile(), "requested path is not a file");
      const body = await readFile(requested);
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": mimeType(requested),
      });
      response.end(body);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found\n");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function repositoryUrl(baseUrl, file) {
  const relative = path.relative(REPOSITORY_ROOT, path.resolve(file));
  invariant(
    relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    `file is outside the repository: ${file}`,
  );
  return `${baseUrl}/${relative.split(path.sep).map(encodeURIComponent).join("/")}`;
}

/** Start the app host; resolves once it prints its origin and sign-in code. */
export async function startAppHost(pageFixtureMode) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      APP_HOST,
      ...(pageFixtureMode ? [pageFixtureMode] : []),
    ],
    {
      cwd: REPOSITORY_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk.toString()));
  const lines = createInterface({ input: child.stdout });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(`the app did not start in 120 s:\n${stderr.join("")}`),
        ),
      120_000,
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `the app exited (${code}) before it was ready:\n${stderr.join("")}`,
        ),
      );
    });
    lines.on("line", (line) => {
      if (!line.startsWith("FIDELITY_APP_READY ")) return;
      clearTimeout(timer);
      resolve(JSON.parse(line.slice("FIDELITY_APP_READY ".length)));
    });
  });
  child.removeAllListeners("exit");
  return {
    ...ready,
    fixtureMode: pageFixtureMode,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.stdin.end();
        setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
      }),
  };
}

/** Designs are served unmodified. React comes from the locked copies; nothing else leaves the machine. */
async function routeDesignNetwork(context, references, log) {
  const runtime = new Map();
  for (const [url, entry] of Object.entries(references.runtime ?? {})) {
    runtime.set(url, await readFile(path.join(REPOSITORY_ROOT, entry.path)));
  }
  await context.route(/^https?:\/\//, async (route) => {
    const url = route.request().url();
    const { hostname } = new URL(url);
    if (hostname === "127.0.0.1") return route.continue();
    if (runtime.has(url)) {
      return route.fulfill({
        status: 200,
        contentType: "text/javascript; charset=utf-8",
        body: runtime.get(url),
      });
    }
    log.unmapped.add(url);
    return route.abort("blockedbyclient");
  });
}

function watchPage(page, log) {
  page.on("pageerror", (error) =>
    log.errors.push(`pageerror: ${error.message}`),
  );
  page.on("console", (message) => {
    if (message.type() === "error")
      log.errors.push(`console: ${message.text()}`.slice(0, 400));
  });
  // A locked design that asks for a file it does not have cannot be trusted
  // to render the same; list every failed local request.
  // The one exception: a design template's raw placeholder (src="{{ d.img }}")
  // is fetched once before the design fills it in. It is the locked file's own
  // markup, not a missing resource, so it is listed apart and does not fail.
  page.on("response", (response) => {
    if (response.status() < 400) return;
    const url = decodeURIComponent(response.url());
    if (/\{\{[^{}]*\}\}/.test(url.replace(/[?#].*$/, "")))
      log.placeholders.add(url.replace(/^https?:\/\/[^/]+/, ""));
    else log.failed.add(`${response.status()} ${url}`);
  });
}

function targetLocator(page, target) {
  const locator = target.selector
    ? page.locator(target.selector)
    : page.getByRole(target.role, { name: target.name, exact: true });
  return locator.nth(target.nth ?? 0);
}

async function runStep(page, step, side, viewport) {
  if (step.viewport && step.viewport !== viewport) return "skipped";
  const target =
    side === "design"
      ? (step.design ?? step.target)
      : step.app === undefined
        ? step.target
        : step.app;
  if (step.action === "press") {
    if (target) await targetLocator(page, target).press(step.key);
    else await page.keyboard.press(step.key);
    return "done";
  }
  if (!target) return "unmapped";
  const locator = targetLocator(page, target);
  if (step.action === "click") await locator.click();
  else if (step.action === "hover") await locator.hover();
  else if (step.action === "focus") await locator.focus();
  else if (step.action === "select") await locator.selectOption(step.value);
  else if (step.action === "wait")
    await locator.waitFor({ state: "visible", timeout: 30_000 });
  return "done";
}

/**
 * How far to move a design frame so its page box starts on a whole pixel: to
 * the nearest one, never further. A real window starts at 0, 0; the r14 review
 * page puts #F1280 at y = 938.265625, so borders and text rows inside it snap
 * to other pixel rows than in the app (RS-DF-21, #264).
 */
export function frameShift(box) {
  const shift = (value) => Math.round(value) - value;
  return { x: shift(box.x) || 0, y: shift(box.y) || 0 };
}

/**
 * Move the design frame to a whole pixel with a relative offset (layout only:
 * no transform, so nothing inside gains a containing block or a new layer).
 * Inline styles are not compared, and the frame's contents keep their layout.
 */
async function alignFrame(page, selector, expectAligned) {
  const box = await page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x + window.scrollX, y: rect.y + window.scrollY };
    });
  const shift = frameShift(box);
  if (shift.x === 0 && shift.y === 0) return;
  invariant(
    !expectAligned,
    `TL1104 frame starts off the pixel grid at ${box.x}, ${box.y}`,
  );
  await page
    .locator(selector)
    .first()
    .evaluate((element, { x, y }) => {
      const style = getComputedStyle(element);
      if (style.position !== "static" && style.position !== "relative")
        throw new Error(
          `design frame must be static or relative, not ${style.position}`,
        );
      const offset = (value) => Number.parseFloat(value) || 0;
      element.style.position = "relative";
      element.style.left = `${offset(style.left) + x}px`;
      element.style.top = `${offset(style.top) + y}px`;
    }, shift);
}

/** Use the design's nominal outer dimensions as the actual browser viewport.
 * Only remove the review harness's simulated window chrome; leave all app
 * content, state, and styles intact. State-book overviews still show chrome.
 */
export async function configureSigninBrowserFrame(page, region) {
  if (region.design.browserViewport !== true) return;
  await page.addStyleTag({
    content: `
      [data-frame] {
        border: 0 !important;
        border-radius: 0 !important;
        box-shadow: none !important;
      }
      [data-frame] > div:has(> [data-path]) { display: none !important; }
    `,
  });
}

/** Fail rather than silently capture a cropped or incorrectly sized canvas. */
export async function assertSigninBrowserFrame(page, region, viewportName) {
  if (region.design.browserViewport !== true) return;
  const { width, height } = VIEWPORTS[viewportName];
  const frame = await page.locator("[data-frame]").boundingBox();
  for (const selector of new Set([
    "[data-frame]",
    "[data-app]",
    region.design.selector,
  ])) {
    const box = await page.locator(selector).boundingBox();
    invariant(
      frame &&
        box &&
        box.width === width &&
        box.height === height &&
        box.x === frame.x &&
        box.y === frame.y,
      `${region.id} ${viewportName}: browserViewport ${selector} must fill the nominal frame`,
    );
  }
}

// #423 diagnostic draft: collect evidence for the two historical flaky
// regions and their other-size controls, without changing any capture result.
export function needsCaptureDiagnostics(regionId) {
  return (
    /^state\.tl1104\.research-viewer\.(1024x768|1280x800)$/.test(regionId) ||
    regionId === "research.frame.row1.home"
  );
}

export function createCaptureDiagnostics(region) {
  const evidence = { stages: [], errors: [] };
  let layers = [];
  let layerTreeChanges = 0;
  let paintEvents = 0;
  const recentPaints = [];
  const layerState = () => ({
    layerTreeChanges,
    paintEvents,
    layers,
    recentPaints: [...recentPaints],
  });
  const fail = (stage, error) =>
    evidence.errors.push({ stage, message: errorLine(error) });
  return {
    evidence,
    async attach(page) {
      try {
        const session = await page.context().newCDPSession(page);
        session.on("LayerTree.layerTreeDidChange", (event) => {
          layerTreeChanges += 1;
          layers = (event.layers ?? []).map(
            ({
              layerId,
              parentLayerId,
              backendNodeId,
              offsetX,
              offsetY,
              width,
              height,
              transform,
              paintCount,
              drawsContent,
            }) => ({
              layerId,
              parentLayerId,
              backendNodeId,
              offsetX,
              offsetY,
              width,
              height,
              transform,
              paintCount,
              drawsContent,
            }),
          );
        });
        session.on("LayerTree.layerPainted", ({ layerId, clip }) => {
          paintEvents += 1;
          recentPaints.push({ layerId, clip });
          if (recentPaints.length > 32) recentPaints.shift();
        });
        await session.send("LayerTree.enable");
      } catch (error) {
        fail("attach", error);
      }
    },
    async snapshot(page, stage) {
      try {
        const geometry = await page.evaluate(
          (selectors) => ({
            scroll: [window.scrollX, window.scrollY],
            viewport: [window.innerWidth, window.innerHeight],
            devicePixelRatio: window.devicePixelRatio,
            fonts: document.fonts.status,
            boxes: selectors.map((selector) => {
              const element = document.querySelector(selector);
              if (!element) return { selector, missing: true };
              const { x, y, width, height } = element.getBoundingClientRect();
              const style = getComputedStyle(element);
              return {
                selector,
                rect: { x, y, width, height },
                position: style.position,
                top: style.top,
                left: style.left,
                transform: style.transform,
                willChange: style.willChange,
              };
            }),
          }),
          [
            ...new Set([
              "[data-harness]",
              "[data-frame]",
              "[data-vera-home]",
              "[data-topline2]",
              ...[region.design.selector ?? "body"].flat(),
            ]),
          ],
        );
        evidence.stages.push({ stage, geometry, ...layerState() });
      } catch (error) {
        fail(stage, error);
      }
    },
    shot(bytes, attempt) {
      // These are the screenshots the existing settle loop already took.
      evidence.stages.push({
        stage: "screenshot",
        attempt,
        pngSha256: createHash("sha256").update(bytes).digest("hex"),
        ...layerState(),
      });
    },
  };
}

/** One block's box, in page coordinates. */
async function blockBox(page, selector) {
  return page
    .locator(selector)
    .first()
    .evaluate((element) => {
      // Paint the region on its own compositing layer, on both sides. Without
      // it, Chromium can anti-alias a rounded corner differently depending on
      // where on the page the region sits (RS-DF-03, #251: the Sources row's
      // Hide corners differed by one level wherever the app row was not at
      // the design's exact page offset). Opacity, not transform, so fixed
      // descendants keep the viewport as their containing block. Structure
      // compares neither inline styles nor will-change.
      element.style.willChange = "opacity";
      const rect = element.getBoundingClientRect();
      return {
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
      };
    });
}

export async function screenshotRegion(page, selector, viewportOnly = false) {
  const options = { animations: "disabled", caret: "hide", scale: "css" };
  if (!selector) return page.screenshot(options);
  // A region of several blocks is their joint box.
  const blocks = [];
  for (const entry of [selector].flat())
    blocks.push(await blockBox(page, entry));
  const x = Math.min(...blocks.map((block) => block.x));
  const y = Math.min(...blocks.map((block) => block.y));
  const box = {
    x,
    y,
    width: Math.max(...blocks.map((block) => block.x + block.width)) - x,
    height: Math.max(...blocks.map((block) => block.y + block.height)) - y,
  };
  // Whole-pixel clip, in page coordinates, so a frame at a half pixel never gains a row.
  invariant(
    box.width > 0 && box.height > 0,
    `region ${selector} has no visible box`,
  );
  const clip = {
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
  if (viewportOnly) {
    const viewport = page.viewportSize();
    // The preview has an outer review header: its region extends eight pixels
    // below the initial viewport. Move only the outer document enough to fit
    // the unchanged clip; Playwright otherwise silently trims viewport clips.
    const offset = await page.evaluate(({ x, y, width, height }) => {
      const left = Math.max(x + width - window.innerWidth, 0);
      const top = Math.max(y + height - window.innerHeight, 0);
      window.scrollTo({ left, top, behavior: "instant" });
      return { x: window.scrollX, y: window.scrollY };
    }, clip);
    clip.x -= offset.x;
    clip.y -= offset.y;
    invariant(
      viewport &&
        clip.x >= 0 &&
        clip.y >= 0 &&
        clip.x + clip.width <= viewport.width &&
        clip.y + clip.height <= viewport.height,
      "Viewport-only capture must fit inside the viewport without trimming",
    );
  }
  return page.screenshot({ ...options, clip, fullPage: !viewportOnly });
}

/** Every image on the page has loaded and decoded (a late poster is a flake). */
async function imagesReady(page) {
  await page.evaluate(async () => {
    await Promise.all(
      [...document.images].map((image) =>
        image.complete
          ? image.decode().catch(() => undefined)
          : new Promise((resolve) => {
              image.addEventListener("load", resolve, { once: true });
              image.addEventListener("error", resolve, { once: true });
            }),
      ),
    );
  });
}

/**
 * The page clock is paused. Run it forward so timed toasts and transitions
 * finish the same way every time, then wait until the region paints the same
 * twice running.
 */
export async function settle(
  page,
  selector,
  diagnostics,
  beforeScreenshot,
  viewportOnly = false,
) {
  await page.evaluate(() => document.fonts.ready);
  await page.clock.runFor(SETTLE_CLOCK_MS);
  await imagesReady(page);
  if (diagnostics) await diagnostics.snapshot(page, "resources-ready");
  // Promote the region's layer(s) and let the compositor commit them before
  // the first screenshot. Screenshotting in the same moment as the promotion
  // fixed the layer's raster phase at one of two values when the region sits
  // at a fractional page offset (RS-DF-10, #253: TL1104's frame at y =
  // 283.78125 rendered two ways at 1024x768; promoted first, 6 of 6 alike).
  if (selector)
    for (const entry of [selector].flat()) await blockBox(page, entry);
  if (diagnostics) await diagnostics.snapshot(page, "layer-promoted");
  await page.waitForTimeout(250);
  await beforeScreenshot?.();
  let previous = await screenshotRegion(page, selector, viewportOnly);
  diagnostics?.shot(previous, 0);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await page.waitForTimeout(250);
    const current = await screenshotRegion(page, selector, viewportOnly);
    diagnostics?.shot(current, attempt + 1);
    if (current.equals(previous))
      return { stable: true, bytes: current, attempts: attempt + 1 };
    previous = current;
  }
  return { stable: false, bytes: previous, attempts: 40 };
}

export async function collectStructure(page, selector) {
  return page.evaluate(
    ({ selector: rootSelector, properties }) => {
      // A region of several blocks is walked block by block from their joint box.
      const roots = Array.isArray(rootSelector)
        ? rootSelector.map((entry) => document.querySelector(entry))
        : [rootSelector ? document.querySelector(rootSelector) : document.body];
      if (roots.some((root) => !root)) return null;
      const boxes = roots.map((root) => root.getBoundingClientRect());
      const origin = {
        x: Math.min(...boxes.map((box) => box.x)),
        y: Math.min(...boxes.map((box) => box.y)),
      };
      const round = (value) => Math.round(value * 100) / 100;
      const skipped = new Set([
        "SCRIPT",
        "STYLE",
        "TEMPLATE",
        "NOSCRIPT",
        "LINK",
        "META",
      ]);
      const elements = [];
      const walk = (element, trail) => {
        if (skipped.has(element.tagName)) return;
        // An element with no box (display: none) has no position either.
        const rect = element.getClientRects().length
          ? element.getBoundingClientRect()
          : { x: origin.x, y: origin.y, width: 0, height: 0 };
        const style = getComputedStyle(element);
        const aria = {};
        for (const attribute of element.attributes) {
          if (attribute.name.startsWith("aria-"))
            aria[attribute.name] = attribute.value;
        }
        const text = [...element.childNodes]
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent)
          .join("")
          .replace(/\s+/g, " ")
          .trim();
        elements.push({
          path: trail,
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") ?? "",
          text,
          aria,
          box: {
            x: round(rect.x - origin.x),
            y: round(rect.y - origin.y),
            width: round(rect.width),
            height: round(rect.height),
          },
          // Embedded pictures become fresh blob: URLs on every load; their pixels are compared at level 2.
          style: Object.fromEntries(
            properties.map((property) => [
              property,
              style.getPropertyValue(property).replace(/blob:[^")]+/g, "blob:"),
            ]),
          ),
        });
        let index = 0;
        for (const child of element.children) {
          walk(child, `${trail}>${child.tagName.toLowerCase()}:${index}`);
          index += 1;
        }
      };
      roots.forEach((root, index) =>
        walk(
          root,
          roots.length > 1
            ? `${root.tagName.toLowerCase()}:${index}`
            : root.tagName.toLowerCase(),
        ),
      );
      return elements;
    },
    { selector, properties: STYLE_PROPERTIES },
  );
}

async function focusDescriptor(page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return "body";
    const name =
      element.getAttribute("aria-label") ??
      element.textContent?.replace(/\s+/g, " ").trim().slice(0, 60) ??
      "";
    return `${element.tagName.toLowerCase()}[role=${element.getAttribute("role") ?? ""}] ${name}`;
  });
}

async function ariaSnapshot(page, selector) {
  if (Array.isArray(selector)) {
    const blocks = [];
    for (const entry of selector)
      blocks.push(await page.locator(entry).first().ariaSnapshot());
    return blocks.join("\n");
  }
  const locator = selector
    ? page.locator(selector).first()
    : page.locator("body");
  return locator.ariaSnapshot();
}

/** Every page starts at the same fixed time. */
async function installClock(page) {
  await page.clock.install({ time: FIXED_TIME });
}

export async function pauseClock(page) {
  // The page clock keeps running between reading it and pausing it; on a busy
  // machine more than a second can pass, and pauseAt refuses a time in the past.
  for (let attempt = 1; ; attempt += 1) {
    const now = await page.evaluate(() => Date.now());
    try {
      await page.clock.pauseAt(now + 1_000);
      return;
    } catch (error) {
      if (attempt >= 5 || !/to the past/.test(String(error?.message)))
        throw error;
    }
  }
}

// Only these presets open a confirmation or status deep in the Members pane.
// Playwright's real clicks scroll to the control; design preset application does not.
const MEMBER_CONFIRMATION_CAPTURES = new Set([
  "members-remove",
  "members-hand-ownership",
  "members-conflict",
  "members-open-to-join",
  "members-invite-sent",
  "members-leave",
  "members-self-demote",
]);

export async function membersCaptureScroll(page, state, target) {
  if (!MEMBER_CONFIRMATION_CAPTURES.has(state)) return undefined;
  if (target !== undefined && (!Number.isFinite(target) || target < 0))
    throw new Error("Invalid design members scroll position");
  const pane = page.locator('[data-pop="settings"] [data-scroll="1"]:not(nav)');
  await pane.waitFor({ state: "visible", timeout: 30_000 });
  const actual = await pane.evaluate((element, top) => {
    if (top !== undefined) {
      const focus = element.ownerDocument.activeElement;
      element.scrollTop = top;
      if (element.ownerDocument.activeElement !== focus)
        throw new Error("Members capture scroll changed focus");
    }
    return element.scrollTop;
  }, target);
  if (target !== undefined && actual !== target)
    throw new Error(
      `Members capture scroll mismatch: expected ${target}, got ${actual}`,
    );
  return actual;
}

// Evidence only: preserve actual horizontal scroll, including any focus-induced
// movement. Never normalize it to manufacture a passing comparison.
export async function membersPaneGeometry(page) {
  return page.evaluate(() => {
    const pane = document.querySelector(
      '[data-pop="settings"] [data-scroll="1"]:not(nav)',
    );
    if (!pane) return null;
    const rect = pane.getBoundingClientRect();
    return {
      clientWidth: pane.clientWidth,
      scrollWidth: pane.scrollWidth,
      scrollLeft: pane.scrollLeft,
      scrollTop: pane.scrollTop,
      gridTemplateColumns: getComputedStyle(pane).gridTemplateColumns,
      children: [...pane.children].map((child) => {
        const box = child.getBoundingClientRect();
        return { x: box.x - rect.x, width: box.width };
      }),
    };
  });
}

const hasMembersEvidence = (region) =>
  region.id.startsWith("research.account.members-");

/**
 * Replaces the page behind a floating panel with one flat colour, so its
 * rounded corners do not compare the design's placeholder page with the app's
 * real one. Only the panel's ancestors and their other children are touched:
 * the panel, its border, corners and shadow still paint and are compared.
 */
export async function plainBackdrop(page, selector) {
  await page.evaluate((target) => {
    const set = (element, name, value) =>
      element.style.setProperty(name, value, "important");
    let inner = document.querySelector(target);
    if (!inner) throw new Error(`No panel ${target}`);
    while (inner.parentElement) {
      const outer = inner.parentElement;
      for (const sibling of outer.children)
        if (sibling !== inner && sibling.style) set(sibling, "opacity", "0");
      set(outer, "background", "none");
      set(outer, "border-color", "transparent");
      set(outer, "box-shadow", "none");
      // The design's simulated window clips the panel with its own rounded
      // corners, which changes the panel's corner smoothing by one level.
      set(outer, "border-radius", "0");
      inner = outer;
    }
    set(inner, "background", "#101216");
  }, selector);
}

/** One side (design or app) in its state: base capture, then each interaction route. */
async function captureSide(
  page,
  region,
  side,
  viewport,
  diagnostics,
  designScroll,
  groupedSpotlightScrollLimit,
) {
  const selector =
    side === "design"
      ? (region.design.selector ?? null)
      : (region.app.selector ?? null);
  await pauseClock(page);
  const state = region.app?.state;
  const beforePane = hasMembersEvidence(region)
    ? await membersPaneGeometry(page)
    : undefined;
  if (region.plainBackdrop) await plainBackdrop(page, selector);
  const normalize = side === "app" && MEMBER_CONFIRMATION_CAPTURES.has(state);
  const groupedSpotlight =
    side === "design" &&
    region.design.pageWorkspacePreset === "grouped-spotlight";
  if (normalize && designScroll === undefined)
    throw new Error("Missing design members scroll position");
  const settled = await settle(
    page,
    selector,
    diagnostics,
    normalize
      ? () => membersCaptureScroll(page, state, designScroll)
      : groupedSpotlight
        ? () => assertGroupedSpotlightScroll(page, groupedSpotlightScrollLimit)
        : undefined,
    // Full-page screenshotting reset the nested pane to zero at both sizes
    // (#423). The whole design region fits in the viewport after scrolling
    // the outer document; use the same Chromium clip without capturing
    // beyond the viewport.
    // The saved web page fits the app's window (#1009), so Playwright no
    // longer captures it beyond the viewport, while the tall review page always
    // was. That mode alone makes Chromium pick another monospace font and
    // re-raster rounded corners one level apart. Take both sides in the window.
    groupedSpotlight || region.design.frameHeight !== undefined,
  );
  if (groupedSpotlight)
    await assertGroupedSpotlightScroll(page, groupedSpotlightScrollLimit);
  const membersScroll = await membersCaptureScroll(page, state);
  const membersPane = hasMembersEvidence(region)
    ? { beforeSettle: beforePane, settled: await membersPaneGeometry(page) }
    : undefined;
  if (normalize && membersScroll !== designScroll)
    throw new Error(
      `Members capture scroll changed during capture: expected ${designScroll}, got ${membersScroll}`,
    );
  if (diagnostics) await diagnostics.snapshot(page, "settled");
  const base = {
    stable: settled.stable,
    bytes: settled.bytes,
    png: PNG.sync.read(settled.bytes),
    structure: await collectStructure(page, selector),
  };
  if (diagnostics) {
    diagnostics.evidence.finalRgbaSha256 = createHash("sha256")
      .update(base.png.data)
      .digest("hex");
  }
  const routes = [];
  for (const route of region.routes ?? []) {
    const steps = [];
    for (const step of route.steps) {
      const outcome = await runStep(page, step, side, viewport);
      if (outcome !== "done") {
        steps.push({ outcome });
        if (outcome === "unmapped") break;
        continue;
      }
      const after = await settle(page, selector);
      steps.push({
        outcome,
        stable: after.stable,
        png: PNG.sync.read(after.bytes),
        bytes: after.bytes,
        focus: await focusDescriptor(page),
        aria: await ariaSnapshot(page, selector),
      });
    }
    routes.push({ name: route.name, steps });
  }
  return { base, routes, membersScroll, membersPane };
}

// Use the locked design's documented preview prop bridge. The only inputs
// from the map are enumerated fixture names, not arbitrary props or scripts.
export async function applyPageWorkspacePreset(page, region) {
  const preset = region.design.pageWorkspacePreset;
  if (preset === undefined) return;
  validatePageWorkspacePreset(
    region.id,
    preset,
    region.reference.design,
    region.reference.entry,
    region.authority,
  );
  await page.evaluate((name) => {
    const root = window.__dcRootName();
    const scenario =
      name === "capture-failed"
        ? "nocap"
        : name === "grouped-spotlight"
          ? "ok"
          : "recap";
    const props = { scenario, startView: "pic", startN: 1 };
    if (name !== "capture-failed") {
      // The component's own sample() provides the locked groups and regions.
      // Model the embedding parent's save callback, as the reference app does:
      // the real Use as revision action supplies the new snapshot and revision.
      // The save callback makes the component use its embedded 100% height.
      // Supply the preview runtime's own dc-import host sizing prop, not a
      // DOM/style patch to the locked component. Standalone direct previews
      // already use 100vh, while an unsized embedded host collapses to its strip.
      props.__hostStyle = { height: "100vh" };
      props.title = "The block where the shade came back";
      props.page = { id: "P-0412", pg: { rev: 1, snap: null } };
      props.onSavePage = ({ snap, sum, rev, layout, supplied }) => {
        props.page = {
          ...props.page,
          pg: { ...props.page.pg, snap, sum, rev, layout, supplied },
        };
        window.__dcSetProps(root, props);
      };
    }
    window.__dcSetProps(root, props);
  }, preset);
}

/**
 * Call the locked r7 design's own apply(name) for one of its populated rosters
 * (#918). The design draws the roster from its own data; nothing in it is
 * edited. The region's setup steps then use the design's real controls.
 */
export async function applyMembersRosterPreset(page, region) {
  const preset = region.design.membersRosterPreset;
  if (preset === undefined) return;
  validateMembersRosterPreset(region.id, region);
  await page
    .locator("[data-hstate]")
    .waitFor({ state: "visible", timeout: 30_000 });
  const applied = await page.evaluate((name) => {
    const element = document.querySelector("[data-hstate]");
    const key = Object.keys(element).find((k) => k.startsWith("__reactFiber$"));
    for (let fiber = element[key]; fiber; fiber = fiber.return) {
      const design = fiber.stateNode?.logic;
      if (typeof design?.apply === "function") {
        design.apply(name);
        return true;
      }
    }
    return false;
  }, preset);
  invariant(applied, `${region.id}: the design has no roster preset control`);
}

/** Fail rather than compare with the default roster if the preset was lost. */
export async function assertMembersRosterPreset(page, region) {
  const preset = region.design.membersRosterPreset;
  if (preset === undefined) return;
  const summary =
    preset === "members-pending"
      ? /^5 members .* 1 invitation pending$/
      : preset === "members-long"
        ? /^20 members .* 1 invitation pending$/
        : /^20 members (?!.*invitation)/;
  const panel = page.locator('[data-pop="settings"]');
  const visible = { state: "visible", timeout: 30_000 };
  await panel.getByText(summary).first().waitFor(visible);
  if (preset === "members-long" || preset === "members-owner-long")
    await panel
      .getByText("Alexandra Rivera-Montgomery Castellanos")
      .first()
      .waitFor(visible);
}

// The preview's ResizeObserver and measured article height are not controlled
// by the paused clock. Before a preset click, require the actual fitted
// picture dimensions to agree with the pane and article, not merely a visible
// card (which can mount before the picture reaches its final size).
export async function waitForPageWorkspacePicture(page) {
  await page.locator('[data-f="page"]').waitFor({
    state: "visible",
    timeout: 30_000,
  });
  let previous = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const geometry = await page.evaluate(() => {
      const pane = document.querySelector('[data-f="pane"]');
      const picture = document.querySelector('[data-f="page"]');
      const article = picture?.firstElementChild;
      if (!pane?.clientWidth || !article?.offsetHeight) return null;
      const scale = Math.max(0.15, (pane.clientWidth - 34) / 1200);
      const sizing = getComputedStyle(picture);
      if (
        parseFloat(sizing.width) !== Math.round(1200 * scale) ||
        parseFloat(sizing.height) !== Math.round(article.offsetHeight * scale)
      )
        return null;
      return [
        pane.clientWidth,
        pane.clientHeight,
        picture.clientWidth,
        picture.clientHeight,
        article.offsetHeight,
        pane.scrollHeight,
      ].join(":");
    });
    if (geometry !== null && geometry === previous) return;
    previous = geometry;
    // Advance the existing virtual clock for pending measurement callbacks;
    // re-read real layout on each iteration, never retry a capture.
    await page.clock.runFor(32);
  }
  throw new Error(
    "Page workspace picture did not reach stable fitted dimensions",
  );
}

export async function assertGroupedSpotlightScroll(page, scrollLimit) {
  invariant(
    Number.isFinite(scrollLimit) && scrollLimit > 0,
    "Missing grouped Spotlight pre-preview scroll range",
  );
  const scroll = await page.evaluate((limit) => {
    const pane = document.querySelector('[data-f="pane"]');
    const picture = document.querySelector('[data-f="page"]');
    const mask = picture?.querySelector('[data-f="mask"]');
    const holes = [
      ...(mask?.querySelectorAll('mask rect[fill="black"]') ?? []),
    ];
    if (!pane || !holes.length) return null;
    const firstY = Math.min(...holes.map((rect) => rect.y.baseVal.value));
    const scale = mask.getBoundingClientRect().width / 1200;
    // Match scrollToRect: 70 px of lead-in, clamped to the pane's
    // range when the group was opened. Turning Spotlight on wraps the
    // toolbar hint and changes pane height, but does not scroll again.
    const expected = Math.round(
      Math.min(
        limit,
        pane.scrollHeight - pane.clientHeight,
        Math.max(0, firstY * scale - 70),
      ),
    );
    return { expected, actual: pane.scrollTop };
  }, scrollLimit);
  if (!scroll || scroll.expected <= 0 || scroll.actual !== scroll.expected)
    throw new Error(
      `Grouped Spotlight did not scroll to the first region: ${JSON.stringify(scroll)}`,
    );
}

// Do not silently capture a default preview if a named preset failed to mount
// or its actual design controls did not reach the requested state.
async function assertPageWorkspacePreset(page, preset, scrollLimit) {
  const visible = { state: "visible", timeout: 30_000 };
  const hidden = { ...visible, state: "hidden" };
  switch (preset) {
    case "capture-failed":
      await page.locator('[data-f="nopic"]').waitFor(visible);
      await page.locator('[data-f="page"]').waitFor(hidden);
      break;
    case "grouped-spotlight":
      await page.locator('[data-cardbtn="g1"]').waitFor(visible);
      await page.locator('[data-cardbtn="g2"]').waitFor(visible);
      await page
        .locator('[data-f="spot"][aria-pressed="true"]')
        .waitFor(visible);
      await page.locator('[data-f="mask"]').waitFor(visible);
      await assertGroupedSpotlightScroll(page, scrollLimit);
      break;
    case "changed-since-review":
      await page.locator('[data-f="recapbanner"]').waitFor(visible);
      await page.locator('[data-f="review"]').waitFor(visible);
      await page
        .locator('[data-f="savestate"]')
        .filter({ hasText: "revision 1" })
        .waitFor(visible);
      break;
    case "reviewed":
      await page.locator('[data-f="recapbanner"]').waitFor(hidden);
      await page.locator('[data-f="reviewlist"]').waitFor(hidden);
      await page
        .locator('[data-f="savestate"]')
        .filter({ hasText: "revision 2" })
        .waitFor(visible);
      await page.locator('[data-cardbtn="g1"]').waitFor(visible);
      await page.locator('[data-cardbtn="g2"]').waitFor(hidden);
      break;
  }
}

/**
 * Open a design in a fresh context. The clock is paused before the design
 * loads, so none of its start-up timers fire on the real clock; its own
 * start-up then gets a fixed 20 s, and every setup step a fixed 2 s.
 */
export async function openDesign(
  browser,
  server,
  references,
  region,
  viewportName,
  diagnostics,
) {
  const viewport = VIEWPORTS[viewportName];
  const window = region.design.window ?? {
    width: viewport.width,
    height: viewport.height,
  };
  const context = await browser.newContext({
    ...CONTEXT_OPTIONS,
    viewport: window,
  });
  const log = {
    errors: [],
    unmapped: new Set(),
    failed: new Set(),
    placeholders: new Set(),
  };
  await routeDesignNetwork(context, references, log);
  const page = await context.newPage();
  watchPage(page, log);
  if (diagnostics) await diagnostics.attach(page);
  await installClock(page);
  await page.clock.pauseAt(new Date(FIXED_TIME.getTime() + 1_000));
  const design = references.designs.find(
    (candidate) => candidate.id === region.reference.design,
  );
  const entry = design.entries[region.reference.entry];
  await page.goto(
    `${repositoryUrl(server.baseUrl, path.join(REPOSITORY_ROOT, design.source.root, entry))}${region.design.query ?? ""}`,
    { waitUntil: "load" },
  );
  if (region.design.pageWorkspacePreset !== undefined) {
    // The preview bridge boots asynchronously after its React dependencies.
    await page
      .locator('[data-ws="page"]')
      .waitFor({ state: "visible", timeout: 30_000 });
    await applyPageWorkspacePreset(page, region);
  }
  const shell = [
    "tl1104-shell-r2",
    "tl1104-shell-r2-research-631",
    "tl1104-shell-r2-research-632",
    "tl1104-shell-r2-research-802",
    "tl1104-shell-r2-research-848",
    "tl1104-shell-r2-research-516",
    "tl1104-shell-r2-research-1170",
    "tl1106-settings-r7",
  ].includes(design.id);
  if (shell) {
    // The review controls above the frame can end on a fractional row.
    // Moving an already painted frame (y = 283.78125 at 1024) can leave
    // Chromium reusing text and edges snapped one row away. Round the
    // controls' height during layout, before switching sizes or states.
    // Keep the relative positioning previously applied by alignFrame.
    await page.addStyleTag({
      content: `
        [data-harness] {
          min-height: 0;
          height: calc-size(max-content, round(nearest, size, 1px));
        }
        [data-frame] { position: relative; }
      `,
    });
  }
  await configureSigninBrowserFrame(page, region);
  await applyMembersRosterPreset(page, region);
  if (region.design.waitFor)
    await page
      .locator(region.design.waitFor)
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
  const steps = region.design.setup ?? [];
  if (diagnostics) await diagnostics.snapshot(page, "before-setup");
  await pauseClock(page);
  await page.clock.runFor(SETTLE_CLOCK_MS);
  if (
    steps.length &&
    region.design.pageWorkspacePreset !== undefined &&
    region.design.pageWorkspacePreset !== "capture-failed"
  )
    await waitForPageWorkspacePicture(page);
  let groupedSpotlightScrollLimit;
  for (const step of steps) {
    if (
      region.design.pageWorkspacePreset === "grouped-spotlight" &&
      step.target?.selector === '[data-f="spot"]'
    )
      groupedSpotlightScrollLimit = await page
        .locator('[data-f="pane"]')
        .evaluate((pane) => pane.scrollHeight - pane.clientHeight);
    await runStep(page, step, "design", viewportName);
    await page.clock.runFor(STEP_CLOCK_MS);
  }
  await assertPageWorkspacePreset(
    page,
    region.design.pageWorkspacePreset,
    groupedSpotlightScrollLimit,
  );
  await assertMembersRosterPreset(page, region);
  if (diagnostics) await diagnostics.snapshot(page, "before-alignment");
  if (region.design.frameHeight !== undefined) {
    // The review wrapper also contains the jump controls; resize only its
    // sized app child so the original body is laid out at its new height.
    await page
      .locator(`${region.design.frame} > :last-child`)
      .evaluate((element, height) => {
        element.style.height = `${height}px`;
      }, region.design.frameHeight);
  }
  if (region.design.frame) await alignFrame(page, region.design.frame, shell);
  if (region.design.frameHeight !== undefined) {
    // Preserve the fractional body origin of the r5 app at each viewport.
    // The validator restricts this correction to the two r14 web-page locks.
    await page
      .locator(region.design.frame)
      .first()
      .evaluate(
        (element, shift) => {
          const top = Number.parseFloat(getComputedStyle(element).top) || 0;
          element.style.position = "relative";
          element.style.top = `${top + shift}px`;
        },
        frameShift({ x: 0, y: region.design.frameHeight }).y,
      );
  }
  await assertSigninBrowserFrame(page, region, viewportName);
  if (diagnostics) await diagnostics.snapshot(page, "after-alignment");
  return { context, page, log, groupedSpotlightScrollLimit };
}

/** A ready YouTube player that paints nothing, so the design's box shows. */
export const emptyPlayerStub = (unavailableVideoId = null) => `
  window.YT = { PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 }, Player: class {
    constructor(_element, options) {
      queueMicrotask(() => options.videoId === ${JSON.stringify(unavailableVideoId)}
        ? options.events.onError({ data: 100 })
        : options.events.onReady());
    }
    cueVideoById() {} loadVideoById() {} destroy() {} playVideo() {} pauseVideo() {}
    seekTo() {} setVolume() {} mute() {} unMute() {}
    getCurrentTime() { return 0; } getDuration() { return 0; }
  } };`;

export async function newAppContext(browser, app, code = app.code) {
  const context = await browser.newContext({
    ...CONTEXT_OPTIONS,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
  });
  const allowed = new URL(app.origin).host;
  await context.route(/^https?:\/\//, (route) =>
    new URL(route.request().url()).host === allowed
      ? route.continue()
      : route.abort("blockedbyclient"),
  );
  if (code === null) return context;
  // The designs draw the player's box with no video in it, and YouTube is never
  // contacted here. Without a stand-in the app would rightly
  // cover the box with its failure message in ordinary playback captures.
  // It is placed in the page because the page's security policy refuses
  // scripts from elsewhere.
  // Only the supplemental Library fixture models the historical private video.
  // Keep all existing capture states on their original player stand-in.
  await context.addInitScript(
    emptyPlayerStub(
      app.fixtureMode === "library-extra-details" ? "Fx3kW9qLm2A" : null,
    ),
  );
  // The host's fake identity provider: start a real login transaction, then
  // complete its callback with the host's sign-in code.
  const login = await context.request.get(
    `${app.origin}/cloud-api/auth/login`,
    { maxRedirects: 0 },
  );
  invariant(
    login.status() === 303,
    `sign-in did not start (${login.status()})`,
  );
  const state = new URL(login.headers().location).searchParams.get("state");
  const callback = await context.request.get(
    `${app.origin}/cloud-api/auth/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
    { maxRedirects: 0 },
  );
  invariant(
    callback.status() === 303,
    `sign-in did not complete (${callback.status()})`,
  );
  return context;
}

/**
 * True when a request from the app could change the host's records: any
 * non-read method to its cloud API other than sign-in. The gate replaces the
 * host after such a capture, so every capture starts from the sample records.
 */
export function changesAppRecords(method, url, origin) {
  if (["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) return false;
  const target = new URL(url);
  return (
    target.host === new URL(origin).host &&
    target.pathname.startsWith("/cloud-api/") &&
    !target.pathname.startsWith("/cloud-api/auth/")
  );
}

const APP_WAIT = { state: "visible", timeout: 30_000 };

async function openSources(page, app, search = "") {
  await page.goto(`${app.origin}/${search}`, { waitUntil: "load" });
  await page
    .getByRole("link", { name: /^Open Urban Heat Research in Research/ })
    .click();
  await page
    .getByRole("region", { name: "Research sources" })
    .waitFor(APP_WAIT);
}

async function openWebPage(page, app, title, { selector }) {
  await openSources(page, app);
  await page.getByRole("button", { name: title }).click();
  await page
    .getByRole("region", { name: "Source workspace" })
    .locator(selector)
    .waitFor(APP_WAIT);
}

// The canonical state-book reference is the direct, ungrouped picture.
// The app has no persisted unsaved full-Page capture view: open a real empty
// saved Page instead and report the remaining mismatch, never substitute the
// grouped design state. Supplemental modes use separate isolated hosts.
export function pageFixtureModeForState(state) {
  switch (state) {
    case "source-page-workspace":
      return "empty";
    case "source-page-workspace-failed":
      return "failed";
    case "source-page-workspace-grouped-spotlight":
    case "source-page-workspace-reviewed":
    case "source-page-workspace-changed-since-review":
      return "grouped";
    default:
      return undefined;
  }
}

export function appFixtureModeForState(state) {
  if (state === "library-export") return state;
  if (state === "library-audio" || state === "library-unavailable")
    return "library-extra-details";
  if (["home-many", "home-long-name", "home-members-popup"].includes(state))
    return state;
  if (state !== "new-project" && /^(home-|new-)/.test(state)) return "home-few";
  return pageFixtureModeForState(state);
}

// APIRequestContext writes do not necessarily emit browser request events.
export function mutatesPageFixture(state) {
  return (
    state === "source-page-workspace-reviewed" ||
    state === "source-page-workspace-changed-since-review"
  );
}

export function needsFreshApp(state, currentMode, changed) {
  return (
    changed ||
    mutatesPageFixture(state) ||
    appFixtureModeForState(state) !== currentMode
  );
}

// Mark dirty before opening: an exception after the API write must not leak
// a modified fixture into the next capture, even without a request event.
export async function openIsolatedApp(state, freshApp, markChanged, open) {
  await freshApp(state);
  if (mutatesPageFixture(state)) markChanged();
  return open();
}

export async function openPageWorkspace(page, app, mode = "empty") {
  invariant(
    [
      "empty",
      "failed",
      "grouped",
      "grouped-spotlight",
      "newer",
      "latest",
    ].includes(mode),
    "unknown Page opener mode",
  );
  await openWebPage(page, app, /^The block where the shade came back/, {
    selector: '[data-text="1"]',
  });
  const source = page.getByRole("region", { name: "Source workspace" });
  await source
    .getByRole("button", { name: "Page picture", exact: true })
    .click();
  const workspace = source.locator(
    '.research-page-workspace [data-f="picwrap"]',
  );
  await workspace.waitFor(APP_WAIT);
  const picture = workspace.getByRole("img", { name: "Saved page picture" });
  const revenue = workspace.getByRole("button", { name: /^Revenue figures,/ });
  const updated = workspace.getByRole("button", {
    name: /^Updated revenue figures,/,
  });
  const latest = workspace.getByRole("button", {
    name: "View latest saved revision",
  });
  const spot = workspace.locator('[data-f="spot"]');
  const hidden = { ...APP_WAIT, state: "hidden" };
  if (mode === "failed") {
    await picture.waitFor(hidden);
    await workspace
      .getByRole("button", { name: "Try picture again" })
      .waitFor(APP_WAIT);
  } else {
    // The app renders this img only after decoding and checking native dimensions.
    await picture.waitFor(APP_WAIT);
    if (mode !== "empty") await revenue.waitFor(APP_WAIT);
  }
  if (mode === "grouped-spotlight") {
    await workspace
      .getByRole("button", { name: /^Top comment,/ })
      .waitFor(APP_WAIT);
    await revenue.click();
    await spot.click();
    await workspace
      .locator('[data-f="spot"][aria-pressed="true"]')
      .waitFor(APP_WAIT);
    await workspace
      .getByText(
        "Spotlight preview of Revenue figures: what the video will show. Click elsewhere or press Escape to return to outlines.",
        { exact: true },
      )
      .waitFor(APP_WAIT);
    await workspace
      .locator("svg mask")
      .waitFor({ ...APP_WAIT, state: "attached" });
  }
  if (mode === "newer" || mode === "latest") {
    // A second real authenticated API operation advances the saved head while
    // the mounted reader remains pinned. No route interception or app stubs.
    const fixture = app.pageFixture;
    invariant(
      fixture?.projectId &&
        fixture.pageId &&
        fixture.groupId &&
        Number.isInteger(fixture.head?.revision) &&
        fixture.head.revision > 0 &&
        typeof fixture.head.revisionHash === "string" &&
        fixture.head.revisionHash.length > 0,
      "newer Page evidence requires the grouped fixture host and exact head",
    );
    const session = await page.request.get(
      app.origin + "/cloud-api/api/session",
    );
    invariant(session.ok(), "fixture session unavailable");
    const { csrfToken } = await session.json();
    invariant(
      typeof csrfToken === "string" && csrfToken.length > 0,
      "fixture CSRF unavailable",
    );
    const result = await page.request.post(
      `${app.origin}/cloud-api/api/projects/${fixture.projectId}/pages/${fixture.pageId}/edits`,
      {
        headers: { origin: app.origin, "x-vera-csrf": csrfToken },
        data: {
          expected: fixture.head,
          edit: {
            kind: "rename_group",
            groupId: fixture.groupId,
            name: "Updated revenue figures",
          },
          idempotencyKey: "fidelity-page-newer-head",
        },
      },
    );
    invariant(result.ok(), `fixture Page edit failed (${result.status()})`);
    await latest.waitFor(APP_WAIT);
    if (mode === "latest") {
      await latest.click();
      await updated.waitFor(APP_WAIT);
      await picture.waitFor(APP_WAIT);
      await revenue.waitFor(hidden);
      await latest.waitFor(hidden);
    } else {
      await picture.waitFor(APP_WAIT);
      await updated.waitFor(hidden);
      await revenue.waitFor(APP_WAIT);
      await latest.waitFor(APP_WAIT);
    }
  }
}

const NOT_A_MEMBER_PROJECT = "00000000-0000-4000-8000-00000000f253";
const NOT_A_MEMBER_SOURCE = "00000000-0000-4000-8000-00000000f254";

async function openNotMember(page, app) {
  await page.goto(
    `${app.origin}/?projectId=${NOT_A_MEMBER_PROJECT}&sourceId=${NOT_A_MEMBER_SOURCE}`,
    { waitUntil: "load" },
  );
  await page
    .getByRole("heading", { name: "You don’t have access to this project" })
    .waitFor(APP_WAIT);
}

// Serialized by page.evaluate, after the hosted renderer has booted. This is
// only a capture fixture: no native dialog, file access, or registration.
export function installDesktopFileCaptureBridge(origin) {
  if (window.location.origin !== origin || window.researchVideoDesktop)
    throw new Error("Desktop File capture requires the isolated hosted page");
  let selected;
  window.researchVideoDesktop = {
    async pickLocalFile({ projectId }) {
      selected = {
        projectId,
        token: "00000000-0000-4000-8000-00000000f264",
      };
      return { token: selected.token, name: "Fairmount walk.mov" };
    },
    async discardLocalFile({ projectId, token }) {
      if (selected?.projectId === projectId && selected.token === token)
        selected = undefined;
    },
    async commitLocalFile() {
      throw new Error("Desktop File capture must not register a source");
    },
    async request({ target, path, method }) {
      // Research reads switch to the bridge when it is present. Retain the
      // host's real authenticated cookie-based API; never proxy writes or
      // local-agent requests through this fixture.
      const url = new URL(`/cloud-api${path}`, origin);
      if (
        target !== "cloud" ||
        !["GET", "HEAD"].includes(method) ||
        !path.startsWith("/api/") ||
        url.origin !== origin ||
        !url.pathname.startsWith("/cloud-api/api/")
      )
        throw new Error("Desktop File capture only permits cloud reads");
      const response = await window.fetch(url.href, {
        method,
        credentials: "same-origin",
        redirect: "error",
      });
      return {
        status: response.status,
        body: await response.text(),
        contentType: response.headers.get("content-type") ?? "application/json",
      };
    },
  };
}

/**
 * How the gate reaches each app state, using the app's own controls on the
 * host's sample project (tests/fidelity/sample-data.ts). Each opener ends when
 * the state's content has loaded. The keys must equal APP_STATES.
 */
// RS-DF-22 captures use independent admissions; all ordinary frame captures
// retain their original account and sample project.
const SHELL_CODES = {
  "members-long": "shell-long-owner",
  "members-owner-long": "shell-long-owner",
  "members-producer-view": "shell-producer",
  "members-editor-view": "shell-editor",
  "members-researcher-view": "shell-researcher",
  "members-viewer": "shell-viewer",
  "members-owner-protected": "shell-producer",
  "members-no-account-producer": "shell-producer",
  "members-self-demote": "shell-producer",
  "members-leave": "shell-producer",
  "onb-new-account": "shell-new",
  "onb-empty-name": "shell-new",
  "onb-no-project": "shell-no-project",
  "home-first-run": "shell-home-empty",
  "home-rollout-gated": "shell-editor",
  "home-members-popup": "shell-long-owner",
  "not-member": "shell-sam",
};
export function shellCode(state) {
  if (state.startsWith("signin-"))
    return state === "signin-session-expired" ? "shell-editor" : null;
  return SHELL_CODES[state] ?? "shell-owner";
}
export function shellProjectId(app, state) {
  const key =
    {
      "members-first-invite": "firstProject",
      "members-20": "largeProject",
      "members-owner-long": "longProject",
      "members-long": "longPendingProject",
      "members-pending": "pendingProject",
    }[state] ?? "shellProject";
  invariant(app[key], `missing shell fixture project: ${key}`);
  return app[key];
}
async function openShellMembers(page, app, state) {
  await page.goto(app.origin);
  const projectId = shellProjectId(app, state);
  await page.locator(`[data-popen="${projectId}"]`).click();
  await page.getByLabel("Target project").waitFor(APP_WAIT);
  await page.locator("[data-gear]").click();
  const panel = page.locator('[data-pop="settings"]');
  await panel.locator("[data-mem-row]").first().waitFor(APP_WAIT);
  const pendingBadge = panel
    .locator("[data-mem-row]")
    .getByText("Invitation pending", { exact: true });
  const invite = async (address, role) => {
    await panel.getByLabel("Email address to invite").fill(address);
    await panel.getByLabel("Role for the invitation").selectOption(role);
    await panel.getByRole("button", { name: "Invite", exact: true }).click();
  };
  switch (state) {
    case "members-long":
      // The real app collapses the researcher group after six rows and
      // puts pending invitations first, as in the approved design.
      // Wait for both the group count and the visible pending row.
      await panel
        .getByRole("list", {
          name: "Researchers · 11 + 1 invited",
          exact: true,
        })
        .waitFor(APP_WAIT);
      await pendingBadge.waitFor(APP_WAIT);
      break;
    case "members-pending":
      await pendingBadge.waitFor(APP_WAIT);
      break;
    case "members-invite-sent":
      await invite("noor.haddad@harborlights.org", "E");
      await pendingBadge.waitFor(APP_WAIT);
      await panel.locator("[data-mem-status]").waitFor(APP_WAIT);
      break;
    case "members-no-account-admin":
    case "members-no-account-producer":
      await invite("jordan.pike@gmail.com", "R");
      await panel.locator("#inv-err").waitFor(APP_WAIT);
      break;
    case "members-make-producer":
      await panel.getByLabel("Role for Jonah Lee").selectOption("P");
      await panel.locator("[data-mem-confirm]").waitFor(APP_WAIT);
      break;
    case "members-self-demote":
      await panel.getByLabel("Role for Mira Chen").selectOption("E");
      await panel.locator("[data-mem-confirm]").waitFor(APP_WAIT);
      break;
    case "members-remove":
    case "members-leave":
      await panel
        .getByRole("button", {
          name:
            "More actions for " +
            (state === "members-leave" ? "Mira Chen" : "Wren Okafor"),
        })
        .click();
      await panel
        .getByRole("menuitem", {
          name:
            state === "members-leave" ? /Leave project/ : /Remove from project/,
        })
        .click();
      await panel.locator("[data-mem-confirm]").waitFor(APP_WAIT);
      break;
    case "members-hand-ownership":
      await panel.locator("[data-own-go]").click();
      await panel.locator("[data-own-ok]").waitFor(APP_WAIT);
      break;
    case "members-open-to-join":
      await panel.locator("[data-otj-box]").click();
      await panel.locator("[data-otj-ok]").waitFor(APP_WAIT);
      break;
    case "members-conflict": {
      // Capture a real 409 from a versioned write, not a fabricated response.
      await panel.getByLabel("Role for Jonah Lee").selectOption("P");
      const csrf = (
        await (
          await page
            .context()
            .request.get(app.origin + "/cloud-api/api/session")
        ).json()
      ).csrfToken;
      const endpoint =
        app.origin + "/cloud-api/api/projects/" + app.shellProject + "/members";
      const roster = await (await page.context().request.get(endpoint)).json();
      const target = roster.find((m) => m.displayName === "Jonah Lee");
      const changed = await page
        .context()
        .request.patch(endpoint + "/" + target.userId, {
          headers: { origin: app.origin, "x-vera-csrf": csrf },
          data: { role: "viewer", expectedVersion: target.version },
        });
      invariant(changed.status() === 204, "conflict fixture write failed");
      await panel.locator("[data-mem-confirm-ok]").click();
      await panel.locator("[data-mem-conflict]").waitFor(APP_WAIT);
      break;
    }
  }
}
async function openShellAccount(page, app, state) {
  if (state === "signin-failed") {
    const login = await page
      .context()
      .request.get(app.origin + "/cloud-api/auth/login", { maxRedirects: 0 });
    const binding = new URL(login.headers().location).searchParams.get("state");
    await page.goto(
      app.origin +
        "/cloud-api/auth/callback?state=" +
        encodeURIComponent(binding) +
        "&code=unknown",
    );
    await page
      .getByRole("heading", { name: "Sign-in didn’t finish" })
      .waitFor(APP_WAIT);
    return;
  }
  if (state === "signin-unavailable") {
    // Model an unreachable loopback gateway, never fake a successful API write.
    await page.route("**/cloud-api/api/session", (route) =>
      route.fulfill({
        status: 502,
        contentType: "text/plain",
        body: "Unavailable",
      }),
    );
  }
  if (state === "signin-returning") {
    await page.route("**/cloud-api/api/session", () => {});
  }
  await page.goto(app.origin);
  if (state === "signin-session-expired") {
    await page.locator(`[data-popen="${shellProjectId(app, state)}"]`).click();
    await page.getByLabel("Target project").waitFor(APP_WAIT);
    const sources = page.getByRole("region", { name: "Research sources" });
    await sources.waitFor(APP_WAIT);
    await sources.getByRole("button", { name: "+ Add source" }).click();
    const draft = page.getByRole("dialog", { name: "Add a source" });
    await draft.getByLabel("Link").fill("https://example.test/harbor-lights");
    await draft.locator('[data-f="addwhy"]').fill("Harbor lights context");
    await page.context().clearCookies();
    await page.clock.fastForward(31_000);
    const notice = page.locator('[data-notice="expired"]');
    await notice.waitFor(APP_WAIT);
    await notice.getByText("Source address", { exact: true }).waitFor(APP_WAIT);
    await notice.getByText("Source reason", { exact: true }).waitFor(APP_WAIT);
    await page.locator("[data-expired-project-presentation]").waitFor(APP_WAIT);
    await draft.waitFor({ ...APP_WAIT, state: "detached" });
  } else if (state.startsWith("onb-")) {
    if (state === "onb-no-project")
      await page.locator("[data-home-empty]").waitFor(APP_WAIT);
    else {
      await page.locator("[data-onb-name]").waitFor(APP_WAIT);
      if (state === "onb-empty-name") {
        await page.locator("[data-onb-go]").click();
        await page.locator("#onb-err").waitFor(APP_WAIT);
      } else await page.locator("[data-onb-name]").fill("Wren Okafor");
    }
  } else if (state === "signin-returning") {
    await page.getByText("Checking your invitation…").waitFor(APP_WAIT);
  } else {
    await page
      .getByRole("button", {
        name: state === "signin-unavailable" ? "Try now" : "Sign in",
        exact: true,
      })
      .waitFor(APP_WAIT);
  }
}

// Reach real Home via the signed-in browser, never by replacing successful
// list/roster responses. Failure cases inject only a definite error.
async function openShellHome(page, app, state) {
  if (state === "home-load-failed")
    await page.route("**/cloud-api/api/projects", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: '{"error":"Synthetic list failure"}',
      }),
    );
  if (state === "new-create-failed")
    await page.route("**/cloud-api/api/projects", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            status: 400,
            contentType: "application/json",
            body: '{"error":"Synthetic create failure"}',
          })
        : route.continue(),
    );
  await page.goto(app.origin);
  if (state === "home-load-failed") {
    await page
      .getByRole("heading", { name: "Your projects didn’t load" })
      .waitFor(APP_WAIT);
    return;
  }
  if (state === "home-first-run") {
    await page.locator("[data-home-empty]").waitFor(APP_WAIT);
    return;
  }
  const home = page.getByRole("main", { name: "Your projects" });
  await home.getByRole("table", { name: "Your projects" }).waitFor(APP_WAIT);
  invariant(app.homeProjects?.harbor, "missing Home fixture projects");
  // Wait for real scoped roster responses, including the last row of many.
  for (const id of Object.values(app.homeProjects)) {
    const row = home.locator(`[data-prow="${id}"]`);
    // The rollout account belongs only to Harbor and Tidal.
    if (
      state === "home-rollout-gated" &&
      ![app.homeProjects.harbor, app.homeProjects.tidal].includes(id)
    )
      continue;
    await row
      .getByRole("button", { name: /can write, .* more/ })
      .waitFor(APP_WAIT);
  }
  if (state === "home-viewer-row" || state === "home-researcher-row")
    await home
      .locator(
        `[data-popen="${app.homeProjects[state === "home-viewer-row" ? "river" : "ferry"]}"]`,
      )
      .focus();
  if (state === "home-members-popup")
    await home.locator(`[data-mcell="${app.homeProjects.harbor}"]`).focus();
  if (state.startsWith("new-") && state !== "new-project") {
    await page.locator("[data-newp-btn]").click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    const name = dialog.locator("[data-np-name]");
    await name.waitFor(APP_WAIT);
    if (state === "new-blank") return;
    if (state === "new-name-taken") await name.fill("Tidal Survey Shorts");
    if (state === "new-create-failed")
      await name.fill("Breakwater Night Shoot");
    await dialog.locator("[data-np-create]").click();
    await dialog.getByRole("alert").waitFor(APP_WAIT);
  }
}

export const APP_STATE_OPENERS = {
  "home-few": (page, app) => openShellHome(page, app, "home-few"),
  "home-first-run": (page, app) => openShellHome(page, app, "home-first-run"),
  "home-many": (page, app) => openShellHome(page, app, "home-many"),
  "home-long-name": (page, app) => openShellHome(page, app, "home-long-name"),
  "home-viewer-row": (page, app) => openShellHome(page, app, "home-viewer-row"),
  "home-researcher-row": (page, app) =>
    openShellHome(page, app, "home-researcher-row"),
  "home-load-failed": (page, app) =>
    openShellHome(page, app, "home-load-failed"),
  "home-rollout-gated": (page, app) =>
    openShellHome(page, app, "home-rollout-gated"),
  "home-members-popup": (page, app) =>
    openShellHome(page, app, "home-members-popup"),
  "new-empty-name": (page, app) => openShellHome(page, app, "new-empty-name"),
  "new-name-taken": (page, app) => openShellHome(page, app, "new-name-taken"),
  "new-create-failed": (page, app) =>
    openShellHome(page, app, "new-create-failed"),
  "signin-welcome": (page, app) =>
    openShellAccount(page, app, "signin-welcome"),
  "signin-returning": (page, app) =>
    openShellAccount(page, app, "signin-returning"),
  "signin-failed": (page, app) => openShellAccount(page, app, "signin-failed"),
  "signin-session-expired": (page, app) =>
    openShellAccount(page, app, "signin-session-expired"),
  "signin-unavailable": (page, app) =>
    openShellAccount(page, app, "signin-unavailable"),
  "onb-new-account": (page, app) =>
    openShellAccount(page, app, "onb-new-account"),
  "onb-empty-name": (page, app) =>
    openShellAccount(page, app, "onb-empty-name"),
  "onb-no-project": (page, app) =>
    openShellAccount(page, app, "onb-no-project"),
  "members-owner": (page, app) => openShellMembers(page, app, "members-owner"),
  "members-producer-view": (page, app) =>
    openShellMembers(page, app, "members-producer-view"),
  "members-editor-view": (page, app) =>
    openShellMembers(page, app, "members-editor-view"),
  "members-researcher-view": (page, app) =>
    openShellMembers(page, app, "members-researcher-view"),
  "members-viewer": (page, app) =>
    openShellMembers(page, app, "members-viewer"),
  "members-20": (page, app) => openShellMembers(page, app, "members-20"),
  "members-long": (page, app) => openShellMembers(page, app, "members-long"),
  "members-owner-long": (page, app) =>
    openShellMembers(page, app, "members-owner-long"),
  "members-pending": (page, app) =>
    openShellMembers(page, app, "members-pending"),
  "members-invite-sent": (page, app) =>
    openShellMembers(page, app, "members-invite-sent"),
  "members-no-account-admin": (page, app) =>
    openShellMembers(page, app, "members-no-account-admin"),
  "members-no-account-producer": (page, app) =>
    openShellMembers(page, app, "members-no-account-producer"),
  "members-make-producer": (page, app) =>
    openShellMembers(page, app, "members-make-producer"),
  "members-remove": (page, app) =>
    openShellMembers(page, app, "members-remove"),
  "members-self-demote": (page, app) =>
    openShellMembers(page, app, "members-self-demote"),
  "members-leave": (page, app) => openShellMembers(page, app, "members-leave"),
  "members-owner-protected": (page, app) =>
    openShellMembers(page, app, "members-owner-protected"),
  "members-hand-ownership": (page, app) =>
    openShellMembers(page, app, "members-hand-ownership"),
  "members-conflict": (page, app) =>
    openShellMembers(page, app, "members-conflict"),
  "members-first-invite": (page, app) =>
    openShellMembers(page, app, "members-first-invite"),
  "members-open-to-join": (page, app) =>
    openShellMembers(page, app, "members-open-to-join"),

  sources: (page, app) => openSources(page, app),
  library: async (page, app) => {
    await openSources(page, app);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="library"]')
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    await library.waitFor(APP_WAIT);
    await library
      .getByRole("listbox")
      .getByRole("option")
      .first()
      .waitFor(APP_WAIT);
  },
  // The real Desktop entry point with the same isolated sample catalog and
  // a synthetic local preflight. No durable export or real media is allowed.
  "library-export": async (page, app) => {
    await page.addInitScript(
      ({ origin, candidate, preflight }) => {
        if (window.location.origin !== origin) return;
        const json = (status, value) => ({
          status,
          body: JSON.stringify(value),
          contentType: "application/json",
        });
        const expiresAt = "2027-01-01T00:00:00.000Z";
        window.researchVideoDesktop = {
          async getStatus() {
            return { auth: { state: "signed_in", expiresAt }, services: [] };
          },
          onNotificationNavigation() {
            return () => undefined;
          },
          async getNotificationSupport() {
            return { available: false, reason: "unsupported_platform" };
          },
          onModelDownloadProgress() {
            return () => undefined;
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
                updatedAt: expiresAt,
              },
              activeComponents: [],
            };
          },
          async chooseSetupTarget() {
            return this.getSetup();
          },
          async getReadiness() {
            return {
              schemaVersion: 1,
              generatedAt: expiresAt,
              components: [],
              operations: [],
            };
          },
          async request({ target, path, method, body }) {
            const prefix = `/api/projects/${candidate.projectId}`;
            if (target === "local") {
              if (
                path === `${prefix}/clip-library/export-preflight` &&
                method === "POST"
              ) {
                const command = JSON.parse(body);
                if (
                  JSON.stringify(command) !==
                  JSON.stringify({
                    clipIds: [candidate.id],
                    settingsSelection: {
                      base: "context_default",
                      overrides: {},
                    },
                  })
                )
                  throw new Error("Unexpected fidelity export selection");
                return json(200, preflight);
              }
              if (method !== "GET")
                throw new Error("Fidelity export must not create a local job");
              return json(404, {});
            }
            if (path === `${prefix}/clips/${candidate.id}` && method === "GET")
              return json(200, candidate);
            if (path === `${prefix}/export-presets` && method === "GET")
              return json(200, { projectPresets: [], personalPresets: [] });
            const url = new URL(`/cloud-api${path}`, origin);
            if (
              !path.startsWith("/api/") ||
              url.origin !== origin ||
              !url.pathname.startsWith("/cloud-api/api/")
            )
              throw new Error("Invalid fidelity cloud route");
            const headers = {};
            if (method !== "GET" && method !== "HEAD") {
              if (method !== "POST" || !path.endsWith("/library/seen"))
                return json(403, {});
              const session = await fetch(`${origin}/cloud-api/api/session`, {
                credentials: "same-origin",
              }).then((r) => r.json());
              headers["x-vera-csrf"] = session.csrfToken;
              headers["content-type"] = "application/json";
            }
            const response = await fetch(url.href, {
              method,
              headers,
              credentials: "same-origin",
              redirect: "error",
              ...(body === undefined ? {} : { body }),
            });
            return {
              status: response.status,
              body: await response.text(),
              contentType:
                response.headers.get("content-type") ?? "application/json",
            };
          },
        };
      },
      {
        origin: app.origin,
        candidate: app.exportCandidate,
        preflight: app.exportPreflight,
      },
    );
    await page.goto(`${app.origin}/`, { waitUntil: "load" });
    await page
      .getByRole("region", { name: "Research sources" })
      .waitFor(APP_WAIT);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="library"]')
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    await library
      .getByRole("option", { name: /eleven degrees cooler/ })
      .click();
    const toggle = library.locator('[data-f="export"]');
    await toggle.getByText(/Project default/).waitFor(APP_WAIT);
    await toggle.click();
    await library
      .getByRole("group", { name: "Export settings" })
      .getByTitle(
        `${app.exportPreflight.availableBytes.toLocaleString("en-US")} bytes available`,
        { exact: true },
      )
      .waitFor(APP_WAIT);
    // In the docked detail the sheet opens below the visible scrollport.
    await library.locator('[data-f="export-sheet"]').scrollIntoViewIfNeeded();
  },
  // The design's video source (r14 s1), "reflective-roofs" in the sample.
  "source-video": async (page, app) => {
    await openSources(page, app);
    await page.getByRole("button", { name: /^Cooling cities/ }).click();
    await page
      .getByRole("region", { name: "Source workspace" })
      .locator('[data-f="srctitle"][title^="Cooling cities"]')
      .waitFor(APP_WAIT);
    // The title can paint before the publication arrives. Advancing the
    // page clock by 20 seconds then cancels the first opening attempt (#1178).
    await page.locator('.video-transcript [data-text="1"]').waitFor(APP_WAIT);
  },
  // The Ortiz interview, open in the approved Sound workspace (#1006).
  // Wait for the live logging form, not the retired r14 selection card.
  "source-audio": async (page, app) => {
    await openSources(page, app);
    await page
      .getByRole("button", { name: /^Interview, Dr\. Lena Ortiz/ })
      .click();
    await page
      .getByRole("region", { name: "Audio workspace" })
      .locator(".audio-form")
      .waitFor(APP_WAIT);
  },
  // The design's still S-0003 open in Library (r14 jump detail-still): the
  // Thermal map still, its kept copy decoded (the app sets the picture only
  // once it has decoded, so the img is the last thing to appear).
  "library-still": async (page, app) => {
    await APP_STATE_OPENERS.library(page, app);
    const library = page.getByRole("region", { name: "Research library" });
    await library
      .getByRole("listbox")
      .getByRole("option", { name: /Thermal map, Fairmount block/ })
      .click();
    await library
      .locator('section[aria-label="Library item detail"]')
      .getByRole("img", { name: "Thermal map of the Fairmount block" })
      .waitFor(APP_WAIT);
  },
  "library-audio": async (page, app) => {
    await APP_STATE_OPENERS.library(page, app);
    const library = page.getByRole("region", { name: "Research library" });
    await library
      .getByRole("listbox")
      .getByRole("option", { name: /Heat doesn’t land evenly/ })
      .click();
    await library
      .locator('section[aria-label="Library item detail"]')
      .getByRole("button", { name: "Play selection", exact: true })
      .waitFor(APP_WAIT);
  },
  "library-unavailable": async (page, app) => {
    await APP_STATE_OPENERS.library(page, app);
    const library = page.getByRole("region", { name: "Research library" });
    await library
      .getByRole("listbox")
      .getByRole("option", { name: /el asfalto guarda el calor/ })
      .click();
    const detail = library.locator('section[aria-label="Library item detail"]');
    await detail
      .locator('.library-detail-embed[data-player-state="error"]')
      .waitFor({ ...APP_WAIT, state: "attached" });
    await detail.getByRole("button", { name: /^Play this clip/ }).click();
    await detail
      .getByText("Playback unavailable", { exact: true })
      .waitFor(APP_WAIT);
  },
  "source-page-workspace": (page, app) => openPageWorkspace(page, app),
  "source-page-workspace-failed": (page, app) =>
    openPageWorkspace(page, app, "failed"),
  "source-page-workspace-grouped-spotlight": (page, app) =>
    openPageWorkspace(page, app, "grouped-spotlight"),
  // Closest real saved-head states, not candidate recapture approval.
  "source-page-workspace-reviewed": (page, app) =>
    openPageWorkspace(page, app, "latest"),
  "source-page-workspace-changed-since-review": (page, app) =>
    openPageWorkspace(page, app, "newer"),
  // The design's web page article (r14 s4, jump article): its clean text.
  "source-article": (page, app) =>
    openWebPage(page, app, /^The block where the shade came back/, {
      selector: '[data-text="1"]',
    }),
  // The design's paywalled web page (r14 s11, jump failed): its status pill.
  "source-failed": (page, app) =>
    openWebPage(page, app, /^Council trims the street-tree watering/, {
      selector: '[data-f="other-pill"]',
    }),
  // TL1104 r2 "Not a member" (RS-DF-10, #253): a link to a project the
  // signed-in member is not in. The server answers the same for a project
  // that exists without them and one that doesn't, so a fixed id no project
  // has stands for both.
  "not-member": async (page, app) => {
    await openNotMember(page, app);
  },
  // TL1104 r2 Project settings (dark), open on Members from the gear, with
  // the sample project's members loaded.
  "project-settings": async (page, app) => {
    await openSources(page, app);
    await page.locator("[data-gear]").click();
    await page
      .locator('[data-pop="settings"] [data-mem-row]')
      .first()
      .waitFor(APP_WAIT);
  },
  // TL1104 r2 New project (dark), opened from the actual Home header.
  "new-project": async (page, app) => {
    await openNotMember(page, app);
    await page.locator("[data-newp-btn]").click();
    await page.locator('[data-pop="newp"] [data-np-name]').waitFor(APP_WAIT);
  },
  "new-blank": (page, app) => openShellHome(page, app, "new-blank"),
  // The Sources toolbar's Add a source dialog, open on Link.
  add: async (page, app) => {
    await openSources(page, app);
    await page.getByRole("button", { name: "+ Add source" }).click();
    await page
      .getByRole("dialog", { name: "Add a source" })
      .locator('[data-f="addurl"]')
      .waitFor(APP_WAIT);
  },
  // The r14 Desktop File state starts with the first fixture selected. Pick
  // its basename through the actual staged-selection UI, never confirm Add.
  "add-file-desktop": async (page, app) => {
    await APP_STATE_OPENERS.library(page, app);
    await page.evaluate(installDesktopFileCaptureBridge, app.origin);
    // Re-render ResearchProject with the bridge present by returning to
    // Sources through its own navigation, not by reloading into Electron.
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="sources"]')
      .click();
    const sources = page.getByRole("region", { name: "Research sources" });
    await sources.waitFor(APP_WAIT);
    await sources.getByRole("button", { name: "+ Add source" }).click();
    const dialog = sources.getByRole("dialog", { name: "Add a source" });
    await dialog.getByRole("tab", { name: "File", exact: true }).click();
    const panel = dialog.getByRole("group", {
      name: "Choose a file on this Mac",
      exact: true,
    });
    await panel.waitFor(APP_WAIT);
    const confirm = dialog.getByRole("button", {
      name: "Add by reference",
      exact: true,
    });
    invariant(await confirm.isDisabled(), "File Add enabled before pick");
    await panel.getByRole("button", { name: "File from this Mac" }).click();
    await panel
      .getByText("Selected: Fairmount walk.mov", { exact: true })
      .waitFor(APP_WAIT);
    invariant(await confirm.isEnabled(), "File Add not enabled after pick");
  },
};

export async function openApp(appContext, app, region, viewportName) {
  const shell =
    region.app.state !== "new-project" &&
    /^(members-|signin-|onb-|home-|new-|not-member$)/.test(region.app.state);
  const context = shell
    ? await newAppContext(
        appContext.browser(),
        app,
        shellCode(region.app.state),
      )
    : appContext;
  const page = await context.newPage();
  const log = {
    errors: [],
    unmapped: new Set(),
    failed: new Set(),
    placeholders: new Set(),
  };
  watchPage(page, log);
  try {
    await page.setViewportSize(appContentViewport(region, viewportName));
    await installClock(page);
    if (region.app.state === "signin-unavailable") {
      // Match the reference's synthetic first check at 10:24 New York time.
      // The real session failure still supplies the timestamp.
      await page.clock.setSystemTime(new Date("2026-12-04T15:24:00.000Z"));
    }
    const open = APP_STATE_OPENERS[region.app.state];
    if (!open)
      throw new Error(
        `region ${region.id}: unknown app state ${region.app.state}`,
      );
    await open(page, app);
    // The opener's last click leaves the pointer wherever the clicked control
    // was, which can be over a control of the region and paint its hover
    // (RS-DF-10, #253: the header moved the page and the video head's button
    // came under it). Park it in the window's corner, as the design's pointer
    // rests outside its frame.
    await page.mouse.move(0, 0);
    for (const step of region.app.setup ?? [])
      await runStep(page, step, "app", viewportName);
  } catch (error) {
    await page.close().catch(() => undefined);
    if (shell) await context.close();
    throw error;
  }
  return { page, log, shellContext: shell ? context : undefined };
}

function blankPng(width, height, color) {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4)
    png.data.set([...color, 255], index);
  return png;
}

/** Evidence images: a 50/50 overlay and a magenta difference mask. */
export function evidenceImages(source, candidate) {
  const width = Math.max(source.width, candidate.width);
  const height = Math.max(source.height, candidate.height);
  const overlay = blankPng(width, height, [242, 243, 245]);
  const diff = blankPng(width, height, [246, 247, 248]);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const outputOffset = (y * width + x) * 4;
      const inSource = x < source.width && y < source.height;
      const inCandidate = x < candidate.width && y < candidate.height;
      if (!inSource || !inCandidate) {
        const color = inSource ? [222, 57, 57] : [55, 114, 220];
        overlay.data.set([...color, 255], outputOffset);
        diff.data.set([...color, 255], outputOffset);
        continue;
      }
      const sourceOffset = (y * source.width + x) * 4;
      const candidateOffset = (y * candidate.width + x) * 4;
      let maximumDelta = 0;
      for (let channel = 0; channel < 3; channel += 1) {
        const sourceChannel = source.data[sourceOffset + channel];
        const candidateChannel = candidate.data[candidateOffset + channel];
        maximumDelta = Math.max(
          maximumDelta,
          Math.abs(sourceChannel - candidateChannel),
        );
        overlay.data[outputOffset + channel] = Math.round(
          (sourceChannel + candidateChannel) / 2,
        );
      }
      if (maximumDelta > 0) {
        const strength = Math.max(72, maximumDelta);
        diff.data[outputOffset] = 255;
        diff.data[outputOffset + 1] = 255 - strength;
        diff.data[outputOffset + 2] = 255 - Math.round(strength / 2);
      }
    }
  }
  return { overlay, diff };
}

/** Compare two captures of the same region at all three levels. */
function compareCaptures(
  left,
  right,
  {
    rectangles = [],
    ignoreProperties = [],
    ignore = [],
    sizes = [],
    elementCounts = [],
    absent = [],
  } = {},
) {
  // A size difference is compared only when an exception names both exact
  // sizes; then the top-left of the larger side is compared with the other.
  const size = acceptedSize(sizes, left.base.png, right.base.png);
  const fit = (png) =>
    size
      ? cropImage(
          png,
          Math.min(size.design.width, size.app.width),
          Math.min(size.design.height, size.app.height),
        )
      : png;
  const leftPng = maskRectangles(fit(left.base.png), rectangles);
  const rightPng = maskRectangles(fit(right.base.png), rectangles);
  const pixels = compareRgba(leftPng, rightPng);
  const structure =
    left.base.structure && right.base.structure
      ? compareStructure(left.base.structure, right.base.structure, {
          ignoreProperties,
          ignore,
          elementCounts,
          absent,
        })
      : {
          match: false,
          differenceCount: 1,
          differences: [
            {
              property: "region root",
              design: Boolean(left.base.structure),
              app: Boolean(right.base.structure),
            },
          ],
        };
  const routes = (left.routes ?? []).map((route, index) => {
    const other = right.routes?.[index];
    const steps = route.steps.map((step, stepIndex) => {
      const otherStep = other?.steps[stepIndex];
      if (step.outcome !== "done" || otherStep?.outcome !== "done") {
        return {
          pass: step.outcome === "skipped" && otherStep?.outcome === "skipped",
          outcome: `${step.outcome} / ${otherStep?.outcome ?? "missing"}`,
        };
      }
      const stepPixels = compareRgba(step.png, otherStep.png);
      return {
        pass:
          stepPixels.pixelIdentical &&
          step.focus === otherStep.focus &&
          step.aria === otherStep.aria,
        changedPixels: stepPixels.changedPixels ?? null,
        geometryMatch: stepPixels.geometryMatch,
        focus:
          step.focus === otherStep.focus
            ? "same"
            : { design: step.focus, other: otherStep.focus },
        aria: step.aria === otherStep.aria ? "same" : "differs",
      };
    });
    return { name: route.name, pass: steps.every((step) => step.pass), steps };
  });
  const stable = left.base.stable && right.base.stable;
  const pass =
    stable &&
    pixels.pixelIdentical &&
    structure.match &&
    routes.every((route) => route.pass);
  return {
    pass,
    stable,
    pixels,
    structure,
    routes,
    ...(size ? { sizeAccepted: size } : {}),
    images: evidenceImages(leftPng, rightPng),
  };
}

function summarize(comparison) {
  if (!comparison.pixels.geometryMatch) {
    const { source, candidate } = comparison.pixels;
    return `size ${source.width}×${source.height} vs ${candidate.width}×${candidate.height}`;
  }
  const parts = [
    `${comparison.pixels.changedPixels} px changed (${comparison.pixels.changedPercent}%)`,
    `${comparison.structure.differenceCount} structure differences`,
  ];
  const routeFailures = comparison.routes.filter((route) => !route.pass).length;
  if (comparison.routes.length)
    parts.push(`${routeFailures}/${comparison.routes.length} routes differ`);
  if (!comparison.stable) parts.push("never settled");
  return parts.join(", ");
}

async function writePng(file, png) {
  await writeFile(file, PNG.sync.write(png));
}

export function htmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function contactSheet(viewportName, results) {
  const sections = results
    .map((result) => {
      const folder = encodeURIComponent(result.region);
      const app = result.app;
      const appCaption = app?.measured
        ? htmlEscape(app.summary)
        : htmlEscape(app?.reason ?? "no app side");
      const figures = [
        `<figure><figcaption>Design (${htmlEscape(result.reference)})</figcaption><img src="${folder}/design.png"></figure>`,
        app?.measured
          ? `<figure><figcaption>App</figcaption><img src="${folder}/app.png"></figure><figure><figcaption>50/50 overlay</figcaption><img src="${folder}/app-overlay.png"></figure><figure><figcaption>Difference</figcaption><img src="${folder}/app-diff.png"></figure>`
          : `<figure class="empty"><figcaption>App</figcaption><p>${appCaption}</p></figure>`,
      ].join("");
      return `<section><h2>${htmlEscape(result.region)} <small>${htmlEscape(result.kind)} · ${htmlEscape(result.status)} · authority ${htmlEscape(result.authority)}</small></h2><p>Design vs itself: <b class="${result.selfCheck.pass ? "ok" : "bad"}">${htmlEscape(result.selfCheck.summary)}</b>${app?.measured ? ` · Design vs app: <b>${appCaption}</b>` : app?.captureFailed ? ` · Design vs app: <b class="bad">${appCaption}</b>` : ""}</p><div class="grid">${figures}</div></section>`;
    })
    .join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${viewportName} fidelity contact sheet</title><style>body{margin:24px;background:#11151b;color:#eef1f5;font:14px/1.45 Inter,system-ui,sans-serif}h1{font-size:22px}h2{margin:28px 0 2px;font-size:16px}small{font-weight:400;color:#9aa3b0}p{margin:0 0 8px;color:#b7bec9}.ok{color:#7fd69a}.bad{color:#ff8a8a}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}figure{margin:0;padding:10px;background:#202631;border:1px solid #394252;border-radius:6px}figure.empty{grid-column:span 3}figcaption{margin-bottom:7px;font-weight:700}img{display:block;width:100%;height:auto;background:#fff}</style></head><body><h1>Research design fidelity · ${viewportName}</h1><p>Each row: the locked design, the app in the same state, a 50/50 overlay and the difference (magenta marks any changed pixel; red or blue marks a size mismatch). Pending regions report only; locked regions block.</p>${sections}</body></html>`;
}

async function writeContactSheet(browser, viewportPath, viewportName, results) {
  const htmlPath = path.join(viewportPath, "contact-sheet.html");
  await writeFile(htmlPath, contactSheet(viewportName, results));
  const page = await browser.newPage({
    viewport: { width: 1800, height: 1200 },
    deviceScaleFactor: 1,
  });
  await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "load" });
  // A long sheet is past what one screenshot can hold; the HTML sheet is the record then.
  const height = await page.evaluate(
    () => document.documentElement.scrollHeight,
  );
  if (height <= 16_000) {
    await page.screenshot({
      path: path.join(viewportPath, "contact-sheet.png"),
      fullPage: true,
      animations: "disabled",
      caret: "hide",
      scale: "css",
    });
  }
  await page.close();
}

export function summaryMarkdown(report) {
  const lines = [
    `## Research design fidelity gate: ${report.pass ? "pass" : "FAIL"}`,
    "",
    `References: ${report.references.pass ? `${report.references.checked.length} designs hash-checked against the handoff note` : "**hash drift**"}. ` +
      `Inter: ${report.font.interAvailable ? "yes" : "**missing**"}. Chromium ${report.environment.chromium} (revision ${report.environment.chromiumRevision}). ` +
      `Each design rendered ${DESIGN_RENDERS} times per viewport; every repeat must match the first with 0 px.`,
    "",
    "| Region | Viewport | Status | Design vs itself | Design vs app |",
    "| --- | --- | --- | --- | --- |",
    ...report.results.map(
      (result) =>
        `| ${result.region} | ${result.viewport} | ${result.status} | ${result.selfCheck.pass ? result.selfCheck.summary : `**${result.selfCheck.summary}**`} | ${result.app?.measured ? result.app.summary : result.app?.captureFailed ? `**${result.app.reason}**` : (result.app?.reason ?? "n/a")} |`,
    ),
    "",
  ];
  if (report.failures.length)
    lines.push(
      "### Blocking failures",
      "",
      ...report.failures.map((failure) => `- ${failure}`),
      "",
    );
  return `${lines.join("\n")}\n`;
}

export async function environment(browser) {
  const packageMetadata = JSON.parse(
    await readFile(
      createRequire(import.meta.url).resolve("playwright-core/package.json"),
      "utf8",
    ),
  );
  const revision = /(?:chromium|headless_shell)-(\d+)/.exec(
    chromium.executablePath(),
  );
  return {
    node: process.versions.node,
    playwright: packageMetadata.version,
    chromium: browser.version(),
    chromiumRevision: revision?.[1] ?? "unavailable",
    platform: platform(),
    release: release(),
    arch: arch(),
    deviceScaleFactor: 1,
    colorProfile: "sRGB",
    lcdText: false,
    locale: CONTEXT_OPTIONS.locale,
    timezone: CONTEXT_OPTIONS.timezoneId,
    reducedMotion: CONTEXT_OPTIONS.reducedMotion,
    fixedTime: FIXED_TIME.toISOString(),
  };
}

export async function fontCheck(browser) {
  const page = await browser.newPage();
  await page.setContent('<p style="font-family: Inter">Inter</p>');
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      interAvailable:
        document.fonts.check("16px Inter") &&
        document.fonts.check("bold 16px Inter"),
    };
  });
  // fonts.check() is true for any family the browser can fall back from; confirm the width really is Inter's.
  const widths = await page.evaluate(() => {
    const measure = (family) => {
      const span = document.createElement("span");
      span.style.cssText = `font: 40px ${family}; position: absolute; white-space: nowrap`;
      span.textContent = "Urban Heat Research 0123456789 Wwmm";
      document.body.append(span);
      const width = span.getBoundingClientRect().width;
      span.remove();
      return width;
    };
    return {
      inter: measure("Inter, monospace"),
      fallback: measure("monospace"),
    };
  });
  await page.close();
  return {
    interAvailable: result.interAvailable && widths.inter !== widths.fallback,
    widths,
  };
}

export async function runGate({
  evidencePath,
  onlyRegions,
  onlyViewports,
  shard,
  skipApp = false,
  retainStructures = false,
}) {
  const { references, regions, exceptions } = await loadFidelityInputs();
  const pairs = selectPairs(regions.regions, {
    onlyRegions,
    onlyViewports,
    shard,
  });
  invariant(!shard || pairs.length > 0, `shard ${shard} selects nothing`);
  const verification = await verifyReferences(references);
  await rm(evidencePath, { recursive: true, force: true });
  await mkdir(evidencePath, { recursive: true });
  const failures = verification.pass
    ? []
    : verification.problems.map(
        (problem) => `reference hash check: ${problem}`,
      );
  const selectedRegions = regions.regions.filter(
    (region) => !onlyRegions || onlyRegions.includes(region.id),
  );
  invariant(selectedRegions.length > 0, "no region selected");

  const designRoots = references.designs.map((design) =>
    path.join(REPOSITORY_ROOT, design.source.root),
  );
  const server = await startStaticServer(designRoots);
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  let app;
  let appContext;
  let appChanged = false;
  let appFixtureMode;
  const results = [];
  try {
    const font = await fontCheck(browser);
    if (!font.interAvailable)
      failures.push(
        "the bundled Inter font is not installed for this browser (see design/fidelity/README.md)",
      );
    if (
      verification.pass &&
      !skipApp &&
      selectedRegions.some((region) => region.app !== null)
    ) {
      await startApp();
    }
    const viewportNames = Object.keys(VIEWPORTS).filter(
      (name) => !onlyViewports || onlyViewports.includes(name),
    );
    for (const viewportName of viewportNames) {
      if (!verification.pass) break;
      const viewportPath = path.join(evidencePath, viewportName);
      const viewportResults = [];
      for (const region of selectedRegions.filter((candidate) =>
        pairs.some(
          (pair) =>
            pair.region === candidate.id && pair.viewport === viewportName,
        ),
      )) {
        viewportResults.push(
          await runRegion(region, viewportName, viewportPath),
        );
      }
      results.push(...viewportResults);
      if (viewportResults.length) {
        await mkdir(viewportPath, { recursive: true });
        await writeContactSheet(
          browser,
          viewportPath,
          viewportName,
          viewportResults,
        );
      }
    }
    failures.push(...blockingFailures(results));
    const report = {
      schemaVersion: 1,
      issue: 249,
      pass: failures.length === 0,
      command: "npm run fidelity:gate",
      environment: await environment(browser),
      font,
      designRenders: DESIGN_RENDERS,
      references: verification,
      failures,
      results,
    };
    await writeFile(
      path.join(evidencePath, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    await writeFile(
      path.join(evidencePath, "summary.md"),
      summaryMarkdown(report),
    );
    process.stdout.write(summaryMarkdown(report));
    return report.pass ? 0 : 1;
  } finally {
    await appContext?.close();
    await browser.close();
    await app?.stop();
    await server.close();
  }

  async function startApp(mode) {
    app = await startAppHost(mode);
    appFixtureMode = mode;
    appContext = await newAppContext(browser, app);
    appChanged = false;
    appContext.on("request", (request) => {
      if (changesAppRecords(request.method(), request.url(), app.origin))
        appChanged = true;
    });
  }

  /** A capture changed the sample records (e.g. hid a source): replace the host. */
  async function freshApp(state) {
    const mode = appFixtureModeForState(state);
    if (!needsFreshApp(state, appFixtureMode, appChanged)) return;
    await appContext?.close();
    await app?.stop();
    appContext = undefined;
    app = undefined;
    await startApp(mode);
  }

  /** Render the design DESIGN_RENDERS times, compare each repeat with the first, then measure the app. */
  async function runRegion(mapped, viewportName, viewportPath) {
    const region = regionAt(mapped, viewportName);
    const regionPath = path.join(viewportPath, region.id);
    await mkdir(regionPath, { recursive: true });
    const renders = [];
    const designLog = {
      errors: [],
      unmapped: new Set(),
      failed: new Set(),
      placeholders: new Set(),
    };
    let reachError = null;
    for (let pass = 0; pass < DESIGN_RENDERS && !reachError; pass += 1) {
      let opened;
      const diagnostics = needsCaptureDiagnostics(region.id)
        ? createCaptureDiagnostics(region)
        : undefined;
      try {
        opened = await openDesign(
          browser,
          server,
          references,
          region,
          viewportName,
          diagnostics,
        );
        const render = await captureSide(
          opened.page,
          region,
          "design",
          viewportName,
          diagnostics,
          undefined,
          opened.groupedSpotlightScrollLimit,
        );
        if (renders.length && renders[0].membersScroll !== render.membersScroll)
          throw new Error(
            `Design members scroll changed between renders: ${renders[0].membersScroll} vs ${render.membersScroll}`,
          );
        renders.push(render);
      } catch (error) {
        reachError = `the design could not be rendered: ${errorLine(error)}`;
      } finally {
        if (diagnostics) {
          try {
            await writeFile(
              path.join(regionPath, `capture-diagnostics-${pass + 1}.json`),
              `${JSON.stringify(diagnostics.evidence, null, 2)}\n`,
            );
          } catch (error) {
            process.stderr.write(
              `#423 diagnostic write failed: ${errorLine(error)}\n`,
            );
          }
        }
        if (opened) {
          designLog.errors.push(...opened.log.errors);
          for (const url of opened.log.unmapped) designLog.unmapped.add(url);
          for (const failure of opened.log.failed)
            designLog.failed.add(failure);
          for (const placeholder of opened.log.placeholders)
            designLog.placeholders.add(placeholder);
        }
        await opened?.context.close().catch(() => undefined);
      }
    }

    let selfCheck;
    if (reachError) selfCheck = { pass: false, summary: reachError };
    else {
      const [first, ...repeats] = renders;
      await writeFile(path.join(regionPath, "design.png"), first.base.bytes);
      if (hasMembersEvidence(region))
        await writeFile(
          path.join(regionPath, "design-structure.json"),
          `${JSON.stringify(first.base.structure, null, 2)}\n`,
        );
      const comparisons = [];
      for (const [index, repeat] of repeats.entries()) {
        const self = compareCaptures(first, repeat);
        await writeFile(
          path.join(regionPath, `design-repeat-${index + 1}.png`),
          repeat.base.bytes,
        );
        if (!self.pixels.pixelIdentical)
          await writePng(
            path.join(regionPath, `self-diff-${index + 1}.png`),
            self.images.diff,
          );
        comparisons.push(self);
      }
      const differing = comparisons.filter((self) => !self.pass);
      const unmapped = [...designLog.unmapped];
      const failedRequests = [...designLog.failed];
      const pass =
        differing.length === 0 &&
        unmapped.length === 0 &&
        failedRequests.length === 0;
      selfCheck = {
        pass,
        renders: renders.length,
        summary: unmapped.length
          ? `requested unlocked resources: ${unmapped.join(", ")}`
          : failedRequests.length
            ? `failed requests: ${failedRequests.join(", ")}`
            : pass
              ? `0 px, 0 structure differences in ${renders.length} renders${region.routes?.length ? `, ${region.routes.length} routes identical` : ""}`
              : `repeat ${comparisons.indexOf(differing[0]) + 1} of ${repeats.length}: ${summarize(differing[0])}`,
        repeats: comparisons.map((self) => ({
          pass: self.pass,
          pixels: self.pixels,
          structure: {
            match: self.structure.match,
            differenceCount: self.structure.differenceCount,
            differences: self.structure.differences,
          },
          routes: self.routes,
          stable: self.stable,
        })),
      };
    }

    const allowed = exceptionsFor(exceptions, region.id, viewportName);
    let appResult;
    if (region.app === null)
      appResult = { measured: false, reason: "not reachable in the app yet" };
    else if (!appContext)
      appResult = {
        measured: false,
        reason: skipApp ? "app skipped (--no-app)" : "app not started",
      };
    else if (!renders[0]?.base)
      appResult = {
        measured: false,
        reason: "the design side failed, so the app was not measured",
      };
    else
      appResult = await captureAppSide(async () => {
        let opened;
        let appCapture;
        try {
          opened = await openIsolatedApp(
            region.app.state,
            freshApp,
            () => {
              appChanged = true;
            },
            () => openApp(appContext, app, region, viewportName),
          );
          appCapture = await captureSide(
            opened.page,
            region,
            "app",
            viewportName,
            undefined,
            renders[0].membersScroll,
          );
        } finally {
          await opened?.page.close().catch(() => undefined);
          if (opened?.shellContext) {
            await opened.shellContext.close();
            appChanged = true;
          }
        }
        const comparison = compareCaptures(renders[0], appCapture, allowed);
        // Optional raw collector evidence, from the same captures used by the
        // comparator. No extra capture, normalization, or exception.
        if (retainStructures)
          await writeFile(
            path.join(regionPath, "structures.json"),
            `${JSON.stringify({ region: region.id, viewport: viewportName, design: renders[0].base.structure, app: appCapture.base.structure }, null, 2)}\n`,
          );
        await writeFile(
          path.join(regionPath, "app.png"),
          appCapture.base.bytes,
        );
        if (hasMembersEvidence(region)) {
          await writeFile(
            path.join(regionPath, "app-structure.json"),
            `${JSON.stringify(appCapture.base.structure, null, 2)}\n`,
          );
          await writeFile(
            path.join(regionPath, "members-pane.json"),
            `${JSON.stringify({ design: renders.map((render) => render.membersPane), app: appCapture.membersPane }, null, 2)}\n`,
          );
        }
        await writePng(
          path.join(regionPath, "app-overlay.png"),
          comparison.images.overlay,
        );
        await writePng(
          path.join(regionPath, "app-diff.png"),
          comparison.images.diff,
        );
        return {
          measured: true,
          ...(appCapture.membersScroll !== undefined
            ? {
                membersScroll: {
                  design: renders.map((render) => render.membersScroll),
                  app: appCapture.membersScroll,
                },
              }
            : {}),
          pass: comparison.pass,
          summary: comparison.pass ? "identical" : summarize(comparison),
          pixels: comparison.pixels,
          structure: {
            match: comparison.structure.match,
            elements: comparison.structure.elements,
            differenceCount: comparison.structure.differenceCount,
            differences: comparison.structure.differences,
          },
          routes: comparison.routes,
          stable: comparison.stable,
          exceptionsApplied: allowed.ids,
          ...(comparison.sizeAccepted
            ? { sizeAccepted: comparison.sizeAccepted }
            : {}),
          log: { errors: opened.log.errors, failed: [...opened.log.failed] },
        };
      });
    const result = {
      region: region.id,
      kind: region.kind,
      status: region.status,
      authority: region.authority,
      reference: `${region.reference.design}/${region.reference.entry}`,
      viewport: viewportName,
      selfCheck,
      ...(region.design.browserViewport === true && !skipApp
        ? { requireNominalAppGeometry: true }
        : {}),
      designLog: {
        errors: designLog.errors,
        unmapped: [...designLog.unmapped],
        failed: [...designLog.failed],
        templatePlaceholders: [...designLog.placeholders],
      },
      app: appResult,
    };
    await writeFile(
      path.join(regionPath, "metrics.json"),
      `${JSON.stringify(result, null, 2)}\n`,
    );
    process.stdout.write(
      `${viewportName} ${region.id}: self ${selfCheck.summary}; app ${appResult.measured ? appResult.summary : appResult.reason}\n`,
    );
    return result;
  }
}
