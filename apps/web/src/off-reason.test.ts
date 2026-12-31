import { describe, expect, it, vi } from "vitest";
import { describeOff, offReason } from "./off-reason.ts";

describe("why a control is off", () => {
  it("says the first cause that holds, and nothing when the control is on", () => {
    expect(offReason([false, "a"], [true, "b"], [true, "c"])).toBe("b");
    expect(offReason([false, "a"], ["", "b"], [undefined, "c"])).toBe(
      undefined,
    );
  });

  it("drops an old reason when a lifted button comes back on", () => {
    const button = { setAttribute: vi.fn(), removeAttribute: vi.fn() };
    describeOff(button as unknown as Element, "Enter a link first.");
    expect(button.setAttribute).toHaveBeenCalledWith(
      "aria-description",
      "Enter a link first.",
    );
    describeOff(button as unknown as Element, undefined);
    expect(button.removeAttribute).toHaveBeenCalledWith("aria-description");
    expect(() => describeOff(null, "x")).not.toThrow();
  });
});
