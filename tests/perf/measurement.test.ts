import { describe, expect, it } from "vitest";
import {
  isSourcePageRequest,
  rawReceipt,
  timingSamples,
  TIMING_KEYS,
  wordOffsets,
  type TimingSample,
} from "./measurement.ts";

const rows = Array.from(
  { length: 5 },
  (_, index) =>
    Object.fromEntries(
      TIMING_KEYS.map((key, metric) => [key, 1 + index + metric / 10]),
    ) as TimingSample,
);
describe("performance measurement receipt", () => {
  it("retains all five raw unrounded samples in metric order", () => {
    const receipt = rawReceipt(rows, "fixture-chromium");
    expect(receipt.samples.sourcesColdMs).toEqual([1, 2, 3, 4, 5]);
    expect(receipt.samples.sourcesFilterMs).toEqual([1.1, 2.1, 3.1, 4.1, 5.1]);
    expect(receipt.environment.viewport).toEqual({ width: 1280, height: 800 });
    expect(receipt.fixtureSeed).toBe(450);
    expect(receipt.fixtureVersion).toBe(1);
  });

  it("rejects missing, extra, invalid or incomplete samples", () => {
    expect(() => timingSamples(rows.slice(1))).toThrow();
    expect(() => timingSamples([...rows, rows[0]!])).toThrow();
    for (const invalid of [0, -1, NaN, Infinity, undefined])
      expect(() =>
        timingSamples([
          { ...rows[0]!, sourcesColdMs: invalid } as TimingSample,
          ...rows.slice(1),
        ]),
      ).toThrow();
    expect(() =>
      timingSamples([
        { ...rows[0]!, extra: 1 },
        ...rows.slice(1),
      ] as TimingSample[]),
    ).toThrow();
    expect(() => rawReceipt(rows, "")).toThrow();
  });

  it("identifies the exact counted, first-page server search", () => {
    const url =
      "http://127.0.0.1:43118/cloud-api/api/projects/p/sources?offset=0&limit=30&includeLoggedCounts=true&sort=recent&q=latefixture";
    expect(isSourcePageRequest(url, "p", "latefixture")).toBe(true);
    expect(isSourcePageRequest(url, "p", "")).toBe(false);
    expect(isSourcePageRequest(url, "other", "latefixture")).toBe(false);
    for (const wrong of [
      url.replace("offset=0", "offset=30"),
      url.replace("limit=30", "limit=29"),
      url.replace("includeLoggedCounts=true", "includeLoggedCounts=false"),
      url.replace("43118", "43119"),
    ])
      expect(isSourcePageRequest(wrong, "p", "latefixture")).toBe(false);
  });

  it("identifies the exact first-page keyword projection POST", () => {
    const url =
      "http://127.0.0.1:43118/cloud-api/api/projects/p/sources/keyword-hits";
    const body = JSON.stringify({ offset: 0, limit: 30, q: "latefixture" });
    expect(isSourcePageRequest(url, "p", "latefixture", body)).toBe(true);
    expect(isSourcePageRequest(url, "p", "latefixture", null)).toBe(false);
    expect(
      isSourcePageRequest(
        url,
        "p",
        "latefixture",
        JSON.stringify({ offset: 30, limit: 30, q: "latefixture" }),
      ),
    ).toBe(false);
    expect(
      isSourcePageRequest(
        url,
        "p",
        "latefixture",
        JSON.stringify({
          offset: 0,
          limit: 30,
          q: "latefixture",
          hidden: "only",
        }),
      ),
    ).toBe(false);
  });

  it("maps independent fixture word positions to character offsets", () => {
    expect(wordOffsets(["first", "abc", "last"])).toEqual([0, 6, 10]);
    expect(wordOffsets([])).toEqual([]);
  });
});
