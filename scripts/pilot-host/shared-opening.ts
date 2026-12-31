// TL#1256: the very first opening of a provisioned catalog, and what happens if
// it is cut off. The gate decides, as in shared-lost.ts: if it opened, finish;
// otherwise take all of it back. This is the real catalog, never a copy, so it is
// never dropped and no person, project or script is touched. Nobody can have been
// in before the release record exists, because no service starts without it; once
// it does, the ordinary recovery in shared-host.ts takes over.
// The design and what an independent attack changed: docs/design/1256-first-opening.md.
import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { readAccessIntent } from "./access-intent.ts";
import { initializeAuthorityJournal } from "./authority-journal.ts";
import { syncDirectory } from "./files.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
  type SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import { SharedRefusal } from "./shared-config.ts";
import {
  closeSharedDatabase,
  verifySharedDatabaseClosed,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import {
  assertNobodyHoldsLeases,
  assertPasswordsAreChecked,
  connectOperator,
  pairOf,
  recoverShared,
  services,
  startServices,
  stopServices,
  unknownState,
  type SharedHostContext,
  type StagedPair,
} from "./shared-host.ts";
import { disableLogins, journalEntries } from "./shared-lost.ts";
import { sharedMaintenanceRefusal as refuse } from "./shared-maintenance.ts";
import {
  activateSharedCatalog,
  type ReleaseDigests,
  type ReleasePair,
} from "./shared-release.ts";
import { assertSnapshotReady } from "./journal-snapshot.ts";
import { journalOf, journalPathsOf, versionProblems } from "./shared-start.ts";
import {
  assertNoSharedOperation,
  beginOperation,
  clearOperation,
  moveAside,
  readOperation,
  readRecord,
  writeRecord,
  type ProtectedValues,
  type SharedOperation,
} from "./shared-state.ts";
import { pendingReleasePath } from "./update.ts";

type Opening = NonNullable<SharedOperation["opening"]>;

/** PostgreSQL may still be finishing the last statement of a process that died.
 * The opening runs all its statements on one connection that holds this lock, so
 * whoever gets it next sees the final result. It is per database. */
async function lockedCatalog(
  ctx: SharedHostContext,
  database: string,
): Promise<DatabaseFenceConnection> {
  const db = await connectOperator(ctx.shared, database);
  try {
    await db.query("SET lock_timeout = '30s'");
    await db.query("SELECT pg_catalog.pg_advisory_lock(1256)");
    await db.query("RESET lock_timeout");
    return db;
  } catch (error) {
    db.release();
    if ((error as { code?: string }).code !== "55P03") throw error;
    throw new Error(
      "Another opening or recovery is still working on this catalog. Nothing was changed; try again when it has finished.",
    );
  }
}

async function readValues(
  db: DatabaseFenceConnection,
): Promise<ProtectedValues> {
  const { rows } = await db.query<ProtectedValues>(
    `SELECT c.ceiling,e.enabled,e.deployment::text AS deployment,e.epoch::text AS epoch
     FROM public.authoring_membership_clock c CROSS JOIN public.authority_enforcement_state e`,
  );
  if (rows.length !== 1) throw refuse();
  return rows[0]!;
}

const isEnforcedBy = (now: ProtectedValues, { deployment }: Opening) =>
  now.enabled && now.deployment === deployment && now.epoch === "1";

/** Everything recovery would take away has to be this opening's own. And nobody
 * outside may come in with it: launchd starts the tunnel by itself while its
 * consent is saved. `connect` is refused until the opening is finished. */
async function assertMayOpen(ctx: SharedHostContext) {
  const { kind, intent } = await readAccessIntent(ctx.settings.home);
  if (
    intent.tunnel ||
    kind === "invalid" ||
    (await ctx.launchd.loaded("tunnel"))
  )
    throw new Error(
      "Nothing was opened: outside access has to be off first. Run `npm run pilot -- disconnect`.",
    );
  const { gateRoot, journalPrimary, journalSecond } = ctx.shared;
  if (
    (await readRecord(ctx.settings.home)) ||
    (await new SharedAdmissionGate(gateRoot).current())
  )
    throw new Error("The shared catalog was already opened on this Mac.");
  for (const [folder, names] of [
    [gateRoot, await readdir(gateRoot)],
    [journalPrimary, await journalEntries(journalPrimary)],
    [journalSecond, await journalEntries(journalSecond)],
  ] as const)
    if (names.length)
      throw new Error(
        `Nothing was opened: ${folder} has to be empty before the first opening.`,
      );
  if (ctx.shared.journalSnapshot)
    await assertSnapshotReady(ctx.shared.journalSnapshot);
}

/** Only the cutover runs it. */
export async function activateShared(
  ctx: SharedHostContext,
  input: {
    database: string;
    pictures: string;
    staged: StagedPair;
    journalKey: Uint8Array;
    rehearse: (
      from: undefined,
      to: ReleasePair,
      database: string,
    ) => Promise<ReleaseDigests>;
  },
): Promise<string[]> {
  const { shared } = ctx;
  const { home } = ctx.settings;
  await assertNoSharedOperation(home);
  await assertMayOpen(ctx);
  await assertPasswordsAreChecked(shared);
  const pair = pairOf(input.staged);
  const mismatch = await versionProblems(pair);
  if (mismatch.length) throw new SharedRefusal(mismatch, "Nothing was opened:");
  for (const job of services)
    if (await ctx.launchd.loaded(job))
      throw new Error(
        "Stop Research and Authoring before the shared catalog is opened.",
      );
  const approved = await input.rehearse(undefined, pair.roots, input.database);

  const db = await lockedCatalog(ctx, input.database);
  let operation: SharedOperation | undefined;
  try {
    const { rows } = await db.query<SharedDatabaseIdentity>(
      `SELECT system_identifier::text AS "systemIdentifier",current_database()::text AS "databaseName",
         (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS "databaseOid" FROM pg_control_system()`,
    );
    const opening: Opening = {
      deployment: randomUUID(),
      database: rows[0]!,
      before: await readValues(db),
    };
    if (opening.before.enabled) throw refuse();
    const own = randomUUID();
    await verifySharedDatabaseClosed(
      db,
      closedFor(own, opening),
      shared.operatorLogin,
    ).catch(() => {
      throw new Error(
        "Nothing was opened: the shared logins of this catalog are already on, or its roles are not as `provisionSharedCatalog` leaves them.",
      );
    });
    const noted = await beginOperation(home, {
      operation: own,
      kind: "activate",
      to: {
        ...pair,
        approved,
        candidateName: input.database,
        objects: ctx.settings.objectRoot,
        pictures: input.pictures,
      },
      opening,
    });
    try {
      // The rehearsal took minutes: someone else may have opened it since.
      await assertMayOpen(ctx);
    } catch (error) {
      await clearOperation(home);
      throw error;
    }
    operation = noted;
    const gate = new SharedAdmissionGate(shared.gateRoot);
    await activateSharedCatalog({
      gate,
      authoringHome: ctx.authoringHome,
      backupDestination: ctx.settings.destination,
      retainedPicturesRoot: input.pictures,
      operation: own,
      deployment: opening.deployment,
      database: opening.database,
      operatorLogin: shared.operatorLogin,
      connectOperator: () =>
        Promise.resolve({ query: db.query, release: () => undefined }),
      approved,
      journal: {
        initialize: async (ceiling) => {
          await initializeAuthorityJournal(
            journalPathsOf(shared, opening.deployment),
            input.journalKey,
            ceiling,
            { queueInitialSnapshot: true },
          );
          return journalOf(shared, opening.deployment);
        },
      },
    });
    const fence = await gate.current();
    if (!fence) throw unknownState();
    return await finish(ctx, noted, fence, db);
  } catch (error) {
    if (!operation) throw error;
    // The same recovery as after a crash: from the disk and the catalog, whatever
    // this process believed. It waits for this connection's lock.
    db.release();
    const { problems } = await recoverShared(ctx).catch((reason: unknown) => {
      throw new AggregateError(
        [error, reason],
        `${message(error)} Recovering at once also failed (${message(reason)}). Run \`npm run pilot -- shared-recover\`.`,
      );
    });
    if (!(await readRecord(home))) throw error;
    ctx.log(
      `The catalog had already opened, so the opening was finished after an error: ${message(error)}`,
    );
    return problems;
  } finally {
    db.release();
  }
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const closedFor = (
  operation: string,
  { deployment, database }: Opening,
): AdmissionFence => ({
  format: 1,
  deployment,
  database,
  epoch: 1,
  operation,
  mode: "closed",
});

/** The gate is open. Write it down, then start. Repeatable until the record is
 * there; after that the ordinary recovery does the rest. */
async function finish(
  ctx: SharedHostContext,
  operation: SharedOperation,
  fence: AdmissionFence,
  db: DatabaseFenceConnection,
): Promise<string[]> {
  const { home } = ctx.settings;
  const { to, opening } = operation;
  if (
    !to?.objects ||
    !to.pictures ||
    !opening ||
    !isEnforcedBy(await readValues(db), opening)
  )
    throw unknownState();
  // It may have been read from memory: a power cut must not close it again once
  // the record says that people can be in.
  await syncDirectory(ctx.shared.gateRoot);
  await rm(pendingReleasePath(to.roots.research), { force: true });
  await syncDirectory(to.roots.research);
  const { deployment, database, epoch } = fence;
  const record = {
    format: 1 as const,
    identity: { deployment, database, epoch },
    operation: fence.operation,
    openedAt: new Date().toISOString(),
    releases: to.releases,
    roots: to.roots,
    approved: to.approved,
    objects: to.objects,
    pictures: to.pictures,
  };
  await writeRecord(home, record);
  await ctx.writePlists(record);
  const problems = await startServices(ctx, record);
  await clearOperation(home);
  return problems;
}

/** The catalog this opening began with, locked. Undefined if the operator has
 * since dropped it: then nothing in it is left to put back. */
async function catalogOf(ctx: SharedHostContext, { database }: Opening) {
  const admin = await connectOperator(ctx.shared, "postgres");
  try {
    const { rows } = await admin.query<{ system: string; name: string | null }>(
      `SELECT c.system_identifier::text AS system,(SELECT datname::text FROM pg_database WHERE oid=$1::oid) AS name
       FROM pg_control_system() c`,
      [database.databaseOid],
    );
    const [found] = rows;
    if (found?.system !== database.systemIdentifier)
      throw new Error(
        "This is not the PostgreSQL server the first opening began on. Nothing was changed. Start that server, then run `shared-recover` again.",
      );
    if (found.name === null) return undefined;
    if (found.name !== database.databaseName) throw unknownState();
  } finally {
    admin.release();
  }
  return lockedCatalog(ctx, database.databaseName);
}

/** For `shared-recover` while there is no release record: all of it, or none. */
export async function recoverOpening(
  ctx: SharedHostContext,
  note: SharedOperation,
): Promise<{ problems: string[] }> {
  const { home } = ctx.settings;
  const { opening } = note;
  if (!opening) throw unknownState();
  const db = await catalogOf(ctx, opening);
  try {
    // Read again: what was true before the lock may not be any more.
    const current = await readOperation(home);
    if (
      current?.operation !== note.operation ||
      (await readRecord(home)) !== undefined
    )
      throw new Error(
        "The first opening went on in the meantime. Nothing was changed; check `status`.",
      );
    await stopServices(ctx);
    await assertNobodyHoldsLeases(ctx);
    const fence = await new SharedAdmissionGate(ctx.shared.gateRoot).current();
    if (
      fence &&
      (fence.operation !== note.operation ||
        fence.deployment !== opening.deployment ||
        fence.epoch !== 1 ||
        !isDeepStrictEqual(fence.database, opening.database))
    )
      throw unknownState();
    // Dropped after it opened: nobody was in, and nothing is left to finish.
    if (fence?.mode === "open" && db) {
      return { problems: await finish(ctx, note, fence, db) };
    }
    await undo(ctx, note.operation, opening, db);
    ctx.log(
      "The first opening had not finished, and all of it was taken back. Nobody got in. Run `shared-activate` again.",
    );
    return { problems: [] };
  } finally {
    db?.release();
  }
}

/** The gate never opened, or what it opened is gone. Repeatable: the note goes last, and only once a power
 * cut can no longer bring back what was taken away. */
async function undo(
  ctx: SharedHostContext,
  own: string,
  opening: Opening,
  db: DatabaseFenceConnection | undefined,
) {
  const { shared } = ctx;
  const { deployment, before } = opening;
  if (db) {
    const now = await readValues(db);
    const changed = isEnforcedBy(now, opening);
    const { rows } = await db.query<{ used: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM public.authority_journal_permits WHERE deployment=$1) AS used",
      [deployment],
    );
    if (rows[0]?.used !== false || !(changed || isDeepStrictEqual(now, before)))
      throw unknownState();
    await closeSharedDatabase(
      db,
      closedFor(own, opening),
      shared.operatorLogin,
    );
    if (changed) await putValuesBack(db, opening);
  } else await disableLogins(shared);

  const { gateRoot, journalPrimary, journalSecond } = shared;
  // The fence first: without it the rest is only files, with it but without its
  // leases nothing could read the gate any more.
  const names = (await readdir(gateRoot)).sort(
    (a, b) => Number(b === "fence.json") - Number(a === "fence.json"),
  );
  await moveAside(gateRoot, `${gateRoot}.abandoned-${own}`, names);
  for (const folder of [journalPrimary, journalSecond])
    await moveAside(
      folder,
      `${folder}/abandoned-${own}`,
      await journalEntries(folder),
    );
  await clearOperation(ctx.settings.home);
}

async function putValuesBack(
  db: DatabaseFenceConnection,
  { deployment, before }: Opening,
) {
  await db.query("BEGIN");
  try {
    const enforced = await db.query(
      "UPDATE public.authority_enforcement_state SET enabled=false,deployment=$1,epoch=$2 WHERE singleton AND deployment=$3 RETURNING 1",
      [before.deployment, before.epoch, deployment],
    );
    const numbers = await db.query(
      "UPDATE public.authoring_membership_clock SET ceiling=$1 WHERE singleton RETURNING 1",
      [before.ceiling],
    );
    if (enforced.rows.length !== 1 || numbers.rows.length !== 1) throw refuse();
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  if (!isDeepStrictEqual(await readValues(db), before)) throw refuse();
}
