/** Opt-in rehearsal. Set VERA268_TEST_PG_ADMIN_URL to a disposable loopback
 * cluster administrator and VERA53_TEST_PG_BIN to its client tool directory.
 */
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Pool } from "pg";
import { expect, it } from "vitest";

import {
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import {
  createOperatorApi,
  OperatorCounters,
} from "../../apps/cloud-api/src/pilot-operations.ts";
import {
  changeAccess,
  writeAccessIntent,
} from "../../scripts/pilot-host/access-intent.ts";
import { createKeyFile } from "../../scripts/pilot-host/backup-crypto.ts";
import { writeAtomicFile, writeState } from "../../scripts/pilot-host/files.ts";
import {
  labelFor,
  PILOT_JOBS,
  renderPlist,
  type PilotJob,
} from "../../scripts/pilot-host/launchd.ts";
import {
  collectStatus,
  formatStatus,
  runRestoreDrill,
  type HostSettings,
} from "../../scripts/pilot-host/operations.ts";
import {
  activeRelease,
  pendingReleasePath,
  updatePilot,
  waitForPilotRelease,
} from "../../scripts/pilot-host/update.ts";

const adminUrl = process.env.VERA268_TEST_PG_ADMIN_URL;
const pgBin = process.env.VERA53_TEST_PG_BIN;

async function freePort() {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (!address || typeof address === "string")
    throw new Error("No fixture port");
  return address.port;
}

async function migrate(url: string, directory?: string) {
  const database = createPostgresDatabase(url);
  try {
    await runCloudMigrations(database, directory);
  } finally {
    await database.close();
  }
}

async function seedLegacyCatalog(pool: Pool) {
  const owner = randomUUID();
  const project = randomUUID();
  const video = randomUUID();
  const clip = randomUUID();
  const segment = randomUUID();
  await pool.query(
    "INSERT INTO users (id, external_subject) VALUES ($1, 'fixture:owner')",
    [owner],
  );
  await pool.query(
    "INSERT INTO projects (id, name, created_by) VALUES ($1, 'Fixture project', $2)",
    [project, owner],
  );
  await pool.query(
    "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')",
    [project, owner],
  );
  await pool.query(
    "INSERT INTO videos (id, youtube_video_id) VALUES ($1, 'fixture-268')",
    [video],
  );
  await pool.query(
    "INSERT INTO project_videos (project_id, video_id) VALUES ($1, $2)",
    [project, video],
  );
  await pool.query(
    `INSERT INTO clip_candidates (
    id, project_id, video_id, youtube_video_id, canonical_url, video_title, idempotency_key,
    transcript_track_id, transcript_version, first_segment_id, last_segment_id,
    transcript_start_ms, transcript_end_ms, export_start_ms, export_end_ms,
    timing_precision, english_text, notes, created_by
  ) VALUES ($1, $2, $3, 'fixture-268', 'https://example.test/fixture', 'Fixture video',
    'fixture-268', $4, 1, $5, $5, 0, 2000, 0, 2000, 'cue', 'Fixture clip', 'Keep this note', $6)`,
    [clip, project, video, randomUUID(), segment, owner],
  );
}

async function snapshot(pool: Pool) {
  return {
    projects: (
      await pool.query(
        "SELECT id, name, created_by, version FROM projects ORDER BY id",
      )
    ).rows,
    members: (
      await pool.query(
        "SELECT project_id, user_id, role, version FROM project_members ORDER BY project_id, user_id",
      )
    ).rows,
    clips: (
      await pool.query(
        "SELECT id, project_id, english_text, notes, version FROM clip_candidates ORDER BY id",
      )
    ).rows,
    migrations: (
      await pool.query("SELECT * FROM schema_migrations ORDER BY version")
    ).rows,
    tables: (
      await pool.query(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
      )
    ).rows,
  };
}

async function allCatalogRows(pool: Pool) {
  const tables = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  const snapshot: Record<string, unknown> = {};
  for (const { tablename } of tables.rows) {
    const table = `"${tablename.replaceAll('"', '""')}"`;
    snapshot[tablename] = (
      await pool.query(
        `SELECT to_jsonb(item)::text AS data FROM public.${table} item ORDER BY 1`,
      )
    ).rows;
  }
  return snapshot;
}

it.skipIf(!adminUrl || !pgBin)(
  "preserves the legacy catalog on failure and moves all five LaunchAgents to a healthy release",
  async () => {
    if (!adminUrl || !pgBin)
      throw new Error("Disposable PostgreSQL is not configured");
    const url = new URL(adminUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new Error("Use a disposable loopback PostgreSQL cluster");
    const previousPath = process.env.PATH;
    process.env.PATH = `${pgBin}:${previousPath ?? ""}`;
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "vera-268-update-"),
    );
    const home = join(root, "pilot");
    const plistDir = join(root, "LaunchAgents");
    const id = randomUUID().replaceAll("-", "");
    const name = `vera50_test_update_${id}`;
    const owner = `vera268_owner_${id}`;
    const fixturePassword = randomUUID();
    const admin = new Pool({ connectionString: adminUrl, max: 1 });
    url.pathname = `/${name}`;
    url.username = owner;
    url.password = fixturePassword;
    const previousRoot = join(root, "old-worktree");
    const settings: HostSettings = {
      home,
      pgUrl: url.toString(),
      transcriptionEnabled: true,
      drillPgUrl: adminUrl,
      objectRoot: join(home, "objects"),
      destination: join(root, "backups"),
      keyFile: join(home, "backup.key"),
      operatorPort: await freePort(),
      publicPort: await freePort(),
      metricsPort: await freePort(),
      publicOrigin: "https://research.example.test",
    };
    const plists = {
      nodePath: process.execPath,
      envFile: join(home, "pilot.env"),
      logDir: join(home, "logs"),
      path: process.env.PATH,
      cloudflaredPath: "/usr/bin/false",
      backupHour: 3,
      drillWeekday: 0,
    };
    const plist = (job: PilotJob) => join(plistDir, `${labelFor(job)}.plist`);
    const commit = "a".repeat(40);
    const jobs = new Set<PilotJob>();
    const disabled = new Set<PilotJob>();
    let operator: ReturnType<typeof createOperatorApi> | undefined;
    let failHealth = true;
    let migratedCandidate: Awaited<ReturnType<typeof snapshot>> | undefined;
    const launchd = {
      loaded: async (job: PilotJob) => jobs.has(job),
      setEnabled: async (
        job: "api" | "tunnel" | "worker",
        enabled: boolean,
      ) => {
        if (enabled) disabled.delete(job);
        else disabled.add(job);
      },
      unload: async (job: PilotJob) => {
        if (job === "api") {
          await operator?.close();
          operator = undefined;
        }
        jobs.delete(job);
      },
      load: async (job: PilotJob) => {
        if (disabled.has(job)) throw new Error("Disabled fixture job");
        if (job === "api") {
          const candidate = !(await readFile(plist(job), "utf8")).includes(
            previousRoot,
          );
          if (candidate) {
            await migrate(settings.pgUrl);
            const pool = new Pool({ connectionString: settings.pgUrl });
            try {
              migratedCandidate = await snapshot(pool);
            } finally {
              await pool.end();
            }
          }
          operator = createOperatorApi({
            port: settings.operatorPort,
            publicPort: settings.publicPort,
            publicOrigin: settings.publicOrigin!,
            counters: new OperatorCounters(),
            ...(candidate ? { release: commit } : {}),
            checkDatabase: async () => {
              if (candidate && failHealth)
                throw new Error("forced candidate health failure");
            },
          });
          await operator.listen({
            port: settings.operatorPort,
            host: "127.0.0.1",
          });
        }
        jobs.add(job);
      },
    };
    const options = {
      settings,
      launchd,
      plistDir,
      waitForApi: (revision?: string) =>
        waitForPilotRelease(settings, revision, 700),
      log: () => undefined,
    };
    const stage = async () => {
      const release = {
        root: await mkdtemp(join(home, "releases", "candidate-")),
        commit,
      };
      await writeState(join(release.root, ".pilot-release.json"), { commit });
      await writeAtomicFile(pendingReleasePath(release.root), "", 0o600);
      return release;
    };
    const readCatalog = async () => {
      const pool = new Pool({ connectionString: settings.pgUrl });
      try {
        return await snapshot(pool);
      } finally {
        await pool.end();
      }
    };
    try {
      await admin.query(
        `CREATE ROLE "${owner}" LOGIN PASSWORD '${fixturePassword}'`,
      );
      await admin.query(`CREATE DATABASE "${name}" OWNER "${owner}"`);
      for (const directory of [
        settings.objectRoot,
        settings.destination,
        plistDir,
        join(home, "releases"),
      ])
        await mkdir(directory, { recursive: true, mode: 0o700 });
      await createKeyFile(settings.keyFile);
      const legacy = join(root, "legacy-migrations");
      await mkdir(legacy);
      const migrations = new URL(
        "../../packages/db-cloud/migrations/",
        import.meta.url,
      );
      for (const file of await readdir(migrations)) {
        // Exact migration set deployed by legacy revision ddf0617.
        if (
          /^(000[1-7]_|0008_membership_|0009_derived_|005[34579]_|006[012]_)/u.test(
            file,
          )
        )
          await copyFile(new URL(file, migrations), join(legacy, file));
      }
      await migrate(settings.pgUrl, legacy);
      const pool = new Pool({ connectionString: settings.pgUrl });
      let beforeRows;
      try {
        await seedLegacyCatalog(pool);
        beforeRows = await allCatalogRows(pool);
      } finally {
        await pool.end();
      }
      const before = await readCatalog();
      expect(before.migrations).toHaveLength(17);
      for (const job of PILOT_JOBS) {
        await writeAtomicFile(
          plist(job),
          renderPlist(job, { ...plists, repoRoot: previousRoot }),
          0o644,
        );
        await launchd.load(job);
      }
      await writeAccessIntent(home, { version: 1, api: true, tunnel: true });
      await expect(updatePilot(options, plists, stage)).rejects.toThrow(
        /rolled back:.*loopback health check/u,
      );
      expect(migratedCandidate!.migrations.length).toBeGreaterThan(
        before.migrations.length,
      );
      expect(await readCatalog()).toEqual(before);
      const restored = new Pool({ connectionString: settings.pgUrl });
      try {
        expect(await allCatalogRows(restored)).toEqual(beforeRows);
      } finally {
        await restored.end();
      }
      expect(await activeRelease(home)).toBeUndefined();
      await waitForPilotRelease(settings, undefined, 700);
      for (const job of PILOT_JOBS) {
        expect(jobs.has(job)).toBe(true);
        expect(await readFile(plist(job), "utf8")).toContain(previousRoot);
      }

      failHealth = false;
      await changeAccess(home, launchd, "disconnect");
      await updatePilot(options, plists, stage);
      const after = await readCatalog();
      expect(after.migrations).toEqual(migratedCandidate!.migrations);
      expect(after.projects).toEqual(before.projects);
      expect(after.members).toEqual(before.members);
      expect(after.clips).toEqual(before.clips);
      const release = await activeRelease(home);
      expect(release?.commit).toBe(commit);
      for (const job of PILOT_JOBS) {
        const contents = await readFile(plist(job), "utf8");
        expect(contents).toContain(release!.root);
        expect(contents).not.toContain(previousRoot);
      }
      expect(jobs.has("tunnel")).toBe(false);
      expect(jobs.has("worker")).toBe(true);
      await runRestoreDrill(settings);
      const status = await collectStatus(settings, new Date(), async (job) => ({
        loaded: jobs.has(job),
        running: job === "api" || job === "worker",
      }));
      expect(status.transcription).toEqual({
        enabled: true,
        queued: null,
        running: null,
      });
      expect(formatStatus(status)).toContain("Local transcription: running");
      expect(formatStatus(status)).toContain(`Research API release: ${commit}`);
      expect(status.problems).toEqual([
        "WARNING: a folder on this Mac, not off-device",
      ]);
    } finally {
      await operator?.close();
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      await admin.query(`DROP ROLE IF EXISTS "${owner}"`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  },
  60_000,
);
