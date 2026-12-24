import { describe, expect, it } from "vitest";

import { libraryPlace } from "./library-place.ts";

const rows = (...ids: string[]) => ids.map((id) => ({ id }));
const order = ["a", "b", "c", "d", "e"];

describe("libraryPlace (#809)", () => {
  it("counts the whole list and finds neighbours past the page's ends", () => {
    expect(libraryPlace("b", rows("a", "b"), 0, order)).toEqual({
      index: 1,
      count: 5,
      previous: "a",
      next: "c",
    });
    expect(libraryPlace("c", rows("c", "d"), 2, order)).toEqual({
      index: 2,
      count: 5,
      previous: "b",
      next: "d",
    });
  });

  it("has nothing before the first item or after the last", () => {
    expect(libraryPlace("a", rows("a", "b"), 0, order).previous).toBe(
      undefined,
    );
    expect(libraryPlace("e", rows("e"), 4, order).next).toBe(undefined);
  });

  it("finds the next item by identity when items above it have gone", () => {
    // The page still shows a and b; the server has already dropped a.
    expect(
      libraryPlace("b", rows("a", "b"), 0, ["b", "c", "d", "e"]).next,
    ).toBe("c");
  });

  it("places an item that is not on the loaded page", () => {
    expect(libraryPlace("d", rows("a", "b"), 0, order)).toEqual({
      index: 3,
      count: 5,
      previous: "c",
      next: "e",
    });
  });

  it("steps within the page before the whole order is read", () => {
    expect(libraryPlace("a", rows("a", "b"), 0, undefined)).toEqual({
      index: 0,
      count: undefined,
      previous: undefined,
      next: "b",
    });
  });

  it("has no place for an item outside this view", () => {
    expect(libraryPlace("x", rows("a", "b"), 0, order)).toEqual({
      index: -1,
      count: 5,
      previous: undefined,
      next: undefined,
    });
  });
});
