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

export function verifyPageFidelityRows(report, targeted = false) {
  assert.equal(report.pass, true, "fidelity gate failed");
  assert.equal(report.designRenders, 3, "expected three design renders");
  return pageFidelityRows(targeted).map(({ region, viewport }) => {
    const label = `${region} at ${viewport}`;
    const rows = report.results.filter(
      (r) => r.region === region && r.viewport === viewport,
    );
    assert.equal(rows.length, 1, `${label}: expected one result`);
    const [row] = rows;
    assert.equal(row.status, "pending", `${label}: not pending`);
    assert.equal(row.selfCheck.pass, true, `${label}: design not repeatable`);
    assert.equal(
      row.selfCheck.renders,
      report.designRenders,
      `${label}: incomplete renders`,
    );
    assert.equal(
      row.selfCheck.repeats.length,
      report.designRenders - 1,
      `${label}: incomplete repeats`,
    );
    assert.ok(
      row.selfCheck.repeats.every((r) => r.pass),
      `${label}: failed repeat`,
    );
    assert.equal(
      row.app?.measured,
      true,
      `${label}: ${row.app?.reason ?? "not measured"}`,
    );
    assert.equal(row.app.stable, true, `${label}: app did not settle`);
    assert.ok(
      row.app.pixels && Number.isInteger(row.app.structure?.differenceCount),
      `${label}: missing metrics`,
    );
    return row;
  });
}

async function main() {
  const [directory, mode] = process.argv.slice(2);
  assert.ok(
    directory && (mode === undefined || mode === "--targeted"),
    "usage: verify-page-fidelity-report.mjs EVIDENCE [--targeted]",
  );
  const report = JSON.parse(
    await readFile(path.join(directory, "report.json"), "utf8"),
  );
  const rows = verifyPageFidelityRows(report, mode === "--targeted");
  const { PNG } = createRequire(import.meta.url)(
    "playwright-core/lib/utilsBundle",
  );
  for (const row of rows) {
    const folder = path.join(directory, row.viewport, row.region);
    const dimensions = {};
    for (const file of [
      "design.png",
      "design-repeat-1.png",
      "design-repeat-2.png",
      "app.png",
      "app-diff.png",
      "app-overlay.png",
    ]) {
      const png = PNG.sync.read(await readFile(path.join(folder, file)));
      assert.ok(
        png.width > 0 && png.height > 0,
        `${folder}/${file}: empty image`,
      );
      dimensions[file] = [png.width, png.height];
    }
    assert.deepEqual(
      dimensions["design-repeat-1.png"],
      dimensions["design.png"],
    );
    assert.deepEqual(
      dimensions["design-repeat-2.png"],
      dimensions["design.png"],
    );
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
