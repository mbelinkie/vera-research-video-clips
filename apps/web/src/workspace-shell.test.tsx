import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, expectTypeOf, it } from "vitest";
import {
  WorkspaceShell,
  type DesktopProjectDestination,
} from "./workspace-shell.tsx";

it("does not expose the retired desktop Review navigation", () => {
  const markup = renderToStaticMarkup(
    createElement(WorkspaceShell, {
      setup: null,
      accountSettings: null,
      projectContent: null,
      researchContent: null,
      sourceOpen: false,
      projects: [],
      projectId: "",
      destination: "videos",
      unreadCount: 0,
      onProjectChange: () => undefined,
      onDestinationChange: () => undefined,
      onSignOut: () => undefined,
    }),
  );
  expect(markup).toContain('class="source-project-session"');
  expect(markup).not.toContain("workbench-project-session");
  expect(markup).not.toContain(">Review</button>");
  expect(markup).not.toContain('aria-label="Source navigation"');
  expect(markup).not.toContain('aria-label="Current source"');
});

it("limits the mounted desktop destinations to Sources, Library and settings", () => {
  expectTypeOf<DesktopProjectDestination>().toEqualTypeOf<
    "videos" | "clips" | "project_settings"
  >();
});
