import type { OwnHomeState } from "@research-video/contracts";
import { expect, test, vi } from "vitest";
import {
  homeOpeningMode,
  homeAuthoringGate,
  veraHomeValues,
  type HomeProject,
  type HomeRoster,
} from "./vera-home-values.ts";

const projects: HomeProject[] = [
  {
    id: "view",
    name: "Zebra",
    description: "Read only",
    currentUserRole: "viewer",
    memberCount: 2,
    updatedAt: "2026-12-18T00:00:00Z",
  },
  {
    id: "own",
    name: "Alpha",
    description: "My documentary",
    currentUserRole: "owner",
    memberCount: 3,
    updatedAt: "2026-12-17T00:00:00Z",
  },
];
function input(overrides: Partial<Parameters<typeof veraHomeValues>[0]> = {}) {
  return {
    projects,
    status: "ready" as const,
    compact: false,
    query: "",
    sort: "updated" as const,
    tooltip: null,
    onOpen: vi.fn(),
    onQuery: vi.fn(),
    onSort: vi.fn(),
    onTooltip: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
}

const modeScope = { generation: 3, projects };
function confirmedMode(
  lastMode: "research" | "authoring" | null,
  authoringGated = false,
) {
  const own: OwnHomeState = {
    authoringGated,
    ownProjectNames: [],
    projects: [
      {
        projectId: "own",
        lastMode,
        opensIn: lastMode ?? "research",
        researchUpdated: false,
        researchLastChange: null,
        authoringUpdated: authoringGated ? null : false,
      },
    ],
  };
  return { ...modeScope, own };
}

test("1244 resolves only authoritative member modes, including null and gated Authoring", () => {
  const member = projects[1]!;
  expect(homeOpeningMode(member, modeScope)).toEqual({ status: "pending" });
  for (const [saved, gated, mode] of [
    [null, false, "research"],
    ["research", false, "research"],
    ["authoring", false, "authoring"],
    ["authoring", true, "research"],
  ] as const) {
    expect(
      homeOpeningMode(member, modeScope, confirmedMode(saved, gated)),
    ).toEqual({ status: "ready", mode });
  }
});

test("1244 never treats a missing member or failed mode read as default Research", () => {
  const missing = projects[0]!;
  const confirmed = confirmedMode("authoring");
  expect(homeOpeningMode(missing, modeScope, confirmed, modeScope)).toEqual({
    status: "unavailable",
  });
  expect(
    homeOpeningMode(projects[1]!, modeScope, undefined, modeScope),
  ).toEqual({ status: "unavailable" });
  // An optional same-list refresh or failure need not discard an already
  // confirmed destination for an unchanged Home visit.
  expect(
    homeOpeningMode(projects[1]!, modeScope, confirmed, modeScope),
  ).toEqual({ status: "ready", mode: "authoring" });
});

test("1244 rejects old account and replaced-list replies, even for the same restored ID", () => {
  const member = projects[1]!;
  const old = confirmedMode("research");
  expect(homeAuthoringGate(modeScope, old)).toBe(false);
  expect(homeAuthoringGate(modeScope, confirmedMode("authoring", true))).toBe(
    true,
  );
  const restored = { ...modeScope, projects: [...projects] };
  const switched = { ...modeScope, generation: modeScope.generation + 1 };
  for (const current of [restored, switched]) {
    expect(homeAuthoringGate(current, old)).toBeUndefined();
    expect(homeOpeningMode(member, current, old, old)).toEqual({
      status: "pending",
    });
    expect(homeOpeningMode(member, current, old, current)).toEqual({
      status: "unavailable",
    });
    expect(
      homeOpeningMode(
        member,
        current,
        { ...confirmedMode("authoring"), ...current },
        current,
      ),
    ).toEqual({ status: "ready", mode: "authoring" });
  }
  expect(
    homeOpeningMode(member, { ...modeScope, projects: [projects[0]!] }, old),
  ).toEqual({ status: "unavailable" });
  expect(
    homeOpeningMode({ ...member, state: "archived" }, modeScope, old),
  ).toEqual({ status: "unavailable" });
});

test("1244 preserves explicit nonmember administrator Research access, not member admin fallback", () => {
  const member = projects[1]!;
  const admin = { ...member, administratorAccess: { membershipRole: null } };
  const memberAdmin = {
    ...member,
    administratorAccess: { membershipRole: "owner" as const },
  };
  expect(homeOpeningMode(admin, modeScope)).toEqual({
    status: "ready",
    mode: "research",
  });
  expect(homeOpeningMode(admin, modeScope, confirmedMode("authoring"))).toEqual(
    { status: "ready", mode: "research" },
  );
  expect(homeOpeningMode(memberAdmin, modeScope)).toEqual({
    status: "pending",
  });
  expect(
    homeOpeningMode(memberAdmin, modeScope, confirmedMode("authoring")),
  ).toEqual({ status: "ready", mode: "authoring" });
});

test("611 lists Viewer and owner using verified metadata; no invented activity or roster", () => {
  const params = input();
  const values = veraHomeValues(params);
  expect(values.homeList).toBe(true);
  expect(values.rows.map((row) => row.id)).toEqual(["own", "view"]);
  expect(values.rows[1]).toMatchObject({
    role: "Viewer",
    owner: false,
    rNew: false,
    rWho: "Last update unavailable",
    aNA: false,
    aSeen: true,
    aWho: "Last update unavailable",
    aLine: "Last update unavailable",
    writers: [],
    readers: "2 members · Roster unavailable",
  });
  expect(values.rows[0]).toMatchObject({
    role: "Producer",
    owner: true,
    opensLabel: "Opens in Research",
  });
  const event = { preventDefault: vi.fn() } as unknown as Parameters<
    NonNullable<(typeof values.rows)[0]["open"]>
  >[0];
  values.rows[1]!.open!(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(params.onOpen).toHaveBeenCalledExactlyOnceWith("view");
});

test("611 filters case-insensitively by name and description and supports sorting by name", () => {
  expect(
    veraHomeValues(input({ query: " DOCUMENTARY " })).rows.map((row) => row.id),
  ).toEqual(["own"]);
  expect(
    veraHomeValues(input({ sort: "name" })).rows.map((row) => row.id),
  ).toEqual(["own", "view"]);
  expect(veraHomeValues(input({ query: "missing" })).noMatch).toBe(true);
  expect(veraHomeValues(input()).showTools).toBe(false);
  expect(
    veraHomeValues(
      input({
        projects: Array.from({ length: 8 }, (_, i) => ({
          ...projects[0]!,
          id: String(i),
        })),
      }),
    ).showTools,
  ).toBe(true);
});

test("1103 sorts by visible activity, falls back to Research, and puts missing times last", () => {
  const [zebra, alpha] = projects as [HomeProject, HomeProject];
  const noActivity = { ...zebra, id: "blank", name: "Aardvark" };
  const alsoNoActivity = { ...noActivity, id: "also-blank" };
  const unavailable = { ...alpha, id: "unavailable", name: "Unreported" };
  const change = (day: number) => ({
    who: "you" as const,
    at: `2026-12-${day}T12:00:00Z`,
  });
  const own: OwnHomeState = {
    authoringGated: false,
    ownProjectNames: [],
    projects: [
      {
        projectId: alpha.id,
        lastMode: null,
        opensIn: "research",
        researchUpdated: false,
        researchLastChange: change(10),
        authoringUpdated: true,
        authoringLastChange: change(16),
      },
      {
        projectId: zebra.id,
        lastMode: null,
        opensIn: "research",
        researchUpdated: false,
        researchLastChange: change(15),
        authoringUpdated: false,
        authoringLastChange: change(12),
      },
      {
        projectId: unavailable.id,
        lastMode: null,
        opensIn: "research",
        researchUpdated: false,
        researchLastChange: change(14),
        authoringUpdated: null,
      },
    ],
  };
  const order = (activity: OwnHomeState, sortActivity?: OwnHomeState) =>
    veraHomeValues(
      input({
        projects: [zebra, noActivity, unavailable, alsoNoActivity, alpha],
        own: activity,
        ...(sortActivity ? { sortActivity } : {}),
      }),
    ).rows.map((row) => row.id);
  expect(order(own)).toEqual([
    "own",
    "view",
    "unavailable",
    "also-blank",
    "blank",
  ]);
  expect(order({ ...own, authoringGated: true }, own)).toEqual([
    "view",
    "unavailable",
    "own",
    "also-blank",
    "blank",
  ]);
});

test("611 hides cached rows in loading, failed and offline states; only ready empty shows first-project card", () => {
  for (const status of ["loading", "failed", "offline"] as const) {
    const values = veraHomeValues(input({ status }));
    expect(values.rows).toEqual([]);
    expect(values.homeList).toBe(false);
    expect(values.homeEmpty).toBe(false);
    expect(values.homeFailed).toBe(status === "failed");
    expect(values.homeOffline).toBe(status === "offline");
  }
  expect(veraHomeValues(input({ projects: [] })).homeEmpty).toBe(true);
});

test("611 uses a scoped roster for writers-first display and never infers roles from count", () => {
  const rosters = new Map<string, HomeRoster>([
    [
      "own",
      {
        status: "ready",
        members: [
          { userId: "3", displayName: "Zoe Viewer", role: "viewer" },
          { userId: "2", displayName: "Ed Editor", role: "editor" },
          { userId: "1", displayName: "Alice Owner", role: "owner" },
        ],
      },
    ],
  ]);
  const wide = veraHomeValues(
    input({ rosters, tooltip: "own", userId: "1" }),
  ).rows.find((row) => row.id === "own")!;
  expect(wide.writers).toEqual([{ i: "AO" }, { i: "EE" }]);
  expect(wide.readers).toBe("+1 · 1 Viewer");
  expect(wide.tipGroups).toEqual([
    { k: "Producers · 1", names: "Alice Owner (owner) (you)" },
    { k: "Editors · 1", names: "Ed Editor" },
    { k: "Viewers · 1", names: "Zoe Viewer" },
  ]);
  expect(wide.tipId).toBe("memtip-own");
  expect(
    veraHomeValues(input({ rosters, compact: true })).rows.find(
      (row) => row.id === "own",
    )!.readers,
  ).toBe("+1");
  expect(
    veraHomeValues(input({ rosters })).rows.find((row) => row.id === "view")!
      .writers,
  ).toEqual([]);
});

test("980 retains the release marker and menu slot without changing open order", () => {
  const release = {
    markId: "m",
    revision: 1,
    markedBy: "owner",
    markedAt: "2026-12-25T09:00:00Z",
  };
  const menu = vi.fn(() => "row menu");
  const values = veraHomeValues(
    input({
      projects: [
        { ...projects[0]!, release, releaseRevision: 1 },
        projects[1]!,
      ],
      renderMenu: menu,
    }),
  );
  expect(values.rows.map((r) => r.id)).toEqual(["own", "view"]);
  expect(values.rows[1]).toMatchObject({
    released: true,
    releaseLabel: "Released December 25, 2026",
    menu: "row menu",
  });
  expect(values.rows[0]?.released).toBe(false);
  expect(menu).toHaveBeenCalledTimes(2);
});

test("306 opens each row in the person's own last mode, shows what is new, and closes Authoring to a gated person", () => {
  const own = (authoringGated: boolean) => ({
    authoringGated,
    ownProjectNames: [],
    projects: [
      {
        projectId: "own",
        lastMode: "authoring" as const,
        opensIn: authoringGated
          ? ("research" as const)
          : ("authoring" as const),
        researchUpdated: true,
        researchLastChange: {
          who: "member" as const,
          name: "Wren Okafor",
          at: "2026-12-07T09:42:00",
        },
        ...(authoringGated
          ? { authoringUpdated: null }
          : {
              authoringUpdated: true,
              authoringLastChange: {
                who: "member" as const,
                name: "Mira Chen",
                at: "2026-12-06T08:15:00",
              },
            }),
      },
    ],
  });
  const rows = (gated: boolean) =>
    veraHomeValues(
      input({ own: own(gated), now: new Date("2026-12-07T10:24:00") }),
    ).rows;
  // This one is new to the person, and the other has nothing to tell.
  const [free, other] = rows(false);
  expect(free).toMatchObject({
    href: "/p/own/authoring",
    opensLabel: "Opens in Authoring",
    aria: "Open Alpha in Authoring. Research: Wren Okafor · Today 9:42 am, new. Authoring: Mira Chen · Yesterday 8:15 am, new.",
    aNew: true,
    aSeen: false,
    aWho: "Mira Chen",
    aSep: "\u00a0·\u00a0",
    aWhen: "Yesterday 8:15 am",
    aLine: "Mira Chen · Yesterday 8:15 am",
    rWho: "Wren Okafor",
    rSep: "\u00a0·\u00a0",
    rWhen: "Today 9:42 am",
    rLine: "Wren Okafor · Today 9:42 am",
    rNew: true,
    rSeen: false,
    aNA: false,
  });
  expect(other).toMatchObject({
    href: "/p/view/research",
    opensLabel: "Opens in Research",
    rNew: false,
    rSeen: true,
    rWho: "Last update unavailable",
    rWhen: "",
  });
  for (const row of rows(true))
    expect(row).toMatchObject({
      href: `/p/${row.id}/research`,
      opensLabel: "Opens in Research",
      aria: expect.stringMatching(
        / in Research\..*Authoring: not available yet\.$/u,
      ),
      aNA: true,
      aNew: false,
      aSeen: false,
    });
});

test("1103 says who last changed Research and when, in the design's words", () => {
  const cell = (
    researchLastChange: OwnHomeState["projects"][number]["researchLastChange"],
  ) => {
    const { rWho, rSep, rWhen, rLine, rNew, aria } = veraHomeValues(
      input({
        now: new Date("2026-12-07T10:24:00"),
        own: {
          authoringGated: true,
          ownProjectNames: [],
          projects: [
            {
              projectId: "own",
              lastMode: null,
              opensIn: "research",
              researchUpdated: false,
              researchLastChange,
              authoringUpdated: null,
            },
          ],
        },
      }),
    ).rows.find((row) => row.id === "own")!;
    expect(rLine).toBe(rWhen ? `${String(rWho)} · ${String(rWhen)}` : rWho);
    expect(rSep).toBe(rWhen ? "\u00a0·\u00a0" : "");
    expect(rNew).toBe(false);
    expect(aria).toContain(`Research: ${rLine}. `);
    return rLine;
  };
  expect(cell(null)).toBe("Nothing logged yet");
  expect(cell({ who: "you", at: "2026-12-07T07:58:00" })).toBe(
    "You · Today 7:58 am",
  );
  expect(cell({ who: "former", at: "2026-12-06T10:30:00" })).toBe(
    "Former member · Yesterday 10:30 am",
  );
  expect(cell({ who: "unknown", at: "2026-11-28T14:12:00" })).toBe(
    "Someone · 28 Nov 2:12 pm",
  );
  expect(
    cell({ who: "member", name: "Priya", at: "2025-12-07T00:05:00" }),
  ).toBe("Priya · 7 Dec 2025 12:05 am");
});

test("1103 tells no script yet from an Authoring that did not answer, and never tells a gated person", () => {
  const cell = (
    authoringGated: boolean,
    reported: Pick<
      OwnHomeState["projects"][number],
      "authoringUpdated" | "authoringLastChange"
    >,
  ) => {
    const { aWho, aWhen, aLine, aNA, aNew, aSeen } = veraHomeValues(
      input({
        now: new Date("2026-12-07T10:24:00"),
        own: {
          authoringGated,
          ownProjectNames: [],
          projects: [
            {
              projectId: "own",
              lastMode: null,
              opensIn: "research",
              researchUpdated: false,
              researchLastChange: null,
              ...reported,
            },
          ],
        },
      }),
    ).rows.find((row) => row.id === "own")!;
    return [aNA, aNew, aSeen, aWho, aWhen, aLine];
  };
  const change = { who: "you" as const, at: "2026-12-07T08:15:00" };
  expect(cell(false, { authoringUpdated: null })).toEqual([
    false,
    false,
    true,
    "Last update unavailable",
    "",
    "Last update unavailable",
  ]);
  expect(
    cell(false, { authoringUpdated: false, authoringLastChange: null }),
  ).toEqual([false, false, true, "No script yet", "", "No script yet"]);
  expect(
    cell(false, { authoringUpdated: false, authoringLastChange: change }),
  ).toEqual([
    false,
    false,
    true,
    "You",
    "Today 8:15 am",
    "You · Today 8:15 am",
  ]);
  // Even if a server did say something, a gated page would not repeat it.
  expect(
    cell(true, { authoringUpdated: true, authoringLastChange: change }),
  ).toEqual([true, false, false, "", "", undefined]);
});

test("973 lists actual member projects before nonmember projects with no invented owner role", () => {
  const values = veraHomeValues(
    input({
      projects: [
        {
          ...projects[0]!,
          currentUserRole: "owner",
          administratorAccess: { membershipRole: null },
        },
        {
          ...projects[1]!,
          currentUserRole: "owner",
          administratorAccess: { membershipRole: "viewer" },
        },
      ],
    }),
  );
  expect(values.rows.map((row) => row.id)).toEqual(["own", "view"]);
  expect(values.rows[0]).toMatchObject({ role: "Viewer", owner: false });
  expect(values.rows[1]).toMatchObject({
    role: "Not a member",
    owner: false,
    rNew: false,
    aNew: false,
  });
});

test("973 separates pending personal activity from nonmember Administrator rows", () => {
  const values = veraHomeValues(
    input({
      activityPending: true,
      projects: [
        {
          ...projects[0]!,
          currentUserRole: "owner",
          administratorAccess: { membershipRole: null },
        },
        {
          ...projects[1]!,
          currentUserRole: "owner",
          administratorAccess: { membershipRole: "viewer" },
        },
      ],
    }),
  );
  expect(values.rows[0]).toMatchObject({
    role: "Viewer",
    rWho: "Loading your projects",
    aWho: "Loading your projects",
  });
  expect(values.rows[1]).toMatchObject({
    role: "Not a member",
    rWho: "Last update unavailable",
    aWho: "Last update unavailable",
    rNew: false,
    aNew: false,
    href: "/p/view/research",
  });
});

test.each([true, false])(
  "1244 current Authoring gate %s governs held, failed and stale activity",
  (authoringGated) => {
    const stale: OwnHomeState = {
      authoringGated: !authoringGated,
      ownProjectNames: [],
      projects: [
        {
          projectId: "own",
          lastMode: "authoring",
          opensIn: "authoring",
          researchUpdated: true,
          researchLastChange: { who: "you", at: "2026-12-07T08:00:00Z" },
          authoringUpdated: authoringGated ? true : null,
          ...(authoringGated
            ? {
                authoringLastChange: {
                  who: "member" as const,
                  name: "Stale author",
                  at: "2026-12-09T08:00:00Z",
                },
              }
            : {}),
        },
        {
          projectId: "view",
          lastMode: "research",
          opensIn: "research",
          researchUpdated: true,
          researchLastChange: {
            who: "member",
            name: "Researcher",
            at: "2026-12-08T08:00:00Z",
          },
          authoringUpdated: false,
          authoringLastChange: null,
        },
      ],
    };
    const current = {
      ...modeScope,
      own: {
        authoringGated,
        projects: stale.projects.map(({ projectId, opensIn }) => ({
          projectId,
          opensIn,
        })),
      },
    };
    for (const [own, activityPending] of [
      [undefined, true],
      [undefined, false],
      [stale, true],
      [stale, false],
    ] as const) {
      const rows = veraHomeValues(
        input({
          own,
          activityPending,
          authoringGated: homeAuthoringGate(modeScope, current),
          openingMode: (p) => homeOpeningMode(p, modeScope, current),
          sortActivity: stale,
        }),
      ).rows;
      const row = rows.find(({ id }) => id === "own")!;
      expect(row.href).toBe(
        `/p/own/${authoringGated ? "research" : "authoring"}`,
      );
      expect(row.aNA).toBe(authoringGated);
      if (authoringGated) {
        expect(row).toMatchObject({
          aNew: false,
          aSeen: false,
          aWho: "",
          aWhen: "",
          aLine: undefined,
        });
        expect(row.aria).toContain("Authoring: not available yet");
        expect(row.aria).not.toContain("Stale author");
        expect(rows.map(({ id }) => id)).toEqual(["view", "own"]);
      } else {
        expect(row.aWho).toBe(
          !own && activityPending
            ? "Loading your projects"
            : "Last update unavailable",
        );
        expect(row.aSeen).toBe(true);
      }
      expect(row.rWho).toBe(
        own
          ? "You"
          : activityPending
            ? "Loading your projects"
            : "Last update unavailable",
      );
      expect(row.rNew).toBe(Boolean(own));
    }
  },
);
