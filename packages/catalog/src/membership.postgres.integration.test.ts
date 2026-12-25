import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";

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
      // Apply #307 to real historical rows, not only a fresh empty schema.
      const migrationDir = mkdtempSync(
        joinPath(tmpdir(), "vera307-pg-migration-"),
      );
      const migrations = fileURLToPath(
        new URL("../../db-cloud/migrations/", import.meta.url),
      );
      const upgrade = "0091_membership_open_join_block.sql";
      try {
        for (const file of readdirSync(migrations)) {
          if (/^\d+_.+\.sql$/u.test(file) && file < upgrade)
            copyFileSync(
              joinPath(migrations, file),
              joinPath(migrationDir, file),
            );
        }
        await runCloudMigrations(first, migrationDir);
        const historicalProject = randomUUID();
        const [historicalOwner, removed, retained, outsider] = Array.from(
          { length: 4 },
          () => randomUUID(),
        );
        for (const id of [historicalOwner, removed, retained, outsider]) {
          const handle = "fixture_" + id!.replaceAll("-", "").slice(0, 20);
          await first.query(
            "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES($1,$2,$2,$2,$2)",
            [id, handle],
          );
        }
        await first.query(
          "INSERT INTO projects(id,name,created_by,kind,visibility) VALUES($1,'Historical fixture',$2,'shared','open_to_join')",
          [historicalProject, historicalOwner],
        );
        await first.query(
          "INSERT INTO project_members(project_id,user_id,role,version) VALUES($1,$2,'owner',1),($1,$3,'editor',5)",
          [historicalProject, historicalOwner, retained],
        );
        await first.query(
          "INSERT INTO revoked_project_member_versions(project_id,user_id,last_version) VALUES($1,$2,3),($1,$3,4)",
          [historicalProject, removed, retained],
        );
        for (const id of [removed, retained, outsider]) {
          await first.query(
            "INSERT INTO project_invitations(id,project_id,invitee_user_id,inviter_user_id,role,state,version,expires_at,created_at,updated_at) VALUES($1,$2,$3,$4,'editor','pending',1,now()+interval '1 day',now(),now())",
            [randomUUID(), historicalProject, id, historicalOwner],
          );
        }
        copyFileSync(
          joinPath(migrations, upgrade),
          joinPath(migrationDir, upgrade),
        );
        expect(await runCloudMigrations(first, migrationDir)).toEqual([
          "0091_membership_open_join_block",
        ]);
        expect(await runCloudMigrations(first, migrationDir)).toEqual([]);
        expect(
          (
            await second.query(
              "SELECT user_id,last_version,open_join_blocked FROM revoked_project_member_versions WHERE project_id=$1",
              [historicalProject],
            )
          ).rows,
        ).toEqual(
          expect.arrayContaining([
            { user_id: removed, last_version: 3, open_join_blocked: true },
            { user_id: retained, last_version: 4, open_join_blocked: false },
          ]),
        );
        expect(
          (
            await second.query(
              "SELECT invitee_user_id,state,version FROM project_invitations WHERE project_id=$1",
              [historicalProject],
            )
          ).rows,
        ).toEqual(
          expect.arrayContaining([
            { invitee_user_id: removed, state: "revoked", version: 2 },
            { invitee_user_id: retained, state: "pending", version: 1 },
            { invitee_user_id: outsider, state: "pending", version: 1 },
          ]),
        );
        expect(
          (
            await second.query(
              "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
              [historicalProject, retained],
            )
          ).rows,
        ).toEqual([{ version: 5 }]);
      } finally {
        rmSync(migrationDir, { recursive: true, force: true });
      }
      // Apply any later migrations normally as well.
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
      const admin = await pools[0]!.connect();
      const runtimeUrl = new URL(pgUrl!);
      runtimeUrl.username = runtime;
      runtimeUrl.password = "";
      const runtimePool = new Pool({
        connectionString: runtimeUrl.toString(),
        max: 1,
      });
      const originalOwner = (
        await admin.query<{ current_user: string }>("SELECT current_user")
      ).rows[0]!.current_user;
      let provisioned = false;
      try {
        await admin.query("BEGIN");
        await admin.query(`CREATE ROLE ${lockOwner} NOLOGIN NOINHERIT`);
        await admin.query(`CREATE ROLE ${runtime} LOGIN NOINHERIT`);
        await admin.query(
          `GRANT USAGE, CREATE ON SCHEMA public TO ${lockOwner}`,
        );
        await admin.query(`GRANT USAGE ON SCHEMA public TO ${runtime}`);
        await admin.query(
          `GRANT SELECT (id, admission_disabled, admission_generation, handle, display_name) ON public.users TO ${runtime}`,
        );
        await admin.query(
          `GRANT SELECT (id, name, version, state) ON public.projects TO ${runtime}`,
        );
        await admin.query(
          `GRANT SELECT (project_id, user_id, role, version) ON public.project_members TO ${runtime}`,
        );
        await admin.query(
          `GRANT SELECT (id, admission_disabled, admission_generation), UPDATE (id) ON public.users TO ${lockOwner}`,
        );
        await admin.query(
          `GRANT SELECT (id) ON public.projects TO ${lockOwner}`,
        );
        await admin.query(
          `GRANT SELECT (project_id, user_id, role, version), UPDATE (user_id) ON public.project_members TO ${lockOwner}`,
        );
        await admin.query(
          `ALTER FUNCTION public.lock_authoring_membership(uuid, uuid) OWNER TO ${lockOwner}`,
        );
        await admin.query(
          `ALTER FUNCTION public.lock_authoring_memberships(uuid, uuid[]) OWNER TO ${lockOwner}`,
        );
        await admin.query(`REVOKE CREATE ON SCHEMA public FROM ${lockOwner}`);
        await admin.query(
          "UPDATE users SET admission_disabled = true WHERE id = $1",
          [otherTarget.userId],
        );
        await admin.query("COMMIT");
        provisioned = true;
        await expect(
          runtimePool.query(
            "SELECT * FROM public.lock_authoring_membership($1, $2)",
            [lockProject.id, owner.userId],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          runtimePool.query(
            "SELECT * FROM public.lock_authoring_memberships($1, $2)",
            [lockProject.id, [owner.userId]],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await admin.query(
          `GRANT EXECUTE ON FUNCTION public.lock_authoring_membership(uuid, uuid) TO ${runtime}`,
        );
        await admin.query(
          `GRANT EXECUTE ON FUNCTION public.lock_authoring_memberships(uuid, uuid[]) TO ${runtime}`,
        );
        const authority = await runtimePool.connect();
        try {
          expect(
            (await authority.query("SELECT session_user, current_user")).rows,
          ).toEqual([{ session_user: runtime, current_user: runtime }]);
          await authority.query("BEGIN");
          const ownerMembership = await membership(
            lockProject.id,
            owner.userId,
          );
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
          expect(
            (
              await authority.query(
                "SELECT * FROM public.lock_authoring_memberships($1, $2)",
                [
                  lockProject.id,
                  [otherTarget.userId, target.userId, owner.userId],
                ],
              )
            ).rows,
          ).toEqual([
            {
              user_id: owner.userId,
              stored_role: "owner",
              generation: ownerMembership!.version,
              admission_generation: "0",
            },
          ]);
          await expect(
            second.query(
              "SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT",
              [target.userId],
            ),
          ).rejects.toMatchObject({ code: "55P03" });
          await authority.query("SAVEPOINT invalid_participants");
          await expect(
            authority.query(
              "SELECT * FROM public.lock_authoring_memberships($1, $2)",
              [lockProject.id, [owner.userId, owner.userId]],
            ),
          ).rejects.toMatchObject({ code: "P0001" });
          await authority.query("ROLLBACK TO SAVEPOINT invalid_participants");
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
            second.query(
              "SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT",
              [owner.userId],
            ),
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
          await authority.query("ROLLBACK");
          authority.release();
        }
      } finally {
        await runtimePool.end();
        try {
          if (provisioned) {
            await admin.query(
              "UPDATE users SET admission_disabled = false WHERE id = $1",
              [otherTarget.userId],
            );
            const escapedOwner = originalOwner.replaceAll('"', '""');
            await admin.query(
              `ALTER FUNCTION public.lock_authoring_membership(uuid, uuid) OWNER TO "${escapedOwner}"`,
            );
            await admin.query(
              `ALTER FUNCTION public.lock_authoring_memberships(uuid, uuid[]) OWNER TO "${escapedOwner}"`,
            );
            await admin.query(`DROP OWNED BY ${runtime}, ${lockOwner}`);
            await admin.query(`DROP ROLE ${runtime}, ${lockOwner}`);
          } else {
            await admin.query("ROLLBACK");
          }
        } finally {
          admin.release();
        }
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

      // Exercise the actual catalog writer hook with a separate connection.
      // The protected SQL permit/receipt implementation is independently
      // tested in authority-permits.postgres.test.ts; this probe deliberately
      // leaves the database in standalone mode to observe the writer ordering.
      const hookedProject = await left.createProject(owner, {
        name: "Canonical locked authority writer",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        hookedProject.id,
        target.userId,
        "editor",
      );
      const targetStamp = (await membership(hookedProject.id, target.userId))!;
      const selector = randomUUID();
      const observedEvents: string[] = [];
      const hooked = new SharedProjectCatalog(
        first,
        new MemoryTranscriptObjectStore(),
        undefined,
        undefined,
        undefined,
        {
          async begin(actions) {
            expect(actions).toEqual([
              {
                kind: "member-remove",
                project: hookedProject.id,
                user: target.userId,
                generation: targetStamp.version,
                priorRole: "editor",
              },
            ]);
            for (const [sql, params] of [
              [
                "SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT",
                [hookedProject.id],
              ],
              [
                "SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT",
                [target.userId],
              ],
              [
                "SELECT user_id FROM project_members WHERE project_id=$1 AND user_id=$2 FOR UPDATE NOWAIT",
                [hookedProject.id, target.userId],
              ],
            ] as const) {
              await expect(
                second.query(sql, [...params]),
              ).rejects.toMatchObject({ code: "55P03" });
            }
            expect(await membership(hookedProject.id, target.userId)).toEqual(
              targetStamp,
            );
            observedEvents.push("locked before mutation");
            return selector;
          },
          async complete(op) {
            expect(op).toBe(selector);
            expect(
              await membership(hookedProject.id, target.userId),
            ).toBeUndefined();
            observedEvents.push("commit visible");
          },
          async writerFailed() {
            observedEvents.push("writer failed");
          },
        },
      );
      await hooked.removeMember(
        owner,
        hookedProject.id,
        target.userId,
        targetStamp.version,
      );
      expect(observedEvents).toEqual([
        "locked before mutation",
        "commit visible",
      ]);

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
      const ownerBefore = (await membership(project.id, owner.userId))!;
      const targetBefore = (await membership(project.id, target.userId))!;
      const otherBefore = (await membership(project.id, otherTarget.userId))!;
      const competingTransfers = await Promise.allSettled([
        left.transferOwnership(
          owner,
          project.id,
          target.userId,
          ownerBefore.version,
          targetBefore.version,
        ),
        right.transferOwnership(
          owner,
          project.id,
          otherTarget.userId,
          ownerBefore.version,
          otherBefore.version,
        ),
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
      const winner = (await membership(project.id, survivingOwner.userId))!;
      expect(winner.role).toBe("owner");
      expect(winner.version).toBeGreaterThan(
        survivingOwner === target ? targetBefore.version : otherBefore.version,
      );
      expect(await membership(project.id, remainingProducer.userId)).toEqual(
        survivingOwner === target ? otherBefore : targetBefore,
      );
      const demoted = (await membership(project.id, owner.userId))!;
      expect(demoted.role).toBe("administrator");
      expect(demoted.version).toBeGreaterThan(ownerBefore.version);
      expect(demoted.version).not.toBe(winner.version);
      expect(await left.listMembers(owner, project.id)).toHaveLength(3);
      await expect(
        right.changeMemberRole(
          survivingOwner,
          project.id,
          survivingOwner.userId,
          "viewer",
          winner.version,
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
      });
      await expect(
        right.removeMember(
          survivingOwner,
          project.id,
          survivingOwner.userId,
          winner.version,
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
      const transferOwnerBefore = (await membership(
        transferProject.id,
        owner.userId,
      ))!;
      const transferTargetBefore = (await membership(
        transferProject.id,
        target.userId,
      ))!;
      const competingChanges = await Promise.allSettled([
        left.transferOwnership(
          owner,
          transferProject.id,
          target.userId,
          transferOwnerBefore.version,
          transferTargetBefore.version,
        ),
        right.removeMember(
          owner,
          transferProject.id,
          target.userId,
          transferTargetBefore.version,
        ),
      ]);
      expect(
        competingChanges.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(await countOwners(transferProject.id)).toBe(1);
      const finalTarget = await membership(transferProject.id, target.userId);
      if (finalTarget) {
        expect(finalTarget.role).toBe("owner");
        expect(finalTarget.version).toBeGreaterThan(
          transferTargetBefore.version,
        );
        expect(await left.listMembers(owner, transferProject.id)).toHaveLength(
          2,
        );
        await expect(
          right.transferOwnership(
            owner,
            transferProject.id,
            target.userId,
            transferOwnerBefore.version,
            transferTargetBefore.version,
          ),
        ).rejects.toMatchObject({ statusCode: 403 });
      } else {
        expect(await membership(transferProject.id, owner.userId)).toEqual(
          transferOwnerBefore,
        );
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
      const rollbackOwnerBefore = (await membership(
        rollbackProject.id,
        owner.userId,
      ))!;
      const rollbackTargetBefore = (await membership(
        rollbackProject.id,
        target.userId,
      ))!;
      await first.query(
        `ALTER TABLE project_members ADD CONSTRAINT vera49_reject_owner_promotion
         CHECK (NOT (project_id = '${rollbackProject.id}'::uuid
                AND user_id = '${target.userId}'::uuid AND role = 'owner'))`,
      );
      await expect(
        left.transferOwnership(
          owner,
          rollbackProject.id,
          target.userId,
          rollbackOwnerBefore.version,
          rollbackTargetBefore.version,
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "vera49_reject_owner_promotion",
      });
      expect(await countOwners(rollbackProject.id)).toBe(1);
      expect(await membership(rollbackProject.id, owner.userId)).toEqual(
        rollbackOwnerBefore,
      );
      expect(await membership(rollbackProject.id, target.userId)).toEqual(
        rollbackTargetBefore,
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
            if (
              sql.startsWith("SELECT e.user_id, e.observed_at >") &&
              sql.includes("FROM verified_member_emails e JOIN users u")
            ) {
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
      const emailMember = (await membership(emailProject.id, nextAccount.id))!;
      expect(emailMember.role).toBe("editor");
      expect(emailMember.version).toBeGreaterThan(
        (await membership(emailProject.id, owner.userId))!.version,
      );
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
        const acceptedMember = (await membership(
          raceProject.id,
          target.userId,
        ))!;
        expect(acceptedMember.role).toBe("editor");
        expect(acceptedMember.version).toBeGreaterThan(
          (await membership(raceProject.id, owner.userId))!.version,
        );
      } else {
        expect(after.state).toBe("revoked");
        expect(await membership(raceProject.id, target.userId)).toBeUndefined();
      }

      // Two live Producers race the distinct role-change routes from the
      // same member snapshot. Exactly one mutation wins on independent connections.
      const roleProject = await left.createProject(owner, {
        name: "Competing role edits",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        roleProject.id,
        otherTarget.userId,
        "administrator",
      );
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        roleProject.id,
        target.userId,
        "researcher",
      );
      const initialRoleProject = await left.getProjectSummary(
        owner,
        roleProject.id,
      );
      const initialRoleVersion = (await membership(
        roleProject.id,
        target.userId,
      ))!.version;
      const roleRace = await Promise.allSettled([
        left.changeMemberRole(
          owner,
          roleProject.id,
          target.userId,
          "editor",
          initialRoleVersion,
        ),
        right.updateProjectGovernance(otherTarget, roleProject.id, {
          expectedVersion: initialRoleProject.version,
          idempotencyKey: randomUUID(),
          action: {
            type: "set_member_role",
            userId: target.userId,
            role: "viewer",
            expectedMemberVersion: initialRoleVersion,
          },
        }),
      ]);
      expect(
        roleRace.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const actualRole =
        roleRace[0]?.status === "fulfilled" ? "editor" : "viewer";
      for (const result of roleRace) {
        if (result.status === "rejected")
          expect(result.reason).toMatchObject({
            statusCode: 409,
            code: "stale_change",
            current: {
              projectId: roleProject.id,
              userId: target.userId,
              role: actualRole,
              version: initialRoleVersion + 1,
            },
          });
      }
      expect(await membership(roleProject.id, target.userId)).toEqual({
        role: actualRole,
        version: initialRoleVersion + 1,
      });
      expect(
        await right.getOwnMembership(target, roleProject.id),
      ).toMatchObject({ admissionEpoch: 1 });
      expect(
        (await left.getProjectSummary(owner, roleProject.id)).version,
      ).toBe(initialRoleProject.version + 1);

      // #307: removal and old open-join replay serialize on the project.
      // A replay may win before removal, but cannot resurrect membership.
      const openProject = await left.createProject(owner, {
        name: "Removal versus open-join replay",
      });
      await left.updateProjectGovernance(owner, openProject.id, {
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
        action: {
          type: "set_visibility",
          visibility: "open_to_join",
          confirmOpenToJoin: true,
        },
      });
      const oldInvite = await left.createProjectInvitation(
        owner,
        openProject.id,
        {
          handle: targetHandle,
          role: "editor",
          expiresInDays: 7,
          idempotencyKey: randomUUID(),
        },
      );
      const join = { idempotencyKey: randomUUID() };
      await left.joinOpenProject(target, openProject.id, join);
      const openVersion = (await membership(openProject.id, target.userId))!
        .version;
      const removalRace = await Promise.allSettled([
        left.removeMember(owner, openProject.id, target.userId, openVersion),
        right.joinOpenProject(target, openProject.id, join),
        right.decideProjectInvitation(target, oldInvite.id, {
          decision: "accept",
          expectedVersion: oldInvite.version,
          idempotencyKey: randomUUID(),
        }),
      ]);
      expect(removalRace[0]?.status).toBe("fulfilled");
      expect(removalRace[2]?.status).toBe("rejected");
      expect(await membership(openProject.id, target.userId)).toBeUndefined();
      expect(
        (
          await second.query(
            "SELECT last_version, open_join_blocked FROM revoked_project_member_versions WHERE project_id=$1 AND user_id=$2",
            [openProject.id, target.userId],
          )
        ).rows,
      ).toEqual([{ last_version: openVersion + 1, open_join_blocked: true }]);
      await expect(
        right.joinOpenProject(target, openProject.id, join),
      ).rejects.toMatchObject({ statusCode: 404 });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        openProject.id,
        target.userId,
        "editor",
      );
      expect(
        await right.getOwnMembership(target, openProject.id),
      ).toMatchObject({
        version: openVersion + 2,
        admissionEpoch: openVersion + 2,
      });
      await expect(
        right.joinOpenProject(target, openProject.id, join),
      ).rejects.toMatchObject({ statusCode: 409 });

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
          (await membership(demotionProject.id, target.userId))!.version,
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
          ownerBefore.version,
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
        disabled: false,
      });
      expect(granted.generation).toBeGreaterThan(0);
      expect(granted.version).toBeGreaterThan(
        (await catalog.getOwnMembership(actor, personal.id)).version,
      );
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
      // Complete the newly provisioned guest's profile before exercising their
      // normal membership in a second project.
      await catalog.registerVerifiedSubject(
        subject,
        "Guest",
        { email: null, observedAt: new Date() },
        granted.generation,
      );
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
      const secondStamp = (
        await db.query<{ version: number }>(
          "SELECT version FROM project_members WHERE project_id = $1 AND user_id = $2",
          [second.id, granted.userId],
        )
      ).rows[0]!.version;
      expect(secondStamp).toBeGreaterThan(granted.version!);
      await other.removeMember(actor, second.id, granted.userId!, secondStamp);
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
        disabled: false,
      });
      expect(regrant.generation).toBeGreaterThan(removed.generation);
      expect(regrant.version).toBeGreaterThan(secondStamp);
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
      });
      expect(admittedPending.version).toBeGreaterThan(regrant.version!);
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
