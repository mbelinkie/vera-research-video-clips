import { expect, it } from "vitest";
import {
  isPdfPictureSize,
  pdfPictureSize,
  pdfViewerRasterSize,
  pdfViewerScale,
  registeredPdfPictureSize,
} from "./pdf-picture-sizing.mjs";

it.each([8000, 14400])(
  "fits 1440×%i at available width at every zoom",
  (height) => {
    for (const available of [540, 760, 1050]) {
      for (const zoom of [0.75, 1, 2]) {
        const scale = pdfViewerScale(1440, height, zoom, available);
        expect(1440 * scale).toBeCloseTo(available * zoom);
        const raster = pdfViewerRasterSize(1440 * scale, height * scale, 2);
        expect(raster.width * raster.height).toBeLessThanOrEqual(16_000_000);
        expect(Math.max(raster.width, raster.height)).toBeLessThanOrEqual(
          16384,
        );
        expect(raster.width / raster.height).toBeCloseTo(1440 / height, 3);
      }
    }
    const picture = pdfPictureSize(1440, height)!;
    expect(picture.width).toBeGreaterThanOrEqual(700);
    expect(picture.height).toBeGreaterThan(2560);
    expect(picture.width * picture.height).toBeLessThanOrEqual(5_010_000);
    expect(picture.width / picture.height).toBeCloseTo(1440 / height, 3);
    expect(isPdfPictureSize(picture.width, picture.height)).toBe(true);
  },
);

it.each([
  [612, 792],
  [792, 612],
  [595, 842],
  [842, 595],
])(
  "preserves standard paper %i×%i dimensions and raster density",
  (width, height) => {
    const scale = Math.min(
      2560 / Math.max(width, height),
      Math.sqrt(5_000_000 / (width * height)),
    );
    expect(pdfPictureSize(width, height)).toEqual({
      scale,
      width: Math.round(width * scale),
      height: Math.round(height * scale),
    });
    for (const zoom of [0.75, 1, 2]) {
      const viewportScale = pdfViewerScale(width, height, zoom, 540);
      expect(viewportScale).toBe((760 * zoom) / Math.max(width, height));
      expect(
        pdfViewerRasterSize(width * viewportScale, height * viewportScale, 2),
      ).toEqual({
        width: Math.ceil(width * viewportScale * 2),
        height: Math.ceil(height * viewportScale * 2),
      });
    }
  },
);

it("accepts legacy images, caps extreme aspect ratios and rejects oversized raster headers", () => {
  expect(isPdfPictureSize(256, 2560)).toBe(true);
  expect(isPdfPictureSize(2561, 100)).toBe(false);
  expect(isPdfPictureSize(700, 8193)).toBe(false);
  expect(isPdfPictureSize(1000, 6000)).toBe(false);
  expect(isPdfPictureSize(0, 100)).toBe(false);
  expect(pdfPictureSize(Infinity, 100)).toBeUndefined();
  expect(pdfPictureSize(100, 0)).toBeUndefined();
  const extreme = pdfPictureSize(1440, 100000)!;
  expect(extreme.height).toBe(8192);
  expect(isPdfPictureSize(extreme.width, extreme.height)).toBe(true);
  expect(pdfPictureSize(1000, 2000.001)).toBeDefined();
});

it.each([
  ["Letter", 612, 792, 1955, 2530],
  ["Letter, sideways", 792, 612, 2530, 1955],
  ["Legal", 612, 1008, 1547, 2548],
  ["Tabloid", 792, 1224, 1650, 2550],
  ["A4 in whole points", 595, 842, 1785, 2526],
])(
  "gives %s a picture of exactly its own shape, at most 2%% smaller",
  (_, width, height, rasterWidth, rasterHeight) => {
    const picture = registeredPdfPictureSize(width, height)!;
    expect(picture).toEqual({
      scale: rasterWidth / width,
      width: rasterWidth,
      height: rasterHeight,
    });
    expect(Math.abs(picture.scale * height - rasterHeight)).toBeLessThanOrEqual(
      1e-7,
    );
    expect(rasterWidth).toBeGreaterThanOrEqual(
      pdfPictureSize(width, height)!.width * 0.98,
    );
  },
);

it("keeps the ordinary picture when no whole-pixel size has the page's shape", () => {
  for (const [width, height] of [
    [595.276, 841.89],
    [595.32, 841.92],
  ] as const)
    expect(registeredPdfPictureSize(width, height)).toEqual(
      pdfPictureSize(width, height),
    );
  expect(registeredPdfPictureSize(Infinity, 100)).toBeUndefined();
});
