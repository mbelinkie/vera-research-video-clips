// The Test workflow splits Check and Design fidelity into parallel jobs. These
// tests prove the split loses nothing and that the final jobs fail closed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  requireExactPartition,
  workspaceShards,
} from "./check-browser-shards.mjs";
import { mergeReports, mergeShards } from "./merge-fidelity-shards.mjs";
import {
  REPOSITORY_ROOT,
  loadFidelityInputs,
  selectPairs,
} from "./visual-fidelity.mjs";

const workflow = await readFile(
  path.join(REPOSITORY_ROOT, ".github/workflows/test.yml"),
  "utf8",
);
const jobs = new Map(
  workflow
    .split("\njobs:\n")[1]
    .split(/^(?= {2}[\w-]+:\n)/m)
    .filter((text) => /^ {2}[\w-]+:\n/.test(text))
    .map((text) => [/^ {2}([\w-]+):/.exec(text)[1], text]),
);
const { regions } = await loadFidelityInputs();
const all = selectPairs(regions.regions);
const id = ({ region, viewport }) => `${region} ${viewport}`;

test("the workflow has exactly the expected jobs and Check needs every part", () => {
  assert.deepEqual(
    [...jobs.keys()],
    [
      "core",
      "browser",
      "signed-in",
      "check",
      "fidelity-shard",
      "design-fidelity",
      "docs-review",
    ],
  );
  const check = jobs.get("check");
  assert.match(check, /^ {4}name: Check$/m);
  assert.match(check, /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  assert.match(check, /^ {4}needs: \[core, browser, signed-in\]$/m);
  const fidelity = jobs.get("design-fidelity");
  assert.match(fidelity, /^ {4}name: Design fidelity$/m);
  assert.match(fidelity, /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  assert.match(fidelity, /^ {4}needs: \[fidelity-shard\]$/m);
  assert.match(fidelity, /^ {10}name: design-fidelity$/m);
  for (const part of ["core", "browser", "signed-in", "fidelity-shard"])
    assert.doesNotMatch(
      jobs.get(part),
      /^ {4}if:|continue-on-error/m,
      `${part} must always run and report its real result`,
    );
});

test("Check passes only when every part succeeded", () => {
  const script = /run: \|\n([\s\S]+)$/.exec(jobs.get("check"))[1];
  const run = (results) =>
    spawnSync("bash", ["-e", "-c", script], {
      env: {
        ...process.env,
        NEEDS: JSON.stringify(
          Object.fromEntries(
            Object.entries(results).map(([name, result]) => [
              name,
              { result, outputs: {} },
            ]),
          ),
        ),
      },
      encoding: "utf8",
    }).status;
  const good = { core: "success", browser: "success", "signed-in": "success" };
  assert.equal(run(good), 0);
  for (const part of Object.keys(good))
    for (const result of ["failure", "cancelled", "skipped"])
      assert.equal(run({ ...good, [part]: result }), 1, `${part} ${result}`);
  assert.equal(run({}), 1);
});

test("the fidelity shards cover every region and viewport exactly once", () => {
  const job = jobs.get("fidelity-shard");
  const list = (name) =>
    JSON.parse(new RegExp(`^ {8}${name}: (\\[.*\\])$`, "m").exec(job)[1]);
  assert.match(
    job,
    /fidelity:gate -- --viewport \$\{\{ matrix\.viewport \}\} --shard \$\{\{ matrix\.shard \}\}\n/,
  );
  const sharded = list("viewport").flatMap((viewport) =>
    list("shard").flatMap((shard) =>
      selectPairs(regions.regions, { onlyViewports: [viewport], shard }),
    ),
  );
  assert.deepEqual(sharded.map(id), all.map(id));
  assert.equal(new Set(sharded.map(id)).size, all.length);
  assert.equal(
    all.length,
    regions.regions.reduce((sum, region) => sum + region.viewports.length, 0),
  );
});

test("--shard rejects anything but part/total", () => {
  for (const shard of ["0/2", "3/2", "1", "1/0", "a/b", "", true])
    assert.throws(
      () => selectPairs(regions.regions, { shard }),
      /--shard must look like/,
    );
});

test("the browser shard check reads the real workflow", () => {
  const { args, shards } = workspaceShards(workflow);
  assert.deepEqual(args, [
    "tests/e2e/workspace.spec.ts",
    "tests/e2e/research-catalog.spec.ts",
    "tests/e2e/stills.spec.ts",
    "tests/e2e/saved-page-words.spec.ts",
    "--project=chromium",
  ]);
  assert.deepEqual(
    shards,
    shards.map((_, index) => `${index + 1}/${shards.length}`),
  );
});

test("the browser shard check rejects a missing, repeated, unknown or empty shard", () => {
  const row = (title) => ({
    project: "chromium",
    file: "a.spec.ts",
    parents: ["a.spec.ts"],
    title,
  });
  const [a, b, c] = ["a", "b", "c"].map(row);
  requireExactPartition([a, b, c], [[a, b], [c]]);
  assert.throws(
    () => requireExactPartition([a, b, c], [[a], [c]]),
    /exactly once/,
  );
  assert.throws(
    () => requireExactPartition([a, b], [[a, b], [b]]),
    /exactly once/,
  );
  assert.throws(() => requireExactPartition([a], [[a], [c]]), /exactly once/);
  assert.throws(() => requireExactPartition([a], [[a], []]), /empty/);
  assert.throws(() => requireExactPartition([], []), /empty/);
});

const pairs = [
  { region: "one", viewport: "1280x800" },
  { region: "two", viewport: "1280x800" },
];
const result = (pair, extra = {}) => ({
  ...pair,
  status: "locked",
  selfCheck: { pass: true, summary: "0 px" },
  app: { measured: true, pass: true, summary: "identical" },
  ...extra,
});
const report = (results, extra = {}) => ({
  schemaVersion: 1,
  pass: true,
  failures: [],
  designRenders: 3,
  environment: { chromium: "1", chromiumRevision: "1" },
  font: { interAvailable: true },
  references: { pass: true, checked: [] },
  results,
  ...extra,
});
const shard = (name, value) => ({ name, report: value });

test("merging passing shards gives one passing report in map order", () => {
  const merged = mergeReports(pairs, [
    shard("b", report([result(pairs[1])])),
    shard("a", report([result(pairs[0])])),
  ]);
  assert.equal(merged.pass, true);
  assert.equal(merged.schemaVersion, 1);
  assert.deepEqual(
    merged.results.map(({ region }) => region),
    ["one", "two"],
  );
});

test("the merge fails on lost, repeated, unknown, failed or mismatched evidence", () => {
  const one = report([result(pairs[0])]);
  const two = report([result(pairs[1])]);
  const cases = [
    [[shard("a", one)], /two at 1280x800: not measured/],
    [[shard("a", one), shard("b", null)], /b: no readable report/],
    [[shard("a", one), shard("b", two), shard("c", two)], /more than once/],
    [
      [
        shard("a", one),
        shard(
          "b",
          report([result(pairs[1]), result({ ...pairs[1], region: "x" })]),
        ),
      ],
      /x at 1280x800: not in the region map/,
    ],
    [
      [
        shard("a", one),
        shard("b", { ...two, pass: false, failures: ["no Inter"] }),
      ],
      /no Inter/,
    ],
    [
      [shard("a", one), shard("b", { ...two, pass: false })],
      /b: failed without naming/,
    ],
    [
      [
        shard("a", one),
        shard("b", report([result(pairs[1], { app: { pass: false } })])),
      ],
      /two at 1280x800: locked region no longer matches/,
    ],
    [
      [shard("a", one), shard("b", { ...two, environment: { chromium: "2" } })],
      /Chromium differs/,
    ],
    [
      [shard("a", one), shard("b", { ...two, references: { pass: true } })],
      /references differ/,
    ],
  ];
  for (const [shards, message] of cases) {
    const merged = mergeReports(pairs, shards);
    assert.notEqual(merged.pass, true);
    assert.match(merged.failures.join("\n"), message);
  }
});

test("mergeShards writes one evidence folder, and fails with no shards", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "vera-fidelity-merge-"));
  const from = path.join(directory, "shards");
  const to = path.join(directory, "merged");
  try {
    assert.equal(await mergeShards(from, to), 1);
    const half = Math.floor(all.length / 2);
    for (const [name, part] of [
      ["shard-0", all.slice(0, half)],
      ["shard-1", all.slice(half)],
    ]) {
      const results = part.map((pair) =>
        result(pair, { kind: "part", reference: "d/e", authority: "d" }),
      );
      for (const { region, viewport } of part) {
        const folder = path.join(from, name, viewport, region);
        await mkdir(folder, { recursive: true });
        await writeFile(
          path.join(folder, "design.png"),
          id({ region, viewport }),
        );
      }
      await writeFile(
        path.join(from, name, "report.json"),
        JSON.stringify(report(results)),
      );
    }
    assert.equal(await mergeShards(from, to), 0);
    const merged = JSON.parse(
      await readFile(path.join(to, "report.json"), "utf8"),
    );
    assert.deepEqual(merged.results.map(id), all.map(id));
    for (const pair of all) {
      assert.equal(
        await readFile(
          path.join(to, pair.viewport, pair.region, "design.png"),
          "utf8",
        ),
        id(pair),
      );
      assert.ok(
        (
          await readFile(
            path.join(to, pair.viewport, "contact-sheet.html"),
            "utf8",
          )
        ).includes(`src="${encodeURIComponent(pair.region)}/design.png"`),
      );
    }
    assert.match(await readFile(path.join(to, "summary.md"), "utf8"), /: pass/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("main is tested by the schedule, not after every merge (#943)", async () => {
  assert.match(
    workflow,
    /^on:\n {2}pull_request:\n {2}workflow_dispatch:\n\n/m,
  );
  assert.match(
    workflow,
    /^concurrency:\n {2}group: test-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
  );
  const starter = await readFile(
    path.join(REPOSITORY_ROOT, ".github/workflows/main-test.yml"),
    "utf8",
  );
  assert.match(starter, /^ {2}schedule:\n {4}- cron: "53 \*\/3 \* \* \*"$/m);
  assert.match(starter, /^ {2}push:\n {4}branches:\n {6}- main$/m);
  assert.match(
    starter,
    /^permissions:\n {2}actions: write\n {2}contents: read\n\n/m,
  );
  assert.match(
    starter,
    /^ {10}decision=\$\(node scripts\/main-run-due\.mjs "\$GITHUB_EVENT_NAME" "\$head" <<<"\$runs"\)$/m,
  );
  assert.match(starter, /^ {10}gh workflow run test\.yml --ref main$/m);
});

test("a PR changing any shared cloud host entry point or dependency runs both apps", async () => {
  const bothApps = await readFile(
    path.join(REPOSITORY_ROOT, ".github/workflows/both-apps.yml"),
    "utf8",
  );
  const pathFilters =
    /^ {2}pull_request:\n {4}paths:\n((?: {6}- [^\n]+\n)+)/m.exec(bothApps);
  assert.ok(pathFilters, "both-apps.yml must declare pull_request.paths");
  const paths = pathFilters[1]
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(8));
  for (const file of [
    "shared-main.ts",
    "runtime.ts",
    "shared-http-admission.ts",
    "pilot-operations.ts",
    "usage-control.ts",
    "usage-limits.ts",
  ]) {
    const changedPath = `apps/cloud-api/src/${file}`;
    assert.ok(
      paths.includes(changedPath),
      `A PR touching only ${changedPath} must trigger both apps`,
    );
  }
});
