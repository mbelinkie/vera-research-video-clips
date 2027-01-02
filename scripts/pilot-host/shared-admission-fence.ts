// TL#1256: shared on-disk admission protocol, mirrored in the Timeline's
// project-service-host. The files and lock on disk must stay identical there.
// No automatic stale-lock or lease cleanup.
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
import { uptime } from "node:os";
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
export type OwnedProcess = Readonly<{ service: AdmissionService; pid: number }>;
export type TerminalDrainReceipt = Readonly<{
  fence: AdmissionFence;
  startup: LeaseRecord;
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
/** Another holder kept the mutex for the whole wait. Nothing was read or
 * written, so the same step may safely be tried again. */
class MutexBusy extends SharedAdmissionRefusal {}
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
/** A forced flush takes 40 ms or more on a busy Mac, and everyone waits for the
 * same lock: seven per web request made pages time out, and the once-a-second
 * background pass kept the worker from ever getting a turn. It only matters
 * after a power cut, which ends every request and piece of background work
 * anyway. The gate itself, startup and the broker keep theirs. */
const mustFlush = (boundary: AdmissionBoundary) =>
  boundary === "startup" || boundary === "broker";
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
/** Leases for web requests and background work are written without a forced
 * flush, so a power cut can leave one unreadable. Whoever held it died with the Mac. */
async function tornByPowerCut(path: string, error: unknown) {
  return (
    error instanceof SyntaxError &&
    (await lstat(path)).mtimeMs < Date.now() - uptime() * 1000
  );
}
async function exclusiveJson(path: string, value: unknown, flush = true) {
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
    if (flush) await fd.sync();
  } finally {
    await fd.close();
  }
}

/** One short mkdir mutex protects read/check/create-lease and close/open.
 * A process crash leaves the mutex or lease behind: never assume it is stale.
 * Only explicit fenced recovery can reconcile such a record with process/DB
 * identity and authoritative terminal drain evidence. */
export class SharedAdmissionGate {
  private heldDrain: { token: symbol; fence: AdmissionFence } | undefined;
  private leaseQueue: Promise<unknown> = Promise.resolve();
  private lastTurn = 0;
  constructor(
    readonly root: string,
    private readonly releaseWaitMs = 30_000,
  ) {}
  private get mutex() {
    return join(this.root, "gate.lock");
  }
  private get stateFile() {
    return join(this.root, "fence.json");
  }
  private get leases() {
    return join(this.root, "leases");
  }
  private drainPath(fence: AdmissionFence) {
    return join(this.root, "drain-" + fence.operation);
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
    waitingSince = Date.now(),
    flush = true,
  ): Promise<T> {
    await privateDirectory(this.root);
    const until = waitingSince + 1000;
    for (;;) {
      try {
        await mkdir(this.mutex, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw refuse();
        if (Date.now() >= until) throw new MutexBusy();
        await delay(10);
      }
    }
    // If fsync fails, leave the lock to prevent another opener.
    if (flush) await syncDirectory(this.root);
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
        if (flush) await syncDirectory(this.root);
      }
    }
  }
  /** This process's admissions and releases take the mutex in arrival order.
   * The wait restarts whenever one of them gets through, so a long queue is
   * not a timeout, but everyone behind a stuck mutex still fails together.
   * Maintenance steps stay out of the queue: they may nest lease work. */
  private queued<T>(
    action: (durable: <R>(write: () => Promise<R>) => Promise<R>) => Promise<T>,
    flush: boolean,
  ): Promise<T> {
    const arrived = Date.now();
    const turn = this.leaseQueue.then(() =>
      this.exclusive(
        async (durable) => {
          try {
            return await action(durable);
          } finally {
            this.lastTurn = Date.now();
          }
        },
        Math.max(arrived, this.lastTurn),
        flush,
      ),
    );
    this.leaseQueue = turn.catch(() => undefined);
    return turn;
  }
  private async queuedRelease(
    action: (
      durable: <R>(write: () => Promise<R>) => Promise<R>,
    ) => Promise<void>,
    flush: boolean,
  ): Promise<void> {
    const until = Date.now() + this.releaseWaitMs;
    for (;;) {
      try {
        return await this.queued(action, flush);
      } catch (error) {
        // Only a wait that never got the mutex is retried. Any other failure
        // is uncertain and must reach the caller, with the lease still held.
        if (!(error instanceof MutexBusy) || Date.now() >= until) throw error;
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
        // Never half written: unreadable has to mean damaged.
        await this.replace(state);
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
    // A membership change takes a moment; ordinary requests wait for it.
    let record = await this.tryAdmit(identity, service, boundary);
    const until = Date.now() + 2000;
    while (!record) {
      if (Date.now() >= until) throw refuse();
      await delay(20);
      record = await this.tryAdmit(identity, service, boundary);
    }
    return this.leaseOf(record);
  }

  private async tryAdmit(
    identity: AdmissionIdentity,
    service: AdmissionService,
    boundary: AdmissionBoundary,
  ): Promise<LeaseRecord | undefined> {
    const flush = mustFlush(boundary);
    return this.queued(async (durable) => {
      const state = await this.read();
      if (state.mode !== "open" || !sameIdentity(state, identity))
        throw refuse();
      // A durable broker-operation lease is also an admission barrier. The
      // writer already has its operation lease before requesting a permit.
      // While the broker is active (or crashed), no new work can be admitted.
      // A restarted broker cannot silently acquire a second operation lease.
      try {
        await lstat(join(this.leases, "broker-operation.json"));
        return undefined;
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
        await exclusiveJson(this.leasePath(lease), lease, flush);
        if (flush) await syncDirectory(this.leases);
      });
      return lease;
    }, flush);
  }

  private leaseOf(record: LeaseRecord): AdmissionLease {
    const flush = mustFlush(record.boundary);
    let release: Promise<void> | undefined;
    return {
      id: record.lease,
      release: () =>
        (release ??= this.queuedRelease(async (durable) => {
          // A lease from the previous OPEN may finish after CLOSED. Its exact
          // record, not the current epoch, authorizes release of this one file.
          await privateDirectory(this.leases);
          const path = this.leasePath(record);
          const actual = await privateJson(path);
          if (JSON.stringify(actual) !== JSON.stringify(record)) throw refuse();
          await durable(async () => {
            if (record.boundary === "startup") {
              const state = await this.read();
              if (state.mode === "closed") {
                if (
                  state.epoch !== record.epoch + 1 ||
                  state.deployment !== record.deployment ||
                  !sameDatabase(state.database, record.database)
                )
                  throw refuse();
                const dir = this.drainPath(state);
                await privateDirectory(dir);
                // Receipt must reach disk before the startup lease disappears.
                await exclusiveJson(join(dir, record.lease + ".json"), {
                  fence: state,
                  startup: record,
                });
                await syncDirectory(dir);
              }
            }
            await unlink(path);
            if (flush) await syncDirectory(this.leases);
          });
        }, flush)),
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
      await durable(async () => {
        const dir = this.drainPath(next);
        await mkdir(dir, { mode: 0o700 });
        const startup: LeaseRecord[] = [];
        for (const name of await readdir(this.leases)) {
          const path = join(this.leases, name);
          let lease: unknown;
          try {
            lease = await privateJson(path);
          } catch (error) {
            // retireDeadLeases removes it.
            if (await tornByPowerCut(path, error)) continue;
            throw error;
          }
          if (
            !validIdentity(lease) ||
            !object(lease) ||
            lease.format !== 1 ||
            !sameIdentity(lease, expectedOpen) ||
            lease.operation !== state.operation ||
            typeof lease.lease !== "string" ||
            !uuid.test(lease.lease) ||
            typeof lease.pid !== "number" ||
            !Number.isSafeInteger(lease.pid) ||
            lease.pid <= 0 ||
            typeof lease.service !== "string" ||
            typeof lease.boundary !== "string" ||
            !permittedBoundary(
              lease.service as AdmissionService,
              lease.boundary as AdmissionBoundary,
            )
          )
            throw refuse();
          if (lease.boundary === "startup") {
            if (name !== lease.lease + ".json") throw refuse();
            startup.push(lease as LeaseRecord);
          }
        }
        await exclusiveJson(join(dir, "startup.json"), startup);
        await syncDirectory(dir);
        // Last, so a crash never leaves the gate closed without its inventory.
        await this.replace(next);
      });
      return next;
    });
  }

  /**
   * Retire what a process that no longer exists left behind: a crash or a
   * power cut releases nothing. The host must prove each process is gone, and
   * the database fence that follows proves none of its statements still run.
   * The planned processes are drained normally and are skipped, unless the
   * operator explicitly recovers one of them that stopped without a receipt.
   */
  async retireDeadLeases(
    closed: AdmissionFence,
    planned: readonly OwnedProcess[],
    isGone: (pid: number, leasedAtMs: number) => Promise<boolean>,
    recoverPlanned = false,
  ): Promise<number> {
    return this.exclusive(async (durable) => {
      const state = await this.read();
      if (closed.mode !== "closed" || !sameFence(state, closed)) throw refuse();
      const dir = this.drainPath(closed);
      await privateDirectory(dir);
      const retired: LeaseRecord[] = [];
      for (const name of await readdir(this.leases)) {
        const path = join(this.leases, name);
        let lease: LeaseRecord;
        try {
          lease = (await privateJson(path)) as LeaseRecord;
        } catch (error) {
          if (!(await tornByPowerCut(path, error))) throw error;
          await unlink(path);
          continue;
        }
        if (
          !validIdentity(lease) ||
          lease.epoch + 1 !== closed.epoch ||
          lease.deployment !== closed.deployment ||
          !sameDatabase(lease.database, closed.database) ||
          !Number.isSafeInteger(lease.pid) ||
          !uuid.test(lease.lease) ||
          this.leasePath(lease) !== path
        )
          throw refuse();
        const own = planned.some((p) => p.pid === lease.pid);
        if (own && !recoverPlanned) continue;
        if (!(await isGone(lease.pid, (await lstat(path)).mtimeMs)))
          throw refuse();
        await durable(async () => {
          // A permanent note of every lease that had no receipt of its own.
          await exclusiveJson(
            join(this.root, "retired-" + lease.lease + ".json"),
            { fence: closed, lease },
          );
          if (own && lease.boundary === "startup") {
            await exclusiveJson(join(dir, lease.lease + ".json"), {
              fence: closed,
              startup: lease,
            });
            await syncDirectory(dir);
          }
          if (!own && lease.boundary === "startup") {
            const file = join(dir, "startup.json");
            const kept = ((await privateJson(file)) as LeaseRecord[]).filter(
              (item) => item.lease !== lease.lease,
            );
            const temporary = join(this.root, ".startup-" + randomUUID());
            await exclusiveJson(temporary, kept);
            await rename(temporary, file);
            await syncDirectory(dir);
          }
          await unlink(path);
          await syncDirectory(this.leases);
          await syncDirectory(this.root);
        });
        retired.push(lease);
      }
      return retired.length;
    });
  }

  /** Who holds a lease now. Read before a planned close, while a live process
   * still means "put everything back", not "both services stay closed". */
  async leaseholders(): Promise<
    readonly (OwnedProcess & {
      leasedAtMs: number;
      boundary: AdmissionBoundary;
    })[]
  > {
    return this.exclusive(async () => {
      await privateDirectory(this.leases);
      const holders = [];
      for (const name of await readdir(this.leases)) {
        const path = join(this.leases, name);
        let lease: LeaseRecord;
        try {
          lease = (await privateJson(path)) as LeaseRecord;
        } catch (error) {
          if (await tornByPowerCut(path, error)) continue;
          throw error;
        }
        if (
          !validIdentity(lease) ||
          !Number.isSafeInteger(lease.pid) ||
          lease.pid <= 0
        )
          throw refuse();
        holders.push({
          service: lease.service,
          pid: lease.pid,
          boundary: lease.boundary,
          leasedAtMs: (await lstat(path)).mtimeMs,
        });
      }
      return holders;
    });
  }

  /** The gate as it is on disk. Absent only if it was never opened here. */
  async current(): Promise<AdmissionFence | undefined> {
    await privateDirectory(this.root);
    try {
      await lstat(this.stateFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return this.read();
  }

  /** Explicit recovery only, after the host proved that the operation's owner
   * and every service are gone: nobody is left who could hold the mutex. */
  async removeAbandonedMutex(): Promise<boolean> {
    await privateDirectory(this.root);
    try {
      await rmdir(this.mutex);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    await syncDirectory(this.root);
    return true;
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
    action: (token: symbol) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(async () => {
      await this.requireDrained(closed);
      const token = Symbol("held drain");
      this.heldDrain = { token, fence: closed };
      try {
        const result = await action(token);
        await this.requireDrained(closed);
        return result;
      } finally {
        this.heldDrain = undefined;
      }
    });
  }

  /** An in-process, non-persistable capability for a nested maintenance step.
   * Never acquire the same filesystem mutex recursively, or accept a token
   * from another gate instance or a completed callback. */
  async assertHeldDrain(closed: AdmissionFence, token: symbol): Promise<void> {
    if (
      this.heldDrain?.token !== token ||
      !sameFence(this.heldDrain.fence, closed)
    )
      throw refuse();
    await this.requireDrained(closed);
    if (this.heldDrain?.token !== token) throw refuse();
  }

  private async terminalReceipts(
    closed: AdmissionFence,
    expected: readonly OwnedProcess[],
    writersOnly: boolean,
  ): Promise<readonly TerminalDrainReceipt[]> {
    const state = await this.read();
    if (
      !validFence(closed) ||
      closed.mode !== "closed" ||
      !sameFence(state, closed)
    )
      throw refuse();
    const dir = this.drainPath(closed);
    await privateDirectory(dir);
    const inventory = await privateJson(join(dir, "startup.json"));
    if (
      !Array.isArray(inventory) ||
      // None expected: the host stopped every service first (#287). Each one
      // listed then either left its receipt or was retired as provably gone.
      (expected.length !== 0 &&
        (inventory.length !== expected.length ||
          expected.length !== 4 ||
          expected.filter((p) => p.service === "research").length !== 2 ||
          expected.filter((p) => p.service === "authoring").length !== 1 ||
          expected.filter((p) => p.service === "broker").length !== 1)) ||
      new Set(expected.map((p) => p.pid)).size !== expected.length
    )
      throw refuse();
    const remaining = [...expected];
    const receipts: TerminalDrainReceipt[] = [];
    const files = new Set(await readdir(dir));
    files.delete("startup.json");
    for (const item of inventory as unknown[]) {
      if (
        !validIdentity(item) ||
        !object(item) ||
        item.format !== 1 ||
        item.boundary !== "startup" ||
        typeof item.lease !== "string" ||
        !uuid.test(item.lease) ||
        item.deployment !== closed.deployment ||
        !sameDatabase(item.database, closed.database) ||
        item.epoch + 1 !== closed.epoch ||
        typeof item.operation !== "string" ||
        !uuid.test(item.operation)
      )
        throw refuse();
      if (expected.length) {
        const index = remaining.findIndex(
          (p) => p.pid === item.pid && p.service === item.service,
        );
        if (index < 0) throw refuse();
        remaining.splice(index, 1);
      }
      const filename = item.lease + ".json";
      // The broker must remain available while writers drain. Its startup
      // lease is expected to be present and no broker receipt may substitute
      // for the three positive writer receipts.
      if (writersOnly && item.service === "broker") {
        if (
          files.has(filename) ||
          JSON.stringify(await privateJson(join(this.leases, filename))) !==
            JSON.stringify(item)
        )
          throw refuse();
        continue;
      }
      if (!files.delete(filename)) throw refuse();
      const receipt = { fence: closed, startup: item };
      if (
        JSON.stringify(await privateJson(join(dir, filename))) !==
        JSON.stringify(receipt)
      )
        throw refuse();
      receipts.push(receipt as TerminalDrainReceipt);
    }
    if (remaining.length || files.size) throw refuse();
    return receipts;
  }

  /** The broker is not stopped while a writer startup/work lease remains
   * or a writer exit has no positive terminal receipt. */
  async assertWritersDrained(
    closed: AdmissionFence,
    expected: readonly OwnedProcess[],
  ): Promise<void> {
    await this.exclusive(async () => {
      await this.terminalReceipts(closed, expected, true);
      for (const name of await readdir(this.leases)) {
        const record = await privateJson(join(this.leases, name));
        if (
          !validIdentity(record) ||
          !object(record) ||
          record.deployment !== closed.deployment ||
          !sameDatabase(record.database, closed.database) ||
          record.epoch + 1 !== closed.epoch ||
          record.service !== "broker" ||
          !["startup", "broker"].includes(String(record.boundary))
        )
          throw refuse();
      }
    });
  }

  /** Require positive terminal proof for each process observed by the trusted
   * host owner before close, not merely an empty lease directory or process exit.
   * The inventory was captured under the same mutex as CLOSED. */
  async withTerminalDrainFence<T>(
    closed: AdmissionFence,
    expected: readonly OwnedProcess[],
    action: (
      receipts: readonly TerminalDrainReceipt[],
      token: symbol,
    ) => Promise<T>,
  ): Promise<T> {
    return this.withDrainedFence(closed, async (token) => {
      const receipts = await this.terminalReceipts(closed, expected, false);
      const result = await action(receipts, token);
      await this.terminalReceipts(closed, expected, false);
      return result;
    });
  }

  /** Trusted maintenance adapter only. It must independently re-read all
   * promotion evidence AND close the DB roles on partial grant failure. The
   * filesystem gate alone is not a production promotion authorization.
   * Promoting a restored copy names that copy's exact database here. */
  async openVerified(
    closed: AdmissionFence,
    verifyAndPrepare: (
      exact: AdmissionFence,
    ) => Promise<
      string | { proofDigest: string; database: SharedDatabaseIdentity }
    >,
  ): Promise<AdmissionFence> {
    return this.exclusive(async (durable) => {
      await this.requireDrained(closed);
      const prepared = await verifyAndPrepare(closed);
      const { proofDigest, database } =
        typeof prepared === "string"
          ? { proofDigest: prepared, database: closed.database }
          : prepared;
      if (!hash.test(proofDigest)) throw refuse();
      await this.requireDrained(closed);
      const state: AdmissionFence = {
        ...closed,
        database,
        mode: "open",
        proofDigest,
      };
      if (!validFence(state)) throw refuse();
      await durable(() => this.replace(state));
      return state;
    });
  }
}
