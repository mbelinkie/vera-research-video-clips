import sharp from "sharp";
import { expect, it } from "vitest";
import { InvalidStillImage, prepareStill } from "./still-images.ts";

it("keeps original bytes, normalizes EXIF orientation and bounds the thumbnail", async () => {
  const jpeg = await sharp({
    create: { width: 480, height: 240, channels: 3, background: "orange" },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();

  const result = await prepareStill(jpeg);
  expect(result.original).toMatchObject({
    bytes: jpeg,
    width: 480,
    height: 240,
  });
  expect(result.display).toMatchObject({ width: 240, height: 480 });
  expect(result.thumbnail).toMatchObject({ width: 160, height: 320 });
  expect(
    (await sharp(result.display.bytes).metadata()).orientation,
  ).toBeUndefined();
});

it("crops the oriented pixels and preserves transparency", async () => {
  const rgba = Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 128, 255, 0, 0, 255, 0, 255, 0, 128,
  ]);
  const png = await sharp(rgba, { raw: { width: 2, height: 2, channels: 4 } })
    .png()
    .toBuffer();
  const { original } = await prepareStill(png, {
    x: 0.5,
    y: 0,
    width: 0.5,
    height: 1,
  });
  const out = await sharp(original.bytes).raw().toBuffer();
  expect(out).toEqual(Buffer.from([0, 255, 0, 128, 0, 255, 0, 128]));
  await expect(
    prepareStill(png, { x: 0.5, y: 0, width: 0.6, height: 1 }),
  ).rejects.toThrow("Crop must fit");
});

it.each([
  {
    name: "decimal columns 1–2",
    size: [10, 4],
    crop: { x: 0.1, y: 0, width: 0.2, height: 1 },
    edges: [1, 0, 3, 4],
  },
  {
    name: "roundoff at all four edges",
    size: [100, 100],
    crop: { x: 0.29, y: 0.29, width: 0.26, height: 0.26 },
    edges: [29, 29, 55, 55],
  },
  {
    name: "genuinely fractional edges",
    size: [100, 100],
    crop: {
      x: 0.28999999,
      y: 0.28999999,
      width: 0.26000002,
      height: 0.26000002,
    },
    edges: [28, 28, 56, 56],
  },
  {
    name: "full image",
    size: [10, 4],
    crop: { x: 0, y: 0, width: 1, height: 1 },
    edges: [0, 0, 10, 4],
  },
  {
    name: "nonempty subpixel range at an integer edge",
    size: [10, 4],
    crop: { x: 0.1, y: 0, width: Number.EPSILON / 16, height: 1 },
    edges: [1, 0, 2, 4],
  },
])("selects exact generated pixels: $name", async ({ size, crop, edges }) => {
  const [width, height] = size as [number, number];
  const [left, top, right, bottom] = edges as [number, number, number, number];
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixels.set([x, y, (x + y) % 256], (y * width + x) * 3);
    }
  }
  const png = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  const originalBytes = Buffer.from(png);
  const uncropped = await prepareStill(png);
  const result = await prepareStill(png, crop);
  const expected = Buffer.concat(
    Array.from({ length: bottom - top }, (_, row) =>
      pixels.subarray(
        ((top + row) * width + left) * 3,
        ((top + row) * width + right) * 3,
      ),
    ),
  );
  for (const asset of [result.original, result.display]) {
    expect(asset).toMatchObject({ width: right - left, height: bottom - top });
    expect(await sharp(asset.bytes).raw().toBuffer()).toEqual(expected);
  }
  expect(png).toEqual(originalBytes);
  expect(uncropped.original.bytes).toEqual(originalBytes);
});

it("rejects unsupported and corrupt inputs, and images above the decoded pixel limit", async () => {
  await expect(prepareStill(Buffer.from("<svg/>"))).rejects.toThrow(
    InvalidStillImage,
  );
  await expect(prepareStill(Buffer.from([255, 216, 255]))).rejects.toThrow(
    InvalidStillImage,
  );

  const bigPng = await sharp({
    create: { width: 5001, height: 5000, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  await expect(prepareStill(bigPng)).rejects.toThrow(InvalidStillImage);
});
