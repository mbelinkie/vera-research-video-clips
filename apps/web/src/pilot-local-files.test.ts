import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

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
    const { AddSourceActions } = await import("./add-source-dialog.tsx");
    const { LocalOriginalStatus, localFilesUnavailableInPilot } =
      await import("./local-file-player.tsx");
    expect(localFilesUnavailableInPilot()).toBe(pilot);
    const intake = renderToStaticMarkup(
      createElement(AddSourceActions, {
        kind: "file",
        pilot: localFilesUnavailableInPilot(),
        canWrite: true,
        busy: false,
        launch: vi.fn(),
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
