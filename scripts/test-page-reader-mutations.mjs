// #543 / #582: Mutate only a disposable, unprivileged Linux checkout.
// Each mutant preserves the open-review reads and changes selection only after
// revision 3 exists. Never mutate the retained branch or vendored contracts.
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const suite = "apps/cloud-api/src/page-routes.test.ts";
const name = "round trips every Page route";
const fullName =
  name + ", scoped pagination, immutable revisions and reviewed refresh";
const cases = [
  {
    label: "historical revision selects latest after N+1",
    file: "packages/catalog/src/library-pages.ts",
    before: `  const rev =\n    (await loadPageHistory(tx, projectId, pageId)).revisions[revision - 1] ??\n    missing();`,
    after: `  const { revisions } = await loadPageHistory(tx, projectId, pageId);\n  const rev = (revision === 2 && revisions.length >= 3 ? revisions.at(-1) : revisions[revision - 1]) ?? missing();`,
    expected: "Pinned Page JSON",
  },
  {
    label: "historical raster selects latest after N+1",
    file: "packages/catalog/src/project-library.ts",
    before: `    return readPageRaster(\n      this.db,\n      this.store,\n      projectId,\n      rev.sourceId,\n      rev.capture,\n    );`,
    after: `    const latest = await this.getPage(actor, projectId, pageId);\n    return readPageRaster(\n      this.db,\n      this.store,\n      projectId,\n      rev.sourceId,\n      revision === 2 && latest.head.revision > 2 ? latest.revision.capture : rev.capture,\n    );`,
    expected: "Pinned Page raster bytes",
  },
];
// Do not let inherited Git overrides point a command at a different checkout
// or index. Optional locks are disabled even for the read-only caller checks.
function gitEnv() {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    ),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

const gitArgs = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
];

function git(root, args) {
  return execFileSync("git", [...gitArgs, ...args], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
  });
}

function requireRoot(root) {
  if (realpathSync(git(root, ["rev-parse", "--show-toplevel"]).trim()) !== root)
    throw Error("Run from the Research repository root.");
}

function requireClean(
  root,
  message = "Mutation checks require a clean checkout",
) {
  if (git(root, ["status", "--porcelain", "--untracked-files=all"]))
    throw Error(message + ": " + root);
}

function checked(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error(command + " failed: " + (result.signal ?? result.status));
}

function mutationFile(root, file) {
  const path = join(root, file);
  if (
    !path.startsWith(root + "/") ||
    !lstatSync(path).isFile() ||
    realpathSync(path) !== path
  )
    throw Error("Unsafe mutation target: " + file);
  return path;
}

function planMutation(root, entry) {
  const path = mutationFile(root, entry.file);
  const original = readFileSync(path);
  const text = original.toString("utf8");
  if (
    !Buffer.from(text, "utf8").equals(original) ||
    text.split(entry.before).length !== 2
  )
    throw Error(
      "Mutation anchor drift: " + entry.label + " (" + entry.file + ")",
    );
  return {
    ...entry,
    original,
    replacement: text.replace(entry.before, entry.after),
  };
}

function readResult(root, report, result) {
  if (result.error) throw result.error;
  if (result.signal || result.status === null)
    throw Error("Reader test interrupted: " + result.signal);
  const json = JSON.parse(readFileSync(report, "utf8"));
  if (!Array.isArray(json.testResults))
    throw Error("Invalid reader test report");
  const files = json.testResults;
  if (
    files.length !== 1 ||
    typeof files[0].name !== "string" ||
    resolve(root, files[0].name) !== join(root, suite) ||
    !Array.isArray(files[0].assertionResults)
  )
    throw Error("Reader test report must contain exactly the target suite");
  const tests = files[0].assertionResults;
  // The file path above identifies the suite. Vitest 4's JSON reporter joins
  // ancestor titles with spaces; a top-level test can have an empty root
  // ancestor (a leading space), no ancestor, or the file suite as ancestor.
  // Require the complete title, not a substring or an arbitrary nested suite.
  const named = tests.filter(
    (test) =>
      test?.title === fullName &&
      [fullName, " " + fullName, suite + " " + fullName].includes(
        test.fullName,
      ),
  );
  if (
    named.length !== 1 ||
    tests.some(
      (test) =>
        !test ||
        typeof test.fullName !== "string" ||
        typeof test.status !== "string",
    ) ||
    tests.some(
      (test) => test !== named[0] && !["skipped", "todo"].includes(test.status),
    )
  )
    throw Error(
      "Reader test report must contain exactly the selected test: " +
        JSON.stringify({
          exit: result.status,
          tests: tests.map((test) => ({
            title: test?.title,
            fullName: test?.fullName,
            status: test?.status,
          })),
        }),
    );
  if (
    !Array.isArray(named[0].failureMessages) ||
    !named[0].failureMessages.every((message) => typeof message === "string")
  )
    throw Error("Invalid reader test failure messages");
  return { code: result.status, test: named[0] };
}

function runMutations(root, scratch, env) {
  requireClean(root);
  // Validate both anchors before running any mutation.
  const planned = cases.map((entry) => planMutation(root, entry));
  const report = join(scratch, "report.json");
  function run() {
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
      { cwd: root, env, stdio: "inherit" },
    );
    return readResult(root, report, result);
  }
  function baseline(label) {
    const { code, test } = run();
    if (code !== 0 || test.status !== "passed" || test.failureMessages.length)
      throw Error(label + " failed: " + JSON.stringify(test));
    console.log(label + " passed");
  }

  baseline("Unmodified reader regression");
  requireClean(root);
  for (const { label, file, original, replacement, expected } of planned) {
    try {
      writeFileSync(mutationFile(root, file), replacement);
      const { code, test } = run();
      const failure = test.failureMessages.find(
        (message) =>
          /^AssertionError:/.test(message) && message.includes(expected),
      );
      if (code !== 1 || test.status !== "failed" || !failure)
        throw Error(
          "Mutation did not fail intended assertion: " +
            label +
            "\n" +
            JSON.stringify(test),
        );
      console.log("REJECTED: " + label + "\n" + failure);
    } finally {
      writeFileSync(mutationFile(root, file), original);
    }
    requireClean(root, "Mutation restoration left dirty checkout");
  }
  baseline("Restored reader regression");
  requireClean(root, "Restored reader regression left dirty checkout");
}

function managed() {
  const root = realpathSync(".");
  if (
    process.platform !== "linux" ||
    !root.startsWith("/tmp/vera-validation-managed-") ||
    !process.env.VERA_GATE_EXECUTION ||
    process.getuid?.() === 0
  )
    throw Error("Use Conductor's unprivileged disposable managed checkout.");
  requireRoot(root);
  requireClean(root);
  const scratch = mkdtempSync(join(tmpdir(), "vera543-read-mutations-"));
  try {
    runMutations(root, scratch, process.env);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function local() {
  if (process.platform !== "linux" || process.getuid?.() === 0)
    throw Error(
      "Use unprivileged Linux for local Page reader mutation checks.",
    );
  const source = realpathSync(".");
  requireRoot(source);
  requireClean(source);
  const sha = git(source, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  // A fixed Linux temporary base avoids writing into the caller if its TMPDIR
  // happens to point inside the repository.
  const base = realpathSync("/tmp");
  if (base === source || base.startsWith(source + "/"))
    throw Error("Temporary checkout must be outside the caller repository.");
  const scratch = mkdtempSync(join(base, "vera582-local-"));
  console.log("Disposable Page reader checkout: " + scratch + " (" + sha + ")");
  try {
    const root = join(scratch, "checkout");
    checked(
      "git",
      [...gitArgs, "clone", "--no-local", "--no-checkout", "--", source, root],
      scratch,
      gitEnv(),
    );
    if (realpathSync(root) !== root)
      throw Error("Unexpected disposable checkout location");
    requireRoot(root);
    git(root, ["checkout", "--detach", sha]);
    requireRoot(root);
    if (git(root, ["rev-parse", "HEAD"]).trim() !== sha)
      throw Error("Disposable checkout SHA mismatch");
    requireClean(root);
    const env = {
      ...gitEnv(),
      TMPDIR: scratch,
      npm_config_cache: join(scratch, "npm-cache"),
    };
    delete env.VERA_GATE_EXECUTION;
    checked(
      "npm",
      [
        "ci",
        "--prefix",
        root,
        "--global=false",
        "--cache",
        env.npm_config_cache,
      ],
      root,
      env,
    );
    requireClean(root);
    runMutations(root, scratch, env);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args.length === 0) managed();
else if (args.length === 1 && args[0] === "--local") local();
else
  throw Error("Usage: node scripts/test-page-reader-mutations.mjs [--local]");
