import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { FirstProjectPage } from "./research-account-pages.tsx";

test("611 renders admitted projects rather than the first-project card", () => {
  vi.stubGlobal("window", {});
  try {
    const markup = renderToStaticMarkup(
      <FirstProjectPage
        name="Wren"
        busy={false}
        onSignOut={vi.fn()}
        onCreate={vi.fn(async () => {})}
        request={vi.fn(async () => [])}
        onRefresh={vi.fn(async () => {})}
        projects={[
          {
            id: "viewer-project",
            name: "Read only project",
            description: "Synthetic",
            currentUserRole: "viewer",
            memberCount: 2,
            updatedAt: "2026-12-17T00:00:00Z",
          },
        ]}
        onOpen={vi.fn()}
      />,
    );
    expect(markup).toContain('data-popen="viewer-project"');
    expect(markup).toContain("Read only project");
    expect(markup).not.toContain("data-home-empty");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("944 hides project creation and explains how to get access", () => {
  vi.stubGlobal("window", {});
  try {
    const markup = renderToStaticMarkup(
      <FirstProjectPage
        name="Wren"
        busy={false}
        canStartProjects={false}
        onSignOut={vi.fn()}
        onCreate={vi.fn(async () => {})}
        request={vi.fn(async () => [])}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(markup).toContain(
      "Ask the VERA administrator to add you to a project.",
    );
    expect(markup).not.toContain("data-newp-btn");
    expect(markup).not.toContain("New project");
    expect(markup).not.toContain(
      "You can invite people once the project exists.",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
