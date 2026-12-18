import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string" && v.trim().length > 0;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const keyFor = (region, viewport) => JSON.stringify([region, viewport]);

function pageRegion(region) {
  return (
    region === "research.page.workspace" ||
    region.startsWith("research.page.workspace.") ||
    region === "research.pages.page-workspace" ||
    region.startsWith("state.research-r5-workspace.")
  );
}

function indexReport(report, side) {
  if (
    !record(report) ||
    report.schemaVersion !== 1 ||
    !Array.isArray(report.results)
  ) {
    throw new Error(
      side + ": expected fidelity report schemaVersion 1 and results array",
    );
  }
  const index = new Map();
  for (const [i, row] of report.results.entries()) {
    if (!record(row) || !text(row.region) || !text(row.viewport)) {
      throw new Error(
        side + ": results[" + i + "] needs region and viewport strings",
      );
    }
    if (!pageRegion(row.region)) continue;
    const key = keyFor(row.region, row.viewport);
    if (index.has(key)) {
      throw new Error(
        side + ": duplicate pair " + row.region + " at " + row.viewport,
      );
    }
    index.set(key, row);
  }
  return index;
}

function numeric(value, valid, reason) {
  return valid(value) ? { value, reason: null } : { value: null, reason };
}
function absent(state, reason) {
  return {
    state,
    reason,
    pixel: { value: null, reason },
    structure: { value: null, reason },
  };
}
function sideMetrics(row) {
  if (!row) return absent("missing", "pair absent from report");
  if (row.app?.measured !== true) {
    const failed = row.app?.captureFailed === true;
    return absent(
      failed ? "capture failed" : "unmeasured",
      text(row.app?.reason) ? row.app.reason : "no measured app result",
    );
  }
  const app = row.app;
  const pixel =
    app.pixels?.geometryMatch === true
      ? numeric(
          app.pixels.changedPercent,
          (v) => Number.isFinite(v) && v >= 0 && v <= 100,
          "changedPercent unavailable or invalid",
        )
      : {
          value: null,
          reason:
            app.pixels?.geometryMatch === false
              ? "geometry mismatch"
              : "pixel geometry unavailable",
        };
  const structure = numeric(
    app.structure?.differenceCount,
    (v) => Number.isSafeInteger(v) && v >= 0,
    "differenceCount unavailable or invalid",
  );
  return { state: "measured", reason: null, pixel, structure };
}
function direction(a, b) {
  if (a === null || b === null) return "n/a";
  return b < a ? "improved" : b > a ? "regressed" : "unchanged";
}
function warnings(before, after) {
  const messages = [];
  for (const [label, row] of [
    ["before", before],
    ["after", after],
  ]) {
    if (row?.app?.stable === false)
      messages.push(label + " app comparison never settled");
    if (row?.selfCheck?.pass === false)
      messages.push(label + " design self-check failed");
  }
  if (
    text(before?.reference) &&
    text(after?.reference) &&
    before.reference !== after.reference
  ) {
    messages.push("reference changed");
  }
  const ids = (row) => {
    const list = row?.app?.exceptionsApplied;
    return Array.isArray(list) && list.every(text)
      ? JSON.stringify([...new Set(list)].sort(cmp))
      : null;
  };
  const a = ids(before),
    b = ids(after);
  if (a !== null && b !== null && a !== b)
    messages.push("exception IDs changed");
  return messages;
}
function verdict(before, after, directions, notes) {
  if (before.state === "missing") return "missing before";
  if (after.state === "missing") return "missing after";
  if (before.state !== "measured" || after.state !== "measured") {
    const sides = [];
    if (before.state !== "measured") sides.push(before.state + " before");
    if (after.state !== "measured") sides.push(after.state + " after");
    return sides.join("; ");
  }
  if (notes.length) return "not comparable (capture/basis warning)";
  if (directions.includes("n/a")) return "not comparable (partial)";
  if (directions.includes("improved") && directions.includes("regressed"))
    return "mixed";
  if (directions.includes("improved")) return "improved";
  if (directions.includes("regressed")) return "regressed";
  return "unchanged";
}
export function comparePageFidelityReports(beforeReport, afterReport) {
  const before = indexReport(beforeReport, "before");
  const after = indexReport(afterReport, "after");
  const rows = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key),
      b = after.get(key);
    const { region, viewport } = a ?? b;
    const prior = sideMetrics(a),
      next = sideMetrics(b);
    const pixelDirection = direction(prior.pixel.value, next.pixel.value);
    const structureDirection = direction(
      prior.structure.value,
      next.structure.value,
    );
    const notes = warnings(a, b);
    rows.push({
      region,
      viewport,
      before: prior,
      after: next,
      pixelDirection,
      structureDirection,
      warnings: notes,
      verdict: verdict(
        prior,
        next,
        [pixelDirection, structureDirection],
        notes,
      ),
    });
  }
  if (!rows.length)
    throw new Error("no Research Page workspace pairs in either report");
  return rows.sort(
    (a, b) => cmp(a.region, b.region) || cmp(a.viewport, b.viewport),
  );
}

// Keep every record on one line, even if a saved capture error contains a
// newline, control character or table delimiter.
function cell(value) {
  return JSON.stringify(value)
    .slice(1, -1)
    .replaceAll("|", "\\|")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function metricCell(side, name, suffix = "") {
  if (side.state !== "measured") return `${side.state} (${side.reason})`;
  const { value, reason } = side[name];
  return value === null ? `n/a (${reason})` : `${value}${suffix}`;
}

export function formatComparison(rows) {
  const lines = [
    "Research Page fidelity comparison (before -> after)",
    "Region | Viewport | Pixels before | Pixels after | Pixel direction | Structure before | Structure after | Structure direction | Verdict | Warnings",
  ];
  for (const row of rows) {
    lines.push(
      [
        row.region,
        row.viewport,
        metricCell(row.before, "pixel", "%"),
        metricCell(row.after, "pixel", "%"),
        row.pixelDirection,
        metricCell(row.before, "structure"),
        metricCell(row.after, "structure"),
        row.structureDirection,
        row.verdict,
        row.warnings.join("; ") || "none",
      ]
        .map(cell)
        .join(" | "),
    );
  }
  lines.push(
    "Pixels = changed-pixel percentage; structure = difference count. Lower is better for each recorded metric.",
    "Raw diagnostic only: differences in capture environment or comparison basis may affect the numbers even without warnings. Not a fidelity gate or visual approval.",
  );
  return lines.join("\n") + "\n";
}

async function readReport(file, side) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${side}: cannot read report ${file}: ${error.message}`, {
      cause: error,
    });
  }
}

export async function main(args) {
  if (args.length !== 2 || args.some((arg) => !arg || arg.startsWith("-"))) {
    throw new Error(
      "Usage: node scripts/compare-page-fidelity-reports.mjs BEFORE_REPORT_JSON AFTER_REPORT_JSON",
    );
  }
  const [beforeFile, afterFile] = args.map((arg) => path.resolve(arg));
  const before = await readReport(beforeFile, "before");
  const after = await readReport(afterFile, "after");
  let rows;
  try {
    rows = comparePageFidelityReports(before, after);
  } catch (error) {
    const file = error.message.startsWith("before:")
      ? beforeFile
      : error.message.startsWith("after:")
        ? afterFile
        : `${beforeFile} and ${afterFile}`;
    throw new Error(`${error.message} (report: ${file})`, { cause: error });
  }
  process.stdout.write(formatComparison(rows));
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
