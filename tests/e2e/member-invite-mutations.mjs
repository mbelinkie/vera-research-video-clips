// #584: bounded controller mutation proof in Conductor's disposable checkout.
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

const root = realpathSync(".");
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !root.startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION ||
  process.env.VERA48_TEST_PG_URL ||
  process.env.VERA274_NATIVE
) {
  throw new Error(
    "Use the unprivileged managed Linux synthetic fixture checkout.",
  );
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("status", "--porcelain")) throw new Error("Require a clean checkout.");
const sha = git("rev-parse", "HEAD");
const file = "apps/web/src/research-project-settings.tsx";
const original = readFileSync(file, "utf8");
const temp = mkdtempSync(join(tmpdir(), "vera-584-browser-"));
const title =
  "owner sharing preserves role boundaries, clip durability, stale writes, revoke, and transfer";
const mutations = [
  {
    name: "duplicate routed to panel",
    from: "if (refreshed && isDuplicateMemberInvite(command, error))",
    to: "if (false && refreshed && isDuplicateMemberInvite(command, error))",
    assertion: "duplicate uses the inline invite alert",
  },
  {
    name: "conflict refresh omitted",
    from: "const refreshed = await refresh(controller);\n        if (active(controller))",
    to: "const refreshed = true;\n        if (active(controller))",
    assertion: "duplicate refreshes roster, invitations and account projects",
  },
];

function run(label, args, env = process.env) {
  const began = Date.now();
  console.log(label, JSON.stringify(args));
  const result = spawnSync(args[0], args.slice(1), { stdio: "inherit", env });
  console.log(label, "exit", result.status, "elapsedMs", Date.now() - began);
  if (result.error || result.signal || result.status === null)
    throw new Error(label + " did not exit normally");
  return result.status;
}

function collect(suites) {
  return suites.flatMap((suite) => [
    ...(suite.specs ?? []),
    ...collect(suite.suites ?? []),
  ]);
}

function browser(label, expectedFailure) {
  if (run(label + " build", ["npm", "run", "build:web"]) !== 0)
    throw new Error(label + " build failed");
  const report = join(temp, label.replaceAll(" ", "-") + ".json");
  const exit = run(
    label,
    [
      join(root, "node_modules/.bin/playwright"),
      "test",
      "-c",
      "playwright.auth.config.ts",
      "--grep",
      title + "$",
      "--workers=1",
      "--reporter=line,json",
    ],
    { ...process.env, CI: "1", PLAYWRIGHT_JSON_OUTPUT_FILE: report },
  );
  const result = JSON.parse(readFileSync(report, "utf8"));
  const specs = collect(result.suites);
  const tests = specs.flatMap((spec) => spec.tests);
  if (
    specs.length !== 1 ||
    specs[0].title !== title ||
    tests.length !== 1 ||
    tests[0].results.length !== 1
  )
    throw new Error(label + " did not execute exactly one intended test");
  const attempt = tests[0].results[0];
  if (expectedFailure) {
    const errors = JSON.stringify(attempt.errors ?? []);
    if (
      exit !== 1 ||
      attempt.status !== "failed" ||
      !errors.includes(expectedFailure)
    )
      throw new Error(
        label + " failed outside the intended assertion: " + errors,
      );
  } else if (exit !== 0 || attempt.status !== "passed") {
    throw new Error(label + " did not pass");
  }
}

console.log("Mutation checkout", sha);
try {
  browser("original");
  for (const mutation of mutations) {
    if (original.split(mutation.from).length !== 2)
      throw new Error("Mutation target missing or ambiguous: " + mutation.name);
    try {
      writeFileSync(file, original.replace(mutation.from, mutation.to));
      browser(mutation.name, mutation.assertion);
    } finally {
      writeFileSync(file, original);
    }
  }
  browser("restored");
} finally {
  writeFileSync(file, original);
  rmSync(temp, { recursive: true, force: true });
  if (git("status", "--porcelain") || git("rev-parse", "HEAD") !== sha)
    throw new Error("Mutation checkout was not restored");
}
