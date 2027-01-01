import { describe, expect, it } from "vitest";
import { formatLostReport, parseLostArgs } from "./cli.ts";
import type { ExactAuthorityAction } from "./authority-receipts.ts";
import {
  floorWithoutJournal,
  isNewerStage,
  lostChoiceProblems,
  type LostReport,
} from "./shared-lost.ts";
import { leftOut } from "./shared-promotion.ts";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [shared, personal] = [id(1), id(2)];
const [ann, ben, cat, off] = [id(11), id(12), id(13), id(14)];
const account = (user: string, handle: string, disabled = false) => ({
  id: user,
  handle,
  name: handle,
  disabled,
});
const report = (...actions: ExactAuthorityAction[]): LostReport => ({
  fingerprint: "0123456789abcdef",
  takenAt: null,
  releases: { research: "1".repeat(40), authoring: "2".repeat(40) },
  projects: [
    {
      id: shared,
      name: "Film",
      kind: "shared",
      state: "active",
      owner: ann,
      members: 3,
    },
    {
      id: personal,
      name: "Notes",
      kind: "personal",
      state: "active",
      owner: ben,
      members: 1,
    },
  ],
  accounts: [
    account(ann, "ann"),
    account(ben, "ben"),
    account(cat, "cat"),
    account(off, "off", true),
  ],
  newerBackups: [],
  otherBackups: [],
  unknownAccounts: [],
  journal: {
    changedAt: "2026-12-24T00:00:00.000Z",
    later: actions.map((action) => ({
      confirmed: true,
      actions: [{ action, generation: 9 }],
    })),
  },
});
const problems = (
  from: LostReport,
  owners: Record<string, string>,
  more: { keep?: string[]; shutOut?: string[] } = {},
) => lostChoiceProblems(from, { owners, keep: [], shutOut: [], ...more });
const role = (
  user: string,
  priorRole: "owner" | "administrator",
  nextRole: "owner" | "administrator",
  project = shared,
): ExactAuthorityAction => ({
  kind: "member-role",
  project,
  user,
  generation: 5,
  priorRole,
  nextRole,
});

describe("who may be named Owner after a lost catalog", () => {
  const plain = { [shared]: ann, [personal]: ben };

  it("needs an answer for every project and nothing else", () => {
    expect(problems(report(), plain)).toEqual([]);
    expect(problems(report(), { ...plain, [personal]: "nobody" })).toEqual([]);
    expect(problems(report(), { [shared]: ann })).toHaveLength(1);
    expect(problems(report(), { ...plain, [id(9)]: ann })).toHaveLength(1);
  });

  it("asks about every account when the journal is only a snapshot, and keeps known removals (#1238)", () => {
    const old = report(
      { kind: "user-disable", user: cat, generation: 0, priorDisabled: false },
      {
        kind: "member-remove",
        project: shared,
        user: ben,
        generation: 5,
        priorRole: "editor",
      },
    );
    if (old.journal === "lost") throw new Error();
    old.journal.snapshot = {
      file: "vera-journal-x.verabk",
      madeAt: "2026-12-24T00:00:00.000Z",
      unfinished: ["vera-journal-y.verabk.partial"],
    };
    const owners = { [shared]: ann, [personal]: "nobody" };
    // Not Cat, whom it knows to be shut out, nor Ann, who is named.
    expect(problems(old, owners)).toEqual([
      expect.stringContaining(`ben (${ben}) was shut out`),
    ]);
    expect(problems(old, owners, { keep: [ben] })).toEqual([]);
    for (const user of [ben, cat])
      expect(
        problems(old, { ...owners, [shared]: user }, { keep: [ann, ben] }),
      ).not.toEqual([]);
    const text = formatLostReport(old);
    expect(text).toContain("made 2026-12-24T00:00:00.000Z");
    expect(text).toContain("is UNKNOWN");
    expect(text).toContain("WARNING: vera-journal-y.verabk.partial");
  });

  it("never gives a private project to somebody else", () => {
    expect(problems(report(), { ...plain, [personal]: ann })).toEqual([
      expect.stringContaining("is private"),
    ]);
  });

  it("gives a private project to the person the journal says it was handed to (#944)", () => {
    const handed = report(
      role(ben, "owner", "administrator", personal),
      role(cat, "administrator", "owner", personal),
    );
    expect(problems(handed, { ...plain, [personal]: cat })).toEqual([]);
    expect(problems(handed, plain)).not.toEqual([]);
    expect(problems(handed, { ...plain, [personal]: ann })).not.toEqual([]);
    // If they can no longer own it, only its earlier Owner can.
    const gone = { shutOut: [cat] };
    expect(problems(handed, plain, gone)).toEqual([]);
    expect(problems(handed, { ...plain, [personal]: ann }, gone)).not.toEqual(
      [],
    );
  });

  it("refuses a stranger and anyone shut out before, since or now", () => {
    for (const user of [id(99), off])
      expect(problems(report(), { ...plain, [shared]: user })).toHaveLength(1);
    expect(problems(report(), plain, { shutOut: [ann] })).toHaveLength(1);
    const since = report({
      kind: "user-disable",
      user: ann,
      generation: 0,
      priorDisabled: false,
    });
    expect(problems(since, plain)).toEqual([
      expect.stringContaining("is shut out"),
    ]);
  });

  it("follows a project that was handed on after the backup", () => {
    const handed = report(
      role(ann, "owner", "administrator"),
      role(cat, "administrator", "owner"),
    );
    expect(problems(handed, plain)).toEqual([
      expect.stringContaining(`was handed to ${cat}`),
    ]);
    expect(problems(handed, { ...plain, [shared]: cat })).toEqual([]);
    expect(problems(handed, { ...plain, [shared]: "nobody" })).toEqual([]);
    // Unless that person can no longer own it; then the earlier Owner may.
    expect(problems(handed, plain, { shutOut: [cat] })).toEqual([]);
  });

  it("asks for no Owner of a deleted project, and accepts none (#286)", () => {
    const deletion = (confirmed: boolean): LostReport => ({
      ...report(),
      journal: {
        changedAt: "2026-12-24T00:00:00.000Z",
        later: [
          {
            confirmed,
            actions: ([ann, cat] as const).map((user) => ({
              generation: 9,
              action: {
                kind: "member-remove",
                project: shared,
                user,
                generation: 5,
                priorRole: user === ann ? "owner" : "editor",
              },
            })),
          },
        ],
      },
    });
    const before = report();
    before.projects[0] = {
      ...before.projects[0]!,
      state: "closed",
      owner: null,
      members: 0,
    };
    for (const [from, why, shown] of [
      [before, "was deleted", "DELETED before this backup"],
      [deletion(true), "was deleted", "DELETED since"],
      [deletion(false), "may have been deleted", "PERHAPS DELETED since"],
    ] as const) {
      expect(problems(from, { [personal]: ben })).toEqual([]);
      expect(problems(from, { ...plain, [shared]: "nobody" })).toEqual([]);
      // Also not somebody who was no member when it was deleted.
      for (const user of [ann, ben, cat])
        expect(problems(from, { ...plain, [shared]: user })).toEqual([
          expect.stringContaining(why),
        ]);
      expect(formatLostReport(from)).toContain(shown);
    }
    // An ordinary removal of an editor deletes nothing.
    const removal = report({
      kind: "member-remove",
      project: shared,
      user: cat,
      generation: 5,
      priorRole: "editor",
    });
    expect(problems(removal, { [personal]: ben })).toHaveLength(1);
    expect(formatLostReport(removal)).not.toContain("DELETED");
    // Without the journal nobody can know, so the preview says what happens.
    expect(formatLostReport({ ...report(), journal: "lost" })).toContain(
      "opens again for the Owner you name",
    );
  });

  it("without the journal, asks about every account that is still open", () => {
    const lost: LostReport = { ...report(), journal: "lost" };
    expect(problems(lost, plain)).toEqual([expect.stringContaining("cat")]);
    expect(problems(lost, plain, { keep: [cat] })).toEqual([]);
    expect(problems(lost, plain, { shutOut: [cat] })).toEqual([]);
    expect(problems(lost, plain, { keep: [cat], shutOut: [cat] })).toHaveLength(
      1,
    );
  });
});

describe("what a restore says and gives out", () => {
  it("counts removals and closed accounts, never a role change", () => {
    const remove = (user: string): ExactAuthorityAction => ({
      kind: "member-remove",
      project: shared,
      user,
      generation: 5,
      priorRole: "editor",
    });
    const promoted = role(ann, "administrator", "owner");
    expect(leftOut([promoted])).toEqual([]);
    expect(leftOut([remove(ben), promoted])).toEqual([ben]);
    // Removed, invited again, then promoted: that person is active.
    expect(leftOut([remove(ann), promoted])).toEqual([]);
    expect(leftOut([promoted, remove(ann)])).toEqual([ann]);
    expect(
      leftOut([
        {
          kind: "user-disable",
          user: cat,
          generation: 0,
          priorDisabled: false,
        },
      ]),
    ).toEqual([cat]);
  });

  it("starts at a new place in a very large range without the journal", () => {
    const ceiling = 1_000_000;
    const floors = Array.from({ length: 2_000 }, () =>
      floorWithoutJournal(ceiling),
    );
    // Above everything reserved, and exact in the column and in JavaScript.
    expect(Math.min(...floors)).toBeGreaterThanOrEqual(ceiling + 10_000_000);
    expect(Math.max(...floors)).toBeLessThan(ceiling + 500_000_000);
    // Drawn one by one, not from a few hundred fixed steps.
    expect(new Set(floors).size).toBeGreaterThan(1_900);
    expect(new Set(floors.map((n) => n % 1_000_000)).size).toBeGreaterThan(
      1_900,
    );
  });
});

describe("the restore-lost command line", () => {
  it("takes one answer for the journal and refuses anything unclear", () => {
    expect(
      parseLostArgs([
        "/b.verabk",
        "--journal-lost",
        "--owner",
        `${shared}=nobody`,
        "--keep",
        ann,
      ]),
    ).toEqual({
      file: "/b.verabk",
      journal: "lost",
      oldHostStopped: false,
      owners: { [shared]: "nobody" },
      keep: [ann],
      shutOut: [],
    });
    expect(parseLostArgs(["/b.verabk", "--journal-snapshot"])).toMatchObject({
      journal: "snapshot",
    });
    for (const args of [
      [],
      ["/b"],
      ["/b", "--journal-lost", "--journal-snapshot"],
      ["b", "--journal-lost"],
      ["/b", "--journal", "relative"],
      ["/b", "--journal-lost", "--journal", "/j"],
      ["/b", "--journal-lost", "--owner", `${shared}=someone`],
      [
        "/b",
        "--journal-lost",
        "--owner",
        `${shared}=${ann}`,
        "--owner",
        `${shared}=${ben}`,
      ],
      ["/b", "--journal-lost", "--confirm", "short"],
      ["/b", "--journal-lost", "--force"],
    ])
      expect(() => parseLostArgs(args), args.join(" ")).toThrow("Usage");
  });

  it("never says there is no newer backup when it cannot know", () => {
    const lost: LostReport = {
      ...report(),
      journal: "lost",
      otherBackups: ["vera-shared-other.verabk"],
    };
    const text = formatLostReport(lost);
    expect(text).not.toContain("No newer backup");
    expect(text).toContain("vera-shared-other.verabk");
    expect(formatLostReport(report())).toContain("No newer backup");
  });

  it("cannot be made to print terminal codes from a project's name", () => {
    const named = report();
    named.projects[0]!.name = "Film\u001b[2J\nFingerprint: ffffffffffffffff";
    const text = formatLostReport(named);
    expect(text).not.toContain("\u001b");
    expect(text.match(/^Fingerprint:/gmu)).toHaveLength(1);
  });
});

it("orders backups taken under one opening by their own time (#1239)", () => {
  const stage = (epoch: number, takenAt?: string) => ({
    fence: {
      format: 1 as const,
      deployment: id(1),
      database: { systemIdentifier: "1", databaseName: "a", databaseOid: "2" },
      epoch,
      operation: id(3),
      mode: "closed" as const,
    },
    ...(takenAt && { takenAt }),
  });
  const nine = stage(4, "2026-12-30 09:15:02 UTC");
  const ten = stage(4, "2026-12-30 10:15:02 UTC");
  expect(isNewerStage(ten, nine)).toBe(true);
  expect(isNewerStage(nine, ten)).toBe(false);
  expect(isNewerStage(nine, nine)).toBe(false);
  // The drill that led to this opening is older than every hourly one after it,
  // and the drill that ended it is newer.
  expect(isNewerStage(stage(4), nine)).toBe(false);
  expect(isNewerStage(nine, stage(4))).toBe(true);
  expect(isNewerStage(stage(5), ten)).toBe(true);
});
