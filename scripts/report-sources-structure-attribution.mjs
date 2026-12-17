import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const REGIONS = [
  "research.sources.list.desktop",
  "research.sources.list.web",
];
export const VIEWPORTS = ["1280x800", "1024x768"];

// Stable IDs correspond to the tables in design/fidelity/sources-list-attribution.md.
// Ordinary reports support only the three narrow observations below; every
// other cause requires independently saved structures and corroboration.
export const CAUSES = [
  "offset-faq-note",
  "offset-hearing-poster",
  "offset-hearing-note-moment",
  "offset-shade-note",
  "offset-thermal-map",
  "element-count",
  "scroll-heights",
  "frame-gutters",
  "row-width-columns-hide",
  "final-title-wrap",
  "missing-why",
  "missing-moments",
  "shorter-stacks-rows",
  "later-row-movement",
  "missing-status-badges",
  "hearing-poster",
  "thermal-map-icon",
  "hearing-duration",
  "ortiz-duration",
  "subscriber-only",
  "image-dimensions",
  "spanish-captions",
  "empty-library-wording",
  "library-totals",
  "unexplained",
];

const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const nonempty = (value) =>
  typeof value === "string" && value.trim().length > 0;
const scalar = (value) =>
  value === undefined ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  Number.isFinite(value);
const pairKey = (region, viewport) => JSON.stringify([region, viewport]);

export function validateStructure(
  structure,
  label = "structure",
  exceptions = [],
) {
  assert.ok(record(structure), label + ": missing structure");
  const { match, elements, differenceCount, differences } = structure;
  assert.ok(natural(differenceCount), label + ": invalid differenceCount");
  assert.ok(Array.isArray(differences), label + ": missing differences");
  assert.ok(
    differences.length <= differenceCount,
    label + ": examples exceed total",
  );
  assert.equal(match, differenceCount === 0, label + ": inconsistent match");

  // compareCaptures emits this special shape when either capture root is
  // missing, including when both are missing. It has no element counts.
  if (differences.some((d) => d?.property === "region root")) {
    const d = differences[0];
    assert.ok(
      differenceCount === 1 &&
        differences.length === 1 &&
        record(d) &&
        d.property === "region root" &&
        typeof d.design === "boolean" &&
        typeof d.app === "boolean" &&
        !(d.design && d.app) &&
        !Object.hasOwn(d, "index") &&
        !Object.hasOwn(d, "path") &&
        elements === undefined,
      label + ": invalid missing region root",
    );
    return structure;
  }

  assert.ok(
    record(elements) && natural(elements.design) && natural(elements.app),
    label + ": invalid element counts",
  );
  const seen = new Set();
  for (const d of differences) {
    assert.ok(
      record(d) && nonempty(d.property),
      label + ": invalid difference",
    );
    if (d.property === "element count") {
      assert.equal(d.index, -1, label + ": invalid count index");
      assert.equal(d.design, elements.design, label + ": invalid design count");
      assert.equal(d.app, elements.app, label + ": invalid app count");
      assert.notEqual(d.design, d.app, label + ": equal element counts");
      assert.ok(!Object.hasOwn(d, "path"), label + ": invalid count path");
    } else {
      assert.ok(
        natural(d.index) &&
          d.index < Math.min(elements.design, elements.app) &&
          nonempty(d.path),
        label + ": invalid index/path",
      );
      // JSON serialization omits undefined sides, but an explicit null or
      // object is not a scalar emitted by the collector/comparator.
      assert.ok(
        scalar(d.design) && scalar(d.app),
        label + ": invalid difference value",
      );
      assert.notEqual(d.design, d.app, label + ": equal values");
    }
    const key = JSON.stringify([d.index, d.property]);
    assert.ok(!seen.has(key), label + ": duplicate index/property");
    seen.add(key);
  }
  if (elements.design !== elements.app && exceptions.length === 0) {
    assert.ok(
      differenceCount > 0,
      label + ": unequal element counts without difference",
    );
    if (differences.length > 0)
      assert.equal(
        differences[0].property,
        "element count",
        label + ": missing leading element count",
      );
  }
  return structure;
}

function classifyReportExample(d, exceptions) {
  if (d.property === "element count") return "element-count";
  // Default regions have a single div root. These are observed geometry
  // patterns, not proof of the historical mechanism or an offset elsewhere.
  if (
    exceptions.length === 0 &&
    d.index === 0 &&
    d.path === "div" &&
    Number.isFinite(d.design) &&
    Number.isFinite(d.app)
  ) {
    if (d.property === "box.height" && d.app > d.design)
      return "scroll-heights";
    if (d.property === "box.width" && d.design - d.app === 16)
      return "frame-gutters";
  }
  return "unexplained";
}

export function summarizeStructure(
  structure,
  {
    label = "structure",
    exceptions = [],
    entries = structure?.differences,
    classify = (d) => classifyReportExample(d, exceptions),
  } = {},
) {
  validateStructure(structure, label, exceptions);
  assert.ok(
    Array.isArray(entries) &&
      entries.length >= structure.differences.length &&
      entries.length <= structure.differenceCount,
    label + ": invalid coverage",
  );
  const counts = Object.fromEntries(CAUSES.map((cause) => [cause, 0]));
  const unknownExamples = [];
  for (const d of entries) {
    const cause = classify(d);
    assert.ok(Object.hasOwn(counts, cause), label + ": invalid cause");
    counts[cause]++;
    if (cause === "unexplained" && unknownExamples.length < 40)
      unknownExamples.push(d);
  }
  const unretained = structure.differenceCount - entries.length;
  const unexplainedRetained = counts.unexplained;
  counts.unexplained += unretained;
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    structure.differenceCount,
    label + ": lost or double-counted differences",
  );
  return {
    reportedTotal: structure.differenceCount,
    retained: structure.differences.length,
    analyzed: entries.length,
    coverage: unretained === 0 ? "complete" : "partial",
    unretained,
    unexplainedRetained,
    counts,
    unknownExamples,
  };
}

export function summarizeReport(report) {
  assert.ok(
    record(report) && report.schemaVersion === 1,
    "invalid schemaVersion (expected 1)",
  );
  assert.ok(Array.isArray(report.results), "missing results array");
  const rows = new Map();
  for (const row of report.results) {
    assert.ok(
      record(row) && nonempty(row.region) && nonempty(row.viewport),
      "invalid result region/viewport",
    );
    const key = pairKey(row.region, row.viewport);
    assert.ok(!rows.has(key), "duplicate pair: " + key);
    rows.set(key, row);
  }
  const pairs = [];
  for (const region of REGIONS) {
    for (const viewport of VIEWPORTS) {
      const row = rows.get(pairKey(region, viewport));
      const pair = { region, viewport };
      const label = region + " " + viewport;
      if (!row) {
        pairs.push({
          ...pair,
          status: "missing",
          reason: "pair absent from report",
        });
        continue;
      }
      assert.ok(
        record(row.app) && typeof row.app.measured === "boolean",
        label + ": invalid app measurement",
      );
      if (!row.app.measured) {
        assert.ok(
          nonempty(row.app.reason),
          label + ": missing unmeasured reason",
        );
        pairs.push({ ...pair, status: "unmeasured", reason: row.app.reason });
        continue;
      }
      const exceptions = row.app.exceptionsApplied;
      assert.ok(
        Array.isArray(exceptions) && exceptions.every(nonempty),
        label + ": invalid exceptionsApplied",
      );
      pairs.push({
        ...pair,
        status: "measured",
        exceptionsApplied: exceptions,
        ...summarizeStructure(row.app.structure, { label, exceptions }),
      });
    }
  }
  const measured = pairs.filter((pair) => pair.status === "measured").length;
  assert.ok(measured > 0, "no measured default Sources pair in report");
  return {
    schemaVersion: 1,
    pairCoverage: measured === pairs.length ? "complete" : "partial",
    pairs,
  };
}

export async function main(args) {
  if (args.length !== 1 || args[0].startsWith("-"))
    throw new Error(
      "Usage: node scripts/report-sources-structure-attribution.mjs EVIDENCE_DIR_OR_REPORT_JSON",
    );
  let file = path.resolve(args[0]);
  try {
    if ((await stat(file)).isDirectory()) file = path.join(file, "report.json");
    const report = JSON.parse(await readFile(file, "utf8"));
    const output = summarizeReport(report);
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  } catch (error) {
    throw new Error(file + ": " + error.message, { cause: error });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
}
