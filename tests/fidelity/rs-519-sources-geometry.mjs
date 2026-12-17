// Ticket-specific assertion on the unchanged fidelity gate's report.
// PR #531 measured the standalone Sources frame below the existing controls
// at 1280x439 and 1024x409. The Producer retired the 715/685 review heights.
// The report contains PNG dimensions, not absolute toolbar bounds, so these
// fixture-specific control insets are independent of the candidate. The live
// Playwright test separately proves toolbar adjacency and list-owned scrolling.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const regions = ["research.sources.list.desktop", "research.sources.list.web"];
const viewports = [
  ["1280x800", { width: 1280, height: 800, controlsHeight: 361 }],
  ["1024x768", { width: 1024, height: 768, controlsHeight: 359 }],
];
// Match the live Sources scrolling assertion, not the fidelity comparator.
const HEIGHT_TOLERANCE_PX = 2;

export function verifySourcesGeometry(report, log = console.log) {
  assert.ok(Array.isArray(report?.results), "Missing fidelity report results");
  for (const region of regions) {
    for (const [viewport, viewportSize] of viewports) {
      const label = `${region} ${viewport}`;
      const matches = report.results.filter(
        (result) => result?.region === region && result?.viewport === viewport,
      );
      assert.equal(matches.length, 1, `Missing or duplicate ${label}`);
      const result = matches[0];
      const pixels = result.app?.pixels;
      // Equal-size comparisons store width/height directly; unequal ones
      // provide separate source/candidate dimensions. Log both formats.
      const source = pixels?.geometryMatch
        ? { width: pixels.width, height: pixels.height }
        : pixels?.source;
      const candidate = pixels?.geometryMatch ? source : pixels?.candidate;
      log(JSON.stringify({ region, viewport, source, candidate }));
      assert.equal(
        result.app?.measured,
        true,
        `${label}: ${result.app?.reason ?? "app not measured"}`,
      );
      assert.equal(
        result.selfCheck?.pass,
        true,
        `${label}: design self-check failed`,
      );
      assert.equal(
        typeof pixels?.geometryMatch,
        "boolean",
        `${label}: missing pixel geometry`,
      );
      assert.equal(
        candidate?.width,
        viewportSize.width,
        `Wrong Sources width for ${label}`,
      );
      assert.ok(
        Number.isSafeInteger(candidate?.height) &&
          candidate.height > 0 &&
          candidate.height < viewportSize.height,
        `Sources must fit below the controls for ${label}`,
      );
      assert.ok(
        Number.isSafeInteger(source?.width) &&
          source.width > 0 &&
          Number.isSafeInteger(source?.height) &&
          source.height > 0,
        `${label}: invalid source pixel dimensions`,
      );
      const expected = viewportSize.height - viewportSize.controlsHeight;
      assert.ok(
        Math.abs(candidate.height - expected) <= HEIGHT_TOLERANCE_PX,
        `Sources must fill the space below the standalone controls for ${label}: expected ${expected} +/- ${HEIGHT_TOLERANCE_PX}px, got ${candidate.height}px`,
      );
    }
  }
  assert.equal(report.pass, true, JSON.stringify(report.failures));
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const reportPath = process.argv[2] ?? "out/fidelity/rs519-final/report.json";
  assert.ok(
    process.argv.length <= 3,
    "usage: rs-519-sources-geometry.mjs [REPORT.json]",
  );
  verifySourcesGeometry(JSON.parse(readFileSync(reportPath, "utf8")));
}
