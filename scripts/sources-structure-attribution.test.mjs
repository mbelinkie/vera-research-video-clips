import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(
  new URL("./report-sources-structure-attribution.mjs", import.meta.url),
);
const desktop = "research.sources.list.desktop";
const web = "research.sources.list.web";
const count = { index: -1, property: "element count", design: 283, app: 267 };
const height = {
  index: 0,
  path: "div",
  property: "box.height",
  design: 715,
  app: 964,
};
const unknown = {
  index: 47,
  path: "div>div:2>span:1",
  property: "aria.aria-label",
  design: "Date",
};

function row(
  region = desktop,
  viewport = "1280x800",
  differences = [count, height, unknown],
  total = 5,
) {
  return {
    region,
    viewport,
    app: {
      measured: true,
      pass: false,
      exceptionsApplied: [],
      structure: {
        match: total === 0,
        elements: { design: 283, app: 267 },
        differenceCount: total,
        differences,
      },
    },
  };
}
function report(...results) {
  return { schemaVersion: 1, pass: false, results };
}
function fixture(t, input) {
  const dir = mkdtempSync(path.join(tmpdir(), "sources-attribution-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "report.json");
  writeFileSync(
    file,
    typeof input === "string" ? input : JSON.stringify(input),
  );
  return { dir, file };
}
function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}
function result(...args) {
  const proc = run(...args);
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, "");
  return JSON.parse(proc.stdout);
}
function failure(pattern, ...args) {
  const proc = run(...args);
  assert.equal(proc.status, 1, proc.stderr);
  assert.equal(proc.stdout, "");
  assert.match(proc.stderr, pattern);
}
function measured(output, region = desktop, viewport = "1280x800") {
  return output.pairs.find(
    (pair) => pair.region === region && pair.viewport === viewport,
  );
}
test("saved example: element count, root height and unknown omitted entries conserve total", (t) => {
  const { dir } = fixture(t, report(row()));
  const output = result(dir);
  const pair = measured(output);
  assert.equal(pair.counts["element-count"], 1);
  assert.equal(pair.counts["scroll-heights"], 1);
  assert.equal(pair.counts.unexplained, 3);
  assert.equal(pair.unexplainedRetained, 1);
  assert.equal(pair.unretained, 2);
  assert.equal(pair.retained, 3);
  assert.equal(pair.reportedTotal, 5);
  assert.equal(pair.coverage, "partial");
  assert.deepEqual(pair.unknownExamples, [unknown]);
  assert.equal(
    Object.values(pair.counts).reduce((a, b) => a + b, 0),
    5,
  );
});
test("saved example: exact width delta is distinct from unknown geometry and modes stay separate", (t) => {
  const width = {
    index: 0,
    path: "div",
    property: "box.width",
    design: 1024,
    app: 1008,
  };
  const child = { ...width, index: 1, path: "div>div:0" };
  const { file } = fixture(
    t,
    report(row(web, "1024x768", [count, width, child], 3), row(), {
      region: desktop,
      viewport: "1024x768",
      app: { measured: false, reason: "app skipped (--no-app)" },
    }),
  );
  const output = result(file);
  const pair = measured(output, web, "1024x768");
  assert.equal(pair.counts["frame-gutters"], 1);
  assert.equal(pair.counts.unexplained, 1);
  assert.equal(pair.coverage, "complete");
  assert.equal(pair.unretained, 0);
  assert.equal(output.pairCoverage, "partial");
  assert.equal(output.pairs.length, 4);
  assert.equal(measured(output, web, "1280x800").status, "missing");
  assert.equal(
    measured(output, desktop, "1024x768").reason,
    "app skipped (--no-app)",
  );
  assert.equal(measured(output, desktop, "1024x768").status, "unmeasured");
  assert.equal(measured(output).reportedTotal, 5);
});
test("rejects malformed, duplicate, and absent input with contextual errors", (t) => {
  failure(/usage/i);
  failure(
    /report\.json/,
    path.join(tmpdir(), "nonexistent-571", "report.json"),
  );
  failure(/report\.json/, fixture(t, "{").file);
  failure(/schemaVersion/, fixture(t, { schemaVersion: 2, results: [] }).file);
  failure(/duplicate pair/, fixture(t, report(row(), row())).file);
  failure(
    /no measured/,
    fixture(
      t,
      report({
        region: desktop,
        viewport: "1280x800",
        app: { measured: false, reason: "skipped" },
      }),
    ).file,
  );
  failure(
    /examples exceed total/,
    fixture(t, report(row(desktop, "1280x800", [count], 0))).file,
  );
  failure(
    /duplicate index\/property/,
    fixture(t, report(row(desktop, "1280x800", [count, height, height], 3)))
      .file,
  );
  failure(
    /invalid index\/path/,
    fixture(
      t,
      report(row(desktop, "1280x800", [count, { ...height, index: 267 }], 2)),
    ).file,
  );
  failure(
    /invalid design count/,
    fixture(t, report(row(desktop, "1280x800", [{ ...count, design: 2 }], 1)))
      .file,
  );
  failure(
    /equal values/,
    fixture(
      t,
      report(
        row(desktop, "1280x800", [count, { ...height, app: height.design }], 2),
      ),
    ).file,
  );
});

test("complete pair coverage, zero counts, missing roots and exceptions are distinct", (t) => {
  const empty = row(desktop, "1024x768", [], 0);
  empty.app.structure.elements = { design: 2, app: 2 };
  const root = row(web, "1280x800");
  root.app.structure = {
    match: false,
    differenceCount: 1,
    differences: [{ property: "region root", design: false, app: false }],
  };
  const excepted = row(web, "1024x768", [height], 1);
  excepted.app.exceptionsApplied = ["accepted-other-difference"];
  const control = row("research.sources.list");
  const { file } = fixture(t, report(excepted, control, root, empty, row()));
  const output = result(file);
  assert.equal(output.pairCoverage, "complete");
  assert.deepEqual(
    output.pairs.map((p) => [p.region, p.viewport]),
    [
      [desktop, "1280x800"],
      [desktop, "1024x768"],
      [web, "1280x800"],
      [web, "1024x768"],
    ],
  );
  const zero = measured(output, desktop, "1024x768");
  assert.equal(zero.reportedTotal, 0);
  assert.equal(zero.coverage, "complete");
  assert.ok(Object.values(zero.counts).every((n) => n === 0));
  const missingRoot = measured(output, web);
  assert.equal(missingRoot.reportedTotal, 1);
  assert.equal(missingRoot.counts.unexplained, 1);
  assert.equal(missingRoot.unknownExamples[0].property, "region root");
  const exceptions = measured(output, web, "1024x768");
  assert.equal(exceptions.counts["scroll-heights"], 0);
  assert.equal(exceptions.counts.unexplained, 1);
  assert.deepEqual(exceptions.exceptionsApplied, ["accepted-other-difference"]);
  failure(/no measured/, fixture(t, report(control)).file);
});

test("rejects invalid scalar values, sentinel shape, match flag and unmeasured reason", (t) => {
  for (const [change, pattern] of [
    [
      (r) => {
        r.app.structure.differences[1] = { ...height, app: null };
      },
      /invalid difference value/,
    ],
    [
      (r) => {
        r.app.structure.differences = [height];
      },
      /missing leading element count/,
    ],
    [
      (r) => {
        r.app.structure.match = true;
      },
      /inconsistent match/,
    ],
    [
      (r) => {
        r.app = { measured: false };
      },
      /missing unmeasured reason/,
    ],
    [
      (r) => {
        r.app.structure = {
          match: false,
          differenceCount: 1,
          differences: [{ property: "region root", design: true, app: true }],
        };
      },
      /invalid missing region root/,
    ],
  ]) {
    const input = row();
    change(input);
    failure(pattern, fixture(t, report(input)).file);
  }
});
