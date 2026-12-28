import {
  connection,
  gateway,
  isTemporary,
  verifiedConnection,
} from "../connect.js";

// An extension-origin IndexedDB database survives windows, service workers and
// browser restarts. Unlike storage.local's 10 MB limit it can hold full stills.
// Never store the installation key alongside a pending save.
const DATABASE = "vera.pending-saves";
const STORE = "saves";
export const retryAlarm = "vera.pending-saves";

function answer(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction(mode, run) {
  const request = indexedDB.open(DATABASE, 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore(STORE, { keyPath: "id" });
  const db = await answer(request);
  try {
    const tx = db.transaction(STORE, mode);
    const committed = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
    const [result] = await Promise.all([
      answer(run(tx.objectStore(STORE))),
      committed,
    ]);
    return result;
  } finally {
    db.close();
  }
}

const durableStore = {
  all: () => transaction("readonly", (s) => s.getAll()),
  put: (entry) => transaction("readwrite", (s) => s.put(entry)),
  remove: (id) => transaction("readwrite", (s) => s.delete(id)),
  putMany: (entries) =>
    transaction("readwrite", (s) => {
      let last;
      for (const entry of entries) last = s.put(entry);
      return last;
    }),
};

// The same lock covers foreground submission, periodic replay and Settings
// reassignment across all extension contexts. Server retry IDs additionally
// cover a crash after the remote commit but before local removal.
const withLock = (run) => navigator.locks.request(DATABASE, run);
const belongsTo = (entry, paired) =>
  Boolean(
    paired?.accountId &&
    paired.accountId === entry.accountId &&
    paired.origin === entry.origin,
  );

function capturePath(entry) {
  const base = "projects/" + encodeURIComponent(entry.projectId);
  if (entry.wholePage)
    return (
      base +
      "/captures/" +
      encodeURIComponent(entry.body.captureId) +
      "/saved-page"
    );
  return base + (entry.kind === "pdf" ? "/pdf" : "/captures");
}

function parentIntent(entry) {
  return {
    body: entry.body,
    savedAt: entry.savedAt,
    projectName: entry.projectName,
  };
}

function requestBody(entry) {
  const body = entry.wholePage ? entry.body.page : entry.body;
  return {
    ...body,
    offlineSave: { accountId: entry.accountId, savedAt: entry.savedAt },
  };
}

function withoutPictures(entry) {
  if (entry.wholePage) {
    const { strips, ...page } = entry.body.page;
    const parent = entry.parentIntent;
    const reducedParent =
      parent && withoutPictures({ kind: parent.body.kind, body: parent.body });
    if (!strips?.length && !reducedParent) return null;
    return {
      ...entry,
      ...(reducedParent && {
        parentIntent: { ...parent, body: reducedParent.body },
      }),
      body: { ...entry.body, page },
      picturesDropped: true,
      problem: "picture",
    };
  }
  if (entry.kind === "still" && entry.body.data) {
    const { data, ...body } = entry.body;
    return { ...entry, body, picturesDropped: true, problem: "picture" };
  }
  if (!["page", "quote"].includes(entry.kind)) return null;
  const { top, passage, ...body } = entry.body;
  if (!top && !passage) return null;
  if (body.quote) {
    const { highlight, ...quote } = body.quote;
    body.quote = quote;
  }
  return { ...entry, body, picturesDropped: true };
}

// Dependency injection lets focused tests model storage failure, lost responses,
// a worker restart, and account changes without relying on a live server.
export function pendingSaves({
  store = durableStore,
  lock = withLock,
  current = connection,
  verify = verifiedConnection,
  send = gateway,
  now = () => new Date().toISOString(),
} = {}) {
  async function keep(entry) {
    try {
      await store.put(entry);
      return entry;
    } catch (error) {
      // Only an uncommitted queue entry may be reduced. Never change the bytes
      // (and hence the fingerprint) of an already attempted request.
      const reduced =
        error?.name === "QuotaExceededError" && withoutPictures(entry);
      if (!reduced) throw error;
      await store.put(reduced);
      return reduced;
    }
  }

  async function deliver(entry, paired, foreground = false) {
    if (!belongsTo(entry, paired))
      return { queued: true, problem: "connection" };
    if (entry.problem && !["connection"].includes(entry.problem))
      return { queued: true, problem: entry.problem };
    let receipt;
    try {
      receipt = await send(
        paired.origin,
        capturePath(entry),
        requestBody(entry),
        paired.key,
      );
    } catch (error) {
      if (isTemporary(error))
        return { queued: true, captureId: entry.body.requestId };
      const problem =
        error.status === 401
          ? "connection"
          : [403, 404].includes(error.status)
            ? "project"
            : "review";
      // In the live form, preserve the existing editable conflict and
      // validation handling. A delayed refusal must never discard a save.
      if (
        foreground &&
        (problem === "review" || (foreground === true && problem === "project"))
      ) {
        await store.remove(entry.id);
        if (error.status === 404) error.status = 403;
        throw error;
      }
      await store.put({ ...entry, problem });
      return { queued: true, problem, captureId: entry.body.requestId };
    }
    // A failed local delete after a committed write must retain the same key.
    await store.remove(entry.id).catch(() => {});
    return entry.picturesDropped
      ? { ...receipt, missingPictures: [] }
      : receipt;
  }

  async function submit(
    paired,
    projectId,
    projectName,
    body,
    kind = body.kind,
    retainParent = false,
  ) {
    if (!paired?.accountId) throw new Error("Connect to VERA before saving.");
    return lock(async () => {
      const id =
        paired.origin +
        ":" +
        paired.accountId +
        ":" +
        projectId +
        ":" +
        body.requestId;
      const existing = (await store.all()).find((entry) => entry.id === id);
      const entry =
        existing ??
        (await keep({
          id,
          origin: paired.origin,
          accountId: paired.accountId,
          projectId,
          projectName,
          kind,
          body,
          savedAt: now(),
        }));
      // A later whole-page save may outlive the quick capture's receipt.
      // Return only the original local intent (never the connection key).
      const finish = (receipt) =>
        retainParent && ["page", "quote"].includes(entry.kind)
          ? { ...receipt, parentIntent: parentIntent(entry) }
          : receipt;
      // Re-read the pairing rather than using an old window's credential.
      const latest = await current();
      if (latest?.origin !== paired.origin || latest?.key !== paired.key)
        return finish({
          queued: true,
          problem: "connection",
          captureId: body.requestId,
        });
      if (paired.expired) {
        await store.put({ ...entry, problem: "connection" });
        return finish({
          queued: true,
          problem: "connection",
          captureId: body.requestId,
        });
      }
      if (entry.problem === "picture")
        return finish({
          queued: true,
          problem: "picture",
          captureId: body.requestId,
        });
      if (paired.offline)
        return finish({ queued: true, captureId: body.requestId });
      return finish(await deliver(entry, paired, true));
    });
  }

  async function replay() {
    return lock(async () => {
      const entries = await store.all();
      if (!entries.length) return;
      const paired = await current();
      if (!paired) return;
      let verified;
      try {
        verified = await verify(paired);
      } catch (error) {
        if (error.status === 401)
          for (const entry of entries)
            if (
              entry.origin === paired.origin &&
              entry.accountId === paired.accountId &&
              !entry.problem
            )
              await store.put({ ...entry, problem: "connection" });
        return;
      }
      // The oldest intent goes first; an earlier capture may be the parent
      // of a later whole-page upload.
      const pending = entries.sort(
        (a, b) =>
          a.savedAt.localeCompare(b.savedAt) ||
          Number(Boolean(a.wholePage)) - Number(Boolean(b.wholePage)),
      );
      for (const entry of pending) {
        if (!belongsTo(entry, verified)) continue;
        const latest = await current();
        if (latest?.origin !== verified.origin || latest?.key !== verified.key)
          return;
        if (
          entry.wholePage &&
          pending.some(
            (parent) =>
              !parent.wholePage &&
              parent.projectId === entry.projectId &&
              parent.accountId === entry.accountId &&
              parent.body.requestId === entry.body.captureId &&
              parent.origin === entry.origin &&
              // Re-read below after the parent attempt; a retained parent is not ready.
              parent.id !== entry.id,
          )
        ) {
          const remaining = await store.all();
          if (
            remaining.some(
              (parent) =>
                !parent.wholePage &&
                parent.projectId === entry.projectId &&
                parent.accountId === entry.accountId &&
                parent.body.requestId === entry.body.captureId &&
                parent.origin === entry.origin,
            )
          )
            continue;
        }
        await deliver(entry, verified);
      }
    });
  }

  async function move(id, projectId, projectName) {
    return lock(async () => {
      const paired = await verify(await current());
      const entries = await store.all();
      const entry = entries.find((value) => value.id === id);
      if (
        !entry ||
        !belongsTo(entry, paired) ||
        entry.problem !== "project" ||
        projectId === entry.projectId ||
        (entry.wholePage && !entry.parentIntent)
      )
        throw new Error(
          "Connect to the original account and choose another project.",
        );
      if (entry.wholePage) {
        // The original quick capture may already have its receipt. Recreate
        // its intent only in the explicitly selected project, atomically with
        // the retained attachment. Both retain their original time and key.
        const { body, savedAt } = entry.parentIntent;
        const parent = {
          id: entry.id + ":parent",
          origin: entry.origin,
          accountId: entry.accountId,
          projectId,
          projectName,
          kind: body.kind,
          body,
          savedAt,
        };
        const child = {
          ...entry,
          projectId,
          projectName,
          problem: undefined,
          body: { ...entry.body, captureId: body.requestId },
        };
        await store.putMany([parent, child]);
        return deliver(parent, paired);
      }
      // The explicit destination change is a different intent. Preserve the
      // original request ID and timestamp; server idempotency is project scoped.
      const moved = { ...entry, projectId, projectName, problem: undefined };
      const children = entries
        .filter(
          (child) =>
            child.wholePage &&
            child.origin === entry.origin &&
            child.accountId === entry.accountId &&
            child.projectId === entry.projectId &&
            child.body.captureId === entry.body.requestId,
        )
        .map((child) => ({
          ...child,
          projectId,
          projectName,
          problem: child.problem === "picture" ? "picture" : undefined,
        }));
      // Both payloads move together or neither does.
      await store.putMany([moved, ...children]);
      return deliver(moved, paired);
    });
  }

  async function submitWholePage(
    paired,
    projectId,
    captureId,
    page,
    foreground = true,
  ) {
    if (!paired?.accountId) throw new Error("Connect to the original account.");
    return lock(async () => {
      const id =
        paired.origin +
        ":" +
        paired.accountId +
        ":" +
        projectId +
        ":" +
        captureId +
        ":whole";
      const entries = await store.all();
      const parent = entries.find(
        (value) =>
          !value.wholePage &&
          value.origin === paired.origin &&
          value.accountId === paired.accountId &&
          value.projectId === projectId &&
          value.body.requestId === captureId,
      );
      const intent = paired.parentIntent ?? (parent && parentIntent(parent));
      const entry =
        entries.find((value) => value.id === id) ??
        (await keep({
          id,
          origin: paired.origin,
          accountId: paired.accountId,
          projectId,
          kind: "page",
          wholePage: true,
          ...(intent && {
            parentIntent: intent,
            projectName: intent.projectName,
          }),
          body: { captureId, page },
          savedAt: now(),
        }));
      if (entry.problem === "picture")
        return { queued: true, problem: "picture" };
      if (
        entries.some(
          (parent) =>
            !parent.wholePage &&
            parent.origin === entry.origin &&
            parent.accountId === entry.accountId &&
            parent.projectId === entry.projectId &&
            parent.body.requestId === entry.body.captureId,
        )
      )
        return { queued: true };
      const latest = await current();
      if (
        latest?.origin !== paired.origin ||
        latest?.key !== paired.key ||
        paired.offline
      )
        return { queued: true };
      return deliver(entry, paired, foreground ? "whole-page" : false);
    });
  }

  return { submit, replay, move, submitWholePage, list: () => store.all() };
}

export const saves = pendingSaves();

export async function retryPendingSaves() {
  // Chrome may suspend a worker waiting for a network response. Keep it alive
  // for this bounded sequence, not between alarms.
  const awake = setInterval(
    () => void chrome.runtime.getPlatformInfo(),
    20_000,
  );
  try {
    await saves.replay();
  } finally {
    clearInterval(awake);
  }
}

export async function ensureRetryAlarm() {
  if (!chrome.alarms) return;
  if (!(await chrome.alarms.get(retryAlarm)))
    await chrome.alarms.create(retryAlarm, { periodInMinutes: 1 });
}
