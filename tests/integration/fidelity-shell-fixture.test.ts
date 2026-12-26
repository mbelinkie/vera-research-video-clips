import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  fixtureIdentity,
  fixtureIdentityForSubject,
  seedShellFixture,
  seedHomeFixture,
} from "../fidelity/shell-fixture.ts";

// Independent expectations from the approved TL1104 shell r2 PPL, BASE,
// LONGP and MEM20, not derived from the implementation's constants.
const ordinary = [
  ["Alex Rivera", "alex@harborlights.org", "owner"],
  ["Dana Reyes", "dana@harborlights.org", "viewer"],
  ["Jonah Lee", "jonah@harborlights.org", "editor"],
  ["Mira Chen", "mira@harborlights.org", "administrator"],
  ["Wren Okafor", "wren@harborlights.org", "researcher"],
];
const extra = [
  ["Leah Brooks", "leah.brooks@tidewater.edu", "editor"],
  ["Sam Ortiz", "sam@harborlights.org", "editor"],
  ["Femi Adeyemi", "femi@harborlights.org", "researcher"],
  ["Hana Sato", "hana@harborlights.org", "researcher"],
  ["Ines Duarte", "ines@harborlights.org", "researcher"],
  ["Kofi Mensah", "kofi@harborlights.org", "researcher"],
  ["Lena Fischer", "lena@harborlights.org", "researcher"],
  ["Omar Haddad", "omar@harborlights.org", "researcher"],
  ["Priya Nair", "priya@harborlights.org", "researcher"],
  ["Ruth Abbott", "ruth@harborlights.org", "researcher"],
  ["Tomás Ruiz", "tomas@harborlights.org", "researcher"],
  ["Yuki Mori", "yuki@harborlights.org", "researcher"],
  ["Ada Lin", "ada.lin@citydesk.news", "viewer"],
  ["Ben Whitaker", "ben@harborlights.org", "viewer"],
  ["Carla Gómez", "carla@harborlights.org", "viewer"],
];
const large = [...ordinary, ...extra];
const long = [
  ...large.filter(([name]) => name !== "Alex Rivera" && name !== "Wren Okafor"),
  [
    "Alexandra Rivera-Montgomery Castellanos",
    "alexandra.rivera-montgomery.castellanos@harbor-lights-community-archive.org",
    "owner",
  ],
  [
    "Wilhelmina Adebayo-Rosenthal-Okafor",
    "wilhelmina.adebayo-rosenthal-okafor@harbor-lights-community-archive.org",
    "researcher",
  ],
];

it("pins known callback and refresh identities, without accepting arbitrary subjects", () => {
  for (const [code, email] of [
    ["shell-owner", "alex@harborlights.org"],
    ["shell-producer", "mira@harborlights.org"],
    ["shell-editor", "jonah@harborlights.org"],
    ["shell-researcher", "wren@harborlights.org"],
    ["shell-viewer", "dana@harborlights.org"],
    [
      "shell-long-owner",
      "alexandra.rivera-montgomery.castellanos@harbor-lights-community-archive.org",
    ],
    [
      "shell-long-researcher",
      "wilhelmina.adebayo-rosenthal-okafor@harbor-lights-community-archive.org",
    ],
    ["shell-theo", "theo.osei@harbormuseum.org"],
    ["shell-invitee", "noor.haddad@harborlights.org"],
    ["shell-no-project", "shell-no-project@example.test"],
    ["shell-home-empty", "home-empty@example.test"],
    ["shell-new", "shell-new@example.test"],
  ] as const) {
    const identity = fixtureIdentity(code);
    expect(identity).toEqual({
      subject:
        "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#fidelity-" +
        code,
      email,
    });
    expect(fixtureIdentityForSubject(identity.subject)).toEqual(identity);
  }
  expect(() => fixtureIdentity("shell-unknown")).toThrow();
  expect(() => fixtureIdentity("toString")).toThrow();
  expect(() =>
    fixtureIdentityForSubject("wrong#fidelity-shell-owner"),
  ).toThrow();
  expect(() =>
    fixtureIdentityForSubject(
      fixtureIdentity("shell-owner").subject + "-unknown",
    ),
  ).toThrow();
});

it("seeds all approved shell rosters with real invitations, roles and verified email privacy", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    // Match the fidelity host's minute-per-read clock, not a frozen clock
    // that could hide stale email observations during a large seed.
    let tick = 0;
    const now = () =>
      new Date(Date.parse("2026-12-04T15:00:00Z") + 60_000 * tick++);
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      now,
    );
    const seeded = await seedShellFixture(catalog, now, () => {}, db);
    const actor = async (code: string) => {
      const account = await catalog.findUserByVerifiedSubject(
        fixtureIdentity(code).subject,
      );
      if (!account) throw new Error("Missing fixture account: " + code);
      return { userId: account.id, externalSubject: account.externalSubject };
    };
    const owner = await actor("shell-owner");
    const longOwner = await actor("shell-long-owner");
    const mira = await actor("shell-producer");
    const theo = await actor("shell-theo");
    const noor = await actor("shell-invitee");
    expect(new Set(Object.values(seeded)).size).toBe(6);
    for (const [id, projectOwner, expected, hasPending] of [
      [seeded.shellProject, owner, ordinary, false],
      [seeded.largeProject, owner, large, false],
      [seeded.longProject, longOwner, long, false],
      [seeded.pendingProject, owner, ordinary, true],
      [seeded.longPendingProject, longOwner, long, true],
    ] as const) {
      expect(await catalog.getProject(projectOwner, id)).toMatchObject({
        name: "Harbor Lights Explainer",
        description: "A three-minute explainer on the harbor’s tide lights",
      });
      const members = await catalog.listProjectMembers(projectOwner, id);
      expect(
        members.map((m) => [m.displayName, m.verifiedEmail, m.role]).sort(),
      ).toEqual([...expected].sort());
      const invitations = await catalog.listProjectInvitations(
        projectOwner,
        id,
      );
      expect(invitations.filter((i) => i.state === "accepted")).toHaveLength(
        expected.length - 1,
      );
      const pending = invitations.filter((i) => i.state === "pending");
      expect(pending).toHaveLength(hasPending ? 1 : 0);
      if (hasPending) {
        expect(pending[0]).toMatchObject({
          projectId: id,
          inviter: { id: mira.userId },
          invitee: { id: theo.userId, handle: "theo_osei" },
          role: "researcher",
          state: "pending",
        });
      }
    }
    expect(await catalog.getProject(owner, seeded.firstProject)).toMatchObject({
      name: "Harbor Lights Explainer",
    });
    expect(
      (await catalog.listProjectMembers(owner, seeded.firstProject)).map(
        (m) => [m.displayName, m.verifiedEmail, m.role],
      ),
    ).toEqual([ordinary[0]]);
    expect(
      await catalog.listProjectInvitations(owner, seeded.firstProject),
    ).toEqual([]);

    expect(
      (await catalog.listProjectMembers(mira, seeded.shellProject))
        .map((m) => [m.displayName, m.verifiedEmail, m.role])
        .sort(),
    ).toEqual([...ordinary].sort());
    for (const code of ["shell-editor", "shell-researcher", "shell-viewer"]) {
      const roster = await catalog.listProjectMembers(
        await actor(code),
        seeded.shellProject,
      );
      expect(roster).toHaveLength(5);
      expect(roster.every((m) => !Object.hasOwn(m, "verifiedEmail"))).toBe(
        true,
      );
    }
    expect(await catalog.listProjects(await actor("shell-no-project"))).toEqual(
      [],
    );
    expect(await catalog.listProjects(theo)).toEqual([]);
    expect(await catalog.listProjects(noor)).toEqual([]);
    expect(
      await catalog.findUserByVerifiedSubject(
        fixtureIdentity("shell-new").subject,
      ),
    ).toBeUndefined();

    // The invite-sent opener uses the actual invitation command. Confirm the
    // design address resolves to Noor and only the unregistered address fails.
    const invitation = await catalog.createProjectInvitationByEmail(
      owner,
      seeded.shellProject,
      {
        email: "noor.haddad@harborlights.org",
        role: "editor",
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      },
      () => {},
    );
    expect(invitation).toMatchObject({
      role: "editor",
      state: "pending",
      invitee: { id: noor.userId, handle: "noor_haddad" },
      inviter: { id: owner.userId },
    });
    await expect(
      catalog.createProjectInvitationByEmail(
        owner,
        seeded.shellProject,
        {
          email: "jordan.pike@gmail.com",
          role: "researcher",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
        () => {},
      ),
    ).rejects.toThrow("No account is available");
    expect(
      await catalog.listProjectMembers(owner, seeded.shellProject),
    ).toHaveLength(5);
  } finally {
    await db.close();
  }
});

it.each([
  "home-few",
  "home-many",
  "home-long-name",
  "home-members-popup",
] as const)(
  "611 seeds %s using isolated real project membership and no fabricated activity",
  async (mode) => {
    const db = await createMigratedCloudTestDatabase();
    try {
      let tick = 0;
      const now = () =>
        new Date(Date.parse("2026-12-04T15:00:00Z") + 60_000 * tick++);
      const catalog = new SharedProjectCatalog(
        db,
        new MemoryTranscriptObjectStore(),
        now,
      );
      const projects = await seedHomeFixture(catalog, now, mode);
      const actor = async (code: string) => {
        const user = await catalog.findUserByVerifiedSubject(
          fixtureIdentity(code).subject,
        );
        if (!user) throw new Error("Missing fixture account: " + code);
        return { userId: user.id, externalSubject: user.externalSubject };
      };
      const owner = await actor(
        mode === "home-members-popup" ? "shell-long-owner" : "shell-owner",
      );
      const rows = await catalog.listProjects(owner);
      expect(rows).toHaveLength(mode === "home-many" ? 25 : 6);
      expect(new Set(rows.map((row) => row.id))).toEqual(
        new Set(Object.values(projects)),
      );
      expect(rows.map((row) => row.id)).toEqual([
        projects.harbor,
        projects.ferry,
        projects.tidal,
        projects.river,
        projects.light,
        projects.salt,
        ...(mode === "home-many"
          ? Array.from({ length: 19 }, (_, i) => projects["x" + i])
          : []),
      ]);
      expect(rows.map((row) => row.currentUserRole).slice(0, 6)).toEqual([
        "owner",
        "researcher",
        "owner",
        "viewer",
        "administrator",
        "owner",
      ]);
      expect(rows[0]).toMatchObject({
        name:
          mode === "home-long-name"
            ? "Harbor Lights Explainer: How One Tide Sensor Rewrote the Shoreline Flood Map (Long-form Review Cut)"
            : "Harbor Lights Explainer",
        memberCount: mode === "home-members-popup" ? 20 : 5,
      });
      expect(rows.find((r) => r.id === projects.tidal)).toMatchObject({
        name: "Tidal Survey Shorts",
        description: "Six 60-second cuts for the survey launch",
        memberCount: 3,
      });
      const roster = await catalog.listProjectMembers(owner, projects.harbor!);
      expect(
        roster.map((m) => [m.displayName, m.verifiedEmail, m.role]).sort(),
      ).toEqual([...(mode === "home-members-popup" ? long : ordinary)].sort());
      const editor = await actor("shell-editor");
      expect(
        (await catalog.listProjects(editor)).map((r) => r.id).sort(),
      ).toEqual([projects.harbor, projects.tidal].sort());
      expect(
        (await catalog.listProjectMembers(editor, projects.harbor!)).every(
          (m) => !Object.hasOwn(m, "verifiedEmail"),
        ),
      ).toBe(true);
      await expect(
        catalog.listProjectMembers(editor, projects.river!),
      ).rejects.toThrow();
      expect(
        await catalog.listProjects(await actor("shell-home-empty")),
      ).toEqual([]);
    } finally {
      await db.close();
    }
  },
);
