import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const script = readFileSync(new URL("../content.js", import.meta.url), "utf8");

function fixture(
  nested: boolean,
  refusal: boolean | "clipped" | "error" = false,
) {
  const root = { scrollHeight: 1600 };
  const window = {
    innerWidth: 500,
    innerHeight: 500,
    scrollX: 4,
    scrollY: 120,
    scrollTo({ left, top }: { left: number; top: number }) {
      this.scrollX = left;
      this.scrollY = top;
    },
  };
  const outer = {
    parentElement: root,
    scrollTop: 180,
    scrollLeft: 7,
    scrollHeight: 1200,
    clientHeight: 300,
    clientWidth: 400,
    clientLeft: 2,
    clientTop: 2,
    isConnected: true,
    scrollTo({ left, top }: { left: number; top: number }) {
      this.scrollLeft = left;
      if (refusal === "error" && top === 0)
        throw new Error("fixture scroll error");
      if (refusal !== true || top !== 0) this.scrollTop = top;
    },
    getBoundingClientRect() {
      return { left: 10, top: 20 - window.scrollY, width: 404, height: 304 };
    },
  };
  const panel = {
    parentElement: nested ? outer : root,
    scrollTop: 250,
    scrollLeft: 8,
    scrollHeight: 1200,
    clientHeight: 400,
    clientWidth: 350,
    clientLeft: 2,
    clientTop: 2,
    isConnected: true,
    scrollTo({ left, top }: { left: number; top: number }) {
      this.scrollLeft = left;
      this.scrollTop = top;
    },
    getBoundingClientRect() {
      return {
        left: 20,
        top:
          (refusal === "clipped" ? 0 : 40) -
          window.scrollY -
          (nested ? outer.scrollTop : 0),
        width: 354,
        height: 404,
      };
    },
  };
  let listener!: (
    message: { type: string; navigationKey?: string },
    sender: unknown,
    respond: (response: any) => void,
  ) => void;
  runInNewContext(script, {
    URL,
    location: new URL("https://example.invalid/article"),
    performance: { timeOrigin: 1, getEntriesByType: () => [] },
    window,
    document: {
      scrollingElement: root,
      querySelector: (selector: string) =>
        selector === "article" ? panel : null,
    },
    getComputedStyle: () => ({ overflowY: "auto", overflowX: "auto" }),
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout: (fn: () => void) => fn(),
    chrome: {
      runtime: {
        onMessage: {
          addListener: (fn: typeof listener) => {
            listener = fn;
          },
        },
      },
    },
  });
  const send = (type: string) =>
    new Promise<any>((resolve) => listener({ type }, null, resolve));
  const offsets = () => [
    window.scrollX,
    window.scrollY,
    panel.scrollLeft,
    panel.scrollTop,
    outer.scrollLeft,
    outer.scrollTop,
  ];
  return { send, offsets, panel };
}

describe("article top capture", () => {
  it.each([true, false])(
    "resets and restores scroll offsets (nested=%s)",
    async (nested) => {
      const { send, offsets, panel } = fixture(nested);
      const original = offsets();
      const top = await send("vera.capture.page-top");
      expect(top.ok).toBe(true);
      expect(offsets()).toEqual([0, 0, 0, 0, nested ? 0 : 7, nested ? 0 : 180]);
      expect(top.value.atTop).toBe(true);
      expect(panel.getBoundingClientRect().top).toBe(40);
      const step = await send("vera.capture.top-next");
      expect(step.ok).toBe(true);
      expect(step.value.rect).toEqual({
        left: 22,
        top: 42,
        right: 372,
        bottom: nested ? 322 : 442,
      });
      expect(step.value.delta).toBe(nested ? 196 : 280);
      await send("vera.capture.page-restore");
      expect(offsets()).toEqual(original);
      expect((await send("vera.capture.top-next")).value.delta).toBe(0);
    },
  );

  it.each([true, "clipped"] as const)(
    "refuses an unreachable top and restores all offsets (%s)",
    async (refusal) => {
      const { send, offsets } = fixture(true, refusal);
      const original = offsets();
      const top = await send("vera.capture.page-top");
      expect(top.ok).toBe(true);
      expect(top.value.atTop).toBe(false);
      expect(offsets()).toEqual(original);
      expect((await send("vera.capture.top-next")).value.delta).toBe(0);
      await send("vera.capture.page-restore");
      expect(offsets()).toEqual(original);
    },
  );

  it("restores every offset when resetting a panel throws", async () => {
    const { send, offsets } = fixture(true, "error");
    const original = offsets();
    expect((await send("vera.capture.page-top")).ok).toBe(false);
    expect(offsets()).toEqual(original);
    expect((await send("vera.capture.top-next")).value.delta).toBe(0);
  });
});
