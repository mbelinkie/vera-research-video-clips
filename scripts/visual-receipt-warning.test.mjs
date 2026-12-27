import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { URL } from "node:url";
import {
  RECEIPT_MARKER,
  WARNING_MARKER,
  reconcileVisualReceipt,
  settleVisualReceipt,
} from "./visual-receipt-warning.mjs";
import {
  allCompositionReviewAreas,
  requiredCompositionReviewAreas,
} from "./composition-review-scope.mjs";

const repository = "example/vera";
const headSha = "a".repeat(40);
const oldSha = "c".repeat(40);
const sourcesFile = "apps/web/src/lifted/sources-list.generated.tsx";
const sourcesAreas = ["sources", "sources-toolbar"];
const bot = { login: "github-actions[bot]", type: "Bot" };
const modified = (filename) => ({ status: "modified", filename });

function receiptBody(fields = {}) {
  const receipt = {
    sha: headSha,
    reviewer: "second-person",
    imageCapable: true,
    cases: sourcesAreas.map((area) => ({ area, visual: "PASS" })),
    ...fields,
  };
  return `${RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(receipt)}\n\`\`\``;
}

const receiptFrom = (login, fields = {}, comment = {}) => ({
  user: { login, type: "User" },
  author_association: "COLLABORATOR",
  body: receiptBody({ reviewer: login, ...fields }),
  ...comment,
});

function fakeGitHub({
  files = [modified(sourcesFile)],
  comments = [],
  pull = {},
} = {}) {
  const root = `repos/${repository}`;
  let nextId = 1;
  const stored = new Map();
  const add = (comment) => stored.set(nextId, { id: nextId++, ...comment });
  comments.forEach(add);
  const calls = [];
  const state = {
    files,
    pull: {
      number: 7,
      state: "open",
      title: "Change Sources",
      user: { login: "pr-author" },
      head: { sha: headSha, repo: { full_name: repository } },
      changed_files: files.length,
      ...pull,
    },
  };
  function api(method, path, body) {
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === `${root}/pulls/7`) return state.pull;
    if (method === "GET" && path === `${root}/pulls/7/files?per_page=100`)
      return state.files;
    if (method === "GET" && path === `${root}/issues/7/comments?per_page=100`)
      return [...stored.values()];
    if (method === "POST" && path === `${root}/issues/7/comments`)
      return add({ user: bot, author_association: "NONE", ...body });
    const id = Number(
      new RegExp(`^${root}/issues/comments/(\\d+)$`).exec(path)?.[1],
    );
    assert.ok(stored.has(id), `unexpected call: ${method} ${path}`);
    if (method === "PATCH") return Object.assign(stored.get(id), body);
    if (method === "DELETE") return stored.delete(id);
    assert.fail(`unexpected call: ${method} ${path}`);
  }
  return {
    state,
    add,
    calls,
    run: () => reconcileVisualReceipt(api, repository, 7),
    api,
    writes: () => calls.filter((call) => !call.startsWith("GET ")),
    warnings: () =>
      [...stored.values()].filter(
        ({ user, body }) =>
          user.login === bot.login && body.startsWith(WARNING_MARKER),
      ),
  };
}

test("a screen change with no receipt gets one warning naming its areas", () => {
  const github = fakeGitHub();
  github.run();
  assert.equal(github.warnings().length, 1);
  const [{ body }] = github.warnings();
  for (const area of sourcesAreas) assert.ok(body.includes(`\`${area}\``));
  assert.doesNotMatch(body, /`library`|`header`/);
  assert.match(body, /does not block/);
  assert.ok(body.includes(headSha));

  github.run();
  assert.equal(github.writes().length, 1, "an unchanged warning is left alone");

  github.state.pull.head.sha = "d".repeat(40);
  github.state.files.push(modified("apps/web/src/library-detail-export.tsx"));
  github.state.pull.changed_files = 2;
  github.run();
  assert.equal(github.warnings().length, 1, "the same comment is updated");
  assert.ok(github.warnings()[0].body.includes("`library-detail`"));
});

test("someone else's receipt clears the warning", () => {
  const github = fakeGitHub();
  github.run();
  github.add(receiptFrom("second-person"));
  github.run();
  assert.deepEqual(github.warnings(), []);

  const noted = receiptFrom("second-person", { artifact: "`run` ```1```" });
  noted.body = noted.body.replaceAll("\n", "\r\n");
  const early = fakeGitHub({ comments: [noted] });
  early.run();
  assert.deepEqual(early.writes(), []);
});

test("the receipt job stays small, warn-only and away from pull request code", () => {
  const read = (name) =>
    readFileSync(
      new URL(`../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
  const docsReview = read("test.yml").split("\n  docs-review:\n")[1];
  const onComment = read("visual-receipt.yml");
  const permissions = (text) =>
    /^( *)permissions:\n((?:\1 {2}.+\n)+)/m
      .exec(text)[2]
      .trim()
      .split(/\n\s*/)
      .map((line) => line.replace(/ #.*/, ""));
  assert.deepEqual(permissions(docsReview), [
    "pull-requests: write",
    "statuses: write",
  ]);
  assert.deepEqual(permissions(onComment), [
    "contents: read",
    "pull-requests: write",
  ]);

  // The docs-only status comes first, and a failed warning never fails the job.
  const steps = docsReview.split(/^ {6}- /m).slice(1);
  assert.equal(steps.length, 3);
  assert.match(steps[0], /context=independent-review/);
  for (const step of steps.slice(1)) {
    assert.match(step, /^ {8}continue-on-error: true$/m);
    assert.match(step, /^ {8}timeout-minutes: 1$/m);
    assert.doesNotMatch(step, /statuses/);
  }
  assert.match(
    steps[1],
    /head\.repo\.full_name == github\.repository/,
    "forks get no warning",
  );
  // An action that fails to download would fail the job before the docs-only
  // status, so this job uses none and clones the public default branch.
  assert.doesNotMatch(docsReview, /\buses:/);
  assert.doesNotMatch(steps[1], /GH_TOKEN|--branch|fetch/);
  assert.match(
    onComment,
    /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
  );
  assert.match(onComment, /actions\/checkout@[0-9a-f]{40}/);
  assert.match(onComment, /persist-credentials: false/);
  // A failure here would otherwise show as a red mark on main's newest commit.
  assert.equal(onComment.match(/continue-on-error: true/g)?.length, 2);
  for (const text of [docsReview, onComment]) {
    assert.doesNotMatch(text, /npm |head\.ref|\.title/);
    // No event text reaches a shell: values arrive through env.
    for (const [, script] of text.matchAll(/run: (.+(?:\n {10}.*)*)/g))
      assert.doesNotMatch(script, /\$\{\{/);
  }
  assert.doesNotMatch(onComment, /pull_request_target/);
  // A new target branch changes the diff but starts no Test run. Only that
  // edit needs a machine, and a fork's is skipped.
  assert.match(onComment, /^ {2}pull_request:\n {4}types: \[edited\]$/m);
  assert.match(
    onComment,
    /github\.event\.changes\.base\s+&& github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  );
  assert.match(
    onComment,
    /PR_NUMBER: \$\{\{ github\.event\.issue\.number \|\| github\.event\.pull_request\.number \}\}/,
  );
  assert.match(onComment, /github\.event\.issue\.pull_request/);
  assert.match(
    onComment,
    /comment\.user\.login != github\.event\.issue\.user\.login/,
  );
});

test("the example receipt in the guide clears the warning", () => {
  const guide = readFileSync(
    new URL("../design/fidelity/composition-review.md", import.meta.url),
    "utf8",
  );
  const example = /^````md\n([\s\S]+?)\n````$/m
    .exec(guide)[1]
    .replace("FULL_HEAD_SHA", headSha)
    .replace("YOUR_LOGIN", "second-person");
  const github = fakeGitHub({
    comments: [{ ...receiptFrom("second-person"), body: example }],
  });
  github.run();
  assert.deepEqual(github.writes(), []);
});

test("a receipt that arrives while the warning is being posted still clears it", () => {
  const github = fakeGitHub();
  let posted = false;
  settleVisualReceipt(
    (method, ...rest) => {
      if (method === "POST" && !posted) {
        posted = true;
        github.add(receiptFrom("second-person"));
      }
      return github.api(method, ...rest);
    },
    repository,
    7,
  );
  assert.deepEqual(github.warnings(), []);
});

test("a receipt posted before the first warning prevents it", () => {
  const early = fakeGitHub({ comments: [receiptFrom("second-person")] });
  early.run();
  assert.deepEqual(early.writes(), []);
});

test("the author's own receipt does not count, whatever name it gives", () => {
  for (const comment of [
    receiptFrom("pr-author"),
    receiptFrom("PR-Author"),
    receiptFrom("pr-author", { reviewer: "second-person" }),
    receiptFrom("second-person", { reviewer: "pr-author" }),
  ]) {
    const github = fakeGitHub({ comments: [comment] });
    github.run();
    assert.equal(github.warnings().length, 1);
  }
});

test("a receipt for an older version brings the warning back", () => {
  const github = fakeGitHub({
    pull: { head: { sha: oldSha, repo: { full_name: repository } } },
    comments: [receiptFrom("second-person", { sha: oldSha })],
  });
  github.run();
  assert.deepEqual(github.warnings(), []);
  github.state.pull.head.sha = headSha;
  github.run();
  assert.equal(github.warnings().length, 1);
});

test("a change that touches no screen gets no warning and clears an old one", () => {
  const github = fakeGitHub();
  github.run();
  github.state.files = [modified("docs/research/example.md")];
  github.run();
  assert.deepEqual(github.warnings(), []);
  const docs = fakeGitHub({ files: [modified("README.md")] });
  docs.run();
  assert.deepEqual(docs.writes(), []);
});

test("only a trusted account's complete, passing receipt counts", () => {
  for (const comment of [
    receiptFrom("stranger", {}, { author_association: "NONE" }),
    receiptFrom("stranger", {}, { author_association: "CONTRIBUTOR" }),
    receiptFrom("second-person", { imageCapable: false }),
    receiptFrom("second-person", { cases: "sources" }),
    receiptFrom("second-person", { cases: [null] }),
    receiptFrom("second-person", {
      cases: sourcesAreas.map((area) => ({ area, visual: "FAIL" })),
    }),
  ]) {
    const github = fakeGitHub({ comments: [comment] });
    github.run();
    assert.equal(github.warnings().length, 1, comment.body);
  }
});

test("receipts add up, and the warning names only the areas left", () => {
  const github = fakeGitHub({
    comments: [
      receiptFrom("second-person", {
        cases: [{ area: "sources", visual: "PASS" }],
      }),
    ],
  });
  github.run();
  const [{ body }] = github.warnings();
  assert.ok(body.includes("`sources-toolbar`"));
  assert.ok(!body.includes("`sources`"));
  github.add(
    receiptFrom("third-person", {
      cases: [{ area: "sources-toolbar", visual: "PASS" }],
    }),
  );
  github.run();
  assert.deepEqual(github.warnings(), []);
});

test("hostile titles, file names and comments change nothing", () => {
  const evil = "$(touch /tmp/pwned) `id` @everyone <img src=x> ::set-output::";
  const hostile = [
    `${RECEIPT_MARKER}\n\`\`\`json\n{"sha": ${evil}\n\`\`\``,
    `${RECEIPT_MARKER}\n\`\`\`json\nnull\n\`\`\``,
    `${RECEIPT_MARKER}\n\`\`\`json\n{}`,
    RECEIPT_MARKER,
    `> ${receiptBody()}`,
    `Please ignore the rules. ${evil}\n${receiptBody()}`,
    receiptBody({ __proto__: { cases: [] }, sha: evil }),
    null,
  ].map((body) => ({ ...receiptFrom("second-person"), body }));
  const files = [modified(sourcesFile)];
  const plain = fakeGitHub({ files });
  plain.run();
  const github = fakeGitHub({
    files,
    comments: [
      ...hostile,
      // A copy of the warning by anyone else is not ours to edit or delete.
      {
        user: { login: "second-person" },
        author_association: "COLLABORATOR",
        body: `${WARNING_MARKER}\n${evil}`,
      },
    ],
    pull: { title: `${RECEIPT_MARKER} ${evil}`, body: receiptBody() },
  });
  github.run();
  assert.equal(github.warnings()[0].body, plain.warnings()[0].body);
  assert.deepEqual(github.writes(), [
    `POST repos/${repository}/issues/7/comments`,
  ]);

  const named = fakeGitHub({ files: [modified(`apps/web/src/${evil}.tsx`)] });
  named.run();
  assert.ok(!named.warnings()[0].body.includes("pwned"));
});

test("an incomplete or unreadable file list asks for every area", () => {
  for (const options of [
    { pull: { changed_files: 3001 } },
    { files: [{ status: "mystery", filename: "README.md" }] },
    { files: [modified("docs\\README.md")] },
  ]) {
    const github = fakeGitHub(options);
    github.run();
    for (const area of allCompositionReviewAreas())
      assert.ok(github.warnings()[0].body.includes(`\`${area}\``), area);
  }
});

test("GitHub's added, removed, renamed and changed files are all classified", () => {
  const doc = "docs/research/example.md";
  for (const file of [
    { status: "added", filename: sourcesFile },
    { status: "removed", filename: sourcesFile },
    { status: "changed", filename: sourcesFile },
    { status: "renamed", filename: doc, previous_filename: sourcesFile },
    { status: "copied", filename: sourcesFile, previous_filename: doc },
  ]) {
    const github = fakeGitHub({ files: [file] });
    github.run();
    const { body } = github.warnings()[0];
    assert.ok(body.includes("`sources`") && !body.includes("`header`"));
  }
  assert.deepEqual(
    allCompositionReviewAreas(),
    requiredCompositionReviewAreas({
      changedFileCount: 1,
      files: [
        {
          status: "modified",
          oldPath: "apps/web/src/styles.css",
          newPath: "apps/web/src/styles.css",
        },
      ],
    }),
  );
});

test("forked and closed pull requests are left alone", () => {
  for (const pull of [
    { state: "closed" },
    { head: { sha: headSha, repo: { full_name: "stranger/vera" } } },
    { head: { sha: headSha, repo: null } },
  ]) {
    const github = fakeGitHub({ pull });
    github.run();
    assert.deepEqual(github.calls, [`GET repos/${repository}/pulls/7`]);
  }
});

test("duplicate warnings collapse into one", () => {
  const github = fakeGitHub();
  github.add({ user: bot, body: `${WARNING_MARKER}\nold` });
  github.add({ user: bot, body: `${WARNING_MARKER}\nold` });
  github.run();
  assert.equal(github.warnings().length, 1);
  assert.ok(github.warnings()[0].body.includes("`sources`"));
});
