import { expect, it } from "vitest";
import {
  compareRegistration,
  pdfSpotlightHtml,
  selectedText,
  offRegionText,
  screenOnlyText,
  printOnlyText,
} from "../../../tests/e2e/pdf-spotlight-fixture.ts";

it("keeps screen-pixel and print-page registration separate", () => {
  const result = compareRegistration(
    { left: 80, top: 300, width: 200, height: 24 },
    { width: 1280, height: 720 },
    { width: 2560, height: 1440 },
    { left: 18, top: 60, width: 150, height: 18 },
    { width: 576, height: 720 },
  );
  expect(result.screen).toEqual({
    x: 0.0625,
    y: 300 / 720,
    width: 200 / 1280,
    height: 24 / 720,
  });
  expect(result.print).toEqual({
    x: 18 / 576,
    y: 60 / 720,
    width: 150 / 576,
    height: 18 / 720,
  });
  expect(result.delta.y).toBeGreaterThan(0.3);
  expect(() =>
    compareRegistration(
      { left: 80, top: 710, width: 200, height: 24 },
      { width: 1280, height: 720 },
      { width: 2560, height: 1440 },
      { left: 18, top: 60, width: 150, height: 18 },
      { width: 576, height: 720 },
    ),
  ).toThrow(/not fully visible/);
});

it("keeps distinct selected, off-region, screen-only and print-only markers", () => {
  const html = pdfSpotlightHtml();
  for (const marker of [
    selectedText,
    offRegionText,
    screenOnlyText,
    printOnlyText,
  ]) {
    expect(html.split(marker)).toHaveLength(2);
  }
  expect(html).toContain("@media print");
});
