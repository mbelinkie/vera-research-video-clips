import { expect, test } from "vitest";
import {
  mergeRows,
  rangeRows,
  reconcileTicks,
  tickRows,
  tickSummary,
  receiptMessage,
} from "./research-import-state.ts";
import { rowKey, freezeImport } from "./research-import-data.ts";
import {
  id,
  makePage,
  makeRow,
  makeReceipt,
  project,
} from "./research-import-test-fixtures.ts";

test("range skips already and viewer, preserves first observed version across searches", () => {
  const rows = [
    makeRow(10),
    makeRow(11, { copyStatus: "already", canImport: false }),
    makeRow(12, { project: { ...project, role: "viewer" }, canImport: false }),
    makeRow(13, { copyStatus: "earlier" }),
  ];
  const selected = tickRows(
    new Map(),
    rangeRows(rows, rowKey(rows[0]!), rowKey(rows[3]!)),
    "editor",
    true,
  );
  expect(selected.size).toBe(2);
  expect(tickSummary(selected, [rows[0]!]).outside).toBe(1);
  const current = { ...rows[0]!, item: { ...rows[0]!.item, version: 2 } };
  const updated = reconcileTicks(selected, makePage([current]));
  expect(updated.get(rowKey(current))?.selection.version).toBe(1);
  expect(updated.get(rowKey(current))?.row.item.version).toBe(2);
  expect(reconcileTicks(updated, makePage([], { projects: [] })).size).toBe(0);
  expect(
    reconcileTicks(updated, makePage([], { targetRole: "viewer" })).size,
  ).toBe(0);
  expect(mergeRows([rows[0]!], [current])).toEqual([current]);
});
test("global cap is visible, never silently truncates", () => {
  const rows = Array.from({ length: 501 }, (_, n) => makeRow(1000 + n));
  const ticks = tickRows(new Map(), rows, "editor", true);
  expect(tickSummary(ticks, rows)).toEqual({
    count: 501,
    outside: 0,
    over: 1,
    canSubmit: false,
  });
  expect(() =>
    freezeImport(
      [...ticks.values()].map((t) => t.selection),
      id(77),
    ),
  ).toThrow();
  expect(
    tickSummary(tickRows(ticks, [rows[0]!], "editor", false), rows).canSubmit,
  ).toBe(true);
});
test("zero imported is not always all already here", () => {
  const row = makeRow();
  const body = freezeImport(
    [{ originProjectId: row.project.id, itemId: row.item.id, version: 1 }],
    id(77),
  );
  expect(receiptMessage(makeReceipt(body, "already"))).toBe(
    "All 1 items are already in this Library. Someone imported them while you were choosing, so nothing new was added.",
  );
  expect(receiptMessage(makeReceipt(body, "unavailable"))).toContain(
    "1 unavailable",
  );
  expect(receiptMessage(makeReceipt(body, "deleted"))).toContain("1 deleted");
});
