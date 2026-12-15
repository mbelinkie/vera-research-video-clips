// A pending region does not block the normal comparator. For #264, require
// actual desktop measurements at both sizes, while leaving visual approval
// and locking to the Producer/independent reviewer. Never edit the comparator.
// The approved geometry is exact; remaining structure/pixels stay visible.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const reportPath = process.argv[2];
assert(reportPath, "Provide the fidelity gate report.json");
const report = JSON.parse(readFileSync(reportPath, "utf8"));
assert.equal(report.pass, true, "Full/selected fidelity gate failed");
for (const viewport of ["1280x800", "1024x768"]) {
  for (const region of [
    "research.local-files.add",
    `state.research-r14.desktop.add-file.${viewport}`,
    "research.local-files.web",
  ]) {
    const rows = report.results.filter(
      (row) => row.region === region && row.viewport === viewport,
    );
    assert.equal(rows.length, 1, `Missing/duplicate ${region} at ${viewport}`);
    const row = rows[0];
    assert.equal(row.selfCheck.pass, true, `Unstable ${region}`);
    assert.equal(row.app?.measured, true, row.app?.reason ?? region);
    if (region === "research.local-files.add") {
      assert.ok(
        row.app.exceptionsApplied.includes("rs-df-21-native-file-panel-height"),
      );
      assert.deepEqual(row.app.sizeAccepted, {
        design: { width: 438, height: 167 },
        app: { width: 438, height: 117 },
      });
      assert.equal(row.app.stable, true);
      assert.deepEqual(row.app.structure.elements, { design: 14, app: 9 });
    }
    if (region === "research.local-files.web") {
      assert.equal(row.status, "locked");
      assert.equal(row.app.pass, true);
      assert.equal(row.app.pixels.changedPixels, 0);
      assert.equal(row.app.structure.differenceCount, 0);
    }
    console.log(
      JSON.stringify({
        region,
        viewport,
        status: row.status,
        summary: row.app.summary,
        pixels: row.app.pixels,
        structureDifferenceCount: row.app.structure.differenceCount,
        exceptionsApplied: row.app.exceptionsApplied,
      }),
    );
  }
}
