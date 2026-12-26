import { describe, expect, it } from "vitest";
import {
  ProjectReleaseCommandSchema,
  ProjectReleaseReceiptSchema,
} from "./index.ts";

describe("project release contracts", () => {
  it("allows only explicit commands and never trusts client metadata", () => {
    const mark = {
      command: "mark",
      expectedRevision: 0,
      idempotencyKey: "key",
      videoId: null,
    };
    expect(ProjectReleaseCommandSchema.parse(mark)).toEqual(mark);
    for (const extra of [
      { title: "fake" },
      { markedAt: "2026-12-01T00:00:00Z" },
      { markedBy: "someone" },
      { videoId: "bad" },
      { expectedRevision: -1 },
    ])
      expect(
        ProjectReleaseCommandSchema.safeParse({ ...mark, ...extra }).success,
      ).toBe(false);
    expect(
      ProjectReleaseCommandSchema.safeParse({
        command: "mark",
        expectedRevision: 0,
        idempotencyKey: "key",
      }).success,
    ).toBe(false);
    expect(
      ProjectReleaseCommandSchema.safeParse({
        command: "put-back",
        expectedRevision: 2,
        idempotencyKey: "key",
        undoKey: "undo",
      }).success,
    ).toBe(true);
    expect(
      ProjectReleaseCommandSchema.safeParse({
        command: "undo",
        expectedRevision: 1,
        idempotencyKey: "key",
        videoId: null,
      }).success,
    ).toBe(false);
    expect(
      ProjectReleaseReceiptSchema.safeParse({
        projectId: "5d0e4e4b-dbee-47d2-9c2a-be20576dc4aa",
        revision: 1,
        videoId: "M7lc1UVf-VE",
      }).success,
    ).toBe(false);
  });
});
