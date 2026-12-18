/**
 * VERA Research #50: explicit, local, operator-driven consistent backup/restore.
 * Requires a quiesced Mac pilot API (or an explicitly stopped API + worker).
 * Ordinary backup/restore never replaces an existing catalog or object root.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { join, dirname, isAbsolute, resolve, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Pool } from "pg";
import {
  LocalTranscriptObjectStore,
  type StoredObjectMetadata,
} from "../packages/storage/src/index.ts";
import { drainPilotWorker } from "./pilot-host/worker-gate.ts";
import { pilotBackupGatePath } from "../packages/db-cloud/src/maintenance.ts";
import {
  readPilotObjectReferences,
  type CatalogObjectReference,
  type PilotObjectReference,
} from "./pilot-object-references.ts";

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

// A legacy V1/V2 backup cannot prove both role ACLs, journal or retained
// Authoring assets. Never let an old operator path silently create or
// promote one against a shared target.
export async function assertStandalonePilotCatalog(db: {
  query<T extends { shared: boolean }>(sql: string): Promise<{ rows: T[] }>;
}) {
  const result = await db.query<{ shared: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='stt_authoring') AS shared",
  );
  if (result.rows.length !== 1 || result.rows[0]?.shared !== false)
    throw new Error(
      "Shared catalog requires the dual-service maintenance fence and authenticated manifest",
    );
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
    ];
    const snapshotTables = new Set(legacyTables);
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
  try {
    const response = await fetch(new URL("/__maintenance/status", origin), {
      signal: AbortSignal.timeout(2_000),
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
    if (error instanceof Error && error.name === "TimeoutError")
      detail = "timed out";
    else if (typeof code === "string" && /^[A-Z_]+$/u.test(code)) detail = code;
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
  options: { offline: boolean; apiOrigin: string },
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
  if (!options.offline) await readDrainStatus(options.apiOrigin);
  const gate = pilotBackupGatePath(objectRoot);
  const stage = destination + ".incomplete-" + randomUUID();
  const pool = new Pool({
    connectionString: sourceUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  await mkdir(gate, { mode: 0o700 });
  try {
    await syncDir(objectRoot);
    await drain(options.apiOrigin, options.offline, pool);
    await drainPilotWorker(pool);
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
    const references = await resolveReferences(snapshot.references, store);
    const objects = new Map<string, ObjectEntry>();
    const heads: BackupManifest["visibleHeads"] = [];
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
    for (const ref of references)
      await copy(ref.object_key, ref.object_version_id, ref);
    for (const key of new Set(references.map((ref) => ref.object_key))) {
      const current = await store.get(key);
      if (current) await copy(key, current.versionId);
      heads.push({ key, versionId: current?.versionId ?? null });
    }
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
    await rmdir(gate);
  }
}

async function resolveReferences(
  references: CatalogObjectReference[],
  store: LocalTranscriptObjectStore,
): Promise<PilotObjectReference[]> {
  const resolved: PilotObjectReference[] = [];
  const heads = new Map<string, StoredObjectMetadata>();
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
