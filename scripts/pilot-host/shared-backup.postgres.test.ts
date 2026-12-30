// Starts its own throwaway cluster: the fixture creates the exact role names.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { LocalTranscriptObjectStore } from "../../packages/storage/src/index.ts";
import {
  backupSharedPilot,
  restoreSharedPilotCandidate,
  verifySharedPilotCandidate,
} from "../pilot-data.ts";
import { hasPostgres, startDisposablePostgres } from "./disposable-postgres.ts";
import type { AdmissionFence } from "./shared-admission-fence.ts";
import { sharedPrincipalNames } from "./shared-backup-inventory.ts";

const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
it.skipIf(!hasPostgres)(
  "captures one real dual-schema dump, retained owner/ACLs, sequence, trigger, catalog and archived asset bytes",
  async () => {
    const server = await startDisposablePostgres();
    const url = server.url("operator", "vera50_test_shared_backup_live");
    const bootstrap = new Pool({
      connectionString: server.url("operator", "postgres"),
      max: 1,
    });
    await bootstrap.query("CREATE DATABASE vera50_test_shared_backup_live");
    await bootstrap.end();
    const pool = new Pool({ connectionString: url, max: 1 });
    const root = await mkdtemp(join(tmpdir(), "vera-shared-backup-"));
    try {
      const identity = (
        await pool.query<{
          systemIdentifier: string;
          databaseName: string;
          databaseOid: string;
        }>(`
      SELECT system_identifier::text AS "systemIdentifier",current_database() AS "databaseName",
        d.oid::text AS "databaseOid"
      FROM pg_control_system() CROSS JOIN pg_database d WHERE datname=current_database()`)
      ).rows[0]!;
      if (
        (
          await pool.query(
            "SELECT rolname FROM pg_roles WHERE rolname=ANY($1)",
            [sharedPrincipalNames],
          )
        ).rowCount
      )
        throw new Error("Not a fresh isolated backup fixture");
      for (const name of sharedPrincipalNames)
        await pool.query(
          `CREATE ROLE "${name}" NOINHERIT ${name === "vera_authority_maintenance" ? "LOGIN" : "NOLOGIN"}`,
        );
      for (const owner of [
        "vera_catalog_owner",
        "vera_authoring_owner",
        "vera_catalog_lock_owner",
        "vera_authority_state_owner",
      ])
        await pool.query(
          `GRANT "${owner}" TO vera_authority_maintenance WITH ADMIN FALSE, INHERIT FALSE, SET TRUE`,
        );
      await pool.query(`REVOKE ALL ON DATABASE "${identity.databaseName}" FROM PUBLIC;
      GRANT CONNECT ON DATABASE "${identity.databaseName}" TO vera_authority_maintenance;
      ALTER ROLE vera_authority_maintenance IN DATABASE "${identity.databaseName}" SET statement_timeout='12s';
      ALTER SCHEMA public OWNER TO vera_catalog_owner;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO vera_authoring_runtime;
      CREATE SCHEMA stt_authoring AUTHORIZATION vera_authoring_owner;
      GRANT USAGE ON SCHEMA stt_authoring TO vera_authoring_runtime;
      CREATE TABLE public.projects(id uuid PRIMARY KEY);
      CREATE TABLE public.users(id uuid PRIMARY KEY, admission_disabled boolean NOT NULL, admission_generation bigint NOT NULL);
      CREATE TABLE public.project_members(project_id uuid NOT NULL,user_id uuid NOT NULL,role text NOT NULL,version integer NOT NULL);
      CREATE TABLE public.revoked_project_member_versions(project_id uuid NOT NULL,user_id uuid NOT NULL,last_version integer NOT NULL);
      CREATE TABLE public.transcript_artifacts(object_key text,object_version_id text,sha256 text,byte_size bigint);
      ALTER TABLE public.projects OWNER TO vera_catalog_owner;
      GRANT SELECT(id) ON public.projects TO vera_authoring_runtime;
      CREATE TABLE stt_authoring.history(id bigserial PRIMARY KEY, document_json text NOT NULL);
      ALTER TABLE stt_authoring.history OWNER TO vera_authoring_owner;
      GRANT SELECT ON stt_authoring.history TO vera_authoring_runtime;
      CREATE FUNCTION stt_authoring.keep_history() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$ BEGIN RETURN NEW; END $$;
      ALTER FUNCTION stt_authoring.keep_history() OWNER TO vera_authoring_owner;
      REVOKE ALL ON FUNCTION stt_authoring.keep_history() FROM PUBLIC;
      CREATE TRIGGER keep_history BEFORE INSERT ON stt_authoring.history FOR EACH ROW EXECUTE FUNCTION stt_authoring.keep_history();`);
      const objectRoot = join(root, "objects");
      const retainedPicturesRoot = join(root, "pictures");
      await mkdir(objectRoot, { mode: 0o700 });
      await mkdir(retainedPicturesRoot, { mode: 0o700 });
      const store = new LocalTranscriptObjectStore(objectRoot);
      const bytes = Buffer.from("synthetic research original");
      const stored = await store.put({
        key: "synthetic/research",
        bytes,
        contentType: "text/plain",
        sha256: sha(bytes),
      });
      await pool.query(
        "INSERT INTO public.transcript_artifacts VALUES ($1,$2,$3,$4)",
        [stored.key, stored.versionId, stored.sha256, bytes.length],
      );
      const project = randomUUID();
      const user = randomUUID();
      await pool.query("INSERT INTO public.projects VALUES ($1)", [project]);
      await pool.query("INSERT INTO public.users VALUES ($1,false,4)", [user]);
      await pool.query(
        "INSERT INTO public.project_members VALUES ($1,$2,'editor',5)",
        [project, user],
      );
      const images = [
        Buffer.from("archived synthetic picture"),
        Buffer.from("current synthetic picture"),
      ];
      const pins = [];
      for (const image of images) {
        const revision = randomUUID();
        const pin = {
          researchProjectId: project,
          revisionId: revision,
          ownerKind: "quote",
          ownerId: randomUUID(),
          original: { sha256: sha(image), byteCount: image.length },
        };
        const dir = join(retainedPicturesRoot, project, revision);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, pin.original.sha256), image, { mode: 0o600 });
        await pool.query(
          "INSERT INTO stt_authoring.history(document_json) VALUES ($1)",
          [
            JSON.stringify({
              slots: [{ payload: { researchQuotePicture: pin } }],
            }),
          ],
        );
        pins.push(pin);
      }
      const deployment = randomUUID();
      const fence: AdmissionFence = {
        format: 1,
        mode: "closed",
        operation: randomUUID(),
        deployment,
        epoch: 2,
        database: {
          systemIdentifier: identity.systemIdentifier,
          databaseOid: identity.databaseOid,
          databaseName: identity.databaseName,
        },
      };
      const input = {
        operatorUrl: url,
        operatorLogin: "operator",
        fence,
        checkpoint: {
          deployment,
          sequence: 1,
          head: "a".repeat(64),
          ceiling: 20,
        },
        releases: { research: "b".repeat(40), authoring: "c".repeat(40) },
        objectRoot,
        retainedPicturesRoot,
        destination: join(root, "backup"),
      };
      const result = await backupSharedPilot(input);
      const manifest = result.manifest;
      expect(manifest.schemas).toEqual(["public", "stt_authoring"]);
      expect(manifest.inventory.roleAcl.roles).toHaveLength(9);
      expect(manifest.inventory.roleAcl.memberships).toHaveLength(4);
      expect(manifest.inventory.roleAcl.databaseSettings).toEqual([
        {
          database: identity.databaseName,
          role: "vera_authority_maintenance",
          setconfig: ["statement_timeout=12s"],
        },
      ]);
      expect(manifest.inventory.schema.triggers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "keep_history" }),
        ]),
      );
      expect(manifest.inventory.data.sequenceStates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "history_id_seq",
            state: [{ last_value: "2", is_called: true }],
          }),
        ]),
      );
      expect(manifest.assets.pictures.map((p) => p.sha256).sort()).toEqual(
        images.map(sha).sort(),
      );
      for (const picture of manifest.assets.pictures)
        expect(sha(await readFile(join(input.destination, picture.file)))).toBe(
          picture.sha256,
        );
      expect(manifest.assets.objects).toHaveLength(1);
      expect(
        await readFile(
          join(input.destination, manifest.assets.objects[0]!.file),
        ),
      ).toEqual(bytes);
      const dump = join(input.destination, "catalog.dump");
      const list = execFileSync("pg_restore", ["--list", dump], {
        encoding: "utf8",
      });
      expect(list).toMatch(/TABLE DATA public projects/);
      expect(list).toMatch(/TABLE DATA stt_authoring history/);
      expect(list).toMatch(/SEQUENCE SET stt_authoring history_id_seq/);
      expect(list).toMatch(/TRIGGER stt_authoring history keep_history/);
      expect(list).toMatch(/ACL public COLUMN projects\.id/);
      expect(list).toMatch(/ACL stt_authoring TABLE history/);
      const sql = execFileSync(
        "pg_restore",
        ["--schema-only", "--file=-", dump],
        { encoding: "utf8" },
      );
      expect(sql).toMatch(
        /ALTER TABLE public.projects OWNER TO vera_catalog_owner/,
      );
      expect(sql).toMatch(
        /ALTER TABLE stt_authoring.history OWNER TO vera_authoring_owner/,
      );
      expect(
        sha(await readFile(join(input.destination, "manifest.json"))),
      ).toBe(result.manifestDigest);
      // Restore the actual dump to a fresh physical candidate, not over the
      // original database. Its globals are independently pre-provisioned.
      const candidateName = "vera50_test_shared_backup_candidate";
      await pool.query(`CREATE DATABASE "${candidateName}"`);
      await pool.query(`REVOKE ALL ON DATABASE "${candidateName}" FROM PUBLIC;
        GRANT CONNECT ON DATABASE "${candidateName}" TO vera_authority_maintenance`);
      const targetUrl = new URL(url);
      targetUrl.pathname = "/" + candidateName;
      const candidatePool = new Pool({
        connectionString: targetUrl.toString(),
        max: 1,
      });
      try {
        const { rows } = await candidatePool.query<{ oid: string }>(
          "SELECT oid::text FROM pg_database WHERE datname=current_database()",
        );
        const candidateFence: AdmissionFence = {
          ...fence,
          database: {
            ...fence.database,
            databaseName: candidateName,
            databaseOid: rows[0]!.oid,
          },
        };
        const stage = {
          sourceRoot: input.destination,
          manifest,
          originalFence: fence,
          candidateFence,
          operatorUrl: targetUrl.toString(),
          operatorLogin: "operator",
          candidateRoot: join(root, "candidate"),
          approved: {
            roleAclDigest: manifest.roleAclDigest,
            schemaDigest: manifest.schemaDigest,
          },
        };
        await expect(restoreSharedPilotCandidate(stage)).rejects.toThrow();
        await pool.query(
          `ALTER ROLE vera_authority_maintenance IN DATABASE "${candidateName}" SET statement_timeout='12s'`,
        );
        // The dump explicitly creates public with its captured owner.
        // Only this isolated fixture provisions the empty namespace.
        await expect(restoreSharedPilotCandidate(stage)).rejects.toThrow();
        await candidatePool.query("DROP SCHEMA public");
        await expect(
          restoreSharedPilotCandidate({
            ...stage,
            approved: { ...stage.approved, roleAclDigest: "0".repeat(64) },
          }),
        ).rejects.toThrow();
        await expect(
          restoreSharedPilotCandidate({
            ...stage,
            candidateFence: {
              ...candidateFence,
              database: { ...candidateFence.database, databaseOid: "999" },
            },
          }),
        ).rejects.toThrow();
        await restoreSharedPilotCandidate(stage);
        const evidence = await verifySharedPilotCandidate(stage);
        expect(evidence).toMatch(/^[a-f0-9]{64}$/);
        await expect(restoreSharedPilotCandidate(stage)).rejects.toThrow();
        expect(await verifySharedPilotCandidate(stage)).toBe(evidence);
        const extra = join(stage.candidateRoot, "pictures", "unlisted");
        await writeFile(extra, "unexpected", { mode: 0o600 });
        await expect(verifySharedPilotCandidate(stage)).rejects.toThrow();
        await rm(extra);
        expect(await verifySharedPilotCandidate(stage)).toBe(evidence);
        expect(
          (
            await candidatePool.query(
              "SELECT count(*)::int AS n FROM stt_authoring.history",
            )
          ).rows[0]?.n,
        ).toBe(2);
        const savedPicture = manifest.assets.pictures[0]!;
        const savedPath = join(
          stage.candidateRoot,
          "pictures",
          savedPicture.project,
          savedPicture.revision,
          savedPicture.sha256,
        );
        await writeFile(savedPath, Buffer.alloc(savedPicture.byteCount));
        await expect(verifySharedPilotCandidate(stage)).rejects.toThrow();
        expect(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM stt_authoring.history",
            )
          ).rows[0]?.n,
        ).toBe(2);
      } finally {
        await candidatePool.end();
        await pool.query(`DROP DATABASE "${candidateName}"`);
      }
      // #1239: the same copy while both services run and people keep saving.
      const runtime = [
        "vera_catalog_runtime",
        "vera_authoring_runtime",
        "vera_authority_journal_broker",
      ];
      const attempt = (name: string, during: () => Promise<unknown>) =>
        backupSharedPilot({
          ...input,
          destination: join(root, name),
          live: async (snapshotId) => {
            expect(snapshotId).toMatch(/^[0-9A-F-]+$/u);
            await during();
          },
        });
      const nothing = async () => undefined;
      await expect(attempt("live-closed", nothing)).rejects.toThrow();
      await pool.query(
        `GRANT CONNECT ON DATABASE "${identity.databaseName}" TO ${runtime.join(",")}`,
      );
      for (const name of runtime.slice(1))
        await pool.query(`ALTER ROLE ${name} LOGIN`);
      await expect(attempt("live-half-open", nothing)).rejects.toThrow();
      await pool.query(`ALTER ROLE ${runtime[0]} LOGIN`);
      await expect(
        backupSharedPilot({ ...input, destination: join(root, "not-closed") }),
      ).rejects.toThrow();
      // Another connection saves after the snapshot, and takes a number.
      const other = new Pool({ connectionString: url, max: 1 });
      try {
        const live = await attempt("live", () =>
          other.query(
            "INSERT INTO stt_authoring.history(document_json) VALUES ('{}')",
          ),
        );
        // Recorded as closed, so a restore compares it like any other backup.
        expect(live.manifest.roleAclDigest).toBe(manifest.roleAclDigest);
        expect(live.manifest.schemaDigest).toBe(manifest.schemaDigest);
        expect(live.manifest.inventory.data.tables).toEqual(
          manifest.inventory.data.tables,
        );
        const [sequence] = live.manifest.inventory.data.sequenceStates;
        expect(sequence!.state).toEqual([{ last_value: "3", is_called: true }]);
        const restored = execFileSync(
          "pg_restore",
          ["--data-only", "--file=-", join(root, "live", "catalog.dump")],
          { encoding: "utf8" },
        );
        expect(restored).toContain("history_id_seq', 3, true)");
        // A file deleted after the snapshot: this backup fails.
        await expect(
          attempt("live-deleted", () =>
            store.deleteVersion(stored.key, stored.versionId),
          ),
        ).rejects.toThrow();
        await store.restoreVerifiedVersion({
          key: stored.key,
          versionId: stored.versionId,
          bytes,
          sha256: stored.sha256,
          contentType: "text/plain",
        });
      } finally {
        await other.end();
      }
      for (const name of runtime)
        await pool.query(`ALTER ROLE ${name} NOLOGIN`);
      await pool.query(
        `REVOKE CONNECT ON DATABASE "${identity.databaseName}" FROM ${runtime.join(",")}`,
      );
      const archived = pins[0]!;
      await rm(
        join(
          retainedPicturesRoot,
          project,
          archived.revisionId,
          archived.original.sha256,
        ),
      );
      await expect(
        backupSharedPilot({ ...input, destination: join(root, "missing") }),
      ).rejects.toThrow();
      // Restore the archived fixture bytes before isolating the role guard.
      await writeFile(
        join(
          retainedPicturesRoot,
          project,
          archived.revisionId,
          archived.original.sha256,
        ),
        images[0]!,
        { mode: 0o600 },
      );
      await pool.query("ALTER ROLE vera_authority_candidate LOGIN");
      await expect(
        backupSharedPilot({ ...input, destination: join(root, "unsafe-role") }),
      ).rejects.toThrow();
      await pool.query(
        "ALTER ROLE vera_authority_candidate NOLOGIN; GRANT USAGE ON SCHEMA public TO PUBLIC",
      );
      await expect(
        backupSharedPilot({
          ...input,
          destination: join(root, "public-schema"),
        }),
      ).rejects.toThrow();
    } finally {
      await pool.end();
      server.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
