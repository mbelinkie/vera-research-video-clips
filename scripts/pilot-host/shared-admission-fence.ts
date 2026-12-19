// TL#1256: shared on-disk admission protocol, mirrored verbatim in the
// Timeline project-service-host. No automatic stale-lock or lease cleanup.
// The host-private directory must be outside all backup/rollback roots.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const hash = /^[0-9a-f]{64}$/u;
const decimal = /^[1-9][0-9]{0,19}$/u;
const databaseName = /^[a-z][a-z0-9_]{0,62}$/u;

export type SharedDatabaseIdentity = Readonly<{
  systemIdentifier: string;
  databaseOid: string;
  databaseName: string;
}>;
export type AdmissionIdentity = Readonly<{
  deployment: string;
  database: SharedDatabaseIdentity;
  epoch: number;
}>;
export type AdmissionFence = AdmissionIdentity &
  Readonly<{
    format: 1;
    operation: string;
  }> &
  (
    | Readonly<{ mode: "closed" }>
    | Readonly<{ mode: "open"; proofDigest: string }>
  );
export type AdmissionBoundary =
  | "startup"
  | "http"
  | "socket"
  | "worker"
  | "agent"
  | "materializer"
  | "broker";
export type AdmissionService = "research" | "authoring" | "broker";
type LeaseRecord = AdmissionIdentity &
  Readonly<{
    format: 1;
    lease: string;
    operation: string;
    service: AdmissionService;
    boundary: AdmissionBoundary;
    pid: number;
  }>;
export type AdmissionLease = Readonly<{
  id: string;
  release(): Promise<void>;
}>;

export class SharedAdmissionRefusal extends Error {
  override readonly name = "SharedAdmissionRefusal";
  constructor() {
    super("Shared admission fence closed, unavailable or incomplete");
  }
}
const refuse = () => new SharedAdmissionRefusal();
const object = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const keys = (x: object, wanted: readonly string[]) =>
  Object.keys(x).sort().join(",") === [...wanted].sort().join(",");
function validDatabase(value: unknown): value is SharedDatabaseIdentity {
  return (
    object(value) &&
    keys(value, ["systemIdentifier", "databaseOid", "databaseName"]) &&
    typeof value.systemIdentifier === "string" &&
    decimal.test(value.systemIdentifier) &&
    BigInt(value.systemIdentifier) <= 18446744073709551615n &&
    typeof value.databaseOid === "string" &&
    decimal.test(value.databaseOid) &&
    BigInt(value.databaseOid) <= 4294967295n &&
    typeof value.databaseName === "string" &&
    databaseName.test(value.databaseName)
  );
}
function validIdentity(
  value: unknown,
): value is AdmissionIdentity & Record<string, unknown> {
  return (
    object(value) &&
    typeof value.deployment === "string" &&
    uuid.test(value.deployment) &&
    validDatabase(value.database) &&
    typeof value.epoch === "number" &&
    Number.isSafeInteger(value.epoch) &&
    value.epoch > 0
  );
}
function sameDatabase(a: SharedDatabaseIdentity, b: SharedDatabaseIdentity) {
  return (
    a.systemIdentifier === b.systemIdentifier &&
    a.databaseOid === b.databaseOid &&
    a.databaseName === b.databaseName
  );
}
function sameIdentity(a: AdmissionIdentity, b: AdmissionIdentity) {
  return (
    a.deployment === b.deployment &&
    sameDatabase(a.database, b.database) &&
    a.epoch === b.epoch
  );
}
function validFence(value: unknown): value is AdmissionFence {
  if (
    !object(value) ||
    !validIdentity(value) ||
    value.format !== 1 ||
    typeof value.operation !== "string" ||
    !uuid.test(value.operation)
  )
    return false;
  const base = [
    "format",
    "deployment",
    "database",
    "epoch",
    "operation",
    "mode",
  ];
  return value.mode === "closed"
    ? keys(value, base)
    : value.mode === "open" &&
        keys(value, [...base, "proofDigest"]) &&
        typeof value.proofDigest === "string" &&
        hash.test(value.proofDigest);
}
function sameFence(a: AdmissionFence, b: AdmissionFence) {
  return (
    sameIdentity(a, b) &&
    a.operation === b.operation &&
    a.mode === b.mode &&
    (a.mode === "closed" ||
      (b.mode === "open" && a.proofDigest === b.proofDigest))
  );
}
function permittedBoundary(
  service: AdmissionService,
  boundary: AdmissionBoundary,
) {
  switch (service) {
    case "research":
      return ["startup", "http", "worker", "materializer"].includes(boundary);
    case "authoring":
      return ["startup", "http", "socket", "agent", "materializer"].includes(
        boundary,
      );
    case "broker":
      return boundary === "startup" || boundary === "broker";
    default:
      return false;
  }
}
async function privateDirectory(path: string) {
  if (
    !isAbsolute(path) ||
    resolve(path) !== path ||
    (await realpath(path)) !== path
  )
    throw refuse();
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    (info.mode & 0o777) !== 0o700 ||
    typeof process.getuid !== "function" ||
    info.uid !== process.getuid()
  )
    throw refuse();
}
async function syncDirectory(path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
async function privateJson(path: string): Promise<unknown> {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await fd.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o777) !== 0o600 ||
      info.uid !== process.getuid?.() ||
      info.nlink !== 1 ||
      info.size > 16384
    )
      throw refuse();
    return JSON.parse(await fd.readFile("utf8")) as unknown;
  } finally {
    await fd.close();
  }
}
async function exclusiveJson(path: string, value: unknown) {
  const fd = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fd.writeFile(JSON.stringify(value) + "\n");
    await fd.sync();
  } finally {
    await fd.close();
  }
}

/** One short mkdir mutex protects read/check/create-lease and close/open.
 * A process crash leaves the mutex or lease behind: never assume it is stale.
 * Only explicit fenced recovery can reconcile such a record with process/DB
 * identity and authoritative terminal drain evidence. */
export class SharedAdmissionGate {
  constructor(readonly root: string) {}
  private get mutex() {
    return join(this.root, "gate.lock");
  }
  private get stateFile() {
    return join(this.root, "fence.json");
  }
  private get leases() {
    return join(this.root, "leases");
  }
  private leasePath(record: LeaseRecord) {
    return join(
      this.leases,
      record.service === "broker" && record.boundary === "broker"
        ? "broker-operation.json"
        : record.lease + ".json",
    );
  }

  private async exclusive<T>(
    action: (durable: <R>(write: () => Promise<R>) => Promise<R>) => Promise<T>,
  ): Promise<T> {
    await privateDirectory(this.root);
    const until = Date.now() + 1000;
    for (;;) {
      try {
        await mkdir(this.mutex, { mode: 0o700 });
        break;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          Date.now() >= until
        )
          throw refuse();
        await delay(10);
      }
    }
    // If fsync fails, leave the lock to prevent another opener.
    await syncDirectory(this.root);
    let uncertain = false;
    const durable = async <R>(write: () => Promise<R>) => {
      uncertain = true;
      const value = await write();
      uncertain = false;
      return value;
    };
    try {
      return await action(durable);
    } finally {
      if (!uncertain) {
        await rmdir(this.mutex);
        await syncDirectory(this.root);
      }
    }
  }
  private async read(): Promise<AdmissionFence> {
    await privateDirectory(this.leases);
    const value = await privateJson(this.stateFile);
    if (!validFence(value)) throw refuse();
    return value;
  }
  private async replace(state: AdmissionFence) {
    const temporary = join(this.root, ".fence-" + randomUUID());
    await exclusiveJson(temporary, state);
    await rename(temporary, this.stateFile);
    await syncDirectory(this.root);
  }
  /** Initial provisioning only. Missing state after activation is not a
   * recovery strategy: the maintenance owner must establish a fresh empty root. */
  async initializeClosed(
    identity: AdmissionIdentity,
    operation: string,
  ): Promise<AdmissionFence> {
    if (
      !validIdentity(identity) ||
      identity.epoch !== 1 ||
      !uuid.test(operation)
    )
      throw refuse();
    return this.exclusive(async (durable) => {
      if ((await readdir(this.root)).some((name) => name !== "gate.lock"))
        throw refuse();
      const state: AdmissionFence = {
        format: 1,
        ...identity,
        operation,
        mode: "closed",
      };
      if (!validFence(state)) throw refuse();
      await durable(async () => {
        await mkdir(this.leases, { mode: 0o700 });
        await exclusiveJson(this.stateFile, state);
        await syncDirectory(this.root);
      });
      return state;
    });
  }

  async admit(
    identity: AdmissionIdentity,
    service: AdmissionService,
    boundary: AdmissionBoundary,
  ): Promise<AdmissionLease> {
    if (!validIdentity(identity) || !permittedBoundary(service, boundary))
      throw refuse();
    const record = await this.exclusive(async (durable) => {
      const state = await this.read();
      if (state.mode !== "open" || !sameIdentity(state, identity))
        throw refuse();
      // A durable broker-operation lease is also an admission barrier. The
      // writer already has its operation lease before requesting a permit.
      // While the broker is active (or crashed), no new work can be admitted.
      // A restarted broker cannot silently acquire a second operation lease.
      try {
        await lstat(join(this.leases, "broker-operation.json"));
        throw refuse();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const lease: LeaseRecord = {
        format: 1,
        deployment: state.deployment,
        database: state.database,
        epoch: state.epoch,
        operation: state.operation,
        service,
        boundary,
        lease: randomUUID(),
        pid: process.pid,
      };
      await durable(async () => {
        await exclusiveJson(this.leasePath(lease), lease);
        await syncDirectory(this.leases);
      });
      return lease;
    });
    let release: Promise<void> | undefined;
    return {
      id: record.lease,
      release: () =>
        (release ??= this.exclusive(async (durable) => {
          // A lease from the previous OPEN may finish after CLOSED. Its exact
          // record, not the current epoch, authorizes release of this one file.
          await privateDirectory(this.leases);
          const path = this.leasePath(record);
          const actual = await privateJson(path);
          if (JSON.stringify(actual) !== JSON.stringify(record)) throw refuse();
          await durable(async () => {
            await unlink(path);
            await syncDirectory(this.leases);
          });
        })),
    };
  }

  async close(
    expectedOpen: AdmissionIdentity,
    operation: string,
  ): Promise<AdmissionFence> {
    if (
      !validIdentity(expectedOpen) ||
      !uuid.test(operation) ||
      expectedOpen.epoch >= Number.MAX_SAFE_INTEGER
    )
      throw refuse();
    return this.exclusive(async (durable) => {
      const state = await this.read();
      const next: AdmissionFence = {
        format: 1,
        deployment: expectedOpen.deployment,
        database: expectedOpen.database,
        epoch: expectedOpen.epoch + 1,
        operation,
        mode: "closed",
      };
      if (state.mode === "closed" && sameFence(state, next)) return state;
      if (state.mode !== "open" || !sameIdentity(state, expectedOpen))
        throw refuse();
      await durable(() => this.replace(next));
      return next;
    });
  }

  async assertDrained(closed: AdmissionFence): Promise<void> {
    await this.exclusive(async () => {
      await this.requireDrained(closed);
    });
  }
  private async requireDrained(closed: AdmissionFence) {
    const state = await this.read();
    if (
      !validFence(closed) ||
      closed.mode !== "closed" ||
      !sameFence(state, closed) ||
      (await readdir(this.leases)).length !== 0
    )
      throw refuse();
  }

  /** Serialize pre-restore reconciliation with promotion. The callback runs
   * under the same mutex as openVerified and cannot reopen admission. */
  async withDrainedFence<T>(
    closed: AdmissionFence,
    action: () => Promise<T>,
  ): Promise<T> {
    return this.exclusive(async () => {
      await this.requireDrained(closed);
      const result = await action();
      await this.requireDrained(closed);
      return result;
    });
  }

  /** Trusted maintenance adapter only. It must independently re-read all
   * promotion evidence AND close the DB roles on partial grant failure. The
   * filesystem gate alone is not a production promotion authorization. */
  async openVerified(
    closed: AdmissionFence,
    verifyAndPrepare: (exact: AdmissionFence) => Promise<string>,
  ): Promise<AdmissionFence> {
    return this.exclusive(async (durable) => {
      await this.requireDrained(closed);
      const proofDigest = await verifyAndPrepare(closed);
      if (!hash.test(proofDigest)) throw refuse();
      await this.requireDrained(closed);
      const state: AdmissionFence = { ...closed, mode: "open", proofDigest };
      if (!validFence(state)) throw refuse();
      await durable(() => this.replace(state));
      return state;
    });
  }
}
