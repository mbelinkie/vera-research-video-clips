import { describe, expect, it } from "vitest";
import {
  catalogHorizontalViolations,
  stressTitle,
  stressUrl,
  stressMetadata,
  stressQuote,
  stressStillTitle,
  stressDenseCount,
  type CatalogHorizontalMeasurement,
} from "../fixtures/catalog-content-stress.ts";

describe("catalog content stress evidence", () => {
  const contained: CatalogHorizontalMeasurement = {
    label: "row",
    clientWidth: 600,
    scrollWidth: 601,
    left: 10,
    right: 610,
    containerLeft: 10,
    containerRight: 610,
  };

  it("allows rounding without treating clipping as a row overflow", () => {
    expect(catalogHorizontalViolations([contained])).toEqual([]);
  });

  it("identifies scroll overflow and either escaped edge independently", () => {
    expect(
      catalogHorizontalViolations([
        { ...contained, label: "scroll", scrollWidth: 630 },
        { ...contained, label: "left", left: 7 },
        { ...contained, label: "right", right: 615 },
      ]),
    ).toEqual([
      { label: "scroll", overflow: 30 },
      { label: "left", overflow: 3 },
      { label: "right", overflow: 5 },
    ]);
  });

  it("uses bounded synthetic extremes rather than real or invalid records", () => {
    expect(stressTitle.length).toBeLessThanOrEqual(500);
    expect(stressStillTitle.length).toBeLessThanOrEqual(500);
    expect(stressMetadata.length).toBeLessThanOrEqual(300);
    expect(stressQuote.length).toBeLessThanOrEqual(100_000);
    expect(stressQuote.length).toBeGreaterThan(1000);
    expect(new URL(stressUrl).hostname).toBe("example.invalid");
    expect(stressUrl.length).toBeLessThanOrEqual(4096);
    expect(stressDenseCount).toBeGreaterThan(20);
    expect(stressDenseCount + 5).toBeLessThanOrEqual(30);
  });
});
