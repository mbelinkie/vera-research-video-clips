import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import { decide } from "./main-run-due.mjs";

const now = Date.parse("2026-12-25T12:00:00Z");
const run = (minutesAgo, conclusion, more = {}) => ({
  headSha: "older",
  event: "workflow_dispatch",
  // GitHub gives an unfinished run an empty conclusion.
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  createdAt: new Date(now - minutesAgo * 60_000).toISOString(),
  ...more,
});
const starts = (event, ...runs) =>
  decide({ event, head: "head", runs, now }).start;

test("a merge soon after a green run starts nothing", () => {
  assert.equal(starts("push", run(20, "success")), false);
  assert.equal(starts("push", run(180, "success")), false, "exactly 3 hours");
});

test("a merge more than 3 hours after the last run started starts one", () => {
  assert.equal(starts("push", run(181, "success")), true);
  assert.equal(starts("push"), true, "main has no run at all");
});

test("a merge onto red main starts a run at once", () => {
  for (const conclusion of ["failure", "timed_out", "startup_failure"])
    assert.equal(starts("push", run(5, conclusion)), true, conclusion);
  // Only the newest result counts.
  assert.equal(starts("push", run(5, "success"), run(90, "failure")), false);
  assert.equal(starts("push", run(90, "failure"), run(5, "success")), false);
});

test("nothing starts while a run is waiting or running, unless main is red", () => {
  for (const status of ["queued", "in_progress", "waiting", "pending"]) {
    const active = run(200, "", { status });
    for (const event of ["push", "schedule"]) {
      assert.equal(starts(event, active, run(400, "success")), false);
      assert.equal(starts(event, active), false);
      assert.equal(starts(event, active, run(400, "failure")), true);
    }
  }
});

test("cancelled runs neither count as a result nor reset the 3 hours", () => {
  assert.equal(starts("push", run(5, "cancelled"), run(181, "success")), true);
  assert.equal(starts("push", run(5, "cancelled"), run(20, "success")), false);
  assert.equal(starts("push", run(5, "cancelled"), run(20, "failure")), true);
  const cancelledHead = run(5, "cancelled", { headSha: "head" });
  assert.equal(starts("schedule", cancelledHead, run(20, "success")), true);
});

test("a head that already has a run never gets a second one", () => {
  for (const event of ["schedule", "push", "workflow_dispatch"])
    for (const conclusion of ["success", "failure", ""])
      assert.equal(
        starts(event, run(400, conclusion, { headSha: "head" })),
        false,
        `${event} ${conclusion}`,
      );
});

test("the timer covers a head without a run", () => {
  assert.equal(starts("schedule", run(20, "success")), true);
});

test("pull request runs never count as main's result", () => {
  const pr = (minutesAgo, conclusion, more) =>
    run(minutesAgo, conclusion, { event: "pull_request", ...more });
  assert.equal(starts("push", pr(5, "failure"), run(20, "success")), false);
  assert.equal(starts("push", pr(5, "success"), run(20, "failure")), true);
  assert.equal(starts("push", pr(5, "success"), run(181, "success")), true);
  assert.equal(starts("push", pr(5, ""), run(181, "success")), true);
  assert.equal(starts("schedule", pr(5, "success", { headSha: "head" })), true);
});

test("a red run that is just finishing can start the newer head", () => {
  // It asks from its own last job, so it is still listed as running.
  assert.equal(
    starts("workflow_dispatch", run(40, ""), run(300, "success")),
    true,
  );
});

test("the command reads gh's list and prints the answer", () => {
  const script = fileURLToPath(new URL("./main-run-due.mjs", import.meta.url));
  const answer = (runs) =>
    spawnSync(process.execPath, [script, "push", "head"], {
      input: JSON.stringify(runs),
      encoding: "utf8",
    });
  const recent = { ...run(0, "success"), createdAt: new Date().toISOString() };
  assert.match(answer([recent]).stdout, /^skip: /);
  assert.match(answer([]).stdout, /^start: /);
  const broken = spawnSync(process.execPath, [script, "push", "head"], {
    input: "not json",
    encoding: "utf8",
  });
  assert.notEqual(broken.status, 0);
  assert.equal(broken.stdout, "");
});
