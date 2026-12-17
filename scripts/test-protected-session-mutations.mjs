// #514: run only in Conductor's disposable managed Linux checkout.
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
  !process.env.VERA_GATE_EXECUTION
)
  throw new Error("Use the unprivileged managed Linux validation checkout.");

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
function clean() {
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout is not clean.");
}
clean();
console.log("Candidate", git("rev-parse", "HEAD"));
const tmp = mkdtempSync(join(tmpdir(), "vera-protected-session-"));
const app = "apps/web/src/hosted-main.tsx";
const api = "apps/web/src/browser-api.ts";
const cases = [
  [
    "401 cause",
    api,
    'response.status === 401 ? "expired" : "unavailable"',
    '"unavailable"',
    "owner protected 401 immediately shows launcher instructions",
    /Reopen VERA Research from the launcher/,
  ],
  [
    "one-shot latch",
    app,
    "attemptedCredential.current === identity",
    "false",
    "protected 401 recovery: same credential",
    /VERA is unavailable|Try now/,
  ],
  [
    "duplicate notification guard",
    app,
    "if (!accountScope.current(generation)) return;\n      const identity = sessionIdentity(previousSession.current);",
    "const identity = sessionIdentity(previousSession.current);",
    "protected 401 recovery: concurrent failures while checking keep private workspace hidden",
    /Checking your invitation|toBe/,
  ],
  [
    "stale status epoch",
    app,
    "const active = () => read === sessionRead.current;",
    "const active = () => true;",
    "protected 401 recovery: newer focus wins over stale status and old protected failure",
    /Replacement|toBe/,
  ],
  [
    "hide private workspace",
    app,
    "clearPrivateState();\n      setSession(undefined);",
    "clearPrivateState();",
    "protected 401 recovery: concurrent failures while checking keep private workspace hidden",
    /Checking your invitation|toBe/,
  ],
];
let sequence = 0;
function command(bin, args, env) {
  const started = Date.now();
  console.log("COMMAND", JSON.stringify([bin, ...args]));
  const result = spawnSync(bin, args, {
    env: { ...process.env, CI: "true", VITE_MANAGED_RESEARCH: "false", ...env },
    stdio: "inherit",
  });
  console.log("EXIT", result.status, "elapsedMs", Date.now() - started);
  if (result.error || result.signal)
    throw new Error("Command did not exit normally");
  return result.status;
}
function run(name, expectedFailure) {
  if (command("npm", ["run", "build:web"]) !== 0)
    throw new Error("Build failed");
  const path = join(tmp, String(++sequence) + ".json");
  const exit = command(
    join(root, "node_modules/.bin/playwright"),
    [
      "test",
      "-c",
      "playwright.auth.config.ts",
      "--workers=1",
      "--reporter=json",
      "-g",
      name,
    ],
    { PLAYWRIGHT_JSON_OUTPUT_FILE: path },
  );
  const report = JSON.parse(readFileSync(path, "utf8"));
  function specs(suite) {
    return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)];
  }
  const matched = report.suites
    .flatMap(specs)
    .filter((spec) => spec.title === name);
  const results = matched.flatMap((spec) =>
    spec.tests.flatMap((test) => test.results),
  );
  if (matched.length !== 1 || results.length !== 1)
    throw new Error("Wrong test executed: " + name);
  const result = results[0];
  if (expectedFailure) {
    const failure = (result.errors ?? [])
      .map((error) => error.message)
      .join("\n");
    console.log("NAMED MUTATION FAILURE", name, failure);
    if (
      exit !== 1 ||
      result.status !== "failed" ||
      !expectedFailure.test(failure)
    )
      throw new Error(
        "Mutation did not fail at the intended assertion: " + name,
      );
  } else if (exit !== 0 || result.status !== "passed") {
    console.log(result.errors);
    throw new Error("Expected restored pass: " + name);
  } else console.log("RESTORED PASS", name);
}
try {
  for (const [label, file, from, to, name, failure] of cases) {
    console.log("MUTATION", label);
    const original = readFileSync(file, "utf8");
    if (original.split(from).length !== 2)
      throw new Error("Mutation target not unique: " + label);
    try {
      writeFileSync(file, original.replace(from, to));
      run(name, failure);
    } finally {
      writeFileSync(file, original);
      clean();
    }
    run(name);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  clean();
}
