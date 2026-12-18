import { describe, expect, it } from "vitest";
import { canSwitchDesktopProject } from "./desktop-project-switch.ts";

describe("desktop title project switch admission", () => {
  const projects = [{ id: "first" }, { id: "second" }];
  it("admits an exact authorized project only in the current lifetime", () => {
    const scope = {};
    expect(canSwitchDesktopProject(scope, scope, projects, "second")).toBe(
      true,
    );
    expect(canSwitchDesktopProject(scope, scope, projects, "other")).toBe(
      false,
    );
    expect(canSwitchDesktopProject(scope, scope, [], "first")).toBe(false);
  });
  it("refuses stale callbacks even after the same project is selected again", () => {
    const firstVisit = {};
    const returnVisit = {};
    expect(
      canSwitchDesktopProject(firstVisit, returnVisit, projects, "first"),
    ).toBe(false);
    expect(
      canSwitchDesktopProject(returnVisit, returnVisit, projects, "first"),
    ).toBe(true);
  });
});
