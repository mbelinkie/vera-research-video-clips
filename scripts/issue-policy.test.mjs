import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { URL } from "node:url";
import {
  EXCLUDED,
  PENDING,
  VERIFIED,
  bugProblems,
  shouldEnrollDesign,
  enrollIssue,
  ensureLabels,
  reconcileIssue,
} from "./issue-policy.mjs";

const design = "type:design";
const claude = "owner:claude";
const labels = (...names) => new Set(names);
const labeled = (name) => ({ action: "labeled", label: { name } });
test("opening an already classified design enrolls it once", () => {
  const opened = { action: "opened" };
  assert.equal(
    shouldEnrollDesign(opened, labels(design, "type:implementation")),
    true,
  );
  assert.equal(shouldEnrollDesign(opened, labels(claude)), true);
  assert.equal(
    shouldEnrollDesign(opened, labels("type:implementation")),
    false,
  );
  for (const status of [PENDING, VERIFIED, EXCLUDED]) {
    assert.equal(shouldEnrollDesign(opened, labels(design, status)), false);
  }
});

test("later classification and other events do not re-enroll a design", () => {
  for (const event of [
    { action: "reopened" },
    { action: "edited" },
    { action: "closed" },
    labeled(PENDING),
    labeled(claude),
    labeled(design),
  ]) {
    assert.equal(shouldEnrollDesign(event, labels(design, claude)), false);
  }
});

function fakeGitHub(initialLabels = []) {
  const repository = "repos/example/vera";
  const endpoint = `${repository}/issues/7`;
  const catalog = new Map([
    [design, { name: design, description: "existing description" }],
  ]);
  const current = labels(...initialLabels);
  const writes = [];
  const comments = new Map();
  const state = { body: "", status: "open" };
  let nextId = 10;
  function api(method, path, body) {
    if (method === "GET") {
      if (path === endpoint) {
        return {
          labels: [...current].map((name) => ({ name })),
          comments: comments.size,
          body: state.body,
          state: state.status,
        };
      }
      if (path === `${endpoint}/comments`) return [...comments.values()];
      if (path === `${repository}/labels`) return [...catalog.values()];
    }
    writes.push({ method, path, body });
    if (path === `${repository}/labels`) catalog.set(body.name, body);
    else if (path === `${endpoint}/labels`) {
      for (const name of body.labels) current.add(name);
    } else if (path === `${endpoint}/comments` && method === "POST") {
      const id = nextId++;
      comments.set(id, {
        id,
        user: { login: "github-actions[bot]" },
        body: body.body,
      });
    } else if (path.startsWith(`${repository}/issues/comments/`)) {
      const id = Number(path.split("/").at(-1));
      if (method === "DELETE") comments.delete(id);
      else if (method === "PATCH") comments.get(id).body = body.body;
      else assert.fail(`Unexpected ${method} ${path}`);
    } else assert.fail(`Unexpected ${method} ${path}`);
  }
  return {
    api,
    repository,
    current,
    catalog,
    writes,
    comments,
    state,
  };
}

test("label setup only creates missing labels and keeps existing descriptions", () => {
  const { api, repository, writes, catalog } = fakeGitHub();
  ensureLabels(api, repository);
  assert.equal(writes.length, 10);
  ensureLabels(api, repository);
  assert.equal(writes.length, 10);
  assert.equal(catalog.get(design).description, "existing description");
});

test("reopen and explicit pending preserve existing verification labels", () => {
  const { api, repository, current, writes, state } = fakeGitHub([
    claude,
    VERIFIED,
  ]);
  const issue = { number: 7 };
  reconcileIssue(api, repository, { action: "reopened", issue });
  current.add(PENDING);
  reconcileIssue(api, repository, { ...labeled(PENDING), issue });
  assert.deepEqual(current, labels(claude, VERIFIED, PENDING));
  current.delete(PENDING);
  current.delete(VERIFIED);
  state.status = "closed";
  reconcileIssue(api, repository, { action: "opened", issue });
  assert.deepEqual(current, labels(claude));
  assert.deepEqual(writes, []);
});

const auditBody = "### Issue origin\n\naudit\n\n### Evidence";
const completeBug = ["type:bug", "severity:medium", "priority:P2"];

test("bug classification uses exact labels and structured origin", () => {
  assert.deepEqual(bugProblems(labels(...completeBug, "bug"), "", "P2"), []);
  assert.deepEqual(
    bugProblems(labels(...completeBug, "source:audit"), auditBody),
    [],
  );
  assert.deepEqual(
    bugProblems(
      labels(...completeBug),
      "Notes mention audit, urgent, P0 and high.",
    ),
    [],
  );
  assert.deepEqual(
    bugProblems(labels(...completeBug), "Notes\n\n" + auditBody),
    [],
  );
  assert.deepEqual(bugProblems(labels("type:investigation"), auditBody), []);
  assert.match(
    bugProblems(labels(...completeBug), auditBody).join(),
    /source:audit/,
  );
  assert.match(
    bugProblems(labels(...completeBug), "", "P0").join(),
    /Project Priority/,
  );
  assert.equal(bugProblems(labels("bug"), "").length, 3);
  assert.equal(
    bugProblems(labels(...completeBug, "severity:high", "priority:P0"), "")
      .length,
    2,
  );
  assert.equal(
    bugProblems(labels("type:bug", "severity:critical", "priority:P9"), "")
      .length,
    2,
  );
});

test("mixed design bugs enroll and reconcile one exact warning against current metadata", () => {
  const { api, repository, current, writes, comments, state } = fakeGitHub([
    design,
    "bug",
  ]);
  const event = (action, label) => ({
    action,
    issue: { number: 7, labels: [] },
    label: { name: label },
  });
  reconcileIssue(api, repository, event("opened"));
  assert.deepEqual(current, labels(design, "bug", PENDING));
  const original = [...comments.values()][0];
  assert.match(original.body, /type:bug[\s\S]+severity:high[\s\S]+priority:P0/);
  const firstWarning = original.body;
  const writesAfterOpen = writes.length;
  reconcileIssue(api, repository, event("opened"));
  assert.equal(writes.length, writesAfterOpen);

  comments.set(2, { id: 2, user: { login: "producer" }, body: firstWarning });
  comments.set(3, { ...original, id: 3 });
  for (const label of completeBug) current.add(label);
  state.body = auditBody;
  reconcileIssue(api, repository, event("edited"));
  assert.equal(comments.size, 2);
  assert.equal(comments.get(2).body, firstWarning);
  assert.equal(
    comments.get(original.id).body,
    [
      "<!-- vera-issue-policy:bug-classification -->",
      "**Bug classification needs attention**",
      "",
      "- Add `source:audit` for the recorded audit origin.",
    ].join("\n"),
  );

  current.add("source:audit");
  reconcileIssue(api, repository, event("labeled", "source:audit"));
  assert.deepEqual([...comments.keys()], [2]);

  current.delete("priority:P2");
  reconcileIssue(api, repository, event("unlabeled", "priority:P2"));
  assert.equal(comments.size, 2);
  current.add("priority:P2");
  reconcileIssue(api, repository, event("unlabeled", "priority:P2"));
  assert.deepEqual([...comments.keys()], [2]);
  assert.deepEqual(
    current,
    labels(design, PENDING, "bug", ...completeBug, "source:audit"),
  );
});

test("ordinary issues stay untouched and losing both bug labels clears the warning", () => {
  const { api, repository, current, writes, comments } = fakeGitHub([
    "type:implementation",
  ]);
  const event = { action: "edited", issue: { number: 7 } };
  reconcileIssue(api, repository, event);
  assert.deepEqual(writes, []);
  current.add("type:bug");
  reconcileIssue(api, repository, event);
  assert.equal(comments.size, 1);
  current.delete("type:bug");
  reconcileIssue(api, repository, event);
  assert.equal(comments.size, 0);
});

test("the enroll job adds only the pending label", () => {
  const { api, repository, current, comments } = fakeGitHub([design, "bug"]);
  enrollIssue(api, repository, { action: "opened", issue: { number: 7 } });
  assert.ok(current.has(PENDING));
  assert.equal(comments.size, 0);
});

test("a waiting run can be replaced, except the one that enrolls an opened issue", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/issue-policy.yml", import.meta.url),
    "utf8",
  );
  const [top, jobs] = workflow.split("\njobs:\n");
  const [enroll, reconcile] = jobs.split("\n  reconcile:\n");
  assert.doesNotMatch(top, /concurrency:/);
  assert.match(enroll, /^ {2}enroll:\n/);
  assert.doesNotMatch(enroll, /concurrency:/);
  assert.match(enroll, /github\.event\.action == 'opened'/);
  assert.match(enroll, /run: node scripts\/issue-policy\.mjs enroll$/m);
  assert.match(
    reconcile,
    /concurrency:\n {6}group: issue-policy-\$\{\{ github\.event\.issue\.number \|\| 'setup' \}\}\n/,
  );
  assert.doesNotMatch(workflow, /queue:|cancel-in-progress:/);
  assert.match(reconcile, /run: node scripts\/issue-policy\.mjs$/m);
});
