// Ticket-specific assertion on the unchanged fidelity gate's report.
// Pending review regions must have the requested geometry, not merely a
// report-only status. Locked regions are enforced by the existing gate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const report = JSON.parse(
  readFileSync("out/fidelity/rs519-final/report.json", "utf8"),
);
const regions = ["research.sources.list.desktop", "research.sources.list.web"];
const targets = [
  ["1280x800", { width: 1280, height: 715 }],
  ["1024x768", { width: 1024, height: 685 }],
];
for (const region of regions) {
  for (const [viewport, target] of targets) {
    const matches = report.results.filter(
      (result) => result.region === region && result.viewport === viewport,
    );
    assert.equal(
      matches.length,
      1,
      `Missing or duplicate ${region} ${viewport}`,
    );
    const result = matches[0];
    const pixels = result.app?.pixels;
    // Equal-size comparisons store width/height directly; unequal ones
    // provide separate source/candidate dimensions. Log both formats.
    const source = pixels?.geometryMatch
      ? { width: pixels.width, height: pixels.height }
      : pixels?.source;
    const candidate = pixels?.geometryMatch ? source : pixels?.candidate;
    console.log(
      JSON.stringify({ region, viewport, target, source, candidate }),
    );
    assert.equal(result.app?.measured, true, result.app?.reason);
    assert.equal(result.selfCheck.pass, true);
    assert.deepEqual(
      source,
      target,
      `Unexpected reference size for ${region} ${viewport}`,
    );
    assert.deepEqual(
      candidate,
      target,
      `Wrong Sources geometry for ${region} ${viewport}`,
    );
    assert.equal(pixels?.geometryMatch, true);
  }
}
assert.equal(report.pass, true, JSON.stringify(report.failures));
