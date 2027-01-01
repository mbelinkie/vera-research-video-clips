// TL#1256: the four supported shared operations. Each stops and drains both
// services first and ends either open, or closed with nothing lost.
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  restoreSharedPilotCandidate,
  verifySharedPilotCandidate,
} from "../pilot-data.ts";
import type { AuthorityJournal } from "./authority-journal.ts";
import type { ReconciliationInput } from "./authority-reconciliation.ts";
import {
  overlapsBackupDestination,
  runSharedBackup,
  runSharedHistoricalStage,
  type HostSettings,
} from "./operations.ts";
import type {
  AdmissionFence,
  AdmissionIdentity,
  SharedAdmissionGate,
  SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import {
  authoringPicturesRoot,
  checkPictureFolder,
  readRetainedPicture,
} from "./shared-backup-inventory.ts";
import {
  openSharedDatabase,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import {
  readDrainPlan,
  runSharedMaintenanceDrain,
  type SharedMaintenanceOptions,
} from "./shared-maintenance-coordinator.ts";
import { sharedMaintenanceRefusal as refuse } from "./shared-maintenance.ts";
import {
  advanceSharedAuthority,
  applyRestoredAuthority,
  checkpointOf,
  generationBlock,
  openSharedRelease,
  readClosedInventory,
  reserveGenerations,
  sharedDigest,
  verifySharedRelease,
  type ClosureApplier,
} from "./shared-promotion.ts";
import {
  createSharedCandidateDatabase,
  grantCatalog,
} from "./shared-provisioning.ts";
import { withVerifiedHistoricalArchive } from "./shared-historical-archive.ts";
import { readKeyFile } from "./backup-crypto.ts";

const run = promisify(execFile);
type ConnectMaintenance = ReconciliationInput["connectMaintenance"];
export type ReleasePair = { research: string; authoring: string };
export type ReleaseDigests = { roleAclDigest: string; schemaDigest: string };

/** What the host starts after an opening. `objects` and `pictures` name the
 * private roots that belong with the database that was opened. */
export type OpenedRelease = {
  identity: AdmissionIdentity;
  releases: ReleasePair;
  objects: string;
  pictures: string;
};

export type SharedHost = {
  settings: HostSettings;
  maintenance: SharedMaintenanceOptions;
  journal: AuthorityJournal;
  /** Operator URL of the current database. */
  operatorUrl: string;
  retainedPicturesRoot: string;
  /** Private root, outside the pilot home and the backup folder, that holds
   * the files of each database opened by an update or a restore. */
  assetsRoot: string;
  releases: ReleasePair;
  /** Fresh sessions for a named database on the same local cluster. */
  connectOperatorTo(database: string): Promise<DatabaseFenceConnection>;
  connectMaintenanceTo(database: string): ReturnType<ConnectMaintenance>;
  /** Start both services and the broker. Called only once the gate is open. */
  start(release: OpenedRelease): Promise<void>;
};

const identityOf = (open: AdmissionFence): AdmissionIdentity => ({
  deployment: open.deployment,
  database: open.database,
  epoch: open.epoch,
});
const currentDatabase = (h: SharedHost) => h.maintenance.identity.database;
const connectCurrent = (h: SharedHost) => () =>
  h.connectMaintenanceTo(currentDatabase(h).databaseName);

async function backup(h: SharedHost) {
  return runSharedBackup({
    settings: h.settings,
    maintenance: h.maintenance,
    operatorUrl: h.operatorUrl,
    journal: h.journal,
    connectMaintenance: connectCurrent(h),
    retainedPicturesRoot: h.retainedPicturesRoot,
    releases: h.releases,
  });
}

/** Read this operation's own verified backup and hand over its manifest. */
async function withBackup<T>(
  h: SharedHost,
  sourceOperation: string,
  closed: AdmissionFence,
  work: (
    source: Parameters<
      Parameters<typeof withVerifiedHistoricalArchive<T>>[1]
    >[0],
  ) => Promise<T>,
) {
  return withVerifiedHistoricalArchive(
    {
      destination: h.settings.destination,
      stagingRoot: join(h.settings.home, "staging"),
      key: await readKeyFile(h.settings.keyFile),
      journal: h.journal,
      sourceOperation,
      originalFence: closed,
    },
    work,
  );
}

const closedFence = (h: SharedHost): AdmissionFence => ({
  format: 1,
  deployment: h.maintenance.identity.deployment,
  database: currentDatabase(h),
  epoch: h.maintenance.identity.epoch + 1,
  operation: h.maintenance.operation,
  mode: "closed",
});

/** Open the current database again, unchanged. After a backup its contents
 * must still equal that backup, row for row, so nothing was lost or added. */
async function reopen(h: SharedHost, backedUp: boolean) {
  const { open } = await openSharedRelease({
    maintenance: h.maintenance,
    journal: h.journal,
    kind: "reopen",
    prove: async ({ closed, target }) => {
      const inventory = backedUp
        ? await withBackup(h, closed.operation, closed, async (source) => {
            const now = await readClosedInventory(target);
            const { manifest } = source;
            // A retry may find its own epoch and reserved ceiling already set.
            const unchanged = (data: typeof now.data) =>
              data.tables.filter(
                (t) =>
                  ![
                    "authority_enforcement_state",
                    "authoring_membership_clock",
                  ].includes(String(t.name)),
              );
            if (
              sharedDigest(now.roleAcl) !== manifest.roleAclDigest ||
              sharedDigest(now.schema) !== manifest.schemaDigest ||
              sharedDigest(unchanged(now.data)) !==
                sharedDigest(unchanged(manifest.inventory.data)) ||
              sharedDigest(now.data.sequenceStates) !==
                sharedDigest(manifest.inventory.data.sequenceStates)
            )
              throw refuse();
            return source.manifestDigest;
          })
        : sharedDigest(await readClosedInventory(target));
      const latest = await advanceSharedAuthority(
        connectCurrent(h),
        closed,
        currentDatabase(h),
        h.journal,
      );
      return {
        inventory,
        checkpoint: checkpointOf(latest),
        releases: h.releases,
      };
    },
  });
  const opened: OpenedRelease = {
    identity: identityOf(open),
    releases: h.releases,
    objects: h.settings.objectRoot,
    pictures: h.retainedPicturesRoot,
  };
  await h.start(opened);
  return opened;
}

/** False while both services are still running normally: a refusal before the
 * fence closed leaves nothing to undo. */
const drainBegan = async (h: SharedHost) =>
  (await readDrainPlan(
    join(
      h.settings.home,
      "state",
      "shared-drain-" + h.maintenance.operation + ".json",
    ),
  )) !== undefined;

/** Restore the backup just taken into a throwaway database and compare every
 * row, privilege, file and picture with it, then remove the copy. It runs
 * inside the same fence, because the shared logins must stay disabled. */
async function drill(h: SharedHost) {
  const closed = closedFence(h);
  const name = "vera_shared_drill_" + closed.epoch;
  const candidateRoot = join(h.assetsRoot, "drill-" + closed.operation);
  const operatorUrl = new URL(h.operatorUrl);
  operatorUrl.pathname = "/" + name;
  return runSharedMaintenanceDrain(h.maintenance, () =>
    withBackup(h, closed.operation, closed, async (source) => {
      const operator = await h.maintenance.connectOperator();
      try {
        await createSharedCandidateDatabase(
          operator,
          name,
          source.manifest.inventory.roleAcl,
          () => h.connectOperatorTo(name),
        );
        try {
          const { rows } = await operator.query<{ oid: string }>(
            "SELECT oid::text AS oid FROM pg_catalog.pg_database WHERE datname=$1",
            [name],
          );
          const candidate = {
            sourceRoot: source.root,
            manifest: source.manifest,
            originalFence: closed,
            candidateFence: {
              ...closed,
              database: {
                ...closed.database,
                databaseName: name,
                databaseOid: rows[0]!.oid,
              },
            },
            operatorUrl: operatorUrl.toString(),
            operatorLogin: h.maintenance.operatorLogin,
            candidateRoot,
            approved: {
              roleAclDigest: source.manifest.roleAclDigest,
              schemaDigest: source.manifest.schemaDigest,
            },
          };
          await restoreSharedPilotCandidate(candidate);
          return {
            evidenceDigest: await verifySharedPilotCandidate(candidate),
            scripts: source.manifest.inventory.data.tables.filter(
              (t) => t.schema === "stt_authoring",
            ),
            pictures: source.manifest.assets.pictures.length,
          };
        } finally {
          // Both were created by this drill, under names only it uses.
          await operator.query(`DROP DATABASE "${name}" WITH (FORCE)`);
          await rm(candidateRoot, { recursive: true, force: true });
        }
      } finally {
        operator.release();
      }
    }),
  );
}

/** The closed backup of both services: drain, copy, verify, open again. Since
 * #1239 the host uses it only for the weekly drill. With
 * `drill` it also proves the copy restores. A failure still brings the
 * unchanged services back, then reports it. */
export async function runSharedNightlyBackup(
  h: SharedHost,
  options: { drill?: boolean } = {},
) {
  let result: Awaited<ReturnType<typeof backup>> & {
    drill?: Awaited<ReturnType<typeof drill>>;
  };
  try {
    result = await backup(h);
    if (options.drill) result = { ...result, drill: await drill(h) };
  } catch (error) {
    if (!(await drainBegan(h))) throw error;
    // Reopening re-proves the drain. If that cannot be proved, stay closed.
    await reopen(h, false).catch((reason: unknown) => {
      throw new AggregateError(
        [error, reason],
        "Shared backup failed and both services stay closed",
      );
    });
    throw error;
  }
  return { ...result, opened: await reopen(h, true) };
}

/** Give up on an interrupted operation: open the untouched original. If a
 * service stopped without finishing its drain, this is also the explicit
 * recovery: it proves every process is gone and closes the database itself. */
export async function reopenSharedOriginal(h: SharedHost) {
  await runSharedMaintenanceDrain(
    { ...h.maintenance, recoverStopped: true },
    async (_drain, scope) => {
      await scope.reconcileOriginal(h.journal, connectCurrent(h));
    },
  );
  return reopen(h, false);
}

async function prepareCandidate(
  h: SharedHost,
  kind: "restore" | "update" | "rollback",
  sourceOperation: string,
  name: string,
) {
  const closed = closedFence(h);
  const operatorUrl = new URL(h.operatorUrl);
  operatorUrl.pathname = "/" + name;
  const connectOperator = () => h.connectOperatorTo(name);
  const { roleAcl, digests, releases } = await withBackup(
    h,
    sourceOperation,
    closed,
    async ({ manifest }) => ({
      roleAcl: manifest.inventory.roleAcl,
      digests: {
        roleAclDigest: manifest.roleAclDigest,
        schemaDigest: manifest.schemaDigest,
      },
      releases: manifest.releases,
    }),
  );
  const operator = await h.maintenance.connectOperator();
  let database: SharedDatabaseIdentity;
  try {
    await createSharedCandidateDatabase(
      operator,
      name,
      roleAcl,
      connectOperator,
    );
    const { rows } = await operator.query<{ oid: string }>(
      "SELECT oid::text AS oid FROM pg_catalog.pg_database WHERE datname=$1",
      [name],
    );
    database = {
      ...closed.database,
      databaseName: name,
      databaseOid: rows[0]!.oid,
    };
  } finally {
    operator.release();
  }
  const staged = await runSharedHistoricalStage({
    kind,
    settings: h.settings,
    maintenance: h.maintenance,
    journal: h.journal,
    connectMaintenance: connectCurrent(h),
    sourceOperation,
    candidateDatabase: database,
    candidateOperatorUrl: operatorUrl.toString(),
    retainedPicturesRoot: h.retainedPicturesRoot,
    assetsRoot: h.assetsRoot,
    // This stage only proves an exact copy of the archive. The operator's own
    // digests are compared with the finished copy just before it opens.
    approved: digests,
  });
  return { staged, database, connectOperator, releases, roleAcl };
}

/**
 * Restore an earlier backup, or go back to the release before an update.
 * Every removal recorded since is applied to the copy, and every session,
 * pairing and agent credential inside it is outdated, before it may open. The
 * database it replaces is left closed and untouched.
 *
 * On failure both services stay closed; `reopenSharedOriginal` returns to the
 * database that was running before.
 */
export async function runSharedRestore(
  h: SharedHost,
  input: {
    kind?: "restore" | "rollback";
    sourceOperation: string;
    candidateName: string;
    /** The operator's own check of what this release may contain. */
    approved: ReleaseDigests;
    owners?: Readonly<Record<string, string>>;
    applyClosure?: ClosureApplier;
  },
) {
  const kind = input.kind ?? "restore";
  // The drain happens inside the backup reader's fence; take it first.
  const { staged, database, connectOperator, releases } =
    await drainedCandidate(h, kind, input.sourceOperation, input.candidateName);
  let restored: Awaited<ReturnType<typeof applyRestoredAuthority>> | undefined;
  const { open } = await openSharedRelease({
    maintenance: h.maintenance,
    journal: h.journal,
    kind,
    candidate: { database, connectOperator },
    prove: async ({ closed, target }) => {
      const { floor, latest } = await reserveGenerations(h.journal);
      const snapshot = await h.journal.readMaintenanceStage(
        input.sourceOperation,
      );
      if (!snapshot) throw refuse();
      restored = await applyRestoredAuthority({
        connect: () => h.connectMaintenanceTo(database.databaseName),
        closed,
        database,
        snapshot: snapshot.checkpoint,
        latest,
        floor,
        ...(input.owners && { owners: input.owners }),
        ...(input.applyClosure && { applyClosure: input.applyClosure }),
      });
      await verifySharedRelease(target, input.approved);
      return { staged, restored, releases };
    },
  });
  const opened: OpenedRelease = {
    identity: identityOf(open),
    releases,
    objects: join(staged.candidateRoot, "objects"),
    pictures: join(staged.candidateRoot, "pictures"),
  };
  await h.start(opened);
  return { opened, restored: restored! };
}

async function drainedCandidate(
  h: SharedHost,
  kind: "restore" | "rollback",
  sourceOperation: string,
  name: string,
) {
  await runSharedMaintenanceDrain(h.maintenance, async (_drain, scope) => {
    await scope.reconcileOriginal(h.journal, connectCurrent(h));
  });
  return prepareCandidate(h, kind, sourceOperation, name);
}

/** Runs the migrations of exactly the release being installed, from its own
 * files, as the separately authenticated offline login. */
export function releaseMigrator(roots: {
  research: string;
  authoring: string;
  maintenanceUrl: (database: string) => string;
}) {
  return async (database: SharedDatabaseIdentity) => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      VERA_SHARED_MAINTENANCE_URL: roots.maintenanceUrl(database.databaseName),
      VERA_SHARED_DATABASE: JSON.stringify(database),
    };
    for (const [cwd, args] of [
      [roots.research, ["run", "--silent", "shared:migrate"]],
      [
        roots.authoring,
        [
          "run",
          "--silent",
          "shared:migrate",
          "--workspace",
          "@vera/project-service-host",
        ],
      ],
    ] as const)
      await run("npm", [...args], { cwd, env, timeout: 10 * 60_000 });
  };
}

/**
 * Install a new pair of releases. The backup is taken inside the same fence,
 * so it holds every accepted save. Migrations run only on a restored copy; the
 * running database is never altered. Any failure before the copy opens brings
 * the original back with its previous releases.
 */
export async function runSharedUpdate(
  h: SharedHost,
  input: {
    releases: ReleasePair;
    candidateName: string;
    migrate(database: SharedDatabaseIdentity): Promise<void>;
    /** Digests of the new release, from its rehearsal, not from this run. */
    approved: ReleaseDigests;
  },
) {
  let phase: "backup" | "candidate" = "backup";
  let opened: OpenedRelease;
  try {
    const saved = await backup(h);
    phase = "candidate";
    const operation = h.maintenance.operation;
    const { staged, database, connectOperator } = await prepareCandidate(
      h,
      "update",
      operation,
      input.candidateName,
    );
    const { open } = await openSharedRelease({
      maintenance: h.maintenance,
      journal: h.journal,
      kind: "update",
      candidate: { database, connectOperator },
      prove: async ({ closed, target }) => {
        await input.migrate(database);
        await target.query("BEGIN");
        try {
          await grantCatalog(target);
          await target.query("COMMIT");
        } catch (error) {
          await target.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
        const inventory = await verifySharedRelease(target, input.approved);
        const latest = await advanceSharedAuthority(
          () => h.connectMaintenanceTo(database.databaseName),
          closed,
          database,
          h.journal,
        );
        return {
          staged,
          saved,
          data: sharedDigest(inventory.data),
          checkpoint: checkpointOf(latest),
          releases: input.releases,
        };
      },
    });
    opened = {
      identity: identityOf(open),
      releases: input.releases,
      objects: join(staged.candidateRoot, "objects"),
      pictures: join(staged.candidateRoot, "pictures"),
    };
  } catch (error) {
    if (!(await drainBegan(h))) throw error;
    // openVerified refuses unless the gate is still closed at this exact
    // operation, so a copy that did open can never be replaced here.
    const restored = await reopen(h, phase === "candidate").catch(
      (reason: unknown) => {
        throw new AggregateError(
          [error, reason],
          "Shared update failed and could not be undone automatically",
        );
      },
    );
    throw new SharedUpdateRolledBack(error, restored);
  }
  await h.start(opened);
  return { opened, backupOperation: h.maintenance.operation };
}

export class SharedUpdateRolledBack extends Error {
  override readonly name = "SharedUpdateRolledBack";
  constructor(
    override readonly cause: unknown,
    readonly opened: OpenedRelease,
  ) {
    super(
      "The update was undone. The previous release is running with every accepted save.",
    );
  }
}

/** First opening after provisioning. Numbers already in use stay valid for
 * people; nothing issued before this point is a shared credential. */
export async function activateSharedCatalog(input: {
  gate: SharedAdmissionGate;
  authoringHome: string;
  backupDestination: string;
  retainedPicturesRoot: string;
  journal: { initialize(ceiling: number): Promise<AuthorityJournal> };
  deployment: string;
  /** Names the gate, so recovery can tell whose opening it was. */
  operation: string;
  database: SharedDatabaseIdentity;
  operatorLogin: string;
  connectOperator(): Promise<DatabaseFenceConnection>;
  approved: ReleaseDigests;
}): Promise<{ identity: AdmissionIdentity; journal: AuthorityJournal }> {
  if (
    overlapsBackupDestination(
      input.retainedPicturesRoot,
      input.backupDestination,
    )
  )
    throw new Error(
      "Nothing was opened. Keep the pictures folder and backup destination separate. Neither folder can be inside the other. Then run `shared-activate` again.",
    );
  const db = await input.connectOperator();
  try {
    const { rows } = await db.query<{
      generation: number;
      enabled: boolean;
    }>(
      `SELECT c.generation,e.enabled FROM public.authoring_membership_clock c
       CROSS JOIN public.authority_enforcement_state e`,
    );
    const clock = rows[0];
    if (rows.length !== 1 || !clock || clock.enabled) throw refuse();
    const inventory = await verifySharedRelease(db, input.approved);
    try {
      // The first future save must go to the same place as today's backup.
      const root = authoringPicturesRoot(input.authoringHome);
      if (input.retainedPicturesRoot.replace(/\/+$/u, "") !== root)
        throw refuse();
      await checkPictureFolder(root);
      for (const pin of inventory.pictures)
        await readRetainedPicture(root, pin);
    } catch {
      throw new Error(
        "Nothing was opened. Use Authoring’s pictures folder at ~/.local/state/vera/research-quote-pictures. Check that it is private and contains every saved picture, then run `shared-activate` again.",
      );
    }
    const journal = await input.journal.initialize(
      clock.generation + generationBlock,
    );
    const closed = await input.gate.initializeClosed(
      { deployment: input.deployment, database: input.database, epoch: 1 },
      input.operation,
    );
    const open = await input.gate.openVerified(closed, async (exact) => {
      const latest = await journal.verify();
      await db.query("BEGIN");
      try {
        const numbers = await db.query(
          "UPDATE public.authoring_membership_clock SET ceiling=$1 WHERE singleton AND generation=$2 RETURNING 1",
          [latest.ceiling, clock.generation],
        );
        const enforced = await db.query(
          "UPDATE public.authority_enforcement_state SET enabled=true,deployment=$1,epoch=$2 WHERE singleton AND NOT enabled RETURNING 1",
          [exact.deployment, exact.epoch],
        );
        if (numbers.rows.length !== 1 || enforced.rows.length !== 1)
          throw refuse();
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      const proofDigest = await journal.recordPromotion({
        format: 1,
        fence: exact,
        database: exact.database,
        checkpoint: checkpointOf(latest),
        kind: "reopen",
        evidenceDigest: sharedDigest(input.approved),
      });
      await openSharedDatabase(db, exact, input.operatorLogin);
      return proofDigest;
    });
    return { identity: identityOf(open), journal };
  } finally {
    db.release();
  }
}
