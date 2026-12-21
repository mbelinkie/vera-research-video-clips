/**
 * Run the exact candidate's test-only timing harness against the current
 * checkout (candidate or pinned merge base). No product code is overlaid.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";

const candidate = process.argv[2];
if (!/^[0-9a-f]{40}$/.test(candidate ?? ""))
  throw new Error("Supply the exact candidate SHA");
const head = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const baseline = head !== candidate;
const spec = resolve("tests/e2e/r715-timing-overlay.spec.ts");
const harness = execFileSync("git", [
  "show",
  `${candidate}:tests/e2e/workspace.spec.ts`,
]);
writeFileSync(spec, harness, { flag: "wx" });
try {
  const run = spawnSync(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      spec,
      "--workers=1",
      "--reporter=line",
      "--repeat-each=20",
      "-g",
      "R715 controlled timings",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        R715_TIMING: baseline ? "baseline" : "candidate",
        CI: "1",
      },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  process.stdout.write(run.stdout ?? "");
  process.stderr.write(run.stderr ?? "");
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`Timing browser exited ${run.status}`);
  const samples = Array.from(
    (run.stdout ?? "").matchAll(/R715_TIMING (\{[^\r\n]*\})/g),
    (match) => JSON.parse(match[1]),
  );
  const statistics = (values) => {
    const sorted = values.toSorted((a, b) => a - b);
    const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1];
    return { p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
  };
  for (const runtime of ["desktop", "hosted"]) {
    const group = samples.filter((sample) => sample.runtime === runtime);
    if (
      group.length !== 20 ||
      group.some((sample) => sample.baseline !== baseline)
    )
      throw new Error(
        `Expected 20 independent ${runtime} samples, got ${group.length}`,
      );
    const metrics = Object.fromEntries(
      ["pasteMs", "submitMs", "admissionMs", "providerMs"].map((key) => [
        key,
        statistics(group.map((sample) => sample[key])),
      ]),
    );
    console.log(
      "R715_TIMING_SUMMARY " +
        JSON.stringify({
          head,
          candidate,
          baseline,
          runtime,
          n: group.length,
          ...metrics,
          sourceDelayMs: 4000,
          detailsDelayMs: 4000,
          providerDelayMs: 600,
          worker: "held until player acknowledgment",
          userSteps: group[0].userSteps,
          targetMs: 3000,
          shortfallMs: Math.max(0, metrics.pasteMs.p95 - 3000),
        }),
    );
  }
} finally {
  unlinkSync(spec);
}
