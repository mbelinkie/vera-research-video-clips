import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareStructure } from "./visual-fidelity.mjs";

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

// Minimal serialized collector shape. These are synthetic rows, not #517
// evidence or historical totals. Use the actual comparator for saved prefixes.
function element(
  path,
  text = "",
  { role = "", aria = {}, box = {}, style = {} } = {},
) {
  return {
    path,
    tag: path.split(">").at(-1).split(":")[0],
    text,
    role,
    aria,
    box: { x: 0, y: 0, width: 100, height: 20, ...box },
    style,
  };
}
const faqTitle = "Heat advisory FAQ: when Northfield opens cooling centers";
const hearingTitle =
  "City council budget hearing on street-tree maintenance, watering contracts and cooling-center hours (Session 2 of 3)";
function arrays() {
  const make = (isDesign) => {
    const a = [
      element("div"),
      element("div>div:0", "", {
        role: "list",
        aria: { "aria-label": "Sources" },
      }),
    ];
    function addRow(
      n,
      title,
      {
        note = false,
        duration = "",
        status = "",
        library = "None yet",
        y = 0,
      } = {},
    ) {
      const r = "div>div:0>div:" + n;
      const add = (suffix, text = "", props = {}) =>
        a.push(element(r + suffix, text, props));
      add("", "", {
        role: "listitem",
        box: { y, width: isDesign ? 200 : 184, height: 100 },
      });
      add(">div:0");
      add(">div:0>div:0");
      add(">div:0>div:0>img:0");
      add(">div:1");
      add(">div:1>div:0");
      add(">div:1>div:0>button:0", "", {
        box: { width: isDesign ? 100 : 116 },
      });
      add(">div:1>div:0>button:0>span:0", title);
      add(">div:1>div:0>span:1");
      add(">div:1>div:0>span:1>span:0", duration);
      add(">div:1>div:0>button:2", "Hide", {
        aria: { "aria-label": "Hide source: " + title },
      });
      add(">div:1>span:1", "subtitle");
      if (note) {
        add(">div:1>span:2");
        add(">div:1>span:2>span:0", "Why added");
        add(">div:1>span:2>span:1");
        add(">div:1>span:2>span:1>span:0", "A synthetic note");
      }
      add(">span:2", "", { box: { y: y + 4 } });
      add(">span:2>span:0", status, { box: { y: y + 4 } });
      add(">span:3", "Date", { box: { y: y + 4 } });
      add(">span:4", "", { box: { y: y + 4 } });
      add(">span:4>span:0", library, { box: { y: y + 4 } });
    }
    addRow(0, faqTitle, {
      note: isDesign,
      library: isDesign ? "Nothing in Library yet" : "None yet",
    });
    addRow(1, hearingTitle, {
      duration: isDesign ? "2:41:07" : "",
      y: isDesign ? 100 : 80,
    });
    addRow(2, "A synthetic final row", {
      status: isDesign ? "Ready" : "",
      y: isDesign ? 200 : 180,
    });
    // A difference in the same-path but unrecognized frame element is unknown.
    a.push(element("div>span:1", isDesign ? "unknown design" : "unknown app"));
    return a;
  };
  return { design: make(true), app: make(false) };
}
function fullFixture(t, { design, app } = arrays(), limit = 3) {
  const structure = compareStructure(design, app, { limit });
  const input = row();
  input.app.structure = structure;
  const { file, dir } = fixture(t, report(input));
  const sidecar = path.join(dir, "structures.json");
  const companion = {
    schemaVersion: 1,
    results: [{ region: desktop, viewport: "1280x800", design, app }],
  };
  const save = () => writeFileSync(sidecar, JSON.stringify(companion));
  save();
  return { file, sidecar, companion, save, structure, design, app };
}

test("full companion counts original differences once and never invents omitted history", (t) => {
  const { file, sidecar, structure, design, app } = fullFixture(t);
  const partial = measured(result(file));
  const full = measured(result(file, "--structures", sidecar));
  assert.equal(partial.coverage, "partial");
  assert.equal(full.coverage, "complete");
  assert.equal(full.retained, 3);
  assert.equal(full.analyzed, structure.differenceCount);
  assert.equal(full.unretained, 0);
  assert.equal(full.counts["element-count"], 1);
  assert.ok(full.counts["offset-faq-note"] > 0);
  assert.ok(full.counts["missing-why"] > 0);
  assert.ok(full.counts["hearing-duration"] > 0);
  assert.ok(full.counts["later-row-movement"] > 0);
  assert.ok(full.counts["missing-status-badges"] > 0);
  assert.ok(full.counts["empty-library-wording"] > 0);
  assert.ok(full.counts.unexplained > 0);
  assert.equal(full.unexplainedRetained, full.counts.unexplained);
  assert.equal(
    Object.values(full.counts).reduce((a, b) => a + b, 0),
    compareStructure(design, app, { limit: Infinity }).differenceCount,
  );
  assert.deepEqual(measured(result(file, "--structures", sidecar)), full);
});

test("unmatched row titles prevent historical path and offset attribution", (t) => {
  const { design, app } = arrays();
  app.find((e) => e.text === faqTitle).text =
    "A different source in the same slot";
  const { file, sidecar } = fullFixture(t, { design, app });
  const full = measured(result(file, "--structures", sidecar));
  assert.equal(full.counts["offset-faq-note"], 0);
  assert.equal(full.counts["missing-why"], 0);
  assert.equal(full.counts["hearing-duration"], 0);
  assert.equal(full.counts.unexplained, full.reportedTotal - 1);
});

test("full companion rejects mismatched count, prefix, malformed arrays and wrong pairs", (t) => {
  const { file, sidecar, companion, save } = fullFixture(t);
  const original = structuredClone(companion.results[0]);
  function check(change, pattern) {
    companion.results = [structuredClone(original)];
    change(companion.results[0]);
    save();
    failure(pattern, file, "--structures", sidecar);
  }
  check((e) => e.app.pop(), /element counts mismatch/);
  check((e) => (e.app[0].text = "new difference"), /differenceCount mismatch/);
  // Preserve count but alter the saved prefix's value.
  check((e) => (e.app[2].box.width = 183), /retained prefix mismatch/);
  check((e) => (e.design[2].box.x = "0"), /invalid element/);
  check((e) => (e.design[3] = structuredClone(e.design[2])), /duplicate path/);
  check((e) => (e.viewport = "1024x768"), /no measured report/);
  check((e) => companion.results.push(e), /duplicate structures pair/);
  check((e) => (e.region = "research.sources.list"), /invalid structures pair/);
  failure(
    /missing-structures.json/,
    file,
    "--structures",
    path.join(path.dirname(sidecar), "missing-structures.json"),
  );
});

test("full companion handles an omitted JSON property and refuses exceptions and missing roots", (t) => {
  const { design, app } = arrays();
  design[0].style.color = "red";
  const { file, sidecar, structure } = fullFixture(t, { design, app }, 40);
  assert.ok(
    structure.differences.some(
      (d) => d.property === "style.color" && d.app === undefined,
    ),
  );
  const full = measured(result(file, "--structures", sidecar));
  assert.equal(full.coverage, "complete");
  const excepted = row();
  excepted.app.structure = structure;
  excepted.app.exceptionsApplied = ["exception"];
  writeFileSync(file, JSON.stringify(report(excepted)));
  failure(/exceptions unsupported/, file, "--structures", sidecar);
  excepted.app.exceptionsApplied = [];
  excepted.app.structure = {
    match: false,
    differenceCount: 1,
    differences: [{ property: "region root", design: true, app: false }],
  };
  writeFileSync(file, JSON.stringify(report(excepted)));
  failure(/missing root unsupported/, file, "--structures", sidecar);
});

test("hearing title width takes precedence over the row gutter; empty status moves with the row", (t) => {
  const { app } = arrays();
  const design = structuredClone(app);
  const root = "div>div:0>div:1";
  const find = (a, suffix) => a.find((e) => e.path === root + suffix);
  find(design, "").box.width += 16;
  find(design, ">div:1>div:0>button:0").box.width += 16;
  find(design, ">div:1>div:0>span:1>span:0").text = "2:41:07";
  for (const suffix of ["", ">span:2", ">span:2>span:0"])
    find(design, suffix).box.y += 20;
  const { file, sidecar } = fullFixture(t, { design, app });
  const full = measured(result(file, "--structures", sidecar));
  assert.equal(full.reportedTotal, 6);
  assert.equal(full.counts["hearing-duration"], 2);
  assert.equal(full.counts["row-width-columns-hide"], 1);
  assert.equal(full.counts["later-row-movement"], 3);
  assert.equal(full.counts["missing-status-badges"], 0);
  assert.equal(full.counts.unexplained, 0);
});

test("all five appendix offsets require their preceding verified structural changes", (t) => {
  const { design, app } = arrays();
  const list = "div>div:0";
  const rowRoot = (n) => list + ">div:" + n;
  const insertBefore = (a, path, entries) =>
    a.splice(
      a.findIndex((e) => e.path === path),
      0,
      ...entries,
    );
  const note = (root) => [
    element(root),
    element(root + ">span:0", "Why added"),
    element(root + ">span:1"),
    element(root + ">span:1>span:0", "Synthetic"),
  ];
  const hearing = rowRoot(1),
    shade = rowRoot(2),
    thermal = rowRoot(3);
  insertBefore(design, hearing + ">span:2", [
    ...note(hearing + ">div:1>span:2"),
    element(hearing + ">div:1>span:3"),
    element(hearing + ">div:1>span:3>span:0"),
    element(hearing + ">div:1>span:3>span:1", "2 moments · not in Library"),
  ]);
  function replaceImage(a, root, tags) {
    const p = root + ">div:0>div:0";
    a.splice(
      a.findIndex((e) => e.path === p + ">img:0"),
      1,
      ...tags.map((suffix) => element(p + suffix)),
    );
  }
  replaceImage(app, hearing, [">span:0", ">span:1", ">svg:2", ">svg:2>path:0"]);
  for (const a of [design, app]) {
    a.find((e) => e.text === "A synthetic final row").text =
      "The block where the shade came back";
    // Clone a row with new exact title and paths.
    const clone = a
      .filter((e) => e.path === shade || e.path.startsWith(shade + ">"))
      .map((e) => ({
        ...structuredClone(e),
        path: e.path.replace(shade, thermal),
        text:
          e.text === "The block where the shade came back"
            ? "Thermal map, Fairmount block, July.png"
            : e.text,
      }));
    insertBefore(a, "div>span:1", clone);
    // Add a trailing row so the shifted thermal entries remain in the comparator's shared index range.
    insertBefore(
      a,
      "div>span:1",
      clone.map((e) => ({
        ...structuredClone(e),
        path: e.path.replace(thermal, rowRoot(4)),
        text:
          e.text === "Thermal map, Fairmount block, July.png"
            ? "Trailing synthetic row"
            : e.text,
      })),
    );
  }
  insertBefore(design, shade + ">span:2", note(shade + ">div:1>span:2"));
  replaceImage(app, thermal, [
    ">svg:0",
    ">svg:0>rect:0",
    ">svg:0>circle:1",
    ">svg:0>path:2",
  ]);
  const { file, sidecar } = fullFixture(t, { design, app });
  const full = measured(result(file, "--structures", sidecar));
  for (const cause of [
    "offset-faq-note",
    "offset-hearing-poster",
    "offset-hearing-note-moment",
    "offset-shade-note",
    "offset-thermal-map",
    "missing-moments",
    "hearing-poster",
    "thermal-map-icon",
  ])
    assert.ok(full.counts[cause] > 0, cause);
  // Restoring both pictures changes the observed cumulative offsets to
  // 4, 11, 15. The recognized omissions still explain equal paired fields.
  const restored = structuredClone(app);
  for (const root of [hearing, thermal]) {
    const prefix = root + ">div:0>div:0>";
    const start = restored.findIndex((e) => e.path.startsWith(prefix));
    const count = restored.filter((e) => e.path.startsWith(prefix)).length;
    restored.splice(start, count, element(prefix + "img:0"));
  }
  const fixed = fullFixture(t, { design, app: restored });
  const updated = measured(result(fixed.file, "--structures", fixed.sidecar));
  for (const cause of [
    "offset-faq-note",
    "offset-hearing-note-moment",
    "offset-shade-note",
  ])
    assert.ok(updated.counts[cause] > 0, cause);
  for (const cause of [
    "offset-hearing-poster",
    "offset-thermal-map",
    "hearing-poster",
    "thermal-map-icon",
  ])
    assert.equal(updated.counts[cause], 0, cause);
  // The same numerical displacement without the FAQ note label is not an FAQ cause.
  design.find((e) => e.text === "Why added").text = "Unrecognized group";
  const bad = fullFixture(t, { design, app });
  const unknown = measured(result(bad.file, "--structures", bad.sidecar));
  for (const cause of [
    "offset-faq-note",
    "offset-hearing-poster",
    "offset-hearing-note-moment",
    "offset-shade-note",
    "offset-thermal-map",
  ])
    assert.equal(unknown.counts[cause], 0, cause);
});

test("a companion for one measured pair does not imply full coverage for other pairs", (t) => {
  const { file, sidecar, structure } = fullFixture(t);
  const first = row();
  first.app.structure = structure;
  writeFileSync(file, JSON.stringify(report(first, row(web, "1024x768"))));
  const output = result(file, "--structures", sidecar);
  assert.equal(measured(output).coverage, "complete");
  const other = measured(output, web, "1024x768");
  assert.equal(other.coverage, "partial");
  assert.equal(other.unretained, 2);
  assert.equal(output.pairCoverage, "partial");
});

test("full structures distinguish shorter scroll frame, collapsed badge and truthful pending extraction", (t) => {
  const { app } = arrays();
  const design = structuredClone(app);
  for (const path of ["div", "div>div:0"]) {
    design.find((e) => e.path === path).box.height += 188;
  }
  const root = "div>div:0>div:2";
  const field = (a, suffix) => a.find((e) => e.path === root + suffix);
  for (const a of [design, app])
    field(a, ">div:1>div:0>button:0>span:0").text =
      "Photo essay: Fairmount after the planting";
  field(design, ">span:2>span:0").text = "Text ready";
  field(app, ">span:2>span:0").text = "Text pending";
  field(design, ">span:2>span:0").style.color = "green";
  field(app, ">span:2>span:0").style.color = "yellow";
  const pending = fullFixture(t, { design, app });
  const p = measured(result(pending.file, "--structures", pending.sidecar));
  assert.equal(p.counts["scroll-heights"], 2);
  assert.equal(p.counts["photo-essay-text-pending"], 2);
  assert.equal(p.counts.unexplained, 0);
  field(app, ">span:2>span:0").text = "";
  field(app, ">span:2>span:0").style.visibility = "hidden";
  Object.assign(field(app, ">span:2>span:0").box, {
    x: 8,
    width: 0,
    height: 0,
  });
  const collapsed = fullFixture(t, { design, app });
  const c = measured(result(collapsed.file, "--structures", collapsed.sidecar));
  assert.equal(c.counts.unexplained, 0);
  assert.ok(c.counts["missing-status-badges"] >= 5);
  // A position change on a non-collapsed badge remains unexplained.
  field(app, ">span:2>span:0").box.width = 10;
  const visible = fullFixture(t, { design, app });
  const v = measured(result(visible.file, "--structures", visible.sidecar));
  assert.equal(v.counts.unexplained, 1);
});

test("strict capture verification requires all four defaults and exact locked Book at both sizes", (t) => {
  const { dir } = fixture(t, report());
  const verify = fileURLToPath(
    new URL("./verify-sources-structure-attribution.mjs", import.meta.url),
  );
  const runVerify = (...counts) =>
    spawnSync(process.execPath, [verify, dir, ...counts], { encoding: "utf8" });
  const app = arrays().app;
  const structure = compareStructure(app, app);
  const rows = [];
  for (const viewport of ["1280x800", "1024x768"]) {
    for (const region of [desktop, web, "research.sources.list"]) {
      const input = row(region, viewport, [], 0);
      input.status = region === "research.sources.list" ? "locked" : "pending";
      Object.assign(input.app, {
        pass: true,
        pixels: { changedPixels: 0 },
        structure,
      });
      rows.push(input);
      const pair = path.join(dir, viewport, region);
      mkdirSync(pair, { recursive: true });
      writeFileSync(
        path.join(pair, "structures.json"),
        JSON.stringify({ region, viewport, design: app, app }),
      );
    }
  }
  const save = () =>
    writeFileSync(
      path.join(dir, "report.json"),
      JSON.stringify({ ...report(...rows), pass: true }),
    );
  save();
  const good = runVerify("0", "0");
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).pairCoverage, "complete");
  assert.notEqual(runVerify("1", "0").status, 0);
  const book = rows.at(-1);
  book.app.pixels.changedPixels = 1;
  save();
  assert.notEqual(runVerify("0", "0").status, 0);
  book.app.pixels.changedPixels = 0;
  save();
  rmSync(path.join(dir, "1024x768", web, "structures.json"));
  assert.notEqual(runVerify("0", "0").status, 0);
});
