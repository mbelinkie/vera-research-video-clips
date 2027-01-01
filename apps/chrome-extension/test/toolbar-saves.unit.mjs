import test from "node:test";
import assert from "node:assert/strict";
import { ToolbarSaves, saveFields } from "../src/toolbar-saves.mjs";
import { pendingSaves } from "../src/offline-saves.mjs";

const tab = { id: 7, windowId: 1, urlDigest: "digest" };
const binding = { origin: "https://vera.example", keyScope: "paired" };
const payload = {
  kind: "quote",
  url: "https://example.test/article",
  quote: { text: "Selected words" },
  top: { data: "top" },
  passage: { data: "passage" },
};
const receipt = {
  captureId: "request",
  sourceId: "source",
  missingPictures: [],
};
function fixture(overrides = {}, startBinding = binding) {
  const jobs = new Map();
  const uploads = [];
  let captures = 0;
  const tools = {
    store: {
      put: async (job) => {
        jobs.set(job.id, structuredClone(job));
      },
      get: async (id) => structuredClone(jobs.get(id)),
      remove: async (id) => {
        jobs.delete(id);
      },
      all: async () => [...jobs.values()].map((job) => structuredClone(job)),
    },
    id: () => "request",
    badge: async () => {},
    connection: async () => binding,
    capture: async () => {
      captures++;
      return { payload, navigationKey: "nav" };
    },
    upload: async (_paired, projectId, body) => {
      uploads.push({ projectId, body });
      return receipt;
    },
    error: (error) => error.message,
    ...overrides,
  };
  const worker = new ToolbarSaves(tools);
  const start = () =>
    worker.start({
      tab,
      binding: startBinding,
      kind: "quote",
      projectId: "project",
      projectName: "Editorial",
      fields: { notes: "my note", topics: ["History"] },
      annotate: true,
    });
  return { worker, start, jobs, tools, uploads, captures: () => captures };
}
async function finish(worker, id) {
  await worker.running.get(id);
}
test("accepts durable intent and uploads without a window; retains only receipt", async () => {
  const f = fixture();
  const id = await f.start();
  assert.equal(id, "request");
  assert.equal(f.jobs.get(id).notes, "my note");
  await finish(f.worker, id);
  assert.equal(f.jobs.get(id).state, "saved");
  assert.equal(f.jobs.get(id).payload, undefined);
  assert.deepEqual(f.uploads[0], {
    projectId: "project",
    body: { ...payload, requestId: id, notes: "my note", topics: ["History"] },
  });
  assert.equal(
    (await f.worker.status(tab, binding)).selection,
    "Selected words",
  );
  assert.equal(
    await f.worker.status(tab, { ...binding, keyScope: "other" }),
    null,
  );
});
test("opt-in timings separate the quick save, restored tab, and whole-page receipt", async () => {
  const samples = [];
  const f = fixture({
    captureTimingSink: (sample) => samples.push(sample),
    capture: async () => ({
      payload,
      navigationKey: "nav",
      longTarget: { quote: true },
    }),
    longPage: async (_job, _tab, _progress, { timings, onRestored }) => {
      timings.screenCount = 2;
      onRestored();
      return { page: { strips: [1] }, complete: true };
    },
    uploadLong: async () => ({}),
  });

  const id = await f.start();
  await finish(f.worker, id);

  assert.equal(f.jobs.get(id).state, "saved");
  assert.equal(samples.length, 1);
  const [sample] = samples;
  assert.deepEqual(Object.keys(sample), ["milestones", "wholePage"]);
  assert.deepEqual(Object.keys(sample.milestones), [
    "quickReady",
    "quickSend",
    "quickReceipt",
    "longStart",
    "tabRestored",
    "longReady",
    "longSend",
    "longReceipt",
    "finished",
  ]);
  const times = Object.values(sample.milestones);
  assert.ok(times.every((ms) => Number.isInteger(ms) && ms >= 0));
  assert.deepEqual(
    times,
    times.toSorted((a, b) => a - b),
  );
  assert.deepEqual(sample.wholePage, { screenCount: 2 });
  assert.equal(f.jobs.get(id).milestones, undefined);
});

test("quick-only timings distinguish an offline queue and cannot fail the save", async () => {
  let sample;
  const f = fixture({
    captureTimingSink: (value) => {
      sample = value;
      throw new Error("The test listener failed");
    },
    upload: async () => ({ queued: true }),
  });

  const id = await f.start();
  await finish(f.worker, id);

  assert.equal(f.jobs.get(id).state, "queued");
  assert.deepEqual(Object.keys(sample), ["milestones"]);
  assert.deepEqual(Object.keys(sample.milestones), [
    "quickReady",
    "quickSend",
    "quickQueued",
    "finished",
  ]);
});

test("lost upload response is retried with same request and pixels after worker restart", async () => {
  const bodies = [];
  const f = fixture({
    upload: async (_paired, _project, body) => {
      bodies.push(body);
      if (bodies.length === 1) throw new Error("offline");
      return receipt;
    },
  });
  const id = await f.start();
  await finish(f.worker, id);
  assert.equal(f.jobs.get(id).state, "failed");
  assert.deepEqual(f.jobs.get(id).payload, payload);
  const resumed = new ToolbarSaves(f.tools);
  await assert.rejects(
    resumed.retry(id, { ...tab, urlDigest: "different" }, binding),
  );
  await assert.rejects(
    resumed.retry(id, tab, { ...binding, keyScope: "other" }),
  );
  await assert.rejects(
    resumed.retry(id, tab, { ...binding, origin: "https://other.example" }),
  );
  // The durable payload may be sent after restart without a source tab.
  assert.equal((await resumed.list(binding))[0].notes, "my note");
  await resumed.retry(id, null, binding);
  await finish(resumed, id);
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(f.captures(), 1);
  assert.equal(f.jobs.get(id).state, "saved");
});
test("failed long capture preserves quick receipt and retries only long capture", async () => {
  let runs = 0;
  let longUploads = 0;
  const f = fixture({
    capture: async () => ({
      payload,
      navigationKey: "nav",
      longTarget: { quote: true },
    }),
    longPage: async () =>
      ++runs === 1
        ? { page: { strips: [] }, complete: false, message: "Switched tabs" }
        : { page: { strips: [1] }, complete: true },
    uploadLong: async () => {
      longUploads++;
    },
  });
  const id = await f.start();
  await finish(f.worker, id);
  assert.equal(f.jobs.get(id).state, "failed");
  assert.equal(f.jobs.get(id).receipt.captureId, id);
  assert.equal(f.jobs.get(id).message, "Switched tabs");
  await f.worker.retry(id, tab, binding);
  await finish(f.worker, id);
  assert.equal(f.uploads.length, 1);
  assert.equal(longUploads, 1);
  assert.equal(f.jobs.get(id).state, "saved");
});
test("post-save edits durably queue newer text and use compare-and-set", async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const edits = [];
  const f = fixture({
    annotate: async (_paired, _job, body) => {
      edits.push(body);
      if (edits.length === 1) await barrier;
      return { notes: body.note.value };
    },
  });
  const id = await f.start();
  await finish(f.worker, id);
  await f.worker.annotate(id, tab, binding, {
    notes: "first",
    topics: ["New"],
  });
  await f.worker.annotate(id, tab, binding, {
    notes: "latest",
    topics: ["Another"],
  });
  assert.equal(f.jobs.get(id).notes, "latest");
  assert.equal(f.jobs.get(id).annotationDesired.notes, "latest");
  release();
  await f.worker.edits.get(id);
  assert.deepEqual(
    edits.map((edit) => edit.note),
    [
      { expected: "my note", value: "first" },
      { expected: "first", value: "latest" },
    ],
  );
  assert.deepEqual(f.jobs.get(id).topics, ["History", "New", "Another"]);
  assert.equal(f.jobs.get(id).annotationPending, undefined);
});
test("validates bounded input and canonicalizes duplicate topics", () => {
  assert.deepEqual(
    saveFields({ topics: [" History ", "history"], notes: "" }).topics,
    ["history"],
  );
  assert.throws(() => saveFields({ notes: "x".repeat(20001) }));
  assert.throws(() => saveFields({ topics: ["bad\nname"] }));
});

test("an interrupted annotation is retryable, not presented as fully saved", async () => {
  const f = fixture();
  const id = await f.start();
  await finish(f.worker, id);
  const job = f.jobs.get(id);
  job.annotationPending = {
    topics: ["History"],
    note: { expected: "my note", value: "pending" },
  };
  job.annotationDesired = { topics: ["History"], notes: "pending" };
  job.notes = "pending";
  f.jobs.set(id, job);
  const resumed = new ToolbarSaves({
    ...f.tools,
    annotate: async (_paired, _job, body) => ({ notes: body.note.value }),
  });
  assert.equal((await resumed.status(tab, binding)).state, "failed");
  assert.equal(await resumed.status({ ...tab, id: 8 }, binding), null);
  await resumed.retry(id, tab, binding);
  await resumed.edits.get(id);
  assert.equal((await resumed.status(tab, binding)).state, "saved");
  assert.equal(f.jobs.get(id).confirmedNote, "pending");
});

test("checked partial capture is retained and can be kept explicitly without recapturing", async () => {
  const sent = [];
  let attempts = 0;
  const part = { warnings: [{ code: "page_covered" }] };
  const f = fixture({
    capture: async () => ({
      payload,
      navigationKey: "nav",
      longTarget: { quote: true },
    }),
    longPage: async () => {
      attempts++;
      return { page: part, complete: false, message: "Part of the page" };
    },
    uploadLong: async (_paired, _job, page) => {
      sent.push(page);
    },
  });
  const id = await f.start();
  await finish(f.worker, id);
  // Simulate suspension during an attempted retry of the held part.
  f.jobs.get(id).state = "saving";
  const resumed = new ToolbarSaves(f.tools);
  assert.equal((await resumed.status(tab, binding)).canKeepPart, true);
  await assert.rejects(
    resumed.retry(id, tab, { ...binding, keyScope: "other" }, true),
  );
  assert.equal(sent.length, 0);
  const keeping = resumed.retry(id, tab, binding, true);
  await assert.rejects(resumed.retry(id, tab, binding, true), /still running/);
  await keeping;
  await finish(resumed, id);
  assert.equal(attempts, 1);
  assert.deepEqual(sent, [part]);
  assert.equal(f.jobs.get(id).state, "saved");
  assert.match(f.jobs.get(id).message, /Part of the page/);
  assert.equal((await resumed.status(tab, binding)).canKeepPart, false);
});

test("unrelated or incomplete upload receipts never mark a save complete", async () => {
  for (const wrong of [
    { ...receipt, captureId: "unrelated" },
    { ...receipt, sourceId: undefined },
  ]) {
    const f = fixture({ upload: async () => wrong });
    const id = await f.start();
    await finish(f.worker, id);
    assert.equal(f.jobs.get(id).state, "failed");
    assert.equal(f.jobs.get(id).receipt, undefined);
    assert.deepEqual(f.jobs.get(id).payload, payload);
    assert.equal(f.jobs.get(id).notes, "my note");
  }
});

test("a repair must return the exact original capture and source", async () => {
  for (const wrong of [
    { ...receipt, captureId: "unrelated" },
    { ...receipt, sourceId: "unrelated" },
  ]) {
    const partial = { ...receipt, missingPictures: ["top"] };
    let calls = 0;
    const f = fixture({
      upload: async () => (++calls === 1 ? partial : wrong),
    });
    const id = await f.start();
    await finish(f.worker, id);
    assert.equal(f.jobs.get(id).state, "failed");
    await f.worker.retry(id, tab, binding);
    await finish(f.worker, id);
    assert.equal(f.jobs.get(id).state, "failed");
    assert.deepEqual(f.jobs.get(id).receipt, partial);
    assert.equal(f.jobs.get(id).notes, "my note");
  }
});

test("a mismatched annotation response keeps the pending note for retry", async () => {
  let calls = 0;
  const f = fixture({
    annotate: async (_paired, _job, body) => ({
      notes: ++calls === 1 ? "unrelated" : body.note.value,
    }),
  });
  const id = await f.start();
  await finish(f.worker, id);
  await f.worker.annotate(id, tab, binding, { notes: "pending" });
  await f.worker.edits.get(id);
  const job = f.jobs.get(id);
  assert.equal(job.state, "failed");
  assert.equal(job.notes, "pending");
  assert.equal(job.annotationPending.note.value, "pending");
  assert.equal(job.confirmedNote, "my note");
});

function queuedFixture({ whole = false } = {}) {
  const account = { ...binding, accountId: "alice", key: "test-key" };
  let paired = { ...account, offline: true };
  const entries = new Map();
  const receipts = new Map();
  const calls = [];
  let refuseWhole = false;
  let refuseQuick;
  const deps = {
    store: {
      all: async () =>
        [...entries.values()].map((entry) => structuredClone(entry)),
      put: async (entry) => {
        entries.set(entry.id, structuredClone(entry));
      },
      remove: async (id) => {
        entries.delete(id);
      },
      putMany: async (values) => {
        for (const entry of values)
          entries.set(entry.id, structuredClone(entry));
      },
    },
    receipts: {
      get: async (id) => structuredClone(receipts.get(id)),
      put: async (entry) => {
        receipts.set(entry.id, structuredClone(entry));
      },
      remove: async (id) => {
        receipts.delete(id);
      },
    },
    lock: (run) => run(),
    current: async () => paired,
    verify: async () => paired,
    now: () => "2026-12-29T12:00:00.000Z",
    send: async (origin, path, body) => {
      calls.push({ origin, path, body });
      if (path.endsWith("/saved-page")) {
        if (refuseWhole)
          throw Object.assign(new Error("project closed"), { status: 404 });
        return {};
      }
      if (refuseQuick)
        throw Object.assign(new Error("refused"), { status: refuseQuick });
      return {
        ...receipt,
        captureId: body.requestId,
        sourceId: path.includes("moved") ? "moved-source" : "source",
      };
    },
  };
  let queue = pendingSaves(deps);
  const f = fixture(
    {
      connection: async () => paired,
      upload: (verified, projectId, body, job) =>
        queue.submit(
          verified,
          projectId,
          job.projectName,
          body,
          body.kind,
          whole,
          job.id,
        ),
      queueStatus: (job) => queue.toolbarStatus(job.binding, job.id),
      forgetQueue: (job) => queue.forgetToolbar(job.binding, job.id),
      ...(whole && {
        capture: async () => ({
          payload,
          navigationKey: "nav",
          longTarget: { quote: true },
        }),
        longPage: async () => ({
          page: { strips: ["pixels"] },
          complete: true,
        }),
        uploadLong: (verified, job, page) =>
          queue.submitWholePage(
            { ...verified, toolbarId: job.id, parentIntent: job.parentIntent },
            job.projectId,
            job.id,
            page,
            false,
          ),
      }),
    },
    account,
  );
  return {
    ...f,
    account,
    entries,
    receipts,
    calls,
    deps,
    get queue() {
      return queue;
    },
    pair: (value) => {
      paired = value;
    },
    restart: () => {
      queue = pendingSaves(deps);
      return new ToolbarSaves(f.tools);
    },
    refuseQuick: (value) => {
      refuseQuick = value;
    },
    refuse: (value) => {
      refuseWhole = value;
    },
  };
}

test("offline quick save is queued before confirmation and replays once after restart for its original account", async () => {
  const f = queuedFixture();
  const id = await f.start();
  await finish(f.worker, id);
  const queued = f.jobs.get(id);
  assert.equal(queued.state, "queued");
  assert.equal(queued.receipt, undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(f.entries.size, 1);
  const resumed = f.restart();
  f.pair({ ...f.account, accountId: "bob", key: "other" });
  await f.queue.replay();
  await resumed.refreshQueued();
  assert.equal(f.calls.length, 0);
  assert.equal(f.jobs.get(id).state, "queued");
  f.pair({ ...f.account, key: "new-key" });
  await f.queue.replay();
  await resumed.refreshQueued();
  await f.queue.replay();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].body, {
    ...payload,
    requestId: id,
    notes: "my note",
    topics: ["History"],
    offlineSave: { accountId: "alice", savedAt: "2026-12-29T12:00:00.000Z" },
  });
  assert.equal(f.entries.size, 0);
  assert.equal(f.jobs.get(id).state, "saved");
  assert.equal(f.jobs.get(id).receipt.sourceId, "source");
  assert.equal(f.jobs.get(id).payload, undefined);
  assert.equal(f.receipts.size, 0);
});

test("queued whole page retains the original quick intent and confirms only after reassignment replay", async () => {
  const f = queuedFixture({ whole: true });
  const id = await f.start();
  await finish(f.worker, id);
  assert.equal(f.jobs.get(id).state, "queued");
  assert.equal(f.jobs.get(id).longSaved, undefined);
  assert.equal(f.entries.size, 2);
  const resumed = f.restart();
  f.pair(f.account);
  f.refuse(true);
  await f.queue.replay();
  await resumed.refreshQueued();
  assert.equal(f.jobs.get(id).state, "queued");
  assert.equal(f.jobs.get(id).receipt.sourceId, "source");
  assert.equal(f.jobs.get(id).longSaved, undefined);
  const child = [...f.entries.values()][0];
  assert.equal(child.problem, "project");
  assert.equal(child.parentIntent.body.notes, "my note");
  await f.queue.move(child.id, "moved", "Moved project");
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2].body, f.calls[0].body);
  await resumed.refreshQueued();
  assert.equal(f.jobs.get(id).state, "queued");
  f.refuse(false);
  await f.queue.replay();
  await resumed.refreshQueued();
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.calls[3].body, f.calls[1].body);
  assert.equal(f.calls[3].path, "projects/moved/captures/request/saved-page");
  assert.equal(f.jobs.get(id).state, "saved");
  assert.equal(f.jobs.get(id).projectName, "Moved project");
  assert.equal(f.jobs.get(id).receipt.sourceId, "moved-source");
  assert.equal(f.entries.size, 0);
  await f.queue.replay();
  assert.equal(f.calls.length, 4);
});

test("a committed queue receipt is reused if the toolbar worker stops before recording it", async () => {
  const f = queuedFixture();
  f.pair(f.account);
  const body = { ...payload, requestId: "request", notes: "my note" };
  const first = await f.queue.submit(
    f.account,
    "project",
    "Editorial",
    body,
    "quote",
    false,
    "request",
  );
  assert.equal(first.sourceId, "source");
  assert.equal(f.entries.size, 0);
  f.restart();
  const second = await f.queue.submit(
    f.account,
    "project",
    "Editorial",
    body,
    "quote",
    false,
    "request",
  );
  assert.deepEqual(second, first);
  assert.equal(f.calls.length, 1);
});

test("failed capture can be dismissed without losing its note; another save starts on that tab", async () => {
  let next = 0;
  const f = fixture({
    id: () => "request-" + ++next,
    capture: async (job) => {
      if (job.kind === "quote") throw new Error("Select words");
      return {
        payload: { kind: "page", url: payload.url },
        navigationKey: "new",
      };
    },
    upload: async (_paired, _project, body) => ({
      ...receipt,
      captureId: body.requestId,
    }),
  });
  const first = await f.start();
  await finish(f.worker, first);
  assert.equal((await f.worker.status(tab, binding)).state, "failed");
  await f.worker.dismiss(first, tab, binding);
  assert.equal(await f.worker.status(tab, binding), null);
  assert.equal((await f.worker.list(binding))[0].notes, "my note");
  const second = await f.worker.start({
    tab,
    binding,
    kind: "page",
    projectId: "project",
    projectName: "Editorial",
    fields: { notes: "new note" },
  });
  await finish(f.worker, second);
  assert.equal(f.jobs.get(second).state, "saved");
  assert.equal(f.jobs.get(first).notes, "my note");
  assert.equal(f.jobs.get(first).dismissed, true);
  assert.equal((await f.worker.list(binding)).length, 1);
});

test("a queued save does not prevent another independent save in the same tab", async () => {
  let next = 0;
  const f = queuedFixture();
  const badges = [];
  f.tools.id = () => "request-" + ++next;
  f.tools.badge = async (job) => badges.push({ id: job.id, state: job.state });
  const first = await f.start();
  await finish(f.worker, first);
  const second = await f.worker.start({
    tab,
    binding: f.account,
    kind: "quote",
    projectId: "project",
    projectName: "Editorial",
    fields: { notes: "second note" },
  });
  await finish(f.worker, second);
  assert.notEqual(first, second);
  assert.equal(f.jobs.get(first).state, "queued");
  assert.equal(f.jobs.get(first).notes, "my note");
  assert.equal(f.jobs.get(second).state, "queued");
  assert.equal(f.jobs.get(second).notes, "second note");
  assert.equal((await f.worker.status(tab, f.account)).id, second);
  assert.equal(f.entries.size, 2);
  assert.equal((await f.worker.list(f.account)).length, 2);
  f.pair(f.account);
  await f.queue.replay();
  await f.worker.refreshQueued();
  assert.equal(f.jobs.get(first).state, "saved");
  assert.equal(f.jobs.get(second).state, "saved");
  assert.equal(f.entries.size, 0);
  assert.deepEqual(
    f.calls.map(({ body }) => [body.requestId, body.notes]),
    [
      [first, "my note"],
      [second, "second note"],
    ],
  );
  assert.equal(badges.at(-1).id, second);
  assert.equal(badges.at(-1).state, "saved");
});

test("a tab closed during capture leaves a recoverable intent and note across restart", async () => {
  const f = fixture({
    capture: async () => {
      throw new Error("Tab closed");
    },
  });
  const id = await f.start();
  await finish(f.worker, id);
  const original = f.jobs.get(id);
  // Also exercise abrupt suspension, before the failure was recorded.
  f.jobs.set(id, { ...original, state: "saving" });
  const restarted = new ToolbarSaves({
    ...f.tools,
    capture: async (job, target) => {
      assert.equal(job.allowReload, true);
      assert.equal(target.id, 12);
      return { payload, navigationKey: "reloaded" };
    },
  });
  assert.equal(await restarted.status({ ...tab, id: 12 }, binding), null);
  const [pending] = await restarted.list(binding);
  assert.equal(pending.state, "failed");
  assert.equal(pending.needsSource, true);
  assert.equal(pending.notes, "my note");
  assert.deepEqual(await restarted.list({ ...binding, keyScope: "other" }), []);
  await assert.rejects(restarted.retry(id, null, binding), /original page/);
  await assert.rejects(
    restarted.retry(id, { ...tab, id: 12, urlDigest: "other" }, binding),
  );
  await restarted.retry(id, { ...tab, id: 12 }, binding);
  await finish(restarted, id);
  assert.equal(f.jobs.get(id).state, "saved");
  assert.equal(f.jobs.get(id).tabId, 12);
  assert.equal(f.uploads[0].body.notes, "my note");
  assert.equal(f.uploads[0].body.requestId, id);
  assert.deepEqual(await restarted.list(binding), []);
});

test("a refused save fails with its pixels and note, and Try again sends the same request", async () => {
  const f = queuedFixture();
  f.pair(f.account);
  f.refuseQuick(413);
  const id = await f.start();
  await finish(f.worker, id);
  assert.equal(f.jobs.get(id).state, "failed");
  assert.equal(f.jobs.get(id).message, "refused");
  assert.equal(f.entries.size, 0);
  assert.equal((await f.worker.list(f.account))[0].needsSource, false);
  f.refuseQuick(undefined);
  await f.worker.retry(id, null, f.account);
  await finish(f.worker, id);
  assert.equal(f.jobs.get(id).state, "saved");
  assert.equal(f.captures(), 1);
  assert.deepEqual(f.calls[1].body, f.calls[0].body);
});

test("a save refused by its project or connection waits in Settings and says what to do there", async () => {
  for (const [status, problem, words] of [
    [403, "project", /choose another project/],
    [401, "connection", /connect again/],
  ]) {
    const f = queuedFixture();
    f.pair(f.account);
    f.refuseQuick(status);
    const id = await f.start();
    await finish(f.worker, id);
    assert.equal(f.jobs.get(id).state, "queued");
    assert.equal(f.jobs.get(id).queueProblem, problem);
    assert.match(f.jobs.get(id).message, words);
    assert.equal(f.entries.size, 1);
    // Looking again changes nothing, so it must not warn again.
    let badges = 0;
    f.tools.badge = async () => badges++;
    await f.worker.refreshQueued();
    assert.equal(badges, 0);
  }
});

test("starting over drops a save that holds nothing, and Settings can remove one that does", async () => {
  let next = 0;
  const f = fixture({
    id: () => "request-" + ++next,
    capture: async () => {
      throw new Error("Select a passage");
    },
  });
  const empty = await f.worker.start({
    tab,
    binding,
    kind: "quote",
    projectId: "project",
    projectName: "Editorial",
    annotate: true,
  });
  await finish(f.worker, empty);
  await f.worker.dismiss(empty, tab, binding);
  assert.equal(f.jobs.has(empty), false);

  const noted = await f.start();
  await finish(f.worker, noted);
  await f.worker.dismiss(noted, tab, binding);
  assert.equal((await f.worker.list(binding))[0].canRemove, true);
  await assert.rejects(
    f.worker.remove(noted, { ...binding, keyScope: "other" }),
  );
  assert.equal(f.jobs.has(noted), true);
  await f.worker.remove(noted, binding);
  assert.deepEqual(await f.worker.list(binding), []);
});

test("a save still waiting to be sent, or already saved, can't be removed", async () => {
  const waiting = queuedFixture();
  const queued = await waiting.start();
  await finish(waiting.worker, queued);
  await assert.rejects(waiting.worker.remove(queued, waiting.account));
  const f = fixture();
  const saved = await f.start();
  await finish(f.worker, saved);
  await assert.rejects(f.worker.remove(saved, binding));
  assert.equal(f.jobs.size, 1);
});

test("a second save on a tab still being captured is refused and leaves the first alone", async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  let next = 0;
  let captures = 0;
  const f = fixture({
    id: () => "request-" + ++next,
    capture: async () => {
      captures++;
      await barrier;
      return { payload, navigationKey: "nav" };
    },
    upload: async (_paired, _project, body) => ({
      ...receipt,
      captureId: body.requestId,
    }),
  });
  const first = await f.start();
  await assert.rejects(f.start(), /Finish or retry the previous save first/);
  assert.equal(f.jobs.size, 1);
  release();
  await finish(f.worker, first);
  assert.equal(captures, 1);
  assert.equal(f.jobs.get(first).state, "saved");
  assert.equal(f.jobs.get(first).notes, "my note");
  // Once it is done, the same tab can be saved again.
  const second = await f.start();
  await finish(f.worker, second);
  assert.equal(f.jobs.get(second).state, "saved");
});
