import { describe, expect, it } from "vitest";
import { desktopFixtureLaunch } from "./desktop-fixture-config.ts";

const fixture = {
  repository: "/private/checkout",
  root: "/private/tmp/vera-mac-123",
  ownerHome: "/private/tmp/vera-mac-123/pilot",
  ports: { owner: 43120, api: 43121, operator: 43122, authoring: 43123 },
  path: "/usr/bin:/bin",
};

describe("synthetic VERA package launch", () => {
  it("launches the exact scratch package with only the owner listener and profile", () => {
    expect(desktopFixtureLaunch(fixture)).toEqual({
      executable:
        "/private/checkout/out/VERA-darwin-x64/VERA.app/Contents/MacOS/research-video-clips",
      profile: "/private/tmp/vera-mac-123/electron-profile",
      args: ["--user-data-dir=/private/tmp/vera-mac-123/electron-profile"],
      env: {
        HOME: fixture.root,
        PATH: fixture.path,
        VERA_DESKTOP_OWNER_HOME: fixture.ownerHome,
        VERA_DESKTOP_OWNER_ORIGIN: "http://127.0.0.1:43120",
      },
    });
  });

  it("does not substitute the public, operator or Authoring listener", () => {
    for (const owner of [
      fixture.ports.api,
      fixture.ports.operator,
      fixture.ports.authoring,
      80,
      65536,
      NaN,
    ])
      expect(() =>
        desktopFixtureLaunch({
          ...fixture,
          ports: { ...fixture.ports, owner },
        }),
      ).toThrow();
  });

  it("refuses another pilot home and noncanonical paths", () => {
    for (const ownerHome of [
      "/actual/pilot",
      fixture.root,
      fixture.root + "/../pilot",
    ])
      expect(() => desktopFixtureLaunch({ ...fixture, ownerHome })).toThrow();
    expect(() =>
      desktopFixtureLaunch({ ...fixture, repository: "checkout" }),
    ).toThrow();
  });
});
