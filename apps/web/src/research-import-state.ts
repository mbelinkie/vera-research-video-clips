import type {
  DialogImportSearchPage,
  DialogImportSelection,
  DialogImportReceipt,
} from "@research-video/contracts";
import {
  eligible,
  rowKey,
  writable,
  type ImportRow,
} from "./research-import-data.ts";

export type Tick = { selection: DialogImportSelection; row: ImportRow };
export type Ticks = ReadonlyMap<string, Tick>;

export function tickRows(
  prior: Ticks,
  rows: readonly ImportRow[],
  role: DialogImportSearchPage["targetRole"],
  on: boolean,
) {
  const next = new Map(prior);
  for (const row of rows) {
    const key = rowKey(row);
    if (!on) next.delete(key);
    else if (eligible(row, role) && !next.has(key))
      next.set(key, {
        selection: {
          originProjectId: row.project.id,
          itemId: row.item.id,
          version: row.item.version,
        },
        row,
      });
  }
  return next;
}

export function rangeRows(
  rows: readonly ImportRow[],
  anchor: string | undefined,
  end: string,
) {
  const a = rows.findIndex((r) => rowKey(r) === anchor);
  const b = rows.findIndex((r) => rowKey(r) === end);
  if (b < 0) return [];
  return a < 0 ? [rows[b]!] : rows.slice(Math.min(a, b), Math.max(a, b) + 1);
}

export function tickSummary(ticks: Ticks, rows: readonly ImportRow[]) {
  const visible = new Set(rows.map(rowKey));
  return {
    count: ticks.size,
    outside: [...ticks.keys()].filter((key) => !visible.has(key)).length,
    over: Math.max(0, ticks.size - 500),
    canSubmit: ticks.size > 0 && ticks.size <= 500,
  };
}

export function mergeRows(
  old: readonly ImportRow[],
  incoming: readonly ImportRow[],
) {
  const rows = new Map(old.map((r) => [rowKey(r), r]));
  for (const row of incoming) rows.set(rowKey(row), row);
  return [...rows.values()];
}

export function reconcileTicks(prior: Ticks, page: DialogImportSearchPage) {
  const projects = new Map(page.projects.map((p) => [p.id, p]));
  const results = new Map(page.results.map((r) => [rowKey(r), r]));
  const ticks = new Map<string, Tick>();
  for (const [key, tick] of prior) {
    const project = projects.get(tick.row.project.id);
    if (!project || !writable(project.role) || !writable(page.targetRole))
      continue;
    const current = results.get(key);
    if (current && !eligible(current, page.targetRole)) continue;
    ticks.set(key, { ...tick, row: current ?? { ...tick.row, project } });
  }
  return ticks;
}

export function receiptMessage(receipt: DialogImportReceipt) {
  if (receipt.already === receipt.items.length)
    return `All ${receipt.already} items are already in this Library. Someone imported them while you were choosing, so nothing new was added.`;
  return [
    receipt.imported
      ? `${receipt.imported} imported`
      : "Nothing new was imported",
    receipt.already ? `${receipt.already} already here` : "",
    receipt.changed ? `${receipt.changed} changed since ticked` : "",
    receipt.deleted ? `${receipt.deleted} deleted in their own project` : "",
    receipt.unavailable ? `${receipt.unavailable} unavailable` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
