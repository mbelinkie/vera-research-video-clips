import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { expect, it } from "vitest";

import { createPostgresCloudDatabase, runCloudMigrations } from "./index.ts";

const url = process.env.CLOUD_DATABASE_TEST_URL;

// The DB trigger boundary is exercised using separate authenticated restricted
// logins. Nothing in this fixture enables a deployed shared catalog.
it.skipIf(!url)(
  "protects anchored permit tuples, immutable receipts and complete transfers on real PostgreSQL",
  async () => {
    const parsed = new URL(url!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera49_test_")
    ) {
      throw new Error("A disposable loopback PostgreSQL database is required");
    }
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `permit_${suffix}`;
    const runtime = `permit_runtime_${suffix}`;
    const broker = `permit_broker_${suffix}`;
    const admin = new Pool({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    });
    const migration = createPostgresCloudDatabase({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    });
    const restricted = (name: string) => {
      const login = new URL(url!);
      login.username = name;
      login.password = "";
      return new Pool({
        connectionString: login.toString(),
        options: `-c search_path=${schema},public`,
      });
    };
    const writer = restricted(runtime);
    const registrar = restricted(broker);
    const [deployment, owner, target, other, project] = Array.from(
      { length: 5 },
      () => randomUUID(),
    );
    let seq = 0;
    const register = async (
      actions: unknown[],
      op = randomUUID(),
      epoch = 1,
      expirySeconds = 60,
    ) => {
      seq++;
      await registrar.query(
        "SELECT register_authority_permit($1,$2,$3,$4,$5,clock_timestamp()+$6::integer*interval '1 second')",
        [
          op,
          seq,
          seq.toString(16).padStart(64, "0"),
          JSON.stringify(actions),
          epoch,
          expirySeconds,
        ],
      );
      return op;
    };
    const change = async (
      op: string,
      action: (c: PoolClient) => Promise<unknown>,
    ) => {
      const c = await writer.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('vera.authority_op',$1,true)", [op]);
        await action(c);
        await c.query("COMMIT");
      } catch (error) {
        await c.query("ROLLBACK");
        throw error;
      } finally {
        c.release();
      }
    };
    const current = async (user: string) =>
      (
        await admin.query<{ role: string; version: number }>(
          "SELECT role,version FROM project_members WHERE project_id=$1 AND user_id=$2",
          [project, user],
        )
      ).rows[0]!;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await runCloudMigrations(migration);
      await admin.query(`CREATE ROLE ${runtime} LOGIN NOINHERIT`);
      await admin.query(`CREATE ROLE ${broker} LOGIN NOINHERIT`);
      await admin.query(
        `GRANT USAGE ON SCHEMA ${schema} TO ${runtime},${broker}`,
      );
      await admin.query(
        `GRANT SELECT,UPDATE,DELETE ON project_members,users,projects TO ${runtime}`,
      );
      await admin.query(
        `GRANT EXECUTE ON FUNCTION register_authority_permit(uuid,bigint,text,jsonb,bigint,timestamptz),revoke_authority_permit(uuid,bigint) TO ${broker}`,
      );
      for (const [i, id] of [owner, target, other].entries()) {
        await admin.query(
          "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES ($1,$2,$3,$3)",
          [id, `fixture:${id}`, `fixture_${i}`],
        );
      }
      await admin.query(
        "INSERT INTO projects(id,name,created_by) VALUES ($1,'Synthetic',$2)",
        [project, owner],
      );
      await admin.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'editor')",
        [project, owner, target, other],
      );
      // Standalone remains compatible before the maintenance owner explicitly
      // enables this fixture's enforcement state.
      await admin.query(
        "UPDATE project_members SET role='researcher' WHERE project_id=$1 AND user_id=$2",
        [project, target],
      );
      await admin.query(
        "UPDATE authority_enforcement_state SET enabled=true,deployment=$1,epoch=1",
        [deployment],
      );
      const member = await current(target!);
      const denial = {
        kind: "member-role",
        project,
        user: target,
        generation: member.version,
        priorRole: member.role,
        nextRole: "editor",
      };
      const update = (c: PoolClient, user = target!) =>
        c.query(
          "UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2",
          [project, user],
        );
      await expect(
        writer.query("SELECT * FROM authority_journal_permits"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        writer.query("UPDATE authority_enforcement_state SET enabled=false"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        registrar.query("DELETE FROM project_members"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        writer.query("SELECT register_authority_permit($1,1,$2,'[]',1,now())", [
          randomUUID(),
          "0".repeat(64),
        ]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(change(randomUUID(), update)).rejects.toThrow(
        "Authority permit unavailable",
      );
      await expect(register([{ ...denial, unexpected: true }])).rejects.toThrow(
        "Invalid role authority action",
      );
      await expect(register([denial, denial])).rejects.toThrow(
        "Duplicate authority action",
      );
      await expect(register([denial], randomUUID(), 2)).rejects.toThrow(
        "Invalid authority permit",
      );
      await expect(register([denial], randomUUID(), 1, -1)).rejects.toThrow(
        "Invalid authority permit",
      );
      const stale = await register([
        { ...denial, generation: denial.generation + 1 },
      ]);
      await expect(change(stale, update)).rejects.toThrow(
        "Authority action not permitted",
      );
      const op = await register([denial]);
      await expect(
        change(op, (c) =>
          c.query(
            "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
            [project, target],
          ),
        ),
      ).rejects.toThrow("Authority action not permitted");
      await change(op, update);
      const changed = await current(target!);
      expect(changed.version).toBeGreaterThan(denial.generation);
      expect(
        (
          await admin.query(
            "SELECT state FROM authority_journal_permits WHERE op=$1",
            [op],
          )
        ).rows,
      ).toEqual([{ state: "consumed" }]);
      expect(
        (
          await admin.query(
            "SELECT action,finalized,resulting_generation::integer AS generation FROM authority_journal_receipts WHERE op=$1",
            [op],
          )
        ).rows,
      ).toEqual([
        { action: denial, finalized: true, generation: changed.version },
      ]);
      await expect(
        writer.query("DELETE FROM authority_journal_receipts WHERE op=$1", [
          op,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        change(op, (c) =>
          c.query(
            "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
            [project, target],
          ),
        ),
      ).rejects.toThrow("Authority permit unavailable");
      const ownerBefore = await current(owner!);
      const transfer = [
        {
          kind: "member-role",
          project,
          user: owner,
          generation: ownerBefore.version,
          priorRole: "owner",
          nextRole: "editor",
        },
        {
          kind: "member-role",
          project,
          user: target,
          generation: changed.version,
          priorRole: changed.role,
          nextRole: "owner",
        },
      ];
      await expect(register(transfer.slice(0, 1))).rejects.toThrow(
        "Incomplete ownership transfer",
      );
      const transferOp = await register(transfer);
      await expect(
        change(transferOp, (c) => update(c, owner!)),
      ).rejects.toThrow("Incomplete authority receipt set");
      expect(await current(owner!)).toEqual(ownerBefore);
      expect(
        (
          await admin.query(
            "SELECT state FROM authority_journal_permits WHERE op=$1",
            [transferOp],
          )
        ).rows,
      ).toEqual([{ state: "pending" }]);
      await change(transferOp, async (c) => {
        await update(c, owner!);
        await c.query(
          "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
          [project, target],
        );
      });
      expect((await current(target!)).role).toBe("owner");
      expect(
        (
          await admin.query(
            "SELECT count(*)::integer AS count FROM authority_journal_receipts WHERE op=$1 AND finalized",
            [transferOp],
          )
        ).rows,
      ).toEqual([{ count: 2 }]);
      const removed = await current(other!);
      const removeAction = {
        kind: "member-remove",
        project,
        user: other,
        generation: removed.version,
        priorRole: removed.role,
      };
      const revokeOp = await register([removeAction]);
      expect(
        (
          await registrar.query(
            "SELECT revoke_authority_permit($1,1) AS revoked",
            [revokeOp],
          )
        ).rows,
      ).toEqual([{ revoked: true }]);
      const remove = (c: PoolClient) =>
        c.query(
          "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
          [project, other],
        );
      await expect(change(revokeOp, remove)).rejects.toThrow(
        "Authority permit unavailable",
      );
      const removeOp = await register([removeAction]);
      await change(removeOp, remove);
      const { rows } = await admin.query<{ generation: number }>(
        "SELECT resulting_generation::integer AS generation FROM authority_journal_receipts WHERE op=$1",
        [removeOp],
      );
      expect(rows[0]!.generation).toBeGreaterThan(removed.version);
      expect(
        (
          await admin.query(
            "SELECT last_version AS generation FROM revoked_project_member_versions WHERE project_id=$1 AND user_id=$2",
            [project, other],
          )
        ).rows,
      ).toEqual(rows);
      await expect(
        writer.query("DELETE FROM projects WHERE id=$1", [project]),
      ).rejects.toThrow("Shared project closure is unavailable");
    } finally {
      await writer.end();
      await registrar.end();
      await migration.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS ${runtime},${broker}`);
      await admin.end();
    }
  },
  60_000,
);
