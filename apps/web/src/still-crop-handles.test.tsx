import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { cropKeyDelta, StillCropHandles } from "./still-crop-handles.tsx";

it("makes all four visual handles keyboard reachable and individually named", () => {
  const { document } = parseHTML(
    renderToStaticMarkup(<StillCropHandles onResize={vi.fn()} />),
  );
  const handles = [...document.querySelectorAll("[data-crop-corner]")];
  expect(
    handles.map((handle) => handle.getAttribute("data-crop-corner")),
  ).toEqual(["nw", "ne", "sw", "se"]);
  expect(handles.map((handle) => handle.getAttribute("tabindex"))).toEqual([
    "0",
    "0",
    "0",
    "0",
  ]);
  expect(
    new Set(handles.map((handle) => handle.getAttribute("aria-label"))).size,
  ).toBe(4);
});

it("keeps busy handles out of the tab order", () => {
  const { document } = parseHTML(
    renderToStaticMarkup(<StillCropHandles disabled onResize={vi.fn()} />),
  );
  const handles = [...document.querySelectorAll("[data-crop-corner]")];
  expect(handles).toHaveLength(4);
  for (const handle of handles) {
    expect(handle.getAttribute("tabindex")).toBe("-1");
    expect(handle.getAttribute("aria-disabled")).toBe("true");
  }
});

it("maps only arrow keys to normalized crop deltas", () => {
  expect(cropKeyDelta("ArrowLeft")).toEqual({ x: -0.01, y: 0 });
  expect(cropKeyDelta("ArrowRight")).toEqual({ x: 0.01, y: 0 });
  expect(cropKeyDelta("ArrowUp")).toEqual({ x: 0, y: -0.01 });
  expect(cropKeyDelta("ArrowDown")).toEqual({ x: 0, y: 0.01 });
  for (const key of ["Tab", "Escape", "Enter", " "])
    expect(cropKeyDelta(key)).toBeUndefined();
});
