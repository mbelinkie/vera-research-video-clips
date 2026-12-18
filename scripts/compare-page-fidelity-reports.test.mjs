import assert from "node:assert/strict";
import test from "node:test";
import { comparePageFidelityReports } from "./compare-page-fidelity-reports.mjs";

const base = "research.page.workspace";
const wide = "1280x800";
const narrow = "1024x768";
const row = (region, viewport, app, extras = {}) => ({
  region,
  viewport,
  status: "pending",
  reference: "r5/workspace",
  selfCheck: {
    pass: true,
    renders: 3,
    repeats: [{ pass: true }, { pass: true }],
  },
  app,
  ...extras,
});
const measured = (percent, count, extras = {}) => ({
  measured: true,
  stable: true,
  pass: false,
  pixels:
    percent === undefined
      ? {
          geometryMatch: false,
          source: { width: 1264, height: 723 },
          candidate: { width: 1280, height: 633 },
          pixelIdentical: false,
        }
      : { geometryMatch: true, changedPercent: percent },
  structure: { differenceCount: count, differences: [] },
  exceptionsApplied: [],
  ...extras,
});
const report = (...results) => ({
  schemaVersion: 1,
  issue: 249,
  pass: false,
  designRenders: 3,
  results,
});
const compare = (a, b) =>
  comparePageFidelityReports(
    report(row(base, wide, a)),
    report(row(base, wide, b)),
  )[0];

test("producer-shaped synthetic reproduction: mixed, geometry mismatch and true zeros", () => {
  const before = report(
    row(base, wide, measured(12.5, 8)),
    row(base, narrow, measured(undefined, 3)),
    row(base + ".reviewed", wide, measured(0, 0)),
  );
  const after = report(
    row(base + ".reviewed", wide, measured(0, 0)),
    row(base, narrow, measured(0, 0)),
    row(base, wide, measured(8, 10)),
  );
  const snapshots = structuredClone([before, after]);
  const rows = comparePageFidelityReports(before, after);
  const [partial, mixed, zero] = rows;
  assert.equal(rows.length, 3);
  assert.equal(partial.viewport, narrow);
  assert.equal(partial.before.pixel.value, null);
  assert.equal(partial.before.pixel.reason, "geometry mismatch");
  assert.equal(partial.after.pixel.value, 0);
  assert.equal(partial.before.structure.value, 3);
  assert.equal(partial.after.structure.value, 0);
  assert.equal(partial.pixelDirection, "n/a");
  assert.equal(partial.structureDirection, "improved");
  assert.equal(partial.verdict, "not comparable (partial)");
  assert.equal(mixed.viewport, wide);
  assert.equal(mixed.before.pixel.value, 12.5);
  assert.equal(mixed.after.pixel.value, 8);
  assert.equal(mixed.before.structure.value, 8);
  assert.equal(mixed.after.structure.value, 10);
  assert.equal(mixed.pixelDirection, "improved");
  assert.equal(mixed.structureDirection, "regressed");
  assert.equal(mixed.verdict, "mixed");
  assert.equal(zero.before.pixel.value, 0);
  assert.equal(zero.after.structure.value, 0);
  assert.equal(zero.verdict, "unchanged");
  assert.deepEqual([before, after], snapshots);
  assert.deepEqual(
    rows,
    comparePageFidelityReports(
      report(...before.results.toReversed()),
      report(...after.results.toReversed()),
    ),
  );
});

test("all comparable directions use raw metrics rather than pass or rounded values", () => {
  for (const [a, b, expected, pixels, structure] of [
    [[1, 2], [0, 0], "improved", "improved", "improved"],
    [[0, 0], [1, 2], "regressed", "regressed", "regressed"],
    [[1, 0], [0, 0], "improved", "improved", "unchanged"],
    [[0, 0], [0, 1], "regressed", "unchanged", "regressed"],
    [[1, 3], [1, 2], "improved", "unchanged", "improved"],
    [[0.000001, 2], [0.000002, 2], "regressed", "regressed", "unchanged"],
    [[0, 1], [1, 0], "mixed", "regressed", "improved"],
    [[100, 42], [100, 42], "unchanged", "unchanged", "unchanged"],
  ]) {
    const result = compare(measured(...a, { pass: true }), measured(...b));
    assert.deepEqual(
      [result.verdict, result.pixelDirection, result.structureDirection],
      [expected, pixels, structure],
    );
  }
});

test("exact scoped union includes overview, base, named and expanded states; excludes lookalikes", () => {
  const sample = measured(0, 0);
  const overview = "research.pages.page-workspace";
  const state = "state.research-r5-workspace.default." + wide;
  const named = base + ".reviewed";
  const before = report(
    row(named, wide, sample),
    row(base, wide, sample),
    row(overview, narrow, sample),
    row(state, narrow, sample),
    row("research.pages.sources-overview", wide, sample),
    row("research.page.workspacex", wide, sample),
  );
  const after = report(
    row(state, wide, sample),
    row(overview, narrow, sample),
    row(named, narrow, sample),
    row("state.research-r5-workspacex.default." + wide, wide, sample),
    row("research.library", wide, sample),
  );
  const rows = comparePageFidelityReports(before, after);
  assert.deepEqual(
    rows.map(({ region, viewport, verdict }) => [region, viewport, verdict]),
    [
      [base, wide, "missing after"],
      [named, narrow, "missing before"],
      [named, wide, "missing after"],
      [overview, narrow, "unchanged"],
      [state, narrow, "missing after"],
      [state, wide, "missing before"],
    ],
  );
  assert.equal(rows[0].before.pixel.value, 0);
  assert.equal(rows[0].after.pixel.value, null);
  assert.equal(
    comparePageFidelityReports(report(), after).every(
      (r) => r.verdict === "missing before",
    ),
    true,
  );
  assert.throws(
    () =>
      comparePageFidelityReports(
        report(row("unrelated", wide, sample)),
        report(),
      ),
    /no Research Page workspace pairs/,
  );
});

test("unmeasured, capture failed and missing app never expose stale numeric metrics", () => {
  const good = measured(0, 0);
  for (const app of [
    undefined,
    null,
    {},
    { ...good, measured: false, reason: "--no-app" },
    { ...good, measured: "true" },
  ]) {
    const result = compare(app, good);
    assert.equal(result.verdict, "unmeasured before");
    assert.equal(result.before.pixel.value, null);
    assert.equal(result.before.structure.value, null);
    assert.equal(result.pixelDirection, "n/a");
    assert.equal(result.structureDirection, "n/a");
  }
  const result = compare(
    { ...good, measured: false, captureFailed: true, reason: "timeout" },
    { measured: false, reason: "--no-app" },
  );
  assert.equal(result.verdict, "capture failed before; unmeasured after");
  assert.equal(result.before.reason, "timeout");
  assert.equal(result.after.reason, "--no-app");
  assert.equal(result.before.pixel.value, null);
  assert.equal(result.after.structure.value, null);
  assert.equal(compare(good, { measured: false }).verdict, "unmeasured after");
  assert.equal(compare({}, {}).verdict, "unmeasured before; unmeasured after");
});

test("invalid numbers and absent geometry are independently unavailable", () => {
  const good = measured(0, 0);
  for (const value of [undefined, null, "0", -1, 101, NaN, Infinity]) {
    const result = compare(
      measured(0, 3, {
        pixels: { geometryMatch: true, changedPercent: value },
      }),
      good,
    );
    assert.equal(result.before.pixel.value, null);
    assert.match(result.before.pixel.reason, /changedPercent/);
    assert.equal(result.structureDirection, "improved");
    assert.equal(result.verdict, "not comparable (partial)");
  }
  for (const value of [
    undefined,
    null,
    "0",
    -1,
    0.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const result = compare(good, measured(5, value));
    assert.equal(result.after.structure.value, null);
    assert.match(result.after.structure.reason, /differenceCount/);
    assert.equal(result.pixelDirection, "regressed");
    assert.equal(result.verdict, "not comparable (partial)");
  }
  for (const geometryMatch of [false, undefined, "true"]) {
    const result = compare(
      measured(0, 3, { pixels: { geometryMatch, changedPercent: 0 } }),
      good,
    );
    assert.equal(result.before.pixel.value, null);
    assert.equal(result.pixelDirection, "n/a");
  }
  const result = compare(
    measured(0, 0, {
      pixels: undefined,
      structure: undefined,
      summary: "0% 0 differences",
    }),
    good,
  );
  assert.equal(result.before.pixel.value, null);
  assert.equal(result.before.structure.value, null);
});

test("basis and capture warnings retain raw metric directions without claiming improvement", () => {
  const a = row(
    base,
    wide,
    measured(5, 3, { stable: false, exceptionsApplied: ["b", "a"] }),
    { selfCheck: { pass: false } },
  );
  const b = row(base, wide, measured(0, 0, { exceptionsApplied: ["c"] }), {
    reference: "other/entry",
  });
  const [result] = comparePageFidelityReports(report(a), report(b));
  assert.deepEqual(result.warnings, [
    "before app comparison never settled",
    "before design self-check failed",
    "reference changed",
    "exception IDs changed",
  ]);
  assert.equal(result.verdict, "not comparable (capture/basis warning)");
  assert.equal(result.pixelDirection, "improved");
  assert.equal(result.structureDirection, "improved");
  assert.equal(result.before.pixel.value, 5);
  assert.equal(result.after.structure.value, 0);
  const reversed = comparePageFidelityReports(report(b), report(a))[0];
  assert.match(
    reversed.warnings.join("; "),
    /after app comparison never settled/,
  );
  assert.match(reversed.warnings.join("; "), /after design self-check failed/);
  assert.deepEqual(
    compare(
      measured(1, 2, { exceptionsApplied: ["a", "b"] }),
      measured(0, 0, { exceptionsApplied: ["b", "a", "a"] }),
    ).warnings,
    [],
  );
  const unknown = row(
    base,
    wide,
    measured(0, 0, { stable: undefined, exceptionsApplied: undefined }),
    { reference: undefined, selfCheck: undefined },
  );
  assert.deepEqual(
    comparePageFidelityReports(report(unknown), report(b))[0].warnings,
    [],
  );
});

test("reject duplicate Page pairs on either side; unrelated duplicates do not affect scope", () => {
  const sample = row(base, wide, measured(0, 0));
  assert.throws(
    () => comparePageFidelityReports(report(sample, sample), report(sample)),
    /before: duplicate pair research\.page\.workspace at 1280x800/,
  );
  assert.throws(
    () => comparePageFidelityReports(report(sample), report(sample, sample)),
    /after: duplicate pair research\.page\.workspace at 1280x800/,
  );
  const unrelated = row("research.library", wide, measured(0, 0));
  assert.equal(
    comparePageFidelityReports(
      report(sample, unrelated, unrelated),
      report(sample),
    ).length,
    1,
  );
});

test("validate schema and row identities even outside the Page scope", () => {
  const valid = report(row(base, wide, measured(0, 0)));
  for (const invalid of [
    null,
    [],
    {},
    { schemaVersion: "1", results: [] },
    { schemaVersion: 1, results: {} },
  ]) {
    assert.throws(
      () => comparePageFidelityReports(invalid, valid),
      /before: expected fidelity report schemaVersion 1 and results array/,
    );
    assert.throws(
      () => comparePageFidelityReports(valid, invalid),
      /after: expected fidelity report schemaVersion 1 and results array/,
    );
  }
  for (const invalid of [
    null,
    {},
    { region: "unrelated", viewport: "" },
    { region: " ", viewport: wide },
    { region: base, viewport: 1 },
  ]) {
    assert.throws(
      () => comparePageFidelityReports(valid, report(invalid)),
      /after: results\[0\] needs region and viewport strings/,
    );
  }
});
