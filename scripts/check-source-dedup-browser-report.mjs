// A successful Playwright process is not sufficient if the named case skips.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const sourceDedupBrowserTitle =
  "Research #275 simultaneous contributor adds and source navigation";

export function requireSourceDedupBrowserReport(report) {
  const stats = report?.stats;
  const matches = [];
  function visit(suite) {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests ?? []) matches.push({ spec, test });
    for (const child of suite.suites ?? []) visit(child);
  }
  for (const suite of report?.suites ?? []) visit(suite);
  const { spec, test } = matches[0] ?? {};
  if (
    stats?.expected !== 1 ||
    stats.skipped !== 0 ||
    stats.unexpected !== 0 ||
    stats.flaky !== 0 ||
    !Array.isArray(report.errors) ||
    report.errors.length !== 0 ||
    matches.length !== 1 ||
    spec.title !== sourceDedupBrowserTitle ||
    spec.file !== "browser-auth.spec.ts" ||
    test.projectName !== "chromium-auth" ||
    test.expectedStatus !== "passed" ||
    test.status !== "expected" ||
    test.results?.length !== 1 ||
    test.results[0].status !== "passed"
  )
    throw new Error(
      "Expected exactly one actual passing browser test: " +
        sourceDedupBrowserTitle,
    );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  requireSourceDedupBrowserReport(
    JSON.parse(readFileSync(process.argv[2], "utf8")),
  );
  console.log("VERIFIED BROWSER TEST:", sourceDedupBrowserTitle);
}
