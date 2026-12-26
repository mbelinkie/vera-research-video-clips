import { expect, test, vi } from "vitest";
import {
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

test("611 lists Viewer and owner using verified metadata; no invented activity or roster", () => {
  const params = input();
  const values = veraHomeValues(params);
  expect(values.homeList).toBe(true);
  expect(values.rows.map((row) => row.id)).toEqual(["view", "own"]);
  expect(values.rows[0]).toMatchObject({
    role: "Viewer",
    owner: false,
    rNew: false,
    rWho: "Last update unavailable",
    aNA: false,
    aSeen: true,
    aWho: "Coming later",
    aLine: "Coming later",
    writers: [],
    readers: "2 members · Roster unavailable",
  });
  expect(values.rows[1]).toMatchObject({
    role: "Producer",
    owner: true,
    opensLabel: "Opens in Research",
  });
  const event = { preventDefault: vi.fn() } as unknown as Parameters<
    NonNullable<(typeof values.rows)[0]["open"]>
  >[0];
  values.rows[0]!.open!(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(params.onOpen).toHaveBeenCalledExactlyOnceWith("view");
});

test("611 filters case-insensitively by name and description and sorts by metadata timestamp or name", () => {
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
  const wide = veraHomeValues(input({ rosters, tooltip: "own", userId: "1" }))
    .rows[1]!;
  expect(wide.writers).toEqual([{ i: "AO" }, { i: "EE" }]);
  expect(wide.readers).toBe("+1 · 1 Viewer");
  expect(wide.tipGroups).toEqual([
    { k: "Producers · 1", names: "Alice Owner (owner) (you)" },
    { k: "Editors · 1", names: "Ed Editor" },
    { k: "Viewers · 1", names: "Zoe Viewer" },
  ]);
  expect(wide.tipId).toBe("memtip-own");
  expect(
    veraHomeValues(input({ rosters, compact: true })).rows[1]!.readers,
  ).toBe("+1");
  expect(veraHomeValues(input({ rosters })).rows[0]!.writers).toEqual([]);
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
  expect(values.rows.map((r) => r.id)).toEqual(["view", "own"]);
  expect(values.rows[0]).toMatchObject({
    released: true,
    releaseLabel: "Released December 25, 2026",
    menu: "row menu",
  });
  expect(values.rows[1]?.released).toBe(false);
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
        authoringUpdated: null,
      },
    ],
  });
  const rows = (gated: boolean) =>
    veraHomeValues(input({ own: own(gated) })).rows;
  // This one is new to the person, and the other has nothing to tell.
  const [other, free] = rows(false);
  expect(free).toMatchObject({
    href: "/p/own/authoring",
    opensLabel: "Opens in Authoring",
    aria: "Open Alpha in Authoring. Research: new since you last opened it. Authoring: Coming later.",
    rNew: true,
    rSeen: false,
    aNA: false,
  });
  expect(other).toMatchObject({
    href: "/p/view/research",
    opensLabel: "Opens in Research",
    rNew: false,
    rSeen: true,
  });
  for (const row of rows(true))
    expect(row).toMatchObject({
      href: `/p/${row.id}/research`,
      opensLabel: "Opens in Research",
      aria: expect.stringMatching(
        / in Research\..*Authoring: Not available yet\.$/u,
      ),
      aNA: true,
      aNew: false,
      aSeen: false,
    });
});
