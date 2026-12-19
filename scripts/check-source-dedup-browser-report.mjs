// A successful Playwright process is not sufficient if the named case skips.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const sourceDedupBrowserTitle =
  "Research #275 simultaneous contributor adds and source navigation";

function requireObject(value, field) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      "Invalid source-dedup receipt field " + field + ": expected object",
    );
  }
  return value;
}

function requireCollection(value, field, optional = false) {
  if (optional && value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      "Invalid source-dedup receipt field " + field + ": expected array",
    );
  }
  return value;
}

export function requireSourceDedupBrowserReport(report) {
  requireObject(report, "report");
  const stats = requireObject(report.stats, "report.stats");
  requireCollection(report.errors, "report.errors");
  const matches = [];
  function visit(suite, field) {
    requireObject(suite, field);
    const specs = requireCollection(suite.specs, field + ".specs", true);
    for (const [i, spec] of specs.entries()) {
      const specField = field + ".specs[" + i + "]";
      requireObject(spec, specField);
      const tests = requireCollection(spec.tests, specField + ".tests", true);
      for (const [j, test] of tests.entries()) {
        const testField = specField + ".tests[" + j + "]";
        requireObject(test, testField);
        const results = requireCollection(test.results, testField + ".results");
        for (const [k, result] of results.entries()) {
          requireObject(result, testField + ".results[" + k + "]");
        }
        matches.push({ spec, test });
      }
    }
    const children = requireCollection(suite.suites, field + ".suites", true);
    for (const [i, child] of children.entries()) {
      visit(child, field + ".suites[" + i + "]");
    }
  }
  for (const [i, suite] of requireCollection(
    report.suites,
    "report.suites",
  ).entries()) {
    visit(suite, "report.suites[" + i + "]");
  }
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

function readSourceDedupReceipt(file) {
  if (typeof file !== "string" || file.length === 0) {
    throw new Error("Missing source-dedup receipt file argument");
  }
  const label = JSON.stringify(file);
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch {
    throw new Error("Cannot read source-dedup receipt file " + label);
  }
  try {
    return JSON.parse(contents);
  } catch {
    // Parser messages can include excerpts of the receipt.
    throw new Error("Invalid JSON in source-dedup receipt file " + label);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  requireSourceDedupBrowserReport(readSourceDedupReceipt(process.argv[2]));
  console.log("VERIFIED BROWSER TEST:", sourceDedupBrowserTitle);
}
