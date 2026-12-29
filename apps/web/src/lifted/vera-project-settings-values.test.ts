import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { LiftedVeraProjectSettings } from "./vera-project-settings.generated.tsx";
import { LiftedVeraProjectMembers } from "./vera-project-members.generated.tsx";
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
  it("renders a Discord-only member's name with truthful contact visibility", () => {
    const members = [
      ...HARBOR,
      {
        ...member("discord", "new.name", "researcher", null),
        discordUsername: "verified.discord",
      },
    ];
    const row = (selfUserId: string) =>
      projectSettingsValues(input({ members, selfUserId }))
        .memGroups.flatMap((g) => g.rows)
        .find((r) => r.k === "discord");
    expect(row("alex")).toMatchObject({
      n: "new.name",
      e: "verified.discord on Discord",
      roleAria: "Role for new.name",
    });
    expect(row("wren")).toMatchObject({ n: "new.name", e: "" });
  });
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

  it("renders actual invite status and conflict text rather than design fixture claims", () => {
    const status = "Invitation created. Access begins only after acceptance.";
    const failure = "This membership changed in another session.";
    const render = (over: Partial<ProjectSettingsInput>) =>
      renderToStaticMarkup(
        createElement(
          LiftedVeraProjectSettings,
          projectSettingsValues(input(over)),
        ),
      );
    expect(render({ status })).toMatch(
      /role="status" data-mem-status="1"[^>]*><span class="sc-interp">Invitation created\. Access begins only after acceptance\.<\/span>/,
    );
    expect(render({ failure })).toMatch(
      /role="alert" id="mem-conflict" data-mem-conflict="1"[^>]*><span class="sc-interp">This membership changed in another session\.<\/span>/,
    );
    expect(render({ busy: true, status })).not.toContain(status);
    expect(render({ busy: true, status })).toContain("Saving…");
    expect(render({})).not.toContain('data-mem-conflict="1"');
  });

  it("associates the r7 role conflict only with the affected selector", () => {
    const render = (over: Partial<ProjectSettingsInput>) =>
      renderToStaticMarkup(
        createElement(
          LiftedVeraProjectMembers,
          projectSettingsValues(input(over)),
        ),
      );
    const failure = "Jonah’s role changed in another session.";
    const conflict = render({ failure, failureRoleUserId: "jonah" });
    expect(conflict).toMatch(/role="alert" id="mem-conflict"/);
    expect(conflict).toMatch(
      /<select data-mem-role="jonah"[^>]*aria-describedby="mem-conflict"/,
    );
    expect(conflict.match(/aria-describedby="mem-conflict"/g)).toHaveLength(1);
    for (const over of [
      { failure },
      { failureRoleUserId: "jonah" },
      { failure, failureRoleUserId: "alex" },
      { failure, failureRoleUserId: "jonah", selfUserId: "wren" },
    ]) {
      expect(render(over)).not.toContain('aria-describedby="mem-conflict"');
    }
  });

  it.each([
    ["alex", false, "Turn on"],
    ["alex", true, "Turn off"],
    ["mira", true, "Turn off"],
  ] as const)(
    "labels the Open to join confirmation for %s (currently open: %s)",
    (selfUserId, openToJoin, label) => {
      const onUi = vi.fn();
      const start = input({ selfUserId, openToJoin, onUi, projectVersion: 1 });
      projectSettingsValues(start).otjToggle?.({} as never);
      const markup = renderToStaticMarkup(
        createElement(
          LiftedVeraProjectMembers,
          projectSettingsValues({
            ...start,
            ui: { ...start.ui, ...onUi.mock.calls[0]?.[0] },
          }),
        ),
      );
      const confirmButton = markup.match(
        /data-otj-ok="1"[^>]*>(.*?)<\/button>/,
      )?.[1];
      expect(confirmButton).toContain(label);
    },
  );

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
      // Rows show the viewer's local day. 09:00 UTC is 18 Dec in every zone tested.
      expiresAt: "2026-12-25T09:00:00.000Z",
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:00:00.000Z",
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
      e: "Invited by Mira Chen · 18 Dec",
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

  it("#836 names a pending invitation by the typed email, never an internal code", () => {
    const row = (over: object) =>
      projectSettingsValues(
        input({
          invitations: [
            {
              id: "inv-theo",
              projectId: "harbor",
              projectName: "Harbor Lights Explainer",
              invitee: { id: "theo", handle: "user_0cb518aabbccddeeff00" },
              inviter: { id: "mira", handle: "mira" },
              role: "researcher",
              state: "pending",
              version: 2,
              // Rows show the viewer's local day. 09:00 UTC is 18 Dec in every zone tested.
              expiresAt: "2026-12-25T09:00:00.000Z",
              createdAt: "2026-12-18T09:00:00.000Z",
              updatedAt: "2026-12-18T09:00:00.000Z",
              ...over,
            },
          ],
        }),
      )
        .memGroups.flatMap((g) => g.rows)
        .find((r) => r.pending);
    expect(row({ invitedEmail: "theo@example.com" })).toMatchObject({
      n: "theo@example.com",
      e: "Invited by Mira Chen · 18 Dec",
      i: "TH",
      withdrawAria: "Withdraw the invitation to theo@example.com",
    });
    expect(row({})).toMatchObject({ n: "Email unavailable" });
    // Someone who has since left the project: a chosen handle, never a code.
    expect(row({ inviter: { id: "gone", handle: "kofi" } })).toMatchObject({
      e: "Invited by @kofi · 18 Dec",
    });
    expect(
      row({ inviter: { id: "gone", handle: "user_0cb518aabbccddeeff00" } }),
    ).toMatchObject({ e: "Invited by a Producer · 18 Dec" });
    expect(row({ invitedEmail: "noor.haddad@harborlights.org" })).toMatchObject(
      {
        i: "NO",
        n: "noor.haddad@harborlights.org",
      },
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

  it("keeps Members Find clearable across a 13-to-12 roster refresh", () => {
    const members = [
      member("alex", "Alex Rivera", "owner"),
      ...Array.from({ length: 12 }, (_, i) =>
        member("r" + i, "Reader " + String(i).padStart(2, "0"), "researcher"),
      ),
    ];
    const remaining = members.filter((m) => m.userId !== "r11");
    expect(members).toHaveLength(13);
    expect(remaining).toHaveLength(12);
    const onUi = vi.fn();
    const onCommand = vi.fn();
    const ui = { ...SETTINGS_UI, memQ: "reader 11" };
    const rows = (v: ReturnType<typeof projectSettingsValues>) =>
      v.memGroups.flatMap((g) => g.rows);
    const render = (v: ReturnType<typeof projectSettingsValues>) =>
      renderToStaticMarkup(createElement(LiftedVeraProjectSettings, v));

    const initial = projectSettingsValues(input({ members, ui }));
    expect(initial.showFind).toBe(true);
    expect(initial.memNoMatch).toBe(false);
    expect(rows(initial).map((r) => r.k)).toEqual(["r11"]);

    const refreshed = projectSettingsValues(
      input({ members: remaining, ui, onUi, onCommand }),
    );
    expect(refreshed.memQ).toBe(ui.memQ);
    expect(refreshed.memNoMatch).toBe(true);
    expect(refreshed.memGroups).toEqual([]);
    expect(refreshed.showFind).toBe(true);
    expect(render(refreshed)).toMatch(
      /<input[^>]*data-mem-find="1"[^>]*value="reader 11"/,
    );
    expect(render(refreshed)).toContain("No member matches");

    refreshed.setMemQ?.({ target: { value: "" } } as never);
    expect(onUi).toHaveBeenCalledExactlyOnceWith({ memQ: "" });
    const clearedUi = { ...ui, ...onUi.mock.calls[0]![0] };
    const cleared = projectSettingsValues(
      input({ members: remaining, ui: clearedUi, onUi, onCommand }),
    );
    expect(cleared.memQ).toBe("");
    expect(cleared.showFind).toBe(false);
    expect(cleared.memNoMatch).toBe(false);
    expect(render(cleared)).not.toContain('data-mem-find="1"');
    expect(render(cleared)).not.toContain("No member matches");
    expect(rows(cleared).some((r) => r.k === "alex")).toBe(true);
    const group = cleared.memGroups.find((g) => g.k === "R")!;
    expect(group.rows).toHaveLength(6);
    expect(group.hasMore).toBe(true);
    expect(group.moreLabel).toBe("Show all 11 Researchers");
    group.more?.({} as never);
    expect(onUi).toHaveBeenLastCalledWith({ more: { R: true } });
    const expanded = projectSettingsValues(
      input({
        members: remaining,
        ui: { ...clearedUi, ...onUi.mock.calls[1]![0] },
      }),
    );
    expect(
      rows(expanded)
        .map((r) => r.k)
        .sort(),
    ).toEqual(remaining.map((m) => m.userId).sort());
    expect(onCommand).not.toHaveBeenCalled();

    expect(projectSettingsValues(input({ members: remaining })).showFind).toBe(
      false,
    );
    expect(projectSettingsValues(input({ members })).showFind).toBe(true);
    const survivingMatch = projectSettingsValues(
      input({ members: remaining, ui: { ...SETTINGS_UI, memQ: "reader 10" } }),
    );
    expect(survivingMatch.showFind).toBe(true);
    expect(survivingMatch.memNoMatch).toBe(false);
    expect(rows(survivingMatch).map((r) => r.k)).toEqual(["r10"]);
    const whitespace = projectSettingsValues(
      input({ members: remaining, ui: { ...SETTINGS_UI, memQ: "  " } }),
    );
    expect(whitespace.showFind).toBe(true);
    expect(whitespace.memNoMatch).toBe(false);
    expect(rows(whitespace).map((r) => r.k)).toEqual(
      rows(cleared).map((r) => r.k),
    );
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
  it.each([false, true])(
    "explains removal consequences when Open to join is %s",
    (openToJoin) => {
      const onUi = vi.fn();
      const onCommand = vi.fn();
      const row = projectSettingsValues(input({ openToJoin, onUi, onCommand }))
        .memGroups.flatMap((group) => group.rows)
        .find((r) => r.k === "wren")!;
      row.items[0]!.go?.({} as never);
      expect(onUi.mock.calls[0]![0].confirm).toMatchObject({
        command: { kind: "remove", userId: "wren", version: 1 },
        text:
          "Remove Wren Ortiz from this project? They lose access at once. Their work in the project stays." +
          (openToJoin
            ? " Open to join won’t let them back in. They’d need a new invitation."
            : ""),
        label: "Remove",
      });
      expect(onCommand).not.toHaveBeenCalled();
    },
  );

  it("names the project and actual Researcher capabilities before opening it", () => {
    const onUi = vi.fn();
    const onCommand = vi.fn();
    projectSettingsValues(
      input({ projectVersion: 7, onUi, onCommand }),
    ).otjToggle?.({} as never);
    expect(onUi.mock.calls[0]![0].confirm).toMatchObject({
      command: { kind: "visibility", version: 7, open: true },
      text: "Turn on Open to join? Anyone with a VERA account will be able to join Harbor Lights Explainer as a Researcher. Researchers can read and write Research items.",
    });
    expect(onCommand).not.toHaveBeenCalled();
  });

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
        "Make Jonah Lee a Producer? Producers have full control, including settings and members. Only the owner can delete the project.",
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
    expect(onUi.mock.calls[1]![0].confirm.text).toBe(
      "Make Mira Chen the owner of Harbor Lights Explainer? You stay a Producer. Only the owner can delete the project, hand ownership on, or turn on Open to join.",
    );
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

describe("#606 Members role views", () => {
  it.each(["jonah", "wren", "dana"])(
    "keeps %s roster contact details, menus and stale confirmations private",
    (selfUserId) => {
      const onCommand = vi.fn();
      const v = projectSettingsValues(
        input({
          selfUserId,
          onCommand,
          ui: {
            ...SETTINGS_UI,
            menu: selfUserId,
            confirm: {
              command: { kind: "remove", userId: selfUserId, version: 1 },
              text: "Leave project?",
              label: "Leave",
            },
          },
        }),
      );
      const rows = v.memGroups.flatMap((g) => g.rows);
      expect(rows).toHaveLength(5);
      expect(rows.find((row) => row.k === selfUserId)?.n).toMatch(/\(you\)$/);
      expect(v.canManage).toBe(false);
      expect(v.ownCan).toBe(false);
      expect(v.otjRO).toBe(true);
      for (const row of rows) {
        expect(row).toMatchObject({
          e: "",
          plain: true,
          ctl: false,
          hasMenu: false,
          menuOpen: false,
          confirmOn: false,
          withdrawOn: false,
        });
        expect(row.items).toEqual([]);
        row.setRole?.({ target: { value: "P" } } as never);
        row.confirmOk?.({} as never);
      }
      v.invite?.({} as never);
      expect(onCommand).not.toHaveBeenCalled();
      const searched = projectSettingsValues(
        input({
          selfUserId,
          ui: { ...SETTINGS_UI, memQ: "alex@example.test" },
        }),
      );
      expect(searched.memNoMatch).toBe(true);
      expect(searched.memGroups).toEqual([]);
    },
  );

  it.each(["alex", "mira"])(
    "retains the real no-account invite error and entered address for %s",
    (selfUserId) => {
      const onCommand = vi.fn();
      const onUi = vi.fn();
      const error =
        "There’s no VERA account for unknown@example.test, so no invitation was sent. Only Alex Rivera can create VERA accounts. Ask Alex Rivera, then invite again.";
      const v = projectSettingsValues(
        input({
          selfUserId,
          onUi,
          onCommand,
          inviteError: error,
          ui: {
            ...SETTINGS_UI,
            invEmail: "unknown@example.test",
            invRole: "R",
          },
        }),
      );
      expect(v.canManage).toBe(true);
      expect(v.invErrOn).toBe(true);
      expect(v.invErrText).toBe(error);
      expect(v.invInvalid).toBe("true");
      expect(v.invDesc).toBe("inv-err");
      expect(v.invEmail).toBe("unknown@example.test");
      expect(v.invRole).toBe("R");
      expect(v.memStatusOn).toBe(false);
      expect(v.memGroups.flatMap((g) => g.rows)).toHaveLength(5);
      expect(
        v.memGroups.flatMap((g) => g.rows).some((row) => row.pending),
      ).toBe(false);
      expect(onUi).not.toHaveBeenCalled();
      expect(onCommand).not.toHaveBeenCalled();
    },
  );

  it.each(["demote", "leave"] as const)(
    "confirms Producer self-%s with the originally captured version and never sends while busy or after losing permission",
    (operation) => {
      const onUi = vi.fn();
      const onCommand = vi.fn();
      const rowFor = (v: ReturnType<typeof projectSettingsValues>) =>
        v.memGroups.flatMap((g) => g.rows).find((r) => r.k === "mira")!;
      const initial = projectSettingsValues(
        input({ selfUserId: "mira", onUi, onCommand }),
      );
      const self = rowFor(initial);
      expect(self.role).toBe("P");
      if (operation === "demote") {
        self.setRole?.({ target: { value: "E" } } as never);
      } else {
        expect(self.items.map((item) => item.k)).toEqual(["leave"]);
        self.items[0]!.go?.({} as never);
      }
      expect(onCommand).not.toHaveBeenCalled();
      const update = onUi.mock.calls[0]![0];
      const command =
        operation === "demote"
          ? { kind: "role", userId: "mira", version: 1, role: "editor" }
          : { kind: "remove", userId: "mira", version: 1 };
      expect(update.confirm.command).toEqual(command);
      const ui = { ...SETTINGS_UI, ...update };
      const members = HARBOR.map((m) =>
        m.userId === "mira" ? { ...m, version: 2 } : m,
      );
      const refreshed = projectSettingsValues(
        input({ selfUserId: "mira", members, ui, onUi, onCommand }),
      );
      const confirm = rowFor(refreshed);
      expect(confirm.confirmOn).toBe(true);
      expect(confirm.role).toBe("P");
      expect(confirm.confirmLabel).toBe(
        operation === "demote" ? "Change my role" : "Leave project",
      );
      expect(confirm.confirmStyle).toBe(
        operation === "demote"
          ? "height:28px;padding:0 10px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap"
          : "height:28px;padding:0 10px;border:1px solid #c98a8a;border-radius:6px;background:#2a1a1c;color:#f6d4d4;font:600 12px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
      );
      if (operation === "demote") {
        expect(confirm.confirmText).toContain(
          "Change your own role to Editor?",
        );
        expect(confirm.confirmText).toContain("manage members");
        expect(confirm.confirmText).toContain(
          "Another Producer would have to restore your role.",
        );
      } else {
        expect(confirm.confirmText).toContain(
          "A Producer would have to add you again.",
        );
      }
      confirm.confirmCancel?.({} as never);
      expect(onUi).toHaveBeenLastCalledWith({ confirm: undefined });
      expect(onCommand).not.toHaveBeenCalled();
      const busy = projectSettingsValues(
        input({ selfUserId: "mira", members, ui, onUi, onCommand, busy: true }),
      );
      rowFor(busy).confirmOk?.({} as never);
      const demoted = members.map((m): SettingsMember =>
        m.userId === "mira" ? { ...m, role: "editor" } : m,
      );
      const revoked = projectSettingsValues(
        input({ selfUserId: "mira", members: demoted, ui, onUi, onCommand }),
      );
      expect(rowFor(revoked).confirmOn).toBe(false);
      rowFor(revoked).confirmOk?.({} as never);
      expect(onCommand).not.toHaveBeenCalled();
      confirm.confirmOk?.({} as never);
      expect(onCommand).toHaveBeenCalledExactlyOnceWith(command);
      expect(onUi).toHaveBeenLastCalledWith({ confirm: undefined });
    },
  );
});

// #632: pin the actual lifted Members markup as well as the values. The
// fidelity captures use synthetic registered accounts and never accept a
// confirmation or fabricate an invitation to get a screenshot.
describe("#632 Members target presentation contracts", () => {
  const render = (values: ReturnType<typeof projectSettingsValues>) =>
    renderToStaticMarkup(createElement(LiftedVeraProjectSettings, values));

  it("renders Saltmarsh's first invite without fictional members or enabled ownership transfer", () => {
    const onCommand = vi.fn();
    const onUi = vi.fn();
    const values = projectSettingsValues(
      input({
        projectName: "Saltmarsh Restoration Pitch",
        members: [
          member("alex", "Alex Rivera", "owner", "alex@harborlights.org"),
        ],
        invitations: [],
        onCommand,
        onUi,
      }),
    );
    expect(
      values.memGroups.map(({ title, rows }) => [
        title,
        rows.map((row) => row.k),
      ]),
    ).toEqual([["Producers · 1", ["alex"]]]);
    expect(values.memGroups[0]!.rows[0]).toMatchObject({
      n: "Alex Rivera (you)",
      e: "alex@harborlights.org",
      ctl: false,
      hasMenu: false,
      pending: false,
    });
    expect(values.invEmail).toBe("");
    expect(values.invRole).toBe("R");
    const markup = render(values);
    expect(markup).toContain("Saltmarsh Restoration Pitch");
    expect(markup).toContain("Only you so far. Invite someone by email.");
    expect(markup).toContain('aria-label="Producers · 1"');
    expect(markup.match(/data-mem-row="[^"]+"/g)).toEqual([
      'data-mem-row="alex"',
    ]);
    expect(markup).toContain("Alex Rivera (you)");
    expect(markup).toContain("alex@harborlights.org");
    expect(markup).toContain("They show here as pending until they accept.");
    expect(markup).toMatch(
      /<input[^>]*data-invite-email="1"[^>]*aria-invalid="false"[^>]*value=""/,
    );
    expect(markup).toContain(
      '<option value="R" selected="">Researcher</option>',
    );
    expect(markup).toMatch(
      /<button[^>]*data-invite-go="1"[^>]*>Invite<\/button>/,
    );
    expect(markup).toMatch(/<select[^>]*data-own-pick="1"[^>]*disabled=""/);
    expect(markup).toMatch(/<button[^>]*data-own-go="1"[^>]*disabled=""/);
    expect(markup).toContain("No other Producers");
    expect(markup).not.toMatch(
      /data-mem-role=|data-mem-confirm=|data-mem-status=|id="inv-err"|Invitation pending|They get an email/,
    );
    expect(onCommand).not.toHaveBeenCalled();
    expect(onUi).not.toHaveBeenCalled();
  });

  it.each(["alex", "mira"])(
    "renders the actual no-account alert for %s and clears its field association on recovery",
    (selfUserId) => {
      const onCommand = vi.fn();
      const onUi = vi.fn();
      const address = "jordan.pike@gmail.com";
      const error =
        "There’s no VERA account for jordan.pike@gmail.com, so no invitation was sent. Only Alex Rivera can create VERA accounts. Ask Alex Rivera, then invite again.";
      const initial = input({
        selfUserId,
        onCommand,
        onUi,
        ui: { ...SETTINGS_UI, invEmail: address },
        inviteError: error,
      });
      const values = projectSettingsValues(initial);
      const markup = render(values);
      expect(markup).toMatch(
        /<input[^>]*data-invite-email="1"[^>]*aria-invalid="true"[^>]*aria-describedby="inv-err"[^>]*value="jordan\.pike@gmail\.com"/,
      );
      expect(markup.match(/id="inv-err"/g)).toHaveLength(1);
      expect(markup).toMatch(
        /<span id="inv-err" role="alert"[^>]*><span class="sc-interp">There’s no VERA account for jordan\.pike@gmail\.com, so no invitation was sent\. Only Alex Rivera can create VERA accounts\. Ask Alex Rivera, then invite again\.<\/span><\/span>/,
      );
      expect(markup).toContain(
        '<option value="R" selected="">Researcher</option>',
      );
      expect(
        values.memGroups.flatMap((group) => group.rows).map((row) => row.k),
      ).toEqual(["alex", "mira", "jonah", "wren", "dana"]);
      expect(markup).not.toMatch(
        /Invitation pending|Invitation created|data-mem-status=|data-mem-conflict=/,
      );
      expect(onCommand).not.toHaveBeenCalled();
      expect(onUi).not.toHaveBeenCalled();
      const recovered = render(
        projectSettingsValues({ ...initial, inviteError: undefined }),
      );
      expect(recovered).not.toMatch(/id="inv-err"|aria-describedby="inv-err"/);
      expect(recovered).toMatch(
        /<input[^>]*data-invite-email="1"[^>]*aria-invalid="false"[^>]*value="jordan\.pike@gmail\.com"/,
      );
    },
  );

  it.each(["demote", "leave"] as const)(
    "renders only Mira's self-%s confirmation with the current truthful warning and explicit actions",
    (operation) => {
      const onUi = vi.fn();
      const onCommand = vi.fn();
      const original = input({ selfUserId: "mira", onUi, onCommand });
      const values = projectSettingsValues(original);
      const self = values.memGroups
        .flatMap((group) => group.rows)
        .find((row) => row.k === "mira")!;
      expect(render(values)).not.toContain("data-mem-confirm=");
      if (operation === "demote")
        self.setRole?.({ target: { value: "E" } } as never);
      else self.items.find((item) => item.k === "leave")!.go?.({} as never);
      expect(onCommand).not.toHaveBeenCalled();
      const ui = { ...SETTINGS_UI, ...onUi.mock.calls[0]![0] };
      const confirming = projectSettingsValues({ ...original, ui });
      const row = confirming.memGroups
        .flatMap((group) => group.rows)
        .find((r) => r.k === "mira")!;
      const warning =
        operation === "demote"
          ? "Change your own role to Editor? You’ll no longer be able to manage members or change Producer-only settings. Another Producer would have to restore your role."
          : "Leave this project? You lose access at once. A Producer would have to add you again.";
      const label = operation === "demote" ? "Change my role" : "Leave project";
      expect(row.confirmText).toBe(warning);
      const markup = render(confirming);
      expect(markup.match(/data-mem-confirm="[^"]+"/g)).toEqual([
        'data-mem-confirm="mira"',
      ]);
      expect(markup).toContain(
        'role="group" aria-label="Confirm" data-mem-confirm="mira"',
      );
      expect(markup).toContain(warning);
      expect(markup).toMatch(
        new RegExp(
          `<button[^>]*data-mem-confirm-ok="1"[^>]*><span class="sc-interp">${label}</span></button>`,
        ),
      );
      expect(markup).toMatch(
        /<button[^>]*data-mem-confirm-cancel="1"[^>]*>Cancel<\/button>/,
      );
      expect(markup).toMatch(
        /<select data-mem-role="mira"[^>]*><option value="P" selected="">Producer<\/option>/,
      );
      expect(onCommand).not.toHaveBeenCalled();
      row.confirmCancel?.({} as never);
      expect(onUi).toHaveBeenLastCalledWith({ confirm: undefined });
      expect(onCommand).not.toHaveBeenCalled();
      expect(
        render(
          projectSettingsValues({
            ...original,
            ui: { ...ui, confirm: undefined },
          }),
        ),
      ).not.toContain("data-mem-confirm=");
    },
  );
});

it("973 Administrator manages real members and transfers the actual owner's membership", () => {
  for (const selfUserId of ["nonmember", "dana"]) {
    const onUi = vi.fn();
    const v = projectSettingsValues(
      input({ selfUserId, veraAdministrator: true, onUi }),
    );
    expect(v.youRole).toBe("Administrator");
    expect(v.canManage).toBe(true);
    expect(v.ownCan).toBe(true);
    expect(
      v.memGroups
        .flatMap((g) => g.rows)
        .map((r) => r.k)
        .sort(),
    ).toEqual(HARBOR.map((m) => m.userId).sort());
    v.ownGo?.({} as never);
    expect(onUi).toHaveBeenCalledWith(
      expect.objectContaining({
        confirm: expect.objectContaining({
          command: expect.objectContaining({
            kind: "transfer",
            userId: "mira",
            ownerVersion: 1,
          }),
          text: expect.stringContaining("Alex Rivera stays a Producer"),
        }),
      }),
    );
  }
  const archived = projectSettingsValues(
    input({ selfUserId: "nonmember", veraAdministrator: true, readOnly: true }),
  );
  expect(archived.canManage).toBe(false);
  expect(archived.ownCan).toBe(false);
});

it("keeps Administrator visibility controls within the shared-project rule", () => {
  const onUi = vi.fn();
  const base = {
    selfUserId: "nonmember",
    veraAdministrator: true,
    onUi,
    projectVersion: 1,
  };
  const personal = projectSettingsValues(
    input({ ...base, projectKind: "personal" }),
  );
  expect(personal.otjRO).toBe(true);
  expect(personal.otjText).toBe("Only shared projects can be open to join.");
  personal.otjToggle?.({} as never);
  expect(onUi).not.toHaveBeenCalled();
  const shared = projectSettingsValues(
    input({ ...base, projectKind: "shared" }),
  );
  expect(shared.otjRO).toBe(false);
  shared.otjToggle?.({} as never);
  expect(onUi).toHaveBeenCalledWith(
    expect.objectContaining({
      confirm: expect.objectContaining({
        command: expect.objectContaining({ kind: "visibility" }),
      }),
    }),
  );
});
