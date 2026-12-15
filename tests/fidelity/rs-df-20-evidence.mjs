// Ticket-specific evidence reader, not a change to the fidelity gate.
// Pending differences are allowed, but a missing reachable capture is not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const region of [
  "research.sources.hide-status",
  "research.sources.hide-status.content",
  "research.sources.hidden-row",
  "research.sources.row",
]) {
  for (const viewport of ["1280x800", "1024x768"]) {
    const report = JSON.parse(
      readFileSync(
        `out/fidelity/rs-df-20/${region}/${viewport}/report.json`,
        "utf8",
      ),
    );
    assert.equal(report.pass, true, JSON.stringify(report.failures));
    assert.equal(report.results.length, 1);
    const result = report.results[0];
    assert.equal(result.region, region);
    assert.equal(result.viewport, viewport);
    assert.equal(result.selfCheck.pass, true);
    assert.equal(result.app.measured, true, result.app.reason);
    console.log(
      JSON.stringify(
        {
          region,
          viewport,
          status: result.status,
          summary: result.app.summary,
          pixels: result.app.pixels,
          structureDifferenceCount: result.app.structure.differenceCount,
          firstTenStructureDifferences: result.app.structure.differences.slice(
            0,
            10,
          ),
        },
        null,
        2,
      ),
    );
  }
}
