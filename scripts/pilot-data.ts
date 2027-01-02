/**
 * VERA Research #50: explicit, local, operator-driven consistent backup/restore.
 * Requires a quiesced Mac pilot API (or an explicitly stopped API + worker).
 * Ordinary backup/restore never replaces an existing catalog or object root.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join, dirname, isAbsolute, resolve, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { Pool, type PoolClient } from "pg";
import {
  LocalTranscriptObjectStore,
  type StoredObjectMetadata,
} from "../packages/storage/src/index.ts";
import { drainPilotWorker } from "./pilot-host/worker-gate.ts";
import {
  assertStandalonePilotCatalog,
  pilotBackupGatePath,
} from "../packages/db-cloud/src/maintenance.ts";
import {
  readPilotObjectReferences,
  type CatalogObjectReference,
  type PilotObjectReference,
} from "./pilot-object-references.ts";

import type { AdmissionFence } from "./pilot-host/shared-admission-fence.ts";
import {
  verifySharedDatabaseClosed,
  verifySharedDatabaseOpen,
} from "./pilot-host/shared-database-fence.ts";
import { readCanonicalAuthority } from "./pilot-host/shared-canonical-baseline.ts";
import type { JournalCheckpoint } from "./pilot-host/authority-journal.ts";
import {
  readSharedBackupInventory,
  readSharedGlobalInventory,
  readRetainedPicture,
  unlistedPictures,
} from "./pilot-host/shared-backup-inventory.ts";
import type { HistoricalSharedManifest } from "./pilot-host/shared-historical-archive.ts";
import {
  sharedMaintenanceRefusal,
  sharedSchemas,
} from "./pilot-host/shared-maintenance.ts";

const legacyFormat = "VERA50_PILOT_BACKUP_V1";
const currentFormat = "VERA50_PILOT_BACKUP_V2";
type ObjectEntry = {
  key: string;
  versionId: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  file: string;
};
type BackupManifest = {
  format: typeof legacyFormat | typeof currentFormat;
  completed: true;
  createdAt: string;
  databaseName: string;
  schemaVersions: string[];
  tableCounts: Record<string, number>;
  tableDigests: Record<string, string>;
  sqlDumpSha256: string;
  references: PilotObjectReference[];
  objects: ObjectEntry[];
  visibleHeads: Array<{ key: string; versionId: string | null }>;
};

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const legalName = /^[a-z][a-z0-9_]{0,62}$/u;
const tables = [
  "users",
  "projects",
  "project_members",
  "videos",
  "project_videos",
  "transcript_versions",
  "transcript_artifacts",
  "transcript_uploads",
  "transcript_upload_targets",
  "transcription_batches",
  "transcription_batch_items",
  "jobs",
  "worker_leases",
  "sync_events",
  "clip_candidates",
  "clip_tags",
  "clip_candidate_tags",
  "export_requests",
];

const libraryTables = [
  "library_sources",
  "library_items",
  "library_item_topics",
];

function localPg(raw: string, restore: boolean) {
  if (!raw)
    throw new Error("A local PostgreSQL URL is required in the environment");
  const url = new URL(raw);
  const name = decodeURIComponent(url.pathname.slice(1));
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !url.username ||
    !url.password ||
    !legalName.test(name)
  ) {
    throw new Error(
      "A credentialed loopback PostgreSQL database URL is required",
    );
  }
  if (restore && !name.startsWith("vera50_test_"))
    throw new Error(
      "Restore requires a separately prepared vera50_test_ database",
    );
  return {
    raw,
    name,
    env: {
      // Ambient libpq settings such as PGHOSTADDR can override the URL.
      PATH: process.env.PATH,
      PGHOST: url.hostname === "[::1]" ? "::1" : url.hostname,
      PGPORT: url.port || "5432",
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: name,
      PGCONNECT_TIMEOUT: "5",
    },
  };
}

async function runPgTool(
  name: "pg_dump" | "pg_restore" | "psql",
  env: NodeJS.ProcessEnv,
  args: string[],
) {
  await new Promise<void>((resolvePromise, reject) => {
    // Credentials travel through the environment only, never argv or logs.
    const child = spawn(name, [...args, "--no-password"], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.resume();
    child.on("error", () => reject(new Error(name + " could not start")));
    child.on("exit", (code) =>
      code === 0
        ? resolvePromise()
        : reject(new Error(name + " failed (code " + code + ")")),
    );
  });
}

/** The pilot owner can replace its application schema without a cluster admin. */
export async function assertPilotUpdateTarget(sourceUrl: string) {
  const pg = localPg(sourceUrl, false);
  if (new URL(sourceUrl).search)
    throw new Error(
      "Pilot update requires a PostgreSQL URL without connection overrides",
    );
  const pool = new Pool({
    connectionString: sourceUrl,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  try {
    await assertStandalonePilotCatalog(pool);
    await drain("", true, pool);
    const { rows } = await pool.query<{ dedicated: boolean }>(`
      SELECT pg_get_userbyid(datdba) = current_user
        AND EXISTS (
          SELECT 1 FROM pg_namespace WHERE nspname = 'public'
            AND nspowner = 'pg_database_owner'::regrole
            AND nspacl::text = '{pg_database_owner=UC/pg_database_owner,=U/pg_database_owner}'
            AND obj_description(oid, 'pg_namespace') = 'standard public schema'
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%'
            AND nspname NOT IN ('public', 'information_schema')
        )
        AND NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql')
        AS dedicated
      FROM pg_database WHERE datname = current_database()
    `);
    if (!rows[0]?.dedicated)
      throw new Error(
        "Pilot update requires a dedicated catalog owned by the pilot role with the standard public schema",
      );
    return pg;
  } finally {
    await pool.end();
  }
}

/** Restore the quiesced catalog from this update's authenticated backup. */
export async function rollbackPilotCatalog(
  sourceUrl: string,
  backupRoot: string,
) {
  const pg = await assertPilotUpdateTarget(sourceUrl);
  const manifest = await readBackupManifest(backupRoot);
  if (manifest.databaseName !== pg.name)
    throw new Error("Update backup belongs to a different PostgreSQL database");
  const sql = join(backupRoot, "rollback.sql");
  await runPgTool("pg_restore", pg.env, [
    "--schema=public",
    "--file",
    sql,
    join(backupRoot, "catalog.dump"),
  ]);
  // pg_dump omits a standard public schema from its archive. Recreate it
  // before replaying the schema/data in the same transaction as the drop.
  await runPgTool("psql", pg.env, [
    "--no-psqlrc",
    "--single-transaction",
    "--set=ON_ERROR_STOP=1",
    "--command",
    `SET lock_timeout = '5s';
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public AUTHORIZATION pg_database_owner;
      GRANT USAGE ON SCHEMA public TO PUBLIC;
      COMMENT ON SCHEMA public IS 'standard public schema';`,
    "--file",
    sql,
  ]);
}

async function writeSynced(file: string, data: Uint8Array) {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function syncDir(path: string) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function mustBeAbsent(path: string) {
  try {
    await lstat(path);
    throw new Error("Destination already exists: " + path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
async function privateDir(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
    throw new Error(
      "Pilot storage path is not a private non-symlink directory",
    );
}
async function readSnapshot(
  pool: Pool,
  format: BackupManifest["format"],
  dump?: (snapshotId: string) => Promise<void>,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await assertStandalonePilotCatalog(client);
    const versions = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations ORDER BY version",
    );
    const schemaVersions = versions.rows.map((row) => row.version);
    const hasCaptures = schemaVersions.includes(
      "0059_extension_capture_assets",
    );
    const hasStills = schemaVersions.includes("0055_library_still_assets");
    const hasReferencePictures = schemaVersions.includes(
      "0062_library_reference_pictures",
    );
    const inventory = await readPilotObjectReferences(client);
    const counts: Record<string, number> = {};
    const tableDigests: Record<string, string> = {};
    const legacyTables = [
      ...tables,
      ...(schemaVersions.includes("0053_project_library") ? libraryTables : []),
      ...(schemaVersions.includes("0054_library_source_reuse")
        ? ["library_source_reuse_receipts"]
        : []),
      ...(hasStills ? ["library_still_assets"] : []),
      ...(hasCaptures
        ? ["extension_captures", "extension_capture_assets"]
        : []),
      ...(schemaVersions.includes("0060_chrome_capture_connections")
        ? ["chrome_capture_connections", "chrome_video_submissions"]
        : []),
      ...(schemaVersions.includes("0061_youtube_source_moments")
        ? ["youtube_source_moments"]
        : []),
      ...(hasReferencePictures ? ["library_reference_pictures"] : []),
      ...(schemaVersions.includes("0105_library_saved_page_quotes")
        ? ["library_saved_page_quotes"]
        : []),
      ...(schemaVersions.includes("0106_pdf_page_representations")
        ? ["library_pdf_quote_revisions"]
        : []),
    ];
    const snapshotTables = new Set(legacyTables);
    if (schemaVersions.includes("0113_library_import")) {
      snapshotTables.add("library_import_receipts");
      snapshotTables.add("library_import_provenance");
    }
    if (format === currentFormat) {
      for (const table of inventory.tables) snapshotTables.add(table);
    }
    for (const table of snapshotTables) {
      const result = await client.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM " + table,
      );
      counts[table] = Number(result.rows[0]!.total);
      // Counts alone do not prove exact IDs, permissions, job payloads, or
      // optimistic versions. Hash all canonical JSONB rows in stable order.
      const records = await client.query<{ row_json: string }>(
        "SELECT to_jsonb(t)::text AS row_json FROM " + table + " t",
      );
      tableDigests[table] = sha(
        Buffer.from(
          records.rows
            .map((row) => row.row_json)
            .sort()
            .join("\n"),
        ),
      );
    }
    if (dump) {
      // The dump and inventory must see the same rows, even if a background
      // catalog operation commits while the backup is running.
      const { rows } = await client.query<{ id: string }>(
        "SELECT pg_export_snapshot() AS id",
      );
      await dump(rows[0]!.id);
    }
    await client.query("COMMIT");
    return {
      schemaVersions,
      references: inventory.references,
      audioFiles: inventory.audioFiles,
      tableCounts: counts,
      tableDigests,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function readDrainStatus(apiOrigin: string) {
  const origin = new URL(apiOrigin);
  if (
    origin.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)
  )
    throw new Error("Backup probe must use loopback");
  let detail = "invalid response";
  // A busy Mac can take seconds to answer (nightly run, 3:15 am), so a
  // timeout gets two more tries. Anything else is a real answer: fail now.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(new URL("/__maintenance/status", origin), {
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (response.ok)
        return (await response.json()) as {
          writesBlocked?: boolean;
          inFlightWrites?: number;
        };
      detail = `HTTP ${response.status}`;
    } catch (error) {
      const code = (error as { cause?: NodeJS.ErrnoException }).cause?.code;
      if (error instanceof Error && error.name === "TimeoutError") {
        detail = "timed out";
        continue;
      }
      if (typeof code === "string" && /^[A-Z_]+$/u.test(code)) detail = code;
    }
    break;
  }
  throw new Error(
    `Pilot API drain status unreachable (${detail}); check the pilot API and loopback operator port`,
  );
}

async function drain(apiOrigin: string, offline: boolean, pool: Pool) {
  if (offline) {
    // launchd and pg.Pool can finish shutdown just before PostgreSQL clears
    // the disconnected backend. Give it a bounded grace period to drain.
    const deadline = Date.now() + 2_000;
    do {
      const connected = await pool.query<{ count: string }>(`
        SELECT count(*)::text AS count FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND (backend_type = 'client backend' OR backend_type IS NULL)
      `);
      if (Number(connected.rows[0]?.count) === 0) return;
      await sleep(100);
    } while (Date.now() < deadline);
    throw new Error(
      "Other database connections remain; offline backup refused",
    );
  }
  for (let attempt = 0; attempt < 120; attempt++) {
    const status = await readDrainStatus(apiOrigin);
    if (status.writesBlocked && status.inFlightWrites === 0) return;
    await sleep(250);
  }
  throw new Error("Pilot writes did not drain within 30 seconds");
}

export async function backupPilot(
  sourceUrl: string,
  objectRoot: string,
  destination: string,
  options: {
    offline: boolean;
    apiOrigin: string;
    /** #1237: copy while the API and worker keep saving. The dump and the
     * inventory share one exported snapshot and stored versions never change;
     * one deleted before it is copied fails the backup, which is retried. */
    live?: boolean;
  },
) {
  if (!isAbsolute(objectRoot) || !isAbsolute(destination))
    throw new Error("Absolute private paths required");
  objectRoot = resolve(objectRoot);
  destination = resolve(destination);
  const diff = relative(objectRoot, destination);
  if (
    !diff ||
    (!diff.startsWith(".." + sep) && diff !== ".." && !isAbsolute(diff))
  )
    throw new Error("Backup destination must not be inside the object root");
  await privateDir(objectRoot);
  await mustBeAbsent(destination);
  const pg = localPg(sourceUrl, false);
  // API startup waits for an active gate to clear. Check that the operator
  // endpoint is listening before taking the gate, then confirm quiescence
  // again with the gate held.
  if (!options.offline && !options.live)
    await readDrainStatus(options.apiOrigin);
  const gate = pilotBackupGatePath(objectRoot);
  const stage = destination + ".incomplete-" + randomUUID();
  const pool = new Pool({
    connectionString: sourceUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  if (!options.live) await mkdir(gate, { mode: 0o700 });
  try {
    if (!options.live) {
      await syncDir(objectRoot);
      await drain(options.apiOrigin, options.offline, pool);
      await drainPilotWorker(pool);
    }
    const dump = join(stage, "catalog.dump");
    const snapshot = await readSnapshot(
      pool,
      currentFormat,
      async (snapshotId) => {
        await mkdir(stage, { mode: 0o700 });
        await mkdir(join(stage, "versions"), { mode: 0o700 });
        await runPgTool("pg_dump", pg.env, [
          "--format=custom",
          "--snapshot",
          snapshotId,
          "--file",
          dump,
        ]);
      },
    );
    const store = new LocalTranscriptObjectStore(objectRoot);
    const objects = new Map<string, ObjectEntry>();
    const copy = async (
      key: string,
      versionId: string,
      ref?: PilotObjectReference,
    ) => {
      const id = key + "\u0000" + versionId;
      const copied = objects.get(id);
      if (copied) {
        if (ref && !matchesReference(ref, copied))
          throw new Error("Conflicting catalog references to a stored object");
        return;
      }
      const obj = await store.get(key, versionId);
      if (
        !obj ||
        (ref &&
          !matchesReference(ref, { ...obj, byteSize: obj.bytes.byteLength }))
      ) {
        throw new Error("Missing or inconsistent pinned pilot object version");
      }
      const hash = sha(Buffer.from(key));
      const sub = join(stage, "versions", hash);
      await mkdir(sub, { mode: 0o700, recursive: true });
      const file = join("versions", hash, versionId + ".blob");
      await writeSynced(join(stage, file), obj.bytes);
      await syncDir(sub);
      objects.set(id, {
        key,
        versionId,
        sha256: obj.sha256,
        byteSize: obj.bytes.byteLength,
        contentType: obj.contentType,
        file,
      });
    };
    const { references, heads } = await copyReferencedObjects(
      snapshot.references,
      store,
      copy,
    );
    const manifest: BackupManifest = {
      format: currentFormat,
      completed: true,
      createdAt: new Date().toISOString(),
      databaseName: pg.name,
      schemaVersions: snapshot.schemaVersions,
      tableCounts: snapshot.tableCounts,
      tableDigests: snapshot.tableDigests,
      sqlDumpSha256: sha(await readFile(dump)),
      references,
      objects: [...objects.values()],
      visibleHeads: heads,
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
    await writeSynced(join(stage, "manifest.json"), manifestBytes);
    await writeSynced(
      join(stage, "manifest.sha256"),
      Buffer.from(sha(manifestBytes) + "\n"),
    );
    await syncDir(stage);
    await rename(stage, destination);
    await syncDir(dirname(destination));
    return {
      objects: manifest.objects.length,
      tables: Object.keys(manifest.tableCounts).length,
    };
  } finally {
    await pool.end();
    // Only a successfully created gate by this invocation is removed.
    if (!options.live) await rmdir(gate);
  }
}

/** Trusted offline snapshot adapter, called by the held shared maintenance
 * coordinator. The legacy backup/restore CLI remains standalone-only.
 * No database mutations and no unfence are performed here. */
/** #1239: a number sequence does not belong to any snapshot, so while people save
 * the inventory and the dump can read two values. A restore gets the dump's. */
async function dumpedSequences(
  dump: string,
  env: NodeJS.ProcessEnv,
  sequences: { schema?: unknown; name?: unknown; state: unknown }[],
) {
  if (!sequences.length) return;
  // Beside the backup folder: only the backup's own files belong in it.
  const list = dirname(dump) + ".sequences";
  const sql = list + ".sql";
  try {
    await runPgTool("pg_restore", env, ["--list", "--file", list, dump]);
    const lines = (await readFile(list, "utf8"))
      .split("\n")
      .filter((line) => / SEQUENCE SET /u.test(line));
    await writeFile(list, lines.join("\n") + "\n", { mode: 0o600 });
    await runPgTool("pg_restore", env, [
      "--use-list",
      list,
      "--file",
      sql,
      dump,
    ]);
    const values = new Map(
      [
        ...(await readFile(sql, "utf8")).matchAll(
          /^SELECT pg_catalog\.setval\('([a-z0-9_.]+)', (\d+), (true|false)\);$/gmu,
        ),
      ].map(([, name, last_value, called]) => [
        name,
        { last_value, is_called: called === "true" },
      ]),
    );
    if (values.size !== sequences.length) throw sharedMaintenanceRefusal();
    for (const sequence of sequences) {
      const value = values.get(`${sequence.schema}.${sequence.name}`);
      if (!value) throw sharedMaintenanceRefusal();
      sequence.state = [value];
    }
  } finally {
    await rm(list, { force: true });
    await rm(sql, { force: true });
  }
}

export async function backupSharedPilot(input: {
  operatorUrl: string;
  operatorLogin: string;
  fence: AdmissionFence;
  checkpoint: JournalCheckpoint;
  releases: { research: string; authoring: string };
  objectRoot: string;
  retainedPicturesRoot: string;
  destination: string;
  /** #1239: copy while both services keep saving. The dump and the inventory
   * share one snapshot and no stored file ever changes, as in `backupPilot`.
   * Called with that snapshot's id while it is held, before the dump. */
  live?: (snapshotId: string) => Promise<void>;
}) {
  const {
    live,
    fence,
    checkpoint,
    releases,
    objectRoot,
    retainedPicturesRoot,
    destination,
  } = input;
  const pg = localPg(input.operatorUrl, false);
  if (
    new URL(input.operatorUrl).search ||
    pg.name !== fence.database.databaseName ||
    pg.env.PGUSER !== input.operatorLogin ||
    checkpoint.deployment !== fence.deployment ||
    ![releases.research, releases.authoring].every((value) =>
      /^[a-f0-9]{40}$/u.test(value),
    ) ||
    ![objectRoot, retainedPicturesRoot, destination].every(isAbsolute)
  )
    throw sharedMaintenanceRefusal();
  for (const root of [objectRoot, retainedPicturesRoot]) {
    const rel = relative(resolve(root), resolve(destination));
    if (
      !rel ||
      (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel))
    )
      throw sharedMaintenanceRefusal();
    await privateDir(root);
  }
  await privateDir(dirname(destination));
  await mustBeAbsent(destination);
  const pool = new Pool({
    connectionString: input.operatorUrl,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  pool.on("error", () => undefined);
  try {
    const client = await pool.connect();
    try {
      const verifyDatabase = () =>
        (live ? verifySharedDatabaseOpen : verifySharedDatabaseClosed)(
          client,
          fence,
          input.operatorLogin,
        );
      await verifyDatabase();
      await mkdir(destination, { mode: 0o700 });
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query(
        "SET LOCAL search_path TO pg_catalog, public, pg_temp",
      );
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      await client.query("SET LOCAL DateStyle TO 'ISO, YMD'");
      const inventory = await readSharedBackupInventory(client, Boolean(live));
      const authority = await readCanonicalAuthority(client);
      const authorityDigest = sha(Buffer.from(JSON.stringify(authority)));
      const references = await readPilotObjectReferences(client);
      const { rows } = await client.query<{ id: string }>(
        "SELECT pg_export_snapshot() AS id",
      );
      await live?.(rows[0]!.id);
      const dump = join(destination, "catalog.dump");
      // One archive of both schemas, retaining ownership and privileges.
      // The exported snapshot binds the inventory and dump to the same rows.
      await runPgTool("pg_dump", pg.env, [
        "--format=custom",
        "--schema=public",
        "--schema=stt_authoring",
        "--snapshot",
        rows[0]!.id,
        "--file",
        dump,
      ]);
      const dumpHandle = await open(
        dump,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        await dumpHandle.chmod(0o600);
        await dumpHandle.sync();
      } finally {
        await dumpHandle.close();
      }
      if (live)
        await dumpedSequences(dump, pg.env, inventory.data.sequenceStates);
      const dumpHash = createHash("sha256");
      for await (const chunk of createReadStream(dump))
        dumpHash.update(chunk as Buffer);
      const store = new LocalTranscriptObjectStore(objectRoot);
      const objects = new Map<string, ObjectEntry>();
      await mkdir(join(destination, "assets"), { mode: 0o700 });
      const copy = async (
        key: string,
        versionId: string,
        ref?: PilotObjectReference,
      ) => {
        const id = key + "\u0000" + versionId;
        const prior = objects.get(id);
        if (prior) {
          if (ref && !matchesReference(ref, prior))
            throw sharedMaintenanceRefusal();
          return;
        }
        const obj = await store.get(key, versionId);
        if (
          !obj ||
          obj.versionId !== versionId ||
          sha(obj.bytes) !== obj.sha256 ||
          (ref &&
            !matchesReference(ref, { ...obj, byteSize: obj.bytes.byteLength }))
        )
          throw sharedMaintenanceRefusal();
        // Hash the identity rather than allowing catalog data to form a path.
        const file = "assets/" + sha(Buffer.from(id)) + ".blob";
        await writeSynced(join(destination, file), obj.bytes);
        objects.set(id, {
          key,
          versionId,
          sha256: obj.sha256,
          byteSize: obj.bytes.byteLength,
          contentType: obj.contentType,
          file,
        });
      };
      const { references: resolved, heads } = await copyReferencedObjects(
        references.references,
        store,
        copy,
      );
      const pictures = [];
      for (const pin of [
        ...inventory.pictures,
        ...(await unlistedPictures(retainedPicturesRoot, inventory.pictures)),
      ]) {
        const bytes = await readRetainedPicture(retainedPicturesRoot, pin);
        const file =
          "assets/quote-" +
          sha(Buffer.from([pin.project, pin.revision, pin.sha256].join("/"))) +
          ".blob";
        await writeSynced(join(destination, file), bytes);
        pictures.push({ ...pin, file });
      }
      await syncDir(join(destination, "assets"));
      const assets = {
        references: resolved,
        objects: [...objects.values()],
        visibleHeads: heads,
        pictures,
      };
      const manifest = {
        format: "VERA_SHARED_BACKUP_V1",
        locale: await readDatabaseLocale(client),
        // The snapshot's own moment: anything saved later is not in here.
        takenAt: (
          await client.query<{ at: string }>(
            `SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS "UTC"') AS at`,
          )
        ).rows[0]!.at,
        fence,
        schemas: sharedSchemas,
        releases,
        checkpoint,
        sqlDumpSha256: dumpHash.digest("hex"),
        authorityDigest,
        roleAclDigest: sha(Buffer.from(JSON.stringify(inventory.roleAcl))),
        schemaDigest: sha(Buffer.from(JSON.stringify(inventory.schema))),
        dataDigest: sha(Buffer.from(JSON.stringify(inventory.data))),
        assetDigest: sha(Buffer.from(JSON.stringify(assets))),
        inventory,
        assets,
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest));
      await writeSynced(join(destination, "manifest.json"), manifestBytes);
      await syncDir(destination);
      await client.query("COMMIT");
      await verifyDatabase();
      return { manifestDigest: sha(manifestBytes), manifest };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/** Rows compare equal in another encoding or locale, but text then sorts,
 * matches and measures differently. Recorded for a restore on a new server. */
export async function readDatabaseLocale(db: {
  query<Row extends Record<string, unknown>>(
    sql: string,
  ): Promise<{ rows: Row[] }>;
}) {
  const { rows } = await db.query<{
    encoding: string;
    collate: string;
    ctype: string;
  }>(
    `SELECT pg_encoding_to_char(encoding)::text AS encoding,datcollate::text AS collate,datctype::text AS ctype
     FROM pg_database WHERE datname=current_database()`,
  );
  return rows[0]!;
}

export type SharedCandidateInput = {
  sourceRoot: string;
  manifest: HistoricalSharedManifest;
  originalFence: AdmissionFence;
  candidateFence: AdmissionFence;
  operatorUrl: string;
  operatorLogin: string;
  candidateRoot: string;
  /** Independently approved, exact inventory digests, not inferred from
   * whichever archive the operator selected. */
  approved: { roleAclDigest: string; schemaDigest: string };
};

function candidateTarget(input: SharedCandidateInput) {
  const { originalFence, candidateFence, manifest, approved } = input;
  const pg = localPg(input.operatorUrl, false);
  if (
    // Only a database created for a restore, never an ordinary one.
    !/^(?:vera_shared|vera50_test)_[a-z0-9_]+$/u.test(pg.name) ||
    originalFence.mode !== "closed" ||
    !isDeepStrictEqual(candidateFence, {
      ...originalFence,
      database: candidateFence.database,
    }) ||
    candidateFence.database.databaseName !== pg.name ||
    new URL(input.operatorUrl).search ||
    pg.env.PGUSER !== input.operatorLogin ||
    candidateFence.database.databaseName ===
      originalFence.database.databaseName ||
    (candidateFence.database.systemIdentifier ===
      originalFence.database.systemIdentifier &&
      candidateFence.database.databaseOid ===
        originalFence.database.databaseOid) ||
    manifest.fence.deployment !== originalFence.deployment ||
    manifest.fence.epoch > originalFence.epoch ||
    manifest.fence.database.systemIdentifier !==
      originalFence.database.systemIdentifier ||
    manifest.roleAclDigest !== approved.roleAclDigest ||
    manifest.schemaDigest !== approved.schemaDigest ||
    !isAbsolute(input.candidateRoot) ||
    !isAbsolute(input.sourceRoot) ||
    [
      relative(input.sourceRoot, input.candidateRoot),
      relative(input.candidateRoot, input.sourceRoot),
    ].some(
      (rel) =>
        !rel ||
        (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel)),
    )
  )
    throw sharedMaintenanceRefusal();
  const { roles, memberships, database, databaseSettings } =
    manifest.inventory.roleAcl;
  if (
    !Array.isArray(databaseSettings) ||
    database.length !== 1 ||
    database[0]?.datname !== manifest.fence.database.databaseName ||
    databaseSettings.some(
      (s) => s.database !== manifest.fence.database.databaseName,
    )
  )
    throw sharedMaintenanceRefusal();
  const expectedGlobal = {
    roles,
    memberships,
    database: database.map((row) => ({ ...row, datname: pg.name })),
    databaseSettings: databaseSettings.map((row) => ({
      ...row,
      database: pg.name,
    })),
  };
  return { pg, expectedGlobal };
}

async function withCandidate<T>(
  input: SharedCandidateInput,
  work: (
    db: PoolClient,
    target: ReturnType<typeof candidateTarget>,
  ) => Promise<T>,
): Promise<T> {
  const target = candidateTarget(input);
  const pool = new Pool({
    connectionString: input.operatorUrl,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  // A copy is dropped right after its last check. A connection still closing then
  // reports it here; without a listener that would end the whole host process.
  pool.on("error", () => undefined);
  try {
    const db = await pool.connect();
    try {
      await verifySharedDatabaseClosed(
        db,
        input.candidateFence,
        input.operatorLogin,
      );
      // Cluster-global role state and database ACL/settings must already be
      // explicitly provisioned. Never change roles shared with the original.
      if (
        !isDeepStrictEqual(
          await readSharedGlobalInventory(db),
          target.expectedGlobal,
        )
      )
        throw sharedMaintenanceRefusal();
      const result = await work(db, target);
      await verifySharedDatabaseClosed(
        db,
        input.candidateFence,
        input.operatorLogin,
      );
      return result;
    } finally {
      db.release();
    }
  } finally {
    await pool.end();
  }
}

/** Restore both schemas, ownership/ACLs and original retained assets only
 * into an explicitly isolated, pre-provisioned vera50_test_ candidate.
 * No clean, no role regrant, no overwrite of the original and no promotion. */
export async function restoreSharedPilotCandidate(input: SharedCandidateInput) {
  await withCandidate(input, async (db, { pg }) => {
    await privateDir(dirname(input.candidateRoot));
    await mustBeAbsent(input.candidateRoot);
    const dumpHash = createHash("sha256");
    for await (const chunk of createReadStream(
      join(input.sourceRoot, "catalog.dump"),
    ))
      dumpHash.update(chunk as Buffer);
    if (dumpHash.digest("hex") !== input.manifest.sqlDumpSha256)
      throw sharedMaintenanceRefusal();
    const { rows } = await db.query<{ name: string }>(
      `SELECT nspname AS name FROM pg_namespace WHERE left(nspname,3)<>'pg_' AND nspname <> 'information_schema' ORDER BY nspname`,
    );
    // pg_dump explicitly creates public when its ownership has changed.
    // The operator must provision a database with no application schemas.
    // No --clean, DROP SCHEMA, or replacement of data in the adapter.
    if (
      rows.length !== 0 ||
      (
        await db.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
        UNION ALL SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'
        UNION ALL SELECT 1 FROM pg_largeobject_metadata LIMIT 1`)
      ).rows.length
    )
      throw sharedMaintenanceRefusal();
    await mkdir(input.candidateRoot, { mode: 0o700 });
    const objects = join(input.candidateRoot, "objects");
    const pictures = join(input.candidateRoot, "pictures");
    for (const dir of [objects, pictures]) await mkdir(dir, { mode: 0o700 });
    const store = new LocalTranscriptObjectStore(objects);
    for (const obj of input.manifest.assets.objects) {
      const bytes = await readFile(join(input.sourceRoot, obj.file));
      if (bytes.length !== obj.byteSize || sha(bytes) !== obj.sha256)
        throw sharedMaintenanceRefusal();
      await store.restoreVerifiedVersion({
        key: obj.key,
        versionId: obj.versionId,
        bytes,
        sha256: obj.sha256,
        contentType: obj.contentType,
      });
    }
    for (const head of input.manifest.assets.visibleHeads)
      await store.restoreVisibleHead(head.key, head.versionId);
    for (const pin of input.manifest.assets.pictures) {
      const dir = join(pictures, pin.project, pin.revision);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const bytes = await readFile(join(input.sourceRoot, pin.file));
      if (bytes.length !== pin.byteCount || sha(bytes) !== pin.sha256)
        throw sharedMaintenanceRefusal();
      await writeSynced(join(dir, pin.sha256), bytes);
      await syncDir(dir);
      await syncDir(dirname(dir));
    }
    await syncDir(pictures);
    await syncDir(objects);
    await syncDir(input.candidateRoot);
    await syncDir(dirname(input.candidateRoot));
    await verifySharedDatabaseClosed(
      db,
      input.candidateFence,
      input.operatorLogin,
    );
    await runPgTool("pg_restore", pg.env, [
      "--dbname",
      pg.name,
      "--single-transaction",
      "--exit-on-error",
      join(input.sourceRoot, "catalog.dump"),
    ]);
  });
}

/** Independently re-read a candidate after restore or an uncertain started
 * stage. This proves the original snapshot only, not denial replay or OPEN. */
async function assertCandidateAssetTree(input: SharedCandidateInput) {
  const expected = new Set(["objects/", "pictures/"]);
  const file = (path: string) => {
    expected.add(path);
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent))
      expected.add(parent + "/");
  };
  for (const obj of input.manifest.assets.objects) {
    const hash = sha(Buffer.from(obj.key));
    const prefix = join("objects", "objects", hash.slice(0, 2), hash);
    file(join(prefix, "versions", obj.versionId + ".blob"));
    file(join(prefix, "versions", obj.versionId + ".json"));
    file(join(prefix, "head"));
  }
  for (const pin of input.manifest.assets.pictures)
    file(join("pictures", pin.project, pin.revision, pin.sha256));
  const walk = async (path: string) => {
    for (const name of await readdir(join(input.candidateRoot, path))) {
      const rel = join(path, name);
      const info = await lstat(join(input.candidateRoot, rel));
      if (info.isSymbolicLink() || (info.mode & 0o077) !== 0)
        throw sharedMaintenanceRefusal();
      if (info.isDirectory()) {
        if (!expected.delete(rel + "/")) throw sharedMaintenanceRefusal();
        await walk(rel);
      } else if (!info.isFile() || info.nlink !== 1 || !expected.delete(rel)) {
        throw sharedMaintenanceRefusal();
      }
    }
  };
  await walk("");
  if (expected.size) throw sharedMaintenanceRefusal();
}

export async function verifySharedPilotCandidate(input: SharedCandidateInput) {
  return withCandidate(input, async (db, { expectedGlobal }) => {
    const { manifest } = input;
    await privateDir(input.candidateRoot);
    if (
      !isDeepStrictEqual((await readdir(input.candidateRoot)).sort(), [
        "objects",
        "pictures",
      ])
    )
      throw sharedMaintenanceRefusal();
    const objects = join(input.candidateRoot, "objects");
    const pictures = join(input.candidateRoot, "pictures");
    await privateDir(objects);
    await privateDir(pictures);
    await assertCandidateAssetTree(input);
    const store = new LocalTranscriptObjectStore(objects);
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      await db.query("SET LOCAL search_path TO pg_catalog, public, pg_temp");
      await db.query("SET LOCAL TIME ZONE 'UTC'");
      await db.query("SET LOCAL DateStyle TO 'ISO, YMD'");
      const inventory = await readSharedBackupInventory(db);
      const authority = await readCanonicalAuthority(db);
      const expectedAcl = { ...manifest.inventory.roleAcl, ...expectedGlobal };
      if (
        !isDeepStrictEqual(inventory.roleAcl, expectedAcl) ||
        !isDeepStrictEqual(inventory.schema, manifest.inventory.schema) ||
        !isDeepStrictEqual(inventory.data, manifest.inventory.data) ||
        !isDeepStrictEqual(inventory.pictures, manifest.inventory.pictures) ||
        sha(Buffer.from(JSON.stringify(authority))) !== manifest.authorityDigest
      )
        throw sharedMaintenanceRefusal();
      const refs = await resolveReferences(
        (await readPilotObjectReferences(db)).references,
        store,
      );
      if (!isDeepStrictEqual(refs, manifest.assets.references))
        throw sharedMaintenanceRefusal();
      for (const obj of manifest.assets.objects) {
        const actual = await store.get(obj.key, obj.versionId);
        if (
          !actual ||
          actual.versionId !== obj.versionId ||
          actual.sha256 !== obj.sha256 ||
          actual.contentType !== obj.contentType ||
          actual.bytes.length !== obj.byteSize ||
          sha(actual.bytes) !== obj.sha256
        )
          throw sharedMaintenanceRefusal();
      }
      for (const head of manifest.assets.visibleHeads) {
        const hash = sha(Buffer.from(head.key));
        const saved = await readFile(
          join(objects, "objects", hash.slice(0, 2), hash, "head"),
          "utf8",
        );
        if (
          saved !== (head.versionId ?? "deleted") ||
          (await store.get(head.key))?.versionId !==
            (head.versionId ?? undefined)
        )
          throw sharedMaintenanceRefusal();
      }
      for (const pin of manifest.assets.pictures)
        await readRetainedPicture(pictures, pin);
      await db.query("COMMIT");
      return sha(
        Buffer.from(
          JSON.stringify({
            fence: input.candidateFence,
            inventory,
            authority,
            assetDigest: manifest.assetDigest,
          }),
        ),
      );
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/** Copies every referenced version, then each key's visible head. */
export async function copyReferencedObjects(
  catalog: CatalogObjectReference[],
  store: LocalTranscriptObjectStore,
  copy: (
    key: string,
    versionId: string,
    ref?: PilotObjectReference,
  ) => Promise<void>,
) {
  const contentHeads = new Map<string, StoredObjectMetadata>();
  const references = await resolveReferences(catalog, store, contentHeads);
  for (const ref of references)
    await copy(ref.object_key, ref.object_version_id, ref);
  const heads: BackupManifest["visibleHeads"] = [];
  for (const key of new Set(references.map((ref) => ref.object_key))) {
    // A content-addressed reference was resolved from the head, and a live
    // save of the same bytes may have moved it since. Restore rechecks that
    // the head is the version in the inventory, so keep that one (#1237).
    const versionId =
      contentHeads.get(key)?.versionId ?? (await store.get(key))?.versionId;
    if (versionId) await copy(key, versionId);
    heads.push({ key, versionId: versionId ?? null });
  }
  return { references, heads };
}

async function resolveReferences(
  references: CatalogObjectReference[],
  store: LocalTranscriptObjectStore,
  heads = new Map<string, StoredObjectMetadata>(),
): Promise<PilotObjectReference[]> {
  const resolved: PilotObjectReference[] = [];
  for (const ref of references) {
    if (ref.object_version_id !== null) {
      resolved.push(ref);
      continue;
    }
    // The local-model catalog names content by digest and reads its visible
    // version. Verify that digest independently of the store's metadata.
    const key = ref.object_key;
    const digest =
      /^language-model\/(?:raw_feed|raw_candidate|evaluation|artifact)\/([a-f0-9]{64})$/u.exec(
        key,
      )?.[1];
    const head = digest
      ? (heads.get(key) ?? (await store.head(key)))
      : undefined;
    if (
      !head ||
      head.sha256 !== digest ||
      (ref.sha256 !== null && head.sha256 !== ref.sha256) ||
      (ref.byte_size !== null && head.byteSize !== Number(ref.byte_size))
    ) {
      throw new Error("Missing or inconsistent content-addressed pilot object");
    }
    heads.set(key, head);
    resolved.push({
      object_key: key,
      object_version_id: head.versionId,
      sha256: head.sha256,
      byte_size: String(head.byteSize),
    });
  }
  return resolved;
}

function matchesReference(
  ref: PilotObjectReference,
  object: Pick<ObjectEntry, "sha256" | "byteSize" | "contentType">,
) {
  return (
    object.sha256 === ref.sha256 &&
    object.byteSize === Number(ref.byte_size) &&
    (ref.mime_type === undefined || object.contentType === ref.mime_type)
  );
}

async function readBackupManifest(backupRoot: string): Promise<BackupManifest> {
  const bytes = await readFile(join(backupRoot, "manifest.json"));
  const knownDigest = (
    await readFile(join(backupRoot, "manifest.sha256"), "utf8")
  ).trim();
  if (sha(bytes) !== knownDigest)
    throw new Error("Corrupt backup manifest checksum");
  const manifest = JSON.parse(bytes.toString("utf8")) as BackupManifest;
  if (
    (manifest.format !== legacyFormat && manifest.format !== currentFormat) ||
    manifest.completed !== true ||
    !Array.isArray(manifest.references) ||
    !Array.isArray(manifest.objects) ||
    !Array.isArray(manifest.visibleHeads) ||
    manifest.schemaVersions.length === 0
  ) {
    throw new Error("Unrecognized or incomplete backup manifest");
  }
  if (
    sha(await readFile(join(backupRoot, "catalog.dump"))) !==
    manifest.sqlDumpSha256
  )
    throw new Error("Corrupt PostgreSQL dump");
  return manifest;
}

export async function restorePilot(
  backupRoot: string,
  targetUrl: string,
  targetRoot: string,
) {
  if (![backupRoot, targetRoot].every(isAbsolute))
    throw new Error("Absolute paths required");
  backupRoot = resolve(backupRoot);
  targetRoot = resolve(targetRoot);
  await mustBeAbsent(targetRoot);
  const pg = localPg(targetUrl, true);
  const manifest = await readBackupManifest(backupRoot);
  const entries = new Map<string, ObjectEntry>();
  for (const obj of manifest.objects) {
    const hash = sha(Buffer.from(obj.key));
    const expected = join("versions", hash, obj.versionId + ".blob");
    if (
      obj.file !== expected ||
      !/^[0-9a-f-]{36}$/u.test(obj.versionId) ||
      obj.byteSize < 0
    )
      throw new Error("Unsafe backup object identity");
    const data = await readFile(join(backupRoot, obj.file));
    if (data.length !== obj.byteSize || sha(data) !== obj.sha256)
      throw new Error("Corrupt backup object bytes");
    entries.set(obj.key + "\u0000" + obj.versionId, obj);
  }
  for (const ref of manifest.references) {
    const id = ref.object_key + "\u0000" + ref.object_version_id;
    const entry = entries.get(id);
    if (!entry || !matchesReference(ref, entry))
      throw new Error("Backup missing a referenced object version");
  }
  const pool = new Pool({
    connectionString: targetUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  const stage = targetRoot + ".restore-incomplete-" + randomUUID();
  try {
    await assertStandalonePilotCatalog(pool);
    const existing = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    if (existing.rows.length !== 0)
      throw new Error(
        "Restore database must be completely empty; never --clean an existing database",
      );
    await mkdir(stage, { mode: 0o700 });
    const store = new LocalTranscriptObjectStore(stage);
    for (const obj of manifest.objects) {
      await store.restoreVerifiedVersion({
        key: obj.key,
        versionId: obj.versionId,
        bytes: await readFile(join(backupRoot, obj.file)),
        sha256: obj.sha256,
        contentType: obj.contentType,
      });
    }
    for (const head of manifest.visibleHeads)
      await store.restoreVisibleHead(head.key, head.versionId);
    await runPgTool("pg_restore", pg.env, [
      "--dbname",
      pg.name,
      "--no-owner",
      "--no-privileges",
      "--single-transaction",
      "--exit-on-error",
      join(backupRoot, "catalog.dump"),
    ]);
    const snapshot = await readSnapshot(pool, manifest.format);
    const references = await resolveReferences(snapshot.references, store);
    if (JSON.stringify(references) !== JSON.stringify(manifest.references))
      throw new Error(
        "Backup object inventory does not match the restored catalog. Take a fresh backup if the source is available.",
      );
    if (
      JSON.stringify(snapshot.schemaVersions) !==
        JSON.stringify(manifest.schemaVersions) ||
      JSON.stringify(snapshot.tableCounts) !==
        JSON.stringify(manifest.tableCounts) ||
      JSON.stringify(snapshot.tableDigests) !==
        JSON.stringify(manifest.tableDigests)
    ) {
      throw new Error(
        "Restored PostgreSQL identities/counts do not match backed-up catalog",
      );
    }
    for (const ref of references) {
      const obj = await store.get(ref.object_key, ref.object_version_id);
      if (
        !obj ||
        !matchesReference(ref, { ...obj, byteSize: obj.bytes.byteLength })
      )
        throw new Error("Restored object link failed verification");
    }
    await rename(stage, targetRoot);
    await syncDir(dirname(targetRoot));
    return {
      objects: manifest.objects.length,
      tables: Object.keys(snapshot.tableCounts).length,
      audioFilesChecked: snapshot.audioFiles,
    };
  } catch (error) {
    // Never leave a partial plaintext copy of transcripts behind (#53 review).
    await rm(stage, { recursive: true, force: true });
    throw error;
  } finally {
    await pool.end();
  }
}

if (process.argv[1]?.endsWith("pilot-data.ts")) {
  const [operation, pathA, pathB, flag] = process.argv.slice(2);
  if (operation === "backup" && pathA && !pathB) {
    backupPilot(
      process.env.PILOT_PG_URL ?? "",
      process.env.PILOT_OBJECT_ROOT ?? "",
      pathA,
      {
        offline: false,
        apiOrigin:
          process.env.PILOT_CLOUD_API_ORIGIN ?? "http://127.0.0.1:43111",
      },
    )
      .then((result) => console.log("Backup verified:", result))
      .catch((error) => {
        console.error((error as Error).message);
        process.exitCode = 1;
      });
  } else if (
    operation === "backup" &&
    pathA &&
    pathB === "--offline" &&
    !flag
  ) {
    backupPilot(
      process.env.PILOT_PG_URL ?? "",
      process.env.PILOT_OBJECT_ROOT ?? "",
      pathA,
      {
        offline: true,
        apiOrigin: "http://127.0.0.1:43111",
      },
    )
      .then((result) => console.log("Offline backup verified:", result))
      .catch((error) => {
        console.error((error as Error).message);
        process.exitCode = 1;
      });
  } else if (operation === "restore" && pathA && pathB && !flag) {
    restorePilot(pathA, process.env.VERA50_TEST_PG_URL ?? "", pathB)
      .then((result) => console.log("Fresh test restore verified:", result))
      .catch((error) => {
        console.error((error as Error).message);
        process.exitCode = 1;
      });
  } else {
    console.error(
      "Usage: pilot-data.ts backup /absolute/new-backup [--offline] OR restore /absolute/backup /absolute/new-test-object-root",
    );
    process.exitCode = 2;
  }
}
