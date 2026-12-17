// Ticket-specific assertion on the unchanged fidelity gate's report.
// The review frames have their own heights. Playwright checks the exact
// viewport remainder below the live controls in both app shells.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const report = JSON.parse(
  readFileSync("out/fidelity/rs519-final/report.json", "utf8"),
);
const regions = ["research.sources.list.desktop", "research.sources.list.web"];
const viewports = [
  ["1280x800", { width: 1280, height: 800 }],
  ["1024x768", { width: 1024, height: 768 }],
];
for (const region of regions) {
  for (const [viewport, viewportSize] of viewports) {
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
    console.log(JSON.stringify({ region, viewport, source, candidate }));
    assert.equal(result.app?.measured, true, result.app?.reason);
    assert.equal(result.selfCheck.pass, true);
    assert.equal(
      candidate?.width,
      viewportSize.width,
      `Wrong Sources width for ${region} ${viewport}`,
    );
    assert.ok(
      candidate.height > 0 && candidate.height < viewportSize.height,
      `Sources must fit below the controls for ${region} ${viewport}`,
    );
  }
}
assert.equal(report.pass, true, JSON.stringify(report.failures));
