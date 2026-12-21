import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { WorkspaceShell } from "./workspace-shell.tsx";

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
  expect(markup).not.toContain(">Review</button>");
  expect(markup).not.toContain('aria-label="Source navigation"');
  expect(markup).not.toContain('aria-label="Current source"');
});
