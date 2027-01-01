import {
  connection,
  captureBinding,
  captureConnection,
  captureProjects,
  sameCaptureAccount,
  gateway,
  rememberedProject,
  rememberProject,
} from "./connect.js";
import {
  ToolbarSaves,
  toolbarSaveStore,
  isWebSave,
} from "./src/toolbar-saves.mjs";
import { openPage, WORDS, PARTS } from "./src/whole-page.mjs";
import { captureLongPage, LongPageStopped } from "./src/long-page.mjs";
import {
  PENDING_CAPTURE_TTL_MS,
  base64Payload,
  isHttpUrl,
  normalizeYouTubeUrl,
  pendingKey,
  safePageUrl,
  textField,
} from "./src/capture-utils.mjs";
import {
  highlightFromVisibleRects,
  pngDimensions,
} from "./src/highlight-geometry.mjs";
import { sendHeldPages, sendPage } from "./src/held-page.mjs";
import {
  saves,
  ensureRetryAlarm,
  retryAlarm,
  retryPendingSaves,
} from "./src/offline-saves.mjs";
import { stitchTallTop } from "./src/tall-top.mjs";

const pending = new Map();
const statuses = new Map();
let failedAction;
const activationEpoch = new Map();
const screenshotTail = new Map();
const lastScreenshotAt = new Map();
const MEDIA_PATH =
  /\.(?:aac|aiff?|flac|m4a|m4v|mp3|mp4|mpeg|oga|ogg|opus|wav|webm)(?:$|[?#])/i;
const SCREENSHOT_INTERVAL_MS = 550;
const LOCAL_PDF_MESSAGE = "Add this file in Research.";
const PDF_UNAVAILABLE_MESSAGE =
  "VERA couldn't open this PDF. Download it, then add the file in Research.";
// Off until the Producer approves the new progress words (#905). See README.md.
const LONG_PAGE_DEFAULT = false;
const FAILED_ACTION_KEY = "veraFailedCaptureAction";
const YOUTUBE_SESSION_PREFIX = "veraYoutubeCapture:";

class CaptureSafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = "CaptureSafetyError";
  }
}

function chromeApi() {
  return globalThis.chrome;
}

function requestId() {
  return crypto.randomUUID();
}

function rememberStatus(status) {
  const value = {
    scope: status.scope ?? "global",
    ok: status.ok === true,
    message:
      typeof status.message === "string" && status.message.length <= 512
        ? status.message
        : status.ok === true
          ? "Capture is ready for confirmation"
          : "Capture failed. Check the current tab and try again.",
    at: Date.now(),
  };
  statuses.set(value.scope, value);
  const write = chromeApi().storage?.local?.set?.({ veraCaptureStatus: value });
  if (write && typeof write.catch === "function") write.catch(() => {});
}

// Short-lived, trusted session storage survives MV3 worker suspension. Never
// persist selected text, images, or the installation credential for retry.
async function exactUrlDigest(url) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function rememberFailedAction(action) {
  failedAction = action;
  try {
    const storage = chromeApi().storage?.session;
    // Do not retain a signed or otherwise sensitive media link across restart.
    if (
      action &&
      (!action.sourceUrl || safePageUrl(action.sourceUrl) === action.sourceUrl)
    )
      await storage?.set({ [FAILED_ACTION_KEY]: action });
    else await storage?.remove(FAILED_ACTION_KEY);
  } catch {
    // The current worker can still offer a retry.
  }
}

async function lastFailedAction() {
  try {
    failedAction ??= (
      await chromeApi().storage?.session?.get(FAILED_ACTION_KEY)
    )?.[FAILED_ACTION_KEY];
  } catch {
    // Fall back to the current worker's action.
  }
  if (failedAction && failedAction.expiresAt <= Date.now())
    await rememberFailedAction(undefined);
  return failedAction;
}

function statusError(error) {
  const message = error instanceof Error ? error.message : "";
  if (
    message === LOCAL_PDF_MESSAGE ||
    message === PDF_UNAVAILABLE_MESSAGE ||
    message === "Return to the source and save again."
  )
    return message;
  if (
    /^(Select|This page|Keep the full|The linked resource|Choose a direct|Choose a project|Connect the extension|Return to the original|The original page|The connection changed|The saved note changed|Check the note|Finish or retry|This save|The image|This is not|The capture tab|The capture page|The capture viewport|The selected passage|Chrome returned|Invalid PNG|PNG dimensions)/.test(
      message,
    )
  ) {
    return message;
  }
  return "Capture failed. Check the current tab and try again.";
}

function isCaptureSafetyError(error) {
  return error instanceof CaptureSafetyError;
}

function supportedPage(tab) {
  return (
    tab && (tab.url?.startsWith("https://") || tab.url?.startsWith("http://"))
  );
}

async function sourceTab(tabId) {
  const tab = await chromeApi().tabs.get(tabId);
  if (!tab || tab.id === undefined) {
    throw new CaptureSafetyError("The capture tab is no longer available");
  }
  if (!supportedPage(tab)) throw new Error("This page cannot be captured");
  return tab;
}

async function activeTab(expectedTabId, allowUnsupported = false, windowId) {
  // The toolbar menu names its own window. Here, "current" means whichever
  // window was last in front, which can still be an earlier save window.
  const tabs = await chromeApi().tabs.query({
    active: true,
    ...(Number.isInteger(windowId) ? { windowId } : { currentWindow: true }),
  });
  const tab = tabs[0];
  if (
    tab?.id === undefined ||
    (expectedTabId !== undefined && tab.id !== expectedTabId)
  ) {
    throw new CaptureSafetyError("The capture tab is no longer active");
  }
  if (!allowUnsupported && !supportedPage(tab))
    throw new Error("This page cannot be captured");
  return tab;
}

function sameViewport(left, right) {
  return (
    left && right && left.width === right.width && left.height === right.height
  );
}

function sameSourceUrl(contextUrl, currentUrl, youtube) {
  if (youtube) {
    const expected = normalizeYouTubeUrl(contextUrl);
    const current = normalizeYouTubeUrl(currentUrl);
    return Boolean(expected && current && expected === current);
  }
  return safePageUrl(currentUrl) === contextUrl;
}

async function captureContext(tabId, requireActive, windowId, menuSource) {
  const tab = requireActive
    ? await activeTab(tabId, false, windowId)
    : await sourceTab(tabId);
  if (menuSource && (await exactUrlDigest(tab.url)) !== menuSource.urlDigest)
    throw new CaptureSafetyError("The capture page changed. Reopen the menu.");
  const url = safePageUrl(tab.url ?? "");
  if (!url || tab.windowId === undefined)
    throw new Error("The capture page has no safe URL");
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url,
    title: textField(menuSource ? menuSource.title : tab.title, 500),
    navigationKey: null,
    viewport: null,
    documentId: null,
    youtubeIdentity: null,
    activationEpoch: activationEpoch.get(tab.windowId) ?? 0,
  };
}

async function assertContext(
  context,
  checkContent = true,
  requireActive = true,
) {
  const tab = await chromeApi().tabs.get(context.tabId);
  const current = requireActive
    ? await activeTab(context.tabId, false, context.windowId)
    : await sourceTab(context.tabId);
  if (
    tab.windowId !== context.windowId ||
    current.windowId !== context.windowId ||
    !sameSourceUrl(context.url, tab.url ?? "", context.youtubeIdentity) ||
    !sameSourceUrl(context.url, current.url ?? "", context.youtubeIdentity)
  ) {
    throw new CaptureSafetyError(
      "The capture tab changed; no screenshot was attached",
    );
  }
  if (
    !context.youtubeIdentity &&
    (activationEpoch.get(context.windowId) ?? 0) !== context.activationEpoch
  ) {
    throw new CaptureSafetyError("The capture tab was switched during capture");
  }
  let identity;
  if (checkContent && (context.navigationKey || context.youtubeIdentity)) {
    identity = await sendContent(
      context.tabId,
      {
        type: "vera.capture.identity",
      },
      context.documentId,
    );
    if (
      !identity?.ok ||
      (!context.youtubeIdentity &&
        identity.value.navigationKey !== context.navigationKey)
    ) {
      throw new CaptureSafetyError(
        "The capture page navigated; no screenshot was attached",
      );
    }
    if (
      context.viewport &&
      !sameViewport(identity.value.viewport, context.viewport)
    ) {
      throw new CaptureSafetyError(
        "The capture viewport changed; no screenshot was attached",
      );
    }
    if (
      context.youtubeIdentity &&
      !sameYouTubeIdentity(
        context.youtubeIdentity,
        identity.value.youtube ?? null,
      )
    ) {
      throw new CaptureSafetyError(
        "The YouTube video changed; no capture was attached",
      );
    }
  }
  return { tab, identity: identity?.value };
}

async function injectContent(tabId, requireDocument = false) {
  const result = await chromeApi().scripting.executeScript({
    target: requireDocument ? { tabId, frameIds: [0] } : { tabId },
    files: ["content.js"],
  });
  const top = Array.isArray(result)
    ? (result.find((entry) => entry?.frameId === 0) ?? result[0])
    : undefined;
  const documentId = top?.documentId;
  if (requireDocument && typeof documentId !== "string")
    throw new CaptureSafetyError(
      "The source page could not be verified. Reopen the capture and try again.",
    );
  return typeof documentId === "string" ? documentId : null;
}

async function sendContent(tabId, message, documentId) {
  const response = await chromeApi().tabs.sendMessage(
    tabId,
    message,
    ...(typeof documentId === "string" ? [{ documentId }] : []),
  );
  if (!response?.ok)
    throw new Error(response?.error || "The page did not respond");
  return response;
}

async function capturePng(context) {
  await assertContext(context);
  let release;
  const previous = screenshotTail.get(context.windowId) ?? Promise.resolve();
  const current = new Promise((resolve) => {
    release = resolve;
  });
  screenshotTail.set(context.windowId, current);
  let dataUrl;
  await previous;
  try {
    const waitMs = Math.max(
      0,
      SCREENSHOT_INTERVAL_MS -
        (Date.now() - (lastScreenshotAt.get(context.windowId) ?? -Infinity)),
    );
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    await assertContext(context);
    lastScreenshotAt.set(context.windowId, Date.now());
    try {
      dataUrl = await chromeApi().tabs.captureVisibleTab(context.windowId, {
        format: "png",
      });
    } catch {
      // A restricted or unavailable screenshot still permits an explicitly
      // confirmed text capture. Any changed document or tab must abort it.
      await assertContext(context);
      return undefined;
    }
  } finally {
    release();
    if (screenshotTail.get(context.windowId) === current) {
      screenshotTail.delete(context.windowId);
    }
  }
  await assertContext(context);
  const encoded = base64Payload(dataUrl);
  if (!encoded || encoded.mimeType !== "image/png")
    throw new Error("Chrome returned an invalid screenshot");
  const dimensions = pngDimensions(encoded.data, encoded.mimeType);
  return { ...encoded, ...dimensions };
}

function imagePayload(capture) {
  return { data: capture.data, width: capture.width, height: capture.height };
}

async function captureTopScreens(context) {
  const first = await capturePng(context);
  if (!first) return undefined;
  try {
    const step = (
      await sendContent(context.tabId, { type: "vera.capture.top-next" })
    ).value;
    if (!step?.delta) return { first };
    const geometry = Object.freeze({
      delta: step.delta,
      rect: Object.freeze({ ...step.rect }),
      viewport: Object.freeze({ ...step.viewport }),
    });
    const viewport = Object.freeze({ ...context.viewport });
    await assertContext(context);
    const second = await capturePng(context);
    if (!second) return { first };
    return Object.freeze({
      first: Object.freeze(first),
      second: Object.freeze(second),
      geometry,
      viewport,
    });
  } catch (error) {
    // A tab switch, navigation or viewport change is never a valid fallback.
    if (isCaptureSafetyError(error)) throw error;
    await assertContext(context);
    return { first };
  }
}

async function stitchCapturedTop(screens, context) {
  if (!screens?.second) return screens?.first;
  const { first, second, geometry, viewport } = screens;
  try {
    return (await stitchTallTop(first, second, geometry, viewport)) ?? first;
  } catch (error) {
    if (isCaptureSafetyError(error)) throw error;
    await assertContext(context);
    // An unavailable bitmap or canvas keeps the valid one-viewport top.
    return first;
  }
}

function quotePayload(request, core, top, passage) {
  const result = {
    kind: "quote",
    requestId: request,
    url: core.url,
    metadata: core.metadata,
    ...(core.articleText ? { articleText: core.articleText } : {}),
    quote: {
      text: core.text,
      ...(core.surroundingWords
        ? { surroundingWords: core.surroundingWords }
        : {}),
      ...(passage?.geometry
        ? { highlight: { rectangles: passage.geometry.normalized } }
        : {}),
    },
    ...(top ? { top: imagePayload(top) } : {}),
    ...(passage?.capture ? { passage: imagePayload(passage.capture) } : {}),
  };
  return result;
}

async function openConfirmation(
  payload,
  sampleContext,
  binding,
  repairContext,
) {
  const id = payload.requestId;
  const url = chromeApi().runtime.getURL(`confirm.html#${id}`);
  const expiresAt = Date.now() + PENDING_CAPTURE_TTL_MS;
  const record = {
    payload,
    binding,
    sampleContext,
    repairContext,
    expiresAt,
    expectedUrl: url,
    confirmTabId: null,
    documentId: null,
  };
  pending.set(id, record);
  const timer = setTimeout(() => {
    const current = pending.get(id);
    if (current === record && current.expiresAt <= Date.now()) {
      pending.delete(id);
      void forgetYouTubeRecord(id);
    }
  }, PENDING_CAPTURE_TTL_MS + 100);
  record.timer = timer;
  try {
    if (chromeApi().windows?.create) {
      const popup = await chromeApi().windows.create({
        url,
        type: "popup",
        focused: true,
        width: 460,
        height: 760,
      });
      record.confirmTabId = popup?.tabs?.[0]?.id ?? null;
      if (record.confirmTabId === null && popup?.id !== undefined) {
        const tabs = await chromeApi().tabs.query({ windowId: popup.id });
        record.confirmTabId = tabs.find((tab) => tab.url === url)?.id ?? null;
      }
    } else {
      const tab = await chromeApi().tabs.create({ url, active: true });
      record.confirmTabId = tab?.id ?? null;
    }
    if (sampleContext) await persistYouTubeRecord(record);
  } catch (error) {
    clearTimeout(timer);
    pending.delete(id);
    throw error;
  }
  rememberStatus({
    scope: "global",
    ok: true,
    message: "Ready for confirmation",
  });
  return id;
}

function youtubeSessionStorage() {
  return chromeApi().storage?.session;
}

function youtubeSessionKey(requestIdValue) {
  return YOUTUBE_SESSION_PREFIX + requestIdValue;
}

function youtubeSessionValue(record) {
  const context = record.sampleContext;
  return {
    requestId: record.payload.requestId,
    url: record.payload.url,
    ...(record.payload.title && { title: record.payload.title }),
    ...(record.payload.initialMoment === true && { initialMoment: true }),
    binding: record.binding,
    expiresAt: record.expiresAt,
    expectedUrl: record.expectedUrl,
    confirmTabId: record.confirmTabId,
    documentId: record.documentId,
    sampleContext: {
      tabId: context.tabId,
      windowId: context.windowId,
      url: context.url,
      documentId: context.documentId,
      youtubeIdentity: context.youtubeIdentity
        ? {
            videoId: context.youtubeIdentity.videoId,
            navigationKey: context.youtubeIdentity.navigationKey,
            videoKey: context.youtubeIdentity.videoKey,
          }
        : null,
    },
  };
}

async function persistYouTubeRecord(record) {
  if (!record.sampleContext) return;
  const storage = youtubeSessionStorage();
  if (!storage?.set) return;
  try {
    await storage.set({
      [youtubeSessionKey(record.payload.requestId)]:
        youtubeSessionValue(record),
    });
  } catch {
    // A missing session area should only make timecode unavailable after a
    // worker restart. The general save remains usable in the confirmation UI.
  }
}

async function forgetYouTubeRecord(requestIdValue) {
  const storage = youtubeSessionStorage();
  if (!storage?.remove) return;
  try {
    await storage.remove(youtubeSessionKey(requestIdValue));
  } catch {
    // Best effort: the short-lived entry is still bounded by its expiry.
  }
}

async function restoreYouTubeRecord(requestIdValue) {
  if (!pendingKey(requestIdValue)) return undefined;
  const current = pending.get(requestIdValue);
  if (current) return current;
  const storage = youtubeSessionStorage();
  if (!storage?.get) return undefined;
  let stored;
  try {
    stored = (await storage.get(youtubeSessionKey(requestIdValue)))?.[
      youtubeSessionKey(requestIdValue)
    ];
  } catch {
    return undefined;
  }
  if (
    !stored ||
    stored.requestId !== requestIdValue ||
    typeof stored.expiresAt !== "number" ||
    stored.expiresAt < Date.now() ||
    !stored.sampleContext
  ) {
    if (stored) void forgetYouTubeRecord(requestIdValue);
    return undefined;
  }
  const record = {
    payload: {
      kind: "youtube",
      requestId: requestIdValue,
      url: stored.url,
      ...(stored.title && { title: stored.title }),
      ...(stored.initialMoment === true && { initialMoment: true }),
    },
    binding: stored.binding,
    sampleContext: stored.sampleContext,
    expiresAt: stored.expiresAt,
    expectedUrl: stored.expectedUrl,
    confirmTabId: stored.confirmTabId ?? null,
    documentId: stored.documentId ?? null,
  };
  record.timer = setTimeout(
    () => {
      if (pending.get(requestIdValue) === record)
        pending.delete(requestIdValue);
      void forgetYouTubeRecord(requestIdValue);
    },
    Math.max(0, stored.expiresAt - Date.now()) + 100,
  );
  pending.set(requestIdValue, record);
  return record;
}

async function captureQuote(context, keep = async () => {}) {
  await injectContent(context.tabId);
  const prepared = await sendContent(context.tabId, {
    type: "vera.capture.prepare-quote",
  });
  const core = prepared.value;
  context.navigationKey = core.navigationKey;
  context.viewport = core.viewport;
  let top;
  let passage;
  let geometry;
  try {
    await assertContext(context);
    await keep(quotePayload(context.requestId, core), context);
    const scrolled = await sendContent(context.tabId, {
      type: "vera.capture.scroll-top",
    });
    if (scrolled.value.atTop)
      top = await stitchCapturedTop(await captureTopScreens(context), context);
    if (top) await keep(quotePayload(context.requestId, core, top), context);
    await sendContent(context.tabId, { type: "vera.capture.scroll-selection" });
    const beforeCapture = await sendContent(context.tabId, {
      type: "vera.capture.quote-data",
    });
    passage = await capturePng(context);
    const selected = await sendContent(context.tabId, {
      type: "vera.capture.quote-data",
    });
    const sameGeometry =
      JSON.stringify(beforeCapture.value.rectangles) ===
      JSON.stringify(selected.value.rectangles);
    if (!sameGeometry)
      throw new CaptureSafetyError(
        "The selected passage moved during screenshot capture",
      );
    if (passage) {
      geometry = highlightFromVisibleRects(
        selected.value.rectangles,
        selected.value.viewport,
        passage,
      );
    }
    if (selected.value.navigationKey !== context.navigationKey) {
      throw new CaptureSafetyError(
        "The selected passage changed during screenshot capture",
      );
    }
    if (!sameViewport(selected.value.viewport, context.viewport)) {
      throw new CaptureSafetyError(
        "The capture viewport changed; no screenshot was attached",
      );
    }
    await assertContext(context);
    await keep(
      quotePayload(context.requestId, core, top, {
        capture: passage,
        geometry,
      }),
      context,
    );
  } finally {
    try {
      await assertContext(context);
    } catch (error) {
      if (isCaptureSafetyError(error)) throw error;
    } finally {
      // Restore the original document even when switching tabs aborted capture.
      await sendContent(context.tabId, {
        type: "vera.capture.restore",
        navigationKey: context.navigationKey,
      }).catch(() => undefined);
    }
  }
  return quotePayload(context.requestId, core, top, {
    capture: passage,
    geometry,
  });
}

async function capturePage(context, keep = async () => {}) {
  await injectContent(context.tabId);
  const page = await sendContent(context.tabId, { type: "vera.capture.page" });
  const core = page.value;
  context.navigationKey = core.navigationKey;
  context.viewport = core.viewport;
  let passage;
  let top;
  let topScreens;
  let restoredPage;
  const payload = () => ({
    kind: "page",
    requestId: context.requestId,
    url: core.url,
    metadata: core.metadata,
    ...(core.articleText ? { articleText: core.articleText } : {}),
    ...(passage ? { passage: imagePayload(passage) } : {}),
    ...(top ? { top: imagePayload(top) } : {}),
  });
  try {
    await assertContext(context);
    await keep(payload(), context);
    passage = await capturePng(context);
    await assertContext(context);
    if (passage) await keep(payload(), context);
    const scrolled = await sendContent(context.tabId, {
      type: "vera.capture.page-top",
    });
    if (scrolled.value.atTop) topScreens = await captureTopScreens(context);
  } finally {
    try {
      await assertContext(context);
    } catch (error) {
      if (isCaptureSafetyError(error)) throw error;
    } finally {
      // Restore the original document even if the reader switches tabs.
      restoredPage = await sendContent(context.tabId, {
        type: "vera.capture.page-restore",
        navigationKey: context.navigationKey,
      }).catch(() => undefined);
    }
  }
  await assertContext(context);
  if (topScreens) {
    // Decode and stitch only after the original page acknowledges restoration.
    top =
      restoredPage?.value?.navigationKey === context.navigationKey
        ? await stitchCapturedTop(topScreens, context)
        : topScreens.first;
    await assertContext(context);
    await keep(payload(), context);
  }
  return payload();
}

async function captureStill(context, sourceUrl) {
  await injectContent(context.tabId);
  const identity = await sendContent(context.tabId, {
    type: "vera.capture.identity",
  });
  context.navigationKey = identity.value.navigationKey;
  context.viewport = identity.value.viewport;
  await assertContext(context, false, false);
  const result = (
    await sendContent(context.tabId, {
      type: "vera.capture.still",
      url: sourceUrl,
    })
  ).value;
  await assertContext(context, true, false);
  if (safePageUrl(result.pageUrl ?? "") !== context.url) {
    throw new CaptureSafetyError(
      "The capture page changed; no still was attached",
    );
  }
  if (result.error || !result.data || !result.mimeType) {
    throw new Error(
      result.error || "The image could not be copied from this page",
    );
  }
  return {
    kind: "still",
    requestId: context.requestId,
    url: result.url,
    pageUrl: result.pageUrl,
    title: result.title,
    ...(result.altText ? { altText: result.altText } : {}),
    ...(result.credit ? { credit: result.credit } : {}),
    data: result.data,
    mimeType: result.mimeType,
  };
}

/** A whole page still being saved gives the page back before a new save. */
async function releaseLongPage(tabId) {
  if (!(await longPageOn())) return;
  await Promise.race([
    Promise.resolve(
      chromeApi().runtime.sendMessage?.({
        type: "vera.long-page.release",
        tabId,
      }),
    ).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 1_500)),
  ]);
}

async function longPageOn() {
  try {
    const stored = await chromeApi().storage?.local?.get?.("longPageCapture");
    return typeof stored?.longPageCapture === "boolean"
      ? stored.longPageCapture
      : LONG_PAGE_DEFAULT;
  } catch {
    return false;
  }
}

/** Tells the save window to go on and save the whole page. */
async function longPageTarget(context, kind) {
  return (await longPageOn())
    ? {
        longPage: {
          tabId: context.tabId,
          windowId: context.windowId,
          navigationKey: context.navigationKey,
          quote: kind === "quote",
        },
      }
    : {};
}

function captureAudio(context, sourceUrl, title) {
  const url = isHttpUrl(sourceUrl);
  if (!url || !MEDIA_PATH.test(url))
    throw new Error("Choose a direct HTTP(S) audio or video file link");
  return {
    kind: "audio",
    requestId: context.requestId,
    url,
    pageUrl: context.url,
    ...(title?.trim() ? { title: title.trim().slice(0, 500) } : {}),
  };
}

async function captureYouTube(context) {
  const url = normalizeYouTubeUrl(context.url);
  if (!url) throw new Error("This is not a supported YouTube video URL");
  try {
    context.documentId = await injectContent(context.tabId);
    if (context.documentId) {
      const { value } = await sendContent(
        context.tabId,
        { type: "vera.capture.identity" },
        context.documentId,
      );
      // Use the sanitized YouTube identity when this capture outlives the worker.
      context.youtubeIdentity = value.youtube ?? null;
      if (context.youtubeIdentity) {
        context.url = url;
        await assertContext(context, true, false);
      }
    }
  } catch {
    // The original normalized URL is still available for a general save.
    context.youtubeIdentity = null;
  }
  return {
    kind: "youtube",
    requestId: context.requestId,
    url,
    ...(context.title && { title: context.title }),
  };
}

// Only inspect the active tab after the toolbar or keyboard gesture grants
// activeTab. Chrome may refuse injection into its built-in PDF viewer; the
// pathname fallback still works there, without requesting more permissions.
async function isPdfTab(tab) {
  if (!tab?.url) return false;
  let address;
  try {
    address = new URL(tab.url);
  } catch {
    return false;
  }
  if (!["http:", "https:", "file:"].includes(address.protocol)) return false;
  if (supportedPage(tab)) {
    try {
      const [main] = await chromeApi().scripting.executeScript({
        target: { tabId: tab.id },
        // The type is known at once; don't wait for a slow page to load.
        injectImmediately: true,
        func: () => document.contentType,
      });
      if (main?.result) return main.result === "application/pdf";
    } catch {
      // Restricted viewers may not allow script injection.
    }
  }
  return /\.pdf$/i.test(address.pathname);
}

async function toolbarState(windowId) {
  const tab = await activeTab(undefined, true, windowId);
  if (await isPdfTab(tab)) {
    if ((await activeTab(tab.id, true, windowId)).url !== tab.url)
      return { kind: "restricted" };
    return {
      kind: tab.url.startsWith("file:") ? "local-pdf" : "pdf",
      title: textField(tab.title, 500) || "PDF",
      url: tab.url.startsWith("file:")
        ? undefined
        : await pdfDraft(tab, windowId).then(
            (value) => value.url,
            () => undefined,
          ),
    };
  }
  if (!supportedPage(tab)) return { kind: "restricted" };
  try {
    const [main] = await chromeApi().scripting.executeScript({
      target: { tabId: tab.id },
      injectImmediately: true,
      func: () => ({
        selection: window.getSelection()?.toString().trim().slice(0, 500) ?? "",
        title: document.title.slice(0, 500),
        adPlaying: Boolean(
          document.querySelector(".html5-video-player.ad-showing"),
        ),
      }),
    });
    const current = await activeTab(tab.id, true, windowId);
    if (
      current.url !== tab.url ||
      !main?.result ||
      typeof main.result.selection !== "string" ||
      typeof main.result.title !== "string"
    )
      return { kind: "restricted" };
    const youtube = Boolean(normalizeYouTubeUrl(tab.url));
    const selection = youtube
      ? ""
      : textField(main.result.selection, 500) || "";
    const state = {
      kind: youtube ? "youtube" : selection ? "quote" : "page",
      tabId: tab.id,
      urlDigest: await exactUrlDigest(tab.url),
      title:
        textField(main.result.title, 500) || textField(tab.title, 500) || "",
      selection,
      url: safePageUrl(tab.url),
      adPlaying: youtube && main.result.adPlaying === true,
    };
    if (!youtube) {
      try {
        const binding = await captureBinding(await connection());
        state.save = await toolbarSaves.status(
          { ...tab, urlDigest: state.urlDigest },
          binding,
        );
      } catch {
        // A failed status lookup must not misclassify the current page.
      }
    }
    return state;
  } catch {
    return { kind: "restricted" };
  }
}

async function pdfDraft(tab, windowId) {
  if (tab.url?.startsWith("file:")) throw new Error(LOCAL_PDF_MESSAGE);
  const url = safePageUrl(tab.url);
  if (!url) throw new Error(PDF_UNAVAILABLE_MESSAGE);
  const address = new URL(url);
  // Research stores and shows the link, so a secret can't go with it. Without
  // that parameter the site could return a different PDF: save nothing.
  if (address.searchParams.size !== new URL(tab.url).searchParams.size)
    throw new Error(PDF_UNAVAILABLE_MESSAGE);
  const file = address.pathname.split("/").pop();
  let filename = file;
  try {
    filename = decodeURIComponent(file);
  } catch {
    // Keep the encoded path component when it is not valid UTF-8.
  }
  const title =
    textField(
      /\.pdf$/i.test(filename) ? filename : tab.title || filename,
      500,
    ) || "PDF";
  // Do not use a PDF classification from a tab that has since navigated.
  const current = await activeTab(tab.id, true, windowId);
  if (current.url !== tab.url)
    throw new CaptureSafetyError("The capture page changed");
  return { kind: "pdf", requestId: requestId(), url, title };
}

async function boundToolbarConnection(binding) {
  const paired = await connection();
  if (!paired || !binding || paired.origin !== binding.origin)
    throw new Error(
      "The connection changed. Reconnect to the original account.",
    );
  const verified = await captureConnection(paired);
  if (!(await sameCaptureAccount(binding, verified)))
    throw new Error(
      "The connection changed. Reconnect to the original account.",
    );
  return verified;
}

/** "!" on every tab that has no badge of its own, until a menu opens. */
async function warnEverywhere() {
  await chromeApi().action?.setBadgeText?.({ text: "!" });
  await chromeApi().action?.setBadgeBackgroundColor?.({ color: "#e0a23c" });
}

const toolbarSaves = new ToolbarSaves({
  // An extension worker inspector or browser test can install this in memory.
  // The installed extension has no listener and never sends timing data.
  get captureTimingSink() {
    return globalThis.veraCaptureTimingSink;
  },
  store: toolbarSaveStore(),
  id: requestId,
  connection: boundToolbarConnection,
  keepAwake() {
    const timer = setInterval(
      () => void chromeApi().runtime.getPlatformInfo?.(),
      20_000,
    );
    return () => clearInterval(timer);
  },
  async clearBadge(tab) {
    await chromeApi().action?.setBadgeText?.({ tabId: tab.id, text: "" });
  },
  async badge(job) {
    const current =
      job.tabId == null
        ? null
        : await chromeApi()
            .tabs.get(job.tabId)
            .catch(() => null);
    const needsAttention =
      job.state === "failed" ||
      (job.state === "queued" && Boolean(job.queueProblem));
    if (
      !current ||
      (await exactUrlDigest(current.url ?? "")) !== job.urlDigest
    ) {
      // The page is gone, so its own badge can't be seen. Any tab's menu
      // lists the unfinished save and clears this warning.
      if (needsAttention) await warnEverywhere();
      return;
    }
    const text =
      job.state === "saved"
        ? "✓"
        : needsAttention
          ? "!"
          : job.progress
            ? job.progress + "%"
            : "…";
    const color =
      job.state === "saved"
        ? "#3f9d6b"
        : needsAttention
          ? "#e0a23c"
          : "#c49b50";
    await chromeApi().action?.setBadgeText?.({ tabId: job.tabId, text });
    await chromeApi().action?.setBadgeBackgroundColor?.({
      tabId: job.tabId,
      color,
    });
  },
  error(error, job) {
    if (error instanceof LongPageStopped) {
      const [title, detail] = WORDS[error.reason] ?? WORDS.failed;
      return title + ". " + detail;
    }
    if (
      typeof error?.message === "string" &&
      !/[\u0000-\u001f\u007f]/u.test(error.message) &&
      error.message.length <= 512
    ) {
      // Only display known gateway and capture messages; never leak a raw URL.
      if (
        error.status ||
        /^(The connection|Choose a project|The original|Return to|Saved\.|Part of|Top of|First screen|The whole page|VERA can’t)/u.test(
          error.message,
        )
      )
        // Only a refused whole page still has the quick picture to report.
        return (
          error.message +
          (error.status && job.receipt && job.longTarget
            ? " Your quick picture is saved."
            : "")
        );
    }
    return (
      statusError(error) + (job.receipt ? " Your quick picture is saved." : "")
    );
  },
  async capture(job, tab, keep) {
    await releaseLongPage(tab.id);
    const active = await activeTab(tab.id, false, tab.windowId);
    if ((await exactUrlDigest(active.url)) !== job.urlDigest)
      throw new CaptureSafetyError(
        "The capture page changed. Return to the original page.",
      );
    const context = await captureContext(tab.id, true, tab.windowId);
    context.requestId = job.id;
    const original = job.payload;
    // The first document in this explicit attempt becomes the new identity.
    // Never carry pixels from a different document into a fresh screenshot.
    const previousNavigation = job.navigationKey;
    let attemptNavigation;
    const validate = async (payload, captured) => {
      const navigationKey = await exactUrlDigest(captured.navigationKey);
      if (
        (attemptNavigation && attemptNavigation !== navigationKey) ||
        (!job.allowReload &&
          previousNavigation &&
          previousNavigation !== navigationKey) ||
        (original && payload.url !== original.url) ||
        (original?.quote && payload.quote?.text !== original.quote.text) ||
        (previousNavigation &&
          previousNavigation !== navigationKey &&
          ((original?.articleText &&
            payload.articleText !== original.articleText) ||
            (original?.quote?.surroundingWords &&
              JSON.stringify(payload.quote?.surroundingWords) !==
                JSON.stringify(original.quote.surroundingWords)))) ||
        (job.selection &&
          payload.quote?.text.trim().slice(0, 500) !== job.selection)
      )
        throw new Error(
          "The original page or selected passage changed. The kept capture and note are unchanged.",
        );
      // Only publish a new durable snapshot after the exact original source is
      // verified. A failed retry must not discard already validated images.
      attemptNavigation = navigationKey;
      const merged =
        original &&
        (!previousNavigation || previousNavigation === navigationKey)
          ? {
              ...payload,
              ...(payload.top ? {} : original.top ? { top: original.top } : {}),
              ...(payload.passage
                ? {}
                : original.passage
                  ? {
                      passage: original.passage,
                      ...(original.quote?.highlight
                        ? {
                            quote: {
                              ...payload.quote,
                              highlight: original.quote.highlight,
                            },
                          }
                        : {}),
                    }
                  : {}),
            }
          : payload;
      if (!previousNavigation || previousNavigation === navigationKey)
        await keep({ payload: merged, navigationKey });
      return merged;
    };
    const payload = await (job.kind === "quote" ? captureQuote : capturePage)(
      context,
      validate,
    );
    const merged = await validate(payload, context);
    const target = await longPageTarget(context, job.kind);
    return {
      payload: merged,
      navigationKey: await exactUrlDigest(context.navigationKey),
      longTarget: target.longPage
        ? { quote: target.longPage.quote }
        : undefined,
    };
  },
  async upload(paired, projectId, body, job) {
    const current = await connection();
    if (paired.origin !== current?.origin || paired.key !== current?.key)
      throw new Error(
        "The connection changed. Reconnect to the original account.",
      );
    // Picture repair is a distinct server operation, not a new save intent.
    if (body.repairCaptureId)
      return gateway(
        paired.origin,
        "projects/" + encodeURIComponent(projectId) + "/captures",
        body,
        paired.key,
      );
    return saves.submit(
      paired,
      projectId,
      job.projectName,
      body,
      body.kind,
      Boolean(job.longTarget),
      job.id,
    );
  },
  queueStatus(job) {
    return saves.toolbarStatus(job.binding, job.id);
  },
  async forgetQueue(job) {
    await saves.forgetToolbar(job.binding, job.id);
  },
  async longPage(job, tab, progress, { timings, onRestored } = {}) {
    // openPage and the image pipeline use extension worker APIs and
    // OffscreenCanvas; there is no document or second visible window.
    const active = await activeTab(tab.id, false, tab.windowId);
    if ((await exactUrlDigest(active.url)) !== job.urlDigest)
      throw new LongPageStopped("changed");
    await injectContent(tab.id);
    let identity = await sendContent(tab.id, { type: "vera.capture.identity" });
    let navigationKey = identity?.value?.navigationKey;
    if (
      job.allowReload &&
      navigationKey &&
      (await exactUrlDigest(navigationKey)) !== job.navigationKey
    ) {
      // Revalidate the original article/quote on the explicitly reopened page.
      // This does not upload or replace the already accepted quick capture.
      const checked = await this.capture(job, tab, async () => {});
      identity = await sendContent(tab.id, { type: "vera.capture.identity" });
      navigationKey = identity?.value?.navigationKey;
      if (
        !navigationKey ||
        (await exactUrlDigest(navigationKey)) !== checked.navigationKey
      )
        throw new LongPageStopped("changed");
      job.navigationKey = checked.navigationKey;
      delete job.allowReload;
    }
    if (
      !identity?.ok ||
      !navigationKey ||
      (await exactUrlDigest(navigationKey)) !== job.navigationKey
    )
      throw new LongPageStopped("changed");
    const opened = await openPage({
      ...job.longTarget,
      tabId: tab.id,
      windowId: tab.windowId,
      navigationKey,
    });
    let timed = false,
      moved = false;
    try {
      const page = await captureLongPage({
        page: opened.page,
        photograph: (taken) => opened.photograph(taken),
        quote: job.kind === "quote",
        onProgress: progress,
        timings,
        onRestored,
        onTimeLimit: () => {
          timed = true;
        },
        onQuoteMoved: () => {
          moved = true;
        },
      });
      const codes = new Set(page.warnings.map(({ code }) => code));
      const retry =
        timed ||
        moved ||
        [...codes].some(
          (code) =>
            !["page_longer_than_capture", "quote_below_capture"].includes(code),
        );
      const part = PARTS.find(([code]) => codes.has(code));
      return {
        page,
        complete: !retry,
        message: part
          ? part[1] + ". " + part[2] + " Your quick picture is saved."
          : retry
            ? "The whole page wasn’t saved. Your quick picture is saved."
            : "",
      };
    } finally {
      opened.close();
    }
  },
  async uploadLong(_paired, job, page) {
    const paired = await boundToolbarConnection(job.binding);
    return sendPage(
      {
        ...paired,
        projectId: job.projectId,
        captureId: job.id,
        parentIntent: job.parentIntent,
        toolbarId: job.id,
      },
      page,
    );
  },
  async annotate(_paired, job, body) {
    const paired = await boundToolbarConnection(job.binding);
    return gateway(
      paired.origin,
      "projects/" +
        encodeURIComponent(job.projectId) +
        "/captures/" +
        encodeURIComponent(job.receipt.captureId) +
        "/annotation",
      body,
      paired.key,
    );
  },
});

async function toolbarTab(tab) {
  return {
    ...tab,
    urlDigest: await exactUrlDigest(tab.url),
    safeUrl: safePageUrl(tab.url),
  };
}

/** The words highlighted now, as the menu will read them. */
async function highlightedWords(tabId) {
  try {
    const [main] = await chromeApi().scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: () => ({
        selection: window.getSelection()?.toString().trim().slice(0, 500) ?? "",
      }),
    });
    return textField(main?.result?.selection, 500);
  } catch {
    return undefined;
  }
}

/** Save clicked in the menu. Chrome closes the menu, and the note with it, as
 * soon as another tab is chosen. So the save is stored from what the menu
 * already verified, before anything waits for VERA or the page. The worker
 * then checks the account, tab and address, and a failure keeps the note. */
async function acceptMenuSave(kind, message) {
  const connected = await connection();
  if (!connected) throw new Error("Connect the extension to VERA in Settings.");
  const binding = await captureBinding(connected);
  const chosen = (list) => list.find((entry) => entry.id === message.projectId);
  const project =
    chosen(
      await captureProjects({ ...connected, offline: true }).catch(() => []),
    ) ?? chosen(await captureProjects(await captureConnection(connected)));
  if (!project) throw new Error("Choose a project in the VERA menu.");
  const tab = await chromeApi()
    .tabs.get(message.tabId)
    .catch(() => null);
  return acceptSave(
    {
      tab: {
        id: message.tabId,
        windowId: message.windowId ?? tab?.windowId,
        urlDigest: message.urlDigest,
        safeUrl: safePageUrl(message.url ?? "") ?? undefined,
      },
      binding,
      kind,
      projectId: project.id,
      projectName: project.name,
      fields: message,
      annotate: false,
      selection: message.selection,
    },
    connected,
  );
}

/** A shortcut or right-click: saved at once, to the project used last. */
async function beginToolbarSave(kind, tab) {
  const connected = await connection();
  if (!connected) throw new Error("Connect the extension to VERA in Settings.");
  const highlighted =
    kind === "page" ? await highlightedWords(tab.id) : undefined;
  const paired = await captureConnection(connected);
  const binding = await captureBinding(paired);
  const projects = await captureProjects(paired);
  const projectId =
    (await rememberedProject(paired, projects)) ||
    (projects.length === 1 ? projects[0].id : "");
  const project = projects.find((entry) => entry.id === projectId);
  if (!project) throw new Error("Choose a project in the VERA menu.");
  // Fetching projects may have taken time. Never capture the next tab or a
  // newly navigated document under the old shortcut's intent.
  const current = await activeTab(tab.id, true, tab.windowId);
  if (current.url !== tab.url)
    throw new CaptureSafetyError("The capture page changed. Reopen the menu.");
  await boundToolbarConnection(binding);
  return acceptSave(
    {
      tab: await toolbarTab(tab),
      binding,
      kind,
      projectId: project.id,
      projectName: project.name,
      annotate: true,
      highlighted,
    },
    paired,
  );
}

async function acceptSave(save, paired) {
  const id = await toolbarSaves.start(save);
  // From here the save reports its own trouble. Drop the last capture's
  // failure, or every other page's menu keeps showing it.
  rememberStatus({ scope: "global", ok: true, message: "Save accepted." });
  await rememberFailedAction(undefined);
  // The save is already durable. A convenience preference failure must not
  // tell the user that the accepted job failed to start.
  await rememberProject(paired, save.projectId).catch(() => {});
  return id;
}

async function startCapture({
  kind,
  tabId,
  sourceUrl,
  title,
  binding,
  menuSource,
}) {
  const initialMoment = kind === "youtube-moment";
  if (initialMoment) kind = "youtube";
  if (kind === "page" || kind === "pdf") {
    const tab = await activeTab(tabId, true);
    if (await isPdfTab(tab)) {
      const payload = await pdfDraft(tab);
      await openConfirmation(payload, undefined, binding);
      return payload.requestId;
    }
    if (kind === "pdf") throw new Error(PDF_UNAVAILABLE_MESSAGE);
  }
  const context = await captureContext(
    tabId,
    Boolean(menuSource) || kind === "quote" || kind === "page",
    menuSource?.windowId,
    menuSource,
  );
  context.requestId = requestId();
  let payload;
  if (kind === "quote" || kind === "page") await releaseLongPage(context.tabId);
  if (kind === "quote") payload = await captureQuote(context);
  else if (kind === "page") payload = await capturePage(context);
  else if (kind === "still") payload = await captureStill(context, sourceUrl);
  else if (kind === "audio") payload = captureAudio(context, sourceUrl, title);
  else if (kind === "youtube") {
    payload = await captureYouTube(context);
    if (initialMoment) payload.initialMoment = true;
  } else throw new Error("Unknown capture action");
  if (kind === "quote" || kind === "page")
    payload = { ...payload, ...(await longPageTarget(context, kind)) };
  await openConfirmation(
    payload,
    kind === "youtube" && context.youtubeIdentity ? context : undefined,
    binding,
    kind === "quote" || kind === "page" ? context : undefined,
  );
  rememberStatus({
    scope: "global",
    ok: true,
    message: "Capture is waiting for confirmation",
  });
  return payload.requestId;
}

async function actionKindForTab(tab) {
  if (await isPdfTab(tab)) return "pdf";
  if (normalizeYouTubeUrl(tab?.url ?? "")) return "youtube";
  return "quote";
}

async function invokeCapture(kind, tabId, sourceUrl, title, menuSource) {
  const original = await chromeApi()
    .tabs.get(tabId)
    .catch(() => null);
  const binding = await captureBinding(await connection());
  try {
    if (
      isWebSave(kind) &&
      original &&
      supportedPage(original) &&
      !(await isPdfTab(original)) &&
      !normalizeYouTubeUrl(original.url)
    ) {
      const result = await beginToolbarSave(kind, original);
      await rememberFailedAction(undefined);
      return result;
    }
    const result = await startCapture({
      kind,
      tabId,
      sourceUrl,
      title,
      binding,
      menuSource,
    });
    await rememberFailedAction(undefined);
    return result;
  } catch (error) {
    const message = statusError(error);
    await rememberFailedAction(
      original
        ? {
            kind,
            tabId,
            sourceUrl,
            title,
            urlDigest:
              menuSource?.urlDigest ?? (await exactUrlDigest(original.url)),
            binding,
            expiresAt: Date.now() + PENDING_CAPTURE_TTL_MS,
          }
        : undefined,
    );
    rememberStatus({ scope: "global", ok: false, error: message, message });
    try {
      await chromeApi().action.setBadgeText({ text: "!" });
      await chromeApi().action.setBadgeBackgroundColor({ color: "#b42318" });
    } catch {
      // Badge APIs are not available in a few test and restricted-page contexts.
    }
    throw error;
  }
}

function createContextMenus() {
  const menus = [
    {
      id: "vera-log-quote",
      title: "Log quote",
      contexts: ["selection"],
    },
    { id: "vera-save-page", title: "Save page", contexts: ["page"] },
    {
      id: "vera-save-still",
      title: "Save still",
      contexts: ["image"],
    },
    { id: "vera-save-audio", title: "Save audio", contexts: ["link"] },
    {
      id: "vera-send-youtube",
      title: "Save whole video",
      contexts: ["page"],
      documentUrlPatterns: [
        "*://youtube.com/*",
        "*://*.youtube.com/*",
        "*://youtu.be/*",
      ],
    },
  ];
  menus.push({
    id: "vera-save-moment",
    title: "Save this moment",
    contexts: ["page"],
    documentUrlPatterns: [
      "*://youtube.com/*",
      "*://*.youtube.com/*",
      "*://youtu.be/*",
    ],
  });
  chromeApi().contextMenus.removeAll(() => {
    for (const menu of menus) chromeApi().contextMenus.create(menu);
  });
}

chromeApi().runtime.onInstalled.addListener((details) => {
  createContextMenus();
  if (details?.reason === "install") {
    void chromeApi().tabs.create({
      url: chromeApi().runtime.getURL("welcome.html"),
    });
  }
});
chromeApi().runtime.onStartup?.addListener(createContextMenus);
// Badges don't survive a Chrome restart, but an unfinished save does.
chromeApi().runtime.onStartup?.addListener(() => {
  void (async () => {
    const binding = await captureBinding(await connection());
    if (
      (await toolbarSaves.list(binding)).some(
        (job) => job.state === "failed" && !job.dismissed,
      )
    )
      await warnEverywhere();
  })().catch(() => {});
});
chromeApi().tabs.onActivated?.addListener(({ windowId }) => {
  activationEpoch.set(windowId, (activationEpoch.get(windowId) ?? 0) + 1);
});
createContextMenus();

chromeApi().contextMenus.onClicked.addListener((info, tab) => {
  const tabId = tab?.id ?? info.tabId;
  if (tabId === undefined) return;
  const sourceUrl = info.srcUrl ?? info.linkUrl;
  const kind = {
    "vera-log-quote": "quote",
    "vera-save-page": "page",
    "vera-save-still": "still",
    "vera-save-audio": "audio",
    "vera-send-youtube": "youtube",
    "vera-save-moment": "youtube-moment",
  }[info.menuItemId];
  if (!kind) return;
  void invokeCapture(kind, tabId, sourceUrl, tab?.title).catch(() => {});
});

chromeApi().commands.onCommand.addListener((command) => {
  void (async () => {
    const tab = await activeTab(undefined, true);
    if (command === "save-page") await invokeCapture("page", tab.id);
    else if (command === "log-quote") await invokeCapture("quote", tab.id);
  })().catch((error) =>
    rememberStatus({ scope: "global", ok: false, message: statusError(error) }),
  );
});

function confirmationRecord(id, sender, reload = false) {
  const record = pendingKey(id) ? pending.get(id) : undefined;
  const tabId = sender?.tab?.id;
  if (
    !record ||
    Date.now() >= record.expiresAt ||
    sender?.frameId !== 0 ||
    tabId === undefined ||
    (record.confirmTabId !== null && tabId !== record.confirmTabId) ||
    sender.url !== record.expectedUrl
  )
    return undefined;
  // A reload replaces the document, not the confirmation tab. Keep the
  // stricter document binding for YouTube's deferred source sampling.
  const reloaded = reload && record.payload.kind !== "youtube";
  if (record.documentId && sender.documentId !== record.documentId && !reloaded)
    return undefined;
  if (record.confirmTabId === null) record.confirmTabId = tabId;
  if (
    (record.documentId === null || reloaded) &&
    typeof sender.documentId === "string"
  )
    record.documentId = sender.documentId;
  return record;
}

const YOUTUBE_TIME_UNAVAILABLE =
  "Time unavailable. Reopen the capture once the source video can be verified.";

function sameYouTubeIdentity(expected, actual) {
  return Boolean(
    expected &&
    actual &&
    expected.videoId === actual.videoId &&
    expected.navigationKey === actual.navigationKey &&
    (expected.videoKey == null || expected.videoKey === actual.videoKey),
  );
}

const YOUTUBE_AD_PLAYING = "Moment unavailable while an ad is playing.";

/** Only whether an ad plays now, so the save window can say when it ends. */
async function youtubeAdPlaying(requestIdValue, sender) {
  await restoreYouTubeRecord(requestIdValue);
  const context = confirmationRecord(requestIdValue, sender)?.sampleContext;
  if (!context?.documentId) return false;
  try {
    const { value } = await sendContent(
      context.tabId,
      { type: "vera.capture.youtube-ad" },
      context.documentId,
    );
    return value === true;
  } catch {
    return false;
  }
}

async function sampleYouTube(requestIdValue, sender) {
  await restoreYouTubeRecord(requestIdValue);
  const record = confirmationRecord(requestIdValue, sender);
  if (!record || record.payload.kind !== "youtube" || !record.sampleContext)
    return { ok: false, error: YOUTUBE_TIME_UNAVAILABLE };
  void persistYouTubeRecord(record);
  if (record.sampleResult) return record.sampleResult;
  if (!record.documentId || !record.sampleContext.documentId)
    return { ok: false, error: YOUTUBE_TIME_UNAVAILABLE };
  if (record.samplePromise) return record.samplePromise;
  record.samplePromise = (async () => {
    const context = record.sampleContext;
    const ad = { ok: false, adPlaying: true, error: YOUTUBE_AD_PLAYING };
    // Asked first: an ad that starts later also hides the video's identity.
    if (await youtubeAdPlaying(requestIdValue, sender)) return ad;
    try {
      await assertContext(context, true, false);
      const response = await sendContent(
        context.tabId,
        {
          type: "vera.capture.youtube-playhead",
          youtubeIdentity: context.youtubeIdentity,
        },
        context.documentId,
      );
      const sample = response?.value;
      if (sample?.adPlaying) return ad;
      await assertContext(context, true, false);
      const playheadMs =
        typeof sample === "number" ? sample : sample?.playheadMs;
      if (!Number.isSafeInteger(playheadMs) || playheadMs < 0)
        throw new CaptureSafetyError(YOUTUBE_TIME_UNAVAILABLE);
      if (
        context.youtubeIdentity &&
        sample?.identity &&
        !sameYouTubeIdentity(context.youtubeIdentity, sample.identity)
      )
        throw new CaptureSafetyError(
          "The YouTube video changed; timecode is unavailable.",
        );
      return { ok: true, playheadMs };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof CaptureSafetyError
            ? error.message
            : YOUTUBE_TIME_UNAVAILABLE,
      };
    }
  })();
  const result = await record.samplePromise;
  // An ad ends; anything else is final for this window.
  if (result.adPlaying) record.samplePromise = undefined;
  else record.sampleResult = result;
  return result;
}

// A shortcut-saved page and a new quote can share the same menu. Keep the
// fields until the menu closes or chooses the quote, in port message order.
chromeApi().runtime.onConnect?.addListener((port) => {
  if (
    port.name !== "vera.capture.page-draft" ||
    port.sender?.url !== chromeApi().runtime.getURL("popup.html")
  )
    return;

  let draft;
  port.onMessage.addListener((message) => {
    if (message.type === "draft") draft = message;
    if (message.type !== "quote") return;
    draft = undefined;
    void (async () => {
      const tab = { id: message.tabId, urlDigest: message.urlDigest };
      const binding = await captureBinding(await connection());
      const page = await toolbarSaves.owned(message.saveId, tab, binding);
      if (page.kind !== "page" || page.projectId !== message.projectId)
        throw new Error("The saved page changed. Reopen the menu.");
      return acceptMenuSave("quote", message);
    })()
      .then(
        (id) => port.postMessage({ ok: true, requestId: id }),
        (error) => port.postMessage({ ok: false, error: statusError(error) }),
      )
      .catch(() => {}); // The accepted save can outlive the menu.
  });
  port.onDisconnect.addListener(() => {
    if (!draft) return;
    void (async () => {
      const binding = await captureBinding(await connection());
      const tab = { id: draft.tabId, urlDigest: draft.urlDigest };
      await toolbarSaves.annotate(draft.saveId, tab, binding, draft);
    })().catch(() => {});
  });
});

chromeApi().runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return undefined;
  if (message.type === "vera.capture.toolbar-state") {
    if (sender.url !== chromeApi().runtime.getURL("popup.html")) {
      sendResponse({ ok: false });
      return false;
    }
    void toolbarState(message.windowId).then(
      (state) => sendResponse({ ok: true, ...state }),
      () => sendResponse({ ok: false }),
    );
    return true;
  }
  if (message.type === "vera.capture.tab-kind") {
    if (sender.url !== chromeApi().runtime.getURL("popup.html")) {
      sendResponse({ ok: false });
      return false;
    }
    void activeTab(undefined, true)
      .then(isPdfTab)
      .then(
        (pdf) => sendResponse({ ok: true, pdf }),
        () => sendResponse({ ok: false }),
      );
    return true;
  }
  if (message.type === "vera.capture.start") {
    const popupUrl = chromeApi().runtime.getURL("popup.html");
    if (sender.url !== popupUrl) {
      sendResponse({
        ok: false,
        error: "Capture actions must start from the extension toolbar",
      });
      return false;
    }
    const kind = message.kind === "auto" ? null : message.kind;
    if (
      kind !== null &&
      ![
        "quote",
        "page",
        "still",
        "audio",
        "youtube",
        "youtube-moment",
        "pdf",
      ].includes(kind)
    ) {
      sendResponse({ ok: false, error: "Unknown capture action" });
      return false;
    }
    void (async () => {
      const read =
        Number.isInteger(message.tabId) &&
        /^[0-9a-f]{64}$/u.test(message.urlDigest);
      if (isWebSave(kind) && read) return acceptMenuSave(kind, message);
      if (read && (kind === "youtube" || kind === "youtube-moment")) {
        return invokeCapture(kind, message.tabId, undefined, undefined, {
          windowId: message.windowId,
          urlDigest: message.urlDigest,
          title: message.title,
        });
      }
      const tab = await activeTab(undefined, true, message.windowId);
      const selectedKind = kind ?? (await actionKindForTab(tab));
      if (
        isWebSave(selectedKind) &&
        supportedPage(tab) &&
        !(await isPdfTab(tab)) &&
        !normalizeYouTubeUrl(tab.url)
      ) {
        if (!read)
          throw new CaptureSafetyError(
            "The capture page changed. Reopen the menu.",
          );
        return acceptMenuSave(selectedKind, message);
      }
      return invokeCapture(selectedKind, tab.id, undefined, tab.title);
    })().then(
      (value) => sendResponse({ ok: true, requestId: value }),
      (error) => sendResponse({ ok: false, error: statusError(error) }),
    );
    return true;
  }
  if (message.type === "vera.capture.recoverable") {
    if (
      !["popup.html", "options.html"].some(
        (file) =>
          sender.url?.split("?")[0] === chromeApi().runtime.getURL(file),
      )
    ) {
      sendResponse({ ok: false });
      return false;
    }
    void (async () => {
      const binding = await captureBinding(await connection());
      await toolbarSaves.refreshQueued();
      return { ok: true, saves: await toolbarSaves.list(binding) };
    })().then(sendResponse, (error) =>
      sendResponse({ ok: false, error: statusError(error) }),
    );
    return true;
  }
  if (message.type === "vera.capture.remove") {
    if (
      sender.url?.split("?")[0] !== chromeApi().runtime.getURL("options.html")
    ) {
      sendResponse({ ok: false });
      return false;
    }
    void (async () => {
      await toolbarSaves.remove(
        message.saveId,
        await captureBinding(await connection()),
      );
      return { ok: true };
    })().then(sendResponse, (error) =>
      sendResponse({ ok: false, error: statusError(error) }),
    );
    return true;
  }
  if (message.type === "vera.capture.dismiss") {
    if (sender.url !== chromeApi().runtime.getURL("popup.html")) {
      sendResponse({ ok: false });
      return false;
    }
    void (async () => {
      const tab = await activeTab(undefined, true, message.windowId);
      await toolbarSaves.dismiss(
        message.saveId,
        await toolbarTab(tab),
        await captureBinding(await connection()),
      );
      return { ok: true };
    })().then(sendResponse, (error) =>
      sendResponse({ ok: false, error: statusError(error) }),
    );
    return true;
  }
  if (message.type === "vera.capture.retry") {
    const popup = sender.url === chromeApi().runtime.getURL("popup.html");
    const settings =
      sender.url?.split("?")[0] === chromeApi().runtime.getURL("options.html");
    if (!popup && !(settings && message.saveId && message.detached === true)) {
      sendResponse({ ok: false });
      return false;
    }
    void (async () => {
      if (message.saveId) {
        const tab =
          message.detached === true
            ? null
            : await activeTab(undefined, true, message.windowId);
        return toolbarSaves.retry(
          message.saveId,
          tab ? await toolbarTab(tab) : null,
          await captureBinding(await connection()),
          message.keepPart === true,
        );
      }
      const action = await lastFailedAction();
      if (!action) throw new Error("Return to the source and save again.");
      const currentBinding = await captureBinding(await connection());
      if (action.binding?.keyScope !== currentBinding?.keyScope)
        throw new Error(
          "The capture connection changed. Save again from the source.",
        );
      const current = await activeTab(action.tabId, true, message.windowId);
      if ((await exactUrlDigest(current.url)) !== action.urlDigest)
        throw new Error(
          "The capture page changed. Save again from the source.",
        );
      return invokeCapture(
        action.kind,
        action.tabId,
        action.sourceUrl,
        action.title,
      );
    })().then(
      (value) => sendResponse({ ok: true, requestId: value }),
      (error) => sendResponse({ ok: false, error: statusError(error) }),
    );
    return true;
  }
  if (message.type === "vera.capture.annotation") {
    if (sender.url !== chromeApi().runtime.getURL("popup.html")) {
      sendResponse({ ok: false });
      return false;
    }
    void (async () => {
      const tab = await activeTab(undefined, true, message.windowId);
      await toolbarSaves.annotate(
        message.saveId,
        await toolbarTab(tab),
        await captureBinding(await connection()),
        message,
      );
      return { ok: true };
    })().then(sendResponse, (error) =>
      sendResponse({
        ok: false,
        error: error.status ? error.message : statusError(error),
      }),
    );
    return true;
  }
  if (message.type === "vera.capture.status") {
    if (sender.url !== chromeApi().runtime.getURL("popup.html")) {
      sendResponse({ ok: false });
      return false;
    }
    void chromeApi().action?.setBadgeText?.({ text: "" });
    void (async () => {
      const action = await lastFailedAction();
      let stored;
      try {
        stored = await chromeApi().storage?.local?.get?.("veraCaptureStatus");
      } catch {
        // The in-memory status still works.
      }
      sendResponse({
        ok: true,
        status: stored?.veraCaptureStatus ?? statuses.get("global") ?? null,
        retryable: Boolean(action),
      });
    })();
    return true;
  }
  if (message.type === "vera.capture.youtube-playhead") {
    void sampleYouTube(message.requestId, sender).then(sendResponse);
    return true;
  }
  if (message.type === "vera.capture.youtube-ad") {
    void youtubeAdPlaying(message.requestId, sender).then((adPlaying) =>
      sendResponse({ adPlaying }),
    );
    return true;
  }
  if (message.type === "vera.capture.repair-pictures") {
    const record = confirmationRecord(message.requestId, sender);
    if (!record?.repairContext || record.repairing) {
      sendResponse({
        ok: false,
        error: "The original capture is no longer available.",
      });
      return false;
    }
    record.repairing = true;
    void (async () => {
      const original = record.repairContext;
      const active = (
        await chromeApi().tabs.query({
          active: true,
          windowId: original.windowId,
        })
      )[0];
      if (
        active?.id !== original.tabId ||
        !sameSourceUrl(original.url, active.url ?? "")
      )
        throw new Error("Return to the original page and try again.");
      const identity = await sendContent(original.tabId, {
        type: "vera.capture.identity",
      });
      if (identity.value.navigationKey !== original.navigationKey)
        throw new Error("The original page changed. Its saved text is kept.");
      await releaseLongPage(original.tabId);
      // The explicit retry may bring the original browser window forward, but
      // never activates another tab or navigates it.
      await chromeApi().windows.update(original.windowId, { focused: true });
      const context = await captureContext(original.tabId, true);
      context.requestId = requestId();
      const payload =
        record.payload.kind === "quote"
          ? await captureQuote(context)
          : await capturePage(context);
      if (
        context.navigationKey !== original.navigationKey ||
        payload.url !== record.payload.url ||
        (payload.kind === "quote" &&
          payload.quote.text !== record.payload.quote.text)
      )
        throw new Error(
          "The original page or selected passage changed. Its saved text is kept.",
        );
      return { ok: true, payload };
    })()
      .then(sendResponse, (error) =>
        sendResponse({ ok: false, error: statusError(error) }),
      )
      .finally(() => {
        record.repairing = false;
      });
    return true;
  }
  if (message.type === "vera.capture.keepalive") {
    sendResponse(Boolean(confirmationRecord(message.requestId, sender)));
    return false;
  }
  if (message.type === "vera.capture.discard") {
    void (async () => {
      const id = message.requestId;
      await restoreYouTubeRecord(id);
      const record = confirmationRecord(id, sender);
      if (!record) return sendResponse(false);
      clearTimeout(record.timer);
      pending.delete(id);
      if (record.sampleContext) await forgetYouTubeRecord(id);
      sendResponse(true);
    })();
    return true;
  }
  if (message.type !== "vera.capture.read") return undefined;

  const id = message.requestId;
  void (async () => {
    await restoreYouTubeRecord(id);
    const record = confirmationRecord(id, sender, true);
    if (!record) {
      sendResponse(null);
      return;
    }
    if (record.sampleContext) void persistYouTubeRecord(record);
    sendResponse({
      ...record.payload,
      ...(record.binding && { captureBinding: record.binding }),
    });
  })();
  return true;
});

// Whatever a save window was still holding when Chrome or VERA last stopped.
chromeApi().runtime.onStartup?.addListener(() => {
  void sendHeldPages().catch(() => {});
});
chromeApi().runtime.onInstalled?.addListener(() => {
  void sendHeldPages().catch(() => {});
});

chromeApi().tabs.onRemoved?.addListener((tabId) => {
  void sendHeldPages(tabId).catch(() => {});
  for (const [id, record] of pending) {
    if (record.confirmTabId === tabId) {
      clearTimeout(record.timer);
      pending.delete(id);
      void forgetYouTubeRecord(id);
    }
  }
});

// Alarms are recreated at startup and whenever the worker wakes (Chrome may
// clear them on restart). Reconnection also wakes the queue from Settings.
if (chromeApi().alarms) {
  const retry = () => {
    void ensureRetryAlarm().catch(() => {});
    void retryPendingSaves()
      .then(() => toolbarSaves.refreshQueued())
      .catch(() => {});
  };
  chromeApi().alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === retryAlarm) retry();
  });
  chromeApi().runtime.onStartup?.addListener(retry);
  chromeApi().runtime.onInstalled?.addListener(retry);
  void ensureRetryAlarm().catch(() => {});
}
