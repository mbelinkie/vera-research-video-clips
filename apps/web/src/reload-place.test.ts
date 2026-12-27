import { afterEach, describe, expect, it, vi } from "vitest";

import {
  keepReloadPlace,
  parseReloadPlace,
  placeInTab,
  reloadedPlace,
} from "./reload-place.ts";

const place = { userId: "u1", projectId: "p1", tab: "library" } as const;

afterEach(() => vi.unstubAllGlobals());

function browser(type: string, stored: string | null = null) {
  const items = new Map(stored ? [["vera:reload-place", stored]] : []);
  vi.stubGlobal("performance", { getEntriesByType: () => [{ type }] });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  });
  return items;
}

describe("reload place", () => {
  it("returns after a reload, Back or Forward, and not to a typed address", () => {
    browser("reload");
    keepReloadPlace(place);
    expect(reloadedPlace()).toEqual(place);
    browser("back_forward", JSON.stringify(place));
    expect(reloadedPlace()).toEqual(place);
    browser("navigate", JSON.stringify(place));
    expect(reloadedPlace()).toBeUndefined();
  });

  it("still tells whose project this tab had open, however it was reached", () => {
    browser("navigate", JSON.stringify(place));
    expect(placeInTab()).toEqual(place);
    keepReloadPlace(undefined);
    expect(placeInTab()).toBeUndefined();
  });

  it("forgets the place when there is none to keep", () => {
    const items = browser("reload", JSON.stringify(place));
    keepReloadPlace(undefined);
    expect(items.size).toBe(0);
    expect(reloadedPlace()).toBeUndefined();
  });

  it("ignores damaged values and extra fields", () => {
    for (const value of [
      null,
      "",
      "{",
      "[]",
      '"p1"',
      JSON.stringify({ ...place, tab: "settings" }),
      JSON.stringify({ ...place, userId: "" }),
      JSON.stringify({ projectId: "p1", tab: "library" }),
    ])
      expect(parseReloadPlace(value)).toBeUndefined();
    expect(
      parseReloadPlace(JSON.stringify({ ...place, name: "Private" })),
    ).toEqual(place);
  });

  it("opens Projects when the browser blocks storage", () => {
    browser("reload");
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", {
      getItem: blocked,
      setItem: blocked,
      removeItem: blocked,
    });
    expect(() => keepReloadPlace(place)).not.toThrow();
    expect(reloadedPlace()).toBeUndefined();
  });
});
