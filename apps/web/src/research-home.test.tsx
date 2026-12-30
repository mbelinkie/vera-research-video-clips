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
    // The marker works (#306), also when this person's own data didn't load.
    expect(markup).toContain("New since you last opened that mode</span>");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("944 does not offer creation while the archive lookup is pending", () => {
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
    expect(markup).toContain("Loading your projects");
    expect(markup).not.toContain("data-newp-btn");
    expect(markup).not.toContain("New project");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("973 other projects appear below the actual member list", () => {
  vi.stubGlobal("window", {});
  try {
    const markup = renderToStaticMarkup(
      <FirstProjectPage
        name="Administrator"
        busy={false}
        onSignOut={vi.fn()}
        onCreate={vi.fn(async () => {})}
        request={vi.fn(async () => [])}
        onRefresh={vi.fn(async () => {})}
        onOpen={vi.fn()}
        projects={[
          {
            id: "other",
            name: "Other fixture",
            description: "",
            currentUserRole: "owner",
            administratorAccess: { membershipRole: null },
            memberCount: 1,
            updatedAt: "2026-12-18T00:00:00Z",
          },
          {
            id: "member",
            name: "My fixture",
            description: "",
            currentUserRole: "owner",
            administratorAccess: { membershipRole: "viewer" },
            memberCount: 1,
            updatedAt: "2026-12-17T00:00:00Z",
          },
        ]}
      />,
    );
    expect(markup.indexOf('data-popen="member"')).toBeLessThan(
      markup.indexOf('aria-label="Other projects"'),
    );
    expect(markup.indexOf('aria-label="Other projects"')).toBeLessThan(
      markup.indexOf('data-popen="other"'),
    );
    expect(markup).toContain("Not a member");
  } finally {
    vi.unstubAllGlobals();
  }
});
