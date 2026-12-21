export type SwitchRequest = {
  path: string;
  method: string;
  status: number;
  bytes: number;
  startedMs: number;
  settledMs: number;
  outcome: "fulfilled" | "canceled";
};
export type SwitchSample = {
  scenario: string;
  delayMs: number;
  firstPageMs: number;
  usableMs: number;
  requests: SwitchRequest[];
};

export function percentiles(values: readonly number[]) {
  if (!values.length || values.some((v) => !Number.isFinite(v) || v < 0))
    throw new Error("Missing or invalid switch measurement");
  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!;
  return { p50: nearestRank(0.5), p95: nearestRank(0.95) };
}

export function summarizeSwitches(samples: readonly SwitchSample[]) {
  const groups = new Map<string, SwitchSample[]>();
  for (const sample of samples) {
    if (sample.usableMs < sample.firstPageMs)
      throw new Error("Usable before first page");
    const key = `${sample.scenario}/delay=${sample.delayMs}`;
    const group = groups.get(key) ?? [];
    group.push(sample);
    groups.set(key, group);
  }
  return Object.fromEntries(
    [...groups].map(([key, rows]) => [
      key,
      {
        samples: rows.length,
        firstPageMs: percentiles(rows.map((r) => r.firstPageMs)),
        usableMs: percentiles(rows.map((r) => r.usableMs)),
        requests: percentiles(rows.map((r) => r.requests.length)),
        fulfilledBytes: percentiles(
          rows.map((r) =>
            r.requests.reduce(
              (sum, req) => sum + (req.outcome === "fulfilled" ? req.bytes : 0),
              0,
            ),
          ),
        ),
        canceled: percentiles(
          rows.map(
            (r) =>
              r.requests.filter((req) => req.outcome === "canceled").length,
          ),
        ),
      },
    ]),
  );
}

export type RefusalSample = {
  delayMs: number;
  refusedMs: number;
  requests: SwitchRequest[];
};

export function summarizeRefusals(samples: readonly RefusalSample[]) {
  return Object.fromEntries(
    [...new Set(samples.map((r) => r.delayMs))].map((delayMs) => {
      const rows = samples.filter((r) => r.delayMs === delayMs);
      return [
        `delay=${delayMs}`,
        {
          samples: rows.length,
          refusedMs: percentiles(rows.map((r) => r.refusedMs)),
          requests: percentiles(rows.map((r) => r.requests.length)),
          fulfilledBytes: percentiles(
            rows.map((r) =>
              r.requests.reduce(
                (sum, req) =>
                  sum + (req.outcome === "fulfilled" ? req.bytes : 0),
                0,
              ),
            ),
          ),
        },
      ];
    }),
  );
}
