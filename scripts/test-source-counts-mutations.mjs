// Synthetic regression verification, only in the managed disposable checkout.
// No live data, network services, or authorization changes.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("status", "--porcelain")
)
  throw new Error("Require clean managed disposable Linux checkout");
const candidate = git("rev-parse", "HEAD");
const red = "3a19aad4a5f0c5f1276139d73fe04dc681a9f6c4";
const root = mkdtempSync(join(tmpdir(), "vera304-mutations-"));
const report = join(root, "report.json");
const api = "apps/cloud-api/src/library.test.ts";
const query = "packages/catalog/src/library-queries.ts";
const countTest = "returns exact per-source logged counts";
const totalTest = "returns exact whole-project source totals";
const client = "apps/web/src/research-library-data.test.ts";
const date = "apps/web/src/lifted/sources-row-values.test.ts";
const cases = [
  [
    "legacy inclusion",
    query,
    "FROM project_library_items i\n             WHERE",
    "FROM library_items i\n             WHERE",
    api,
    countTest,
  ],
  [
    "source count correlation",
    query,
    "AND i.source_id = page.id",
    "AND i.source_id IS NOT NULL",
    api,
    countTest,
  ],
  [
    "project count correlation",
    query,
    "i.project_id = page.project_id",
    "i.project_id IS NOT NULL",
    api,
    countTest,
  ],
  [
    "hidden total above page",
    query,
    "count(*) FILTER (WHERE hidden_at IS NOT NULL)::integer AS hidden",
    "LEAST(count(*) FILTER (WHERE hidden_at IS NOT NULL), 100)::integer AS hidden",
    api,
    totalTest,
  ],
  [
    "mixed kinds across topic filters",
    query,
    "AND i.source_id = page.id",
    "AND i.source_id = page.id AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM project_library_item_topics it JOIN clip_tags t ON t.id=it.tag_id AND t.project_id=i.project_id WHERE it.item_id=i.id AND t.normalized_name=$3))",
    api,
    countTest,
  ],
  [
    "opt-in response",
    query,
    "AS logged_counts",
    "AS omitted_counts",
    api,
    countTest,
  ],
  [
    "ordering",
    query,
    "ORDER BY counts.first_pos",
    "ORDER BY counts.first_pos DESC",
    api,
    countTest,
  ],
  [
    "tie ordering",
    query,
    "ORDER BY i.created_at DESC, i.id) AS pos",
    "ORDER BY i.created_at DESC, i.id DESC) AS pos",
    api,
    countTest,
  ],
  [
    "missing opt-in response rejected",
    "apps/web/src/research-library-data.ts",
    'throw new Error("Logged counts were missing from the Sources response.");',
    "return { ...row, loggedCounts: [] };",
    client,
    "rejects omitted counts",
  ],
  [
    "unknown date",
    "apps/web/src/lifted/sources-row-values.ts",
    "hasDate: Boolean(date)",
    "hasDate: true",
    date,
    "omits both Added",
  ],
];
function run(suite, name, expected) {
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      suite,
      "-t",
      name,
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  const json = JSON.parse(readFileSync(report, "utf8"));
  const assertions = json.testResults.flatMap(
    (file) => file.assertionResults ?? [],
  );
  const match = assertions.find(
    (test) =>
      test.fullName.includes(name) &&
      test.status === (expected ? "failed" : "passed"),
  );
  if (
    !match ||
    result.status !== (expected ? 1 : 0) ||
    (expected && !match.failureMessages.some(expected))
  )
    throw new Error("Unexpected test outcome: " + name);
  if (expected) console.log(match.failureMessages.join("\n"));
}
const assertion = (message) =>
  /^AssertionError:/.test(message) ||
  /^Error: promise resolved [\s\S]* instead of rejecting\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  );
try {
  if (git("diff", "--name-only", red, candidate, "--", "package-lock.json"))
    throw new Error("Red baseline has different locked dependencies");
  try {
    git("checkout", "--detach", red);
    if (git("rev-parse", "HEAD") !== red || git("status", "--porcelain"))
      throw new Error("Red baseline is not exact and clean");
    run(
      api,
      countTest,
      (message) =>
        assertion(message) &&
        /400/.test(message) &&
        /includeLoggedCounts/.test(message),
    );
    console.log("RED demonstrated at " + red);
  } finally {
    git("checkout", "--detach", candidate);
  }
  for (const [label, file, before, after, suite, name] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw new Error("Mutation anchor changed: " + label);
    try {
      writeFileSync(file, original.replace(before, after));
      run(suite, name, assertion);
      console.log("REJECTED: " + label);
    } finally {
      writeFileSync(file, original);
    }
  }
  for (const [suite, name] of [
    [api, countTest],
    [api, totalTest],
    [client, "rejects omitted counts"],
    [date, "omits both Added"],
  ])
    run(suite, name, null);
} finally {
  rmSync(root, { recursive: true, force: true });
}
if (git("rev-parse", "HEAD") !== candidate || git("status", "--porcelain"))
  throw new Error("Mutation restoration left a dirty checkout");
console.log(
  "All synthetic mutations rejected and restored; targeted tests pass at " +
    candidate,
);
