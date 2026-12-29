import test from "node:test";
import assert from "node:assert/strict";
import { ToolbarSaves, saveFields } from "../src/toolbar-saves.mjs";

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
function fixture(overrides = {}) {
  const jobs = new Map();
  const uploads = [];
  let captures = 0;
  const tools = {
    store: {
      put: async (job) => {
        jobs.set(job.id, structuredClone(job));
      },
      get: async (id) => structuredClone(jobs.get(id)),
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
      binding,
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
  await assert.rejects(resumed.retry(id, { ...tab, id: 8 }, binding));
  await assert.rejects(
    resumed.retry(id, tab, { ...binding, keyScope: "other" }),
  );
  await assert.rejects(
    resumed.retry(id, tab, { ...binding, origin: "https://other.example" }),
  );
  await resumed.retry(id, tab, binding);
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
