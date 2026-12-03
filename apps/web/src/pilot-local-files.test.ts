import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Project } from "@research-video/contracts";

const project: Project = {
  id: "c9dd960d-661a-4c7b-a62f-0aca353a95db",
  name: "Pilot project",
  description: "",
  kind: "shared",
  visibility: "invitation_only",
  version: 1,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["pilot", "desktop"] as const)(
  "renders the appropriate registration and Relink controls in %s mode",
  async (mode) => {
    const pilot = mode === "pilot";
    vi.resetModules();
    vi.stubEnv("VITE_BROWSER_AUTH", String(pilot));
    vi.stubGlobal(
      "window",
      pilot
        ? {}
        : {
            researchVideoDesktop: { chooseLocalFile: vi.fn() },
          },
    );
    const { ResearchProject } = await import("./research-project.tsx");
    const { LocalOriginalStatus } = await import("./local-file-player.tsx");
    const intake = renderToStaticMarkup(
      createElement(ResearchProject, {
        project,
        auth: { authorization: "" },
        browserSession: pilot,
        localImport: !pilot,
        canWrite: true,
        tab: "sources",
        sourceId: undefined,
        onOpenSource: vi.fn(),
        onCloseSource: vi.fn(),
        onAddYouTube: vi.fn(),
      }),
    );
    const original = renderToStaticMarkup(
      createElement(LocalOriginalStatus, {
        canWrite: true,
        original: {
          path: "/local-original",
          status: "relink_required",
          url: undefined,
          error: "",
          pending: false,
          relink: vi.fn(),
          refresh: vi.fn(),
          checks: 0,
        },
      }),
    );

    if (pilot) {
      expect(intake).not.toContain("File from this Mac");
      expect(intake).toContain("File copy or preview");
      expect(intake).toContain(
        "Registering originals by reference is unavailable in the pilot.",
      );
      expect(original).not.toContain("<button");
      expect(original).toContain(
        "Relinking originals is unavailable in the pilot.",
      );
    } else {
      expect(intake).toContain("File from this Mac");
      expect(original).toContain(">Relink</button>");
    }
  },
);
