import { describe, expect, it } from "vitest";
import { desktopProfilePath } from "./profile-path.ts";

const defaults = {
  appData: "/private/app-data",
  defaultPath: "/private/Electron",
  packaged: true,
  ownerConfigured: false,
};

describe("desktop package profile continuity", () => {
  it("retains the pre-rename native path and the dev default", () => {
    expect(desktopProfilePath(defaults)).toBe(
      "/private/app-data/Research Video Clips",
    );
    expect(desktopProfilePath({ ...defaults, packaged: false })).toBe(
      "/private/Electron",
    );
  });

  it("keeps the owner session separate from native state", () => {
    expect(desktopProfilePath({ ...defaults, ownerConfigured: true })).toBe(
      "/private/app-data/VERA Owner",
    );
    expect(() =>
      desktopProfilePath({
        ...defaults,
        ownerConfigured: true,
        override: "/private/app-data/Research Video Clips",
      }),
    ).toThrow("separate");
  });

  it("allows a scratch profile but rejects relative and noncanonical overrides", () => {
    expect(
      desktopProfilePath({
        ...defaults,
        ownerConfigured: true,
        override: "/private/scratch/profile",
      }),
    ).toBe("/private/scratch/profile");
    for (const override of [
      "relative",
      "/private/scratch/../profile",
      "/private/profile/",
    ])
      expect(() => desktopProfilePath({ ...defaults, override })).toThrow(
        "Invalid desktop profile",
      );
  });
});
