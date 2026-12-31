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

async function transaction(mode, run, database = DATABASE) {
  const request = indexedDB.open(database, 1);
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

// Only direct toolbar jobs need a durable delivery receipt after the queue
// removes the payload. Keep it separately so Settings lists only unsent work.
const receiptDB = "vera.toolbar-delivery";
const durableReceipts = {
  get: (id) => transaction("readonly", (s) => s.get(id), receiptDB),
  put: (entry) => transaction("readwrite", (s) => s.put(entry), receiptDB),
  remove: (id) => transaction("readwrite", (s) => s.delete(id), receiptDB),
};
const receiptKey = (binding, id, whole = false) =>
  JSON.stringify([binding.origin, binding.accountId, id, whole]);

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

// VERA answers 422 when it couldn't look up a video, or fetch a file, just now.
// That often passes by itself, so a waiting save is tried again: after two
// minutes at first, then less and less often, at least once an hour.
function lookupRetry(entry, now) {
  const lookups = (entry.lookups ?? 0) + 1;
  const minutes = Math.min(60, 2 ** lookups);
  return {
    lookups,
    retryAt: new Date(Date.parse(now) + minutes * 60_000).toISOString(),
  };
}

// A Why's version belongs to one project. Sent to another, it could never
// match. The server still refuses to replace a Why that is already there.
function bodyForProject(body) {
  if (!body.youtubeDetails?.expectedReasonVersion) return body;
  return {
    ...body,
    youtubeDetails: { ...body.youtubeDetails, expectedReasonVersion: 0 },
  };
}

// Dependency injection lets focused tests model storage failure, lost responses,
// a worker restart, and account changes without relying on a live server.
export function pendingSaves({
  store = durableStore,
  receipts = durableReceipts,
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
        !entry.toolbarId &&
        error?.name === "QuotaExceededError" &&
        withoutPictures(entry);
      if (!reduced) throw error;
      await store.put(reduced);
      return reduced;
    }
  }

  async function deliver(entry, paired, foreground = false) {
    if (!belongsTo(entry, paired))
      return { queued: true, problem: "connection" };
    const lookAgain =
      entry.problem === "review" && entry.retryAt && entry.retryAt <= now();
    if (entry.problem && entry.problem !== "connection" && !lookAgain)
      return { queued: true, problem: entry.problem };
    const id =
      entry.toolbarId &&
      receiptKey(entry, entry.toolbarId, Boolean(entry.wholePage));
    const confirmed = id && (await receipts.get(id));
    // A crash after storing the receipt but before deleting the queue entry
    // cannot cause a second delivery. A reassigned intent has a new project.
    if (confirmed && confirmed.projectId === entry.projectId) {
      await store.remove(entry.id).catch(() => {});
      return confirmed.receipt;
    }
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
            : error.slowSite
              ? "site"
              : "review";
      // In the live form, preserve the existing editable conflict and
      // validation handling. A delayed refusal must never discard a save.
      if (
        foreground &&
        (["review", "site"].includes(problem) ||
          (foreground === true && problem === "project"))
      ) {
        await store.remove(entry.id);
        if (error.status === 404) error.status = 403;
        throw error;
      }
      const { lookups, retryAt, ...kept } = entry;
      await store.put({
        ...kept,
        problem,
        ...(error.status === 422 && lookupRetry(entry, now())),
      });
      return { queued: true, problem, captureId: entry.body.requestId };
    }
    const result = entry.picturesDropped
      ? { ...receipt, missingPictures: [] }
      : receipt;
    if (id) {
      if (
        !entry.wholePage &&
        (result?.captureId !== entry.body.requestId || !result.sourceId)
      ) {
        await store.put({ ...entry, problem: "review" });
        return { queued: true, problem: "review" };
      }
      await receipts.put({
        id,
        projectId: entry.projectId,
        projectName: entry.projectName,
        receipt: result,
        ...(!entry.wholePage && { parentIntent: parentIntent(entry) }),
      });
    }
    // A failed local delete after a committed write must retain the same key.
    await store.remove(entry.id).catch(() => {});
    return result;
  }

  async function submit(
    paired,
    projectId,
    projectName,
    body,
    kind = body.kind,
    retainParent = false,
    toolbarId,
  ) {
    if (!paired?.accountId) throw new Error("Connect to VERA before saving.");
    const id =
      paired.origin +
      ":" +
      paired.accountId +
      ":" +
      projectId +
      ":" +
      body.requestId;
    if (toolbarId) {
      // The worker owns a durable draft before calling this. Serialize lookup,
      // admission and replay so a completed/moved request is not recreated.
      return lock(async () => {
        const entries = await store.all();
        const existing = entries.find(
          (entry) =>
            entry.toolbarId === toolbarId &&
            !entry.wholePage &&
            belongsTo(entry, paired),
        );
        const confirmed = await receipts.get(receiptKey(paired, toolbarId));
        if (!existing && confirmed)
          return {
            ...confirmed.receipt,
            parentIntent: confirmed.parentIntent,
            projectId: confirmed.projectId,
            projectName: confirmed.projectName,
          };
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
            toolbarId,
          }));
        const latest = await current();
        let result;
        if (
          latest?.origin !== paired.origin ||
          latest?.key !== paired.key ||
          paired.expired
        ) {
          await store.put({ ...entry, problem: "connection" });
          result = { queued: true, problem: "connection" };
        } else if (paired.offline)
          result = { queued: true, problem: entry.problem };
        // A refusal goes back to the toolbar's own durable job, which says why
        // and offers Try again. A closed project waits here for another one.
        else result = await deliver(entry, paired, "toolbar");
        return {
          ...result,
          parentIntent: parentIntent(entry),
          projectId: entry.projectId,
          projectName: entry.projectName,
        };
      });
    }
    const stored = async () =>
      (await store.all()).find((entry) => entry.id === id);
    // Kept before waiting for the lock: older saves may still be on their way,
    // and this window can close before its turn.
    const kept =
      (await stored()) ??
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
    return lock(async () => {
      // The background may have sent it meanwhile. Sending the same request
      // again then only returns its receipt.
      const entry = (await stored()) ?? kept;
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
          ...(entry.toolbarId && { toolbarId: entry.toolbarId }),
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
      const moved = {
        ...entry,
        projectId,
        projectName,
        problem: undefined,
        body: bodyForProject(entry.body),
      };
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

  // A file whose website was too slow is only sent again when someone asks.
  const waitingOnSite = async (id) => {
    const entry = (await store.all()).find((value) => value.id === id);
    if (entry && entry.problem !== "site")
      throw new Error("This save changed. Look at it again.");
    return entry;
  };

  async function retry(id) {
    return lock(async () => {
      const paired = await verify(await current());
      const entry = await waitingOnSite(id);
      if (!entry) return;
      if (!belongsTo(entry, paired))
        throw new Error("Connect to the original account to try again.");
      // An ordinary waiting save again: sent by itself if VERA goes away now,
      // and stopped again if the website is still too slow.
      const { problem, ...again } = entry;
      await store.put(again);
      return deliver(again, paired);
    });
  }

  async function discard(id) {
    return lock(async () => {
      if (await waitingOnSite(id)) await store.remove(id);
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
      const entries = await store.all();
      let confirmedParent;
      if (paired.toolbarId) {
        const existing = entries.find(
          (value) =>
            value.toolbarId === paired.toolbarId &&
            value.wholePage &&
            belongsTo(value, paired),
        );
        const confirmed = await receipts.get(
          receiptKey(paired, paired.toolbarId, true),
        );
        if (existing) return { queued: true, problem: existing.problem };
        if (confirmed) return confirmed.receipt;
        const queuedParent = entries.find(
          (value) =>
            value.toolbarId === paired.toolbarId &&
            !value.wholePage &&
            belongsTo(value, paired),
        );
        confirmedParent = await receipts.get(
          receiptKey(paired, paired.toolbarId),
        );
        projectId =
          queuedParent?.projectId ?? confirmedParent?.projectId ?? projectId;
      }
      const id =
        paired.origin +
        ":" +
        paired.accountId +
        ":" +
        projectId +
        ":" +
        captureId +
        ":whole";
      const parent = entries.find(
        (value) =>
          !value.wholePage &&
          value.origin === paired.origin &&
          value.accountId === paired.accountId &&
          value.projectId === projectId &&
          value.body.requestId === captureId,
      );
      const intent =
        (parent && parentIntent(parent)) ??
        confirmedParent?.parentIntent ??
        paired.parentIntent;
      const entry =
        entries.find((value) => value.id === id) ??
        (await keep({
          id,
          origin: paired.origin,
          accountId: paired.accountId,
          projectId,
          kind: "page",
          wholePage: true,
          ...(paired.toolbarId && { toolbarId: paired.toolbarId }),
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

  async function toolbarStatus(binding, id) {
    if (!binding?.accountId) return null;
    return lock(async () => {
      const entries = (await store.all()).filter(
        (entry) => entry.toolbarId === id && belongsTo(entry, binding),
      );
      const quick = entries.find((entry) => !entry.wholePage);
      const whole = entries.find((entry) => entry.wholePage);
      const quickReceipt = await receipts.get(receiptKey(binding, id));
      const wholeReceipt = await receipts.get(receiptKey(binding, id, true));
      const project = whole ?? quick ?? wholeReceipt ?? quickReceipt;
      if (!project) return null;
      return {
        projectId: project.projectId,
        projectName: project.projectName,
        quick: quick
          ? { queued: true, problem: quick.problem }
          : quickReceipt?.projectId === project.projectId
            ? quickReceipt
            : null,
        whole: whole
          ? { queued: true, problem: whole.problem }
          : wholeReceipt?.projectId === project.projectId
            ? wholeReceipt
            : null,
      };
    });
  }

  async function forgetToolbar(binding, id) {
    if (!binding?.accountId) return;
    return lock(async () => {
      if (
        (await store.all()).some(
          (entry) => entry.toolbarId === id && belongsTo(entry, binding),
        )
      )
        return;
      await receipts.remove(receiptKey(binding, id));
      await receipts.remove(receiptKey(binding, id, true));
    });
  }

  return {
    submit,
    replay,
    move,
    retry,
    discard,
    submitWholePage,
    toolbarStatus,
    forgetToolbar,
    list: () => store.all(),
  };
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
