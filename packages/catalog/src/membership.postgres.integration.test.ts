import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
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
  it("locks current Owner authority, competing transfers and transfer/revoke on independent connections", async () => {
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
      const otherTarget = await register("Other Target");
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
      const disabledProject = await left.createProject(otherTarget, {
        name: "Disabled authority probe",
      });
      // TL#1256: the lock-only function is callable by an explicitly granted
      // restricted role, not PUBLIC. Its row locks survive function return.
      const suffix = randomUUID().replaceAll("-", "");
      const lockOwner = `vera1256_lock_${suffix}`;
      const runtime = `vera1256_runtime_${suffix}`;
      const authority = await pools[0]!.connect();
      try {
        await authority.query("BEGIN");
        await authority.query(`CREATE ROLE ${lockOwner} NOLOGIN NOINHERIT`);
        await authority.query(`CREATE ROLE ${runtime} NOLOGIN NOINHERIT`);
        await authority.query(
          `GRANT USAGE, CREATE ON SCHEMA public TO ${lockOwner}`,
        );
        await authority.query(`GRANT USAGE ON SCHEMA public TO ${runtime}`);
        await authority.query(
          `GRANT SELECT (id, admission_disabled, admission_generation, handle, display_name) ON public.users TO ${runtime}`,
        );
        await authority.query(
          `GRANT SELECT (id) ON public.projects TO ${runtime}`,
        );
        await authority.query(
          `GRANT SELECT (project_id, user_id, role, version) ON public.project_members TO ${runtime}`,
        );
        await authority.query(
          `GRANT SELECT (id, admission_disabled, admission_generation), UPDATE (id) ON public.users TO ${lockOwner}`,
        );
        await authority.query(
          `GRANT SELECT (id) ON public.projects TO ${lockOwner}`,
        );
        await authority.query(
          `GRANT SELECT (project_id, user_id, role, version), UPDATE (user_id) ON public.project_members TO ${lockOwner}`,
        );
        await authority.query(
          `ALTER FUNCTION public.lock_authoring_membership(uuid, uuid) OWNER TO ${lockOwner}`,
        );
        await authority.query(
          `REVOKE CREATE ON SCHEMA public FROM ${lockOwner}`,
        );
        await authority.query(
          "UPDATE users SET admission_disabled = true WHERE id = $1",
          [otherTarget.userId],
        );
        await authority.query(`SET LOCAL ROLE ${runtime}`);
        await authority.query("SAVEPOINT no_public_execute");
        await expect(
          authority.query(
            "SELECT * FROM public.lock_authoring_membership($1, $2)",
            [lockProject.id, owner.userId],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await authority.query("ROLLBACK TO SAVEPOINT no_public_execute");
        await authority.query("RESET ROLE");
        await authority.query(
          `GRANT EXECUTE ON FUNCTION public.lock_authoring_membership(uuid, uuid) TO ${runtime}`,
        );
        await authority.query(`SET LOCAL ROLE ${runtime}`);
        const ownerMembership = await membership(lockProject.id, owner.userId);
        expect(
          (
            await authority.query(
              "SELECT * FROM public.lock_authoring_membership($1, $2)",
              [lockProject.id, owner.userId],
            )
          ).rows,
        ).toEqual([
          {
            stored_role: "owner",
            generation: ownerMembership!.version,
            admission_generation: "0",
          },
        ]);
        expect(
          (
            await authority.query(
              "SELECT * FROM public.lock_authoring_membership($1, $2)",
              [lockProject.id, target.userId],
            )
          ).rows,
        ).toEqual([]);
        for (const [projectId, userId] of [
          [disabledProject.id, otherTarget.userId],
          [randomUUID(), owner.userId],
        ]) {
          expect(
            (
              await authority.query(
                "SELECT * FROM public.lock_authoring_membership($1, $2)",
                [projectId, userId],
              )
            ).rows,
          ).toEqual([]);
        }
        await authority.query("SAVEPOINT no_private_columns");
        await expect(
          authority.query("SELECT external_subject FROM public.users"),
        ).rejects.toMatchObject({ code: "42501" });
        await authority.query("ROLLBACK TO SAVEPOINT no_private_columns");
        await authority.query("SAVEPOINT no_catalog_dml");
        await expect(
          authority.query(
            "UPDATE public.project_members SET role = 'viewer' WHERE project_id = $1",
            [lockProject.id],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await authority.query("ROLLBACK TO SAVEPOINT no_catalog_dml");
        await expect(
          second.query("SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT", [
            owner.userId,
          ]),
        ).rejects.toMatchObject({ code: "55P03" });
        await expect(
          second.query(
            "SELECT user_id FROM project_members WHERE project_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
            [lockProject.id, owner.userId],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
        // The lock-only path must not make the project row a hot lock.
        await expect(
          second.query(
            "SELECT id FROM projects WHERE id = $1 FOR UPDATE NOWAIT",
            [lockProject.id],
          ),
        ).resolves.toMatchObject({ rows: [{ id: lockProject.id }] });
      } finally {
        // Rollback also removes test-only roles/grants and restores ownership.
        await authority.query("ROLLBACK");
        authority.release();
      }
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
      const targetHandle = (await left.getCurrentUser(target)).handle;
      const observed: CloudDatabase = {
        ...firstCloud,
        query: async <Row extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => {
          const result = await firstCloud.query<Row>(sql, params);
          // Pause at the target lookup after the project lock.
          if (
            sql.startsWith("SELECT id FROM users WHERE normalized_handle") &&
            params?.[0] === targetHandle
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
      const pendingGrant = lockCatalog.createProjectInvitation(
        owner,
        lockProject.id,
        {
          handle: targetHandle,
          role: "viewer",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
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

      const project = await left.createProject(owner, {
        name: "Competing ownership transfers",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        project.id,
        target.userId,
        "administrator",
      );
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        project.id,
        otherTarget.userId,
        "administrator",
      );
      // Verify the single-Owner constraint instead of constructing an impossible state.
      await expect(
        first.query(
          "UPDATE project_members SET role = 'owner' WHERE project_id = $1 AND user_id = $2",
          [project.id, otherTarget.userId],
        ),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "project_owner_once",
      });
      expect(await countOwners(project.id)).toBe(1);
      const competingTransfers = await Promise.allSettled([
        left.transferOwnership(owner, project.id, target.userId, 1, 1),
        right.transferOwnership(owner, project.id, otherTarget.userId, 1, 1),
      ]);
      expect(
        competingTransfers.filter((r) => r.status === "fulfilled"),
      ).toHaveLength(1);
      expect(competingTransfers.filter((r) => r.status === "rejected")).toEqual(
        [
          {
            status: "rejected",
            reason: expect.objectContaining({ statusCode: 403 }),
          },
        ],
      );
      expect(await countOwners(project.id)).toBe(1);
      const survivingOwner =
        (await membership(project.id, target.userId))?.role === "owner"
          ? target
          : otherTarget;
      const remainingProducer =
        survivingOwner === target ? otherTarget : target;
      expect(await membership(project.id, survivingOwner.userId)).toMatchObject(
        { role: "owner", version: 2 },
      );
      expect(
        await membership(project.id, remainingProducer.userId),
      ).toMatchObject({ role: "administrator", version: 1 });
      expect(await membership(project.id, owner.userId)).toMatchObject({
        role: "administrator",
        version: 2,
      });
      expect(await left.listMembers(owner, project.id)).toHaveLength(3);
      await expect(
        right.changeMemberRole(
          survivingOwner,
          project.id,
          survivingOwner.userId,
          "viewer",
          2,
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
      });
      await expect(
        right.removeMember(
          survivingOwner,
          project.id,
          survivingOwner.userId,
          2,
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
      });

      const transferProject = await left.createProject(owner, {
        name: "Concurrent transfer or revoke",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        transferProject.id,
        target.userId,
        "administrator",
      );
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
        expect(await left.listMembers(owner, transferProject.id)).toHaveLength(
          2,
        );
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

      // A failure after the previous Owner becomes Administrator must roll
      // back BOTH sides. Reject the second UPDATE (target promotion).
      const rollbackProject = await left.createProject(owner, {
        name: "Transfer rollback",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        rollbackProject.id,
        target.userId,
        "administrator",
      );
      await first.query(
        `ALTER TABLE project_members ADD CONSTRAINT vera49_reject_owner_promotion
         CHECK (NOT (project_id = '${rollbackProject.id}'::uuid
                AND user_id = '${target.userId}'::uuid AND role = 'owner'))`,
      );
      await expect(
        left.transferOwnership(owner, rollbackProject.id, target.userId, 1, 1),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "vera49_reject_owner_promotion",
      });
      expect(await countOwners(rollbackProject.id)).toBe(1);
      expect(await membership(rollbackProject.id, owner.userId)).toMatchObject({
        role: "owner",
        version: 1,
      });
      expect(await membership(rollbackProject.id, target.userId)).toMatchObject(
        {
          role: "administrator",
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
        left.createProjectInvitationByEmail(
          owner,
          emailProject.id,
          {
            email,
            role: "editor",
            idempotencyKey: randomUUID(),
            expiresInDays: 7,
          },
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
      const invitation = await lockProbe.createProjectInvitationByEmail(
        owner,
        emailProject.id,
        {
          email,
          role: "editor",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
        () => {},
      );
      expect(await membership(emailProject.id, nextAccount.id)).toBeUndefined();
      await right.decideProjectInvitation(
        {
          userId: nextAccount.id,
          externalSubject: nextAccount.externalSubject,
        },
        invitation.id,
        {
          decision: "accept",
          expectedVersion: invitation.version,
          idempotencyKey: randomUUID(),
        },
      );
      expect(probedAssociationWrite).toBe(true);
      expect(await membership(emailProject.id, nextAccount.id)).toMatchObject({
        role: "editor",
        version: 1,
      });
      expect(await membership(emailProject.id, oldAccount.id)).toBeUndefined();

      const raceProject = await left.createProject(owner, {
        name: "Accept versus revoke",
      });
      const pending = await left.createProjectInvitation(
        owner,
        raceProject.id,
        {
          handle: targetHandle,
          role: "editor",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
      );
      const decisions = await Promise.allSettled([
        left.decideProjectInvitation(target, pending.id, {
          decision: "accept",
          expectedVersion: pending.version,
          idempotencyKey: randomUUID(),
        }),
        right.revokeProjectInvitation(owner, raceProject.id, pending.id, {
          expectedVersion: pending.version,
          idempotencyKey: randomUUID(),
        }),
      ]);
      expect(
        decisions.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const after = (
        await first.query<{ state: string }>(
          "SELECT state FROM project_invitations WHERE id = $1",
          [pending.id],
        )
      ).rows[0]!;
      if (decisions[0]?.status === "fulfilled") {
        expect(after.state).toBe("accepted");
        expect(await membership(raceProject.id, target.userId)).toMatchObject({
          role: "editor",
          version: 1,
        });
      } else {
        expect(after.state).toBe("revoked");
        expect(await membership(raceProject.id, target.userId)).toBeUndefined();
      }

      const demotionProject = await left.createProject(owner, {
        name: "Inviter demotion race",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        demotionProject.id,
        target.userId,
        "administrator",
      );
      const otherHandle = (await left.getCurrentUser(otherTarget)).handle;
      const competingInvitation = await Promise.allSettled([
        left.changeMemberRole(
          owner,
          demotionProject.id,
          target.userId,
          "researcher",
          1,
        ),
        right.createProjectInvitation(target, demotionProject.id, {
          handle: otherHandle,
          role: "editor",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        }),
      ]);
      expect(competingInvitation[0]?.status).toBe("fulfilled");
      const invitationOutcome = competingInvitation[1]!;
      if (invitationOutcome.status === "fulfilled") {
        await expect(
          right.decideProjectInvitation(
            otherTarget,
            invitationOutcome.value.id,
            {
              decision: "accept",
              expectedVersion: invitationOutcome.value.version,
              idempotencyKey: randomUUID(),
            },
          ),
        ).rejects.toMatchObject({ statusCode: 403 });
      } else {
        expect(invitationOutcome.reason).toMatchObject({ statusCode: 403 });
      }
      expect(
        await membership(demotionProject.id, otherTarget.userId),
      ).toBeUndefined();

      // Concurrent checks do not waive CAS or safe retry rules.
      await expect(
        left.changeMemberRole(
          survivingOwner,
          project.id,
          owner.userId,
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
        role: "editor",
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
      await inviteAndAcceptFixtureMember(
        other,
        actor,
        second.id,
        granted.userId!,
        "viewer",
      );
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
        inviteAndAcceptFixtureMember(
          other,
          actor,
          second.id,
          granted.userId!,
          "viewer",
        ),
      ).rejects.toMatchObject({ statusCode: 404 });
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
        inviteAndAcceptFixtureMember(
          other,
          actor,
          second.id,
          granted.userId!,
          "viewer",
        ),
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
