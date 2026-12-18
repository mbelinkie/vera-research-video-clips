// #536 acceptance: pending rows may differ, but they must actually be measured.
// Keep this evidence check separate from the ordinary fidelity comparator.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const variants = [
  "capture-failed",
  "grouped-spotlight",
  "reviewed",
  "changed-since-review",
];
export function pageFidelityRows(targeted = false) {
  return ["1280x800", "1024x768"].flatMap((viewport) =>
    [
      "research.pages.page-workspace",
      ...variants.map((v) => `research.page.workspace.${v}`),
      ...(targeted
        ? []
        : variants.map((v) => `state.research-r5-workspace.${v}.${viewport}`)),
    ].map((region) => ({ region, viewport })),
  );
}

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasText = (value) => typeof value === "string" && value.trim().length > 0;

function captureDetails(row) {
  return [
    row.app?.reason,
    row.selfCheck?.pass === false ? row.selfCheck.summary : null,
  ].filter(hasText);
}

function verifyRow(row, label) {
  assert.ok(row.status === "pending", `${label}: not pending`);
  assert.ok(isRecord(row.selfCheck), `${label}: malformed selfCheck`);
  const self = row.selfCheck;
  assert.ok(self.pass === true, `${label}: design not repeatable`);
  assert.ok(self.renders === 3, `${label}: incomplete renders`);
  assert.ok(
    Array.isArray(self.repeats),
    `${label}: malformed selfCheck.repeats`,
  );
  assert.ok(self.repeats.length === 2, `${label}: incomplete repeats`);
  assert.ok(
    self.repeats.every((repeat) => isRecord(repeat) && repeat.pass === true),
    `${label}: failed repeat`,
  );
  assert.ok(
    isRecord(row.app),
    `${label}: not measured (missing or malformed app)`,
  );
  assert.ok(row.app.measured === true, `${label}: not measured`);
  assert.ok(row.app.stable === true, `${label}: app did not settle`);
  assert.ok(
    isRecord(row.app.pixels) &&
      isRecord(row.app.structure) &&
      Number.isInteger(row.app.structure.differenceCount),
    `${label}: missing metrics`,
  );
}

function withCaptureDetails(message, rows) {
  const details = [...new Set(rows.flatMap(captureDetails))];
  return details.length
    ? `${message}; capture reasons: ${details.join("; ")}`
    : message;
}

export function verifyPageFidelityRows(report, targeted = false) {
  assert.ok(isRecord(report), "malformed fidelity report: expected an object");
  assert.ok(
    Array.isArray(report.results),
    "malformed fidelity report: results must be an array",
  );
  assert.ok(
    typeof report.pass === "boolean",
    "malformed fidelity report: pass must be boolean",
  );
  for (const [index, row] of report.results.entries()) {
    assert.ok(
      isRecord(row) && hasText(row.region) && hasText(row.viewport),
      `malformed fidelity report: results[${index}] must have region and viewport strings`,
    );
  }
  const problems = [];
  const verified = [];
  if (!report.pass) {
    problems.push("fidelity gate failed");
    if (Array.isArray(report.failures)) {
      for (const failure of report.failures.filter(hasText))
        problems.push(`gate failure: ${failure}`);
    }
  }
  if (report.designRenders !== 3)
    problems.push(
      "expected three design renders (report.designRenders must be 3)",
    );
  for (const { region, viewport } of pageFidelityRows(targeted)) {
    const label = `${region} at ${viewport}`;
    const rows = report.results.filter(
      (row) => row.region === region && row.viewport === viewport,
    );
    if (rows.length === 0) {
      problems.push(
        `${label}: missing result (expected one result, found 0; no matching capture reason recorded)`,
      );
      continue;
    }
    if (rows.length > 1) {
      problems.push(
        withCaptureDetails(
          `${label}: duplicate results (expected one result, found ${rows.length})`,
          rows,
        ),
      );
      continue;
    }
    try {
      verifyRow(rows[0], label);
      verified.push(rows[0]);
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      problems.push(withCaptureDetails(error.message, rows));
    }
  }
  assert.ok(
    problems.length === 0,
    `Page fidelity report verification failed:\n${problems.join("\n")}`,
  );
  return verified;
}

async function main() {
  const [directory, mode] = process.argv.slice(2);
  assert.ok(
    directory && (mode === undefined || mode === "--targeted"),
    "usage: verify-page-fidelity-report.mjs EVIDENCE [--targeted]",
  );
  const reportPath = path.join(directory, "report.json");
  let report;
  try {
    report = JSON.parse(await readFile(reportPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Cannot read fidelity report ${reportPath}: ${error.message}`,
      { cause: error },
    );
  }
  const rows = verifyPageFidelityRows(report, mode === "--targeted");
  const { PNG } = createRequire(import.meta.url)(
    "playwright-core/lib/utilsBundle",
  );
  for (const row of rows) {
    const folder = path.join(directory, row.viewport, row.region);
    const label = `${row.region} at ${row.viewport}`;
    const dimensions = {};
    for (const file of [
      "design.png",
      "design-repeat-1.png",
      "design-repeat-2.png",
      "app.png",
      "app-diff.png",
      "app-overlay.png",
    ]) {
      const imagePath = path.join(folder, file);
      let png;
      try {
        png = PNG.sync.read(await readFile(imagePath));
      } catch (error) {
        throw new Error(
          `${label}: ${file}: cannot read or decode PNG ${imagePath}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      assert.ok(
        png.width > 0 && png.height > 0,
        `${label}: ${file}: empty image`,
      );
      dimensions[file] = [png.width, png.height];
    }
    for (const file of ["design-repeat-1.png", "design-repeat-2.png"]) {
      assert.deepEqual(
        dimensions[file],
        dimensions["design.png"],
        `${label}: ${file}: dimensions ${dimensions[file].join("x")} differ from design.png ${dimensions["design.png"].join("x")}`,
      );
    }
    // The durable queued log carries the actual differences for the #524 finisher,
    // even after the managed checkout is removed. CI retains the contact sheets.
    console.log(
      JSON.stringify({
        region: row.region,
        viewport: row.viewport,
        self: row.selfCheck.summary,
        app: row.app.summary,
        pixels: row.app.pixels,
        structureDifferences: row.app.structure.differenceCount,
        dimensions,
      }),
    );
  }
  console.log(
    `Verified ${rows.length} pending Page fidelity rows and image sets.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
)
  await main();
