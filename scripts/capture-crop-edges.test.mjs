import assert from "node:assert/strict";
import test from "node:test";
import { movedCropEdge } from "./capture-crop-edges.mjs";

const before = { left: 0, top: 0, right: 1, bottom: 1 };
const narrower = { ...before, right: 0.99 };

for (const [corner, x, y] of [
  ["nw", "left", "top"],
  ["ne", "right", "top"],
  ["sw", "left", "bottom"],
  ["se", "right", "bottom"],
]) {
  test(`${corner} must move its horizontal and vertical edges independently`, () => {
    const inward = { left: 0.01, top: 0.01, right: 0.99, bottom: 0.99 };
    assert.ok(movedCropEdge(before, { ...before, [x]: inward[x] }, x));
    assert.ok(movedCropEdge(before, { ...before, [y]: inward[y] }, y));
    assert.equal(
      movedCropEdge(before, narrower, x) &&
        movedCropEdge(narrower, narrower, y),
      false,
      "a handle that only changes Width is broken",
    );
    assert.equal(
      movedCropEdge(before, { ...before, [x]: inward[x], [y]: inward[y] }, x),
      false,
      "a horizontal key must leave the vertical edges anchored",
    );
  });
}
