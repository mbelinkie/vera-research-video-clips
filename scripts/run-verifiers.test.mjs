import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./run-verifiers.mjs", import.meta.url));
test("exits nonzero and names the script when one verifier fails", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
  try {
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        private: true,
        scripts: {
          "test:a-fail:postgres": "node fail.mjs",
          "test:b-pass:postgres": "node pass.mjs",
          "test:aws:fake": "node unexpected.mjs",
        },
      }),
    );
    writeFileSync(join(cwd, "fail.mjs"), "process.exitCode = 7;\n");
    writeFileSync(join(cwd, "pass.mjs"), 'console.log("SECOND RAN");\n');
    const child = spawnSync(process.execPath, [cli, "--group", "postgres"], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.match(child.stdout, /test:a-fail:postgres[^\n]*FAIL[^\n]*7/u);
    assert.match(child.stdout, /test:b-pass:postgres[^\n]*PASS/u);
    assert.match(child.stdout, /SECOND RAN/u);
    assert.doesNotMatch(child.stdout, /test:aws:fake/u);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

import {
  assertMutationCheckout,
  cleanupOwnedTemp,
  discover,
  runChild,
  runVerifiers,
  selectVerifiers,
  verifierEnv,
} from "./run-verifiers.mjs";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const fixtureScripts = {
  "test:z:mutations": "node z.mjs",
  "test:a:postgres": "node a.mjs",
  "test:new:postgres": "node b.mjs",
  "test:verifiers": "node runner.mjs",
  "test:aws:s3": "node aws.mjs",
  "test:research:native": "node native.mjs",
};

test("discovers current and future registered names, PG first", () => {
  assert.deepEqual(discover(fixtureScripts), [
    { name: "test:a:postgres", group: "postgres" },
    { name: "test:new:postgres", group: "postgres" },
    { name: "test:z:mutations", group: "mutations" },
  ]);
  assert.deepEqual(selectVerifiers(fixtureScripts, ["--group", "mutations"]), [
    { name: "test:z:mutations", group: "mutations" },
  ]);
  assert.deepEqual(
    selectVerifiers(fixtureScripts, ["--only", "test:new:postgres"]),
    [{ name: "test:new:postgres", group: "postgres" }],
  );
});

test("rejects missing, repeated, conflicting, arbitrary and empty selections", () => {
  for (const args of [
    ["--only"],
    ["--group"],
    ["--group", "native"],
    ["--only", "test:aws:s3"],
    ["--only", "test:no:postgres"],
    ["--only", "test:a:postgres", "--group", "postgres"],
    ["--group", "postgres", "--group", "postgres"],
    ["--only", "test:a:postgres", "--only", "test:new:postgres"],
    ["--bad", "postgres"],
    ["test:a:postgres"],
    ["--only", "--group"],
  ])
    assert.throws(
      () => selectVerifiers(fixtureScripts, args),
      Error,
      args.join(" "),
    );
  assert.throws(() => selectVerifiers({}, []), /No matching verifier/);
});

test("CLI selects exactly one script and refuses invalid selections before running", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
  try {
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: {
          "test:a:postgres": "node a.mjs",
          "test:b:postgres": "node b.mjs",
        },
      }),
    );
    writeFileSync(join(cwd, "a.mjs"), 'console.log("FIRST RAN");\n');
    writeFileSync(join(cwd, "b.mjs"), 'console.log("SECOND RAN");\n');
    const invoke = (...args) =>
      spawnSync(process.execPath, [cli, ...args], {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
      });
    const chosen = invoke("--only", "test:b:postgres");
    assert.ifError(chosen.error);
    assert.equal(chosen.status, 0, chosen.stdout + chosen.stderr);
    assert.match(chosen.stdout, /SECOND RAN/);
    assert.doesNotMatch(chosen.stdout, /FIRST RAN/);
    const invalid = invoke("--group", "unknown");
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid/);
    assert.doesNotMatch(invalid.stdout, /RAN/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("standalone CLI help prints usage without requiring package.json", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
  try {
    const summary = join(cwd, "summary.md");
    writeFileSync(summary, "Existing summary\n");
    const result = spawnSync(process.execPath, [cli, "--help"], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });

    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /npm run test:verifiers --/u);
    assert.match(result.stdout, /node scripts\/run-verifiers\.mjs/u);
    assert.match(result.stdout, /--only <script>/u);
    assert.match(result.stdout, /--group/u);
    assert.match(result.stdout, /postgres/u);
    assert.match(result.stdout, /mutations/u);
    assert.match(result.stdout, /test:\*:postgres/u);
    assert.match(result.stdout, /test:\*:mutations/u);
    assert.match(result.stdout, /disposable checkout/u);
    assert.match(result.stdout, /\/tmp\/vera-validation-managed-\*/u);
    assert.match(result.stdout, /unprivileged Linux/u);
    assert.match(result.stdout, /physical, clean, detached/u);
    assert.match(result.stdout, /Vitest/u);
    assert.match(result.stdout, /VERA_GATE_EXECUTION/u);
    assert.doesNotMatch(result.stdout, /\| Script \|/u);
    assert.equal(existsSync(join(cwd, "package.json")), false);
    assert.equal(readFileSync(summary, "utf8"), "Existing summary\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("standalone CLI help has no verifier side effects and mixed help stays invalid", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
  try {
    const summary = join(cwd, "summary.md");
    const ran = join(cwd, "ran");
    writeFileSync(summary, "Existing summary\n");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        private: true,
        scripts: {
          "test:a:postgres": "node unexpected.mjs",
          "test:b:mutations": "node unexpected.mjs",
        },
      }),
    );
    writeFileSync(
      join(cwd, "unexpected.mjs"),
      'import { writeFileSync } from "node:fs"; writeFileSync("ran", "yes");\n',
    );
    const invoke = (...args) =>
      spawnSync(process.execPath, [cli, ...args], {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
      });
    const help = invoke("--help");
    assert.ifError(help.error);
    assert.equal(help.signal, null);
    assert.equal(help.status, 0, help.stdout + help.stderr);
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /--only <script>/u);
    assert.match(help.stdout, /--group/u);
    assert.match(help.stdout, /disposable checkout/u);
    assert.doesNotMatch(help.stdout, /\| Script \|/u);
    assert.equal(existsSync(ran), false);
    assert.equal(readFileSync(summary, "utf8"), "Existing summary\n");

    for (const args of [
      ["--help", "--group", "postgres"],
      ["--group", "postgres", "--help"],
      ["--only", "test:a:postgres", "--help"],
      ["--help", "--help"],
      ["--help", "anything"],
      ["-h"],
    ]) {
      const result = invoke(...args);
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, 1, args.join(" "));
      assert.notEqual(result.stderr, "");
      assert.doesNotMatch(result.stdout, /Usage:/u);
      assert.equal(existsSync(ran), false);
      assert.equal(readFileSync(summary, "utf8"), "Existing summary\n");
    }

    const bare = invoke();
    assert.ifError(bare.error);
    assert.equal(bare.signal, null);
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /managed Linux checkout/u);
    assert.equal(existsSync(ran), false);
    assert.equal(readFileSync(summary, "utf8"), "Existing summary\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("passes only safe fixture environment and unique temp directories", async () => {
  const dirs = [];
  const selected = discover(fixtureScripts).filter(
    (row) => row.group === "postgres",
  );
  const result = await runVerifiers(selected, {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      VERA_PAGE_PG_BIN: "/synthetic/bin",
      VERA_GATE_EXECUTION: "fixture",
      AWS_ACCESS_KEY_ID: "not-a-real-secret",
      PGHOST: "not-a-real-db",
      VERA245_TEST_PG_URL: "not-a-real-url",
      NODE_OPTIONS: "--inspect",
      FFMPEG_PATH: "/synthetic/ffmpeg",
    },
    print: () => {},
    run: async (_name, { env }) => {
      assert.equal(env.VERA_PAGE_PG_BIN, "/synthetic/bin");
      assert.equal(env.FFMPEG_PATH, "/synthetic/ffmpeg");
      assert.equal(env.VERA_GATE_EXECUTION, "fixture");
      assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
      assert.equal(env.PGHOST, undefined);
      assert.equal(env.VERA245_TEST_PG_URL, undefined);
      assert.equal(env.NODE_OPTIONS, undefined);
      assert.ok(existsSync(env.TMPDIR));
      dirs.push(env.TMPDIR);
      if (dirs.length === 2) assert.ok(!existsSync(dirs[0]));
      return { result: "PASS", code: 0 };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(new Set(dirs).size, 2);
  assert.ok(dirs.every((dir) => !existsSync(dir)));
  assert.deepEqual(verifierEnv({ GIT_DIR: "fake", PATH: "/bin" }), {
    PATH: "/bin",
  });
});

test(
  "timeout terminates a real process group, including a TERM-ignoring grandchild",
  { skip: process.platform !== "linux" },
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
    try {
      const marker = join(cwd, "child.pid");
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({
          scripts: { "test:slow:postgres": "node parent.mjs" },
        }),
      );
      writeFileSync(
        join(cwd, "parent.mjs"),
        `
      import { spawn } from "node:child_process";
      spawn(process.execPath, ["grandchild.mjs"], { stdio: "inherit" });
      setInterval(() => {}, 100);
    `,
      );
      writeFileSync(
        join(cwd, "grandchild.mjs"),
        `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {});
      writeFileSync("child.pid", String(process.pid));
      setInterval(() => {}, 100);
    `,
      );
      const result = await runChild("test:slow:postgres", {
        cwd,
        env: verifierEnv(),
        timeoutMs: 2000,
        graceMs: 100,
        reapMs: 2000,
        stdio: "ignore",
      });
      assert.equal(result.result, "TIMEOUT", JSON.stringify(result));
      assert.ok(!result.unsafe, JSON.stringify(result));
      const pid = readFileSync(marker, "utf8");
      const statPath = "/proc/" + pid + "/stat";
      if (existsSync(statPath)) {
        const stat = readFileSync(statPath, "utf8");
        assert.match(stat.slice(stat.lastIndexOf(")") + 2), /^[ZX] /u);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("spawn failure fails without hanging and ordinary failure does not stop selection", async () => {
  const missing = await runChild("test:missing:postgres", {
    cwd: process.cwd(),
    env: { PATH: "/nonexistent-verifier-bin" },
    timeoutMs: 2000,
    stdio: "ignore",
  });
  assert.equal(missing.result, "FAIL");
  assert.match(missing.error, /ENOENT/);
  const names = [];
  const selected = discover(fixtureScripts).filter(
    (row) => row.group === "postgres",
  );
  const result = await runVerifiers(selected, {
    print: () => {},
    run: async (name) => {
      names.push(name);
      return name === selected[0].name
        ? { result: "FAIL", code: 7 }
        : { result: "PASS", code: 0 };
    },
  });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(
    names,
    selected.map((row) => row.name),
  );
});

test("cleanup or checkout contamination fails closed and leaves later verifiers not run", async () => {
  const selected = discover(fixtureScripts).filter(
    (row) => row.group === "postgres",
  );
  const dirs = [];
  try {
    for (const stage of ["cleanup", "checkout"]) {
      let called = 0;
      const result = await runVerifiers(selected, {
        print: () => {},
        createTemp: () => {
          const dir = mkdtempSync(
            join(realpathSync(tmpdir()), "vera-verifier-"),
          );
          dirs.push(dir);
          return dir;
        },
        run: async () => {
          called++;
          return { result: "PASS", code: 0 };
        },
        cleanup: (dir) => {
          if (stage === "cleanup") throw Error("unsafe cleanup");
          cleanupOwnedTemp(dir);
        },
        afterEach: () => {
          if (stage === "checkout") throw Error("dirty checkout");
        },
      });
      assert.equal(result.exitCode, 1);
      assert.equal(called, 1);
      assert.deepEqual(
        result.rows.map((row) => row.result),
        ["FAIL", "NOT RUN"],
      );
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupt aborts current child and does not run the next verifier", async () => {
  const controller = new AbortController();
  const selected = discover(fixtureScripts).filter(
    (row) => row.group === "postgres",
  );
  const called = [];
  const result = await runVerifiers(selected, {
    signal: controller.signal,
    print: () => {},
    run: async (name) => {
      called.push(name);
      controller.abort();
      return { result: "FAIL", code: null, error: "Interrupted" };
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(called.length, 1);
  assert.deepEqual(
    result.rows.map((row) => row.result),
    ["FAIL", "NOT RUN"],
  );
});

test("mutation preflight refuses ordinary checkout and does not execute fixture", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
  try {
    assert.throws(
      () => assertMutationCheckout(cwd, { VERA_GATE_EXECUTION: "fixture" }),
      /managed Linux checkout/,
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: { "test:unsafe:mutations": "node unsafe.mjs" },
      }),
    );
    writeFileSync(join(cwd, "unsafe.mjs"), 'console.log("MUTATION RAN");\n');
    const result = spawnSync(process.execPath, [cli, "--group", "mutations"], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, VERA_GATE_EXECUTION: "fixture" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /managed Linux checkout/);
    assert.doesNotMatch(result.stdout, /MUTATION RAN/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("owned cleanup refuses unknown pid file and does not follow a symlink", () => {
  const parent = mkdtempSync(
    join(realpathSync(tmpdir()), "vera-verifier-fixture-"),
  );
  const root = mkdtempSync(join(realpathSync(tmpdir()), "vera-verifier-"));
  try {
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data", "postmaster.pid"), "untrusted\n");
    assert.throws(
      () => cleanupOwnedTemp(root),
      /Unverified PostgreSQL|Cannot prove PostgreSQL cleanup/,
    );
    assert.ok(existsSync(root));
    rmSync(join(root, "data"), { recursive: true });
    writeFileSync(join(parent, "untouched"), "keep");
    symlinkSync(parent, join(root, "external"));
    cleanupOwnedTemp(root);
    assert.equal(readFileSync(join(parent, "untouched"), "utf8"), "keep");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test(
  "mutation guard accepts only a clean pinned detached managed checkout",
  {
    skip: process.platform !== "linux" || process.getuid?.() === 0,
  },
  () => {
    const cwd = mkdtempSync("/tmp/vera-validation-managed-fixture-");
    const other = mkdtempSync("/tmp/vera-verifier-fixture-");
    try {
      const git = (...args) => {
        const result = spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: verifierEnv(),
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      git("init", "-q");
      writeFileSync(join(cwd, "package.json"), "{}\n");
      writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
      git("add", "package.json", ".gitignore");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
      );
      const branch = git("rev-parse", "--abbrev-ref", "HEAD");
      const sha = git("rev-parse", "HEAD");
      git("checkout", "--detach", "-q", sha);
      mkdirSync(join(cwd, "node_modules/vitest"), { recursive: true });
      writeFileSync(join(cwd, "node_modules/vitest/vitest.mjs"), "");
      const env = { ...verifierEnv(), VERA_GATE_EXECUTION: "fixture-test" };
      assert.equal(assertMutationCheckout(cwd, env), sha);
      assert.throws(
        () => assertMutationCheckout(cwd, env, "other-sha"),
        /HEAD changed/,
      );
      assert.throws(
        () => assertMutationCheckout(cwd, { ...env, VERA_GATE_EXECUTION: "" }),
        /managed Linux checkout/,
      );
      writeFileSync(join(cwd, "package.json"), '{"dirty":true}\n');
      assert.throws(
        () => assertMutationCheckout(cwd, env),
        /managed Linux checkout/,
      );
      writeFileSync(join(cwd, "package.json"), "{}\n");
      git("checkout", "-q", branch);
      assert.throws(
        () => assertMutationCheckout(cwd, env),
        /managed Linux checkout/,
      );
      git("checkout", "--detach", "-q", sha);
      symlinkSync(cwd, join(other, "link"));
      assert.throws(
        () => assertMutationCheckout(join(other, "link"), env),
        /managed Linux checkout/,
      );
      rmSync(join(cwd, "node_modules/vitest"), { recursive: true });
      writeFileSync(join(other, "vitest.mjs"), "");
      symlinkSync(other, join(cwd, "node_modules/vitest"));
      assert.throws(
        () => assertMutationCheckout(cwd, env),
        /managed Linux checkout/,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  },
);

test("native verifier receipts reject skipped, missing, duplicate and wrong-file assertions despite a green run", async () => {
  const { requireNativeAssertions } =
    await import("./native-postgres-verifier.mjs");
  const expected = [{ file: "native.test.ts", title: "native property" }];
  const report = (assertions, file = "native.test.ts") => ({
    success: true,
    testResults: [
      { name: join(process.cwd(), file), assertionResults: assertions },
    ],
  });
  const pass = { title: "native property", status: "passed" };
  assert.doesNotThrow(() => requireNativeAssertions(report([pass]), expected));
  for (const status of ["skipped", "pending", "todo", "failed"])
    assert.throws(
      () => requireNativeAssertions(report([{ ...pass, status }]), expected),
      /native property/u,
    );
  assert.throws(
    () => requireNativeAssertions(report([]), expected),
    /native property/u,
  );
  assert.throws(
    () => requireNativeAssertions(report([pass, pass]), expected),
    /native property/u,
  );
  assert.throws(
    () => requireNativeAssertions(report([pass], "other.test.ts"), expected),
    /native property/u,
  );
  assert.throws(
    () =>
      requireNativeAssertions({ ...report([pass]), success: false }, expected),
    /unsuccessful/u,
  );
});

test("native verifier receipts require every selected case including native parameterized migration", async () => {
  const { requireNativeAssertions } =
    await import("./native-postgres-verifier.mjs");
  const file = "migrations.test.ts";
  const expected = ["migration (embedded)", "migration (postgres)"].map(
    (title) => ({ file, title }),
  );
  const embedded = { title: expected[0].title, status: "passed" };
  const native = { title: expected[1].title, status: "passed" };
  const report = {
    success: true,
    testResults: [
      { name: join(process.cwd(), file), assertionResults: [embedded] },
    ],
  };
  assert.throws(
    () => requireNativeAssertions(report, expected),
    /migration \(postgres\)/u,
  );
  report.testResults[0].assertionResults.push(native, {
    title: "unselected",
    status: "skipped",
  });
  assert.doesNotThrow(() => requireNativeAssertions(report, expected));
});

test("CI summary contains the supervisor's complete table even on failure, not child output", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vera-verifier-fixture-"));
  try {
    const summary = join(cwd, "summary.md");
    writeFileSync(summary, "Existing summary\n\n");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: {
          "test:a:postgres": "node fail.mjs",
          "test:b:postgres": "node pass.mjs",
        },
      }),
    );
    writeFileSync(
      join(cwd, "fail.mjs"),
      'if (process.env.GITHUB_STEP_SUMMARY) process.exit(99); console.log("CHILD OUTPUT"); process.exit(7);\n',
    );
    writeFileSync(join(cwd, "pass.mjs"), "process.exit(0);\n");
    const result = spawnSync(process.execPath, [cli, "--group", "postgres"], {
      cwd,
      env: { ...process.env, CI: "true", GITHUB_STEP_SUMMARY: summary },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const table = result.stdout.slice(result.stdout.indexOf("| Script |"));
    assert.equal(readFileSync(summary, "utf8"), "Existing summary\n\n" + table);
    assert.match(table, /test:a:postgres[^\n]*FAIL[^\n]*7/u);
    assert.match(table, /test:b:postgres[^\n]*PASS[^\n]*0/u);
    assert.doesNotMatch(table, /CHILD OUTPUT/u);
    assert.match(result.stdout, /CHILD OUTPUT/u);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("CI passes all six PostgreSQL binary overrides but not Actions or database credentials", () => {
  const keys = [
    "VERA_EXPORT_PG_BIN",
    "VERA_RANGE_PG_BIN",
    "VERA_PAGE_PG_BIN",
    "VERA_PAID_POLICY_PG_BIN",
    "VERA_KEYWORD_SETTINGS_PG_BIN",
    "VERA53_TEST_PG_BIN",
  ];
  const allowed = Object.fromEntries(
    keys.map((key) => [key, "/synthetic/bin"]),
  );
  assert.deepEqual(
    verifierEnv({
      ...allowed,
      CI: "true",
      VERA_GATE_EXECUTION: "github:fixture:1:verifiers:postgres:sha",
      GITHUB_TOKEN: "synthetic",
      ACTIONS_RUNTIME_TOKEN: "synthetic",
      GITHUB_STEP_SUMMARY: "/synthetic/summary",
      CLOUD_DATABASE_TEST_URL: "synthetic",
      PGUSER: "synthetic",
    }),
    {
      ...allowed,
      CI: "true",
      VERA_GATE_EXECUTION: "github:fixture:1:verifiers:postgres:sha",
    },
  );
});
