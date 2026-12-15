// RS-DF-16 (#259) evidence reader, not a change to the fidelity gate. Run
// after `npm run build:web` and
//   npm run fidelity:gate -- --region research.add.typed,research.add.typed.filled,research.source.offline.status,research.source.offline.quotes --evidence out/fidelity/rs-df-16
// Pending differences are allowed, but a missing reachable capture is not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const regions = [
  "research.add.typed",
  "research.add.typed.filled",
  "research.source.offline.status",
  "research.source.offline.quotes",
];
const report = JSON.parse(
  readFileSync("out/fidelity/rs-df-16/report.json", "utf8"),
);
assert.equal(report.pass, true, JSON.stringify(report.failures));
for (const region of regions)
  for (const viewport of ["1280x800", "1024x768"]) {
    const result = report.results.find(
      (entry) => entry.region === region && entry.viewport === viewport,
    );
    assert.ok(result, `${region} ${viewport} was not captured`);
    assert.equal(result.selfCheck.pass, true, result.selfCheck.summary);
    assert.equal(result.app.measured, true, result.app.reason);
    console.log(
      JSON.stringify({
        region,
        viewport,
        status: result.status,
        summary: result.app.summary,
        structureDifferences: result.app.structure.differences.slice(0, 10),
      }),
    );
  }
