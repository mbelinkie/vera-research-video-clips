// Run only in Conductor's disposable, pinned Linux checkout. Revert each
// deliberately broken guard before the next mutation, even on test failure.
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
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION
)
  throw new Error(
    "Mutation checks require a managed disposable Linux checkout",
  );
const gitStatus = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (gitStatus()) throw new Error("Mutation checks require a clean checkout");
const exportFile = "scripts/pilot-host/project-export.ts";
const csvFile = "scripts/pilot-host/project-export-csv.ts";
const unit = "tests/infra/project-export.test.ts";
const controls = "tests/infra/producer-controls.test.ts";
// Vitest's .rejects matcher rewrites the AssertionError stack to the
// original matcher call site. Its JSON reporter consequently labels a
// resolved promise as Error, rather than AssertionError. Accept only that
// specific assertion signature, not arbitrary runtime errors or timeouts.
const isAssertionFailure = (message) =>
  /^AssertionError:/.test(message) ||
  /^Error: promise resolved [\s\S]* instead of rejecting\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  );
const cases = [
  [
    csvFile,
    'typeof value === "string" &&',
    "false &&",
    unit,
    "roundtrips quoted Unicode",
  ],
  [
    csvFile,
    "if (ids.has(item.id))",
    "if (false && ids.has(item.id))",
    unit,
    "rejects duplicate IDs",
  ],
  [
    csvFile,
    "item.projectId !== projectId || !sourceIds.has(item.sourceId)",
    "false",
    unit,
    "rejects duplicate IDs",
  ],
  [
    exportFile,
    "if (counts[key] !== expectedCounts[key])",
    "if (false && counts[key] !== expectedCounts[key])",
    unit,
    "fails closed on count disagreement",
  ],
  [
    exportFile,
    "if (protectedPaths.some((path) => inside(path, parent)))",
    "if (false)",
    unit,
    "rejects unsafe parent paths",
  ],
  [
    "packages/catalog/src/library-still-assets.ts",
    "imageDigest(object.bytes) !== asset.sha256",
    "false",
    unit,
    "copies only the pinned original bytes",
  ],
  [
    "scripts/producer-controls/server.ts",
    'action === "export-project" &&',
    "false &&",
    controls,
    "only accepts the local export action",
  ],
];
const root = mkdtempSync(join(tmpdir(), "vera272-mutations-"));
try {
  for (const [path, before, after, suite, name] of cases) {
    const original = readFileSync(path, "utf8");
    if (original.split(before).length !== 2)
      throw new Error("Mutation anchor changed: " + path + " " + before);
    const report = join(root, "report.json");
    try {
      writeFileSync(path, original.replace(before, after));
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
      const rejected = assertions.some(
        (test) =>
          test.status === "failed" &&
          test.fullName.includes(name) &&
          test.failureMessages.some(isAssertionFailure),
      );
      if (result.status !== 1 || !rejected)
        throw new Error(
          "Guard mutation not rejected by expected assertion: " + name,
        );
      console.log("REJECTED: " + path + " / " + name);
    } finally {
      writeFileSync(path, original);
      rmSync(report, { force: true });
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
if (gitStatus()) throw new Error("Mutation restoration left a dirty checkout");
console.log("All guard mutations rejected and restored");
