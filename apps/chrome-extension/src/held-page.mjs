import { connection, gateway, captureConnection } from "../connect.js";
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
    hold: ({ origin, projectId, captureId, accountId }, page) =>
      quietly((db, tabId) =>
        change(db, (pages) =>
          pages.put({
            captureId,
            projectId,
            origin,
            accountId,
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
  { send, pause = (ms) => new Promise((done) => setTimeout(done, ms)) } = {},
) {
  const { origin, key, projectId, captureId } = paired;
  if (!send && paired.accountId)
    return saves.submitWholePage(
      paired,
      projectId,
      captureId,
      page,
      foreground,
    );
  send ??= gateway;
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
  const current = await connection();
  // Legacy held pages do not have a proven account identity. Never transmit
  // them using a different installation's key.
  if (!held.accountId || !current || current.origin !== held.origin) return;
  try {
    const paired = await captureConnection(current);
    if (paired.accountId !== held.accountId) return;
    await sendPage(
      { ...paired, projectId: held.projectId, captureId: held.captureId },
      held.page,
      { foreground: false },
    );
    await change(db, (pages) => pages.delete(id));
  } catch {
    // The durable held payload is still available at the next startup.
  }
}
