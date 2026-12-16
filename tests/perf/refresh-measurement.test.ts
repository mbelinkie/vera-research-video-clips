import { describe, expect, it } from "vitest";
import { projectId } from "./fixtures/large-project.ts";
import { PERF_ORIGIN } from "./measurement.ts";
import {
  refreshRequest,
  refreshSample,
  refreshReceipt,
  refreshComparison,
  REFRESH_VIEWS,
  REFRESH_STAGES,
} from "./refresh-measurement.ts";

const path = `/cloud-api/api/projects/${projectId}/items?limit=100&offset=300`;
const input = {
  url: PERF_ORIGIN + path,
  method: "GET",
  status: 200,
  startedMs: 4000,
  settledMs: 4010,
  body: JSON.stringify([{ text: "café 🎬" }]),
  rowKind: "full" as const,
};
const row = refreshRequest(input);
const sampleInput = {
  view: "library" as const,
  stage: "idle" as const,
  requests: [row],
  paintedMs: 4020,
  completedSnapshotPath: path,
  blocked: [],
  pageErrors: [],
};
describe("refresh cost receipt", () => {
  it("counts exact UTF-8 payloads, full and compact rows and grouped requests", () => {
    const compact = refreshRequest({
      ...input,
      rowKind: "compact",
      body: "[{},{}]",
      settledMs: 4015,
    });
    const result = refreshSample({ ...sampleInput, requests: [row, compact] });
    expect(row.jsonBytes).toBe(Buffer.byteLength(input.body));
    expect(row.jsonBytes).toBeGreaterThan(input.body.length);
    expect(result).toMatchObject({
      activeMs: 20,
      requests: 2,
      fullRows: 1,
      compactRows: 2,
      jsonBytes: row.jsonBytes + compact.jsonBytes,
    });
    expect(result.byEndpoint[path.split("?")[0]!]).toEqual({
      requests: 2,
      fullRows: 1,
      compactRows: 2,
      jsonBytes: row.jsonBytes + compact.jsonBytes,
    });
    expect(result.requestsDetail).toEqual([row, compact]);
    expect(
      refreshRequest({
        ...input,
        body: JSON.stringify({ id: "detail", projectId }),
      }).fullRows,
    ).toBe(1);
    expect(
      refreshRequest({ ...input, body: "[1,2]", rowKind: "other" }).fullRows,
    ).toBe(0);
  });

  it("rejects wrong scope, external or failed responses, invalid time and malformed bodies", () => {
    for (const change of [
      { url: input.url.replace(projectId, "wrong") },
      { url: "https://example.invalid" + path },
      { method: "POST" },
      { status: 503 },
      { settledMs: 3999 },
      { startedMs: NaN },
      { body: "invalid" },
      { body: "{}" },
    ])
      expect(() => refreshRequest({ ...input, ...change })).toThrow();
  });

  it("requires a completed snapshot, paint after settlement and clean traffic", () => {
    for (const change of [
      { requests: [] },
      { completedSnapshotPath: "/different" },
      { view: "sources" as const },
      { paintedMs: 4009 },
      { paintedMs: NaN },
      { blocked: ["unexpected"] },
      { pageErrors: ["error"] },
    ])
      expect(() => refreshSample({ ...sampleInput, ...change })).toThrow();
  });

  it("retains five raw samples per view and stage with unrounded median and max", () => {
    const samples = REFRESH_VIEWS.flatMap((view) =>
      REFRESH_STAGES.flatMap((stage) =>
        [20, 21, 30, 25, 22].map((ms) => {
          const completedSnapshotPath =
            view === "sources" ? path.replace("/items?", "/sources?") : path;
          return refreshSample({
            ...sampleInput,
            view,
            stage,
            requests: [
              refreshRequest({
                ...input,
                url: PERF_ORIGIN + completedSnapshotPath,
              }),
            ],
            completedSnapshotPath,
            paintedMs: 4000 + ms,
          });
        }),
      ),
    );
    const receipt = refreshReceipt(samples, "chromium-fixture");
    expect(receipt.scenarios).toHaveLength(9);
    expect(receipt.scenarios[0]?.samples).toHaveLength(5);
    expect(receipt.scenarios[0]?.summary.activeMs).toEqual({
      median: 22,
      max: 30,
    });
    expect(receipt.scenarios[0]?.summary.compactRows).toEqual({
      median: 0,
      max: 0,
    });
    expect(() =>
      refreshReceipt(samples.slice(1), "chromium-fixture"),
    ).toThrow();
    expect(() =>
      refreshReceipt(
        [...samples.slice(1), samples.at(-1)!],
        "chromium-fixture",
      ),
    ).toThrow();
    expect(() => refreshReceipt(samples, "")).toThrow();
    const reference = {
      metrics: { sourcesFilterMs: 20, sourcesColdMs: 40 },
      tolerance: 0.25,
    };
    const comparison = refreshComparison(receipt, reference);
    expect(comparison).toMatchObject({
      filterLimitMs: 25,
      coldLimitMs: 50,
      withinBudget: true,
    });
    expect(comparison.scenarios[0]).toMatchObject({
      activeMs: { median: 22, max: 30 },
      withinBudget: true,
    });
    expect(
      refreshComparison(receipt, { ...reference, tolerance: 0.09 })
        .withinBudget,
    ).toBe(false);
    expect(() =>
      refreshComparison(receipt, { ...reference, tolerance: Number.NaN }),
    ).toThrow();
  });
});
