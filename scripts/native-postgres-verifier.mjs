// A zero Vitest exit is insufficient: opt-in native tests may be skipped,
// while other selected tests pass. Require the original named properties.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function requireNativeAssertions(report, expected) {
  if (report.success !== true || !Array.isArray(report.testResults))
    throw new Error("Missing or unsuccessful PostgreSQL assertion report");
  for (const { file, title } of expected) {
    const matches = report.testResults
      .filter((suite) => suite.name === resolve(file))
      .flatMap((suite) => suite.assertionResults ?? [])
      .filter((test) => test.title === title);
    if (matches.length !== 1 || matches[0].status !== "passed")
      throw new Error(
        "Expected one actual passing assertion: " + file + " :: " + title,
      );
  }
}

export function runNativeAssertions(root, args, env, expected) {
  const report = join(root, "native-results.json");
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      ...args,
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=" + report,
    ],
    { stdio: "inherit", env },
  );
  if (result.error) throw result.error;
  if (result.signal || result.status !== 0)
    throw new Error("PostgreSQL verification did not exit successfully");
  requireNativeAssertions(JSON.parse(readFileSync(report, "utf8")), expected);
  for (const { title } of expected) console.log("VERIFIED ASSERTION:", title);
}
