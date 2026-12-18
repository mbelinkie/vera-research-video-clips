import { describe, expect, it } from "vitest";
import { projectId, videoId } from "./fixtures/large-project.ts";
import { PERF_ORIGIN } from "./measurement.ts";
import {
  refreshRequest,
  completeRefreshPage,
  completeCompactSnapshot,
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
describe("complete refresh pagination", () => {
  const pages = (count: number) =>
    Array.from({ length: Math.floor(count / 100) + 1 }, (_, i) =>
      refreshRequest({
        ...input,
        url: PERF_ORIGIN + path.replace("offset=300", `offset=${i * 100}`),
        body: JSON.stringify(
          Array.from({ length: Math.min(100, count - i * 100) }, () => ({})),
        ),
      }),
    );

  it("requires the exact terminal page and counts all repeated complete walks", () => {
    const idle = pages(300);
    const changed = pages(301);
    expect(completeRefreshPage(idle, "/items", null, 300)).toBe(path);
    expect(completeRefreshPage(changed, "/items", null, 301)).toBe(path);
    expect(
      completeRefreshPage([...changed, ...changed], "/items", null, 301),
    ).toBe(path);
    expect(
      completeRefreshPage(
        [...changed, ...changed.slice(0, 2)],
        "/items",
        null,
        301,
      ),
    ).toBeUndefined();
    expect(
      completeRefreshPage([...idle, ...changed], "/items", null, 301),
    ).toBeUndefined();
    expect(
      completeRefreshPage(
        [changed[0]!, changed[2]!, changed[1]!, changed[3]!],
        "/items",
        null,
        301,
      ),
    ).toBeUndefined();
    expect(
      completeRefreshPage(idle.slice(0, 3), "/items", null, 300),
    ).toBeUndefined();
    expect(
      refreshSample({ ...sampleInput, requests: [...changed, ...changed] })
        .fullRows,
    ).toBe(602);
  });
});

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

  it("counts the modeled missing poster response without allowing other errors", () => {
    const url =
      PERF_ORIGIN +
      `/cloud-api/api/projects/${projectId}/library-reference-pictures/source/${videoId}/thumbnail`;
    const body = JSON.stringify({
      error: {
        code: "not_found",
        message: "Picture owner not found.",
        retryable: false,
      },
    });
    const missing = {
      ...input,
      url,
      body,
      status: 404,
      rowKind: "other" as const,
    };
    expect(refreshRequest(missing)).toMatchObject({
      status: 404,
      jsonBytes: Buffer.byteLength(body),
      fullRows: 0,
      compactRows: 0,
    });
    for (const change of [
      { url: url + "?wrong=1" },
      { url: url.replace(videoId, "unknown") },
      { status: 403 },
      { status: 500 },
      { body: "{}" },
      { rowKind: "full" as const },
    ])
      expect(() => refreshRequest({ ...missing, ...change })).toThrow();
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

it("requires an exact compact snapshot rather than a full or partial catalog read", () => {
  const url = `/cloud-api/api/projects/${projectId}/items/snapshot`;
  const compact = refreshRequest({
    ...input,
    url: PERF_ORIGIN + url,
    rowKind: "compact",
    body: "[{},{}]",
  });
  expect(completeCompactSnapshot([compact], "/items", null, 2)).toBe(url);
  expect(completeCompactSnapshot([compact], "/items", null, 3)).toBeUndefined();
  expect(completeCompactSnapshot([row], "/items", null, 1)).toBeUndefined();
  expect(
    completeCompactSnapshot(
      [compact, { ...compact, compactRows: 1 }],
      "/items",
      null,
      2,
    ),
  ).toBeUndefined();
});

describe("refresh active time", () => {
  it("measures the entire cycle from the earliest request to paint", () => {
    const before = refreshRequest({
      ...input,
      url: PERF_ORIGIN + `/cloud-api/api/projects/${projectId}/members`,
      startedMs: 3500,
      settledMs: 3600,
    });
    const sample = refreshSample({ ...sampleInput, requests: [row, before] });
    expect(sample.activeMs).toBe(520);
  });
});
