import { describe, expect, it, vi } from "vitest";

import {
  newProjectCheck,
  newProjectValues,
  type NewProjectState,
} from "./vera-new-project-values.ts";

const handlers = () => ({
  onChange: vi.fn(),
  onCancel: vi.fn(),
  onCreate: vi.fn(),
  onKeyDown: vi.fn(),
});
const state = (over: Partial<NewProjectState> = {}): NewProjectState => ({
  name: "",
  description: "",
  error: null,
  ...over,
});

describe("newProjectValues (TL1104 r2 New project, lines 750–754)", () => {
  it("draws the blank dialog as the design does", () => {
    const v = newProjectValues(state(), handlers());
    expect(v.nameErr).toBe(false);
    expect(v.nameInvalid).toBe("false");
    expect(v.nameErrId).toBeUndefined();
    expect(v.createFailed).toBe(false);
    expect(v.nameStyle).toBe(
      "height:30px;padding:0 8px;border:1px solid #3a4048;border-radius:6px;background:#1c2028;color:#e7e4dd;font:400 12.5px/1 Inter,sans-serif",
    );
  });

  it("marks the name field for an empty or taken name", () => {
    const empty = newProjectValues(state({ error: "empty" }), handlers());
    expect(empty.nameErr).toBe(true);
    expect(empty.nameInvalid).toBe("true");
    expect(empty.nameErrId).toBe("np-err");
    expect(empty.nameErrText).toBe("Enter a name for the project.");
    expect(empty.nameStyle).toContain("border:1px solid #c98a8a");
    const taken = newProjectValues(
      state({ name: "  Urban Heat Research ", error: "taken" }),
      handlers(),
    );
    expect(taken.nameErrText).toBe(
      "You already have a project called “Urban Heat Research”. Choose a different name.",
    );
  });

  it("shows a failed create without marking the name, and keeps it while typing", () => {
    const h = handlers();
    const v = newProjectValues(state({ error: "failed" }), h);
    expect(v.createFailed).toBe(true);
    expect(v.nameErr).toBe(false);
    v.setNewName?.({ target: { value: "A" } } as never);
    expect(h.onChange).toHaveBeenCalledWith({ name: "A", error: "failed" });
    const cleared = handlers();
    newProjectValues(state({ error: "empty" }), cleared).setNewName?.({
      target: { value: "A" },
    } as never);
    expect(cleared.onChange).toHaveBeenCalledWith({ name: "A", error: null });
  });

  it("routes Create, Cancel and keys to the app", () => {
    const h = handlers();
    const v = newProjectValues(state(), h);
    v.create?.({} as never);
    v.cancelNew?.({} as never);
    v.newKey?.({ key: "Escape" } as never);
    expect(h.onCreate).toHaveBeenCalledOnce();
    expect(h.onCancel).toHaveBeenCalledOnce();
    expect(h.onKeyDown).toHaveBeenCalledOnce();
  });
});

describe("newProjectCheck (the design's create(), line 386)", () => {
  it("needs a name that is not one of your projects", () => {
    expect(newProjectCheck("   ", [])).toBe("empty");
    expect(
      newProjectCheck(" urban heat research", ["Urban Heat Research"]),
    ).toBe("taken");
    expect(newProjectCheck("Harbor", ["Urban Heat Research"])).toBeNull();
  });
});
