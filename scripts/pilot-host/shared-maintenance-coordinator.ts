// TL#1256. Trusted host maintenance entrypoint; does not activate shared mode.
// The common access/update lock encloses the entire fenced operation.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertNoPendingUpdate, withAccessLock } from "./access-intent.ts";
import { writeState } from "./files.ts";
import {
  type AdmissionFence,
  type AdmissionIdentity,
  type OwnedProcess,
  type SharedAdmissionGate,
  type TerminalDrainReceipt,
} from "./shared-admission-fence.ts";
import {
  closeSharedDatabase,
  verifySharedDatabaseClosed,
  type DatabaseFenceConnection,
  type VerifiedDatabaseFence,
} from "./shared-database-fence.ts";
import { sharedMaintenanceRefusal } from "./shared-maintenance.ts";
import {
  reconcilePendingAuthorityWithinDrain,
  captureCanonicalBaselineWithinDrain,
  verifyOriginalReceiptInventoryWithinDrain,
  type ReconciliationInput,
} from "./authority-reconciliation.ts";
import type {
  AuthorityJournal,
  AuthenticatedBaseline,
  JournalCheckpoint,
  MaintenanceStage,
  VerifiedJournal,
} from "./authority-journal.ts";

export const sharedJobs = [
  "research-api",
  "research-worker",
  "authoring",
  "broker",
] as const;
export type SharedJob = (typeof sharedJobs)[number];
export type OwnedJob = OwnedProcess &
  Readonly<{
    job: SharedJob;
    startedAtMs: number;
  }>;
export interface SharedLaunchdControl {
  inspect(job: SharedJob): Promise<OwnedJob>;
  stopExact(job: OwnedJob): Promise<void>;
  assertStopped(job: OwnedJob): Promise<void>;
  /** True only if the process that took a lease at this time no longer exists,
   * including when its number now belongs to a later process. */
  isGone(pid: number, leasedAtMs: number): Promise<boolean>;
}
export type SharedTerminalDrain = Readonly<{
  fence: AdmissionFence;
  processes: readonly OwnedJob[];
  terminal: readonly TerminalDrainReceipt[];
  database: VerifiedDatabaseFence;
}>;

export type SharedMaintenanceOptions = Readonly<{
  home: string;
  gate: SharedAdmissionGate;
  identity: AdmissionIdentity;
  operation: string;
  jobs: SharedLaunchdControl;
  operatorLogin: string;
  connectOperator(): Promise<DatabaseFenceConnection>;
  /** Set only by an operator's explicit recovery of this same operation:
   * stop what still runs, and accept a dead process that left no receipt. */
  recoverStopped?: boolean;
  /** #287: the host stopped every service before asking. No live process is
   * expected, every remaining lease must belong to one that is provably gone,
   * and `assertStopped` is asked again wherever a process check would be. */
  allStopped?: Readonly<{
    assertStopped(): Promise<void>;
    /** The operation that opened the gate, for a restore's own comparison. */
    openedBy: string;
  }>;
}>;

export async function readDrainPlan(
  path: string,
): Promise<
  | { fence: AdmissionFence; processes: OwnedJob[] }
  | SharedTerminalDrain
  | undefined
> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o777) !== 0o600 ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.size > 64 * 1024
    )
      throw sharedMaintenanceRefusal();
    const plan = JSON.parse(await handle.readFile("utf8"));
    if (
      !plan ||
      !Array.isArray(plan.processes) ||
      !plan.fence ||
      !(
        isDeepStrictEqual(Object.keys(plan).sort(), ["fence", "processes"]) ||
        isDeepStrictEqual(Object.keys(plan).sort(), [
          "database",
          "fence",
          "processes",
          "terminal",
        ])
      )
    )
      throw sharedMaintenanceRefusal();
    return plan;
  } finally {
    await handle.close();
  }
}

/** Only a trusted host caller can supply process ownership and the independent
 * operator connection. Failure never opens admissions or starts a snapshot.
 * Interrupted plans remain for explicit same-operation recovery. */
export async function runSharedMaintenanceDrain<T>(
  options: SharedMaintenanceOptions,
  work: (
    drain: SharedTerminalDrain,
    scope: {
      reconcileOriginal(
        journal: AuthorityJournal,
        connectMaintenance: ReconciliationInput["connectMaintenance"],
      ): Promise<VerifiedJournal>;
      verifyOriginalReceipts(
        journal: AuthorityJournal,
        connectMaintenance: ReconciliationInput["connectMaintenance"],
        snapshot: JournalCheckpoint,
        historical?: { signed: AuthenticatedBaseline; manifestDigest: string },
      ): Promise<VerifiedJournal>;
      captureBaseline(
        journal: AuthorityJournal,
        connectMaintenance: ReconciliationInput["connectMaintenance"],
        manifestDigest: string,
      ): Promise<AuthenticatedBaseline>;
      recordStage(
        journal: AuthorityJournal,
        stage: Omit<MaintenanceStage, "fence" | "format">,
      ): Promise<void>;
    },
  ) => Promise<T>,
): Promise<T> {
  return withAccessLock(options.home, async () => {
    await assertNoPendingUpdate(options.home);
    if (
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(options.operation)
    )
      throw sharedMaintenanceRefusal();
    const plan = join(
      options.home,
      "state",
      "shared-drain-" + options.operation + ".json",
    );
    const prior = await readDrainPlan(plan);
    const expectedClosed: AdmissionFence = {
      format: 1,
      deployment: options.identity.deployment,
      database: options.identity.database,
      epoch: options.identity.epoch + 1,
      operation: options.operation,
      mode: "closed",
    };
    if (prior && !isDeepStrictEqual(prior.fence, expectedClosed))
      throw sharedMaintenanceRefusal();
    const cold = options.allStopped;
    if (cold) await cold.assertStopped();
    const processes = cold
      ? []
      : (prior?.processes ??
        (await Promise.all(
          sharedJobs.map((job) => options.jobs.inspect(job)),
        )));
    if (
      !cold &&
      (processes.length !== sharedJobs.length ||
        processes.some(
          (p, i) =>
            !p ||
            p.job !== sharedJobs[i] ||
            p.service !== (i < 2 ? "research" : p.job) ||
            !Number.isSafeInteger(p.pid) ||
            p.pid <= 0 ||
            !Number.isFinite(p.startedAtMs) ||
            p.startedAtMs <= 0,
        ) ||
        new Set(processes.map((p) => p.pid)).size !== 4)
    )
      throw sharedMaintenanceRefusal();
    if (cold && prior?.processes.length) throw sharedMaintenanceRefusal();
    // CLOSED captures the exact startup lease inventory under its own mutex.
    const closed =
      prior && !cold
        ? expectedClosed
        : await options.gate.close(options.identity, options.operation);
    if (cold) {
      // Repeatable: a retry of this operation finds the gate already closed.
      if (!prior) await writeState(plan, { fence: closed, processes });
      await options.gate.retireDeadLeases(closed, [], options.jobs.isGone);
    } else if (!prior) {
      await writeState(plan, { fence: closed, processes });
      // Keep the broker available until accepted writer operations have settled.
      const writers = processes.slice(0, 3);
      const stop = async (p: OwnedJob) => {
        await options.jobs.stopExact(p);
        await options.jobs.assertStopped(p);
      };
      const results = await Promise.allSettled(writers.map(stop));
      if (results.some((r) => r.status === "rejected"))
        throw sharedMaintenanceRefusal();
      await options.gate.retireDeadLeases(
        closed,
        processes,
        options.jobs.isGone,
      );
      await options.gate.assertWritersDrained(closed, processes);
      await stop(processes[3]!);
    }
    const recovering =
      options.recoverStopped === true && !!prior && !("terminal" in prior);
    if (recovering) {
      // Finish the stop that was interrupted, the broker still last. Only the
      // exact processes recorded in the plan are ever stopped.
      for (const p of processes)
        await options.jobs.assertStopped(p).catch(async () => {
          await options.jobs.stopExact(p);
          await options.jobs.assertStopped(p);
        });
      await options.gate.retireDeadLeases(
        closed,
        processes,
        options.jobs.isGone,
        true,
      );
    }
    return options.gate.withTerminalDrainFence(
      closed,
      processes,
      async (terminal, token) => {
        const stillStopped = async () => {
          await cold?.assertStopped();
          for (const p of processes) await options.jobs.assertStopped(p);
        };
        await stillStopped();
        const operator = await options.connectOperator();
        try {
          // Resume only an exact, positively verified terminal drain. Never
          // repeat process stops or role changes after an uncertain crash.
          const database = await (
            prior && !recovering && !cold
              ? verifySharedDatabaseClosed
              : closeSharedDatabase
          )(operator, closed, options.operatorLogin);
          const drain = { fence: closed, processes, terminal, database };
          if (
            prior &&
            "terminal" in prior &&
            (!isDeepStrictEqual(prior.terminal, terminal) ||
              !isDeepStrictEqual(prior.database, database))
          )
            throw sharedMaintenanceRefusal();
          await writeState(plan, drain);
          const result = await work(drain, {
            async reconcileOriginal(journal, connectMaintenance) {
              await reconcilePendingAuthorityWithinDrain(
                {
                  gate: options.gate,
                  closed,
                  original: operator,
                  operatorLogin: options.operatorLogin,
                  journal,
                  connectMaintenance,
                },
                token,
              );
              const latest = await journal.verify();
              if (
                latest.deployment !== closed.deployment ||
                latest.pending.size
              )
                throw sharedMaintenanceRefusal();
              await options.gate.assertHeldDrain(closed, token);
              return latest;
            },
            verifyOriginalReceipts(
              journal,
              connectMaintenance,
              snapshot,
              historical,
            ) {
              return verifyOriginalReceiptInventoryWithinDrain(
                {
                  gate: options.gate,
                  closed,
                  original: operator,
                  operatorLogin: options.operatorLogin,
                  journal,
                  connectMaintenance,
                },
                token,
                snapshot,
                historical,
              );
            },
            async recordStage(journal, stage) {
              await options.gate.assertHeldDrain(closed, token);
              await verifySharedDatabaseClosed(
                operator,
                closed,
                options.operatorLogin,
              );
              await stillStopped();
              await journal.advanceMaintenanceStage({
                ...stage,
                format: 1,
                fence: closed,
              });
              await options.gate.assertHeldDrain(closed, token);
            },
            captureBaseline(journal, connectMaintenance, manifestDigest) {
              return captureCanonicalBaselineWithinDrain(
                {
                  gate: options.gate,
                  closed,
                  original: operator,
                  operatorLogin: options.operatorLogin,
                  journal,
                  connectMaintenance,
                },
                token,
                manifestDigest,
              );
            },
          });
          await stillStopped();
          await verifySharedDatabaseClosed(
            operator,
            closed,
            options.operatorLogin,
          );
          return result;
        } finally {
          operator.release();
        }
      },
    );
  });
}
