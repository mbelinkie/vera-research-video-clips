// #287: the host's own durable notes about shared mode. The gate's fence.json
// stays the authority on what is open; these say which releases and folders
// belong to it, and what was being done when something stopped.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { ensurePrivateDir, syncDirectory, writeState } from "./files.ts";
import {
  bootTimeMs,
  ownerStillRunning,
  type GateOwner,
  type JobState,
} from "./operations.ts";
import {
  gateRootOf,
  readSharedSettings,
  sharedDatabaseUrl,
  sharedModeIsOn,
  type SharedSettings,
} from "./shared-config.ts";
import type {
  AdmissionFence,
  AdmissionIdentity,
  SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import type { ReleaseDigests, ReleasePair } from "./shared-release.ts";

const run = promisify(execFile);

/** What is open: releases, folders and the exact database, as last opened. */
export type SharedRecord = {
  format: 1;
  identity: AdmissionIdentity;
  /** The operation that opened the gate. */
  operation: string;
  openedAt: string;
  releases: ReleasePair;
  roots: ReleasePair;
  approved: ReleaseDigests;
  objects: string;
  pictures: string;
};
export type SharedOperationKind =
  | "activate"
  | "backup"
  | "drill"
  | "update"
  | "restore"
  | "undo"
  | "recover"
  | "rebuild";
export type SharedOperation = {
  format: 1;
  operation: string;
  kind: SharedOperationKind;
  owner: GateOwner;
  startedAt: string;
  /** #1239: a backup taken while both services run. It closes nothing, so if it
   * is cut off there is nothing to recover, and its note stops counting. */
  live?: true;
  from?: SharedRecord;
  /** What opens if this operation succeeds with another database. */
  to?: Pick<SharedRecord, "releases" | "roots" | "approved"> & {
    candidateName: string;
    objects?: string;
    pictures?: string;
  };
  sourceOperation?: string;
  /** A first opening (#1256): exactly what it changes in the catalog, and what
   * was there before. The gate gets this operation's own id. */
  opening?: {
    deployment: string;
    database: SharedDatabaseIdentity;
    before: ProtectedValues;
  };
  /** A rebuild (#1256): the lost installation's journal, marked once it opened. */
  oldJournal?: string;
  /** An update is final from here: undo would drop saves people have made. */
  committed?: true;
  /** The unfinished update an undo belongs to. */
  update?: SharedOperation;
};
export type ProtectedValues = {
  ceiling: number;
  enabled: boolean;
  deployment: string | null;
  epoch: string;
};
export type SharedBackupEntry = {
  operation: string;
  at: string;
  file: string;
  kind: "backup" | "drill" | "update";
  releases: ReleasePair;
  roots: ReleasePair;
  approved: ReleaseDigests;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const path = (home: string, name: string) =>
  join(home, "state", `shared-${name}.json`);
export const operationPath = (home: string) => path(home, "operation");

/** Absent is an answer. Unreadable, readable by others or torn is not. */
async function readPrivate<T>(
  file: string,
  valid: (value: T) => boolean,
): Promise<T | undefined> {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (
      info.isFile() &&
      (info.mode & 0o077) === 0 &&
      info.uid === process.getuid?.() &&
      info.size < 4 * 1024 * 1024
    ) {
      const value = JSON.parse(await handle.readFile("utf8")) as T;
      if (valid(value)) return value;
    }
  } catch {
    // Reported below; the contents are not repeated.
  } finally {
    await handle.close();
  }
  throw new Error(`${file} cannot be trusted; nothing was changed`);
}

export const readRecord = (home: string) =>
  readPrivate<SharedRecord>(
    path(home, "release"),
    (r) =>
      r?.format === 1 &&
      uuid.test(r.operation) &&
      uuid.test(r.identity.deployment) &&
      [r.roots.research, r.roots.authoring, r.objects, r.pictures].every((p) =>
        p.startsWith("/"),
      ),
  );
export const writeRecord = (home: string, record: SharedRecord) =>
  writeState(path(home, "release"), record);

/**
 * #287: which database and folders are open is never a setting. In shared mode
 * this replaces them in `env`, for every command and for Producer Controls. Before
 * the first opening they lead nowhere, and never to the old database.
 */
export async function resolveSharedMode(
  home: string,
  env: Record<string, string>,
  options?: { closingAccess: boolean },
): Promise<{ shared?: SharedSettings; record?: SharedRecord }> {
  if (!(await sharedModeIsOn(home, env))) return {};
  // A rebuild (#1256) that was cut off between two renames left no gate folder,
  // and without one no command could start to recover it.
  if (
    !(await pathExists(gateRootOf(home))) &&
    (await readOperation(home))?.kind === "rebuild"
  )
    await mkdir(gateRootOf(home), { mode: 0o700 });
  const shared = await readSharedSettings(home, env, options);
  const record = await readRecord(home);
  if (record) env.PILOT_OBJECT_ROOT = record.objects;
  env.PILOT_PG_URL = await sharedDatabaseUrl(
    shared,
    "research",
    record?.identity.database.databaseName ?? "shared_catalog_not_opened",
  );
  env.AUTHORING_PORT = String(shared.authoringPort);
  env.AUTHORING_FRONT_DOOR_SECRET_FILE = join(
    shared.secretsDir,
    "front-door.secret",
  );
  return { shared, ...(record && { record }) };
}

const readNote = (file: string) =>
  readPrivate<SharedOperation>(
    file,
    (o) => o?.format === 1 && uuid.test(o.operation) && !!o.owner,
  );
const cutOff = async (note: SharedOperation | undefined) =>
  note?.live === true && !(await ownerStillRunning(note.owner));
export async function readOperation(
  home: string,
): Promise<SharedOperation | undefined> {
  const note = await readNote(path(home, "operation"));
  return (await cutOff(note)) ? undefined : note;
}
/** The backup that was cut off here, if nothing has run since. */
export async function readCutOffBackup(home: string) {
  const note = await readNote(path(home, "operation"));
  return (await cutOff(note)) ? note : undefined;
}
/** Moved away first and looked at again: another process may have replaced it. */
async function dropCutOffBackup(home: string) {
  if (!(await readCutOffBackup(home))) return;
  const file = path(home, "operation");
  const aside = join(home, "state", `.${randomUUID()}.tmp`);
  await rename(file, aside).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const moved = await readNote(aside);
  if (moved && !(await cutOff(moved))) await link(aside, file);
  await rm(aside, { force: true });
}
/** Only the owner of the operation may replace or clear its record. */
export const writeOperation = (home: string, operation: SharedOperation) =>
  writeState(path(home, "operation"), operation);
export async function clearOperation(home: string) {
  await rm(path(home, "operation"), { force: true });
  await syncDirectory(dirname(path(home, "operation")));
}

export const thisProcess = (): GateOwner => ({
  pid: process.pid,
  startedAtMs: Date.now() - process.uptime() * 1000,
  bootAtMs: bootTimeMs(),
});
export const ownedByUs = (operation: SharedOperation) =>
  operation.owner.pid === process.pid &&
  Math.abs(operation.owner.startedAtMs - thisProcess().startedAtMs) < 5_000;

/** A backup beside the running services takes seconds, every hour. */
const LIVE_WAIT_MS = 2 * 60_000;
export async function assertNoSharedOperation(home: string) {
  let found = await readOperation(home);
  for (
    const until = Date.now() + LIVE_WAIT_MS;
    found?.live && Date.now() < until;
  ) {
    await sleep(500);
    found = await readOperation(home);
  }
  if (!found) return;
  if (!ownedByUs(found) && (await ownerStillRunning(found.owner)))
    throw new Error(
      `A shared ${found.kind} is running. Try again when it has finished.`,
    );
  if (found.kind === "update" && !found.committed)
    throw new Error(
      "An update opened but was not finished. Run `npm run pilot -- update --recover`, or `update --undo` to go back.",
    );
  throw new Error(
    `A shared ${found.kind} stopped part-way. Run \`npm run pilot -- shared-recover\`.`,
  );
}

/** Written before anything is touched. Its existence is also the lock. */
export async function beginOperation(
  home: string,
  operation: Omit<SharedOperation, "format" | "owner" | "startedAt">,
): Promise<SharedOperation> {
  await ensurePrivateDir(join(home, "state"));
  await assertNoSharedOperation(home);
  await dropCutOffBackup(home);
  const value: SharedOperation = {
    format: 1,
    owner: thisProcess(),
    startedAt: new Date().toISOString(),
    ...operation,
  };
  // Complete first, then linked into place: a link never replaces a note that is
  // there, and nobody can find half of one.
  const temporary = join(home, "state", `.${randomUUID()}.tmp`);
  const handle = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, path(home, "operation"));
  } finally {
    await rm(temporary, { force: true });
  }
  await syncDirectory(join(home, "state"));
  return value;
}

/** Take over the record of an operation whose owner is provably gone. */
export async function adoptOperation(
  home: string,
  operation: SharedOperation,
): Promise<SharedOperation> {
  if (!ownedByUs(operation) && (await ownerStillRunning(operation.owner)))
    throw new Error(
      `The shared ${operation.kind} is still running (pid ${operation.owner.pid}).`,
    );
  const mine = { ...operation, owner: thisProcess() };
  await writeOperation(home, mine);
  return mine;
}

/** Move these out of `folder`, in this order, and make sure a power cut cannot
 * bring them back. It syncs also when an earlier try had moved them all. */
export async function moveAside(
  folder: string,
  target: string,
  names: readonly string[],
) {
  if (names.length) await ensurePrivateDir(target);
  for (const name of names) {
    await rename(join(folder, name), join(target, name));
    await syncDirectory(folder);
  }
  if (await pathExists(target)) await syncDirectory(target);
  await syncDirectory(folder);
  await syncDirectory(dirname(target));
}

export const sameOpening = (
  fence: AdmissionFence,
  identity: AdmissionIdentity,
) =>
  fence.deployment === identity.deployment &&
  fence.epoch === identity.epoch &&
  isDeepStrictEqual(fence.database, identity.database);

export const readBackups = async (home: string) =>
  (await readPrivate<SharedBackupEntry[]>(
    path(home, "backups"),
    (list) =>
      Array.isArray(list) &&
      list.every(
        (b) => uuid.test(b.operation) && !Number.isNaN(+new Date(b.at)),
      ),
  )) ?? [];
export const writeBackups = (home: string, list: SharedBackupEntry[]) =>
  writeState(path(home, "backups"), list);

export type SharedStart = "api" | "worker" | "authoring" | "broker";
export type StartRefusal = { at: string; problems: string[] };
export const readStartRefusal = (home: string, job: SharedStart) =>
  readPrivate<StartRefusal>(path(home, `refusal-${job}`), (r) =>
    Array.isArray(r?.problems),
  );
export async function noteStart(
  home: string,
  job: SharedStart,
  problems: readonly string[],
) {
  const file = path(home, `refusal-${job}`);
  if (problems.length)
    await writeState(file, { at: new Date().toISOString(), problems });
  else await rm(file, { force: true });
}

/** An absolute start time, the same on every read. Undefined only if `ps`
 * says there is no such process; any other failure is not "gone". */
export async function processStartedAt(
  pid: number,
): Promise<number | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error("Invalid process number");
  let stdout: string;
  try {
    ({ stdout } = await run("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
      timeout: 5_000,
    }));
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string };
    if (failed.code === 1 && !failed.stdout?.trim()) return undefined;
    throw error;
  }
  const at = Date.parse(stdout.trim() + " UTC");
  if (Number.isNaN(at)) throw new Error("Could not read a process start time");
  return at;
}
/** Start times are whole seconds; allow for that before calling it reuse. */
export async function leaseholderIsGone(pid: number, leasedAtMs: number) {
  const startedAt = await processStartedAt(pid);
  return startedAt === undefined || startedAt > leasedAtMs + 2_000;
}

export const pathExists = (file: string) =>
  lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

export type SharedOnlyStatus = {
  gate: string;
  operation: { kind: string; running: boolean } | null;
  releases: ReleasePair | null;
  database: string | null;
  jobs: Record<"broker" | "authoring", JobState>;
  authoringAnswers: string;
  problemReportsConfigured: boolean | null;
  backups: { operation: string; at: string; kind: string }[];
};
