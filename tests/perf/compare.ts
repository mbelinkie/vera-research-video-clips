import {
  BUNDLE_KEYS,
  compareBudget,
  receiptSchema,
  type Baseline,
  type Bundle,
} from "./budget.ts";
import { TIMING_KEYS, type TimingKey } from "./measurement.ts";

// Calibrated on CI; the measurements are in README.md, "head against base".
/** Base/head browser runs per comparison; each run takes SAMPLE_COUNT samples. */
export const PAIR_COUNT = 10;
/** Head may exceed base by this share before a timing counts as slower. */
export const RELATIVE_MARGIN = 0.1;
/** Paint timings move in 16.7 ms frames, so one frame is never a regression. */
export const FRAME_ALLOWANCE_MS = 20;
/** Absolute ceiling, as a multiple of the committed baseline timing. */
export const CEILING_FACTOR = 2;

export type ComparisonRow = {
  key: TimingKey;
  /** Undefined when the base could not be measured. */
  base?: number;
  head: number;
  limit?: number;
  ceiling: number;
  slower: boolean;
  overCeiling: boolean;
};
export type Comparison = {
  status: "pass" | "fail" | "incomplete";
  rows: ComparisonRow[];
  bundle: ReturnType<typeof compareBudget>;
};

export function medianOf(values: readonly number[]): number {
  if (!values.length || values.some((v) => !Number.isFinite(v) || v <= 0))
    throw new Error("Median needs finite positive samples");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const pooled = (receipts: readonly unknown[], key: TimingKey) =>
  medianOf(receipts.flatMap((raw) => receiptSchema.parse(raw).samples[key]));

/**
 * `base` is undefined when no usable base exists. Then only the absolute
 * limits apply, and the best possible status is "incomplete", never "pass".
 */
export function compareRuns(
  baseline: Baseline,
  bundle: Bundle,
  head: readonly unknown[],
  base: readonly unknown[] | undefined,
  pairs = PAIR_COUNT,
): Comparison {
  if (head.length !== pairs || (base && base.length !== pairs))
    throw new Error(
      `Expected ${pairs} runs per side, got base ${base?.length ?? "none"} and head ${head.length}`,
    );
  const rows = TIMING_KEYS.map((key): ComparisonRow => {
    const now = pooled(head, key);
    const ceiling = baseline.metrics[key] * CEILING_FACTOR;
    const overCeiling = now > ceiling;
    if (!base) return { key, head: now, ceiling, slower: false, overCeiling };
    const before = pooled(base, key);
    const limit =
      before + Math.max(before * RELATIVE_MARGIN, FRAME_ALLOWANCE_MS);
    return {
      key,
      base: before,
      head: now,
      limit,
      ceiling,
      slower: now > limit,
      overCeiling,
    };
  });
  // Bundle bytes do not vary by runner, so their committed budget still applies.
  const budget = compareBudget(baseline, { ...baseline.metrics, ...bundle });
  const bundleRows = budget.filter((row) =>
    (BUNDLE_KEYS as readonly string[]).includes(row.key),
  );
  const failed =
    rows.some((row) => row.slower || row.overCeiling) ||
    bundleRows.some((row) => !row.pass);
  return {
    status: failed ? "fail" : base ? "pass" : "incomplete",
    rows,
    bundle: bundleRows,
  };
}

const ms = (value: number | undefined) =>
  value === undefined ? "not measured" : value.toFixed(1);

export function timingTable(rows: readonly ComparisonRow[]): string {
  return [
    "| Timing (ms, median) | Base | Head | Change | Limit | Ceiling | Result |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ...rows.map((row) => {
      const change =
        row.base === undefined
          ? "n/a"
          : `${row.head >= row.base ? "+" : ""}${((row.head / row.base - 1) * 100).toFixed(1)}%`;
      const result = row.overCeiling
        ? "FAIL: over ceiling"
        : row.slower
          ? "FAIL: slower than base"
          : row.base === undefined
            ? "NOT COMPARED"
            : "PASS";
      return `| ${row.key} | ${ms(row.base)} | ${ms(row.head)} | ${change} | ${ms(row.limit)} | ${ms(row.ceiling)} | ${result} |`;
    }),
  ].join("\n");
}
