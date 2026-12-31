import { describe, expect, it } from "vitest";

import {
  veraHeaderValues,
  headerControlReason,
  type VeraHeaderInput,
} from "./vera-header-values.ts";

const input = (over: Partial<VeraHeaderInput> = {}): VeraHeaderInput => ({
  projectName: "Urban Heat Research",
  role: "owner",
  account: { name: "Alex Rivera", handle: "alex" },
  wide: true,
  tab: "sources",
  counts: { sources: 12, library: 153 },
  sync: "synced",
  onTab: () => {},
  onSyncRetry: () => {},
  ...over,
});

describe("veraHeaderValues (TL1104 r2 header in Research)", () => {
  it("shows the project as a plain title in Research mode", () => {
    const v = veraHeaderValues(input());
    expect(v.hdrProj).toBe(true);
    expect(v.hdrHome).toBe(false);
    expect(v.isRes).toBe(true);
    expect(v.isAuth).toBe(false);
    expect(v.projName).toBe("Urban Heat Research");
    // The design's l1Style and navStyle at 1280 and 1024.
    expect(v.l1Style).toContain("gap:12px");
    expect(veraHeaderValues(input({ wide: false })).l1Style).toContain(
      "gap:8px",
    );
    expect(v.navStyle).toContain("padding:8px 14px");
    expect(veraHeaderValues(input({ wide: false })).navStyle).toContain(
      "padding:7px 10px",
    );
  });

  it("shows the outside-a-project header (Projects, New project, no row 2)", () => {
    let opened = 0;
    const v = veraHeaderValues(input({ home: { onNew: () => (opened += 1) } }));
    expect(v.hdrHome).toBe(true);
    expect(v.hdrProj).toBe(false);
    expect(v.isRes).toBe(false);
    v.openNew?.({} as never);
    expect(opened).toBe(1);
    expect(veraHeaderValues(input()).openNew).toBeUndefined();
  });

  it("selects Research in gold and keeps Authoring blue but disabled (Coming later)", () => {
    const v = veraHeaderValues(input());
    expect(v.swR.cur).toBe("page");
    expect(v.swR.style).toContain("background:#3a3016");
    expect(v.swR.style).toContain("inset 0 -2px 0 #c49b50");
    expect(v.swR.style).toContain("color:#d1ad67;font:700");
    expect(v.swR.style).toContain("border-radius:5px 0 0 5px");
    expect(v.swA.cur).toBe("false");
    expect(v.swA.dis).toBe("true");
    expect(v.swA.desc).toBe("na-tip");
    expect(v.swA.style).toContain("background:#171a20");
    expect(v.swA.style).toContain("color:#8db6e6;font:500");
    expect(v.swA.style).toContain("cursor:not-allowed");
  });

  it("maps every project role to the four VERA roles", () => {
    const chip = (role: VeraHeaderInput["role"]) =>
      veraHeaderValues(input({ role })).chip;
    expect(chip("owner")).toBe("Producer");
    expect(chip("administrator")).toBe("Producer");
    expect(chip("editor")).toBe("Editor");
    expect(chip("researcher")).toBe("Researcher");
    // A Viewer is read only in either mode.
    expect(chip("viewer")).toBe("Viewer · read only");
    expect(veraHeaderValues(input({ role: "viewer" })).chipAria).toBe(
      "Your role: Viewer, read only",
    );
    // A Researcher reserves the read-only width in Research (r2 item 9).
    expect(veraHeaderValues(input({ role: "researcher" })).chipPad).toBe(
      " · read only",
    );
    expect(veraHeaderValues(input()).chipPad).toBe("");
  });

  it("shows sync honestly and offers Try again only when it failed", () => {
    const ok = veraHeaderValues(input());
    expect(ok.syncLabel).toBe("Synced");
    expect(ok.syncFailed).toBe(false);
    expect(ok.syncDot).toContain("#6fbf8a");
    const failed = veraHeaderValues(input({ sync: "failed" }));
    expect(failed.syncLabel).toBe("Sync failed");
    expect(failed.syncFailed).toBe(true);
    expect(failed.syncDot).toContain("#e07a7a");
    expect(failed.syncStyle).toContain("#f6d4d4");
  });

  it("keeps presence's width but hides it in Research", () => {
    const v = veraHeaderValues(input());
    expect(v.presStyle).toContain("visibility:hidden");
    expect(v.presHidden).toBe("true");
  });

  it("builds Sources | Library from the real counts and the open tab", () => {
    let picked = "";
    const v = veraHeaderValues(
      input({ tab: "library", onTab: (tab) => (picked = tab) }),
    );
    expect(v.resTabs.map((t) => [t.k, t.label, t.n, t.cur])).toEqual([
      ["sources", "Sources", "12", "false"],
      ["library", "Library", "153", "page"],
    ]);
    expect(v.resTabs[1]!.style).toContain("background:#2e2717");
    v.resTabs[0]!.go!({ preventDefault() {} } as never);
    expect(picked).toBe("sources");
    // Counts the app has not loaded yet are blank, never invented.
    const none = veraHeaderValues(input({ counts: {} }));
    expect(none.resTabs.map((t) => t.n)).toEqual(["", ""]);
  });

  it("does not mark Sources or Library current on an interim native destination", () => {
    expect(
      veraHeaderValues(input({ tab: undefined })).resTabs.map((tab) => tab.cur),
    ).toEqual(["false", "false"]);
  });

  it("names the signed-in account and its initials", () => {
    const v = veraHeaderValues(input());
    expect(v.who).toBe("Alex Rivera");
    expect(v.ini).toBe("AR");
    expect(v.acctAria).toBe("Account: Alex Rivera, @alex");
    expect(v.acctTitle).toBe("Alex Rivera · @alex");
    const bare = veraHeaderValues(input({ account: { name: "Alex Rivera" } }));
    expect(bare.acctAria).toBe("Account: Alex Rivera");
    expect(bare.acctTitle).toBe("Alex Rivera");
  });
});

it("routes VERA Home only through the supplied navigation callback", () => {
  let navigations = 0;
  let prevented = 0;
  const event = { preventDefault: () => prevented++ } as never;
  veraHeaderValues(input()).goHome?.(event);
  veraHeaderValues(input({ onGoHome: () => navigations++ })).goHome?.(event);
  expect(prevented).toBe(2);
  expect(navigations).toBe(1);
});

it("keeps the generated old tooltip off and describes each deferred or refused header control", () => {
  const v = veraHeaderValues(
    input({ ui: { open: null, naTip: true, gearTip: false } }),
  );
  expect(v.naTip).toBe(false);
  expect(v.swA.dis).toBe("true");
  expect(v.vsToggle).toBeUndefined();
  const opened = veraHeaderValues(
    input({
      viewSettings: true,
      ui: { open: "vs", naTip: false, gearTip: false },
    }),
  );
  expect(opened.vsExp).toBe("true");
  expect(headerControlReason("view", true)).toBeUndefined();
  expect(headerControlReason("authoring", false)).toBe("Coming later");
  // The account's rollout gate closes Authoring only (#306).
  expect(headerControlReason("authoring", false, true)).toBe(
    "Not available yet",
  );
  expect(headerControlReason("view", false, true)).toContain("context");
  expect(headerControlReason("gear", false)).toContain("context");
  expect(headerControlReason("gear", true)).toBeUndefined();
  expect(headerControlReason("home", true)).toBeUndefined();
});

it("uses the existing Authoring control for the admitted same-origin project", () => {
  const href = "/p/11111111-1111-4111-8111-111111111111/authoring";
  const v = veraHeaderValues(input({ authoringHref: href }));
  expect(v.swA.href).toBe(href);
  expect(v.swA.dis).toBe("false");
  expect(v.swA.desc).toBeUndefined();
  expect(v.swA.go).toBeUndefined();
  expect(v.swA.style).not.toContain("cursor:not-allowed");
  expect(headerControlReason("authoring", true)).toBeUndefined();
  expect(
    veraHeaderValues(input({ authoringHref: href, home: { onNew: () => {} } }))
      .swA.dis,
  ).toBe("true");
});

it("keeps a gated owner's Authoring control disabled even with a configured link", () => {
  const href = "/p/11111111-1111-4111-8111-111111111111/authoring";
  const v = veraHeaderValues(
    input({ authoringHref: href, authoringGated: true }),
  );
  expect(v.swA.href).toBe("#authoring");
  expect(v.swA.dis).toBe("true");
  expect(v.swA.desc).toBe("na-tip");
  expect(v.swA.style).toContain("cursor:not-allowed");
  let prevented = false;
  v.swA.go?.({ preventDefault: () => (prevented = true) } as never);
  expect(prevented).toBe(true);
  expect(headerControlReason("authoring", true, true)).toBe(
    "Not available yet",
  );
});
