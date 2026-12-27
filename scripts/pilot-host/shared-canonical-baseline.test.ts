import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  type JournalCheckpoint,
  type MaintenanceStage,
} from "./authority-journal.ts";
import {
  assertCanonicalBaseline,
  type CanonicalAuthority,
} from "./shared-canonical-baseline.ts";
import type { ExactAuthorityAction } from "./authority-receipts.ts";
import type { AdmissionFence } from "./shared-admission-fence.ts";

function separateDevice() {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
}
const digest = "a".repeat(64);
const checkpoint = (state: JournalCheckpoint): JournalCheckpoint => ({
  deployment: state.deployment,
  sequence: state.sequence,
  head: state.head,
  ceiling: state.ceiling,
});

it.skipIf(!separateDevice())(
  "authenticates complete baseline, compares untouched rows, and never retries uncertain staged writes",
  async () => {
    const primary = await mkdtemp(join(await realpath(tmpdir()), "baseline-"));
    const independent = await mkdtemp("/dev/shm/baseline-");
    try {
      const deployment = randomUUID();
      const fence: AdmissionFence = {
        format: 1,
        mode: "closed",
        deployment,
        epoch: 2,
        operation: randomUUID(),
        database: {
          systemIdentifier: "123",
          databaseOid: "456",
          databaseName: "synthetic",
        },
      };
      const journal = new AuthorityJournal({
        primary,
        independent,
        deployment,
      });
      await initializeAuthorityJournal(
        { primary, independent, deployment },
        randomBytes(32),
        100,
      );
      const snapshot = checkpoint(await journal.verify());
      const project = randomUUID(),
        owner = randomUUID(),
        user = randomUUID();
      const baseline: CanonicalAuthority = {
        projects: [project],
        users: [
          { user: owner, disabled: false, generation: "1" },
          { user, disabled: false, generation: "2" },
        ],
        members: [
          { project, user: owner, role: "owner", version: 1 },
          { project, user, role: "editor", version: 2 },
        ],
        tombstones: [],
      };
      const signed = await journal.sealBaseline({
        format: 1,
        fence,
        checkpoint: snapshot,
        manifestDigest: digest,
        authority: baseline,
      });
      const initial = await journal.verify();
      await expect(
        journal.verifyBaseline(signed, digest, initial),
      ).resolves.toMatchObject({ authority: baseline });
      await expect(
        journal.verifyBaseline(signed, "b".repeat(64), initial),
      ).rejects.toThrow();
      await expect(
        journal.verifyBaseline(
          { ...signed, authority: { ...baseline, members: [] } },
          digest,
          initial,
        ),
      ).rejects.toThrow();
      expect(() =>
        assertCanonicalBaseline(baseline, snapshot, initial, baseline),
      ).not.toThrow();
      const op = randomUUID();
      const action = {
        kind: "member-remove",
        project,
        user,
        generation: 2,
        priorRole: "editor",
      } as const;
      const intent = await journal.append({
        kind: "intent",
        op,
        denial: { kind: "exact-actions", epoch: 2, actions: [action] },
      });
      await journal.append({
        kind: "receipt-committed",
        op,
        proof: {
          op,
          deployment,
          epoch: 2,
          sequence: intent.sequence,
          hash: intent.head,
          writerXid: "100",
          receipts: [{ index: 0, action, generation: 3 }],
        },
      });
      const latest = await journal.verify();
      await expect(
        journal.verifyBaseline(signed, digest, latest),
      ).resolves.toMatchObject({ authority: baseline });
      const actual: CanonicalAuthority = {
        ...baseline,
        members: baseline.members.slice(0, 1),
        tombstones: [{ project, user, version: 3 }],
      };
      expect(() =>
        assertCanonicalBaseline(baseline, snapshot, latest, actual),
      ).not.toThrow();
      for (const wrong of [
        baseline,
        { ...actual, members: [] },
        {
          ...actual,
          users: [{ ...actual.users[0]!, disabled: true }, actual.users[1]!],
        },
        { ...actual, projects: [...actual.projects, randomUUID()] },
        { ...actual, tombstones: [] },
        // A membership number the catalog had already issued is not a new join.
        {
          ...actual,
          tombstones: [],
          members: [
            ...actual.members,
            { project, user, role: "viewer", version: 2 },
          ],
        },
        {
          ...actual,
          members: [{ ...actual.members[0]!, version: 9 }],
        },
        {
          ...actual,
          tombstones: [
            ...actual.tombstones,
            { project, user: actual.users[0]!.user, version: 9 },
          ],
        },
      ])
        expect(() =>
          assertCanonicalBaseline(baseline, snapshot, latest, wrong),
        ).toThrow();
      // Invited again after the removal, plus a new person and project.
      const newcomer = randomUUID(),
        another = randomUUID();
      const later = {
        projects: [...actual.projects, another],
        users: [
          ...actual.users,
          { user: newcomer, disabled: false, generation: "0" },
        ],
        members: [
          ...actual.members,
          { project, user, role: "viewer", version: 4 },
          { project: another, user: newcomer, role: "owner", version: 5 },
        ],
        tombstones: actual.tombstones,
      };
      expect(() =>
        assertCanonicalBaseline(baseline, snapshot, latest, later),
      ).not.toThrow();
      // That new project is then handed over, and its first owner removed: no
      // untouched member row is left to show that it is new (#944).
      const append = async (
        actions: ExactAuthorityAction[],
        generations: number[],
      ) => {
        const op = randomUUID();
        const intent = await journal.append({
          kind: "intent",
          op,
          denial: { kind: "exact-actions", epoch: 2, actions },
        });
        await journal.append({
          kind: "receipt-committed",
          op,
          proof: {
            op,
            deployment,
            epoch: 2,
            sequence: intent.sequence,
            hash: intent.head,
            writerXid: "101",
            receipts: actions.map((action, index) => ({
              index,
              action,
              generation: generations[index]!,
            })),
          },
        });
        return journal.verify();
      };
      const handedOver = (
        members: CanonicalAuthority["members"],
        tombstones: CanonicalAuthority["tombstones"],
      ) => ({
        ...later,
        members: [...later.members.slice(0, -1), ...members],
        tombstones: [...later.tombstones, ...tombstones],
      });
      const moved = await append(
        [
          {
            kind: "member-role",
            project: another,
            user: newcomer,
            generation: 5,
            priorRole: "owner",
            nextRole: "administrator",
          },
          {
            kind: "member-role",
            project: another,
            user: owner,
            generation: 6,
            priorRole: "administrator",
            nextRole: "owner",
          },
        ],
        [7, 8],
      );
      const taken = {
        project: another,
        user: owner,
        role: "owner",
        version: 8,
      } as const;
      const left = {
        project: another,
        user: newcomer,
        role: "administrator",
        version: 7,
      } as const;
      expect(() =>
        assertCanonicalBaseline(
          baseline,
          snapshot,
          moved,
          handedOver([taken, left], []),
        ),
      ).not.toThrow();
      const cleared = await append(
        [
          {
            kind: "member-remove",
            project: another,
            user: newcomer,
            generation: 7,
            priorRole: "administrator",
          },
        ],
        [9],
      );
      const gone = [{ project: another, user: newcomer, version: 9 }];
      expect(() =>
        assertCanonicalBaseline(
          baseline,
          snapshot,
          cleared,
          handedOver([taken], gone),
        ),
      ).not.toThrow();
      // A row the journal removed is still a contradiction.
      expect(() =>
        assertCanonicalBaseline(
          baseline,
          snapshot,
          cleared,
          handedOver([taken, left], []),
        ),
      ).toThrow();

      const stage: MaintenanceStage = {
        format: 1,
        fence,
        checkpoint: checkpoint(cleared),
        manifestDigest: digest,
        kind: "restore",
        stage: "prepared",
        evidenceDigest: digest,
      };
      await expect(
        journal.advanceMaintenanceStage({ ...stage, stage: "started" }),
      ).rejects.toThrow();
      expect(
        await journal.readMaintenanceStage(fence.operation, "restore"),
      ).toBeUndefined();
      await expect(journal.readMaintenanceStage("../wrong")).rejects.toThrow();
      await journal.advanceMaintenanceStage(stage);
      expect(
        await journal.readMaintenanceStage(fence.operation, "restore"),
      ).toEqual(stage);
      await expect(journal.advanceMaintenanceStage(stage)).rejects.toThrow();
      await expect(
        journal.advanceMaintenanceStage({
          ...stage,
          stage: "started",
          evidenceDigest: "c".repeat(64),
        }),
      ).rejects.toThrow();
      await journal.advanceMaintenanceStage({ ...stage, stage: "started" });
      expect(
        await journal.readMaintenanceStage(fence.operation, "restore"),
      ).toEqual({
        ...stage,
        stage: "started",
      });
      await expect(
        journal.advanceMaintenanceStage({ ...stage, stage: "started" }),
      ).rejects.toThrow();
      await expect(
        journal.advanceMaintenanceStage({
          ...stage,
          stage: "verified",
          manifestDigest: "b".repeat(64),
        }),
      ).rejects.toThrow();
      await unlink(
        join(independent, "maintenance-" + fence.operation + "-restore.json"),
      );
      await expect(
        journal.readMaintenanceStage(fence.operation, "restore"),
      ).rejects.toThrow();
      await expect(
        journal.advanceMaintenanceStage({ ...stage, stage: "verified" }),
      ).rejects.toThrow();
    } finally {
      await rm(primary, { recursive: true, force: true });
      await rm(independent, { recursive: true, force: true });
    }
  },
);
