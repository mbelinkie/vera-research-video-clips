import { connection, captureConnection } from "../connect.js";
import { saves } from "./offline-saves.mjs";

// VERA keeps the first whole page it is sent for a save, and can't replace it.
// So part of one is held here while Try again is still possible. The save
// window sends it, or a better one. If the window closes first, however that
// happens, the service worker sends what is held.
const PAGES = "pages";

const answer = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

function openPages() {
  const request = indexedDB.open("vera.held-pages", 1);
  request.onupgradeneeded = () =>
    request.result
      .createObjectStore(PAGES, { keyPath: "captureId" })
      .createIndex("tabId", "tabId");
  return answer(request);
}

function change(db, run) {
  const transaction = db.transaction(PAGES, "readwrite");
  const done = answer(run(transaction.objectStore(PAGES)));
  // Without this, a window that closes now would undo the change.
  transaction.commit();
  return done;
}

/** What the save window holds. If Chrome can't store it, saving goes on. */
export function holder() {
  // Both are ready long before there is a page to hold.
  const ready = Promise.all([openPages(), chrome.tabs.getCurrent()]);
  ready.catch(() => {});
  const quietly = (run) =>
    ready.then(([db, tab]) => run(db, tab.id)).catch(() => {});
  return {
    hold: ({ origin, projectId, captureId, accountId, parentIntent }, page) =>
      quietly((db, tabId) =>
        change(db, (pages) =>
          pages.put({
            captureId,
            projectId,
            origin,
            accountId,
            parentIntent,
            tabId,
            page,
            heldAt: Date.now(),
          }),
        ),
      ),
    drop: ({ captureId }) =>
      quietly((db) => change(db, (pages) => pages.delete(captureId))),
  };
}

/** VERA answered, and sending the same page again can't change its answer. */
export const isRefused = (error) =>
  [400, 403, 404, 409, 413, 422].includes(error?.status);

export async function sendPage(
  paired,
  page,
  {
    send,
    pause = (ms) => new Promise((done) => setTimeout(done, ms)),
    foreground = true,
  } = {},
) {
  const { origin, key, projectId, captureId } = paired;
  if (!send)
    return saves.submitWholePage(
      paired,
      projectId,
      captureId,
      page,
      foreground,
    );
  const path = `projects/${encodeURIComponent(projectId)}/captures/${encodeURIComponent(captureId)}/saved-page`;
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(origin, path, page, key);
    } catch (error) {
      // Another page of theirs is still being stored.
      if (error?.status !== 429 || attempt >= 4) throw error;
      await pause(5_000);
    }
  }
}

const sending = new Set();

/**
 * For the service worker: sends what a closed save window held. Without a
 * tab, sends everything left from before Chrome or the extension restarted.
 */
export async function sendHeldPages(tabId) {
  const db = await openPages();
  // Chrome stops a worker that waits 30 seconds for an answer.
  const awake = setInterval(
    () => void chrome.runtime.getPlatformInfo(),
    20_000,
  );
  try {
    const pages = db.transaction(PAGES).objectStore(PAGES);
    const ids = await answer(
      tabId === undefined
        ? pages.getAllKeys()
        : pages.index("tabId").getAllKeys(tabId),
    );
    for (const id of ids) {
      if (sending.has(id)) continue;
      sending.add(id);
      try {
        await sendHeldPage(db, id);
      } finally {
        sending.delete(id);
      }
    }
  } finally {
    clearInterval(awake);
    db.close();
  }
}

async function sendHeldPage(db, id) {
  const held = await answer(db.transaction(PAGES).objectStore(PAGES).get(id));
  if (!held) return;
  // A closed window has confirmed the original account. Transfer the payload
  // even if the current connection is absent or belongs to someone else. The
  // queue can list it and replay it after that original account reconnects.
  if (!held.accountId) return;
  const original = {
    origin: held.origin,
    accountId: held.accountId,
    offline: true,
  };
  let paired = original;
  try {
    const current = await connection();
    if (current?.origin === held.origin) {
      const verified = await captureConnection(current);
      if (verified.accountId === held.accountId) paired = verified;
    }
  } catch {
    // Local retention does not require network admission.
  }
  try {
    await sendPage(
      {
        ...paired,
        projectId: held.projectId,
        captureId: held.captureId,
        parentIntent: held.parentIntent,
      },
      held.page,
      { foreground: false },
    );
    await change(db, (pages) => pages.delete(id));
  } catch {
    // The durable held payload is still available at the next startup.
  }
}
