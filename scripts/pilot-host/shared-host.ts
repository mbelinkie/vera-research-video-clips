// #287: builds the #1256 SharedHost from this Mac's settings and runs the four
// shared operations through one shape: note it, stop everything, prove it is
// gone, do it, start again. If anything fails, recover before reporting it.
import { randomUUID } from "node:crypto";
import { access, readdir, rm, rmdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import {
  disableAccessJob,
  enableAccessJob,
  pilotUpdateLockPath,
  readAccessIntent,
  type AccessLaunchd,
} from "./access-intent.ts";
import { readState, signInsPath, syncDirectory, writeState } from "./files.ts";
import {
  BackupNotPossible,
  ownerStillRunning,
  runSharedLiveBackup,
  sha256File,
  type BackupResult,
  type HostSettings,
  type RunState,
} from "./operations.ts";
import { backupName, backupsToPrune } from "./retention.ts";
import {
  sharedDatabaseUrl,
  SharedRefusal,
  type SharedSettings,
} from "./shared-config.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
} from "./shared-admission-fence.ts";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import {
  releaseMigrator,
  reopenSharedOriginal,
  runSharedNightlyBackup,
  runSharedRestore,
  runSharedUpdate,
  type OpenedRelease,
  type ReleaseDigests,
  type ReleasePair,
  type SharedHost,
} from "./shared-release.ts";
import { recoverRebuild } from "./shared-lost.ts";
import { recoverOpening } from "./shared-opening.ts";
import { journalOf, versionProblems } from "./shared-start.ts";
import {
  adoptOperation,
  assertNoSharedOperation,
  beginOperation,
  clearOperation,
  leaseholderIsGone,
  pathExists,
  readBackups,
  readCutOffBackup,
  readOperation,
  readRecord,
  readStartRefusal,
  sameOpening,
  writeBackups,
  writeOperation,
  writeRecord,
  type SharedBackupEntry,
  type SharedOperation,
  type SharedRecord,
} from "./shared-state.ts";
import {
  activeReleasePath,
  PILOT_START_TIMEOUT_MS,
  pendingReleasePath,
  type PilotRelease,
} from "./update.ts";

/** Both services and the broker, which must outlive the writers it serves. */
const writers = ["worker", "api", "authoring"] as const;
export const services = [...writers, "broker"] as const;
const serviceNames = {
  research: "Research",
  authoring: "Authoring",
  broker: "the journal broker",
} as const;

export type SharedHostContext = {
  /** The service account's HOME, distinct from PILOT_HOME. */
  authoringHome: string;
  settings: HostSettings;
  shared: SharedSettings;
  launchd: AccessLaunchd;
  /** Write every LaunchAgent for the releases in this record. */
  writePlists(record: SharedRecord): Promise<void>;
  waitForApi(commit: string, timeoutMs: number): Promise<void>;
  log(line: string): void;
  startTimeoutMs?: number;
};

export async function requireRecord(home: string): Promise<SharedRecord> {
  const record = await readRecord(home);
  if (!record)
    throw new Error(
      "The shared catalog has never been opened on this Mac. The cutover opens it with `shared-activate`.",
    );
  return record;
}

async function connectTo(url: string): Promise<DatabaseFenceConnection> {
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5_000,
  });
  // A connection lost between two statements must fail the next one, not the host.
  client.on("error", () => undefined);
  await client.connect();
  return {
    query: client.query.bind(client) as DatabaseFenceConnection["query"],
    release: () => void client.end().catch(() => undefined),
  };
}

export const connectOperator = async (
  shared: SharedSettings,
  database: string,
) => connectTo(await sharedDatabaseUrl(shared, "operator", database));

export const connectMaintenance = async (
  shared: SharedSettings,
  database: string,
) => connectTo(await sharedDatabaseUrl(shared, "maintenance", database));

/** A trusting pg_hba.conf makes every password file meaningless. */
export async function assertPasswordsAreChecked(shared: SharedSettings) {
  for (const user of [
    shared.operatorLogin,
    "vera_catalog_runtime",
    "vera_authoring_runtime",
    "vera_authority_journal_broker",
    "vera_authority_maintenance",
  ]) {
    const code = await connectTo(
      `postgresql://${user}:wrong-${randomUUID()}@127.0.0.1:${shared.pgPort}/postgres`,
    ).then(
      (db) => {
        db.release();
        return "accepted";
      },
      (error: { code?: string }) => error.code ?? "unreachable",
    );
    // 28P01: the password was checked and refused.
    if (code !== "28P01")
      throw new Error(
        code === "unreachable" || code === "ECONNREFUSED"
          ? "PostgreSQL is not reachable."
          : `PostgreSQL does not check the password of ${user} on this Mac. Set scram-sha-256 for 127.0.0.1 in pg_hba.conf first.`,
      );
  }
}

export const candidateNameFor = (operation: string) =>
  "vera_shared_" + operation.replaceAll("-", "");
export const candidateRootFor = (shared: SharedSettings, operation: string) =>
  join(shared.assetsRoot, "shared-candidate-" + operation);

type Run = {
  operation: SharedOperation;
  host: SharedHost;
  /** Set once `start` ran; what is not healthy then, by name. */
  started?: string[];
};

export async function stopServices(ctx: SharedHostContext) {
  const results = await Promise.allSettled(
    writers.map((job) => ctx.launchd.unload(job)),
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  await ctx.launchd.unload("broker");
}
async function assertServicesStopped(ctx: SharedHostContext) {
  for (const job of services)
    if (await ctx.launchd.loaded(job))
      throw new Error(`The ${job} service is loaded again`);
}

/** After stopServices: nobody may still hold a lease. Asked before the gate is
 * closed, while the answer "someone does" can still be undone by starting again. */
export async function assertNobodyHoldsLeases(ctx: SharedHostContext) {
  // Never opened here, so no lease was ever given out.
  if (!(await pathExists(join(ctx.shared.gateRoot, "fence.json")))) return;
  const gate = new SharedAdmissionGate(ctx.shared.gateRoot);
  const until = Date.now() + 10_000;
  // All services are stopped and this operation is the only one, so a mutex
  // that does not come free within its own wait was left by a killed process.
  let holders = await gate.leaseholders().catch(async () => {
    if (await gate.removeAbandonedMutex())
      ctx.log("Removed a gate lock left by a stopped process.");
    return gate.leaseholders();
  });
  for (;;) {
    const alive = [];
    for (const holder of holders)
      if (!(await leaseholderIsGone(holder.pid, holder.leasedAtMs)))
        alive.push(holder);
    if (!alive.length) break;
    if (Date.now() > until)
      throw new Error(
        `${serviceNames[alive[0]!.service]} is still running outside launchd (pid ${alive[0]!.pid}). Nothing was closed.`,
      );
    await sleep(500);
    holders = await gate.leaseholders();
  }
  if (holders.length)
    ctx.log(
      `${holders.length} unfinished piece(s) of work were left by a service that did not stop cleanly; they will be done again or were never saved.`,
    );
}

/** Start what the Producer wants on, and say what is not healthy. */
export async function startServices(
  ctx: SharedHostContext,
  record: SharedRecord,
): Promise<string[]> {
  const { home } = ctx.settings;
  const wanted = async () => (await readAccessIntent(home)).intent.api;
  if (!(await wanted())) {
    ctx.log("Research is saved as stopped, so nothing was started.");
    return [];
  }
  const worker = ctx.settings.transcriptionEnabled === true;
  for (const job of ["broker", "authoring", "api"] as const)
    await enableAccessJob(ctx.launchd, job);
  if (worker) await enableAccessJob(ctx.launchd, "worker");
  const timeout = ctx.startTimeoutMs ?? PILOT_START_TIMEOUT_MS;
  const until = Date.now() + timeout;
  const problems: string[] = [];
  const explain = async (job: (typeof services)[number], text: string) => {
    const refusal = await readStartRefusal(home, job).catch(() => undefined);
    problems.push(refusal ? `${text}: ${refusal.problems.join("; ")}` : text);
  };
  await ctx
    .waitForApi(record.releases.research, timeout)
    .catch(() => explain("api", "Research did not start"));
  const gate = new SharedAdmissionGate(ctx.shared.gateRoot);
  const expected = { research: worker ? 2 : 1, authoring: 1, broker: 1 };
  let missing: string[] = [];
  do {
    const holders = await gate.leaseholders().catch(() => []);
    const running: string[] = [];
    for (const h of holders)
      if (
        h.boundary === "startup" &&
        !(await leaseholderIsGone(h.pid, h.leasedAtMs))
      )
        running.push(h.service);
    missing = Object.entries(expected)
      .filter(
        ([service, count]) =>
          running.filter((name) => name === service).length < count,
      )
      .map(([service]) => service);
    if (
      !missing.length &&
      !problems.length &&
      (await authoringAnswer(ctx)).authoring !== "ok"
    )
      missing = ["authoring"];
    if (!missing.length || !(await wanted())) break;
    await sleep(500);
  } while (Date.now() < until);
  if (missing.includes("broker"))
    await explain("broker", "The journal broker is not running");
  if (missing.includes("authoring"))
    await explain("authoring", "Authoring is not answering Research");
  if (missing.includes("research") && !problems.length)
    await explain(
      worker ? "worker" : "api",
      worker ? "The transcription worker is not running" : "Research stopped",
    );
  return problems;
}

/** What the running Research says about Authoring, with the secret it holds. */
export async function authoringAnswer(
  ctx: Pick<SharedHostContext, "settings">,
): Promise<{ authoring: string; problemReportsConfigured?: boolean }> {
  try {
    const response = await fetch(
      `http://127.0.0.1:${ctx.settings.operatorPort}/__operator/diagnostics`,
      { signal: AbortSignal.timeout(4_000), redirect: "error" },
    );
    const body = (await response.json()) as {
      authoring?: string;
      problemReportsConfigured?: boolean;
    };
    return {
      authoring: body.authoring ?? "unknown",
      ...(body.authoring === "ok" &&
        typeof body.problemReportsConfigured === "boolean" && {
          problemReportsConfigured: body.problemReportsConfigured,
        }),
    };
  } catch {
    return { authoring: "unknown" };
  }
}

async function buildHost(
  ctx: SharedHostContext,
  record: SharedRecord,
  operation: SharedOperation,
): Promise<Run> {
  const { shared } = ctx;
  const { home } = ctx.settings;
  const unused = () =>
    Promise.reject(new Error("The host stops its services before draining"));
  const run = { operation } as Run;
  const database = record.identity.database.databaseName;
  run.host = {
    settings: { ...ctx.settings, objectRoot: record.objects },
    maintenance: {
      home,
      gate: new SharedAdmissionGate(shared.gateRoot),
      identity: record.identity,
      operation: operation.operation,
      operatorLogin: shared.operatorLogin,
      connectOperator: () => connectOperator(shared, database),
      jobs: {
        inspect: unused,
        stopExact: unused,
        assertStopped: unused,
        isGone: leaseholderIsGone,
      },
      allStopped: {
        assertStopped: () => assertServicesStopped(ctx),
        openedBy: record.operation,
      },
    },
    journal: journalOf(shared, record.identity.deployment),
    operatorUrl: await sharedDatabaseUrl(shared, "operator", database),
    retainedPicturesRoot: record.pictures,
    assetsRoot: shared.assetsRoot,
    releases: record.releases,
    connectOperatorTo: (name) => connectOperator(shared, name),
    connectMaintenanceTo: (name) => connectMaintenance(shared, name),
    async start(opened) {
      run.started = await openedRelease(ctx, run.operation, record, opened);
    },
  };
  return run;
}

/** The gate is open. Record exactly what is behind it, then start. */
async function openedRelease(
  ctx: SharedHostContext,
  operation: SharedOperation,
  from: SharedRecord | undefined,
  opened: OpenedRelease,
): Promise<string[]> {
  const same =
    from &&
    opened.identity.database.databaseOid === from.identity.database.databaseOid;
  const pair = same ? from : operation.to;
  if (
    !pair ||
    pair.releases.research !== opened.releases.research ||
    pair.releases.authoring !== opened.releases.authoring
  )
    throw new Error(
      "The opened releases are not the ones this operation named",
    );
  const record: SharedRecord = {
    format: 1,
    identity: opened.identity,
    operation: operation.operation,
    openedAt: new Date().toISOString(),
    releases: pair.releases,
    roots: pair.roots,
    approved: pair.approved,
    objects: opened.objects,
    pictures: opened.pictures,
  };
  await writeRecord(ctx.settings.home, record);
  await ctx.writePlists(record);
  return startServices(ctx, record);
}

const notOpen =
  "The shared catalog is not open. Run `npm run pilot -- shared-recover`.";

/** One operation from its note to its end. The gate must be open and known. */
async function operate<T>(
  ctx: SharedHostContext,
  plan: Pick<SharedOperation, "kind" | "to" | "sourceOperation"> & {
    operation?: string;
    /** An undo replaces the note of the update it belongs to. */
    replaces?: SharedOperation;
  },
  body: (run: Run, record: SharedRecord) => Promise<T>,
): Promise<{ result: T; problems: string[]; record: SharedRecord }> {
  const { home } = ctx.settings;
  const record = await requireRecord(home);
  const fence = await new SharedAdmissionGate(ctx.shared.gateRoot).current();
  if (!fence || fence.mode !== "open" || !sameOpening(fence, record.identity)) {
    if (!plan.replaces) await assertNoSharedOperation(home);
    throw new Error(notOpen);
  }
  if (await pathExists(pilotUpdateLockPath(home)))
    throw new Error(
      "An access change is running or was interrupted. See the update recovery runbook.",
    );
  const { replaces, ...rest } = plan;
  const wanted = {
    ...rest,
    operation: plan.operation ?? randomUUID(),
    from: record,
    ...(replaces && { update: replaces }),
  };
  let operation: SharedOperation;
  if (replaces) {
    const mine = await adoptOperation(home, replaces);
    operation = {
      format: 1,
      owner: mine.owner,
      startedAt: new Date().toISOString(),
      ...wanted,
    };
    await writeOperation(home, operation);
  } else operation = await beginOperation(home, wanted);
  let run: Run | undefined;
  try {
    run = await buildHost(ctx, record, operation);
    await stopServices(ctx);
    await assertNobodyHoldsLeases(ctx);
    const result = await body(run, record);
    return {
      result,
      problems: run.started ?? [],
      record: await requireRecord(home),
    };
  } catch (error) {
    if (run?.started && operation.kind !== "undo") {
      // #1256 already put the untouched original back and it was started.
      await finishOperation(ctx, operation, run.host);
    } else
      await recoverShared(ctx).catch((reason: unknown) => {
        throw new AggregateError(
          [error, reason],
          `${message(error)} Putting things back also failed (${message(reason)}). Run \`npm run pilot -- shared-recover\`.`,
        );
      });
    throw error;
  }
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Everything after the result is safe: list the backup, remove what only this
 * operation used, and only then forget the operation. */
async function finishOperation(
  ctx: SharedHostContext,
  operation: SharedOperation,
  host: SharedHost,
) {
  const { home } = ctx.settings;
  if (
    operation.from &&
    operation.kind !== "restore" &&
    operation.kind !== "undo"
  )
    await listBackup(ctx, operation, host);
  await clearStaging(home);
  await clearOperation(home);
}
/** Plain copies of a backup that a crash left in the private staging folder. */
async function clearStaging(home: string) {
  const staging = join(home, "staging");
  for (const name of await readdir(staging).catch(() => [] as string[]))
    if (/^(?:shared-backup-|historical-)/u.test(name))
      await rm(join(staging, name), { recursive: true, force: true });
}

async function listBackup(
  ctx: SharedHostContext,
  { operation: own, sourceOperation, kind, from }: SharedOperation,
  host: SharedHost,
) {
  const list = await readBackups(ctx.settings.home);
  // An update whose undo was cut off runs on under another operation.
  const operation = sourceOperation ?? own;
  if (!from || list.some((entry) => entry.operation === operation)) return;
  // Only a backup that was read back and verified on both journal disks counts.
  const stage = await host.journal.readMaintenanceStage(operation);
  if (stage?.stage !== "verified") return;
  await writeBackups(ctx.settings.home, [
    ...list,
    backupEntry(
      operation,
      kind === "drill" || kind === "update" ? kind : "backup",
      from,
    ),
  ]);
}
const backupFileOf = (operation: string) => `vera-shared-${operation}.verabk`;
const backupEntry = (
  operation: string,
  kind: SharedBackupEntry["kind"],
  from: SharedRecord,
): SharedBackupEntry => ({
  operation,
  at: new Date().toISOString(),
  file: backupFileOf(operation),
  kind,
  releases: from.releases,
  roots: from.roots,
  approved: from.approved,
});

/** Today's retention rule, on the listed shared backups only. */
export function sharedBackupsToPrune(
  list: readonly SharedBackupEntry[],
  keep: readonly (string | undefined)[] = [],
): SharedBackupEntry[] {
  const named = new Map(
    list.map((entry) => [
      backupName(new Date(entry.at), entry.operation.slice(0, 8)),
      entry,
    ]),
  );
  return backupsToPrune([...named.keys()])
    .map((name) => named.get(name)!)
    .filter((entry) => !keep.includes(entry.operation));
}

async function assertBackupDestination(destination: string) {
  await access(destination).catch(() => {
    throw new Error(
      `Backup destination ${destination} is missing (is iCloud Drive or the drive available?)`,
    );
  });
}

/** Only while this process holds the operation's note, or the list could lose
 * an entry. The newest backup that a drill restored is kept, as in #1237. */
async function pruneBackups(ctx: SharedHostContext): Promise<string[]> {
  const { home, destination } = ctx.settings;
  const list = await readBackups(home);
  const proven = (await readState<RunState>(join(home, "state", "drill.json")))
    ?.lastSuccess?.backup;
  const doomed = sharedBackupsToPrune(
    list,
    list.filter(({ file }) => file === proven).map((e) => e.operation),
  );
  for (const entry of doomed)
    if (entry.file === backupFileOf(entry.operation))
      await rm(join(destination, entry.file), { force: true });
  if (doomed.length)
    await writeBackups(
      home,
      list.filter((entry) => !doomed.includes(entry)),
    );
  return doomed.map((entry) => entry.file);
}

const backupResult = async (
  file: string,
  pruned: string[],
): Promise<BackupResult> => ({
  name: basename(file),
  bytes: (await stat(file)).size,
  sha256: await sha256File(file),
  pruned,
});

/** #1239: a backup that closes nothing, for every hour. Only its own note keeps
 * updates and restores waiting; people and both services never notice it. */
export async function sharedLiveBackup(
  ctx: SharedHostContext,
): Promise<BackupResult & { operation: string }> {
  const { settings, shared } = ctx;
  const { home, destination } = settings;
  await assertBackupDestination(destination);
  const unfinished = await readOperation(home);
  if (unfinished && !(await ownerStillRunning(unfinished.owner)))
    await assertNoSharedOperation(home).catch((error: unknown) => {
      throw new BackupNotPossible(message(error));
    });
  const cutOff = await readCutOffBackup(home);
  const { operation } = await beginOperation(home, {
    operation: randomUUID(),
    kind: "backup",
    live: true,
  });
  const discard = async (own: string) => {
    if ((await readBackups(home)).some((entry) => entry.operation === own))
      return;
    for (const name of [backupFileOf(own), backupFileOf(own) + ".partial"])
      await rm(join(destination, name), { force: true });
  };
  try {
    await clearStaging(home);
    if (cutOff) await discard(cutOff.operation);
    // Read under the note: no update or restore can replace it now.
    const record = await requireRecord(home);
    const fence = await new SharedAdmissionGate(shared.gateRoot).current();
    if (!fence || fence.mode !== "open" || !sameOpening(fence, record.identity))
      throw new BackupNotPossible(notOpen);
    const database = record.identity.database.databaseName;
    const saved = await runSharedLiveBackup({
      settings: { ...settings, objectRoot: record.objects },
      identity: record.identity,
      operation,
      operatorLogin: shared.operatorLogin,
      operatorUrl: await sharedDatabaseUrl(shared, "operator", database),
      journal: journalOf(shared, record.identity.deployment),
      connectMaintenance: () => connectMaintenance(shared, database),
      retainedPicturesRoot: record.pictures,
      releases: record.releases,
      approved: record.approved,
    });
    await writeBackups(home, [
      ...(await readBackups(home)),
      backupEntry(operation, "backup", record),
    ]);
    const pruned = await pruneBackups(ctx);
    return { ...(await backupResult(saved.name, pruned)), operation };
  } catch (error) {
    await discard(operation).catch(() => undefined);
    throw error;
  } finally {
    await clearOperation(home);
  }
}

/** The weekly drill. Its throwaway copy needs the shared logins disabled, so
 * unlike the hourly backup it closes both services until it is done. */
export async function sharedDrill(
  ctx: SharedHostContext,
): Promise<BackupResult & { operation: string; problems: string[] }> {
  await assertBackupDestination(ctx.settings.destination);
  const { result, problems } = await operate(
    ctx,
    { kind: "drill" },
    async (run) => {
      const saved = await runSharedNightlyBackup(run.host, { drill: true });
      await listBackup(ctx, run.operation, run.host);
      const pruned = await pruneBackups(ctx);
      await finishOperation(ctx, run.operation, run.host);
      return {
        ...(await backupResult(saved.name, pruned)),
        operation: run.operation.operation,
      };
    },
  );
  return { ...result, problems };
}

const migratorFor = (shared: SharedSettings, roots: ReleasePair) =>
  sharedDatabaseUrl(shared, "maintenance", "postgres").then((url) =>
    releaseMigrator({
      ...roots,
      maintenanceUrl: (database) => {
        const target = new URL(url);
        target.pathname = "/" + database;
        return target.toString();
      },
    }),
  );

export type StagedPair = { research: PilotRelease; authoring: PilotRelease };
export const pairOf = (staged: StagedPair) => ({
  releases: {
    research: staged.research.commit,
    authoring: staged.authoring.commit,
  },
  roots: { research: staged.research.root, authoring: staged.authoring.root },
});

/** Install a new pair. Saving stays closed until every process is healthy. */
export async function sharedUpdate(
  ctx: SharedHostContext,
  stage: () => Promise<StagedPair>,
  rehearse: (from: SharedRecord, to: ReleasePair) => Promise<ReleaseDigests>,
): Promise<void> {
  const { home } = ctx.settings;
  await assertNoSharedOperation(home);
  const current = await requireRecord(home);
  if (!(await readAccessIntent(home)).intent.api)
    throw new Error("Start Research before updating.");
  ctx.log(
    "Building both fetched main revisions while everything keeps running.",
  );
  const pair = pairOf(await stage());
  const mismatch = await versionProblems(pair);
  if (mismatch.length)
    throw new SharedRefusal(mismatch, "The new releases were not installed:");
  ctx.log("Rehearsing the new releases on a throwaway database.");
  const approved = await rehearse(current, pair.roots);
  const operation = randomUUID();
  const to = {
    ...pair,
    approved,
    candidateName: candidateNameFor(operation),
  };
  const migrate = await migratorFor(ctx.shared, pair.roots);
  await disableAccessJob(ctx.launchd, "tunnel");
  try {
    await operate(ctx, { kind: "update", operation, to }, async ({ host }) =>
      runSharedUpdate(host, {
        releases: to.releases,
        candidateName: to.candidateName,
        approved,
        migrate,
      }),
    );
  } catch (error) {
    await restoreTunnel(ctx);
    throw error;
  }
  await completeUpdate(ctx);
}

/** The point of no return, durable before anyone can save on the new pair. */
async function completeUpdate(ctx: SharedHostContext) {
  const { home } = ctx.settings;
  const operation = await readOperation(home);
  const record = await requireRecord(home);
  if (operation?.kind !== "update") return;
  const problems = await startServices(ctx, record);
  const wanted = (await readAccessIntent(home)).intent.api;
  if (!wanted) problems.push("Research is saved as stopped");
  if (problems.length && !operation.committed)
    throw new Error(
      `The new releases are open but not healthy, and saving is still closed: ${problems.join("; ")}. Run \`npm run pilot -- update --recover\` to try again, or \`update --undo\` to go back.`,
    );
  if (problems.length && wanted)
    throw new Error(
      `The update is final. ${problems.join("; ")}. Run \`npm run pilot -- update --recover\` to try again.`,
    );
  await writeOperation(home, { ...operation, committed: true });
  await rm(pendingReleasePath(record.roots.research), { force: true });
  await syncDirectory(record.roots.research);
  await followRecord(ctx, record);
  await finishOperation(
    ctx,
    operation,
    (await buildHost(ctx, record, operation)).host,
  );
  await restoreTunnel(ctx);
  ctx.log(
    wanted
      ? `Research ${record.releases.research} and Authoring ${record.releases.authoring} are running.`
      : "The update is complete. Research and Authoring are saved as stopped.",
  );
}

/** The schedules and the older release note follow the record. */
export async function followRecord(
  ctx: SharedHostContext,
  record: SharedRecord,
) {
  await writeState(activeReleasePath(ctx.settings.home), {
    root: record.roots.research,
    commit: record.releases.research,
  });
  for (const job of ["backup", "drill"] as const) {
    if (!(await ctx.launchd.loaded(job))) continue;
    await ctx.launchd.unload(job);
    await ctx.launchd.load(job);
  }
}
async function restoreTunnel(ctx: SharedHostContext) {
  const { intent } = await readAccessIntent(ctx.settings.home);
  if (intent.tunnel) await enableAccessJob(ctx.launchd, "tunnel");
}

/** Go back to the pair that ran before an update nobody has saved on yet. */
export async function undoSharedUpdate(ctx: SharedHostContext) {
  const { home } = ctx.settings;
  const update = await readOperation(home);
  const record = await requireRecord(home);
  if (
    update?.kind !== "update" ||
    update.committed ||
    !update.from ||
    record.operation !== update.operation ||
    !isPairOf(update, record)
  )
    throw new Error(
      "There is no unfinished update to undo. After an update is finished, use `restore` with a listed backup.",
    );
  const { releases, roots, approved } = update.from;
  return restoreFrom(
    ctx,
    "undo",
    update.sourceOperation ?? update.operation,
    {
      releases,
      roots,
      approved,
    },
    undefined,
    update,
  );
}

export async function sharedRestore(
  ctx: SharedHostContext,
  sourceOperation: string,
  owners?: Record<string, string>,
) {
  await assertNoSharedOperation(ctx.settings.home);
  const entry = (await readBackups(ctx.settings.home)).find(
    (item) => item.operation === sourceOperation,
  );
  if (!entry)
    throw new Error(
      "That backup is not listed. `npm run pilot -- status` shows the listed backups.",
    );
  return restoreFrom(ctx, "restore", sourceOperation, entry, owners);
}

async function restoreFrom(
  ctx: SharedHostContext,
  kind: "restore" | "undo",
  sourceOperation: string,
  source: Pick<SharedBackupEntry, "releases" | "roots" | "approved">,
  owners?: Record<string, string>,
  replaces?: SharedOperation,
) {
  // Checked before anything stops: these exact releases must still be here.
  const missing = await versionProblems(source);
  if (missing.length) throw new SharedRefusal(missing, "Nothing was restored:");
  await access(
    join(ctx.settings.destination, `vera-shared-${sourceOperation}.verabk`),
  ).catch(() => {
    throw new Error("The backup file is not in the backup folder.");
  });
  const operation = randomUUID();
  const to = {
    releases: source.releases,
    roots: source.roots,
    approved: source.approved,
    candidateName: candidateNameFor(operation),
  };
  await disableAccessJob(ctx.launchd, "tunnel");
  try {
    const { result, problems, record } = await operate(
      ctx,
      {
        kind,
        operation,
        to,
        sourceOperation,
        ...(replaces && { replaces }),
      },
      async (run) => {
        // The saved sign-ins are newer than this copy of the catalog. Research
        // has stopped, so nothing writes the file again before the restore.
        await rm(signInsPath(ctx.settings.home), { force: true });
        const { restored } = await runSharedRestore(run.host, {
          kind: kind === "undo" ? "rollback" : "restore",
          sourceOperation,
          candidateName: to.candidateName,
          approved: to.approved,
          ...(owners && { owners }),
        });
        await finishOperation(ctx, run.operation, run.host);
        return restored;
      },
    );
    await followRecord(ctx, record);
    return { restored: result, problems };
  } finally {
    // An undo that failed is an unfinished update again: stay closed.
    if (
      !(await pathExists(
        join(ctx.settings.home, "state", "shared-operation.json"),
      ))
    )
      await restoreTunnel(ctx);
  }
}

/**
 * Finish whatever stopped part-way, from the gate and the notes alone. Also run
 * by a failed operation itself. Nothing is guessed: an unknown state refuses.
 */
export async function recoverShared(
  ctx: SharedHostContext,
): Promise<{ problems: string[] }> {
  const { home } = ctx.settings;
  const gate = new SharedAdmissionGate(ctx.shared.gateRoot);
  const found = await readOperation(home);
  const record = await readRecord(home);
  let operation = found
    ? await adoptOperation(home, found)
    : await beginOperation(home, {
        operation: randomUUID(),
        kind: "recover",
        ...(record && { from: record }),
      });
  // With a record people may already have been in, and what follows is for that.
  if (operation.kind === "activate" && !record)
    return recoverOpening(ctx, operation);
  // Login may have reloaded every entry since. Stop them all, then prove that
  // nobody is left who could own a lock, a lease or a journal write.
  await stopServices(ctx);
  await assertNobodyHoldsLeases(ctx);
  await clearAbandonedAccessLock(ctx);
  if (operation.kind === "rebuild") return recoverRebuild(ctx, operation);
  const journalLock = async (deployment: string) => {
    if (await journalOf(ctx.shared, deployment).removeAbandonedWriterLock())
      ctx.log("Removed a journal lock; both copies of the journal agree.");
  };
  const fence = await gate.current();
  if (!fence) {
    if (record) throw unknownState();
    await clearOperation(home);
    ctx.log("The shared catalog was never opened; nothing needed recovery.");
    return { problems: [] };
  }
  await journalLock(fence.deployment);

  if (fence.mode === "open") {
    const current =
      record && sameOpening(fence, record.identity)
        ? record
        : recordFor(ctx, fence, operation, record);
    if (await membershipChangeIsUnfinished(ctx, current)) {
      // Closing under a fresh operation settles it from the database's own proof.
      operation = await renameOperation(ctx, operation, current);
      return reopen(ctx, current, operation);
    }
    if (current !== record) await writeRecord(home, current);
    await ctx.writePlists(current);
    if (operation.kind === "undo") {
      // A failed undo can reopen the newer pair under the undo's own number.
      if (operation.update && isPairOf(operation.update, current)) {
        const result = await resumeUpdate(home, operation, current.operation);
        await startServices(ctx, current);
        return result;
      }
      if (
        current.operation !== operation.operation ||
        !isPairOf(operation, current)
      )
        throw unknownState();
    }
    if (
      operation.kind === "update" &&
      current.operation === operation.operation
    ) {
      await completeUpdateIfNew(ctx, operation, current);
      return { problems: [] };
    }
    const problems = await startServices(ctx, current);
    if (operation.kind === "restore" || operation.kind === "undo")
      await followRecord(ctx, current);
    await finishOperation(
      ctx,
      operation,
      (await buildHost(ctx, current, operation)).host,
    );
    await restoreTunnel(ctx);
    return { problems };
  }

  if (
    !record ||
    fence.epoch !== record.identity.epoch + 1 ||
    fence.deployment !== record.identity.deployment ||
    fence.database.databaseOid !== record.identity.database.databaseOid
  )
    throw unknownState();
  if (fence.operation !== operation.operation) {
    // The broker closed it after a save it could not confirm.
    operation = { ...operation, operation: fence.operation, kind: "recover" };
    delete operation.to;
    await writeOperation(home, operation);
  }
  return reopen(ctx, record, operation);
}

export const unknownState = () =>
  new Error(
    "The gate, the host's record and the operation do not belong together. Nothing was changed; keep both services closed and look at state/shared-*.json and shared/gate/fence.json.",
  );

/** By folder, never by commit: an update may change only one of the two, and
 * every build gets a folder of its own. */
export const isPairOf = (
  operation: Pick<SharedOperation, "to">,
  record: Pick<SharedRecord, "roots">,
) =>
  record.roots.research === operation.to?.roots.research &&
  record.roots.authoring === operation.to.roots.authoring;

async function completeUpdateIfNew(
  ctx: SharedHostContext,
  operation: SharedOperation,
  current: SharedRecord,
) {
  // An update that put the original back has nothing to complete.
  if (isPairOf(operation, current)) {
    await completeUpdate(ctx);
    return;
  }
  const problems = await startServices(ctx, current);
  await finishOperation(
    ctx,
    operation,
    (await buildHost(ctx, current, operation)).host,
  );
  await restoreTunnel(ctx);
  if (problems.length) throw new Error(problems.join("; "));
}

/** The gate opened but the host stopped before writing it down. */
function recordFor(
  ctx: SharedHostContext,
  fence: AdmissionFence,
  operation: SharedOperation,
  record: SharedRecord | undefined,
): SharedRecord {
  const { from, to } = operation;
  const base = {
    format: 1 as const,
    identity: {
      deployment: fence.deployment,
      database: fence.database,
      epoch: fence.epoch,
    },
    operation: fence.operation,
    openedAt: new Date().toISOString(),
  };
  if (
    !from ||
    !record ||
    fence.operation !== operation.operation ||
    fence.deployment !== from.identity.deployment ||
    fence.epoch !== from.identity.epoch + 1 ||
    record.operation !== from.operation
  )
    throw unknownState();
  if (fence.database.databaseOid === from.identity.database.databaseOid)
    return { ...from, ...base };
  if (!to || fence.database.databaseName !== to.candidateName)
    throw unknownState();
  const root = candidateRootFor(ctx.shared, operation.operation);
  return {
    ...base,
    releases: to.releases,
    roots: to.roots,
    approved: to.approved,
    objects: join(root, "objects"),
    pictures: join(root, "pictures"),
  };
}

async function membershipChangeIsUnfinished(
  ctx: SharedHostContext,
  record: SharedRecord,
) {
  if (
    await pathExists(
      join(ctx.shared.gateRoot, "leases", "broker-operation.json"),
    )
  )
    return true;
  const journal = await journalOf(
    ctx.shared,
    record.identity.deployment,
  ).verify();
  return journal.pending.size > 0;
}

async function renameOperation(
  ctx: SharedHostContext,
  operation: SharedOperation,
  record: SharedRecord,
): Promise<SharedOperation> {
  if (operation.kind === "update" && !operation.committed)
    // Nobody can change a member while saving is closed.
    throw unknownState();
  await writeRecord(ctx.settings.home, record);
  const next: SharedOperation = {
    format: 1,
    operation: randomUUID(),
    kind: "recover",
    owner: operation.owner,
    startedAt: new Date().toISOString(),
    from: record,
  };
  await writeOperation(ctx.settings.home, next);
  return next;
}

async function resumeUpdate(
  home: string,
  undo: SharedOperation,
  openedBy: string,
) {
  const { update } = undo;
  if (!update || (openedBy !== undo.operation && openedBy !== update.operation))
    throw unknownState();
  await writeOperation(home, {
    ...update,
    owner: undo.owner,
    operation: openedBy,
    sourceOperation: undo.sourceOperation ?? update.operation,
  });
  return {
    problems: [
      "The undo did not finish. Saving is still closed. Run `update --recover` to finish the update or `update --undo` to go back.",
    ],
  };
}

async function reopen(
  ctx: SharedHostContext,
  record: SharedRecord,
  operation: SharedOperation,
): Promise<{ problems: string[] }> {
  const run = await buildHost(ctx, record, operation);
  await reopenSharedOriginal(run.host);
  if (operation.kind === "drill") await dropDrillCopy(ctx, operation, record);
  if (operation.kind === "undo")
    return resumeUpdate(ctx.settings.home, operation, operation.operation);
  await finishOperation(ctx, operation, run.host);
  await restoreTunnel(ctx);
  return { problems: run.started ?? [] };
}

/** A drill that was cut off leaves its copy. Its names are used by it alone. */
async function dropDrillCopy(
  ctx: SharedHostContext,
  operation: SharedOperation,
  record: SharedRecord,
) {
  const name = "vera_shared_drill_" + (record.identity.epoch + 1);
  const db = await connectOperator(
    ctx.shared,
    record.identity.database.databaseName,
  );
  try {
    await db.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    db.release();
  }
  await rm(join(ctx.shared.assetsRoot, "drill-" + operation.operation), {
    recursive: true,
    force: true,
  });
}

/** Taken by every access change and by each stage of an operation. The owner of
 * this one is gone, and `stop` and `disconnect` need it only for a moment. */
async function clearAbandonedAccessLock(ctx: SharedHostContext) {
  const lock = pilotUpdateLockPath(ctx.settings.home);
  for (let waited = 0; await pathExists(lock); waited++) {
    if (waited >= 6) {
      await rmdir(lock);
      ctx.log("Removed an access lock left by the stopped operation.");
      return;
    }
    await sleep(500);
  }
}

/** For `status`: which listed backups there are, newest first. */
export const describeBackups = async (home: string) =>
  [...(await readBackups(home))]
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((entry) => ({ ...entry, name: entry.file }));
