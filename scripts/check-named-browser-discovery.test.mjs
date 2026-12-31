import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  checkNamedBrowserDiscovery,
  discoveryTimeoutMs,
} from "./check-named-browser-discovery.mjs";
import {
  namedChecks,
  namedBrowserArgs,
  getNamedCheck,
} from "./named-browser-checks.mjs";
import { runNamedBrowserCheck } from "./run-named-browser-check.mjs";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "vera-named-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reportFor(check, cases = check.expected) {
  const files = new Map();
  for (const { file, title, project, describe } of cases) {
    if (!files.has(file))
      files.set(file, { title: file, specs: [], suites: [] });
    let parent = files.get(file);
    if (describe) {
      let child = parent.suites.find((s) => s.title === describe);
      if (!child) {
        child = { title: describe, specs: [] };
        parent.suites.push(child);
      }
      parent = child;
    }
    parent.specs.push({ file, title, tests: [{ projectName: project }] });
  }
  return { errors: [], suites: [...files.values()] };
}

test("preflight lists all five sequentially with exact shared selection, isolated reports and bounded time", () => {
  const paths = [];
  const logs = [];
  const baseEnv = {
    CI: "false",
    VERA274_NATIVE: "1",
    VERA48_TEST_PG_URL: "synthetic",
    VITE_MANAGED_RESEARCH: "true",
    PLAYWRIGHT_JSON_OUTPUT_FILE: "stale.json",
    OTHER: "preserved",
  };
  checkNamedBrowserDiscovery({
    baseEnv,
    log: (line) => logs.push(line),
    spawn(exe, args, options) {
      const check = namedChecks[paths.length];
      assert.equal(exe, process.execPath);
      assert.deepEqual(args, [
        ...namedBrowserArgs(check),
        "--list",
        "--reporter=json",
      ]);
      assert.equal(options.timeout, 30_000);
      assert.equal(options.timeout, discoveryTimeoutMs);
      assert.equal(options.killSignal, "SIGKILL");
      assert.equal(options.stdio, "ignore");
      assert.equal(
        options.env.CI,
        check.id === "source-dedup" ? "true" : "false",
      );
      assert.equal(
        options.env.VITE_MANAGED_RESEARCH,
        check.id === "attribution" ? "false" : "true",
      );
      assert.equal(options.env.VERA274_NATIVE, undefined);
      assert.equal(options.env.VERA48_TEST_PG_URL, undefined);
      assert.equal(options.env.OTHER, "preserved");
      const path = options.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
      assert.notEqual(path, "stale.json");
      assert.ok(!existsSync(path));
      assert.ok(paths.every((p) => !existsSync(dirname(p))));
      paths.push(path);
      writeFileSync(path, JSON.stringify(reportFor(check)));
      return { status: 0 };
    },
  });
  assert.equal(new Set(paths).size, 5);
  assert.ok(paths.every((p) => !existsSync(dirname(p))));
  assert.equal(baseEnv.VERA274_NATIVE, "1");
  assert.equal(baseEnv.PLAYWRIGHT_JSON_OUTPUT_FILE, "stale.json");
  for (const check of namedChecks) {
    assert.ok(
      logs.some((line) =>
        line.includes(check.id + ": discovered " + check.expected.length),
      ),
    );
    assert.ok(logs.some((line) => line.includes(check.id + ": elapsed")));
  }
  assert.ok(logs.some((line) => line.includes("filter: config grep")));
});

const expiry = getNamedCheck("session-expiry");
for (const [name, result, contents, pattern] of [
  [
    "stale selector",
    { status: 1 },
    JSON.stringify(reportFor(expiry, [])),
    /child exit: 1.*expected 18, discovered 0.*different account.*revoked access/,
  ],
  [
    "partial match",
    { status: 0 },
    JSON.stringify(reportFor(expiry, expiry.expected.slice(0, 1))),
    /expected 18, discovered 1.*missing:.*revoked access/,
  ],
  [
    "nonzero even with matching report",
    { status: 2 },
    JSON.stringify(reportFor(expiry)),
    /child exit: 2/,
  ],
  [
    "timeout",
    {
      status: null,
      signal: "SIGKILL",
      error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    },
    undefined,
    /ETIMEDOUT.*SIGKILL.*missing list report.*required identities/,
  ],
  [
    "spawn failure",
    {
      status: null,
      error: Object.assign(new Error("missing"), { code: "ENOENT" }),
    },
    undefined,
    /child error: ENOENT/,
  ],
  [
    "signal",
    { status: null, signal: "SIGTERM" },
    JSON.stringify(reportFor(expiry)),
    /child signal: SIGTERM/,
  ],
  ["missing report", { status: 0 }, undefined, /missing list report/],
  [
    "bad JSON",
    { status: 0 },
    "{ private receipt excerpt",
    /invalid JSON list report/,
  ],
  [
    "report errors",
    { status: 0 },
    JSON.stringify({
      ...reportFor(expiry),
      errors: [{ message: "private data" }],
    }),
    /discovery reported errors/,
  ],
]) {
  test("preflight fails closed: " + name, () => {
    let path;
    let count = 0;
    const logs = [];
    assert.throws(
      () =>
        checkNamedBrowserDiscovery({
          checks: [expiry, getNamedCheck("attribution")],
          log: (line) => logs.push(line),
          spawn(_exe, _args, options) {
            count++;
            path = options.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
            if (contents !== undefined) writeFileSync(path, contents);
            return result;
          },
        }),
      (error) => {
        assert.match(error.message, /^session-expiry:/);
        assert.match(error.message, pattern);
        assert.doesNotMatch(
          error.message,
          /private receipt excerpt|private data/,
        );
        return true;
      },
    );
    assert.equal(count, 1);
    assert.ok(!existsSync(dirname(path)));
    assert.ok(logs.some((line) => line.includes("elapsed")));
  });
}

test("preflight CLI exits nonzero on missing report without launching browser", (t) => {
  const root = scratch(t);
  const fake = join(root, "node_modules/@playwright/test/cli.js");
  mkdirSync(dirname(fake), { recursive: true });
  writeFileSync(fake, "process.exit(0);");
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("./check-named-browser-discovery.mjs", import.meta.url),
      ),
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Named browser discovery failed: source-dedup: missing list report/,
  );
});

test("actual source-dedup deletes stale artifact, executes original flags and independently verifies the fresh result", (t) => {
  const root = scratch(t);
  const path = join(root, "test-results/source-dedup.json");
  mkdirSync(dirname(path));
  writeFileSync(path, "stale");
  const calls = [];
  runNamedBrowserCheck("source-dedup", {
    root,
    baseEnv: { CI: "false", OTHER: "kept" },
    spawn(exe, args, options) {
      assert.equal(exe, process.execPath);
      assert.equal(options.cwd, root);
      assert.equal(options.stdio, "inherit");
      assert.equal(options.env.OTHER, "kept");
      if (!calls.length) {
        assert.ok(!existsSync(path));
        assert.equal(options.env.CI, "true");
        assert.equal(
          options.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
          "test-results/source-dedup.json",
        );
        writeFileSync(path, "new");
      } else {
        assert.equal(readFileSync(path, "utf8"), "new");
        assert.equal(options.env.CI, "false");
        assert.equal(options.env.PLAYWRIGHT_JSON_OUTPUT_FILE, undefined);
      }
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.deepEqual(calls, [
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      "Research #275 simultaneous contributor adds and source navigation$",
      "--workers=1",
      "--reporter=line,json",
    ],
    [
      "scripts/check-source-dedup-browser-report.mjs",
      "test-results/source-dedup.json",
    ],
  ]);
});

test("actual source-dedup cannot run verifier after failed child or accept a failed verifier", (t) => {
  const root = scratch(t);
  for (const failAt of [1, 2]) {
    let calls = 0;
    assert.throws(
      () =>
        runNamedBrowserCheck("source-dedup", {
          root,
          spawn() {
            calls++;
            return { status: calls === failAt ? 1 : 0 };
          },
        }),
      /Browser command failed/,
    );
    assert.equal(calls, failAt);
  }
});

test("actual session-expiry and attribution preserve defaults, environment and nonzero failure", () => {
  for (const [id, expected] of [
    [
      "session-expiry",
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "--config",
        "playwright.auth.config.ts",
        "--grep",
        "RS-DF-22 rebuilt Capture Frame|#1025|RS-772|850 a brief connection failure|967 failed sign-out|#1072",
      ],
    ],
    [
      "attribution",
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "--config",
        "playwright.attribution.config.ts",
      ],
    ],
  ]) {
    assert.throws(
      () =>
        runNamedBrowserCheck(id, {
          baseEnv: { VITE_MANAGED_RESEARCH: "true", OTHER: "kept" },
          spawn(_exe, args, options) {
            assert.deepEqual(args, expected);
            assert.equal(
              options.env.VITE_MANAGED_RESEARCH,
              id === "attribution" ? "false" : "true",
            );
            assert.equal(options.env.OTHER, "kept");
            assert.equal(options.stdio, "inherit");
            return { status: null, signal: "SIGTERM" };
          },
        }),
      /Browser command failed.*SIGTERM/,
    );
  }
  assert.throws(
    () => runNamedBrowserCheck("research-276"),
    /Unsupported actual browser check/,
  );
});

test("required Check wiring preflights before install and preserves all actual steps", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/test.yml", import.meta.url),
    "utf8",
  ).split("\n  fidelity-shard:")[0];
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  const install =
    "run: npx --no-install playwright install --with-deps chromium";
  // Each part of Check keeps its steps, in this order.
  const parts = {
    core: ["run: npm run check"],
    browser: [
      install,
      '- name: Workspace browser tests\n        run: npm run test:e2e -- tests/e2e/workspace.spec.ts tests/e2e/research-catalog.spec.ts tests/e2e/stills.spec.ts tests/e2e/saved-page-words.spec.ts --project=chromium --shard=${{ matrix.shard }}\n        env:\n          VITE_BROWSER_AUTH: "false"\n          VITE_MANAGED_RESEARCH: "false"',
    ],
    "signed-in": [
      "- name: Verify named browser test discovery\n        timeout-minutes: 3\n        run: npm run test:browser-selectors:ci",
      "- name: Verify the browser shards cover every test once\n        timeout-minutes: 3\n        run: npm run test:browser-shards:ci",
      install,
      "- name: Concurrent contributor adds and source navigation (#275)\n        run: npm run test:source-dedup:browser",
      "- name: Signed-in Research #276 live arrivals (PGlite)\n        run: npm run test:research-276:ci",
      "- name: Session expiry draft recovery (HTTPS BFF)\n        run: node scripts/run-named-browser-check.mjs session-expiry",
      "- name: Imported Library provenance (#293)\n        run: node scripts/run-named-browser-check.mjs research-293",
      '- name: Signed-in browser session tests (attribution)\n        run: node scripts/run-named-browser-check.mjs attribution\n        env:\n          VITE_MANAGED_RESEARCH: "false"',
    ],
  };
  for (const [part, entries] of Object.entries(parts)) {
    const job = workflow.split(`\n  ${part}:\n`)[1].split(/\n {2}[\w-]+:\n/)[0];
    let last = -1;
    for (const entry of entries) {
      const next = job.indexOf(entry);
      assert.ok(next > last, `${part}: missing or out of order: ${entry}`);
      last = next;
    }
  }
  assert.doesNotMatch(
    workflow,
    /continue-on-error|passWithNoTests|RS-DF-22 rebuilt Capture Frame/,
  );
  assert.equal(
    manifest.scripts["test:source-dedup:browser"],
    "node scripts/run-named-browser-check.mjs source-dedup",
  );
  assert.equal(
    manifest.scripts["test:research-276:ci"],
    "node scripts/test-research-276-ci.mjs",
  );
  assert.equal(
    manifest.scripts["test:browser-selectors:ci"],
    "node scripts/check-named-browser-discovery.mjs",
  );
  assert.match(
    manifest.scripts.test,
    /scripts\/named-browser-checks\.test\.mjs/,
  );
  assert.match(
    manifest.scripts.test,
    /scripts\/check-named-browser-discovery\.test\.mjs/,
  );
  const live = readFileSync(
    new URL("./test-research-276-ci.mjs", import.meta.url),
    "utf8",
  );
  assert.match(live, /getNamedCheck\("research-276"\)/);
  assert.match(live, /namedBrowserArgs\(check\), "--reporter=line,json"/);
  assert.match(live, /namedBrowserEnv\(check\)/);
  assert.match(live, /const receipts = verifyResearch276Report\(/);
  assert.doesNotMatch(live, /--grep|Research #276 live arrivals/);
});
