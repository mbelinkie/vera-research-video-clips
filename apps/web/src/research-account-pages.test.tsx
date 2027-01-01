import { act, useCallback, useMemo, useState } from "react";
import type { OwnHomeState } from "@research-video/contracts";
import {
  homeOpeningMode,
  homeAuthoringGate,
  type HomeProject,
} from "./lifted/vera-home-values.ts";
import { useHomeRead, type HomeReadState } from "./research-home-access.ts";
import { expect, test, vi } from "vitest";
import { FirstProjectPage, ProfileSetup } from "./research-account-pages.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

function profile(overrides: Partial<Parameters<typeof ProfileSetup>[0]> = {}) {
  return {
    name: "",
    invalid: false,
    issue: undefined,
    busy: false,
    onName: vi.fn(),
    onSubmit: vi.fn(),
    onSignOut: vi.fn(),
    ...overrides,
  };
}

test("573 captures the real profile actions within the onboarding main", async () => {
  const props = profile();
  const panel = await renderPanel(<ProfileSetup {...props} />);
  try {
    const main = panel.find("main[data-onb]");
    const proceed = panel.find<HTMLButtonElement>("button[data-onb-go]");
    const logout = panel.find<HTMLButtonElement>(
      'button[data-acct-signout][aria-label="Sign out"]',
    );
    expect(main.contains(proceed)).toBe(true);
    expect(main.contains(logout)).toBe(true);
    expect(proceed.getAttribute("type")).toBe("button");
    expect(logout.getAttribute("type")).toBe("button");
    expect(panel.host.querySelectorAll("button[data-onb-go]")).toHaveLength(1);
    expect(panel.host.querySelectorAll("button")).toHaveLength(2);
    expect(proceed.textContent).toBe("Continue");
    await act(async () =>
      panel.type(panel.find<HTMLInputElement>("[data-onb-name]"), "Wren"),
    );
    expect(props.onName).toHaveBeenCalledWith("Wren");
    await act(async () => panel.click(proceed));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => panel.click(logout));
    expect(props.onSignOut).toHaveBeenCalledTimes(1);
  } finally {
    await panel.unmount();
  }
});

test("573 invalid profile keeps the associated alert and real sign out", async () => {
  const panel = await renderPanel(
    <ProfileSetup {...profile({ invalid: true, issue: "Other error" })} />,
  );
  try {
    const input = panel.find<HTMLInputElement>("[data-onb-name]");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("onb-err");
    expect(panel.find("#onb-err").getAttribute("role")).toBe("alert");
    expect(panel.find("#onb-err").textContent).toBe(
      "Enter the name others will see.",
    );
    expect(panel.host.textContent).not.toContain("Other error");
    expect(
      panel
        .find("[data-onb]")
        .contains(
          panel.find<HTMLButtonElement>(
            'button[data-acct-signout][aria-label="Sign out"]',
          ),
        ),
    ).toBe(true);
  } finally {
    await panel.unmount();
  }
});

test("573 busy profile preserves action guards and shows the actual failure inside main", async () => {
  const props = profile({
    busy: true,
    issue: "Unable to create profile. Please retry.",
  });
  const panel = await renderPanel(<ProfileSetup {...props} />);
  try {
    const proceed = panel.find("button[data-onb-go]");
    const logout = panel.find<HTMLButtonElement>(
      'button[data-acct-signout][aria-label="Sign out"]',
    );
    expect(proceed.textContent).toBe("Creating profile…");
    expect(logout.hasAttribute("disabled")).toBe(true);
    expect(panel.find("main[data-onb] [role=alert]").textContent).toBe(
      props.issue,
    );
    expect(panel.find("[data-onb-name]").hasAttribute("aria-describedby")).toBe(
      false,
    );
    await act(async () => panel.click(proceed));
    await act(async () => panel.click(logout));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(props.onSignOut).not.toHaveBeenCalled();
  } finally {
    await panel.unmount();
  }
});

test.each(["[data-home-empty] button", "[data-newp-btn]"])(
  "573 no-project card retains truthful copy and opens the dialog from %s",
  async (trigger) => {
    const request = vi.fn(async () => []);
    const onCreate = vi.fn(async () => {});
    const panel = await renderPanel(
      <FirstProjectPage
        name="Wren"
        busy={false}
        onSignOut={vi.fn()}
        onCreate={onCreate}
        request={request}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    try {
      const card = panel.find("[data-home-empty]");
      expect(card.querySelector("h2")?.textContent).toBe(
        "You haven’t been added to a project yet",
      );
      expect(card.querySelector("p")?.textContent).toBe(
        "When a Producer adds you to a project, it appears here. You can also start your own.",
      );
      expect(card.textContent).toContain(
        "You can invite people once the project exists.",
      );
      expect(card.querySelector("button")?.textContent).toBe("New project");
      expect(request).toHaveBeenCalledWith("/api/project-invitations?names=1");
      expect(request).toHaveBeenCalledWith("/api/projects/discover");
      await act(async () => panel.click(panel.find(trigger)));
      expect(panel.find("[data-np-name]")).toBeTruthy();
      expect(onCreate).not.toHaveBeenCalled();
    } finally {
      await panel.unmount();
    }
  },
);

test("286 someone whose projects are all archived is told they have no open ones", async () => {
  const archived = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Archived",
    description: "",
    kind: "shared",
    visibility: "invitation_only",
    version: 2,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    state: "archived",
    currentUserRole: "viewer",
    memberCount: 2,
  };
  for (const [answer, title] of [
    [async () => [archived], "You have no open projects"],
    [async () => [], "You haven’t been added to a project yet"],
    [
      async () => {
        throw new Error("offline");
      },
      "You haven’t been added to a project yet",
    ],
  ] as const) {
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const panel = await renderPanel(
      <FirstProjectPage
        name="Wren"
        busy={false}
        onSignOut={vi.fn()}
        onCreate={vi.fn(async () => {})}
        request={async (path) => {
          if (path !== "/api/projects?state=archived") return [];
          await held;
          return answer();
        }}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    try {
      // Neither sentence before the answer is known.
      expect(panel.host.querySelector("[data-home-empty]")).toBeNull();
      expect(panel.host.textContent).toContain("Loading your projects");
      await act(async () => release());
      expect(panel.find("[data-home-empty] h2").textContent).toBe(title);
      // The Archived link is under it (4: it follows in the document).
      expect(
        panel
          .find("[data-home-empty]")
          .compareDocumentPosition(panel.find("[data-archived-link]")) & 4,
      ).toBeTruthy();
    } finally {
      await panel.unmount();
    }
  }
});

test.each([false, true])(
  "944 denies creation after the archived-project lookup (archived=%s)",
  async (hasArchived) => {
    const onCreate = vi.fn(async () => {});
    const panel = await renderPanel(
      <FirstProjectPage
        name="Wren"
        busy={false}
        canStartProjects={false}
        onSignOut={vi.fn()}
        onCreate={onCreate}
        request={async (path) =>
          path === "/api/projects?state=archived" && hasArchived
            ? [
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  name: "Archived",
                  description: "",
                  kind: "shared",
                  visibility: "invitation_only",
                  version: 2,
                  createdAt: "2026-12-01T00:00:00.000Z",
                  updatedAt: "2026-12-02T00:00:00.000Z",
                  state: "archived",
                  currentUserRole: "viewer",
                  memberCount: 2,
                },
              ]
            : []
        }
        onRefresh={vi.fn(async () => {})}
      />,
    );
    try {
      const card = panel.find("[data-home-empty]");
      expect(card.querySelector("h2")?.textContent).toBe(
        hasArchived
          ? "You have no open projects"
          : "You haven’t been added to a project yet",
      );
      expect(card.textContent).toContain(
        "Ask the VERA administrator to add you to a project.",
      );
      expect(card.querySelector("button")).toBeNull();
      expect(panel.host.querySelector("[data-newp-btn]")).toBeNull();
      expect(card.textContent).not.toContain(
        "You can invite people once the project exists.",
      );
      expect(onCreate).not.toHaveBeenCalled();
    } finally {
      await panel.unmount();
    }
  },
);

test("611 Home lists admitted projects, opens the chosen row and creates through the existing command", async () => {
  const onOpen = vi.fn();
  const onCreate = vi.fn(async () => {});
  const projects = [
    {
      id: "p-viewer",
      name: "Viewer project",
      description: "Read only",
      currentUserRole: "viewer" as const,
      memberCount: 2,
      updatedAt: "2026-12-17T00:00:00Z",
    },
    {
      id: "p-owner",
      name: "Owner project",
      description: "My project",
      currentUserRole: "owner" as const,
      memberCount: 1,
      updatedAt: "2026-12-18T00:00:00Z",
    },
  ];
  const panel = await renderPanel(
    <FirstProjectPage
      name="Wren"
      busy={false}
      onSignOut={vi.fn()}
      onCreate={onCreate}
      request={vi.fn(async () => [])}
      onRefresh={vi.fn(async () => {})}
      projects={projects}
      onOpen={onOpen}
    />,
  );
  try {
    expect(panel.host.querySelectorAll("[data-prow]")).toHaveLength(2);
    expect(panel.find('[data-prow="p-viewer"]').textContent).toContain(
      "Viewer",
    );
    expect(panel.find('[data-prow="p-owner"]').textContent).toContain("Owner");
    await act(async () => panel.click(panel.find('[data-popen="p-viewer"]')));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("p-viewer");
    await act(async () => panel.click(panel.find("[data-newp-btn]")));
    await act(async () =>
      panel.type(
        panel.find<HTMLInputElement>("[data-np-name]"),
        "  A new project  ",
      ),
    );
    await act(async () => panel.click(panel.find("[data-np-create]")));
    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      name: "A new project",
      description: "",
    });
  } finally {
    await panel.unmount();
  }
});

test("611 New project validates duplicate and description, blocks same-tick submits and keeps an uncertain draft", async () => {
  const { ProjectCreationError } =
    await import("./lifted/vera-new-project-values.ts");
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  const onCreate = vi.fn(() => pending);
  const panel = await renderPanel(
    <FirstProjectPage
      name="Wren"
      busy={false}
      onSignOut={vi.fn()}
      onCreate={onCreate}
      request={vi.fn(async () => [])}
      onRefresh={vi.fn(async () => {})}
      projects={[
        {
          id: "one",
          name: "Existing",
          description: "",
          currentUserRole: "viewer",
          memberCount: 1,
          updatedAt: "2026-12-17T00:00:00Z",
        },
      ]}
    />,
  );
  try {
    await act(async () => panel.click(panel.find("[data-newp-btn]")));
    const name = panel.find<HTMLInputElement>("[data-np-name]");
    const description = panel.find<HTMLTextAreaElement>("[data-np-desc]");
    const create = panel.find("[data-np-create]");
    expect(panel.find("[data-product-nav]").closest("[inert]")).not.toBeNull();
    await act(async () => panel.type(name, " existing "));
    await act(async () => panel.click(create));
    expect(panel.find("#np-err").textContent).toContain("already have");
    await act(async () => panel.type(name, " New "));
    await act(async () => panel.type(description, "a".repeat(2001)));
    await act(async () => panel.click(create));
    expect(panel.find("[data-np-failed]").textContent).toContain("2,000");
    expect(onCreate).not.toHaveBeenCalled();
    await act(async () => panel.type(description, " Context "));
    await act(async () => {
      panel.click(create);
      panel.click(create);
      panel.click(panel.find("[data-np-cancel]"));
    });
    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      name: "New",
      description: "Context",
    });
    expect(panel.find("[data-pop=newp]")).toBeTruthy();
    await act(async () => reject(new ProjectCreationError("unknown")));
    expect(panel.find("[data-np-failed]").textContent).toContain(
      "couldn’t confirm",
    );
    expect(panel.find("[data-np-failed]").textContent).not.toContain(
      "nothing was created",
    );
    expect(name.value).toBe(" New ");
    expect(description.value).toBe(" Context ");
  } finally {
    await panel.unmount();
  }
});

test("848 the welcome page has the small logo, without the full name", async () => {
  const panel = await renderPanel(<ProfileSetup {...profile()} />);
  try {
    const main = panel.find("main[data-onb]");
    expect(panel.find("main .vera-logo").getAttribute("width")).toBe("26");
    expect(main.textContent).toMatch(/^Welcome to VERA/);
    expect(main.textContent).not.toContain("Video Essay");
  } finally {
    await panel.unmount();
  }
});

test("1244 the first actionable restored card uses the fresh saved mode, with stale reply and retry", async () => {
  const project: HomeProject = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Restored project",
    description: "",
    currentUserRole: "owner",
    memberCount: 1,
    updatedAt: "2026-12-18T00:00:00Z",
  };
  const initial = [project];
  const restored = [{ ...project }];
  const payload = (
    mode: "research" | "authoring",
    authoringGated = false,
  ): OwnHomeState => ({
    authoringGated,
    ownProjectNames: [project.name],
    projects: [
      {
        projectId: project.id,
        lastMode: mode,
        opensIn: mode,
        researchUpdated: false,
        researchLastChange: null,
        authoringUpdated: authoringGated ? null : true,
        ...(authoringGated
          ? {}
          : {
              authoringLastChange: {
                who: "member" as const,
                name: "Stale author",
                at: "2026-12-18T00:00:00Z",
              },
            }),
      },
    ],
  });
  const modePayload = (
    mode: "research" | "authoring",
    authoringGated = false,
  ) => ({
    authoringGated,
    projects: [{ projectId: project.id, opensIn: mode }],
  });
  const reads: {
    resolve(value: unknown): void;
    reject(error: Error): void;
    signal?: AbortSignal | null | undefined;
    active(): boolean;
  }[] = [];
  const activityReads: typeof reads = [];
  const read = vi.fn(
    (
      path: string,
      init: RequestInit,
      _optional: boolean,
      active: () => boolean,
    ) =>
      new Promise<unknown>((resolve, reject) =>
        (path === "/api/home/opening-modes" ? reads : activityReads).push({
          resolve,
          reject,
          signal: init.signal,
          active,
        }),
      ),
  );
  const otherRequest = vi.fn(async () => []);
  const opened = vi.fn();
  const created = vi.fn(async () => {});
  let currentRead = true;
  // Keep the real hosted mode effect and the real Home component together.
  // The read ignores abort on purpose, so late replies exercise the guard.
  function Home({
    listed,
    generation = 1,
    visible = true,
  }: {
    listed: HomeProject[];
    generation?: number;
    visible?: boolean;
  }) {
    const [retryList, setRetryList] = useState<HomeProject[]>();
    const projects = retryList ?? listed;
    const [state, setState] = useState<HomeReadState>();
    const scope = useMemo(
      () => ({ generation, projects }),
      [generation, projects],
    );
    const current = useCallback(() => visible && currentRead, [visible]);
    useHomeRead(scope, visible, read, current, setState);
    const openingMode = (p: HomeProject) =>
      homeOpeningMode(p, scope, state?.confirmed, state?.settled);
    if (!visible) return null;
    return (
      <FirstProjectPage
        name="Wren"
        busy={false}
        projects={projects}
        onSignOut={() => {}}
        onCreate={created}
        request={otherRequest}
        onRefresh={async () => setRetryList([...projects])}
        own={state?.own ?? undefined}
        activityPending={state?.activitySettled?.projects !== projects}
        authoringGated={homeAuthoringGate(scope, state?.confirmed)}
        openingMode={openingMode}
        onOpen={(id) => {
          const mode = openingMode(projects.find((p) => p.id === id)!);
          if (mode.status === "ready") opened(id, mode.mode);
        }}
      />
    );
  }
  const selector = "[data-popen]";
  const panel = await renderPanel(<Home listed={initial} />);
  try {
    expect(reads).toHaveLength(1);
    expect(panel.host.querySelector(selector)).toBeNull();
    expect(panel.host.querySelector("[data-home-empty]")).toBeNull();
    expect(panel.host.textContent).toContain("Loading project opening modes");
    // The hosted latest-list ref can change before effect cleanup. Even with
    // a still-live AbortSignal, that response must not become authoritative.
    currentRead = false;
    expect(reads[0]!.signal?.aborted).toBe(false);
    expect(reads[0]!.active()).toBe(false);
    await act(async () => reads[0]!.resolve(modePayload("research")));
    expect(panel.host.querySelector(selector)).toBeNull();
    currentRead = true;
    await panel.rerender(<Home listed={restored} />);
    expect(reads).toHaveLength(2);
    expect(reads[0]!.signal?.aborted).toBe(true);
    expect(reads[0]!.active()).toBe(false);
    expect(panel.host.querySelector(selector)).toBeNull();
    expect(opened).not.toHaveBeenCalled();
    await act(async () => reads[1]!.reject(new Error("unavailable")));
    expect(panel.host.querySelector(selector)).toBeNull();
    expect(panel.host.querySelector("[data-home-empty]")).toBeNull();
    expect(panel.host.textContent).toContain(
      "opening modes couldn’t be loaded",
    );
    expect(panel.find("[data-newp-btn]")).toBeTruthy();
    await act(async () => panel.click(panel.find("[data-home-mode-retry]")));
    expect(reads).toHaveLength(3);
    expect(panel.host.querySelector(selector)).toBeNull();
    await act(async () => reads[2]!.resolve(modePayload("authoring")));
    // The optional activity is still held; the authoritative mode is enough.
    expect(activityReads).toHaveLength(3);
    const firstCard = panel.find<HTMLAnchorElement>(selector);
    expect(firstCard.getAttribute("href")).toBe(`/p/${project.id}/authoring`);
    expect(firstCard.getAttribute("aria-label")).toContain("in Authoring");
    expect(panel.host.textContent).toContain("Opens in Authoring");
    await act(async () => panel.click(firstCard));
    expect(opened).toHaveBeenCalledExactlyOnceWith(project.id, "authoring");
    // Stale/different optional mode metadata must not replace the receipt.
    await act(async () => activityReads[2]!.resolve(payload("research")));
    expect(panel.find(selector).getAttribute("href")).toBe(
      `/p/${project.id}/authoring`,
    );
    await panel.rerender(<Home listed={restored} visible={false} />);
    await panel.rerender(<Home listed={restored} />);
    expect(reads).toHaveLength(4);
    expect(panel.host.querySelector(selector)).toBeNull();
    await act(async () => reads[3]!.resolve(modePayload("research", true)));
    const gatedLabel = () => panel.find(selector).getAttribute("aria-label");
    expect(gatedLabel()).toContain("Authoring: not available yet");
    expect(gatedLabel()).not.toContain("Stale author");
    expect(panel.host.textContent).toContain("Not available yet");
    await act(async () =>
      activityReads[3]!.reject(new Error("activity unavailable")),
    );
    expect(panel.find(selector).getAttribute("href")).toBe(
      `/p/${project.id}/research`,
    );
    expect(gatedLabel()).toContain("Authoring: not available yet");
    expect(gatedLabel()).not.toContain("Stale author");
    await panel.rerender(<Home listed={restored} visible={false} />);
    await panel.rerender(<Home listed={restored} />);
    await act(async () => reads[4]!.resolve(modePayload("research", true)));
    await act(async () => activityReads[4]!.resolve(payload("research", true)));
    await panel.rerender(<Home listed={restored} visible={false} />);
    await panel.rerender(<Home listed={restored} />);
    await act(async () => reads[5]!.resolve(modePayload("authoring")));
    expect(gatedLabel()).toContain("in Authoring");
    expect(gatedLabel()).not.toContain("not available yet");
    await act(async () =>
      activityReads[5]!.reject(new Error("activity unavailable")),
    );
    expect(gatedLabel()).not.toContain("not available yet");
  } finally {
    await panel.unmount();
  }
});

test.each(["ready", "unavailable", "moved"] as const)(
  "1244 release focus after delayed opening-mode refresh: %s",
  async (outcome) => {
    const first = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "A different project",
      description: "",
      kind: "shared" as const,
      visibility: "invitation_only" as const,
      version: 1,
      createdAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:00:00Z",
      currentUserRole: "owner" as const,
      memberCount: 1,
      releaseRevision: 0,
    };
    const target = {
      ...first,
      id: "22222222-2222-4222-8222-222222222222",
      name: "Z released project",
    };
    const release = {
      markId: "33333333-3333-4333-8333-333333333333",
      markedBy: first.id,
      revision: 1,
      markedAt: first.updatedAt,
    };
    let marked = false;
    const request = vi.fn(async (path: string) => {
      if (path.endsWith("/release/mark")) {
        marked = true;
        return { projectId: target.id, revision: 1, markId: release.markId };
      }
      if (path.endsWith("/release"))
        return marked ? { ...target, release, releaseRevision: 1 } : target;
      return [];
    });
    let finishModes!: (status: "ready" | "unavailable") => void;
    function Home() {
      const [modeStatus, setModeStatus] = useState<
        "ready" | "pending" | "unavailable"
      >("ready");
      finishModes = setModeStatus;
      return (
        <FirstProjectPage
          name="Wren"
          busy={false}
          projects={[
            first,
            marked ? { ...target, release, releaseRevision: 1 } : target,
          ]}
          onSignOut={() => {}}
          onCreate={async () => {}}
          request={request}
          onRefresh={async () => setModeStatus("pending")}
          openingMode={() =>
            modeStatus === "ready"
              ? { status: "ready", mode: "research" }
              : { status: modeStatus }
          }
        />
      );
    }
    const panel = await renderPanel(<Home />);
    const doc = panel.host.ownerDocument;
    let active: HTMLElement | undefined;
    // Linkedom doesn't model the active element. Model the browser's focus loss
    // when a node is removed; all actual React menu/dialog code is exercised.
    Object.defineProperty(doc, "activeElement", {
      configurable: true,
      get: () => (active?.isConnected ? active : doc.body),
    });
    const focus = vi
      .spyOn(window.HTMLElement.prototype, "focus")
      .mockImplementation(function (this: HTMLElement) {
        active = this;
      });
    const targetSelector = `[data-release-menu-trigger="${target.id}"]`;
    try {
      const trigger = panel.find<HTMLButtonElement>(targetSelector);
      trigger.focus();
      await act(async () => panel.click(trigger));
      const mark = [
        ...doc.querySelectorAll<HTMLElement>("[role=menuitem]"),
      ].find((item) => item.textContent === "Mark as released")!;
      await act(async () => {
        panel.click(mark);
        await vi.dynamicImportSettled();
      });
      const save = doc.querySelector<HTMLElement>(".release-theater")!;
      expect(save).toBeTruthy();
      await act(async () => {
        panel.click(save);
        await new Promise((resolve) => setTimeout(resolve, 1100));
      });
      expect(marked).toBe(true);
      expect(doc.querySelector(".release-dialog")).toBeNull();
      expect(panel.host.querySelector(targetSelector)).toBeNull();
      expect(doc.activeElement?.hasAttribute("data-release-menu-trigger")).toBe(
        false,
      );
      expect(doc.activeElement?.hasAttribute("data-newp-btn")).toBe(false);
      expect(doc.activeElement).toBe(panel.find(".research-home-page"));
      if (outcome === "moved") panel.find("[data-newp-btn]").focus();
      await act(async () =>
        finishModes(outcome === "unavailable" ? "unavailable" : "ready"),
      );
      expect(doc.activeElement).toBe(
        panel.find(
          outcome === "moved"
            ? "[data-newp-btn]"
            : outcome === "unavailable"
              ? "[data-home-mode-retry]"
              : targetSelector,
        ),
      );
    } finally {
      focus.mockRestore();
      await panel.unmount();
    }
  },
);
