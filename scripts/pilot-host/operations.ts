/**
 * Scheduled encrypted off-laptop backups, restore drills and status for the
 * Mac pilot (#53). Builds on the #50 consistent backup/restore in
 * `scripts/pilot-data.ts`; this module adds encryption, the off-device copy,
 * verification, retention, drills and visible failure state.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  rmdir,
  stat,
  statfs,
} from "node:fs/promises";
import { connect } from "node:net";
import { homedir, uptime } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { isDeepStrictEqual } from "node:util";

import { Pool } from "pg";
import {
  loadConfig,
  parseAuthoringPeople,
  pilotQueuePolicy,
} from "@research-video/config";

import {
  backupPilot,
  backupSharedPilot,
  restorePilot,
  rollbackPilotCatalog,
  restoreSharedPilotCandidate,
  verifySharedPilotCandidate,
} from "../pilot-data.ts";
import {
  decryptFile,
  encryptFile,
  publishNoReplace,
  readKeyFile,
} from "./backup-crypto.ts";
import { pilotBackupGatePath } from "../../packages/db-cloud/src/maintenance.ts";
import { readLauncherRepoPath } from "../producer-controls/launcher.ts";
import { ensurePrivateDir, readState, writeState } from "./files.ts";
import {
  labelFor,
  runPilotLaunchctl,
  PILOT_JOBS,
  type PilotJob,
  type StandaloneJob,
} from "./launchd.ts";
import { pilotUpdateLockPath, readAccessIntent } from "./access-intent.ts";
import {
  Monitor,
  monitorConfig,
  readMonitorStatus,
  type MonitorConfig,
} from "./monitor.ts";
import { tunnelReady as probeTunnelReady } from "./reachability.ts";
import {
  publicProofState,
  type PublicProofState,
} from "./public-proof-status.ts";
import { backupName, backupsToPrune, parseBackupName } from "./retention.ts";

import {
  runSharedMaintenanceDrain,
  type SharedMaintenanceOptions,
} from "./shared-maintenance-coordinator.ts";
import {
  onlyReservationsSince,
  type AuthorityJournal,
  type JournalCheckpoint,
  type MaintenanceStage,
} from "./authority-journal.ts";
import {
  withReverifiedBackupPublication,
  withVerifiedHistoricalArchive,
} from "./shared-historical-archive.ts";
import type {
  AdmissionFence,
  AdmissionIdentity,
  SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import {
  readAuthorityAtSnapshot,
  type ReconciliationInput,
} from "./authority-reconciliation.ts";
import { sharedReleaseDigests } from "./shared-backup-inventory.ts";
import type { CanonicalAuthority } from "./shared-canonical-baseline.ts";
import { sharedMaintenanceRefusal } from "./shared-maintenance.ts";

const run = promisify(execFile);

export type HostSettings = {
  home: string;
  pgUrl: string;
  transcriptionEnabled?: boolean;
  authoringPeopleCount?: number;
  producerSubject?: string;
  pilotAdmission?: ReturnType<typeof pilotQueuePolicy>;
  objectRoot: string;
  operatorPort: number;
  publicPort: number;
  metricsPort: number;
  destination: string;
  keyFile: string;
  drillPgUrl?: string;
  publicOrigin?: string;
  monitor?: MonitorConfig;
};

export const BACKUP_STALE_HOURS = 3;
export const DRILL_STALE_DAYS = 8;

const inside = (parent: string, child: string) => {
  const diff = relative(resolve(parent), resolve(child));
  return (
    diff === "" ||
    (!diff.startsWith(`..${sep}`) && diff !== ".." && !isAbsolute(diff))
  );
};

export const overlapsBackupDestination = (root: string, destination: string) =>
  inside(root, destination) || inside(destination, root);

export function hostSettings(
  env: Record<string, string | undefined>,
): HostSettings {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required in the pilot env file`);
    return value;
  };
  const absolute = (name: string) => {
    const value = need(name);
    if (!isAbsolute(value) || value.includes("\0"))
      throw new Error(`${name} must be an absolute path`);
    return resolve(value);
  };
  const settings: HostSettings = {
    home: absolute("PILOT_HOME"),
    monitor: monitorConfig(env),
    pgUrl: need("PILOT_PG_URL"),
    transcriptionEnabled: env.PILOT_TRANSCRIPTION_ENABLED === "true",
    authoringPeopleCount: parseAuthoringPeople(env.AUTHORING_PEOPLE).length,
    ...(env.PILOT_INVITED_TRANSCRIPTION_ENABLED === "true"
      ? {
          pilotAdmission: pilotQueuePolicy(
            loadConfig(env),
            env.PILOT_PEOPLE_PRODUCER_SUBJECT,
          ),
        }
      : {}),
    ...(env.PILOT_PEOPLE_PRODUCER_SUBJECT
      ? { producerSubject: env.PILOT_PEOPLE_PRODUCER_SUBJECT }
      : {}),
    objectRoot: absolute("PILOT_OBJECT_ROOT"),
    operatorPort: Number(env.OPERATOR_PORT ?? 43_114),
    publicPort: Number(env.CLOUD_API_PORT ?? 43_111),
    metricsPort: Number(env.PILOT_TUNNEL_METRICS_PORT ?? 43_113),
    destination: absolute("PILOT_BACKUP_DESTINATION"),
    keyFile: absolute("PILOT_BACKUP_KEY_FILE"),
    ...(env.PILOT_DRILL_PG_URL ? { drillPgUrl: env.PILOT_DRILL_PG_URL } : {}),
    ...(env.BROWSER_PUBLIC_ORIGIN
      ? { publicOrigin: env.BROWSER_PUBLIC_ORIGIN }
      : {}),
  };
  // The key must never travel with the backups it protects, and backups must
  // not land inside the data they back up.
  if (inside(settings.destination, settings.keyFile))
    throw new Error(
      "PILOT_BACKUP_KEY_FILE must not be inside the backup destination",
    );
  for (const local of [settings.objectRoot, settings.home])
    if (overlapsBackupDestination(local, settings.destination))
      throw new Error(
        "PILOT_BACKUP_DESTINATION must be separate from pilot data",
      );
  return settings;
}

/** Best-effort description of whether a folder actually leaves this laptop. */
export function destinationKind(path: string, home = homedir()): string {
  if (inside(join(home, "Library/Mobile Documents/com~apple~CloudDocs"), path))
    return "iCloud Drive (syncs off this Mac)";
  if (inside(join(home, "Library/CloudStorage"), path))
    return "cloud-synced folder (syncs off this Mac)";
  if (inside("/Volumes", path)) return "external drive";
  return "WARNING: a folder on this Mac, not off-device";
}

const stateFile = (s: HostSettings, name: string) =>
  join(s.home, "state", `${name}.json`);

type RunRecord = { at: string; message?: string; [key: string]: unknown };
export type RunState = { lastSuccess?: RunRecord; lastFailure?: RunRecord };

export async function recordRun(
  s: HostSettings,
  name: "backup" | "drill",
  outcome:
    | { ok: true; detail: Record<string, unknown> }
    | { ok: false; message: string },
  now: Date,
): Promise<void> {
  const previous = (await readState<RunState>(stateFile(s, name))) ?? {};
  const next: RunState = outcome.ok
    ? { ...previous, lastSuccess: { at: now.toISOString(), ...outcome.detail } }
    : {
        ...previous,
        lastFailure: { at: now.toISOString(), message: outcome.message },
      };
  await writeState(stateFile(s, name), next);
}

/** A visible macOS notification; failures to notify are never fatal. */
export async function notify(title: string, message: string): Promise<void> {
  const quote = (value: string) =>
    `"${value.replace(/[\\"]/gu, " ").slice(0, 200)}"`;
  await run("osascript", [
    "-e",
    `display notification ${quote(message)} with title ${quote(title)}`,
  ]).catch(() => undefined);
}

/** Single-run lock so an overlapping schedule can never run twice at once. */
/**
 * Single-run lock so an overlapping schedule can never run twice at once.
 * The lock records the holder's full identity (pid, start time, boot), so a
 * lock left by a killed run is taken over, but a reused pid is not mistaken
 * for a live holder. Staging folders left by killed runs of the same job are
 * removed once the lock is held.
 */
async function withLock<T>(
  s: HostSettings,
  name: "backup" | "drill",
  work: () => Promise<T>,
  waitMs = 0,
): Promise<T> {
  await ensurePrivateDir(join(s.home, "state"));
  const path = join(s.home, "state", `${name}.lock`);
  const me: GateOwner = {
    pid: process.pid,
    startedAtMs: Date.now() - process.uptime() * 1000,
    bootAtMs: bootTimeMs(),
  };
  const take = async () => {
    const handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(JSON.stringify(me));
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  for (const until = Date.now() + waitMs; ;) {
    try {
      await take();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = await readState<GateOwner>(path);
    if (
      holder &&
      typeof holder === "object" &&
      (await ownerStillRunning(holder))
    ) {
      if (Date.now() >= until)
        throw new Error(
          `Another ${name} is already running (pid ${holder.pid})`,
        );
      await sleep(500);
      continue;
    }
    // Two jobs can start in the same second: a lock that was only just made may
    // not say yet whose it is.
    if (!holder || typeof holder !== "object") {
      const made = await lstat(path).catch(() => undefined);
      if (!made || Date.now() - made.mtimeMs < 5_000) {
        await sleep(500);
        continue;
      }
    }
    await rm(path, { force: true });
    await take();
    break;
  }
  try {
    // Leftovers from killed runs hold unencrypted working copies; remove them.
    const stagingRoot = join(s.home, "staging");
    for (const entry of await readdir(stagingRoot).catch(() => [] as string[]))
      if (entry.startsWith(`${name}-`))
        await rm(join(stagingRoot, entry), { recursive: true, force: true });
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path))
    hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function tar(args: string[]): Promise<void> {
  await new Promise<void>((done, fail) => {
    const child = spawn("/usr/bin/tar", args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-500);
    });
    child.on("error", fail);
    child.on("exit", (code) =>
      code === 0
        ? done()
        : fail(new Error(`tar failed (${code}): ${stderr.trim()}`)),
    );
  });
}

async function assertDestination(s: HostSettings): Promise<void> {
  const info = await lstat(s.destination).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink())
    throw new Error(
      `Backup destination ${s.destination} is missing (is iCloud Drive or the drive available?)`,
    );
}

const gateOwnerFile = (s: HostSettings) =>
  join(s.home, "state", "backup-gate-owner.json");

export type GateOwner = { pid: number; startedAtMs: number; bootAtMs: number };

/** When this Mac last booted (to within a second or two). */
export const bootTimeMs = () => Date.now() - uptime() * 1000;

/** Start time of a running process, or undefined if it isn't running. */
export async function processStartMs(pid: number): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    // etime: [[dd-]hh:]mm:ss elapsed since the process started.
    const { stdout } = await run("ps", ["-o", "etime=", "-p", String(pid)]);
    const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/u.exec(stdout);
    if (!match) return undefined;
    const [, d, h, m, sec] = match;
    const elapsed =
      ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(m)) * 60 +
      Number(sec);
    return Date.now() - elapsed * 1000;
  } catch {
    return undefined;
  }
}

/**
 * True only if the recorded owner is the very same process, still running:
 * same boot, same pid AND the same start time. A pid reused after a reboot or
 * by an unrelated program does not count.
 */
export async function ownerStillRunning(
  owner: GateOwner,
  startOf: (pid: number) => Promise<number | undefined> = processStartMs,
  bootAt: () => number = bootTimeMs,
): Promise<boolean> {
  if (Math.abs(bootAt() - owner.bootAtMs) > 120_000) return false;
  const started = await startOf(owner.pid);
  return (
    started !== undefined && Math.abs(started - owner.startedAtMs) <= 5_000
  );
}

/**
 * Called by `run-api` before starting. A backup that was killed mid-way can
 * leave the #50 write gate behind, which would stop the API from ever
 * starting. Waits for a live backup to finish; removes the gate only when our
 * own backup recorded owning it and that process is gone. A gate with no
 * recorded owner (someone ran pilot-data by hand) is never removed.
 */
export async function clearStaleBackupGate(
  s: HostSettings,
  log: (line: string) => Promise<void>,
  options: {
    waitMs?: number;
    pollMs?: number;
    stillRunning?: (owner: GateOwner) => Promise<boolean>;
  } = {},
): Promise<void> {
  const stillRunning =
    options.stillRunning ?? ((owner) => ownerStillRunning(owner));
  const gate = pilotBackupGatePath(s.objectRoot);
  const deadline = Date.now() + (options.waitMs ?? 30 * 60_000);
  for (;;) {
    if (!(await lstat(gate).catch(() => undefined))) return;
    const owner = await readState<GateOwner>(gateOwnerFile(s));
    if (!owner)
      throw new Error(
        "A backup write gate exists with no recorded owner; finish or remove that manual backup first",
      );
    if (!(await stillRunning(owner))) {
      await rmdir(gate);
      await rm(gateOwnerFile(s), { force: true });
      await log(
        `[${new Date().toISOString()}] removed a stale backup write gate left by stopped backup pid ${owner.pid}\n`,
      );
      return;
    }
    if (Date.now() > deadline)
      throw new Error(
        "A backup is still holding the write gate after 30 minutes",
      );
    await new Promise((done) => setTimeout(done, options.pollMs ?? 5_000));
  }
}

export type BackupResult = {
  name: string;
  bytes: number;
  sha256: string;
  pruned: string[];
};

/** Someone has to act first; a second try in three minutes changes nothing. */
export class BackupNotPossible extends Error {
  override readonly name = "BackupNotPossible";
}

export async function runBackup(
  s: HostSettings,
  now = new Date(),
  options: {
    offline?: boolean;
    retry?: boolean;
    waitForRetry?: (milliseconds: number) => Promise<void>;
    sendNotification?: typeof notify;
    reportMonitor?: (state: RunState) => Promise<void>;
    /** #287: the shared backup of both services, recorded the same way. */
    take?: () => Promise<BackupResult>;
    /** #1239: how long to let an earlier one finish instead of failing. */
    waitForLockMs?: number;
  } = {},
): Promise<BackupResult> {
  return withLock(
    s,
    "backup",
    async () => {
      const attempt =
        options.take ??
        (() => runBackupAttempt(s, now, options.offline ?? false));
      const report = async () => {
        const state = (await readState<RunState>(stateFile(s, "backup"))) ?? {};
        await (
          options.reportMonitor ??
          ((state) => new Monitor(s.home, s.monitor).reportBackup(state))
        )(state);
      };
      // Retry any unacknowledged latest outcome before a new run, while
      // holding the backup lock. Notification errors never change the backup.
      if (s.monitor?.backup) await report().catch(() => undefined);
      try {
        const result = await attempt().catch(async (error) => {
          if (options.retry === false || error instanceof BackupNotPossible)
            throw error;
          await (options.waitForRetry ?? sleep)(3 * 60_000);
          return attempt();
        });
        const { name, bytes, sha256, pruned } = result;
        await recordRun(
          s,
          "backup",
          { ok: true, detail: { name, bytes, sha256, pruned: pruned.length } },
          now,
        );
        await report().catch(() => undefined);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await recordRun(s, "backup", { ok: false, message }, now);
        await report().catch(() => undefined);
        await (options.sendNotification ?? notify)(
          "VERA Research backup FAILED",
          message,
        ).catch(() => undefined);
        throw error;
      }
    },
    options.waitForLockMs,
  );
}

async function runBackupAttempt(
  s: HostSettings,
  now: Date,
  offline: boolean,
): Promise<BackupResult> {
  const staging = join(
    s.home,
    "staging",
    `backup-${randomBytes(6).toString("hex")}`,
  );
  try {
    await assertDestination(s);
    const key = await readKeyFile(s.keyFile);
    await ensurePrivateDir(join(s.home, "staging"));
    await ensurePrivateDir(staging);
    // PostgreSQL dump + exact pinned transcript objects + checksummed manifest.
    // #1237: hourly backups copy live, so nobody's saving pauses. Only the
    // offline pre-update backup takes the #50 write gate. Record who owns it,
    // so a backup killed mid-way (power loss, SIGKILL) leaves a gate that
    // `run-api` can prove is stale. Durable before the gate exists.
    const owner: GateOwner = {
      pid: process.pid,
      startedAtMs: Date.now() - process.uptime() * 1000,
      bootAtMs: bootTimeMs(),
    };
    if (offline) await writeState(gateOwnerFile(s), owner);
    try {
      await backupPilot(s.pgUrl, s.objectRoot, join(staging, "backup"), {
        offline,
        live: !offline,
        apiOrigin: `http://127.0.0.1:${s.operatorPort}`,
      });
    } finally {
      if (offline) await rm(gateOwnerFile(s), { force: true });
    }
    await tar(["-C", staging, "-cf", join(staging, "archive.tar"), "backup"]);
    const name = backupName(now);
    const encrypted = join(staging, name);
    await encryptFile(join(staging, "archive.tar"), encrypted, key);
    const sha256 = await sha256File(encrypted);
    const target = join(s.destination, name);
    const partial = `${target}.partial`;
    await copyFile(encrypted, partial, constants.COPYFILE_EXCL);
    const handle = await open(partial, "r+");
    await handle.sync();
    await handle.close();
    try {
      // Re-read the off-device copy, hash and every authenticated record,
      // before it gets a backup name that retention and the drill go by.
      if ((await sha256File(partial)) !== sha256)
        throw new Error("Off-device copy does not match the encrypted backup");
      await decryptFile(partial, key);
      // Never replaces an existing backup; the directory entry is synced
      // before anything is pruned or success is recorded.
      await publishNoReplace(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    const bytes = (await stat(target)).size;
    // The newest backup a drill restored outlives any retention bucket.
    const proven = (await readState<RunState>(stateFile(s, "drill")))
      ?.lastSuccess?.backup;
    const pruned = await pruneDestination(s, now, [name, proven]);
    return { name, bytes, sha256, pruned };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

type SharedBaseline = Awaited<ReturnType<AuthorityJournal["sealBaseline"]>>;
/** `staging/backup` as one encrypted file, read back from where it was put. The
 * journal knows of it before it exists, and vouches for it only afterwards. */
async function publishSharedArchive(input: {
  staging: string;
  target: string;
  key: Buffer;
  baseline: SharedBaseline;
  record(stage: Omit<MaintenanceStage, "fence" | "format">): Promise<void>;
}) {
  const { staging, target, key, baseline, record } = input;
  const { checkpoint, manifestDigest } = baseline;
  await writeState(join(staging, "backup", "baseline.json"), baseline);
  const archive = join(staging, "archive.tar");
  await tar(["-C", staging, "-cf", archive, "backup"]);
  const plaintextDigest = await sha256File(archive);
  const stage = {
    checkpoint,
    manifestDigest,
    kind: "backup" as const,
    evidenceDigest: plaintextDigest,
  };
  await record({ ...stage, stage: "prepared" });
  await record({ ...stage, stage: "started" });
  // Direct encrypted publication uses exclusive partial + no-replace link,
  // fsync, and the exact operation filename. Verify the actual published
  // bytes, not the local encrypted staging file.
  await encryptFile(archive, target, key);
  const encryptedDigest = await sha256File(target);
  const readback = join(staging, "readback.tar");
  await decryptFile(target, key, readback);
  if (
    (await sha256File(readback)) !== plaintextDigest ||
    (await sha256File(target)) !== encryptedDigest
  )
    throw sharedMaintenanceRefusal();
  const evidenceDigest = createHash("sha256")
    .update(
      JSON.stringify({ manifestDigest, plaintextDigest, encryptedDigest }),
    )
    .digest("hex");
  await record({ ...stage, stage: "verified", evidenceDigest });
  return { name: target, manifestDigest, encryptedDigest, evidenceDigest };
}

/** The broker holds its lock, or one change is pending, only for a moment. This
 * never takes that lock: a broker that finds it taken closes both services. */
async function quietJournal(journal: AuthorityJournal, waitMs = 15_000) {
  for (const until = Date.now() + waitMs; ;) {
    try {
      const latest = await journal.verify();
      if (!latest.pending.size) return latest;
      if (Date.now() > until)
        throw new Error("A membership change has not finished");
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    await sleep(100);
  }
}

/**
 * #1239: the hourly backup of both services while people keep saving, by #1237's
 * method. One exported snapshot covers both schemas, and stored files never
 * change. The journal is not in the database, so it must be the same before and
 * after that snapshot, and until the backup is recorded in it. Otherwise, or if
 * a file was deleted meanwhile, this backup fails and nothing is kept of it.
 *
 * Nothing is closed. The fence only names the database, the opening it was
 * taken under and this backup, in the form that every restore reads.
 */
export async function runSharedLiveBackup(input: {
  settings: HostSettings;
  identity: AdmissionIdentity;
  operation: string;
  operatorLogin: string;
  operatorUrl: string;
  journal: AuthorityJournal;
  connectMaintenance: ReconciliationInput["connectMaintenance"];
  retainedPicturesRoot: string;
  releases: { research: string; authoring: string };
  /** What this exact pair of releases may contain. */
  approved: { roleAclDigest: string; schemaDigest: string };
}) {
  const { settings: s, journal, operation, retainedPicturesRoot } = input;
  assertSharedBackupFolders(s, retainedPicturesRoot);
  await assertDestination(s);
  const key = await readKeyFile(s.keyFile);
  const fence: AdmissionFence = {
    format: 1,
    ...input.identity,
    operation,
    mode: "closed",
  };
  const stagingRoot = join(s.home, "staging");
  await ensurePrivateDir(stagingRoot);
  const staging = join(stagingRoot, "shared-backup-" + operation);
  await mkdir(staging, { mode: 0o700 });
  try {
    const latest = await quietJournal(journal);
    const checkpoint: JournalCheckpoint = {
      deployment: latest.deployment,
      sequence: latest.sequence,
      head: latest.head,
      ceiling: latest.ceiling,
    };
    const unchanged = async () => {
      if ((await quietJournal(journal)).head !== latest.head)
        throw new Error(
          "A member, a role or a project changed while the backup was copied. Nothing was kept of this backup, and nothing was closed.",
        );
    };
    let authority: CanonicalAuthority | undefined;
    const { manifestDigest, manifest } = await backupSharedPilot({
      operatorUrl: input.operatorUrl,
      operatorLogin: input.operatorLogin,
      fence,
      checkpoint,
      releases: input.releases,
      objectRoot: s.objectRoot,
      retainedPicturesRoot,
      destination: join(staging, "backup"),
      live: async (snapshotId) => {
        // First: a change that is only half in the snapshot has a clear reason.
        await unchanged();
        authority = await readAuthorityAtSnapshot(
          { fence, latest, connectMaintenance: input.connectMaintenance },
          snapshotId,
        );
      },
    });
    if (
      !authority ||
      createHash("sha256").update(JSON.stringify(authority)).digest("hex") !==
        manifest.authorityDigest ||
      !isDeepStrictEqual(
        sharedReleaseDigests(manifest.inventory),
        input.approved,
      )
    )
      throw sharedMaintenanceRefusal();
    await unchanged();
    const baseline = await journal.sealBaseline({
      format: 1,
      fence,
      checkpoint,
      manifestDigest,
      authority,
    });
    return await publishSharedArchive({
      staging,
      target: join(s.destination, `vera-shared-${operation}.verabk`),
      key,
      baseline,
      record: async (stage) => {
        await unchanged();
        await journal.advanceMaintenanceStage({
          ...stage,
          format: 1,
          fence,
          takenAt: manifest.takenAt,
        });
      },
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function assertSharedBackupFolders(s: HostSettings, picturesRoot: string) {
  if (
    ![s.home, s.destination, s.objectRoot, s.keyFile, picturesRoot].every(
      isAbsolute,
    ) ||
    [s.home, s.objectRoot, picturesRoot].some((root) =>
      overlapsBackupDestination(root, s.destination),
    ) ||
    inside(s.destination, s.keyFile)
  )
    throw sharedMaintenanceRefusal();
}

/** Trusted shared backup entrypoint. Deliberately not selected by legacy
 * scheduled backup/CLI: that path still refuses a shared catalog. No restart
 * or admission OPEN occurs on success or failure. */
export async function runSharedBackup(input: {
  settings: HostSettings;
  maintenance: SharedMaintenanceOptions;
  operatorUrl: string;
  journal: AuthorityJournal;
  connectMaintenance: ReconciliationInput["connectMaintenance"];
  retainedPicturesRoot: string;
  releases: { research: string; authoring: string };
}) {
  const {
    settings: s,
    maintenance,
    journal,
    connectMaintenance,
    retainedPicturesRoot,
    releases,
  } = input;
  if (resolve(s.home) !== resolve(maintenance.home))
    throw sharedMaintenanceRefusal();
  assertSharedBackupFolders(s, retainedPicturesRoot);
  await assertDestination(s);
  const key = await readKeyFile(s.keyFile);
  return runSharedMaintenanceDrain(maintenance, async (drain, scope) => {
    const latest = await scope.reconcileOriginal(journal, connectMaintenance);
    const checkpoint: JournalCheckpoint = {
      deployment: latest.deployment,
      sequence: latest.sequence,
      head: latest.head,
      ceiling: latest.ceiling,
    };
    const stagingRoot = join(s.home, "staging");
    await ensurePrivateDir(stagingRoot);
    // The operation UUID belongs to the closed fence, not a mutable clock.
    const staging = join(stagingRoot, "shared-backup-" + drain.fence.operation);
    const target = join(
      s.destination,
      "vera-shared-" + drain.fence.operation + ".verabk",
    );
    const prior = await journal.readMaintenanceStage(drain.fence.operation);
    if (prior) {
      if (!onlyReservationsSince(prior.checkpoint, latest))
        throw sharedMaintenanceRefusal();
      return withReverifiedBackupPublication(
        {
          destination: s.destination,
          stagingRoot,
          key,
          journal,
          sourceOperation: drain.fence.operation,
          originalFence: drain.fence,
        },
        async (source) => {
          if (
            !isDeepStrictEqual(source.stage, prior) ||
            !isDeepStrictEqual(source.manifest.releases, releases)
          )
            throw sharedMaintenanceRefusal();
          const latest = await scope.verifyOriginalReceipts(
            journal,
            connectMaintenance,
            prior.checkpoint,
            { signed: source.signed, manifestDigest: source.manifestDigest },
          );
          if (
            latest.head !== checkpoint.head ||
            latest.sequence !== checkpoint.sequence
          )
            throw sharedMaintenanceRefusal();
          if (prior.stage === "started")
            await scope.recordStage(journal, {
              checkpoint,
              manifestDigest: source.manifestDigest,
              kind: "backup",
              stage: "verified",
              evidenceDigest: source.evidenceDigest,
            });
          return {
            name: target,
            manifestDigest: source.manifestDigest,
            encryptedDigest: source.encryptedDigest,
            evidenceDigest: source.evidenceDigest,
          };
        },
      );
    }
    // An artifact with no independent operation receipt is not reusable.
    try {
      await lstat(target);
      throw sharedMaintenanceRefusal();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Never silently reuse a partial staging tree or an existing archive.
    await mkdir(staging, { mode: 0o700 });
    try {
      const backupRoot = join(staging, "backup");
      const { manifestDigest, manifest } = await backupSharedPilot({
        operatorUrl: input.operatorUrl,
        operatorLogin: maintenance.operatorLogin,
        fence: drain.fence,
        checkpoint,
        releases,
        objectRoot: s.objectRoot,
        retainedPicturesRoot,
        destination: backupRoot,
      });
      const baseline = await scope.captureBaseline(
        journal,
        connectMaintenance,
        manifestDigest,
      );
      // The independently attested baseline must match the snapshot's
      // canonical authority, not just a later read of the same database.
      if (
        createHash("sha256")
          .update(JSON.stringify(baseline.authority))
          .digest("hex") !== manifest.authorityDigest
      )
        throw sharedMaintenanceRefusal();
      // Reconcile the authenticated original projection before publishing.
      await scope.verifyOriginalReceipts(
        journal,
        connectMaintenance,
        checkpoint,
        { signed: baseline, manifestDigest },
      );
      if (
        (await sha256File(join(backupRoot, "manifest.json"))) !== manifestDigest
      )
        throw sharedMaintenanceRefusal();
      return await publishSharedArchive({
        staging,
        target,
        key,
        baseline,
        record: (stage) => scope.recordStage(journal, stage),
      });
    } finally {
      // Only this invocation's successfully created private staging directory.
      // Durable CLOSED, drain plan and independent stage records survive.
      await rm(staging, { recursive: true, force: true });
    }
  });
}

/**
 * Trusted historical restore/update/rollback preparation. All three kinds
 * must compare the original authority to the independently authenticated
 * backup baseline before a staged candidate can be written. This is the
 * closed snapshot stage only: no journal replay, release change, or OPEN.
 */
export async function runSharedHistoricalStage(input: {
  kind: "restore" | "update" | "rollback";
  settings: HostSettings;
  maintenance: SharedMaintenanceOptions;
  journal: AuthorityJournal;
  connectMaintenance: ReconciliationInput["connectMaintenance"];
  sourceOperation: string;
  candidateDatabase: SharedDatabaseIdentity;
  candidateOperatorUrl: string;
  retainedPicturesRoot: string;
  /** Where the copy's files will live once it opens; never inside staging. */
  assetsRoot?: string;
  approved: { roleAclDigest: string; schemaDigest: string };
}) {
  const { settings: s, maintenance, journal, connectMaintenance, kind } = input;
  if (
    !["restore", "update", "rollback"].includes(kind) ||
    resolve(s.home) !== resolve(maintenance.home) ||
    ![
      s.home,
      s.destination,
      s.objectRoot,
      s.keyFile,
      input.retainedPicturesRoot,
    ].every(isAbsolute) ||
    [s.home, s.objectRoot, input.retainedPicturesRoot].some((root) =>
      overlapsBackupDestination(root, s.destination),
    ) ||
    [s.objectRoot, input.retainedPicturesRoot].some(
      (root) =>
        inside(root, join(s.home, "staging")) ||
        inside(join(s.home, "staging"), root),
    ) ||
    inside(s.destination, s.keyFile) ||
    // An update starts from the backup taken inside its own fence, or it
    // would drop saves accepted after an older one. A restore never does.
    (input.sourceOperation === maintenance.operation) !== (kind === "update")
  )
    throw sharedMaintenanceRefusal();
  if (
    input.assetsRoot !== undefined &&
    (!isAbsolute(input.assetsRoot) ||
      [s.home, s.destination].some(
        (root) =>
          inside(root, input.assetsRoot!) || inside(input.assetsRoot!, root),
      ))
  )
    throw sharedMaintenanceRefusal();
  await assertDestination(s);
  const key = await readKeyFile(s.keyFile);
  return runSharedMaintenanceDrain(maintenance, async (drain, scope) => {
    await scope.reconcileOriginal(journal, connectMaintenance);
    const stagingRoot = join(s.home, "staging");
    return withVerifiedHistoricalArchive(
      {
        destination: s.destination,
        stagingRoot,
        key,
        journal,
        sourceOperation: input.sourceOperation,
        originalFence: drain.fence,
      },
      async (source) => {
        // The running database must account for every removal in the journal.
        // Against a backup of itself that is a row-by-row comparison. A backup
        // from before it was opened is compared from that opening on: the
        // opening itself already proved everything earlier.
        const same = isDeepStrictEqual(
          source.manifest.fence.database,
          drain.fence.database,
        );
        const opening =
          drain.terminal[0]?.startup.operation ??
          maintenance.allStopped?.openedBy;
        const opened =
          same || !opening ? undefined : await journal.readPromotion(opening);
        if (
          !same &&
          (!opened ||
            !isDeepStrictEqual(opened.database, drain.fence.database) ||
            opened.fence.epoch !== drain.fence.epoch - 1 ||
            opened.checkpoint.sequence < source.manifest.checkpoint.sequence)
        )
          throw sharedMaintenanceRefusal();
        const verifyOriginal = () =>
          opened
            ? scope.verifyOriginalReceipts(
                journal,
                connectMaintenance,
                opened.checkpoint,
              )
            : scope.verifyOriginalReceipts(
                journal,
                connectMaintenance,
                source.manifest.checkpoint,
                {
                  signed: source.signed,
                  manifestDigest: source.manifestDigest,
                },
              );
        const latest = await verifyOriginal();
        const checkpoint: JournalCheckpoint = {
          deployment: latest.deployment,
          sequence: latest.sequence,
          head: latest.head,
          ceiling: latest.ceiling,
        };
        const candidate = {
          sourceRoot: source.root,
          manifest: source.manifest,
          originalFence: drain.fence,
          candidateFence: { ...drain.fence, database: input.candidateDatabase },
          operatorUrl: input.candidateOperatorUrl,
          operatorLogin: maintenance.operatorLogin,
          candidateRoot: join(
            input.assetsRoot ?? stagingRoot,
            "shared-candidate-" + drain.fence.operation,
          ),
          approved: input.approved,
        };
        if (
          source.manifest.roleAclDigest !== input.approved.roleAclDigest ||
          source.manifest.schemaDigest !== input.approved.schemaDigest
        )
          throw sharedMaintenanceRefusal();
        const intentDigest = createHash("sha256")
          .update(
            JSON.stringify({
              kind,
              sourceOperation: input.sourceOperation,
              manifestDigest: source.manifestDigest,
              candidateFence: candidate.candidateFence,
              candidateRoot: candidate.candidateRoot,
              approved: input.approved,
            }),
          )
          .digest("hex");
        const stage = {
          checkpoint,
          manifestDigest: source.manifestDigest,
          kind,
          evidenceDigest: intentDigest,
        };
        const prior = await journal.readMaintenanceStage(
          drain.fence.operation,
          kind,
        );
        if (
          prior &&
          (!isDeepStrictEqual(prior.fence, drain.fence) ||
            !onlyReservationsSince(prior.checkpoint, latest) ||
            prior.manifestDigest !== stage.manifestDigest ||
            prior.kind !== kind ||
            (prior.stage !== "verified" &&
              prior.evidenceDigest !== intentDigest))
        )
          throw sharedMaintenanceRefusal();
        if (!prior)
          await scope.recordStage(journal, { ...stage, stage: "prepared" });
        if (!prior || prior.stage === "prepared") {
          await scope.recordStage(journal, { ...stage, stage: "started" });
          await restoreSharedPilotCandidate(candidate);
        }
        // A started (or verified) operation is uncertainty until the exact
        // candidate is re-read. Never re-run pg_restore or overwrite assets.
        const candidateDigest = await verifySharedPilotCandidate(candidate);
        const current = await verifyOriginal();
        if (
          current.head !== checkpoint.head ||
          current.sequence !== checkpoint.sequence
        )
          throw sharedMaintenanceRefusal();
        const evidenceDigest = createHash("sha256")
          .update(
            JSON.stringify({
              intentDigest,
              candidateDigest,
            }),
          )
          .digest("hex");
        if (prior?.stage === "verified") {
          if (prior.evidenceDigest !== evidenceDigest)
            throw sharedMaintenanceRefusal();
        } else {
          await scope.recordStage(journal, {
            ...stage,
            stage: "verified",
            evidenceDigest,
          });
        }
        return {
          candidate: candidate.candidateFence,
          candidateRoot: candidate.candidateRoot,
          manifestDigest: source.manifestDigest,
          checkpoint,
          evidenceDigest,
          // Deliberately not a promotion proof.
          closed: true as const,
        };
      },
    );
  });
}

async function pruneDestination(
  s: HostSettings,
  now: Date,
  keep: readonly unknown[],
): Promise<string[]> {
  const names = await readdir(s.destination);
  const doomed = backupsToPrune(names).filter((name) => !keep.includes(name));
  for (const name of doomed)
    await rm(join(s.destination, name), { force: true });
  // Interrupted copies from earlier runs (only our own exact names).
  for (const name of names) {
    const base = name.endsWith(".partial")
      ? name.slice(0, -".partial".length)
      : "";
    const at = base ? parseBackupName(base) : undefined;
    if (at && now.getTime() - at.getTime() > 86_400_000)
      await rm(join(s.destination, name), { force: true });
  }
  return doomed;
}

export async function latestBackup(
  s: HostSettings,
): Promise<string | undefined> {
  const names = (await readdir(s.destination)).filter((n) =>
    parseBackupName(n),
  );
  names.sort();
  return names.at(-1);
}

function drillAdmin(raw: string) {
  const url = new URL(raw);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !url.username ||
    !url.password
  )
    throw new Error(
      "PILOT_DRILL_PG_URL must be a credentialed loopback PostgreSQL URL",
    );
  return url;
}

export type DrillResult = {
  backup: string;
  database: string;
  bytes: number;
  audioFilesChecked: number;
};

/**
 * Restores the newest off-device backup into a brand-new disposable database
 * and object folder, verifies it end to end (#50 checks), then deletes both.
 * Never touches the live pilot database or transcript folder.
 */
export async function runRestoreDrill(
  s: HostSettings,
  now = new Date(),
): Promise<DrillResult> {
  return withLock(s, "drill", async () => {
    const staging = join(
      s.home,
      "staging",
      `drill-${randomBytes(6).toString("hex")}`,
    );
    const database = `vera50_test_drill_${now.toISOString().replace(/\D/gu, "").slice(0, 14)}_${randomBytes(3).toString("hex")}`;
    let admin: Pool | undefined;
    let created = false;
    try {
      if (!s.drillPgUrl)
        throw new Error("PILOT_DRILL_PG_URL is required for restore drills");
      const adminUrl = drillAdmin(s.drillPgUrl);
      if (adminUrl.toString() === new URL(s.pgUrl).toString())
        throw new Error("Restore drills must use a separate PostgreSQL role");
      await assertDestination(s);
      const name = await latestBackup(s);
      if (!name) throw new Error("No backup found at the destination to drill");
      const key = await readKeyFile(s.keyFile);
      await ensurePrivateDir(join(s.home, "staging"));
      await ensurePrivateDir(staging);
      const archive = join(staging, "archive.tar");
      const { plaintextBytes } = await decryptFile(
        join(s.destination, name),
        key,
        archive,
      );
      await ensurePrivateDir(join(staging, "extract"));
      await tar(["-C", join(staging, "extract"), "-xf", archive]);
      admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      const target = new URL(adminUrl.toString());
      target.pathname = `/${database}`;
      const { audioFilesChecked } = await restorePilot(
        join(staging, "extract", "backup"),
        target.toString(),
        join(staging, "restored-objects"),
      );
      // Clean up BEFORE claiming success: a drill that leaves a full restored
      // copy behind is a failure, not a pass.
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      created = false;
      await rm(staging, { recursive: true, force: true });
      await recordRun(
        s,
        "drill",
        {
          ok: true,
          detail: { backup: name, bytes: plaintextBytes, audioFilesChecked },
        },
        now,
      );
      return {
        backup: name,
        database,
        bytes: plaintextBytes,
        audioFilesChecked,
      };
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      if (created && admin) {
        try {
          await admin.query(
            `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`,
          );
          created = false;
        } catch {
          message += ` (and the disposable database ${database} could not be removed; drop it manually)`;
        }
      }
      await recordRun(s, "drill", { ok: false, message }, now);
      await notify("VERA Research restore drill FAILED", message);
      throw new Error(message, { cause: error });
    } finally {
      await admin?.end().catch(() => undefined);
      await rm(staging, { recursive: true, force: true });
    }
  });
}

/**
 * Disaster recovery: verifies and restores one encrypted backup into a NEW
 * database (named vera50_test_recovered_*, the #50 restore guard) and a NEW
 * object folder, and keeps both. The operator then renames the database and
 * points PILOT_OBJECT_ROOT at the folder (see mac-pilot-hosting.md).
 */
export async function recoverBackup(
  s: HostSettings,
  backupFile: string,
  objectRoot: string,
  now = new Date(),
): Promise<{ database: string; objectRoot: string }> {
  if (!isAbsolute(backupFile) || !isAbsolute(objectRoot))
    throw new Error("Absolute paths required");
  if (!s.drillPgUrl)
    throw new Error(
      "PILOT_DRILL_PG_URL (a role with CREATEDB) is required to recover",
    );
  const adminUrl = drillAdmin(s.drillPgUrl);
  const key = await readKeyFile(s.keyFile);
  const staging = join(
    s.home,
    "staging",
    `recover-${randomBytes(6).toString("hex")}`,
  );
  const database = `vera50_test_recovered_${now.toISOString().replace(/\D/gu, "").slice(0, 14)}`;
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  let created = false;
  let restored = false;
  try {
    await ensurePrivateDir(join(s.home, "staging"));
    await ensurePrivateDir(staging);
    const archive = join(staging, "archive.tar");
    await decryptFile(resolve(backupFile), key, archive);
    await ensurePrivateDir(join(staging, "extract"));
    await tar(["-C", join(staging, "extract"), "-xf", archive]);
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    const target = new URL(adminUrl.toString());
    target.pathname = `/${database}`;
    await restorePilot(
      join(staging, "extract", "backup"),
      target.toString(),
      resolve(objectRoot),
    );
    restored = true;
    return { database, objectRoot: resolve(objectRoot) };
  } finally {
    // A failed recovery leaves nothing half-restored behind.
    if (created && !restored)
      await admin
        .query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => undefined);
    await admin.end();
    await rm(staging, { recursive: true, force: true });
  }
}

export async function restoreUpdateBackup(s: HostSettings, name: string) {
  if (!parseBackupName(name)) throw new Error("Invalid update backup name");
  const staging = join(
    s.home,
    "staging",
    `update-${randomBytes(6).toString("hex")}`,
  );
  await ensurePrivateDir(staging);
  try {
    const archive = join(staging, "archive.tar");
    await decryptFile(
      join(s.destination, name),
      await readKeyFile(s.keyFile),
      archive,
    );
    await tar([
      "-C",
      staging,
      "-xf",
      archive,
      "backup/catalog.dump",
      "backup/manifest.json",
      "backup/manifest.sha256",
    ]);
    await rollbackPilotCatalog(s.pgUrl, join(staging, "backup"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// ---------- status ----------

async function httpJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(2_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function tcpOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host });
    const finish = (value: boolean) => {
      socket.destroy();
      done(value);
    };
    socket.setTimeout(1_500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export type JobState = {
  loaded: boolean;
  running: boolean;
  runs?: number;
  lastExit?: string;
};

export async function launchdJob(job: PilotJob): Promise<JobState> {
  const uid = process.getuid?.() ?? 0;
  try {
    const { stdout } = await runPilotLaunchctl([
      "print",
      `gui/${uid}/${labelFor(job)}`,
    ]);
    const runs = /\bruns = (\d+)/u.exec(stdout)?.[1];
    const lastExit = /last exit code = ([^\n]+)/u.exec(stdout)?.[1]?.trim();
    return {
      loaded: true,
      running: /\bstate = running\b/u.test(stdout),
      ...(runs ? { runs: Number(runs) } : {}),
      ...(lastExit ? { lastExit } : {}),
    };
  } catch {
    return { loaded: false, running: false };
  }
}

export type PilotStatus = Awaited<ReturnType<typeof collectStatus>>;

export const PILOT_UPDATE_LOCK_PROBLEM =
  "state/update.lock exists. An access change or update may still be running. Check the update runbook before removing it.";
export const PILOT_UPDATE_LOCK_CHECK_PROBLEM =
  "Could not check state/update.lock.";

// After the install move, a Producer Controls app still launched from an
// old `.worktrees/` checkout would have Install services point the
// LaunchAgents back at that code (#295).
export function controlsLauncherWarning(
  repoPath: string | undefined,
): string | undefined {
  if (!repoPath || !resolve(repoPath).split(sep).includes(".worktrees"))
    return undefined;
  return `Producer Controls still runs an old copy of VERA (${repoPath}); its Install services button would move Research back to that copy. From the durable checkout, run: npm run controls -- install-app`;
}

export async function collectStatus(
  s: HostSettings,
  now = new Date(),
  jobState: (job: PilotJob) => Promise<JobState> = launchdJob,
  controlsRepoPath: () => Promise<string | undefined> = readLauncherRepoPath,
) {
  const jobs = Object.fromEntries(
    await Promise.all(
      PILOT_JOBS.map(async (job) => [job, await jobState(job)] as const),
    ),
  ) as Record<StandaloneJob, JobState>;
  const diagnostics = (await httpJson(
    `http://127.0.0.1:${s.operatorPort}/__operator/diagnostics`,
  ).catch(() => undefined)) as
    | {
        process: { startedAt: string; counts: Record<string, number> };
        release?: string | null;
        publicOrigin?: string | null;
        publicPort?: number | null;
        pilotPublicAuthMode?: string | null;
        maintenance: { writesBlocked: boolean; diskPaused: boolean } | null;
      }
    | undefined;
  const tunnelReady = await probeTunnelReady(s.metricsPort);
  const access = await readAccessIntent(s.home);
  const monitor = await readMonitorStatus(
    s.home,
    s.monitor,
    now,
    s.publicOrigin,
  );
  const pgUrl = new URL(s.pgUrl);
  const database = await tcpOpen(
    Number(pgUrl.port || 5432),
    pgUrl.hostname.replace(/^\[|\]$/gu, ""),
  );
  const backup = (await readState<RunState>(stateFile(s, "backup"))) ?? {};
  const drill = (await readState<RunState>(stateFile(s, "drill"))) ?? {};
  const restarts =
    (await readState<{ starts: string[] }>(stateFile(s, "api-starts")))
      ?.starts ?? [];
  const hoursSince = (at?: string) =>
    at ? (now.getTime() - new Date(at).getTime()) / 3_600_000 : undefined;
  const free = await statfs(s.objectRoot)
    .then((info) => Number(info.bavail) * Number(info.bsize))
    .catch(() => undefined);
  const backupAge = hoursSince(backup.lastSuccess?.at);
  const drillAge = hoursSince(drill.lastSuccess?.at);
  const problems: string[] = [];
  let counts: { queued: number; running: number } | undefined;
  if (s.transcriptionEnabled && database && s.producerSubject) {
    const pool = new Pool({
      connectionString: s.pgUrl,
      max: 1,
      connectionTimeoutMillis: 2000,
      statement_timeout: 2000,
    });
    try {
      const { SharedProjectCatalog } = await import("@research-video/catalog");
      const { ConnectionAffineDatabase } =
        await import("@research-video/db-cloud");
      const { LocalTranscriptObjectStore } =
        await import("@research-video/storage");
      const catalog = new SharedProjectCatalog(
        new ConnectionAffineDatabase(pool),
        new LocalTranscriptObjectStore(s.objectRoot),
        undefined,
        undefined,
        s.pilotAdmission,
      );
      counts = await catalog.producerTranscriptionCounts(s.producerSubject);
    } catch {
      /* Unknown is distinct from an empty queue. */
    } finally {
      await pool.end();
    }
  }
  if (s.transcriptionEnabled && access.intent.api && !jobs.worker.running)
    problems.push(
      "Local transcription is enabled but the worker is not running.",
    );
  if (jobs.worker.loaded && (!s.transcriptionEnabled || !access.intent.api))
    problems.push("The transcription worker is unexpectedly loaded.");
  if (
    backup.lastFailure &&
    (!backup.lastSuccess || backup.lastFailure.at > backup.lastSuccess.at)
  )
    problems.push(
      `Latest backup FAILED: ${backup.lastFailure.message ?? "unknown error"}`,
    );
  try {
    await lstat(pilotUpdateLockPath(s.home));
    problems.push(PILOT_UPDATE_LOCK_PROBLEM);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      problems.push(PILOT_UPDATE_LOCK_CHECK_PROBLEM);
  }
  if (
    await lstat(stateFile(s, "update")).then(
      () => true,
      () => false,
    )
  )
    problems.push(
      "A pilot update is running or needs recovery. See the update runbook.",
    );
  if (!diagnostics) problems.push("Research API is not running");
  if (!database) problems.push("PostgreSQL is not reachable");
  if (jobs.tunnel.loaded && !tunnelReady)
    problems.push("Tunnel is loaded but not connected to Cloudflare");
  if (backupAge === undefined || backupAge > BACKUP_STALE_HOURS)
    problems.push(
      backupAge === undefined
        ? "No successful backup yet"
        : `Last good backup is ${Math.round(backupAge)} hours old`,
    );
  if (drillAge === undefined || drillAge > DRILL_STALE_DAYS * 24)
    problems.push(
      drillAge === undefined
        ? "No successful restore drill yet"
        : `Last good restore drill is ${Math.round(drillAge / 24)} days old`,
    );
  if (
    drill.lastFailure &&
    (!drill.lastSuccess || drill.lastFailure.at > drill.lastSuccess.at)
  )
    problems.push(
      `Latest restore drill FAILED: ${drill.lastFailure.message ?? "unknown error"}`,
    );
  if (diagnostics?.maintenance?.writesBlocked)
    problems.push(
      "Saving is paused by a backup write gate (normal for a few seconds during a backup)",
    );
  if (diagnostics?.maintenance?.diskPaused)
    problems.push("Saving is paused: disk nearly full");
  if (destinationKind(s.destination).startsWith("WARNING"))
    problems.push(destinationKind(s.destination));
  // Warnings show in the report but do not fail `status`.
  const controlsWarning = controlsLauncherWarning(
    await controlsRepoPath().catch(() => undefined),
  );
  const warnings = controlsWarning ? [controlsWarning] : [];
  if (access.kind !== "known")
    warnings.push(
      "Saved access intent is missing or invalid; login restoration stays closed.",
    );
  if (access.intent.tunnel !== jobs.tunnel.loaded)
    problems.push(
      "Expected remote access differs from the loaded tunnel; check access controls.",
    );
  if (access.intent.api && !jobs.api.running)
    problems.push("API is expected on but not running.");
  if (!access.intent.api && jobs.api.loaded)
    warnings.push("API is loaded but saved intent is off or unknown.");
  if (
    access.intent.tunnel &&
    jobs.tunnel.running &&
    tunnelReady &&
    !monitor.publicProof
  )
    warnings.push(
      "Tunnel connected but anonymous VERA public reachability is unverified.",
    );
  if (monitor.configuration !== "configured")
    warnings.push(
      "External reachability monitoring is not configured correctly.",
    );
  if (monitor.access?.result === "failed" || monitor.reach?.result === "failed")
    warnings.push(
      "Latest heartbeat or monitor command was not acknowledged; check the external dashboard.",
    );
  if (
    access.intent.tunnel &&
    monitor.configuration === "configured" &&
    (monitor.access?.action !== "resume" ||
      monitor.access.result !== "accepted")
  )
    warnings.push(
      "External monitor arming has not been confirmed; explicitly connect and check its dashboard.",
    );
  if (
    !access.intent.tunnel &&
    monitor.configuration === "configured" &&
    (monitor.access?.action !== "pause" || monitor.access.result !== "accepted")
  )
    warnings.push(
      "External monitor pause has not been confirmed; alerts may still arrive. Check its dashboard.",
    );
  if (!monitor.backupConfigured)
    warnings.push("External backup monitoring is not configured.");
  if (monitor.backup?.result === "failed")
    warnings.push(
      "Backup monitor report not acknowledged; check the external dashboard.",
    );

  return {
    checkedAt: now.toISOString(),
    authoringPeopleCount: s.authoringPeopleCount ?? 0,
    transcription: {
      enabled: s.transcriptionEnabled ?? false,
      queued: counts?.queued ?? null,
      running: counts?.running ?? null,
    },
    publicOrigin: s.publicOrigin ?? null,
    access,
    monitor: {
      ...monitor,
      publicProof:
        access.intent.tunnel &&
        diagnostics?.publicOrigin === s.publicOrigin &&
        diagnostics?.publicPort === s.publicPort &&
        diagnostics?.pilotPublicAuthMode === "vera" &&
        database &&
        jobs.tunnel.running &&
        tunnelReady &&
        monitor.publicProof,
      assertion:
        access.intent.tunnel && jobs.tunnel.running && tunnelReady
          ? monitor.assertion
          : ("unverified" as const),
    },
    reachableByFriends:
      access.intent.tunnel &&
      diagnostics?.publicOrigin === s.publicOrigin &&
      diagnostics?.publicPort === s.publicPort &&
      diagnostics?.pilotPublicAuthMode === "vera" &&
      database &&
      jobs.tunnel.running &&
      tunnelReady,
    api: diagnostics
      ? {
          running: true,
          since: diagnostics.process.startedAt,
          counts: diagnostics.process.counts,
          release: diagnostics.release ?? null,
        }
      : { running: false },
    database: { reachable: database },
    tunnel: { ...jobs.tunnel, connected: tunnelReady },
    jobs,
    restartsLast24h: restarts.filter((at) => (hoursSince(at) ?? 99) <= 24)
      .length,
    backup: {
      ...backup,
      ageHours: backupAge,
      destination: s.destination,
      destinationKind: destinationKind(s.destination),
    },
    drill: { ...drill, ageHours: drillAge },
    disk: { freeBytes: free ?? null },
    problems,
    warnings,
  };
}

const hours = (value?: number) =>
  value === undefined
    ? "never"
    : value < 1
      ? "under an hour ago"
      : value < 48
        ? `${Math.round(value)} hours ago`
        : `${Math.round(value / 24)} days ago`;

function friendReachabilitySummary(
  locallyReady: boolean,
  proof: PublicProofState,
): string {
  if (!locallyReady) return "NO positive proof";
  switch (proof) {
    case "passed":
      return "recent anonymous VERA public probe passed (not a friend sign-in)";
    case "not-configured":
      return "tunnel and API are up; no external alert monitor configured; public reachability unverified (not a friend sign-in)";
    case "unverified":
      return "UNVERIFIED — tunnel and API are up, but the anonymous VERA public check has not passed recently (not a friend sign-in)";
    case "invalid":
      return "UNVERIFIED — tunnel and API are up, but the external reachability monitor configuration is invalid (not a friend sign-in)";
    case "unknown":
      return "UNVERIFIED — tunnel and API are up, but external monitoring status is unknown (not a friend sign-in)";
  }
}

export function formatStatus(
  status: PilotStatus & { lines?: string[] },
): string {
  const yes = (v: boolean) => (v ? "yes" : "NO");
  const gb = (bytes: number | null) =>
    bytes === null ? "unknown" : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const counts = status.api.running ? status.api.counts : undefined;
  const audioFilesChecked = status.drill.lastSuccess?.audioFilesChecked;
  const drillAudio =
    typeof audioFilesChecked === "number"
      ? ` (Library audio files checked: ${audioFilesChecked})`
      : "";
  return [
    `VERA Research pilot — ${status.checkedAt}`,
    status.problems.length
      ? `\nNeeds attention:\n${status.problems.map((p) => `  • ${p}`).join("\n")}`
      : "\nNothing needs attention.",
    ...status.warnings.map((w) => `Warning: ${w}`),
    `Friends can reach it right now: ${friendReachabilitySummary(status.reachableByFriends, publicProofState(status.monitor))}${status.publicOrigin ? ` (${status.publicOrigin})` : ""}`,
    `External monitor command: ${status.monitor.access ? status.monitor.access.action + " " + status.monitor.access.result + " at " + status.monitor.access.at : "unverified"}; last heartbeat receipt: ${status.monitor.reach ? status.monitor.reach.result + " at " + status.monitor.reach.at : "none"}; backup report: ${status.monitor.backup ? status.monitor.backup.result + " at " + status.monitor.backup.at : "none"}. Provider receipts do not prove phone delivery.`,
    `Expected access: API ${status.access.intent.api ? "on" : "off"}, remote ${status.access.intent.tunnel ? "open" : "closed"} (${status.access.kind}); external monitor: ${status.monitor.configuration}; AC assertion: ${status.monitor.assertion}.`,
    "FileVault: after a reboot, the Producer must log in at the Mac before services can start.",
    "  (No uptime guarantee: while this Mac sleeps, restarts or is offline, friends see a Cloudflare error page.)",
    `Research API running: ${yes(status.api.running)}${status.api.running ? ` since ${status.api.since}` : ""}`,
    ...(status.api.running && status.api.release
      ? [`Research API release: ${status.api.release}`]
      : []),
    `Authoring people configured: ${status.authoringPeopleCount} (applied on restart)`,
    `Local transcription: ${status.transcription.enabled ? (status.jobs.worker.running ? "running" : "stopped") : "disabled"} (queued: ${status.transcription.queued ?? "unknown"}, claimed or processing: ${status.transcription.running ?? "unknown"})`,
    `PostgreSQL reachable: ${yes(status.database.reachable)}`,
    `Tunnel: ${status.tunnel.loaded ? (status.tunnel.connected ? "connected" : "loaded, NOT connected") : "disconnected (not loaded)"}`,
    `API starts (including intentional) in last 24h: ${status.restartsLast24h}`,
    counts
      ? `Since start: ${counts.accessDenied ?? 0} blocked by Access, ${counts.signedOut ?? 0} signed-out requests, ${counts.callbackFailed ?? 0} failed sign-ins, ${counts.forbidden ?? 0} refused, ${counts.serverErrors ?? 0} server errors, ${counts.writesPaused ?? 0} paused saves`
      : "Sign-in/auth counters: unavailable (API not running)",
    `Last good backup: ${hours(status.backup.ageHours)} → ${status.backup.destinationKind}`,
    `Last good restore drill: ${hours(status.drill.ageHours)}${drillAudio}`,
    `Free disk: ${gb(status.disk.freeBytes)}`,
    ...(status.lines ?? []),
  ].join("\n");
}
