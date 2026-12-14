// Exercise new receipt/data-integrity guards only in a disposable checkout.
// Never mutate the retained worktree. Each target is restored before the next.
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

if (
  process.platform !== "linux" ||
  !realpathSync(".").startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION ||
  process.getuid?.() === 0
)
  throw Error("Use Conductor's unprivileged disposable managed checkout.");

const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");

const desktop = "apps/desktop/src/local-file-selection.ts";
const desktopTest = "apps/desktop/src/local-file-selection.test.ts";
const web = "apps/web/src/local-file-add-controller.ts";
const webTest = "apps/web/src/local-file-add-controller.test.ts";
const contract = "packages/contracts/src/local-file-identity.ts";
const contractTest = "packages/contracts/src/local-file-identity.test.ts";
const footer = "apps/web/src/lifted/add-source-values.ts";
const footerTest = "apps/web/src/lifted/add-source-values.test.ts";
const matchingReceipt = "returns only an opaque receipt";
const stale = "discards selected and late receipts";
const explicit = "requires a staged receipt and explicit commit";
const sourceReceipt = "does not navigate on wrong project";
const strict = "allows only typed project and receipt inputs";
const cases = [
  [
    "account scope",
    desktop,
    "a.account === b.account &&",
    "true &&",
    desktopTest,
    "refuses cross-scope commit",
  ],
  [
    "session scope",
    desktop,
    "a.session === b.session &&",
    "true &&",
    desktopTest,
    "refuses cross-scope commit",
  ],
  [
    "project scope",
    desktop,
    "a.projectId === b.projectId",
    "true",
    desktopTest,
    "refuses cross-scope commit",
  ],
  [
    "opaque token",
    desktop,
    "pending.token !== token ||",
    "false ||",
    desktopTest,
    matchingReceipt,
  ],
  [
    "expiry",
    desktop,
    "pending.expiresAt <= this.now()",
    "false",
    desktopTest,
    "discards without writes",
    3,
  ],
  [
    "exclusive operation",
    desktop,
    "if (this.active.has(senderId))",
    "if (false)",
    desktopTest,
    "rejects a concurrent commit before invoking",
  ],
  [
    "invalidated operation",
    desktop,
    "if (operation.invalidated)",
    "if (false)",
    desktopTest,
    "invalidates a pending commit before dispatch",
  ],
  [
    "current account check",
    desktop,
    "    assertCurrent();",
    "    /* mutant: skip scope recheck */",
    desktopTest,
    "does not stage when the account changes",
  ],
  [
    "receipt consumption",
    desktop,
    "this.pending.delete(scope.senderId);\n      return result;",
    "/* mutant: preserve receipt */\n      return result;",
    desktopTest,
    matchingReceipt,
  ],
  [
    "file fingerprint",
    desktop,
    "(await this.inspect(pending.path)) !== pending.fingerprint",
    "false",
    desktopTest,
    "rejects a changed or missing original",
  ],
  [
    "stale picker",
    web,
    "if (generation !== this.generation) {",
    "if (false) {",
    webTest,
    stale,
  ],
  [
    "stale commit",
    web,
    "if (generation !== this.generation) return;",
    "if (false) return;",
    webTest,
    stale,
  ],
  [
    "local-source receipt",
    web,
    'if (!("localFile" in source.details) || !source.details.localFile)',
    "if (false)",
    webTest,
    sourceReceipt,
  ],
  [
    "project receipt",
    web,
    "LibrarySourceSchema.parse(raw),\n        this.projectId,",
    "LibrarySourceSchema.parse(raw),\n        LibrarySourceSchema.parse(raw).projectId,",
    webTest,
    sourceReceipt,
  ],
  [
    "duplicate renderer commit",
    web,
    "if (!this.picker || !selection || this.state.pending) return;",
    "if (!this.picker || !selection) return;",
    webTest,
    explicit,
  ],
  [
    "strict request",
    contract,
    "export const LocalFilePickRequestSchema = z.strictObject({",
    "export const LocalFilePickRequestSchema = z.object({",
    contractTest,
    strict,
  ],
  [
    "strict receipt",
    contract,
    "export const LocalFileSelectionReceiptSchema = z.strictObject({",
    "export const LocalFileSelectionReceiptSchema = z.object({",
    contractTest,
    strict,
  ],
  [
    "footer requires matching receipt",
    footer,
    "state.files.some((choice) => choice.id === state.selectedFileId)",
    "true",
    footerTest,
    "does not invent local file choices",
  ],
];

const scratch = mkdtempSync(join(tmpdir(), "vera264-mutations-"));
const report = join(scratch, "report.json");
const run = (suites, name) => {
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      ...suites,
      ...(name ? ["-t", name] : []),
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  const json = JSON.parse(readFileSync(report, "utf8"));
  return { code: result.status, json };
};
const assertions = (json) =>
  json.testResults.flatMap((file) => file.assertionResults ?? []);
const isAssertionFailure = (message) =>
  /^AssertionError:/.test(message) ||
  /^Error: promise resolved [\s\S]* instead of rejecting\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  );

try {
  const suites = [desktopTest, webTest, contractTest, footerTest];
  if (run(suites).code !== 0) throw Error("Baseline acceptance failed");
  for (const [label, file, before, after, suite, name, count = 1] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== count + 1)
      throw Error("Mutation anchor drift: " + label);
    try {
      writeFileSync(file, original.replaceAll(before, after));
      const { code, json } = run([suite], name);
      const killed = assertions(json).some(
        (test) =>
          test.status === "failed" &&
          test.fullName.includes(name) &&
          test.failureMessages.some(isAssertionFailure),
      );
      if (code !== 1 || !killed) {
        console.error(
          JSON.stringify({ code, assertions: assertions(json) }, null, 2),
        );
        throw Error("Mutation not rejected by an assertion: " + label);
      }
      console.log("REJECTED: " + label);
    } finally {
      writeFileSync(file, original);
    }
  }
  if (status()) throw Error("Mutation restoration left dirty checkout");
  if (run(suites).code !== 0) throw Error("Restored acceptance failed");
  console.log("All named mutations rejected; restored baseline passes.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
