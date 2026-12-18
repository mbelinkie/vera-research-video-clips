// Verify the guards independently in a disposable, unprivileged Linux checkout.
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
  !process.env.VERA_GATE_EXECUTION ||
  !root.startsWith("/tmp/vera-validation-managed-")
) {
  throw Error("Use an unprivileged disposable validation checkout.");
}
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");

const video = "packages/media/src/video.ts";
const clock = "packages/media/src/video-clock.ts";
const rangeTest = "packages/media/src/video.test.ts";
const clockTest = "packages/media/src/video-clock.test.ts";
const clockIntegrityTest = "packages/media/src/video-clock-integrity.test.ts";
const pathTest = "packages/media/src/media-path.test.ts";
const cases = [
  [
    "source duration upper bound",
    video,
    rangeTest,
    "rejects invalid or out-of-bounds range 2900–4000",
    "if (input.endMs > source.durationMs)",
    "if (false)",
    /promise resolved[\s\S]*instead of rejecting/,
  ],
  [
    "decode errors fail closed",
    clock,
    clockIntegrityTest,
    "does not certify when the decoder reports a fatal error",
    '      "-xerror",\n',
    "",
    /expected .* to be undefined/s,
  ],
  [
    "truncated MP4 box extents fail closed even on successful decode",
    clock,
    clockIntegrityTest,
    "does not certify truncated finite MP4 boxes even when decoding succeeds",
    "if (!(await hasCompleteMp4Boxes(input.sourcePath, input.signal))) return;",
    "if (false) return;",
    /expected .* to be undefined/s,
  ],
  [
    "trailing slash normalization",
    video,
    pathTest,
    "rejects directory symlinks, including trailing separators",
    "return resolve(directory);",
    "return directory;",
    /promise resolved[\s\S]*instead of rejecting/,
  ],
  [
    "parent traversal before normalization",
    video,
    pathTest,
    "rejects traversal through a directory symlink",
    'directory.split(sep).includes("..")',
    "false",
    /promise resolved[\s\S]*instead of rejecting/,
  ],
  [
    "directory root containment",
    video,
    pathTest,
    "rejects real existing paths outside an explicitly allowed root",
    "if (allowedRoot !== undefined)",
    "if (false)",
    /promise resolved[\s\S]*instead of rejecting/,
  ],
  [
    "file root propagation",
    video,
    pathTest,
    "rejects real existing paths outside an explicitly allowed root",
    "await assertSafeDirectory(dirname(path), allowedRoot);",
    "await assertSafeDirectory(dirname(path));",
    /promise resolved[\s\S]*instead of rejecting/,
  ],
];

const scratch = mkdtempSync(join(tmpdir(), "research-media-mutations-"));
const report = join(scratch, "report.json");
function run(suite, name) {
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
    { stdio: "inherit", timeout: 60_000 },
  );
  if (result.error) throw result.error;
  if (result.signal) throw Error("Vitest terminated: " + result.signal);
  const json = JSON.parse(readFileSync(report, "utf8"));
  const matching = json.testResults
    .flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(name));
  return { code: result.status, matching };
}
function green(suite, name, stage) {
  const result = run(suite, name);
  if (
    result.code !== 0 ||
    result.matching.length !== 1 ||
    result.matching[0].status !== "passed"
  ) {
    console.error(JSON.stringify(result, null, 2));
    throw Error(stage + " did not pass: " + name);
  }
}
try {
  // Retain the original real-FFmpeg baseline as well as deterministic
  // mutation assertions that are independent of the installed decoder.
  green(clockTest, "does not certify a truncated faststart source", "Baseline");
  for (const [label, file, suite, name, before, after, failure] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw Error("Mutation anchor drift: " + label);
    green(suite, name, "Baseline");
    try {
      writeFileSync(file, original.replace(before, after));
      const { code, matching } = run(suite, name);
      if (
        code !== 1 ||
        matching.length !== 1 ||
        matching[0].status !== "failed" ||
        !matching[0].failureMessages.some(
          (message) =>
            /^(AssertionError|Error):/.test(message) && failure.test(message),
        )
      ) {
        console.error(JSON.stringify({ code, matching }, null, 2));
        throw Error("Mutation not rejected by intended assertion: " + label);
      }
      console.log("REJECTED: " + label);
    } finally {
      writeFileSync(file, original);
      if (readFileSync(file, "utf8") !== original)
        throw Error("Restoration failed: " + label);
    }
    green(suite, name, "Restored");
    console.log("RESTORED: " + label);
  }
  green(clockTest, "does not certify a truncated faststart source", "Restored");
  if (status()) throw Error("Mutation restoration left dirty checkout");
  console.log("All seven media guard mutations rejected and restored.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
