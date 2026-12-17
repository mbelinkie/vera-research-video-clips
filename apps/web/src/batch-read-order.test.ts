import { describe, expect, it } from "vitest";
import { BatchReadOrder } from "./batch-read-order.ts";

describe("hosted batch reads", () => {
  it("lets an explicit selection supersede an older project poll", () => {
    const order = new BatchReadOrder();
    const scope = {};
    const poll = order.begin(scope, true)!;
    const selection = order.begin(scope)!;
    expect(order.current(poll, scope)).toBe(false);
    expect(order.current(selection, scope)).toBe(true);
    order.finish(poll);
    expect(order.begin(scope, true)).toBeUndefined();
    order.finish(selection);
    expect(order.begin(scope, true)).toBeDefined();
  });

  it("does not start another poll while a slow refresh is pending", () => {
    const order = new BatchReadOrder();
    const scope = {};
    const first = order.begin(scope, true)!;
    expect(order.begin(scope, true)).toBeUndefined();
    expect(order.current(first, scope)).toBe(true);
    order.finish(first);
    expect(order.begin(scope, true)).toBeDefined();
  });

  it("invalidates a retired view even if it returns to the same scope", () => {
    const order = new BatchReadOrder();
    const scope = {};
    const old = order.begin(scope, true)!;
    order.invalidate();
    expect(order.current(old, scope)).toBe(false);
    const next = order.begin(scope, true)!;
    order.finish(old);
    expect(order.current(next, scope)).toBe(true);
  });

  it("invalidates late reads across project/session changes, even A to B to A", () => {
    const order = new BatchReadOrder();
    const a = {},
      b = {},
      returned = {};
    const old = order.begin(a)!;
    expect(order.current(old, b)).toBe(false);
    const other = order.begin(b, true)!;
    const next = order.begin(returned, true)!;
    expect(order.current(old, returned)).toBe(false);
    expect(order.current(other, returned)).toBe(false);
    order.finish(other);
    expect(order.current(next, returned)).toBe(true);
  });
});
