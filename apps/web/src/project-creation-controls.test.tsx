// #944: only someone allowed to start projects sees the controls that do.
import type { ComponentProps } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { BatchWorkspace } from "./batch-workspace.tsx";
import { DesktopSetup } from "./desktop-setup.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

// The Mac app's bridge, with its local readiness checks still running.
vi.mock("./api-client.ts", async (original) => ({
  ...(await original<typeof import("./api-client.ts")>()),
  desktopBridge: () => bridge,
}));
const bridge = vi.hoisted(() => ({
  getSetup: () => new Promise(() => {}),
  getReadiness: () => new Promise(() => {}),
  onModelDownloadProgress: () => () => {},
}));

afterEach(() => vi.unstubAllGlobals());

const ask = "Ask the VERA administrator to add you to a project.";

test.each([true, false])(
  "desktop setup offers project creation only with permission (%s)",
  async (canStartProjects) => {
    const panel = await renderPanel(
      <DesktopSetup
        {...({
          authorization: "session",
          profileState: "ready",
          canStartProjects,
          projects: [],
          projectId: "",
          onProjectsChange: vi.fn(),
          onProjectChange: vi.fn(),
          onRegisterProfile: vi.fn(async () => {}),
          onSignIn: vi.fn(async () => {}),
          onSignOut: vi.fn(async () => {}),
        } satisfies ComponentProps<typeof DesktopSetup>)}
      />,
    );
    try {
      const create = [...panel.host.querySelectorAll("button")].filter(
        (button) => button.textContent === "Create",
      );
      expect(create).toHaveLength(canStartProjects ? 1 : 0);
      expect(
        panel.host.querySelectorAll('[aria-label="New project name"]'),
      ).toHaveLength(canStartProjects ? 1 : 0);
      expect(panel.host.textContent?.includes(ask)).toBe(!canStartProjects);
    } finally {
      await panel.unmount();
    }
  },
);

test.each([true, false])(
  "the web project tools offer creation only with permission (%s)",
  async (canStartProjects) => {
    const panel = await renderPanel(
      <BatchWorkspace
        {...({
          batchScope: {},
          bulkAddRequest: 0,
          authorization: "session",
          browserSession: true,
          autoConnect: false,
          canStartProjects,
          projects: [],
          projectId: "",
          onAuthorizationChange: vi.fn(),
          onOpenVideo: vi.fn(),
          onProjectChange: vi.fn(),
          onProjectsChange: vi.fn(),
        } as unknown as ComponentProps<typeof BatchWorkspace>)}
      />,
    );
    try {
      expect(
        panel.host.querySelectorAll("#create-browser-project"),
      ).toHaveLength(canStartProjects ? 1 : 0);
      expect(panel.host.textContent?.includes("Create project")).toBe(
        canStartProjects,
      );
    } finally {
      await panel.unmount();
    }
  },
);
