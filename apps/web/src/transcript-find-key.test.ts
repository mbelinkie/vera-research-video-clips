import { describe, expect, it } from "vitest";
import { isTranscriptFindKey } from "./transcript-find-key.ts";

const key = {
  key: "f",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  defaultPrevented: false,
  isComposing: false,
};

describe("transcript Find shortcut", () => {
  it("accepts Control and Command Find", () => {
    expect(isTranscriptFindKey({ ...key, ctrlKey: true })).toBe(true);
    expect(isTranscriptFindKey({ ...key, key: "F", metaKey: true })).toBe(true);
  });

  it("leaves other or already handled shortcuts alone", () => {
    expect(isTranscriptFindKey(key)).toBe(false);
    for (const override of [
      { key: "g" },
      { altKey: true },
      { shiftKey: true },
      { defaultPrevented: true },
      { isComposing: true },
    ]) {
      expect(isTranscriptFindKey({ ...key, ctrlKey: true, ...override })).toBe(
        false,
      );
    }
  });
});
