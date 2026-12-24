// Strict acceptance replay of a fresh --retain-structures Sources capture.
// Keep this in source rather than passing a long inline program to a runner.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  REGIONS,
  VIEWPORTS,
  summarizeReport,
} from "./report-sources-structure-attribution.mjs";

async function main([dir, ...counts]) {
  assert.ok(
    dir &&
      counts.length === VIEWPORTS.length &&
      counts.every((n) => /^\d+$/.test(n) && Number.isSafeInteger(Number(n))),
    "Usage: node scripts/verify-sources-structure-attribution.mjs EVIDENCE_DIR EXPECTED_1280_COUNT EXPECTED_1024_COUNT",
  );
  const read = async (...parts) =>
    JSON.parse(await readFile(path.join(dir, ...parts), "utf8"));
  const report = await read("report.json");
  assert.equal(report.pass, true, "fidelity gate did not pass");
  const results = [];
  for (const viewport of VIEWPORTS) {
    for (const region of REGIONS) {
      const entry = await read(viewport, region, "structures.json");
      assert.equal(entry.region, region);
      assert.equal(entry.viewport, viewport);
      results.push(entry);
    }
    const region = "research.sources.list";
    const matches = report.results.filter(
      (r) => r.region === region && r.viewport === viewport,
    );
    assert.equal(
      matches.length,
      1,
      `${viewport}: missing or duplicate locked Book report`,
    );
    const [book] = matches;
    assert.equal(book.status, "locked");
    assert.equal(book.app.measured, true);
    assert.equal(book.app.pass, true);
    assert.equal(book.app.pixels.changedPixels, 0);
    assert.equal(book.app.structure.differenceCount, 0);
    const entry = await read(viewport, region, "structures.json");
    assert.equal(entry.region, region);
    assert.equal(entry.viewport, viewport);
    assert.ok(Array.isArray(entry.design) && entry.design.length > 0);
    assert.deepEqual(entry.design, entry.app);
  }
  const summary = summarizeReport(report, { schemaVersion: 1, results });
  assert.equal(summary.pairCoverage, "complete");
  for (const pair of summary.pairs) {
    const label = `${pair.region} ${pair.viewport}`;
    assert.equal(pair.coverage, "complete", label);
    assert.equal(pair.unretained, 0, label);
    assert.equal(pair.counts.unexplained, 0, label);
    assert.equal(pair.analyzed, pair.reportedTotal, label);
    assert.equal(
      pair.reportedTotal,
      Number(counts[VIEWPORTS.indexOf(pair.viewport)]),
      label,
    );
  }
  console.log(JSON.stringify(summary, null, 2));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
