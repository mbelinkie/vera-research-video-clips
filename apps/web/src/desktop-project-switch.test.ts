import { describe, expect, it } from "vitest";
import {
  canSwitchDesktopProject,
  canGoDesktopHome,
  shouldResumeDesktopProject,
} from "./desktop-project-switch.ts";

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

it("admits Home only from the current lifetime and suppresses recency for explicit Home", () => {
  const scope = {};
  expect(canGoDesktopHome(scope, scope)).toBe(true);
  expect(canGoDesktopHome(scope, {})).toBe(false);
  expect(shouldResumeDesktopProject("account", "account")).toBe(false);
  expect(shouldResumeDesktopProject("account", "other")).toBe(true);
  expect(shouldResumeDesktopProject("account", undefined)).toBe(true);
});
