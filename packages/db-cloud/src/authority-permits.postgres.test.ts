import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "../../catalog/src/index.ts";
import { deliverRegistrationMail } from "../../../apps/cloud-api/src/registration-mail.ts";
import { MemoryTranscriptObjectStore } from "../../storage/src/index.ts";

import {
  hasPostgres,
  startDisposablePostgres,
} from "../../../scripts/pilot-host/disposable-postgres.ts";
import { createPostgresCloudDatabase, runCloudMigrations } from "./index.ts";

// The DB trigger boundary is exercised using separate authenticated restricted
// logins. Nothing in this fixture enables a deployed shared catalog.
it.skipIf(!hasPostgres)(
  "protects anchored permit tuples, immutable receipts and complete transfers on real PostgreSQL",
  async () => {
    const server = await startDisposablePostgres();
    const url = server.url("operator", "postgres");
    const suffix = randomUUID().replaceAll("-", "");
    const schema = `permit_${suffix}`;
    const runtime = `permit_runtime_${suffix}`;
    const broker = `permit_broker_${suffix}`;
    const stateOwner = `permit_owner_${suffix}`;
    const admin = new Pool({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    });
    const migration = createPostgresCloudDatabase({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    });
    const restricted = (name: string) => {
      const login = new URL(url);
      login.username = name;
      login.password = "";
      return new Pool({
        connectionString: login.toString(),
        options: `-c search_path=${schema},public`,
      });
    };
    const writer = restricted(runtime);
    const registrar = restricted(broker);
    const writerUrl = new URL(url);
    writerUrl.username = runtime;
    writerUrl.password = "";
    const catalogDb = createPostgresCloudDatabase({
      connectionString: writerUrl.toString(),
      options: `-c search_path=${schema},public`,
    });
    const [deployment, owner, target, other, project] = Array.from(
      { length: 5 },
      () => randomUUID(),
    );
    let seq = 0;
    const brokerQuery = async (
      sql: string,
      values: unknown[],
      boundDeployment = deployment,
    ) => {
      const c = await registrar.connect();
      try {
        await c.query("BEGIN");
        await c.query(
          "SELECT set_config('vera.authority_deployment',$1,true)",
          [boundDeployment],
        );
        const result = await c.query(sql, values);
        await c.query("COMMIT");
        return result;
      } catch (error) {
        await c.query("ROLLBACK");
        throw error;
      } finally {
        c.release();
      }
    };
    const register = async (
      actions: unknown[],
      op = randomUUID(),
      epoch = 1,
      expirySeconds = 60,
      boundDeployment = deployment,
    ) => {
      seq++;
      await brokerQuery(
        "SELECT register_authority_permit($1,$2,$3,$4,$5,clock_timestamp()+$6::integer*interval '1 second')",
        [
          op,
          seq,
          seq.toString(16).padStart(64, "0"),
          JSON.stringify(actions),
          epoch,
          expirySeconds,
        ],
        boundDeployment,
      );
      return op;
    };
    const readReceipt = async (
      op: string,
      actions: unknown[],
      sequence: number,
      overrides: { deployment?: string; hash?: string; epoch?: number } = {},
      pool = registrar,
    ) =>
      (
        await pool.query(
          "SELECT read_committed_authority_receipts($1,$2,$3,$4,$5,$6) AS proof",
          [
            op,
            overrides.deployment ?? deployment,
            sequence,
            overrides.hash ?? sequence.toString(16).padStart(64, "0"),
            overrides.epoch ?? 1,
            JSON.stringify(actions),
          ],
        )
      ).rows[0]!.proof;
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
      await admin.query(`CREATE ROLE ${stateOwner} NOLOGIN NOINHERIT`);
      // Review the proposed receipt-only EXECUTE with its intended restricted
      // SECURITY DEFINER owner, not the migration's superuser identity.
      await admin.query(
        `GRANT USAGE,CREATE ON SCHEMA ${schema} TO ${stateOwner}`,
      );
      await admin.query(
        `ALTER TABLE authority_journal_permits OWNER TO ${stateOwner};
         ALTER TABLE authority_journal_receipts OWNER TO ${stateOwner};
         ALTER FUNCTION read_committed_authority_receipts(uuid,uuid,bigint,text,bigint,jsonb) OWNER TO ${stateOwner};
         REVOKE CREATE ON SCHEMA ${schema} FROM ${stateOwner}`,
      );
      await admin.query(
        `GRANT USAGE ON SCHEMA ${schema} TO ${runtime},${broker}`,
      );
      await admin.query(
        `GRANT SELECT,UPDATE,DELETE ON project_members,users,projects TO ${runtime}`,
      );
      await admin.query(
        `GRANT EXECUTE ON FUNCTION register_authority_permit(uuid,bigint,text,jsonb,bigint,timestamptz),revoke_authority_permit(uuid,bigint),read_committed_authority_receipts(uuid,uuid,bigint,text,bigint,jsonb) TO ${broker}`,
      );
      const receiptSignature =
        "read_committed_authority_receipts(uuid,uuid,bigint,text,bigint,jsonb)";
      expect(
        (
          await admin.query(
            `SELECT r.rolname AS owner, p.prosecdef AS definer, p.proconfig AS config,
             r.rolcanlogin AS login, r.rolsuper AS superuser,
             (SELECT array_agg(CASE WHEN acl.grantee=0 THEN 'PUBLIC' ELSE g.rolname::text END ORDER BY g.rolname)
               FROM pg_catalog.aclexplode(p.proacl) acl
               LEFT JOIN pg_catalog.pg_roles g ON g.oid=acl.grantee
               WHERE acl.privilege_type='EXECUTE' AND acl.grantee<>p.proowner) AS grantees
           FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
           WHERE p.oid=$1::regprocedure`,
            [receiptSignature],
          )
        ).rows,
      ).toEqual([
        {
          owner: stateOwner,
          definer: true,
          config: ["search_path=pg_catalog, pg_temp"],
          login: false,
          superuser: false,
          grantees: [broker],
        },
      ]);
      const ownerSubject = `cognito:fixture#${owner}`;
      for (const [i, id] of [owner, target, other].entries()) {
        await admin.query(
          "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES ($1,$2,$3,$3)",
          [id, i === 0 ? ownerSubject : `fixture:${id}`, `fixture_${i}`],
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
      // New-user admission is intentionally an INSERT, never re-admission by
      // UPDATE. Exercise the actual catalog through the restricted login.
      await admin.query(`
        GRANT INSERT ON users,project_members TO ${runtime};
        GRANT SELECT,UPDATE ON pilot_admission_clock TO ${runtime};
        GRANT SELECT ON verified_member_emails,chrome_capture_connections TO ${runtime};
        GRANT SELECT,INSERT,UPDATE,DELETE ON account_registration_requests,
          account_registration_mail,account_registration_attempts,
          account_registration_rate_lock,account_registration_password_links TO ${runtime};
      `);
      const ownerActor = { userId: owner!, externalSubject: ownerSubject };
      const authorityBroker = {
        begin: vi.fn(async () => {
          throw new Error("Unexpected authority action");
        }),
        complete: vi.fn(async () => {}),
        writerFailed: vi.fn(async () => {}),
      };
      const catalog = new SharedProjectCatalog(
        catalogDb,
        new MemoryTranscriptObjectStore(),
        undefined,
        undefined,
        undefined,
        authorityBroker,
        { ownerSubject },
      );
      expect(catalog.accountRegistrationSupported).toBe(true);
      const secondProject = randomUUID();
      await admin.query(
        "INSERT INTO projects(id,name,created_by) VALUES ($1,'Second project',$2)",
        [secondProject, owner],
      );
      await admin.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')",
        [secondProject, owner],
      );
      const requests = catalog.accountRegistrationRequests;
      const submitted = await requests.submit(
        { displayName: "New Person", email: "new@example.test" },
        "source",
      );
      if (submitted.kind !== "new") throw new Error("Expected new request");
      const choices = {
        projects: [
          { projectId: project!, role: "researcher" },
          { projectId: secondProject, role: "administrator" },
        ],
        canStartProjects: true,
      };
      const subject = `cognito:fixture#${randomUUID()}`;
      const intent = await requests.prepareApproval(
        ownerActor,
        submitted.id,
        choices,
      );
      await expect(
        catalog.finishAccountRegistration(
          ownerActor,
          submitted.id,
          intent.revision,
          `cognito:fixture#${owner}`,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.finishAccountRegistration(
          ownerActor,
          submitted.id,
          intent.revision,
          subject,
        ),
      ).resolves.toMatchObject({ state: "approved" });
      await expect(
        catalog.finishAccountRegistration(
          ownerActor,
          submitted.id,
          intent.revision,
          subject,
        ),
      ).resolves.toMatchObject({ state: "approved" });
      const admitted = (
        await admin.query(
          "SELECT id, display_name, can_start_projects, profile_pending, admission_disabled, admission_generation::integer AS generation FROM users WHERE external_subject=$1",
          [subject],
        )
      ).rows;
      expect(admitted).toEqual([
        {
          id: expect.any(String),
          display_name: "New Person",
          can_start_projects: true,
          profile_pending: false,
          admission_disabled: false,
          generation: expect.any(Number),
        },
      ]);
      expect(admitted[0]!.generation).toBeGreaterThan(0);
      expect(
        (
          await admin.query(
            "SELECT project_id,role FROM project_members WHERE user_id=$1",
            [admitted[0]!.id],
          )
        ).rows,
      ).toEqual(
        expect.arrayContaining([
          { project_id: project, role: "researcher" },
          { project_id: secondProject, role: "administrator" },
        ]),
      );
      expect(
        (
          await admin.query(
            "SELECT project_id FROM project_members WHERE user_id=$1",
            [admitted[0]!.id],
          )
        ).rows,
      ).toHaveLength(2);
      await expect(
        writer.query(
          "UPDATE users SET admission_generation=admission_generation+1 WHERE id=$1",
          [admitted[0]!.id],
        ),
      ).rejects.toThrow("Shared admission grant is unavailable");
      const existing = await requests.submit(
        { displayName: "Another", email: "another@example.test" },
        "source",
      );
      if (existing.kind !== "new") throw new Error("Expected new request");
      const existingIntent = await requests.prepareApproval(
        ownerActor,
        existing.id,
        choices,
      );
      await expect(
        catalog.finishAccountRegistration(
          ownerActor,
          existing.id,
          existingIntent.revision,
          subject,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(authorityBroker.begin).not.toHaveBeenCalled();
      expect(authorityBroker.complete).not.toHaveBeenCalled();
      const send = vi.fn(
        async (_message: {
          id: string;
          to: string;
          subject: string;
          text: string;
        }) => {},
      );
      await deliverRegistrationMail(
        requests,
        ownerActor,
        "owner@example.test",
        "Owner",
        "https://vera.example",
        { send },
      );
      const approvalMail = send.mock.calls
        .map(([m]) => m)
        .find((m) => m.subject === "Your VERA account is ready")!;
      expect(approvalMail.to).toBe("new@example.test");
      expect(approvalMail.text).toContain("Owner added you to");
      expect(approvalMail.text).toContain("Second project as a Producer");
      expect(approvalMail.text).toContain("You can start your own projects");
      const token = /#([\w-]+)/u.exec(approvalMail.text)![1]!;
      expect(
        send.mock.calls.some(
          ([m]) =>
            m.to === "owner@example.test" &&
            m.text.includes("/?account-review=" + submitted.id),
        ),
      ).toBe(true);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const stored = (
        await admin.query(
          "SELECT token_hash FROM account_registration_password_links WHERE request_id=$1",
          [submitted.id],
        )
      ).rows[0]!;
      expect(stored.token_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(stored.token_hash).not.toContain(token);
      const password = vi.fn(async () => {});
      await admin.query(
        "UPDATE account_registration_password_links SET expires_at=now()-interval '1 second' WHERE request_id=$1",
        [submitted.id],
      );
      await expect(
        requests.choosePassword(token, "syntheticPassword", password),
      ).rejects.toMatchObject({ statusCode: 410 });
      expect(password).not.toHaveBeenCalled();
      await admin.query(
        "UPDATE account_registration_password_links SET expires_at=now()+interval '7 days' WHERE request_id=$1",
        [submitted.id],
      );
      await requests.choosePassword(token, "syntheticPassword", password);
      await expect(
        requests.choosePassword(token, "syntheticPassword", password),
      ).rejects.toMatchObject({ statusCode: 410 });
      expect(password).toHaveBeenCalledTimes(1);
      expect(password).toHaveBeenCalledWith({
        requestId: submitted.id,
        subject,
        email: "new@example.test",
        password: "syntheticPassword",
      });
      const newActor = { userId: admitted[0]!.id, externalSubject: subject };
      expect(await requests.needsFirstVisit(newActor)).toBe(true);
      expect(await requests.needsFirstVisit(ownerActor)).toBe(false);
      await requests.finishFirstVisit(newActor);
      expect(await requests.needsFirstVisit(newActor)).toBe(false);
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
      await expect(
        register([denial], randomUUID(), 1, 60, randomUUID()),
      ).rejects.toThrow("Invalid authority permit");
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
      const receiptSequence = seq;
      await expect(
        readReceipt(op, [denial], receiptSequence),
      ).resolves.toBeNull();
      await expect(
        readReceipt(op, [denial], receiptSequence, {}, writer),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        registrar.query("SELECT * FROM authority_journal_receipts"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        change(op, (c) =>
          c.query(
            "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
            [project, target],
          ),
        ),
      ).rejects.toThrow("Authority action not permitted");
      // Even if EXECUTE were accidentally granted to a writer, a completed
      // receipt in that writer's still-uncommitted transaction is not proof.
      await admin.query(
        `GRANT EXECUTE ON FUNCTION ${receiptSignature} TO ${runtime}`,
      );
      try {
        await change(op, async (c) => {
          await update(c);
          await c.query("SET CONSTRAINTS ALL IMMEDIATE");
          expect(
            (
              await c.query(
                `SELECT ${receiptSignature.split("(")[0]}($1,$2,$3,$4,$5,$6) AS proof`,
                [
                  op,
                  deployment,
                  receiptSequence,
                  receiptSequence.toString(16).padStart(64, "0"),
                  1,
                  JSON.stringify([denial]),
                ],
              )
            ).rows,
          ).toEqual([{ proof: null }]);
          await expect(
            readReceipt(op, [denial], receiptSequence),
          ).resolves.toBeNull();
        });
      } finally {
        await admin.query(
          `REVOKE EXECUTE ON FUNCTION ${receiptSignature} FROM ${runtime}`,
        );
      }
      const changed = await current(target!);
      expect(changed.version).toBeGreaterThan(denial.generation);
      const exactProof = await readReceipt(op, [denial], receiptSequence);
      expect(exactProof).toEqual({
        op,
        deployment,
        sequence: receiptSequence,
        hash: receiptSequence.toString(16).padStart(64, "0"),
        epoch: 1,
        writerXid: expect.stringMatching(/^[1-9][0-9]*$/u),
        receipts: [{ index: 0, action: denial, generation: changed.version }],
      });
      await expect(
        readReceipt(op, [denial], receiptSequence + 1),
      ).resolves.toBeNull();
      await expect(
        readReceipt(op, [denial], receiptSequence, {
          deployment: randomUUID(),
        }),
      ).resolves.toBeNull();
      await expect(
        readReceipt(op, [denial], receiptSequence, { hash: "0".repeat(64) }),
      ).resolves.toBeNull();
      await expect(
        readReceipt(op, [denial], receiptSequence, { epoch: 2 }),
      ).resolves.toBeNull();
      await expect(
        readReceipt(op, [{ ...denial, nextRole: "viewer" }], receiptSequence),
      ).resolves.toBeNull();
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
      const transferSequence = seq;
      await expect(
        change(transferOp, (c) => update(c, owner!)),
      ).rejects.toThrow("Incomplete authority receipt set");
      expect(await current(owner!)).toEqual(ownerBefore);
      await expect(
        readReceipt(transferOp, transfer, transferSequence),
      ).resolves.toBeNull();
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
        (await readReceipt(transferOp, transfer, transferSequence)).receipts,
      ).toEqual([
        {
          index: 0,
          action: transfer[0],
          generation: (await current(owner!)).version,
        },
        {
          index: 1,
          action: transfer[1],
          generation: (await current(target!)).version,
        },
      ]);
      await expect(
        readReceipt(transferOp, transfer.slice(0, 1), transferSequence),
      ).resolves.toBeNull();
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
          await brokerQuery(
            "SELECT revoke_authority_permit($1,1) AS revoked",
            [revokeOp],
            randomUUID(),
          )
        ).rows,
      ).toEqual([{ revoked: false }]);
      expect(
        (
          await brokerQuery("SELECT revoke_authority_permit($1,1) AS revoked", [
            revokeOp,
          ])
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
      await catalogDb.close();
      await writer.end();
      await registrar.end();
      await migration.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(
        `DROP ROLE IF EXISTS ${runtime},${broker},${stateOwner}`,
      );
      await admin.end();
      server.stop();
    }
  },
  60_000,
);
