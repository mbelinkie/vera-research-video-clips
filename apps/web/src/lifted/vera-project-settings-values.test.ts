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

const member = (
  userId: string,
  displayName: string,
  role: SettingsMember["role"],
  verifiedEmail: string | null = `${userId}@example.test`,
): SettingsMember => ({ userId, version: 1, displayName, role, verifiedEmail });

// The design's Harbor Lights members (line 268), as project roles.
const HARBOR = [
  member("mira", "Mira Chen", "administrator"),
  member("alex", "Alex Rivera", "owner"),
  member("jonah", "Jonah Lee", "editor"),
  member("wren", "Wren Ortiz", "researcher"),
  member("dana", "Dana Reyes", "viewer", null),
];

const input = (
  over: Partial<ProjectSettingsInput> = {},
): ProjectSettingsInput => ({
  projectName: "Harbor Lights Explainer",
  selfUserId: "alex",
  members: HARBOR,
  openToJoin: false,
  ui: SETTINGS_UI,
  onUi: () => {},
  onClose: () => {},
  onKeyDown: () => {},
  ...over,
});

describe("projectSettingsValues (TL1104 r2 Project settings on Members)", () => {
  it("renders the truthful invite help directly in its approved text span", () => {
    const markup = renderToStaticMarkup(
      createElement(LiftedVeraProjectSettings, projectSettingsValues(input())),
    );
    expect(markup).toMatch(
      /<span style="[^"]*">They show here as pending until they accept\.<\/span>/,
    );
    expect(markup).not.toContain(
      '<span class="sc-interp">They show here as pending until they accept.</span>',
    );
    expect(markup).not.toContain("They get an email");
  });

  it("opens on Members with the design's three sections", () => {
    const v = projectSettingsValues(input());
    expect(v.setAria).toBe("Project settings · Harbor Lights Explainer");
    expect(v.youRole).toBe("Producer · Owner");
    expect(v.setNav.map((n) => [n.id, n.cur])).toEqual([
      ["members", "true"],
      ["pace", "false"],
      ["delivery", "false"],
    ]);
    expect(v.setNav[0]?.style).toContain(
      "background:#1c2028;box-shadow:inset 3px 0 0 #c49b50",
    );
    expect(v.setNav[1]?.style).toContain("background:transparent");
    expect(v.secMembers).toBe(true);
    expect(v.secOther).toBe(false);
  });

  it("groups members by role with the design's bands, counts and order", () => {
    const v = projectSettingsValues(input());
    expect(v.memSummary).toBe("5 members · 3 can write the script");
    expect(v.memGroups.map((g) => [g.title, g.hasBand ? g.band : ""])).toEqual([
      ["Producers · 2", "Can write the script · 3"],
      ["Editors · 1", ""],
      ["Researchers · 1", "Research and read · 2"],
      ["Viewers · 1", ""],
    ]);
    const producers = v.memGroups[0]!.rows;
    // The owner first, then by name.
    expect(producers.map((r) => r.n)).toEqual([
      "Alex Rivera (you)",
      "Mira Chen",
    ]);
    expect(producers[0]).toMatchObject({
      i: "AR",
      right: "Owner · can’t be removed or demoted",
      plain: true,
      ctl: false,
      hasMenu: false,
    });
    expect(producers[1]).toMatchObject({
      i: "MC",
      role: "P",
      plain: false,
      ctl: true,
      roleAria: "Role for Mira Chen",
      hasMenu: true,
      menuAria: "More actions for Mira Chen",
    });
    // No current verified email: the app's own words, not an invented one.
    expect(v.memGroups[3]!.rows[0]!.e).toBe("Verified email unavailable");
  });

  it("counts only pending invitations in the Producer summary without exposing them to readers", () => {
    const invitation = {
      id: "inv-theo",
      projectId: "harbor",
      projectName: "Harbor Lights Explainer",
      invitee: { id: "theo", handle: "theo" },
      inviter: { id: "mira", handle: "mira" },
      role: "researcher",
      state: "pending",
      version: 2,
      expiresAt: "2026-12-25T12:00:00.000Z",
      createdAt: "2026-12-18T12:00:00.000Z",
      updatedAt: "2026-12-18T12:00:00.000Z",
    } as const;
    const invitations = [
      invitation,
      { ...invitation, id: "inv-revoked", state: "revoked" as const },
    ];
    const onCommand = vi.fn();
    const owner = projectSettingsValues(input({ invitations, onCommand }));
    expect(owner.memSummary).toBe(
      "5 members · 3 can write the script · 1 invitation pending",
    );
    const pending = owner.memGroups
      .flatMap((g) => g.rows)
      .filter((r) => r.pending);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      n: "@theo",
      e: "",
      ctl: false,
      hasMenu: false,
      withdrawOn: true,
    });
    pending[0]!.withdraw?.({} as never);
    expect(onCommand).toHaveBeenCalledWith({
      kind: "withdraw",
      id: "inv-theo",
      version: 2,
    });
    const producer = projectSettingsValues(
      input({
        selfUserId: "mira",
        invitations: [
          ...invitations,
          {
            ...invitation,
            id: "inv-noor",
            invitee: { id: "noor", handle: "noor" },
          },
        ],
        ui: { ...SETTINGS_UI, memQ: "alex" },
      }),
    );
    expect(producer.memSummary).toBe(
      "5 members · 3 can write the script · 2 invitations pending",
    );
    const reader = projectSettingsValues(
      input({ selfUserId: "jonah", invitations }),
    );
    expect(reader.memSummary).toBe(
      "5 members · 3 can write the script. Only Producers manage members.",
    );
    expect(reader.memGroups.flatMap((g) => g.rows).some((r) => r.pending)).toBe(
      false,
    );
  });

  it("describes ownership and Open to join for the owner", () => {
    const v = projectSettingsValues(input());
    expect(v.ownCan).toBe(true);
    expect(v.ownText).toBe(
      "You own this project. Only you can delete it or hand ownership on, and only to another Producer.",
    );
    expect(v.ownOpts).toEqual([{ v: "mira", l: "Mira Chen" }]);
    expect(v.ownPick).toBe("mira");
    expect(v.ownNoProd).toBe(false);
    expect(v.otjOn).toBe(false);
    expect(v.otjRO).toBe(false);
    expect(v.otjText).toBe(
      "Off. When it’s on, anyone with a VERA account can join as a Researcher.",
    );
  });

  it("reads as the design for a project with only its owner", () => {
    const v = projectSettingsValues(
      input({ members: [member("alex", "Alex Rivera", "owner")] }),
    );
    expect(v.memSummary).toBe("Only you so far. Invite someone by email.");
    expect(v.ownText).toBe(
      "You own this project. Only you can delete it or hand ownership on, and only to another Producer. Make someone a Producer first.",
    );
    expect(v.ownOpts).toEqual([{ v: "", l: "No other Producers" }]);
    expect(v.ownNoProd).toBe(true);
  });

  it("finds members, shows all readers, and switches section", () => {
    const onUi = vi.fn();
    const many = [
      member("alex", "Alex Rivera", "owner"),
      ...Array.from({ length: 13 }, (_, i) =>
        member(`r${i}`, `Reader ${String(i).padStart(2, "0")}`, "researcher"),
      ),
    ];
    const v = projectSettingsValues(input({ members: many, onUi }));
    expect(v.showFind).toBe(true);
    const readers = v.memGroups[1]!;
    expect(readers.rows).toHaveLength(6);
    expect(readers.hasMore).toBe(true);
    expect(readers.moreLabel).toBe("Show all 13 Researchers");
    readers.more?.({} as never);
    expect(onUi).toHaveBeenCalledWith({ more: { R: true } });
    const found = projectSettingsValues(
      input({ members: many, ui: { ...SETTINGS_UI, memQ: "reader 07" } }),
    );
    expect(found.memGroups.flatMap((g) => g.rows.map((r) => r.n))).toEqual([
      "Reader 07",
    ]);
    const none = projectSettingsValues(
      input({ members: many, ui: { ...SETTINGS_UI, memQ: "zzz" } }),
    );
    expect(none.memNoMatch).toBe(true);
    v.setNav[2]?.pick?.({} as never);
    expect(onUi).toHaveBeenCalledWith({ section: "delivery" });
    const other = projectSettingsValues(
      input({ ui: { ...SETTINGS_UI, section: "delivery" } }),
    );
    expect(other.secOther).toBe(true);
    expect(other.secOtherTitle).toBe("Delivery");
  });

  it("keeps twenty-member long rosters searchable without truncating data or exposing email", () => {
    const longOwner = "Alexandra Rivera-Montgomery Castellanos";
    const ownerEmail =
      "alexandra.rivera-montgomery.castellanos@harbor-lights-community-archive.org";
    const longReader = "Wilhelmina Adebayo-Rosenthal-Okafor";
    const longEmail =
      "wilhelmina.adebayo-rosenthal-okafor@harbor-lights-community-archive.org";
    const members = [
      ...HARBOR.map((m) =>
        m.userId === "alex"
          ? { ...m, displayName: longOwner, verifiedEmail: ownerEmail }
          : m.userId === "wren"
            ? { ...m, displayName: longReader, verifiedEmail: longEmail }
            : m,
      ),
      member("e1", "Leah Brooks", "editor"),
      member("e2", "Sam Ortiz", "editor"),
      ...Array.from({ length: 10 }, (_, i) =>
        member("r" + i, "Researcher " + i, "researcher"),
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        member("v" + i, "Viewer " + i, "viewer"),
      ),
    ];
    const onUi = vi.fn();
    const onCommand = vi.fn();
    const v = projectSettingsValues(input({ members, onUi, onCommand }));
    expect(v.showFind).toBe(true);
    expect(v.memSummary).toBe("20 members · 5 can write the script");
    expect(v.memGroups.map((g) => [g.title, g.hasBand ? g.band : ""])).toEqual([
      ["Producers · 2", "Can write the script · 5"],
      ["Editors · 3", ""],
      ["Researchers · 11", "Research and read · 15"],
      ["Viewers · 4", ""],
    ]);
    const owner = v.memGroups[0]!.rows[0]!;
    expect(owner).toMatchObject({
      k: "alex",
      n: longOwner + " (you)",
      e: ownerEmail,
      ctl: false,
      hasMenu: false,
      right: "Owner · can’t be removed or demoted",
    });
    owner.setRole?.({ target: { value: "E" } } as never);
    expect(onCommand).not.toHaveBeenCalled();
    expect(onUi).not.toHaveBeenCalled();
    const readers = v.memGroups[2]!;
    expect(readers.rows).toHaveLength(6);
    expect(readers.rows.some((r) => r.k === "wren")).toBe(false);
    expect(readers.hasMore).toBe(true);
    expect(readers.moreLabel).toBe("Show all 11 Researchers");
    readers.more?.({} as never);
    expect(onUi).toHaveBeenCalledWith({ more: { R: true } });
    const expanded = projectSettingsValues(
      input({
        members,
        ui: { ...SETTINGS_UI, more: { R: true } },
      }),
    );
    expect(expanded.memGroups[2]!.rows).toHaveLength(11);
    expect(expanded.memGroups[2]!.rows.at(-1)).toMatchObject({
      k: "wren",
      n: longReader,
      e: longEmail,
    });
    for (const query of [longEmail.toUpperCase(), "rosenthal-okafor"]) {
      const found = projectSettingsValues(
        input({
          members,
          ui: { ...SETTINGS_UI, memQ: query },
        }),
      );
      expect(
        found.memGroups.flatMap((g) => g.rows).map((row) => [row.n, row.e]),
      ).toEqual([[longReader, longEmail]]);
    }
    const readOnly = projectSettingsValues(
      input({
        members,
        selfUserId: "dana",
        ui: { ...SETTINGS_UI, more: { R: true } },
      }),
    );
    expect(readOnly.canManage).toBe(false);
    const rows = readOnly.memGroups.flatMap((g) => g.rows);
    expect(rows).toHaveLength(20);
    expect(rows.every((row) => row.e === "" && !row.ctl && !row.hasMenu)).toBe(
      true,
    );
    const hiddenEmailSearch = projectSettingsValues(
      input({
        members,
        selfUserId: "dana",
        ui: { ...SETTINGS_UI, memQ: longEmail },
      }),
    );
    expect(hiddenEmailSearch.memNoMatch).toBe(true);
  });

  it("allows all members to read the roster but reserves contact details and management for Producers", () => {
    for (const [selfUserId, role] of [
      ["jonah", "Editor"],
      ["wren", "Researcher"],
      ["dana", "Viewer"],
    ] as const) {
      const v = projectSettingsValues(input({ selfUserId }));
      expect(v.youRole).toBe(role);
      expect(v.canManage).toBe(false);
      expect(v.ownCan).toBe(false);
      expect(
        v.memGroups
          .flatMap((g) => g.rows)
          .every((row) => row.e === "" && !row.ctl),
      ).toBe(true);
    }
    const producer = projectSettingsValues(
      input({ selfUserId: "mira", openToJoin: true }),
    );
    expect(producer.canManage).toBe(true);
    expect(producer.ownCan).toBe(false);
    expect(producer.otjRO).toBe(false);
    expect(producer.memGroups[0]!.rows[0]!.e).toBe("alex@example.test");
  });

  it("closes through the app", () => {
    const onClose = vi.fn();
    projectSettingsValues(input({ onClose })).closeSettings?.({} as never);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("versioned Members commands", () => {
  it("keeps the destructive removal button typography and cancellation", () => {
    const onUi = vi.fn();
    const onCommand = vi.fn();
    const row = projectSettingsValues(input({ onUi, onCommand }))
      .memGroups.flatMap((g) => g.rows)
      .find((r) => r.k === "wren")!;
    row.items[0]!.go?.({} as never);
    const values = projectSettingsValues(
      input({
        ui: { ...SETTINGS_UI, ...onUi.mock.calls[0]![0] },
        onUi,
        onCommand,
      }),
    );
    const removal = values.memGroups
      .flatMap((g) => g.rows)
      .find((r) => r.k === "wren")!;
    expect(removal.confirmOn).toBe(true);
    expect(removal.confirmStyle).toContain("font:600 12px/1 Inter,sans-serif");
    expect(removal.confirmStyle).toContain("white-space:nowrap");
    expect(removal.confirmStyle).toContain("background:#2a1a1c");
    expect(removal.confirmStyle).toContain("border:1px solid #c98a8a");
    const markup = renderToStaticMarkup(
      createElement(LiftedVeraProjectSettings, values),
    );
    expect(markup).toMatch(
      /data-mem-confirm-ok="1"[^>]*font:600 12px\/1 Inter,sans-serif[^>]*white-space:nowrap/,
    );
    removal.confirmCancel?.({} as never);
    expect(onUi).toHaveBeenLastCalledWith({ confirm: undefined });
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("captures a removal version at confirmation, not at acceptance", () => {
    const onUi = vi.fn();
    const onCommand = vi.fn();
    const initial = projectSettingsValues(input({ onUi, onCommand }));
    const row = initial.memGroups
      .flatMap((group) => group.rows)
      .find((r) => r.k === "wren")!;
    row.items[0]!.go?.({} as never);
    const next = onUi.mock.calls[0]![0];
    expect(next.confirm.command).toEqual({
      kind: "remove",
      userId: "wren",
      version: 1,
    });
    const changed = HARBOR.map((m) =>
      m.userId === "wren" ? { ...m, version: 2 } : m,
    );
    const refreshed = projectSettingsValues(
      input({
        members: changed,
        ui: { ...SETTINGS_UI, ...next },
        onCommand,
        onUi,
      }),
    );
    refreshed.memGroups
      .flatMap((g) => g.rows)
      .find((r) => r.k === "wren")!
      .confirmOk?.({} as never);
    expect(onCommand).toHaveBeenCalledWith({
      kind: "remove",
      userId: "wren",
      version: 1,
    });
  });

  it("renders promotion in gold without changing the role or refreshing the command version", () => {
    const onUi = vi.fn();
    const onCommand = vi.fn();
    const row = projectSettingsValues(input({ onUi, onCommand }))
      .memGroups.flatMap((g) => g.rows)
      .find((r) => r.k === "jonah")!;
    row.setRole?.({ target: { value: "P" } } as never);
    const values = projectSettingsValues(
      input({
        members: HARBOR.map((m) =>
          m.userId === "jonah" ? { ...m, version: 2 } : m,
        ),
        ui: { ...SETTINGS_UI, ...onUi.mock.calls[0]![0] },
        onUi,
        onCommand,
      }),
    );
    const promotion = values.memGroups
      .flatMap((g) => g.rows)
      .find((r) => r.k === "jonah")!;
    expect(promotion).toMatchObject({
      role: "E",
      confirmOn: true,
      confirmLabel: "Make Producer",
      confirmText:
        "Make Jonah Lee a Producer? They can manage project settings and members. Only the owner can delete the project.",
    });
    expect(promotion.confirmStyle).toContain(
      "background:#c49b50;color:#17120a;font:700 12px/1 Inter,sans-serif",
    );
    expect(promotion.confirmStyle).toContain("white-space:nowrap");
    expect(
      renderToStaticMarkup(createElement(LiftedVeraProjectSettings, values)),
    ).toMatch(
      /data-mem-confirm-ok="1"[^>]*background:#c49b50[^>]*white-space:nowrap/,
    );
    expect(onCommand).not.toHaveBeenCalled();
    promotion.confirmOk?.({} as never);
    expect(onCommand).toHaveBeenCalledExactlyOnceWith({
      kind: "role",
      userId: "jonah",
      version: 1,
      role: "administrator",
    });
  });

  it("requires explicit promotion and ownership transfer confirmation; hides owner mutations", () => {
    const onUi = vi.fn();
    const onCommand = vi.fn();
    const values = projectSettingsValues(input({ onUi, onCommand }));
    const editor = values.memGroups
      .flatMap((g) => g.rows)
      .find((r) => r.k === "jonah")!;
    editor.setRole?.({ target: { value: "P" } } as never);
    expect(onCommand).not.toHaveBeenCalled();
    expect(onUi.mock.calls[0]![0].confirm.command).toEqual({
      kind: "role",
      userId: "jonah",
      version: 1,
      role: "administrator",
    });
    values.ownGo?.({} as never);
    expect(onUi.mock.calls[1]![0].confirm.command).toEqual({
      kind: "transfer",
      userId: "mira",
      version: 1,
      ownerVersion: 1,
    });
    const owner = values.memGroups[0]!.rows[0]!;
    owner.setRole?.({ target: { value: "V" } } as never);
    expect(owner.ctl).toBe(false);
    expect(owner.items).toHaveLength(0);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("never opens a role confirmation or sends a command for the protected owner", () => {
    for (const selfUserId of ["alex", "mira"]) {
      const onUi = vi.fn();
      const onCommand = vi.fn();
      const owner = projectSettingsValues(
        input({ selfUserId, onUi, onCommand }),
      )
        .memGroups.flatMap((g) => g.rows)
        .find((r) => r.k === "alex")!;
      expect(owner.ctl).toBe(false);
      for (const value of ["P", "E", "R", "V"]) {
        owner.setRole?.({ target: { value } } as never);
      }
      expect(onUi).not.toHaveBeenCalled();
      expect(onCommand).not.toHaveBeenCalled();
    }
  });

  it("does not send commands for readers or duplicate submissions while busy", () => {
    const onCommand = vi.fn();
    for (const over of [{ selfUserId: "dana" }, { busy: true }]) {
      const values = projectSettingsValues(
        input({
          ...over,
          onCommand,
          ui: { ...SETTINGS_UI, invEmail: "someone@example.test" },
        }),
      );
      values.invite?.({} as never);
      expect(onCommand).not.toHaveBeenCalled();
    }
  });
});
