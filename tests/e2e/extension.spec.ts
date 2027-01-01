import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request as PlaywrightRequest,
} from "@playwright/test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { highlightFromVisibleRects } from "../../apps/chrome-extension/src/highlight-geometry.mjs";
import {
  compareRegistration,
  selectedText,
  offRegionText,
  printOnlyText,
  screenOnlyText,
} from "./pdf-spotlight-fixture.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createSyntheticExtensionFixture,
  FIXTURE_AFTER,
  FIXTURE_BEFORE,
  FIXTURE_QUOTE,
  type SyntheticFixture,
} from "./extension-fixture.ts";

const enabled = process.env.VERA_EXTENSION_REAL_CHROME === "1";
const destination = process.env.VERA_EXTENSION_DESTINATION_URL;
const projectName = process.env.VERA_EXTENSION_PROJECT_NAME;
const sourceExtensionPath = resolve(
  process.env.VERA_EXTENSION_DIR ?? "apps/chrome-extension",
);

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function number(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const FIXTURE_YOUTUBE_ID = "M7lc1UVf-VE";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type YouTubeReceipt = {
  batchId: string;
  status: string;
  sourceId: string;
  sourcePath: string;
  sourceDisposition?: string;
};

function youtubeReceipt(value: unknown, origin: string) {
  const receipt = record(value);
  expect(String(receipt.batchId)).toMatch(UUID_PATTERN);
  expect(String(receipt.sourceId)).toMatch(UUID_PATTERN);
  const sourceUrl = new URL(String(receipt.sourcePath), origin);
  expect(sourceUrl.pathname).toBe("/");
  const projectId = sourceUrl.searchParams.get("projectId");
  const sourceId = sourceUrl.searchParams.get("sourceId");
  expect(projectId).toMatch(UUID_PATTERN);
  expect(sourceId).toBe(receipt.sourceId);
  return {
    batchId: String(receipt.batchId),
    status: String(receipt.status),
    sourceId: String(receipt.sourceId),
    sourcePath: String(receipt.sourcePath),
    ...(typeof receipt.sourceDisposition === "string" && {
      sourceDisposition: receipt.sourceDisposition,
    }),
    projectId: projectId!,
  } satisfies YouTubeReceipt & { projectId: string };
}

function textField(page: Page, selector: "#reason" | "#note"): Locator {
  return page.locator(`${selector}:visible`).first();
}

// Deliberately observe beyond the old 900 ms auto-close deadline. The
// separate acceptance check covers the full 30 seconds for each save kind.
async function expectPersistentYouTubeConfirmation(page: Page) {
  const close = page.locator("#cancel");
  await expect(close).toHaveText("Close");
  await expect(close).toBeEnabled();
  await expect(page.locator("#submit")).toBeDisabled();
  await page.waitForTimeout(1_200);
  expect(page.isClosed()).toBe(false);
  await expect(close).toBeVisible();
  await expect(close).toBeEnabled();
  await expect(page.locator("#submit")).toBeDisabled();
}

async function closeYouTubeConfirmation(page: Page) {
  await Promise.all([
    page.waitForEvent("close"),
    page.locator("#cancel").click(),
  ]);
  expect(page.isClosed()).toBe(true);
}

async function saveYouTubeConfirmation(
  page: Page,
  project: string,
  origin: string,
  dismiss: "close" | "open" = "close",
): Promise<{
  receipt: ReturnType<typeof youtubeReceipt>;
  request: PlaywrightRequest;
}> {
  await prepareYouTubeProject(page, project);
  const requestPromise = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().includes("/extension/v1/projects/") &&
      request.url().endsWith("/captures"),
    { timeout: 5_000 },
  );
  await page.locator("#submit").click();
  const request = await requestPromise.catch(async () => {
    throw new Error(
      `YouTube capture request was not sent: ${await page.locator("#status").textContent()}`,
    );
  });
  const response = await request.response();
  expect(response?.status()).toBe(201);
  const receipt = youtubeReceipt(await response!.json(), origin);
  const status = page.locator("#status");
  const link = page.locator("#open-source");
  const expectedUrl = new URL(receipt.sourcePath, origin).href;
  await expect(status).toContainText(/(?:Moment|Video) saved/u);
  await expect(link).toBeVisible();
  await expect(link).toHaveJSProperty("href", expectedUrl);
  await expectPersistentYouTubeConfirmation(page);
  await expect(status).toContainText(/(?:Moment|Video) saved/u);
  if (receipt.sourceDisposition === "reused")
    await expect(status).toContainText("Already in this project");
  if (receipt.status === "queued") await expect(status).toContainText("queue");
  await expect(link).toBeVisible();
  await expect(link).toHaveJSProperty("href", expectedUrl);
  if (dismiss === "open") {
    // Listen before clicking: the new tab must survive the confirmation closing.
    const [opened] = await Promise.all([
      page.context().waitForEvent("page"),
      page.waitForEvent("close"),
      link.click(),
    ]);
    try {
      expect(page.isClosed()).toBe(true);
      await expect(opened).toHaveURL(expectedUrl);
      expect(opened.isClosed()).toBe(false);
    } finally {
      if (!opened.isClosed()) await opened.close();
    }
  } else {
    await closeYouTubeConfirmation(page);
  }
  return { receipt, request };
}

async function cloudJson(
  context: BrowserContext,
  origin: string,
  path: string,
) {
  const response = await context.request.get(origin + "/cloud-api/api" + path);
  expect(response.status()).toBe(200);
  return response.json();
}

async function youtubeDetails(
  context: BrowserContext,
  origin: string,
  projectId: string,
  sourceId: string,
) {
  return record(
    await cloudJson(
      context,
      origin,
      `/projects/${projectId}/sources/${sourceId}/youtube-details`,
    ),
  );
}

async function expectSourceSeek(page: Page, timecodeMs: number) {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __veraSeekCalls: number[] }).__veraSeekCalls,
      ),
    )
    .toContain(timecodeMs / 1_000);
}

function syntheticWave(seconds = 5) {
  // Silent PCM gives Chrome a deterministic, seekable media clock without a
  // network request or a real YouTube media asset.
  const wave = Buffer.alloc(44 + seconds * 8_000 * 2);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8_000, 24);
  wave.writeUInt32LE(16_000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  return wave;
}

function syntheticYouTubeHtml(wave: Buffer, withVideo = true) {
  const media = `data:audio/wav;base64,${wave.toString("base64")}`;
  return `<!doctype html><title>Synthetic YouTube source</title>
    <main><h1>Authorized synthetic YouTube fixture</h1>
      <div class="html5-video-player">
        ${withVideo ? `<video id="synthetic-video" width="320" height="180" muted playsinline src="${media}"></video>` : ""}
        <div class="ytp-ad-player-overlay" hidden></div>
      </div>
    </main>`;
}

async function advanceSyntheticVideo(page: Page, seconds: number) {
  const player = page.locator("video");
  await player.evaluate((video: HTMLVideoElement, target) => {
    video.muted = true;
    video.currentTime = target;
  }, seconds);
  await expect
    .poll(() => player.evaluate((video: HTMLVideoElement) => video.readyState))
    .toBeGreaterThanOrEqual(2);
  await player.evaluate((video: HTMLVideoElement) => video.play());
  await expect
    .poll(() => player.evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeGreaterThan(seconds + 0.05);
  await player.evaluate((video: HTMLVideoElement) => video.pause());
}

async function stageExtensionForChrome() {
  const manifest = record(
    JSON.parse(
      await readFile(join(sourceExtensionPath, "manifest.json"), "utf8"),
    ),
  );
  const optionalHosts = array(manifest.optional_host_permissions).filter(
    (value): value is string => typeof value === "string",
  );
  if (!optionalHosts.includes("http://127.0.0.1/*")) {
    throw new Error(
      "The source extension must retain its loopback optional host permission",
    );
  }
  const stagedPath = await mkdtemp(join(tmpdir(), "vera-extension-staged-"));
  await cp(sourceExtensionPath, stagedPath, { recursive: true });
  const { optional_host_permissions: _optional, ...stagedBase } = manifest;
  await writeFile(
    join(stagedPath, "manifest.json"),
    JSON.stringify(
      {
        ...stagedBase,
        // Pregrant the synthetic Research server only. Source access still
        // requires invoking the toolbar action in the target tab.
        host_permissions: ["http://127.0.0.1/*"],
      },
      null,
      2,
    ),
  );
  return stagedPath;
}

async function launchDisposableChrome(
  extensionPath: string,
  forceHeadless?: boolean,
) {
  const requestedProfile = forceHeadless
    ? undefined
    : process.env.VERA_EXTENSION_PROFILE_DIR;
  const profile =
    requestedProfile ??
    (await mkdtemp(join(tmpdir(), "vera-extension-chrome-")));
  const executablePath = process.env.VERA_EXTENSION_CHROME_PATH;
  const options = {
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
    headless: forceHeadless ?? process.env.VERA_EXTENSION_HEADLESS === "1",
    // Playwright normally disables all extensions. Keep that default out so
    // Chrome can load the staged unpacked extension below.
    ignoreDefaultArgs: ["--disable-extensions"],
    deviceScaleFactor: 2,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--enable-unsafe-extension-debugging",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  };
  const context = await chromium.launchPersistentContext(profile, options);
  return {
    context,
    profile,
    cleanupProfile: requestedProfile === undefined,
  };
}

async function extensionId(context: BrowserContext) {
  const worker =
    context
      .serviceWorkers()
      .find((candidate) => candidate.url().startsWith("chrome-extension://")) ??
    (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
  const id = new URL(worker.url()).hostname;
  if (!id) throw new Error("The unpacked extension service worker has no ID");
  return id;
}

async function waitForConfirmation(context: BrowserContext, id: string) {
  const prefix = `chrome-extension://${id}/confirm.html#`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const page = context
      .pages()
      .find((candidate) => candidate.url().startsWith(prefix));
    if (page) {
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      return page;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error("The extension did not open its confirmation page");
}

// Chrome for Testing runs the toolbar action against the actual source tab.
// The helper extension view clicks the button in Chrome's native action popup.
async function triggerPopupCapture(
  article: Page,
  context: BrowserContext,
  id: string,
  kind: "youtube",
  projectName?: string,
) {
  const helper = await context.newPage();
  const browserCdp = await context.browser()!.newBrowserCDPSession();
  try {
    await helper.goto(`chrome-extension://${id}/popup.html`);
    await article.bringToFront();
    const { targetInfos } = await browserCdp.send("Target.getTargets", {
      filter: [{ type: "tab" }],
    });
    const targetInfo = targetInfos.find(
      (target) => target.url === article.url(),
    );
    if (!targetInfo)
      throw new Error("The synthetic article tab is unavailable.");
    await browserCdp.send("Extensions.triggerAction", {
      id,
      targetId: targetInfo.targetId,
    });
    await helper.waitForFunction(
      ({ captureKind, projectName }) => {
        const extension = (
          window as unknown as {
            chrome: {
              extension: { getViews(options: { type: string }): Window[] };
            };
          }
        ).chrome.extension;
        const popup = extension.getViews({ type: "popup" })[0];
        if (popup?.document.readyState !== "complete") return false;
        if (projectName) {
          const selector =
            popup.document.querySelector<HTMLSelectElement>("#project");
          const option = Array.from(selector?.options ?? []).find(
            (entry) => entry.textContent === projectName,
          );
          if (!selector || !option) return false;
          if (selector.value !== option.value) {
            selector.value = option.value;
            selector.dispatchEvent(new Event("change", { bubbles: true }));
            return false;
          }
        }
        const button = popup.document.querySelector<HTMLButtonElement>(
          `button[data-kind="${captureKind}"]`,
        );
        // The toolbar classifies the active tab asynchronously before enabling
        // its actions. A DOM click on a disabled button is silently ignored.
        if (!button || button.hidden || button.disabled) return false;
        button.click();
        return true;
      },
      { captureKind: kind, projectName },
    );
    try {
      return await waitForConfirmation(context, id);
    } catch {
      const state = await helper.evaluate(async () => {
        const api = (
          window as unknown as {
            chrome: {
              runtime: {
                sendMessage(
                  input: object,
                ): Promise<{ status?: { message?: string } }>;
              };
            };
          }
        ).chrome;
        return (await api.runtime.sendMessage({ type: "vera.capture.status" }))
          .status?.message;
      });
      throw new Error(
        `Chrome did not open ${kind} confirmation. ${state ?? "No capture status."}`,
      );
    }
  } finally {
    await browserCdp.detach();
    await helper.close().catch(() => undefined);
  }
}

/** Native toolbar web actions close after durable acceptance; the service
 * worker owns the request. Observe the context rather than a closing page. */
async function webMenu(
  article: Page,
  context: BrowserContext,
  id: string,
  kind: "quote" | "page",
  options: {
    projectName?: string;
    note?: string;
    topic?: string;
    dismiss?: boolean;
    savedPageHref?: string;
  } = {},
) {
  const helper = await context.newPage();
  const cdp = await context.browser()!.newBrowserCDPSession();
  try {
    await helper.goto(`chrome-extension://${id}/popup.html`);
    await article.bringToFront();
    const before = new Set(context.pages());
    const { targetInfos } = await cdp.send("Target.getTargets", {
      filter: [{ type: "tab" }],
    });
    const targetId = targetInfos.find(
      (target) => target.url === article.url(),
    )?.targetId;
    if (!targetId) throw new Error("Missing article tab");
    await cdp.send("Extensions.triggerAction", { id, targetId });
    // Never make this predicate async: a promise is truthy, so the wait would
    // end before the popup opens.
    await helper.waitForFunction(
      ({ kind, options, expectedQuote }) => {
        const api = (window as any).chrome;
        const popup = api.extension.getViews({ type: "popup" })[0] as
          Window | undefined;
        if (popup?.document.readyState !== "complete") return false;
        const doc = popup.document;
        const select = doc.querySelector<HTMLSelectElement>("#project");
        if (!select?.value && !options.projectName) return false;
        if (options.projectName) {
          const option = Array.from(select?.options ?? []).find(
            (entry) => entry.textContent === options.projectName,
          );
          if (!select || !option) return false;
          if (select.value !== option.value) {
            select.value = option.value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
            return false;
          }
        }
        const button = doc.querySelector<HTMLButtonElement>(
          `button[data-kind="${kind}"]`,
        );
        if (options.savedPageHref) {
          const link = doc.querySelector<HTMLAnchorElement>("#open-source");
          if (
            !link ||
            link.hidden ||
            link.href !== options.savedPageHref ||
            !button?.hidden
          )
            return false;
          return true;
        }
        if (!button || button.hidden || button.disabled) return false;
        if (kind === "quote") {
          const selection = doc.querySelector<HTMLElement>("#selected-words");
          if (
            !selection ||
            selection.hidden ||
            (selection.textContent !== expectedQuote && options.note)
          )
            return false;
          if (doc.querySelector("#speaker, #speaker-title"))
            throw new Error("Unexpected speaker controls");
        }
        if (options.dismiss) {
          popup.close();
          return true;
        }
        if (options.topic) {
          const chosen = Array.from(
            doc.querySelectorAll<HTMLButtonElement>("#toolbar-topics button"),
          ).some(
            (entry) =>
              entry.textContent === options.topic &&
              entry.getAttribute("aria-pressed") === "true",
          );
          if (!chosen) {
            const existing = Array.from(
              doc.querySelectorAll<HTMLButtonElement>("#toolbar-topics button"),
            ).find((entry) => entry.textContent === options.topic);
            if (existing) existing.click();
            else {
              const field = doc.querySelector<HTMLInputElement>(
                "#toolbar-topic-search",
              );
              const panel = doc.querySelector<HTMLElement>(
                "#toolbar-topic-panel",
              );
              if (!field || panel?.hidden) {
                const add = Array.from(
                  doc.querySelectorAll<HTMLButtonElement>(
                    "#toolbar-topics button",
                  ),
                ).find((entry) => entry.textContent === "+ New topic");
                if (!add) return false;
                add.click();
                return false;
              }
              field.value = options.topic;
              field.dispatchEvent(new Event("input", { bubbles: true }));
              const add =
                doc.querySelector<HTMLButtonElement>("#toolbar-topic-add");
              if (!add || add.disabled) return false;
              add.click();
            }
            return false;
          }
        }
        if (options.note) {
          const note = doc.querySelector<HTMLTextAreaElement>("#toolbar-note");
          if (!note || note.closest("[hidden]")) return false;
          note.value = options.note;
          note.dispatchEvent(new Event("input", { bubbles: true }));
        }
        button.click();
        return true;
      },
      { kind, options, expectedQuote: FIXTURE_QUOTE },
      { polling: 100, timeout: 20_000 },
    );
    if (options.savedPageHref)
      // The saved-page toolbar hides its repeat button. Exercise the
      // intentional repeat through the same scoped start handler.
      await helper.evaluate(async (kind) => {
        const popup = (window as any).chrome.extension.getViews({
          type: "popup",
        })[0];
        const { runtime, windows } = popup.chrome;
        const { id: windowId } = await windows.getCurrent();
        const state = await runtime.sendMessage({
          type: "vera.capture.toolbar-state",
          windowId,
        });
        const result = await runtime.sendMessage({
          type: "vera.capture.start",
          kind,
          windowId,
          projectId: popup.document.querySelector("#project").value,
          tabId: state.tabId,
          urlDigest: state.urlDigest,
          selection: state.selection,
        });
        if (!result.ok) throw new Error(result.error);
        popup.close();
      }, kind);
    await helper.waitForFunction(
      () =>
        (window as any).chrome.extension.getViews({ type: "popup" }).length ===
        0,
      undefined,
      { polling: 100, timeout: 20_000 },
    );
    expect(context.pages().filter((page) => !before.has(page))).toEqual([]);
    expect(
      context
        .pages()
        .some((page) =>
          page.url().startsWith(`chrome-extension://${id}/confirm.html`),
        ),
    ).toBe(false);
  } finally {
    await cdp.detach();
    await helper.close();
  }
}

async function saveWeb(
  article: Page,
  context: BrowserContext,
  id: string,
  kind: "quote" | "page",
  options: Parameters<typeof webMenu>[4] = {},
) {
  const pending = context.waitForEvent("response", {
    predicate: (result) =>
      result.request().method() === "POST" &&
      result.url().endsWith("/captures"),
    timeout: 30_000,
  });
  // Always consume the pending observer on failure, too.
  const [response] = await Promise.all([
    pending,
    webMenu(article, context, id, kind, options),
  ]);
  const worker = context
    .serviceWorkers()
    .find((worker) => worker.url().startsWith(`chrome-extension://${id}/`))!;
  await expect
    .poll(
      () =>
        worker.evaluate(async (url) => {
          const api = (globalThis as any).chrome;
          const [tab] = (await api.tabs.query({})).filter(
            (tab: { url?: string }) => tab.url === url,
          );
          return tab ? api.action.getBadgeText({ tabId: tab.id }) : "";
        }, article.url()),
      { timeout: 30_000 },
    )
    .toBe("✓");
  return response;
}

async function pairThroughOptions(
  context: BrowserContext,
  id: string,
  origin: string,
) {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${id}/options.html`);
  // options.js binds the form after its initial storage read; wait for that
  // initialization before submitting so CfT cannot submit the native form.
  await expect(options.getByLabel("VERA address")).toHaveValue(/\S/u);
  await options
    .getByRole("button", { name: "Use a different address" })
    .click();
  await options.getByLabel("VERA address").fill(origin);
  const pairPagePromise = context.waitForEvent("page", { timeout: 10_000 });
  await options.getByRole("button", { name: "Connect to VERA" }).click();
  const pairPage = await pairPagePromise;
  await pairPage.waitForLoadState("domcontentloaded");
  const code = await options.locator("#code").textContent();
  if (!code || !/^\d{4} \d{4}$/u.test(code)) {
    throw new Error("Options did not show an eight-digit pairing code");
  }
  const field = pairPage.getByLabel("Code from Chrome");
  await field.fill(code);
  const size = (element: Element) => getComputedStyle(element).fontSize;
  expect(await field.evaluate(size)).toBe(
    await options.locator("#code").evaluate(size),
  );
  await pairPage.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(pairPage.getByRole("status")).toContainText("Connected");
  await pairPage.close();
  // Options now verifies automatically; a manual check is no longer required.
  await expect(options.getByRole("status")).toContainText("Connected");
  await options.close();
}

async function ensureProject(
  context: BrowserContext,
  origin: string,
  name: string,
) {
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  // The form renders once the app has connected and loaded its project list.
  // Wait for it instead of sampling at DOMContentLoaded, which skipped project
  // creation and left the extension's destination list empty.
  const create = page.getByLabel("Create a project");
  await expect(create).toBeVisible({ timeout: 30_000 });
  await create.fill(name);
  const [created] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === origin + "/cloud-api/api/projects" &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Create project", exact: true }).click(),
  ]);
  expect(created.status()).toBe(201);
  const project = record(await created.json());
  expect(project).toMatchObject({
    id: expect.stringMatching(UUID_PATTERN),
    name,
  });
  // Only close the setup page once the extension's project list can find it.
  expect(await cloudJson(context, origin, "/projects")).toContainEqual(
    expect.objectContaining({ id: project.id, name }),
  );
  await page.close();
}

// Cancel closes the confirmation window itself, so the click can lose its page
// mid-action. Only that outcome is tolerated; callers still assert the close.
async function cancelConfirmation(page: Page) {
  await page
    .getByRole("button", { name: /cancel/i })
    .click({ noWaitAfter: true })
    .catch((error: unknown) => {
      if (!/has been closed/.test(String(error))) throw error;
    });
}

async function chooseProject(page: Page, name: string) {
  const control = page.locator("#project");
  await expect(control).toBeVisible();
  const tagName = await control.evaluate((element) => element.tagName);
  if (tagName === "SELECT") {
    await control.selectOption({ label: name });
  } else {
    await control.click();
    await page.getByRole("option", { name, exact: true }).click();
  }
}

async function prepareYouTubeProject(page: Page, name: string) {
  const control = page.locator("#project");
  await expect(control).toBeVisible();
  const selected = await control.locator("option:checked").textContent();
  if (selected?.trim() === name) {
    await expect(page.locator("#fields")).toBeEnabled();
    await expect(page.locator("#submit")).toBeEnabled();
    return;
  }
  const reasonLookup = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/extension/v1/projects/") &&
      response.url().endsWith("/youtube-source"),
  );
  await chooseProject(page, name);
  await reasonLookup;
  // The response event fires before confirm.js marks hydration ready; the
  // submit control is the stable UI signal for that state.
  await expect(page.locator("#submit")).toBeEnabled();
}

async function openYouTubeConfirmation(
  page: Page,
  context: BrowserContext,
  extensionId: string,
  project: string,
) {
  const confirmation = await triggerPopupCapture(
    page,
    context,
    extensionId,
    "youtube",
    project,
  );
  await prepareYouTubeProject(confirmation, project);
  return confirmation;
}

function validatePicture(value: unknown) {
  const picture = record(value);
  const data = picture.data;
  return (
    typeof data === "string" &&
    data.startsWith("iVBOR") &&
    number(picture.width) &&
    number(picture.height) &&
    picture.width > 0 &&
    picture.height > 0
  );
}

function validateRectangles(value: unknown) {
  const rectangles = array(value);
  return (
    rectangles.length >= 2 &&
    rectangles.every((value) => {
      const rectangle = record(value);
      return (
        number(rectangle.x) &&
        number(rectangle.y) &&
        number(rectangle.width) &&
        number(rectangle.height) &&
        rectangle.x >= 0 &&
        rectangle.y >= 0 &&
        rectangle.width > 0 &&
        rectangle.height > 0 &&
        rectangle.x + rectangle.width <= 1 &&
        rectangle.y + rectangle.height <= 1
      );
    })
  );
}

test.use({ trace: "off", screenshot: "off", video: "off" });

test.describe("Research #79 real Chrome synthetic capture", () => {
  test.skip(
    !enabled || !destination || !projectName,
    "Set VERA_EXTENSION_REAL_CHROME=1, VERA_EXTENSION_DESTINATION_URL, and VERA_EXTENSION_PROJECT_NAME to run the disposable-profile check.",
  );
  test.describe.configure({ mode: "serial" });
  test.setTimeout(90_000);

  let fixture: SyntheticFixture;

  test.beforeAll(async () => {
    fixture = await createSyntheticExtensionFixture();
  });

  test.afterAll(async () => {
    await fixture?.close();
  });

  test("Research #275 captures an authenticated quote, reuses its page and samples YouTube playhead", async () => {
    if (!projectName)
      throw new Error("A disposable fixture project is required");
    const destinationUrl = new URL(destination!);
    if (!/^(127\.0\.0\.1|localhost)$/.test(destinationUrl.hostname)) {
      throw new Error(
        "The real Chrome fixture only permits a loopback destination origin",
      );
    }
    const stagedExtensionPath = await stageExtensionForChrome();
    const { context, profile, cleanupProfile } =
      await launchDisposableChrome(stagedExtensionPath);
    try {
      const id = await extensionId(context);
      if (process.env.VERA_EXTENSION_PAIR === "1") {
        await pairThroughOptions(context, id, destinationUrl.origin);
      }
      if (process.env.VERA_EXTENSION_CREATE_PROJECT === "1") {
        if (!projectName)
          throw new Error("A disposable fixture project is required");
        await ensureProject(context, destinationUrl.origin, projectName);
      }
      const article = await context.newPage();
      await article.goto(`${fixture.origin}/login`, {
        waitUntil: "domcontentloaded",
      });
      await expect(article).toHaveURL(fixture.articleUrl);
      const reader = article.locator("main");
      await article
        .locator('[data-fixture="quote"]')
        .evaluate((element) =>
          element.scrollIntoView({ block: "center", behavior: "instant" }),
        );
      const originalScrollY = await reader.evaluate(
        (element) => element.scrollTop,
      );
      expect(originalScrollY).toBeGreaterThan(0);
      const expectedSelection = await article
        .locator('[data-fixture="quote"]')
        .evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const rectangles = Array.from(range.getClientRects());
          return {
            text: range.toString(),
            rectangleCount: rectangles.length,
          };
        });
      expect(expectedSelection.text === FIXTURE_QUOTE).toBe(true);
      expect(expectedSelection.rectangleCount >= 2).toBe(true);

      let capturePosts = 0;
      context.on("request", (request) => {
        if (
          request.method() !== "POST" ||
          !request.url().endsWith("/captures")
        ) {
          return;
        }
        capturePosts++;
      });

      await article.locator('[data-fixture="quote"]').selectText();
      await webMenu(article, context, id, "quote", {
        projectName,
        dismiss: true,
      });
      await article.waitForTimeout(300);
      expect(capturePosts).toBe(0);

      await article.locator('[data-fixture="quote"]').selectText();
      const response = await saveWeb(article, context, id, "quote", {
        projectName,
        topic: "Synthetic research",
        note: "Disposable fixture quote",
      });
      const request = response.request();
      const requestBody = record(request.postDataJSON());
      expect(response.status()).toBe(201);
      expect(requestBody.notes).toBe("Disposable fixture quote");

      const quote = record(requestBody.quote);
      const surroundingWords = record(quote.surroundingWords);
      const metadata = record(requestBody.metadata);
      const top = record(requestBody.top);
      const passage = record(requestBody.passage);
      const highlight = record(quote.highlight);
      expect(requestBody.kind).toBe("quote");
      expect(requestBody.topics).toEqual(["Synthetic research"]);
      expect(quote.text === FIXTURE_QUOTE).toBe(true);
      expect(quote).not.toHaveProperty("speaker");
      expect(quote).not.toHaveProperty("speakerTitle");
      expect(
        typeof surroundingWords.before === "string" &&
          surroundingWords.before.includes(FIXTURE_BEFORE),
      ).toBe(true);
      expect(
        typeof surroundingWords.after === "string" &&
          surroundingWords.after.includes(FIXTURE_AFTER),
      ).toBe(true);
      expect(metadata.title).toBe("Synthetic Field Notes");
      expect(metadata.authors).toEqual(["Avery Example"]);
      expect(metadata.publication).toBe("Synthetic Review");
      expect(validatePicture(top)).toBe(true);
      expect(validatePicture(passage)).toBe(true);
      expect(validateRectangles(highlight.rectangles)).toBe(true);

      const receipt = await response.json();
      const projectId = new URL(request.url()).pathname.split("/")[4];
      const readBase =
        destinationUrl.origin +
        "/cloud-api/api/projects/" +
        projectId +
        "/extension-captures/" +
        receipt.captureId;
      const stored = await context.request.get(readBase);
      expect(stored.status()).toBe(200);
      const manifest = await stored.json();
      expect(manifest.assets).toHaveLength(2);
      for (const asset of manifest.assets) {
        const read = await context.request.get(
          readBase +
            "/assets/" +
            asset.role +
            "?revisionId=" +
            asset.revisionId,
        );
        expect(read.status()).toBe(200);
        const data = await read.body();
        expect(
          createHash("sha256").update(data).digest("hex") === asset.sha256,
        ).toBe(true);
        const submitted = asset.role === "top" ? top : passage;
        expect(data.equals(Buffer.from(String(submitted.data), "base64"))).toBe(
          true,
        );
        const { data: rgb, info } = await sharp(data)
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        let headlinePixels = 0;
        let selectionPixels = 0;
        for (let i = 0; i < rgb.length; i += info.channels) {
          if (rgb[i] === 0 && rgb[i + 1] === 140 && rgb[i + 2] === 240)
            headlinePixels++;
          if (rgb[i] === 0 && rgb[i + 1] === 255 && rgb[i + 2] === 0)
            selectionPixels++;
        }
        expect
          .soft(selectionPixels, asset.role + " picture has clean text")
          .toBe(0);
        if (asset.role === "top") {
          expect
            .soft(headlinePixels, "top picture includes the headline")
            .toBeGreaterThan(0);
        } else {
          expect(headlinePixels, "passage picture is a distinct view").toBe(0);
          // The synthetic article uses magenta ink only for the selected words.
          // Each stored line rectangle must actually contain that ink.
          for (const box of asset.pixelRectangles) {
            let ink = 0;
            for (let y = box.y; y < box.y + box.height; y++) {
              for (let x = box.x; x < box.x + box.width; x++) {
                const i = (y * info.width + x) * info.channels;
                if (rgb[i]! > 160 && rgb[i + 1]! < 80 && rgb[i + 2]! > 150)
                  ink++;
              }
            }
            expect(ink).toBeGreaterThan(0);
          }
          expect(asset.pixelRectangles.length).toBe(
            expectedSelection.rectangleCount,
          );
        }
      }

      const articleRequests = fixture.requests.filter(
        (path) => path === "/article",
      );
      expect(articleRequests.length).toBe(1);
      const endingScrollY = await reader.evaluate(
        (element) => element.scrollTop,
      );
      expect(Math.abs(endingScrollY - originalScrollY)).toBeLessThanOrEqual(1);
      expect(
        await article.evaluate(() => window.getSelection()?.toString()),
      ).toBe(FIXTURE_QUOTE);
      await article.evaluate(() => window.getSelection()?.removeAllRanges());
      const pageResponse = await saveWeb(article, context, id, "page", {
        projectName,
        savedPageHref: `${destinationUrl.origin}/?projectId=${projectId}&sourceId=${receipt.sourceId}`,
      });
      expect(pageResponse.status()).toBe(201);
      const pageReceipt = await pageResponse.json();
      expect(pageReceipt.sourceId).toBe(receipt.sourceId);
      expect(pageReceipt.sourceDisposition).toBe("reused");
      expect(pageReceipt.itemId).toBeUndefined();
      expect(
        pageReceipt.assets.map((asset: { role: string }) => asset.role).sort(),
      ).toEqual(["passage", "top"]);

      const watchUrl = `https://www.youtube.com/watch?v=${FIXTURE_YOUTUBE_ID}`;
      const wave = syntheticWave();
      await context.route(watchUrl, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: syntheticYouTubeHtml(wave),
        }),
      );
      const watch = await context.newPage();
      await watch.goto(watchUrl);
      const player = watch.locator("video");
      await expect
        .poll(() =>
          player.evaluate((video: HTMLVideoElement) => video.readyState),
        )
        .toBeGreaterThanOrEqual(2);
      await player.evaluate((video: HTMLVideoElement) => {
        video.currentTime = 3.125;
      });
      await expect
        .poll(() =>
          player.evaluate(
            (video: HTMLVideoElement) =>
              !video.seeking && video.readyState >= 2,
          ),
        )
        .toBe(true);
      const videoConfirmation = await triggerPopupCapture(
        watch,
        context,
        id,
        "youtube",
        projectName,
      );
      const time = videoConfirmation.locator("#time");
      await expect(time).toBeEnabled();
      await expect(time).not.toBeChecked();
      await time.check();
      await expect(videoConfirmation.locator("#time-text")).toHaveText(
        "Moment at 0:03",
      );
      await cancelConfirmation(videoConfirmation);
      await expect.poll(() => videoConfirmation.isClosed()).toBe(true);

      await watch.locator(".html5-video-player").evaluate((element) => {
        element.classList.add("ad-showing");
      });
      const adConfirmation = await triggerPopupCapture(
        watch,
        context,
        id,
        "youtube",
        projectName,
      );
      const adTime = adConfirmation.locator("#time");
      await expect(adTime).toBeDisabled();
      await expect(adConfirmation.locator("#time-text")).toHaveText(
        "Moment unavailable while an ad is playing.",
      );
    } finally {
      await context.close();
      if (cleanupProfile) await rm(profile, { recursive: true, force: true });
      await rm(stagedExtensionPath, { recursive: true, force: true });
    }
  });

  test("Research #275 saves an attributed YouTube reason and independent source moments", async () => {
    test.setTimeout(180_000);
    test.skip(
      process.env.VERA_EXTENSION_CREATE_PROJECT !== "1",
      "The #101 acceptance flow creates two disposable managed projects; set VERA_EXTENSION_CREATE_PROJECT=1.",
    );
    if (!projectName)
      throw new Error("A disposable fixture project is required");
    const destinationUrl = new URL(destination!);
    if (!/^(127\.0\.0\.1|localhost)$/.test(destinationUrl.hostname)) {
      throw new Error(
        "The real Chrome fixture only permits a loopback destination origin",
      );
    }
    const primaryProjectName = `${projectName} moments`;
    const isolatedProjectName = `${projectName} isolated`;
    const stagedExtensionPath = await stageExtensionForChrome();
    const { context, profile, cleanupProfile } =
      await launchDisposableChrome(stagedExtensionPath);
    try {
      const id = await extensionId(context);
      if (process.env.VERA_EXTENSION_PAIR === "1")
        await pairThroughOptions(context, id, destinationUrl.origin);
      await ensureProject(context, destinationUrl.origin, primaryProjectName);
      await ensureProject(context, destinationUrl.origin, isolatedProjectName);

      const wave = syntheticWave();
      const watchUrl = `https://www.youtube.com/watch?v=${FIXTURE_YOUTUBE_ID}`;
      const unavailableUrl = `${watchUrl}&fixture=unavailable`;
      const aliasUrl = `https://youtu.be/${FIXTURE_YOUTUBE_ID}?fixture=alias`;
      const watchPattern =
        /https:\/\/(?:www\.youtube\.com\/watch|youtu\.be\/)[^\s]+/u;
      await context.route(watchPattern, async (route) => {
        const requestUrl = new URL(route.request().url());
        const unavailable =
          requestUrl.searchParams.get("fixture") === "unavailable";
        await route.fulfill({
          contentType: "text/html",
          body: syntheticYouTubeHtml(wave, !unavailable),
        });
      });

      const watch = await context.newPage();
      await watch.goto(watchUrl);
      const player = watch.locator("video");
      await expect
        .poll(() =>
          player.evaluate((video: HTMLVideoElement) => video.readyState),
        )
        .toBeGreaterThanOrEqual(2);

      const firstGeneral = await openYouTubeConfirmation(
        watch,
        context,
        id,
        primaryProjectName,
      );
      const firstTime = firstGeneral.locator("#time");
      await expect(firstTime).toBeEnabled();
      await expect(firstTime).not.toBeChecked();
      const firstReason = textField(firstGeneral, "#reason");
      await expect(firstReason).toHaveValue("");
      const firstSave = await saveYouTubeConfirmation(
        firstGeneral,
        primaryProjectName,
        destinationUrl.origin,
        "open",
      );
      expect(firstSave.receipt.status).toBe("queued");
      const primaryProjectId = firstSave.receipt.projectId;
      const primarySourceId = firstSave.receipt.sourceId;

      const reasonConfirmation = await openYouTubeConfirmation(
        watch,
        context,
        id,
        primaryProjectName,
      );
      await expect(reasonConfirmation.locator("#time")).not.toBeChecked();
      const reasonField = textField(reasonConfirmation, "#reason");
      await expect(reasonField).toHaveValue("");
      await reasonField.fill("Initial source reason");
      const reasonSave = await saveYouTubeConfirmation(
        reasonConfirmation,
        primaryProjectName,
        destinationUrl.origin,
      );
      expect(reasonSave.receipt.sourceId).toBe(primarySourceId);
      expect(reasonSave.receipt.sourceDisposition).toBe("reused");

      const editConfirmation = await openYouTubeConfirmation(
        watch,
        context,
        id,
        primaryProjectName,
      );
      await expect(editConfirmation.locator("#time")).not.toBeChecked();
      const editReason = textField(editConfirmation, "#reason");
      await expect(editReason).toHaveValue("Initial source reason");
      await editReason.fill("Updated source reason");
      const editSave = await saveYouTubeConfirmation(
        editConfirmation,
        primaryProjectName,
        destinationUrl.origin,
      );
      expect(editSave.receipt.sourceId).toBe(primarySourceId);

      await advanceSyntheticVideo(watch, 1.2);
      const firstMoment = await openYouTubeConfirmation(
        watch,
        context,
        id,
        primaryProjectName,
      );
      const momentTime = firstMoment.locator("#time");
      await expect(momentTime).toBeEnabled();
      const unsavedReason = textField(firstMoment, "#reason");
      await unsavedReason.fill("Draft reason retained across modes");
      await momentTime.check();
      await expect(firstMoment.locator("#time-text")).toContainText(
        "Moment at",
      );
      const frozenLabel = await firstMoment.locator("#time-text").textContent();
      const unsavedMoment = textField(firstMoment, "#note");
      await expect(unsavedMoment).toHaveValue("");
      await unsavedMoment.fill("Revisit the map transition.");
      await watch.bringToFront();
      await advanceSyntheticVideo(watch, 2.2);
      await firstMoment.bringToFront();
      await expect(firstMoment.locator("#time-text")).toHaveText(frozenLabel!);
      await firstMoment.locator("#whole-video").check();
      await expect(textField(firstMoment, "#reason")).toHaveValue(
        "Draft reason retained across modes",
      );
      await momentTime.check();
      await expect(textField(firstMoment, "#note")).toHaveValue(
        "Revisit the map transition.",
      );
      await expect(firstMoment.locator("#time-text")).toHaveText(frozenLabel!);

      const capturePattern = new RegExp(
        `${destinationUrl.origin.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}/extension/v1/projects/[^/]+/captures$`,
        "u",
      );
      let lostReceipt = false;
      await firstMoment.route(capturePattern, async (route) => {
        if (lostReceipt) return route.continue();
        lostReceipt = true;
        const upstream = await route.fetch();
        const headers = { ...upstream.headers() };
        delete headers["content-length"];
        await route.fulfill({
          status: upstream.status(),
          headers,
          body: "not-json",
        });
      });
      const lostRequestPromise = firstMoment.waitForRequest(
        (request) =>
          request.method() === "POST" && request.url().endsWith("/captures"),
      );
      // #948: a lost response is a durable save, not an invitation to click
      // Save again. Observe the background alarm replay of the same intent.
      const replayResponsePromise = context.waitForEvent("response", {
        predicate: (response) =>
          capturePattern.test(response.url()) &&
          response.request().method() === "POST" &&
          response.request().serviceWorker() !== null,
        timeout: 90_000,
      });
      await Promise.all([
        expect(firstMoment.locator("#status")).toHaveText(
          `Moment saved in ${primaryProjectName}.`,
        ),
        firstMoment.locator("#submit").click(),
      ]);
      const lostRequest = await lostRequestPromise;
      // The route handler sets this after the request event fires.
      await expect.poll(() => lostReceipt).toBe(true);
      expect((await lostRequest.response())?.status()).toBe(201);
      await expect(firstMoment.locator("#open-source")).toBeHidden();
      await expectPersistentYouTubeConfirmation(firstMoment);
      await expect(firstMoment.locator("#status")).toHaveText(
        `Moment saved in ${primaryProjectName}.`,
      );
      await expect(firstMoment.locator("#open-source")).toBeHidden();
      await closeYouTubeConfirmation(firstMoment);
      const replayResponse = await replayResponsePromise;
      expect(replayResponse.status()).toBe(201);
      expect(replayResponse.request().postDataJSON()).toEqual(
        lostRequest.postDataJSON(),
      );
      expect(
        youtubeReceipt(await replayResponse.json(), destinationUrl.origin)
          .sourceId,
      ).toBe(primarySourceId);

      const aliasWatch = await context.newPage();
      await aliasWatch.goto(aliasUrl);
      await expect
        .poll(() =>
          aliasWatch
            .locator("video")
            .evaluate((video: HTMLVideoElement) => video.readyState),
        )
        .toBeGreaterThanOrEqual(2);
      await advanceSyntheticVideo(aliasWatch, 3.2);
      const secondMoment = await openYouTubeConfirmation(
        aliasWatch,
        context,
        id,
        primaryProjectName,
      );
      const secondTime = secondMoment.locator("#time");
      await expect(secondTime).toBeEnabled();
      await expect(secondTime).not.toBeChecked();
      await secondTime.check();
      await expect(secondMoment.locator("#time-text")).toContainText(
        "Moment at",
      );
      const secondFrozenLabel = await secondMoment
        .locator("#time-text")
        .textContent();
      await aliasWatch.bringToFront();
      await advanceSyntheticVideo(aliasWatch, 4.1);
      await secondMoment.bringToFront();
      await expect(secondMoment.locator("#time-text")).toHaveText(
        secondFrozenLabel!,
      );
      const blankMoment = textField(secondMoment, "#note");
      await expect(blankMoment).toHaveValue("");
      const secondMomentSave = await saveYouTubeConfirmation(
        secondMoment,
        primaryProjectName,
        destinationUrl.origin,
        "open",
      );
      expect(secondMomentSave.receipt.sourceId).toBe(primarySourceId);
      await aliasWatch.close();

      const unavailable = await context.newPage();
      await unavailable.goto(unavailableUrl);
      const unavailableConfirmation = await openYouTubeConfirmation(
        unavailable,
        context,
        id,
        isolatedProjectName,
      );
      const unavailableTime = unavailableConfirmation.locator("#time");
      await expect(unavailableTime).toBeEnabled();
      await unavailableTime.check();
      await expect(unavailableTime).toBeDisabled();
      await expect(unavailableConfirmation.locator("#time-text")).toContainText(
        /unavailable|playing|read/iu,
      );
      const unavailableReason = textField(unavailableConfirmation, "#reason");
      await expect(unavailableReason).toHaveValue("");
      const unavailableSave = await saveYouTubeConfirmation(
        unavailableConfirmation,
        isolatedProjectName,
        destinationUrl.origin,
      );
      const isolatedProjectId = unavailableSave.receipt.projectId;
      expect(isolatedProjectId).not.toBe(primaryProjectId);
      // A canonical YouTube video keeps one source UUID while its project
      // membership, reason, moments, and Library rows remain isolated.
      expect(unavailableSave.receipt.sourceId).toBe(primarySourceId);
      await unavailable.close();

      await watch.locator(".html5-video-player").evaluate((element) => {
        element.classList.add("ad-showing");
      });
      const adConfirmation = await triggerPopupCapture(
        watch,
        context,
        id,
        "youtube",
        primaryProjectName,
      );
      const adTime = adConfirmation.locator("#time");
      await expect(adTime).toBeDisabled();
      await expect(adConfirmation.locator("#time-text")).toHaveText(
        "Moment unavailable while an ad is playing.",
      );
      // It comes back by itself when the ad ends.
      await watch.locator(".html5-video-player").evaluate((element) => {
        element.classList.remove("ad-showing");
      });
      await expect(adTime).toBeEnabled();
      await adTime.check();
      await expect(adConfirmation.locator("#time-text")).toContainText(
        "Moment at",
      );
      await cancelConfirmation(adConfirmation);
      await expect.poll(() => adConfirmation.isClosed()).toBe(true);

      const finalPrimary = await youtubeDetails(
        context,
        destinationUrl.origin,
        primaryProjectId,
        primarySourceId,
      );
      const finalMoments = array(finalPrimary.moments).map(record);
      expect(finalPrimary.reason).toBeNull();
      expect(array(finalPrimary.contributorReasons)).toHaveLength(1);
      const finalReason = record(array(finalPrimary.contributorReasons)[0]);
      expect(finalPrimary.sourceId).toBe(primarySourceId);
      expect(finalPrimary.url).toBe(
        `https://www.youtube.com/watch?v=${FIXTURE_YOUTUBE_ID}`,
      );
      expect(finalPrimary.title).toEqual(expect.any(String));
      expect(finalReason.text).toBe("Updated source reason");
      expect(finalReason.authorId).toMatch(UUID_PATTERN);
      expect(finalReason.authorName).toBe("Local researcher");
      expect(finalReason.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(finalMoments).toHaveLength(2);
      expect(finalMoments.map((moment) => moment.note)).toEqual([
        "Revisit the map transition.",
        null,
      ]);
      expect(finalMoments.map((moment) => moment.authorId)).toEqual([
        finalReason.authorId,
        finalReason.authorId,
      ]);
      expect(
        finalMoments.every(
          (moment) =>
            moment.authorName === "Local researcher" &&
            /^\d{4}-\d{2}-\d{2}T/u.test(String(moment.createdAt)),
        ),
      ).toBe(true);
      expect(Number(finalMoments[0]?.timecodeMs)).toBeGreaterThanOrEqual(1_000);
      expect(Number(finalMoments[0]?.timecodeMs)).toBeLessThan(2_500);
      expect(Number(finalMoments[1]?.timecodeMs)).toBeGreaterThanOrEqual(3_000);
      expect(Number(finalMoments[1]?.timecodeMs)).toBeLessThan(4_500);
      expect(
        finalMoments.every((moment) => UUID_PATTERN.test(String(moment.id))),
      ).toBe(true);
      expect(
        new Set(finalMoments.map((moment) => String(moment.id))).size,
      ).toBe(2);

      const finalIsolated = await youtubeDetails(
        context,
        destinationUrl.origin,
        isolatedProjectId,
        unavailableSave.receipt.sourceId,
      );
      expect(finalIsolated.reason).toBeNull();
      expect(array(finalIsolated.contributorReasons)).toHaveLength(0);
      expect(array(finalIsolated.moments)).toHaveLength(0);

      const primarySources = array(
        await cloudJson(
          context,
          destinationUrl.origin,
          `/projects/${primaryProjectId}/sources?kind=youtube&limit=100&offset=0`,
        ),
      );
      const isolatedSources = array(
        await cloudJson(
          context,
          destinationUrl.origin,
          `/projects/${isolatedProjectId}/sources?kind=youtube&limit=100&offset=0`,
        ),
      );
      expect(primarySources).toHaveLength(1);
      expect(isolatedSources).toHaveLength(1);
      expect(record(primarySources[0]).id).toBe(primarySourceId);
      expect(record(isolatedSources[0]).id).toBe(
        unavailableSave.receipt.sourceId,
      );
      expect(
        await cloudJson(
          context,
          destinationUrl.origin,
          `/projects/${primaryProjectId}/items?sourceId=${primarySourceId}&limit=100&offset=0`,
        ),
      ).toEqual([]);
      expect(
        await cloudJson(
          context,
          destinationUrl.origin,
          `/projects/${isolatedProjectId}/items?sourceId=${unavailableSave.receipt.sourceId}&limit=100&offset=0`,
        ),
      ).toEqual([]);

      const sourceView = await context.newPage();
      // Managed-local retains the strict CSP. Only this managed fixture
      // bypasses it for the local player stand-in; hosted tests enforce CSP.
      await (
        await context.newCDPSession(sourceView)
      ).send("Page.setBypassCSP", { enabled: true });
      await context.route("https://www.youtube.com/iframe_api", (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: `window.__veraSeekCalls=[];
            window.YT={PlayerState:{ENDED:0,PLAYING:1,PAUSED:2},Player:class{
              constructor(element,options){this.options=options;this.time=0;
                window.__veraPlayers=(window.__veraPlayers||[]).concat(this);
                setTimeout(()=>options.events.onReady(),0)}
              cueVideoById(){ }
              loadVideoById(options){this.time=options.startSeconds;}
              destroy(){ }
              getCurrentTime(){return this.time}
              getDuration(){return 60}
              playVideo(){this.options.events.onStateChange({data:1})}
              pauseVideo(){this.options.events.onStateChange({data:2})}
              setVolume(){ }
              mute(){ }
              unMute(){ }
              seekTo(seconds){this.time=seconds;window.__veraSeekCalls.push(seconds)}
            }};window.onYouTubeIframeAPIReady?.();`,
        }),
      );
      const sourceViewUrl = new URL(
        firstSave.receipt.sourcePath,
        destinationUrl.origin,
      );
      await sourceView.goto(sourceViewUrl.toString(), {
        waitUntil: "domcontentloaded",
      });
      await expect(sourceView).toHaveURL(
        new RegExp(
          `projectId=${primaryProjectId}.*sourceId=${primarySourceId}`,
          "u",
        ),
      );
      await expect(sourceView.getByTestId("youtube-source-view")).toBeVisible();
      await expect(
        sourceView.getByTestId("youtube-contributor-reason"),
      ).toContainText("Updated source reason");
      // The rebuilt Player rail lists each saved moment as a cue button.
      const sourceMoments = sourceView.locator('[data-f="momcue"]');
      await expect(sourceMoments).toHaveCount(2);
      await sourceMoments.first().click();
      await expectSourceSeek(sourceView, Number(finalMoments[0]?.timecodeMs));
      await sourceMoments.nth(1).click();
      await expectSourceSeek(sourceView, Number(finalMoments[1]?.timecodeMs));
      await sourceView.close();
      await watch.close();
    } finally {
      await context.close();
      if (cleanupProfile) await rm(profile, { recursive: true, force: true });
      await rm(stagedExtensionPath, { recursive: true, force: true });
    }
  });
});

// #95 acceptance uses the same actual unpacked-extension popup, but has a
// completely local project endpoint so it never needs an account or live page.
test.describe("Research #95 taller top image in real Chrome", () => {
  test.skip(
    !enabled,
    "Set VERA_EXTENSION_REAL_CHROME=1 for real Chrome acceptance.",
  );
  test.describe.configure({ mode: "serial" });
  test.setTimeout(90_000);

  let fixture: SyntheticFixture;
  test.beforeAll(async () => {
    fixture = await createSyntheticExtensionFixture();
  });
  test.afterAll(async () => {
    await fixture?.close();
  });

  async function browser(forceHeadless?: boolean) {
    const staged = await stageExtensionForChrome();
    const chrome = await launchDisposableChrome(staged, forceHeadless);
    const id = await extensionId(chrome.context);
    const settings = await chrome.context.newPage();
    await settings.goto(`chrome-extension://${id}/options.html`);
    await settings.evaluate(async (origin) => {
      await (
        window as unknown as {
          chrome: { storage: { local: { set(value: object): Promise<void> } } };
        }
      ).chrome.storage.local.set({
        connection: { origin, key: "fixture-only-key" },
      });
    }, fixture.destinationOrigin);
    await settings.close();
    return {
      context: chrome.context,
      id,
      async close() {
        await chrome.context.close();
        if (chrome.cleanupProfile)
          await rm(chrome.profile, { recursive: true, force: true });
        await rm(staged, { recursive: true, force: true });
      },
    };
  }

  async function imageFromCapture(
    capture: RecordValue,
    role: "top" | "passage",
  ) {
    const image = record(capture[role]);
    expect(validatePicture(image)).toBe(true);
    const bytes = Buffer.from(String(image.data), "base64");
    const { data, info } = await sharp(bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data, info, bytes };
  }

  function colorAt(
    image: Awaited<ReturnType<typeof imageFromCapture>>,
    x: number,
    y: number,
  ) {
    const { info, data } = image;
    const index = (Math.round(y) * info.width + Math.round(x)) * info.channels;
    return Array.from(data.subarray(index, index + 3));
  }

  function countColor(
    image: Awaited<ReturnType<typeof imageFromCapture>>,
    expected: number[],
    fromY = 0,
  ) {
    let pixels = 0;
    for (let y = fromY; y < image.info.height; y++) {
      for (let x = 0; x < image.info.width; x++) {
        if (
          expected.every(
            (channel, i) =>
              image.data[
                (y * image.info.width + x) * image.info.channels + i
              ] === channel,
          )
        )
          pixels++;
      }
    }
    return pixels;
  }

  async function pageCapture(mode: "document" | "panel" | "short" | "shift") {
    const chrome = await browser();
    try {
      const article = await chrome.context.newPage();
      await article.setViewportSize({ width: 1280, height: 720 });
      await article.goto(`${fixture.origin}/tall-${mode}`);
      const scroller = article.locator('[data-fixture="scroll-root"]');
      const original = mode === "panel" ? 160 : mode === "short" ? 0 : 220;
      if (mode === "panel")
        await scroller.evaluate((element, top) => {
          element.scrollTop = top;
        }, original);
      else await article.evaluate((top) => window.scrollTo(0, top), original);
      // Read band geometry at article top. For a panel, the stitched strip
      // starts at the panel's bottom edge, not at the window's bottom edge.
      const positions = await article.evaluate((isPanel) => {
        const scroll = document.querySelector<HTMLElement>(
          '[data-fixture="scroll-root"]',
        )!;
        const old = isPanel ? scroll.scrollTop : window.scrollY;
        if (isPanel) scroll.scrollTop = 0;
        else window.scrollTo(0, 0);
        const seam = isPanel
          ? scroll.getBoundingClientRect().top +
            scroll.clientTop +
            scroll.clientHeight
          : innerHeight;
        const bands = Array.from(
          document.querySelectorAll<HTMLElement>("[data-band]"),
        ).map((element) => {
          const { top, bottom } = element.getBoundingClientRect();
          return {
            top,
            bottom,
            rgb: getComputedStyle(element)
              .backgroundColor.match(/\d+/g)!
              .slice(0, 3)
              .map(Number),
          };
        });
        if (isPanel) scroll.scrollTop = old;
        else window.scrollTo(0, old);
        return { bands, seam };
      }, mode === "panel");
      if (mode === "shift")
        await article.evaluate(async () => {
          // Clear the mutation only after the geometry sampling scroll settles.
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          document.body.classList.remove("shifted");
        });
      const before = fixture.captures.length;
      await saveWeb(article, chrome.context, chrome.id, "page");
      expect(fixture.captures).toHaveLength(before + 1);
      const top = await imageFromCapture(
        record(fixture.captures.at(-1)),
        "top",
      );
      const scale = top.info.width / 1280;
      const viewportPixels = 720 * scale;
      expect([1280, 2560]).toContain(top.info.width);
      if (mode === "document" || mode === "panel") {
        expect(top.info.height).toBeGreaterThan(viewportPixels);
        expect(top.info.height).toBeLessThanOrEqual(viewportPixels * 2);
        // The low headline is present only in the *added* capture region.
        expect(countColor(top, [0, 140, 240], viewportPixels)).toBeGreaterThan(
          1000,
        );
        const seam = Math.round(positions.seam * scale);
        const end = seam + top.info.height - viewportPixels;
        const x = top.info.width / 2;
        // Check the rows touching the join and the continuing article below it.
        for (const y of [seam - 1, seam]) {
          const band = positions.bands.find(
            ({ top, bottom }) => top <= y / scale && y / scale < bottom,
          );
          expect(band).toBeDefined();
          expect(colorAt(top, x, y)).toEqual(band?.rgb);
        }
        const stripeSamples = positions.bands
          .map((band) => ({
            ...band,
            y: Math.round(((band.top + band.bottom) / 2) * scale),
          }))
          .filter((band) => band.y > seam && band.y < end);
        expect(stripeSamples.length).toBeGreaterThanOrEqual(2);
        for (const band of stripeSamples)
          expect(colorAt(top, x, band.y)).toEqual(band.rgb);
        const sticky = [12, 240, 28];
        expect(countColor(top, sticky)).toBeGreaterThan(0);
        expect(countColor(top, sticky, seam)).toBe(0);
        if (mode === "panel") {
          // The original bottom border follows the last inserted article row.
          expect(colorAt(top, x, end)).toEqual([17, 17, 17]);
        }
      } else {
        expect(top.info.height).toBe(viewportPixels);
      }
      const ending =
        mode === "panel"
          ? await scroller.evaluate((element) => element.scrollTop)
          : await article.evaluate(() => window.scrollY);
      expect(ending).toBe(original);
    } finally {
      await chrome.close();
    }
  }

  test("low headline and seamless document scroll", async () =>
    pageCapture("document"));
  test("nested article scroll and nonduplicated sticky header", async () =>
    pageCapture("panel"));
  test("short document retains one-screen fallback", async () =>
    pageCapture("short"));
  test("shifting document rejects a mismatched seam", async () =>
    pageCapture("shift"));

  test("saved quote keeps clean passage pixels, rectangles, scroll and selection", async () => {
    const chrome = await browser();
    try {
      const article = await chrome.context.newPage();
      await article.setViewportSize({ width: 1280, height: 720 });
      await article.goto(`${fixture.origin}/tall-panel`);
      const quote = article.locator('[data-fixture="tall-quote"]');
      await quote.evaluate((element) =>
        element.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      const scroller = article.locator('[data-fixture="scroll-root"]');
      const original = await scroller.evaluate((element) => element.scrollTop);
      expect(original).toBeGreaterThan(500);
      await quote.selectText();
      const before = fixture.captures.length;
      await saveWeb(article, chrome.context, chrome.id, "quote", {
        projectName: "Synthetic project",
      });
      expect(fixture.captures).toHaveLength(before + 1);
      const saved = record(fixture.captures.at(-1));
      const top = await imageFromCapture(saved, "top");
      const viewportPixels = (720 * top.info.width) / 1280;
      expect(top.info.height).toBeGreaterThan(viewportPixels);
      expect(countColor(top, [0, 140, 240], viewportPixels)).toBeGreaterThan(
        1000,
      );
      const passage = await imageFromCapture(saved, "passage");
      expect(passage.info.height).toBe(viewportPixels);
      expect(countColor(passage, [0, 255, 0])).toBe(0);
      const rectangles = array(
        record(record(saved.quote).highlight).rectangles,
      );
      expect(saved.kind).toBe("quote");
      expect(record(saved.quote).text).toBe(FIXTURE_QUOTE);
      expect(validateRectangles(rectangles)).toBe(true);
      expect(record(saved.passage).height).toBe(passage.info.height);
      expect(record(saved.top).height).toBe(top.info.height);
      for (const item of rectangles) {
        const rect = record(item);
        const left = Math.floor(Number(rect.x) * passage.info.width);
        const right = Math.ceil(
          (Number(rect.x) + Number(rect.width)) * passage.info.width,
        );
        const upper = Math.floor(Number(rect.y) * passage.info.height);
        const lower = Math.ceil(
          (Number(rect.y) + Number(rect.height)) * passage.info.height,
        );
        let magenta = 0;
        for (let y = upper; y < lower; y++)
          for (let x = left; x < right; x++) {
            const [r, g, b] = colorAt(passage, x, y);
            if (r! > 160 && g! < 80 && b! > 150) magenta++;
          }
        expect(magenta).toBeGreaterThan(0);
      }
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(
        original,
      );
      expect(
        await article.evaluate(() => window.getSelection()?.toString()),
      ).toBe(FIXTURE_QUOTE);
    } finally {
      await chrome.close();
    }
  });
  test("Research #743 print is a separate observation, not a registered passage", async () => {
    // Headless Chromium supports the automation-only printToPDF command. It
    // is deliberately not called through the extension or its permissions.
    const chrome = await browser(true);
    const captureCount = fixture.captures.length;
    try {
      const article = await chrome.context.newPage();
      await article.setViewportSize({ width: 1280, height: 720 });
      await article.goto(`${fixture.origin}/pdf-spotlight`);
      const quote = article.locator("#selected");
      await quote.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await quote.selectText();
      const screen = await article.evaluate(() => {
        const selection = window.getSelection()!;
        const rect = selection.getRangeAt(0).getBoundingClientRect();
        return {
          text: selection.toString(),
          rect: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          },
          viewport: { width: innerWidth, height: innerHeight },
          scroll: scrollY,
          privateTop: document
            .querySelector("#private")!
            .getBoundingClientRect().top,
          printOnly: getComputedStyle(document.querySelector(".print-only")!)
            .display,
        };
      });
      expect(screen.text).toBe(selectedText);
      expect(screen.scroll).toBeGreaterThan(0);
      expect(screen.privateTop).toBeGreaterThan(screen.viewport.height);
      expect(screen.printOnly).toBe("none");

      await article.bringToFront();
      // Inspect only the actual extension worker, without granting anything.
      const worker = chrome.context
        .serviceWorkers()
        .find((w) => w.url().startsWith("chrome-extension://"))!;
      const access = await worker.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            chrome: {
              tabs: { query(query: object): Promise<{ id: number }[]> };
              scripting: { executeScript(options: object): Promise<unknown> };
              permissions: { getAll(): Promise<{ permissions: string[] }> };
            };
          }
        ).chrome;
        const [tab] = await api.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (!Number.isInteger(tab?.id))
          throw new Error("No active fixture tab");
        let refusal = "";
        try {
          await api.scripting.executeScript({
            target: { tabId: tab!.id },
            func: () => document.title,
          });
        } catch (error) {
          refusal = String(error);
        }
        return {
          refusal,
          permissions: (await api.permissions.getAll()).permissions,
        };
      });
      expect(access.refusal).toMatch(/cannot access|host permission/i);
      expect(access.permissions).not.toContain("debugger");
      expect(access.permissions).not.toContain("printing");

      // The new two-click flow registers exactly the explicit quote, never a PDF.
      await saveWeb(article, chrome.context, chrome.id, "quote");
      expect(fixture.captures).toHaveLength(captureCount + 1);
      const capture = record(fixture.captures.at(-1));
      expect(capture.kind).toBe("quote");
      const passage = await imageFromCapture(capture, "passage");
      expect(passage.info.height).toBe(
        (screen.viewport.height * passage.info.width) / screen.viewport.width,
      );
      expect(countColor(passage, [0, 255, 0])).toBe(0);
      expect(countColor(passage, [11, 121, 231])).toBe(0);
      // Verify the actual production mapping lands on selected-text pixels.
      const { pixels } = highlightFromVisibleRects(
        [screen.rect],
        screen.viewport,
        passage.info,
      );
      const mark = pixels[0]!;
      let colored = 0;
      for (let y = mark.y; y < mark.y + mark.height; y++) {
        for (let x = mark.x; x < mark.x + mark.width; x++) {
          const [r, g, b] = colorAt(passage, x, y);
          if (r! > 160 && g! < 80 && b! > 150) colored++;
        }
      }
      expect(colored).toBeGreaterThan(0);
      await article.bringToFront();
      expect(
        await article.evaluate(() => ({
          scroll: scrollY,
          text: getSelection()?.toString(),
        })),
      ).toEqual({ scroll: screen.scroll, text: selectedText });

      // This is a test-driver surrogate for an explicit user Save as PDF,
      // NOT an activeTab capability. Import the resulting bytes separately.
      const bytes = await article.pdf({
        preferCSSPageSize: true,
        printBackground: true,
      });
      const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const loading = getDocument({
        data: Uint8Array.from(bytes),
      });
      try {
        const document = await loading.promise;
        expect(document.numPages).toBe(1);
        const page = await document.getPage(1);
        const viewport = page.getViewport({ scale: 1 });
        const text = (await page.getTextContent()).items.filter(
          (item) => "str" in item,
        );
        const joined = text.map((item) => item.str).join(" ");
        expect(joined).toContain(selectedText);
        expect(joined).toContain(offRegionText);
        expect(joined).toContain(printOnlyText);
        expect(joined).not.toContain(screenOnlyText);
        const item = text.find((item) => item.str === selectedText);
        expect(item).toBeDefined();
        // PDF.js text transform locates the baseline in bottom-left PDF units.
        // The height is the text item height, not an ink bounding box.
        const [x, y] = viewport.convertToViewportPoint(
          item!.transform[4]!,
          item!.transform[5]!,
        );
        const comparison = compareRegistration(
          screen.rect,
          screen.viewport,
          passage.info,
          {
            left: x!,
            top: y! - item!.height,
            width: item!.width,
            height: item!.height,
          },
          viewport,
        );
        expect(comparison.delta.y).toBeGreaterThan(0.1);
        console.log(
          "R743 registration",
          JSON.stringify({
            screen,
            raster: { width: passage.info.width, height: passage.info.height },
            printPage: { width: viewport.width, height: viewport.height },
            comparison,
            offRegionIncluded: true,
          }),
        );
      } finally {
        await loading.destroy();
      }
      const { verifySeparatePdfImport } =
        await import("./pdf-spotlight-import.ts");
      await verifySeparatePdfImport(bytes);
      expect(fixture.captures).toHaveLength(captureCount + 1);
    } finally {
      await chrome.close();
    }
  });
});
