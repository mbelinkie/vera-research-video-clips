import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import type { AuthenticatedActor } from "@research-video/contracts";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { SharedProjectCatalog } from "./index.ts";

// Never touch an existing database. Opt in only with a newly created, empty,
// loopback-only PostgreSQL database whose name clearly identifies test data.
const pgUrl = process.env.VERA49_TEST_PG_URL;
const enabled =
  Boolean(pgUrl) && process.env.VERA49_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

describe.skipIf(!enabled)("real PostgreSQL membership serialization", () => {
  it("locks current Owner authority, competing demotions and transfer/revoke on independent connections", async () => {
    const parsed = new URL(pgUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera49_test_")
    ) {
      throw new Error("A disposable local vera49_test_ database is required");
    }

    const pools = [
      new Pool({ connectionString: pgUrl, max: 2 }),
      new Pool({ connectionString: pgUrl, max: 2 }),
    ];
    try {
      const [first, second] = pools.map(
        (pool) => new ConnectionAffineDatabase(pool),
      ) as [ConnectionAffineDatabase, ConnectionAffineDatabase];
      const existing = await first.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      if (existing.rows.length !== 0) {
        throw new Error("A brand-new empty test database is required");
      }
      await runCloudMigrations(first);

      const left = new SharedProjectCatalog(
        first,
        new MemoryTranscriptObjectStore(),
      );
      const right = new SharedProjectCatalog(
        second,
        new MemoryTranscriptObjectStore(),
      );
      const register = async (label: string): Promise<AuthenticatedActor> => {
        const actor = {
          userId: randomUUID(),
          externalSubject: `vera49:fixture:${randomUUID()}`,
        };
        await left.registerUser(actor, label);
        return actor;
      };
      const owner = await register("Owner");
      const otherOwner = await register("Other Owner");
      const target = await register("Target");
      const countOwners = async (projectId: string) => {
        const count = await second.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM project_members WHERE project_id=$1 AND role='owner'",
          [projectId],
        );
        return Number(count.rows[0]?.count);
      };
      const membership = async (projectId: string, userId: string) => {
        const result = await second.query<{ role: string; version: number }>(
          "SELECT role, version FROM project_members WHERE project_id=$1 AND user_id=$2",
          [projectId, userId],
        );
        return result.rows[0];
      };

      // Prove the project lock is still held after a later query on the same
      // leased transaction. A bare pool.query or autocommit FOR UPDATE would
      // release it before this test reaches the NOWAIT probe.
      const lockProject = await left.createProject(owner, {
        name: "Connection-affine lock probe",
      });
      let resume!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        reached = resolve;
      });
      // The catalog takes a CloudDatabase. Wrapping the connection-affine
      // pilot database keeps every observed query on its leased transaction.
      const firstCloud = asCloudDatabase(first);
      const observed: CloudDatabase = {
        ...firstCloud,
        query: async <Row extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => {
          const result = await firstCloud.query<Row>(sql, params);
          // addMember checks the acting account before opening its transaction.
          // Pause at the target lookup, which follows the project FOR UPDATE,
          // rather than at that earlier, unrelated account query.
          if (
            sql === "SELECT id FROM users WHERE id = $1" &&
            params?.[0] === target.userId
          ) {
            reached();
            await held;
          }
          return result;
        },
      };
      const lockCatalog = new SharedProjectCatalog(
        observed,
        new MemoryTranscriptObjectStore(),
      );
      const pendingGrant = lockCatalog.addMember(
        owner,
        lockProject.id,
        target.userId,
        "viewer",
      );
      try {
        await paused;
        await expect(
          second.query(
            "SELECT id FROM projects WHERE id = $1 FOR UPDATE NOWAIT",
            [lockProject.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        resume();
        await pendingGrant;
      }

      const project = await left.createProject(owner, { name: "Two owners" });
      // Only test setup may inject a second Owner: public grants never do so.
      await first.query(
        `INSERT INTO project_members(project_id,user_id,role,version,created_at,updated_at)
         VALUES($1,$2,'owner',1,now(),now())`,
        [project.id, otherOwner.userId],
      );
      const competingDemotions = await Promise.allSettled([
        left.changeMemberRole(
          owner,
          project.id,
          otherOwner.userId,
          "editor",
          1,
        ),
        right.changeMemberRole(
          otherOwner,
          project.id,
          owner.userId,
          "editor",
          1,
        ),
      ]);
      expect(
        competingDemotions.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(await countOwners(project.id)).toBe(1);
      const survivingOwner =
        (await membership(project.id, owner.userId))?.role === "owner"
          ? owner
          : otherOwner;
      const demotedOwner = survivingOwner === owner ? otherOwner : owner;
      await expect(
        left.listMembers(demotedOwner, project.id),
      ).rejects.toMatchObject({
        statusCode: 403,
      });
      await expect(
        right.changeMemberRole(
          survivingOwner,
          project.id,
          survivingOwner.userId,
          "viewer",
          1,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });

      const transferProject = await left.createProject(owner, {
        name: "Concurrent transfer or revoke",
      });
      await left.addMember(owner, transferProject.id, target.userId, "viewer");
      const competingChanges = await Promise.allSettled([
        left.transferOwnership(owner, transferProject.id, target.userId, 1, 1),
        right.removeMember(owner, transferProject.id, target.userId, 1),
      ]);
      expect(
        competingChanges.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(await countOwners(transferProject.id)).toBe(1);
      const finalTarget = await membership(transferProject.id, target.userId);
      if (finalTarget) {
        expect(finalTarget).toMatchObject({ role: "owner", version: 2 });
        await expect(
          left.listMembers(owner, transferProject.id),
        ).rejects.toMatchObject({
          statusCode: 403,
        });
        await expect(
          right.transferOwnership(
            owner,
            transferProject.id,
            target.userId,
            1,
            1,
          ),
        ).rejects.toMatchObject({ statusCode: 403 });
      } else {
        expect(
          await membership(transferProject.id, owner.userId),
        ).toMatchObject({
          role: "owner",
          version: 1,
        });
        await expect(
          right.getProject(target, transferProject.id),
        ).rejects.toMatchObject({
          statusCode: 403,
        });
      }

      // A failure after target promotion must roll back BOTH sides of the
      // transfer. This fixture constraint deliberately rejects the second
      // UPDATE, when the acting Owner would become Editor.
      const rollbackProject = await left.createProject(owner, {
        name: "Transfer rollback",
      });
      await left.addMember(owner, rollbackProject.id, target.userId, "viewer");
      await first.query(
        `ALTER TABLE project_members ADD CONSTRAINT vera49_reject_owner_stepdown
         CHECK (NOT (project_id = '${rollbackProject.id}'::uuid
                AND user_id = '${owner.userId}'::uuid AND role = 'editor'))`,
      );
      await expect(
        left.transferOwnership(owner, rollbackProject.id, target.userId, 1, 1),
      ).rejects.toThrow();
      expect(await countOwners(rollbackProject.id)).toBe(1);
      expect(await membership(rollbackProject.id, owner.userId)).toMatchObject({
        role: "owner",
        version: 1,
      });
      expect(await membership(rollbackProject.id, target.userId)).toMatchObject(
        {
          role: "viewer",
          version: 1,
        },
      );

      // Even a stale alias claim competes with a fresh claim by a different
      // subject. An ambiguity must never grant membership to either account.
      const email = "verified@example.com";
      const [oldAccount, nextAccount] = await Promise.all([
        left.registerVerifiedSubject("cognito:first", "First", {
          email,
          observedAt: new Date("2020-01-01"),
        }),
        right.registerVerifiedSubject("cognito:second", "Second", {
          email,
          observedAt: new Date(),
        }),
      ]);
      const emailProject = await left.createProject(owner, {
        name: "Exact email grant",
      });
      const resolve = () =>
        left.addMemberByVerifiedEmail(
          owner,
          emailProject.id,
          email,
          "editor",
          () => {},
        );
      await expect(resolve()).rejects.toMatchObject({ statusCode: 404 });
      expect(await membership(emailProject.id, oldAccount.id)).toBeUndefined();
      expect(await membership(emailProject.id, nextAccount.id)).toBeUndefined();
      await right.associateVerifiedMemberEmail(oldAccount.externalSubject, {
        email: null,
        observedAt: new Date(),
      });
      let probedAssociationWrite = false;
      const lockProbe = new SharedProjectCatalog(
        {
          ...firstCloud,
          async query<Row extends Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const result = await firstCloud.query<Row>(sql, params);
            if (sql.startsWith("SELECT user_id, observed_at >")) {
              await expect(
                second.withTransaction(() =>
                  second.query(
                    "LOCK TABLE verified_member_emails IN ROW EXCLUSIVE MODE NOWAIT",
                  ),
                ),
              ).rejects.toMatchObject({ code: "55P03" });
              probedAssociationWrite = true;
            }
            return result;
          },
        },
        new MemoryTranscriptObjectStore(),
      );
      await lockProbe.addMemberByVerifiedEmail(
        owner,
        emailProject.id,
        email,
        "editor",
        () => {},
      );
      expect(probedAssociationWrite).toBe(true);
      expect(await membership(emailProject.id, nextAccount.id)).toMatchObject({
        role: "editor",
        version: 1,
      });
      expect(await membership(emailProject.id, oldAccount.id)).toBeUndefined();

      // Concurrent checks do not waive CAS or safe retry rules.
      await expect(
        left.changeMemberRole(
          survivingOwner,
          project.id,
          demotedOwner.userId,
          "viewer",
          1,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  }, 30_000);
});

const pilotPgUrl = process.env.VERA280_TEST_PG_URL;
it.skipIf(
  !pilotPgUrl || process.env.VERA49_TEST_PG_ALLOW_SCHEMA_CREATE !== "1",
)(
  "pilot people: locked catalog authority, generation and cross-project grant race",
  async () => {
    const parsed = new URL(pilotPgUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !decodeURIComponent(parsed.pathname.slice(1)).startsWith(
        "vera49_test_280_",
      )
    )
      throw new Error(
        "A new disposable pilot people test database is required",
      );
    const pools = [
      new Pool({ connectionString: pilotPgUrl, max: 2 }),
      new Pool({ connectionString: pilotPgUrl, max: 2 }),
    ];
    try {
      const db = new ConnectionAffineDatabase(pools[0]!);
      const otherDb = new ConnectionAffineDatabase(pools[1]!);
      expect(
        (
          await db.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
          )
        ).rows,
      ).toHaveLength(0);
      await runCloudMigrations(db);
      const catalog = new SharedProjectCatalog(
        db,
        new MemoryTranscriptObjectStore(),
      );
      const other = new SharedProjectCatalog(
        otherDb,
        new MemoryTranscriptObjectStore(),
      );
      const producerSubject = "cognito:fixture#producer";
      const subject = "cognito:fixture#guest";
      const producer = await catalog.registerVerifiedSubject(
        producerSubject,
        "Producer",
        { email: null, observedAt: new Date() },
      );
      const actor = { userId: producer.id, externalSubject: producerSubject };
      const project = await catalog.createProject(actor, { name: "Pilot" });
      const second = await catalog.createProject(actor, {
        name: "Another project",
      });
      const personal = await catalog.createProject(actor, {
        name: "Personal",
        kind: "personal",
      });
      const inspect = () =>
        catalog.pilotPeopleState(producerSubject, project.id, subject);
      const change = (action: "grant" | "remove", expectedRevision: string) =>
        catalog.changePilotPerson({
          producerSubject,
          projectId: project.id,
          subject,
          action,
          expectedRevision,
          role: "editor",
        });
      await expect(
        catalog.pilotPeopleState(subject, project.id, producerSubject),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.pilotPeopleState(producerSubject, personal.id, subject),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.pilotPeopleState(producerSubject, project.id, producerSubject),
      ).rejects.toMatchObject({ statusCode: 403 });
      const initial = await inspect();
      const granted = await change("grant", initial.revision);
      expect(granted).toMatchObject({
        role: "researcher",
        version: 1,
        disabled: false,
      });
      expect(granted.generation).toBeGreaterThan(0);
      expect(
        (
          await db.query(
            "SELECT 1 FROM verified_member_emails WHERE user_id = $1 AND email IS NOT NULL",
            [granted.userId],
          )
        ).rows,
      ).toHaveLength(0);
      await expect(change("remove", initial.revision)).rejects.toMatchObject({
        statusCode: 409,
      });
      await other.addMember(actor, second.id, granted.userId!, "viewer");
      await expect(
        change("remove", (await inspect()).revision),
      ).rejects.toMatchObject({ statusCode: 403 });
      await other.removeMember(actor, second.id, granted.userId!, 1);
      const removed = await change("remove", (await inspect()).revision);
      expect(removed).toMatchObject({
        role: null,
        version: null,
        disabled: true,
      });
      expect(removed.generation).toBeGreaterThan(granted.generation);
      await expect(
        other.addMember(actor, second.id, granted.userId!, "viewer"),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.registerVerifiedSubject(
          subject,
          "Forbidden",
          { email: "guest@example.test", observedAt: new Date() },
          granted.generation,
        ),
      ).rejects.toMatchObject({ statusCode: 401 });
      const regrant = await change("grant", removed.revision);
      expect(regrant).toMatchObject({
        userId: granted.userId,
        version: 2,
        disabled: false,
      });
      expect(regrant.generation).toBeGreaterThan(removed.generation);
      // A new provider-confirmed subject may register while the invitation
      // is being provisioned. Both paths must converge on one canonical user;
      // an old-generation registration cannot overwrite a newly admitted user.
      const pendingSubject = "cognito:fixture#pending";
      const pending = await catalog.pilotPeopleState(
        producerSubject,
        project.id,
        pendingSubject,
      );
      const [pendingGrant, pendingRegistration] = await Promise.allSettled([
        catalog.changePilotPerson({
          producerSubject,
          projectId: project.id,
          subject: pendingSubject,
          action: "grant",
          role: "viewer",
          expectedRevision: pending.revision,
        }),
        other.registerVerifiedSubject(
          pendingSubject,
          "Pending guest",
          {
            email: "pending@example.test",
            observedAt: new Date(),
          },
          0,
        ),
      ]);
      expect(
        [pendingGrant, pendingRegistration].some(
          (r) => r.status === "fulfilled",
        ),
      ).toBe(true);
      if (pendingGrant.status === "rejected") {
        expect(pendingGrant.reason).toMatchObject({ statusCode: 409 });
      }
      if (pendingRegistration.status === "rejected") {
        expect(pendingRegistration.reason).toMatchObject({ statusCode: 401 });
      }
      const observedPending = await catalog.pilotPeopleState(
        producerSubject,
        project.id,
        pendingSubject,
      );
      const admittedPending = await catalog.changePilotPerson({
        producerSubject,
        projectId: project.id,
        subject: pendingSubject,
        action: "grant",
        role: "viewer",
        expectedRevision: observedPending.revision,
      });
      expect(admittedPending).toMatchObject({
        role: "viewer",
        disabled: false,
        version: 1,
      });
      expect(
        (
          await db.query("SELECT id FROM users WHERE external_subject = $1", [
            pendingSubject,
          ])
        ).rows,
      ).toEqual([{ id: admittedPending.userId }]);

      const [removeRace, grantRace] = await Promise.allSettled([
        change("remove", regrant.revision),
        other.addMember(actor, second.id, granted.userId!, "viewer"),
      ]);
      expect(
        [removeRace, grantRace].filter((r) => r.status === "fulfilled"),
      ).toHaveLength(1);
      const state = await inspect();
      expect(
        state.disabled
          ? state.otherMemberships === 0
          : state.otherMemberships === 1,
      ).toBe(true);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  },
  30000,
);
