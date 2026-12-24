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
    const { LocalOriginalStatus, localFilesUnavailableInPilot, originalHelp } =
      await import("./local-file-player.tsx");
    expect(localFilesUnavailableInPilot()).toBe(pilot);
    const launch = vi.fn();
    const picker = createElement(AddSourceActions, {
      kind: "file",
      pilot: localFilesUnavailableInPilot(),
      canWrite: true,
      busy: false,
      launch,
    });
    const { LiftedLocalFileAdd } =
      await import("./lifted/local-file-add.generated.tsx");
    const { localFileAddValues } =
      await import("./lifted/local-file-add-values.ts");
    const intake = renderToStaticMarkup(
      pilot
        ? picker
        : createElement(LiftedLocalFileAdd, localFileAddValues(picker)),
    );
    expect(launch).not.toHaveBeenCalled();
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

    // What a clip past the shared preview says it needs (#827).
    const missing = { path: "/original", status: "relink_required" } as const;
    expect(originalHelp(pilot ? { path: undefined } : missing, true)).toBe(
      pilot
        ? "It plays on the Mac that has the original."
        : "Relink the original to play it.",
    );
    // Someone who cannot relink is not told to.
    expect(originalHelp(missing, false)).toBe(
      "It plays on the Mac that has the original.",
    );

    if (pilot) {
      expect(intake).not.toContain("Choose a file on this Mac");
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
      expect(intake).toContain("Choose a file on this Mac");
      expect(intake).toContain("available shared previews");
      expect(intake).toContain("File from this Mac");
      expect(original).toContain(">Relink</button>");
    }
  },
);
