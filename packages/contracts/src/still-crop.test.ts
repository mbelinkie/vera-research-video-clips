import { describe, expect, it } from "vitest";

import {
  StillCaptureCropRequestSchema,
  StillCapturePictureSchema,
  StillCropSchema,
} from "./library.ts";

describe("retained still normalized crop contract", () => {
  it("accepts exact edges and rejects crossing or negative bounds before image processing", () => {
    expect(
      StillCropSchema.safeParse({ x: 0.75, y: 0, width: 0.25, height: 1 })
        .success,
    ).toBe(true);
    for (const crop of [
      { x: -0.01, y: 0, width: 0.5, height: 1 },
      { x: 0, y: -0.01, width: 1, height: 0.5 },
      { x: 0.9, y: 0, width: 0.2, height: 1 },
      { x: 0, y: 0.9, width: 1, height: 0.2 },
      { x: 0, y: 0, width: 0, height: 1 },
    ]) {
      expect(
        StillCropSchema.safeParse(crop).success,
        JSON.stringify(crop),
      ).toBe(false);
    }
  });
});

describe("saved capture crop request", () => {
  const captureId = "a41af651-b272-4ed1-adac-721f63156e10";
  const revisionId = "a41af651-b272-4ed1-adac-721f63156e11";
  const sourceId = "a41af651-b272-4ed1-adac-721f63156e12";
  const input = {
    captureId,
    revisionId,
    sourceId,
    role: "top",
    title: "Headline",
    idempotencyKey: "crop-1",
    crop: { x: 0, y: 0.5, width: 1, height: 0.5 },
  };
  it("requires pinned identity and forbids caller-supplied bytes and provenance", () => {
    expect(StillCaptureCropRequestSchema.parse(input)).toMatchObject(input);
    expect(
      StillCaptureCropRequestSchema.safeParse({ ...input, role: "passage" })
        .success,
    ).toBe(true);
    for (const overrides of [
      { revisionId: undefined },
      { captureId: undefined },
      { sourceId: undefined },
      { role: "original" },
      { revisionId: "latest" },
      { idempotencyKey: undefined },
      { pageUrl: "https://example.com" },
      { originalUrl: "https://example.com" },
      { inputSha256: "0".repeat(64) },
      { bytes: "image" },
      { objectKey: "private" },
      { capturePicture: { captureId, revisionId, role: "top" } },
      { crop: { ...input.crop, height: 0.6 } },
    ]) {
      expect(
        StillCaptureCropRequestSchema.safeParse({ ...input, ...overrides })
          .success,
      ).toBe(false);
    }
    expect(
      StillCapturePictureSchema.safeParse({
        captureId,
        revisionId,
        role: "top",
        sourceId,
      }).success,
    ).toBe(false);
  });
});
