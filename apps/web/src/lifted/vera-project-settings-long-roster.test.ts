import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { LiftedVeraProjectSettings } from "./vera-project-settings.generated.tsx";
import {
  projectSettingsValues,
  SETTINGS_UI,
  type ProjectSettingsInput,
  type SettingsMember,
} from "./vera-project-settings-values.ts";

const ownerName = "Alexandra Rivera-Montgomery Castellanos";
const longName = "Wilhelmina Adebayo-Rosenthal-Okafor";
const longEmail = "wilhelmina.adebayo-rosenthal-okafor@example.test";
const member = (
  userId: string,
  displayName: string,
  role: SettingsMember["role"],
  verifiedEmail: string | null = userId + "@example.test",
): SettingsMember => ({ userId, displayName, role, verifiedEmail, version: 3 });

const members = [
  member("admin", "Ada Producer", "administrator"),
  member("owner", ownerName, "owner"),
  member("editor", "Editor One", "editor"),
  member("long", longName, "researcher", longEmail),
  ...["Zoe", "Femi", "Cal", "Bea", "Eli", "Dara"].map((name) =>
    member(name.toLowerCase(), name, "researcher"),
  ),
  ...["Vera", "Wren", "Xena", "Yara"].map((name) =>
    member(name.toLowerCase(), name, "viewer", null),
  ),
];
type Invitation = NonNullable<ProjectSettingsInput["invitations"]>[number];
const invite = (
  id: string,
  handle: string,
  role: Invitation["role"] = "researcher",
  state: Invitation["state"] = "pending",
): Invitation => ({
  id,
  projectId: "synthetic",
  projectName: "Long roster",
  invitee: { id: "person-" + id, handle },
  inviter: { id: "owner", handle: "owner" },
  role,
  state,
  version: 7,
  // Rows show the viewer's local day. 09:00 UTC is 18 Dec in every zone tested.
  expiresAt: "2026-12-25T09:00:00.000Z",
  createdAt: "2026-12-18T09:00:00.000Z",
  updatedAt: "2026-12-18T09:00:00.000Z",
});
const invitations = [
  invite("z", "zulu"),
  invite("revoked", "revoked", "researcher", "revoked"),
  invite("a", "alpha"),
  invite("v", "viewer_pending", "viewer"),
];
const input = (
  over: Partial<ProjectSettingsInput> = {},
): ProjectSettingsInput => ({
  projectName: "Long roster",
  selfUserId: "owner",
  members,
  invitations,
  openToJoin: false,
  ui: SETTINGS_UI,
  onUi: () => {},
  onClose: () => {},
  onKeyDown: () => {},
  ...over,
});
const expanded = { ...SETTINGS_UI, more: { R: true } };
const values = (over: Partial<ProjectSettingsInput> = {}) =>
  projectSettingsValues(input(over));
const researchers = (v: ReturnType<typeof values>) =>
  v.memGroups.find((g) => g.k === "R")!;
const markup = (over: Partial<ProjectSettingsInput> = {}) =>
  renderToStaticMarkup(createElement(LiftedVeraProjectSettings, values(over)));
const rowMarkup = (html: string, id: string) => {
  const row = html.match(new RegExp('<li data-mem-row="' + id + '"[^]*?</li>'));
  expect(row, "expected rendered row " + id).not.toBeNull();
  return row![0];
};

describe("long Members roster contracts (#639)", () => {
  it("preserves owner-first and active locale order, with pending invitations first in each role group in input order", () => {
    const v = values({ ui: expanded });
    expect(v.memSummary).toBe(
      "14 members · 3 can write the script · 3 invitations pending",
    );
    expect(v.memGroups.map((g) => g.title)).toEqual([
      "Producers · 2",
      "Editors · 1",
      "Researchers · 7 + 2 invited",
      "Viewers · 4 + 1 invited",
    ]);
    expect(v.memGroups[0]!.rows.map((r) => r.k)).toEqual(["owner", "admin"]);
    expect(researchers(v).rows.map((r) => r.n)).toEqual([
      "@zulu",
      "@alpha",
      "Bea",
      "Cal",
      "Dara",
      "Eli",
      "Femi",
      longName,
      "Zoe",
    ]);
    expect(researchers(v).band).toBe("Research and read · 11");
    expect(v.memGroups[3]!.rows[0]!.n).toBe("@viewer_pending");
    expect(researchers(v).rows.some((r) => r.k === "revoked")).toBe(false);
  });

  it("keeps collapsed groups, Show all, and case-insensitive name/email/handle search truthful", () => {
    const onUi = vi.fn();
    const v = values({ onUi });
    const g = researchers(v);
    expect(v.showFind).toBe(true);
    expect(g.rows).toHaveLength(6);
    expect(g.rows.map((r) => r.n)).toEqual([
      "@zulu",
      "@alpha",
      "Bea",
      "Cal",
      "Dara",
      "Eli",
    ]);
    expect(g.rows.filter((r) => r.pending)).toHaveLength(2);
    expect(g.moreLabel).toBe("Show all 9 Researchers");
    expect(g.hasMore).toBe(true);
    g.more?.({} as never);
    expect(onUi).toHaveBeenCalledWith({ more: { R: true } });
    for (const q of ["  WILHELMINA ", longEmail.toUpperCase()]) {
      const found = researchers(values({ ui: { ...SETTINGS_UI, memQ: q } }));
      expect(found.rows.map((r) => r.n)).toEqual([longName]);
      expect(found.hasMore).toBe(false);
    }
    expect(
      researchers(values({ ui: { ...SETTINGS_UI, memQ: "@ALPHA" } })).rows.map(
        (r) => r.n,
      ),
    ).toEqual(["@alpha"]);
    expect(
      values({ ui: { ...SETTINGS_UI, memQ: "no match" } }).memNoMatch,
    ).toBe(true);
  });

  it("renders full long names, full email titles and accurate role descriptions", () => {
    const v = values({ ui: expanded });
    expect(v.memGroups.map((g) => g.can)).toEqual([
      "Manage Research, settings and members; only the Owner can delete or transfer ownership.",
      "Research and write the script. Can’t change shared settings or manage members.",
      "Read and write Research items. Can’t change shared settings or manage members.",
      "Read both modes. Comment in Authoring.",
    ]);
    const html = markup({ ui: expanded });
    expect(rowMarkup(html, "owner")).toContain(ownerName + " (you)");
    const row = rowMarkup(html, "long");
    expect(row).toContain(longName);
    expect(row).toContain('title="' + longEmail + '"');
    expect(row).toContain(longEmail);
    for (const g of v.memGroups) expect(html).toContain(g.can);
    expect(html).toContain("They show here as pending until they accept.");
    expect(html).not.toContain("They get an email");
  });

  it("renders a pending handle and exact badge with only the versioned Withdraw action", () => {
    const onCommand = vi.fn();
    const v = values({ ui: expanded, onCommand });
    const pending = researchers(v).rows.find((r) => r.k === "a")!;
    expect(pending).toMatchObject({
      n: "@alpha",
      pending: true,
      plain: true,
      right: "Researcher",
      e: "Invited by " + ownerName + " · 18 Dec",
      ctl: false,
      hasMenu: false,
      withdrawOn: true,
    });
    const row = rowMarkup(markup({ ui: expanded }), "a");
    expect(row).toContain("@alpha");
    expect(row.match(/>Invitation pending</g)).toHaveLength(1);
    expect(row).toContain('data-mem-withdraw="a"');
    expect(row).not.toContain("data-mem-role=");
    expect(row).not.toContain("data-mem-menu-btn=");
    expect(row).toContain('title="Invited by ' + ownerName + ' · 18 Dec"');
    pending.withdraw?.({} as never);
    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith({
      kind: "withdraw",
      id: "a",
      version: 7,
    });
  });

  it("protects owner, read-only and busy actions even through adapter callbacks", () => {
    const onCommand = vi.fn();
    const onUi = vi.fn();
    const owner = values({ onCommand, onUi, ui: expanded }).memGroups[0]!
      .rows[0]!;
    expect(owner).toMatchObject({
      right: "Owner · can’t be removed or demoted",
      ctl: false,
      hasMenu: false,
    });
    owner.setRole?.({ target: { value: "V" } } as never);
    const reader = values({
      selfUserId: "long",
      onCommand,
      onUi,
      ui: expanded,
    });
    expect(reader.memSummary).toBe(
      "14 members · 3 can write the script. Only Producers manage members.",
    );
    for (const row of reader.memGroups.flatMap((g) => g.rows)) {
      expect(row).toMatchObject({
        e: "",
        ctl: false,
        hasMenu: false,
        pending: false,
      });
      row.setRole?.({ target: { value: "E" } } as never);
      row.withdraw?.({} as never);
    }
    const readHtml = markup({ selfUserId: "long", ui: expanded });
    expect(readHtml).not.toContain(longEmail);
    expect(readHtml).not.toContain("Invitation pending");
    expect(readHtml).not.toContain("data-mem-role=");
    expect(readHtml).not.toContain("data-mem-withdraw=");
    const busy = researchers(
      values({ busy: true, onCommand, onUi, ui: expanded }),
    );
    busy.rows.find((r) => r.k === "a")!.withdraw?.({} as never);
    busy.rows
      .find((r) => !r.pending)!
      .setRole?.({ target: { value: "V" } } as never);
    expect(onCommand).not.toHaveBeenCalled();
    expect(onUi).not.toHaveBeenCalled();
  });
});
