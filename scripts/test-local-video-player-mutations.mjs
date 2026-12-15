// Synthetic guard sensitivity checks: only in Conductor's disposable checkout.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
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
  process.getuid?.() === 0 ||
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain") ||
  !existsSync("node_modules/vitest/vitest.mjs")
)
  throw new Error("Require clean managed disposable Linux checkout");
const ipc = "apps/desktop/src/ipc.ts";
const proxy = "apps/desktop/src/desktop-local-media.ts";
const values = "apps/web/src/local-file-player-values.ts";
const ipcTest = "apps/desktop/src/ipc.test.ts";
const proxyTest = "apps/desktop/src/desktop-local-media.test.ts";
const playerTest = "apps/web/src/local-file-player.test.ts";
const unsafe = "rejects unsafe origins, methods, paths and queries";
const retry = "prefers original, then conversion, then preview";
const identity = "consumes only the current pending range once";
const cases = [
  [
    "trusted origin",
    ipc,
    " || url !== `rvc://app${path}`",
    "",
    ipcTest,
    unsafe,
  ],
  ["GET only", ipc, 'method !== "GET" || ', "", ipcTest, unsafe],
  [
    "exact playable path",
    ipc,
    "if (!LocalFilePlayablePath.test(target.pathname)) return undefined;",
    "",
    ipcTest,
    unsafe,
  ],
  [
    "validated start query",
    ipc,
    'const start = target.searchParams.get("start");',
    'return path; const start = target.searchParams.get("start");',
    ipcTest,
    unsafe,
  ],
  [
    "generic IPC denial",
    ipc,
    " ||\n    LocalFilePlayablePath.test(pathname)",
    "",
    ipcTest,
    "denies playable through generic IPC",
  ],
  [
    "query forwarding",
    proxy,
    "${options.port}${path}",
    '${options.port}${path.split("?")[0]}',
    proxyTest,
    "streams /playable",
  ],
  [
    "token required",
    proxy,
    "if (!accessToken) return new Response(null, { status: 401 });",
    "",
    proxyTest,
    "fails closed without a port or token",
  ],
  [
    "current original eligibility",
    values,
    "if (!eligibleOriginal(path, originalUrl)) return undefined;",
    "",
    playerTest,
    "refuses local media without the current verified original",
  ],
  ["bounded retry", values, "    attempt.retried ||\n", "", playerTest, retry],
  [
    "completed recheck",
    values,
    "checks <= attempt.failedAt",
    "false",
    playerTest,
    retry,
  ],
  [
    "generation identity",
    values,
    "    command.generation === generation &&\n",
    "",
    playerTest,
    identity,
  ],
  [
    "range identity",
    values,
    "command.rangeKey === rangeKey",
    "true",
    playerTest,
    identity,
  ],
  [
    "current element",
    values,
    "    !activeElement ||\n",
    "",
    playerTest,
    identity,
  ],
  [
    "one pending play",
    values,
    " ||\n    !command.pending",
    "",
    playerTest,
    identity,
  ],
  [
    "source offset at Out",
    values,
    "offsetMs + media.currentTime * 1000 < endMs",
    "media.currentTime * 1000 < endMs",
    playerTest,
    "restarts at 31 seconds",
  ],
  [
    "preview duration isolation",
    values,
    'mode === "converted" &&\n    Number.isSafeInteger(durationMs)',
    "Number.isSafeInteger(durationMs)",
    playerTest,
    "uses known full duration only for conversion",
  ],
];
const temp = mkdtempSync(join(tmpdir(), "vera427-mutations-"));
const report = join(temp, "report.json");
function run(suite, title) {
  rmSync(report, { force: true });
  const start = Date.now();
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      suite,
      "-t",
      title,
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit", timeout: 120_000 },
  );
  if (result.error || result.signal || !existsSync(report))
    throw new Error("No terminal test report: " + title);
  const tests = JSON.parse(readFileSync(report, "utf8"))
    .testResults.flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(title));
  if (!tests.length) throw new Error("No selected test: " + title);
  console.log("EXIT", result.status, "elapsedMs", Date.now() - start, title);
  return { exit: result.status, tests };
}
function green(suite, title) {
  const result = run(suite, title);
  if (
    result.exit !== 0 ||
    result.tests.some((test) => test.status !== "passed")
  )
    throw new Error("Expected green: " + title);
}
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  const groups = new Map(cases.map(([, , , , suite, title]) => [title, suite]));
  for (const [title, suite] of groups) green(suite, title);
  for (const [name, file, before, after, suite, title] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw new Error("Missing or ambiguous mutation: " + name);
    try {
      writeFileSync(file, original.replace(before, after));
      const result = run(suite, title);
      if (
        result.exit !== 1 ||
        !result.tests.some(
          (test) =>
            test.status === "failed" &&
            test.failureMessages?.some((message) =>
              /AssertionError|expected/i.test(message),
            ),
        )
      )
        throw new Error("No assertion rejected mutation: " + name);
      console.log("REJECTED", name);
    } finally {
      writeFileSync(file, original);
    }
  }
  for (const [title, suite] of groups) green(suite, title);
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout was not restored");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
