// TL#1256: the only way a closed shared catalog opens again. Nothing here runs
// while either service is up. A restored copy is opened only after every later
// removal has been applied to it and every old credential has been outdated.
import { createHash } from "node:crypto";
import { assertNoPendingUpdate, withAccessLock } from "./access-intent.ts";
import {
  planDenialReplay,
  type AuthorityJournal,
  type JournalCheckpoint,
  type PromotionRecord,
  type VerifiedJournal,
} from "./authority-journal.ts";
import {
  closedProject,
  type ExactAuthorityAction,
} from "./authority-receipts.ts";
import type { ReconciliationInput } from "./authority-reconciliation.ts";
import type {
  AdmissionFence,
  SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import {
  readSharedBackupInventory,
  sharedReleaseDigests,
} from "./shared-backup-inventory.ts";
import { readCanonicalAuthority } from "./shared-canonical-baseline.ts";
import {
  closeSharedDatabase,
  openSharedDatabase,
  verifySharedDatabaseClosed,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import {
  readDrainPlan,
  type SharedMaintenanceOptions,
} from "./shared-maintenance-coordinator.ts";
import { sharedMaintenanceRefusal as refuse } from "./shared-maintenance.ts";
import { join } from "node:path";

type ConnectMaintenance = ReconciliationInput["connectMaintenance"];
type MaintenanceConnection = Awaited<ReturnType<ConnectMaintenance>>;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const maxGeneration = 2147483647;
/** Membership numbers reserved in the journal ahead of use. */
export const generationBlock = 1_000_000;
const lowWater = 10_000;

export const sharedDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const checkpointOf = (j: VerifiedJournal): JournalCheckpoint => ({
  deployment: j.deployment,
  sequence: j.sequence,
  head: j.head,
  ceiling: j.ceiling,
});

/** Journal first, database second: a crash in between only wastes numbers. */
export async function reserveGenerations(
  journal: AuthorityJournal,
): Promise<{ floor: number; ceiling: number; latest: VerifiedJournal }> {
  const { ceiling: floor } = await journal.verify();
  const ceiling = Math.min(floor + generationBlock, maxGeneration);
  if (ceiling - floor < lowWater) throw refuse();
  await journal.append({ kind: "reserve", ceiling });
  return { floor, ceiling, latest: await journal.verify() };
}

/** One transaction by the separately authenticated offline login, on exactly
 * the named database, starting as the protected-state owner. */
export async function withMaintenance<T>(
  connect: ConnectMaintenance,
  database: SharedDatabaseIdentity,
  work: (
    db: MaintenanceConnection,
    as: (
      owner: "vera_authority_state_owner" | "vera_catalog_owner",
    ) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const db = await connect();
  let committed = false;
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await db.query("SET LOCAL lock_timeout = '2s'");
    await db.query("SET LOCAL search_path TO pg_catalog, public, pg_temp");
    const { rows } = await db.query<{ exact: boolean }>(
      `SELECT (session_user='vera_authority_maintenance' AND current_user=session_user
         AND d.oid::text=$1 AND d.datname=$2 AND c.system_identifier::text=$3
         AND NOT r.rolsuper) AS exact
       FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
       JOIN pg_catalog.pg_roles r ON r.rolname=session_user
       WHERE d.datname=pg_catalog.current_database()`,
      [database.databaseOid, database.databaseName, database.systemIdentifier],
    );
    if (rows.length !== 1 || rows[0]?.exact !== true) throw refuse();
    const result = await work(db, async (owner) => {
      await db.query(`SET LOCAL ROLE "${owner}"`);
    });
    await db.query("COMMIT");
    committed = true;
    return result;
  } finally {
    db.release(!committed);
  }
}

type Clock = { generation: number; ceiling: number };
async function readProtectedState(
  db: MaintenanceConnection,
  closed: AdmissionFence,
): Promise<Clock & { epoch: number }> {
  const { rows } = await db.query<
    Clock & {
      enabled: boolean;
      deployment: string | null;
      epoch: string;
      pending: number;
    }
  >(
    `SELECT c.generation,c.ceiling,e.enabled,e.deployment::text,e.epoch::text,
       (SELECT count(*)::int FROM public.authority_journal_permits WHERE state='pending') AS pending
     FROM public.authoring_membership_clock c CROSS JOIN public.authority_enforcement_state e`,
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.enabled !== true ||
    row.deployment !== closed.deployment ||
    row.pending !== 0 ||
    Number(row.epoch) > closed.epoch ||
    row.generation > row.ceiling
  )
    throw refuse();
  return {
    generation: row.generation,
    ceiling: row.ceiling,
    epoch: Number(row.epoch),
  };
}

/** Move the untouched database to this fence's epoch, and extend its reserved
 * numbers when few are left. Existing members and credentials stay valid. */
export async function advanceSharedAuthority(
  connect: ConnectMaintenance,
  closed: AdmissionFence,
  database: SharedDatabaseIdentity,
  journal: AuthorityJournal,
): Promise<VerifiedJournal> {
  let latest = await journal.verify();
  if (latest.pending.size) throw refuse();
  const clock = await withMaintenance(connect, database, async (db, as) => {
    await as("vera_authority_state_owner");
    return readProtectedState(db, closed);
  });
  if (clock.ceiling > latest.ceiling) throw refuse();
  if (latest.ceiling - clock.generation < lowWater)
    latest = (await reserveGenerations(journal)).latest;
  await withMaintenance(connect, database, async (db, as) => {
    await as("vera_authority_state_owner");
    const now = await readProtectedState(db, closed);
    if (now.generation !== clock.generation || now.ceiling !== clock.ceiling)
      throw refuse();
    await db.query(
      "UPDATE public.authoring_membership_clock SET ceiling=$1 WHERE singleton",
      [latest.ceiling],
    );
    await db.query(
      "UPDATE public.authority_enforcement_state SET epoch=$1 WHERE singleton",
      [closed.epoch],
    );
  });
  return latest;
}

/** For the journal's older "closure" record, which no release has ever written.
 * Real closures (#286) are replayed below without it. */
export type ClosureApplier = (
  db: Pick<MaintenanceConnection, "query">,
  project: string,
) => Promise<void>;

export type RestoredAuthority = {
  floor: number;
  ceiling: number;
  replayed: string[];
  closed: string[];
  /** Removed or shut out since, but made after the backup: this copy does not
   * know them, so it cannot refuse them if they register again. */
  unknownAccounts: string[];
  owners: Record<string, string>;
  authorityDigest: string;
};

type CatalogSession = Pick<MaintenanceConnection, "query">;

/** Close an account under a number above every earlier one. One made after
 * the backup is not in this copy, and nothing happens. */
export async function disableAccount(
  db: CatalogSession,
  user: string,
  generation: number,
): Promise<void> {
  await db.query(
    `UPDATE public.pilot_admission_clock SET generation=GREATEST(generation,$1::bigint,
       (SELECT max(admission_generation) FROM public.users))+1 WHERE singleton`,
    [generation],
  );
  await db.query(
    `UPDATE public.users SET admission_disabled=true,
       admission_generation=(SELECT generation FROM public.pilot_admission_clock WHERE singleton)
     WHERE id=$1`,
    [user],
  );
}

/** A project deleted for good (#286), in a copy that may still have it open.
 * Nothing happens to one already closed, or made after the backup. */
export async function closeProject(
  db: CatalogSession,
  project: string,
): Promise<void> {
  await db.query("DELETE FROM public.project_members WHERE project_id=$1", [
    project,
  ]);
  await db.query(
    `UPDATE public.project_invitations SET state='revoked',version=version+1,updated_at=pg_catalog.clock_timestamp()
     WHERE project_id=$1 AND state='pending'`,
    [project],
  );
  await db.query(
    `UPDATE public.projects SET state='closed',version=version+1,updated_at=pg_catalog.clock_timestamp(),
       visibility=CASE kind WHEN 'shared' THEN 'invitation_only' ELSE visibility END
     WHERE id=$1 AND state<>'closed'`,
    [project],
  );
}

/** Everyone the journal last removed from some project, or shut out. A role change
 * is not a removal, and one after a removal shows that the person came back. */
export function leftOut(changes: readonly ExactAuthorityAction[]): string[] {
  const last = new Map<string, ExactAuthorityAction>();
  for (const action of changes)
    last.set(
      "project" in action ? `${action.project}:${action.user}` : action.user,
      action,
    );
  return [
    ...new Set(
      [...last.values()]
        .filter(({ kind }) => kind !== "member-role")
        .map(({ user }) => user),
    ),
  ];
}

/** What an ordinary removal also does, and the delete trigger does not: nobody
 * who was removed may walk back in when the project is opened to join. `later`
 * are removals of people this copy may never have listed as members. */
export async function blockRemovedFromJoining(
  db: CatalogSession,
  later: readonly { project: string; user: string; generation: number }[],
  /** The journal is lost, or only a snapshot: anyone may have been removed from anything since. */
  everyone = false,
) {
  for (const { project, user, generation } of later)
    await db.query(
      `INSERT INTO public.revoked_project_member_versions(project_id,user_id,last_version,open_join_blocked)
       SELECT p.id,u.id,$3,true FROM public.projects p CROSS JOIN public.users u WHERE p.id=$1 AND u.id=$2
       ON CONFLICT (project_id,user_id) DO NOTHING`,
      [project, user, generation],
    );
  // After the known ones, which keep the number they were removed under.
  if (everyone)
    await db.query(
      `INSERT INTO public.revoked_project_member_versions(project_id,user_id,last_version,open_join_blocked)
       SELECT p.id,u.id,1,true FROM public.projects p CROSS JOIN public.users u
       WHERE NOT EXISTS (SELECT 1 FROM public.project_members m WHERE m.project_id=p.id AND m.user_id=u.id)
       ON CONFLICT (project_id,user_id) DO NOTHING`,
    );
  await db.query(
    `UPDATE public.revoked_project_member_versions r SET open_join_blocked=NOT EXISTS
       (SELECT 1 FROM public.project_members m WHERE m.project_id=r.project_id AND m.user_id=r.user_id)`,
  );
}

/**
 * Bring a restored copy up to date with every removal recorded after its
 * backup, then outdate every credential the backup contains. All in one
 * transaction: the copy is either the plain snapshot or completely done.
 *
 * Access is only ever taken away. A changed role loses its membership rather
 * than keeping the old one; a deleted account is disabled. Unanswered
 * invitations and open joining are switched off, because cancelling them after
 * the backup leaves no record here. People are invited again afterwards.
 */
export async function applyRestoredAuthority(input: {
  connect: ConnectMaintenance;
  closed: AdmissionFence;
  database: SharedDatabaseIdentity;
  snapshot: JournalCheckpoint;
  latest: VerifiedJournal;
  floor: number;
  /** Named by the operator for a project whose ownership moved after the
   * backup. Never inferred: without a name the copy stays closed. */
  owners?: Readonly<Record<string, string>>;
  applyClosure?: ClosureApplier;
}): Promise<RestoredAuthority> {
  const { closed, latest, floor, applyClosure } = input;
  const owners = { ...input.owners };
  const { denies } = planDenialReplay(input.snapshot, latest);
  if (
    latest.ceiling <= floor ||
    Object.entries(owners).some(([p, u]) => !uuid.test(p) || !uuid.test(u))
  )
    throw refuse();
  return withMaintenance(input.connect, input.database, async (db, as) => {
    const state = "vera_authority_state_owner",
      catalog = "vera_catalog_owner";
    await as(state);
    const before = await readProtectedState(db, closed);
    if (before.generation > floor || before.epoch >= closed.epoch)
      throw refuse();
    await db.query(
      "UPDATE public.authority_enforcement_state SET enabled=false WHERE singleton",
    );
    await db.query(
      "UPDATE public.authoring_membership_clock SET generation=$1,ceiling=$2 WHERE singleton",
      [floor, latest.ceiling],
    );
    await as(catalog);
    const { rows: authorNow } = await db.query<{ now: Date }>(
      "SELECT pg_catalog.clock_timestamp() AS now",
    );
    const removeMember = async (project: string, user: string) => {
      await db.query(
        "DELETE FROM public.project_members WHERE project_id=$1 AND user_id=$2",
        [project, user],
      );
    };
    // Left shut on purpose by an earlier restore (`--owner PROJECT=nobody`).
    const { rows: shut } = await db.query<{ project: string }>(
      `SELECT p.id::text AS project FROM public.projects p
       WHERE NOT EXISTS (SELECT 1 FROM public.project_members m WHERE m.project_id=p.id)`,
    );
    const shutProjects = shut.map(({ project }) => project);
    const removed: { project: string; user: string; generation: number }[] = [];
    const replayed: ExactAuthorityAction[] = [];
    const closedProjects: string[] = [];
    for (const { op, denial } of denies) {
      switch (denial.kind) {
        case "exact-actions": {
          // The receipts carry the numbers those changes actually took.
          const record = latest.records.find(
            ({ action }) =>
              action.kind === "receipt-committed" && action.op === op,
          )?.action;
          if (record?.kind !== "receipt-committed") throw refuse();
          for (const { action, generation } of record.proof.receipts) {
            replayed.push(action);
            if (
              action.kind === "member-remove" ||
              action.kind === "member-role"
            ) {
              await removeMember(action.project, action.user);
              removed.push({
                project: action.project,
                user: action.user,
                generation: generation ?? action.generation,
              });
            } else if (
              action.kind === "user-disable" ||
              action.kind === "user-delete"
            ) {
              await disableAccount(
                db,
                action.user,
                generation ?? action.generation,
              );
              if (action.kind === "user-delete")
                await db.query(
                  "DELETE FROM public.project_members WHERE user_id=$1 AND role<>'owner'",
                  [action.user],
                );
            } else throw refuse();
          }
          // The owner's removal is the closure (#286). Whoever else the copy
          // still lists goes too. A project made after the backup is not here.
          const closing = closedProject(
            record.proof.receipts.map(({ action }) => action),
          );
          if (closing !== undefined) {
            await closeProject(db, closing);
            closedProjects.push(closing);
          }
          break;
        }
        case "closure":
          if (!applyClosure) throw refuse();
          await applyClosure(db, denial.project);
          closedProjects.push(denial.project);
          break;
        default:
          // Unproved record kinds never come from this release's broker.
          throw refuse();
      }
    }
    await db.query(
      `UPDATE public.project_invitations SET state='revoked',version=version+1,updated_at=$1 WHERE state='pending'`,
      [authorNow[0]!.now],
    );
    await db.query(
      `UPDATE public.projects SET visibility='invitation_only',version=version+1,updated_at=$1 WHERE visibility='open_to_join'`,
      [authorNow[0]!.now],
    );
    const { rows: ownerless } = await db.query<{ project: string }>(
      `SELECT p.id::text AS project FROM public.projects p WHERE NOT (p.id=ANY($1::uuid[]))
         AND p.state<>'closed'
         AND NOT EXISTS (SELECT 1 FROM public.project_members m JOIN public.users u ON u.id=m.user_id
           WHERE m.project_id=p.id AND m.role='owner' AND NOT u.admission_disabled)
       ORDER BY 1`,
      [[...closedProjects, ...shutProjects]],
    );
    for (const { project } of ownerless) {
      const user = owners[project];
      if (!user) throw refuse();
      delete owners[project];
      const { rows } = await db.query<{ id: string }>(
        "SELECT id FROM public.users WHERE id=$1 AND admission_disabled=false",
        [user],
      );
      if (rows.length !== 1) throw refuse();
      await db.query(
        "DELETE FROM public.project_members WHERE project_id=$1 AND (user_id=$2 OR role='owner')",
        [project, user],
      );
      await db.query(
        "INSERT INTO public.project_members(project_id,user_id,role,version) VALUES($1,$2,'owner',1)",
        [project, user],
      );
    }
    // A Chrome pairing carries no number to outdate, and disconnecting one
    // after the backup leaves no record here. Everyone pairs Chrome again.
    await db.query("DELETE FROM public.chrome_capture_connections");
    // A name for a project that still has its owner is a mistake, not a hint.
    if (Object.keys(owners).length) throw refuse();
    const out = leftOut(replayed);
    const { rows: known } = await db.query<{ id: string }>(
      "SELECT id::text AS id FROM public.users WHERE id=ANY($1::uuid[])",
      [out],
    );
    const unknownAccounts = out.filter(
      (user) => !known.some(({ id }) => id === user),
    );
    await blockRemovedFromJoining(db, removed);
    // The clock, not this statement, supplies each new number.
    await db.query("UPDATE public.project_members SET version=version+1");
    const { rows: checks } = await db.query<{ safe: boolean }>(
      `SELECT NOT EXISTS (SELECT 1 FROM public.project_members m JOIN public.users u ON u.id=m.user_id
           WHERE m.version<=$1 OR (m.role='owner' AND u.admission_disabled) OR m.project_id=ANY($2::uuid[]))
         AND NOT EXISTS (SELECT 1 FROM public.project_members m JOIN public.projects p ON p.id=m.project_id WHERE p.state='closed')
         AND NOT EXISTS (SELECT 1 FROM public.projects p WHERE NOT (p.id=ANY($2::uuid[])) AND p.state<>'closed'
           AND 1<>(SELECT count(*) FROM public.project_members m WHERE m.project_id=p.id AND m.role='owner'))
         AND NOT EXISTS (SELECT 1 FROM public.project_invitations WHERE state='pending')
         AND NOT EXISTS (SELECT 1 FROM public.chrome_capture_connections)
         AND NOT EXISTS (SELECT 1 FROM public.projects WHERE visibility='open_to_join') AS safe`,
      [floor, [...closedProjects, ...shutProjects]],
    );
    if (checks[0]?.safe !== true) throw refuse();
    const authority = await readCanonicalAuthority(
      db as unknown as DatabaseFenceConnection,
    );
    await as(state);
    await db.query(
      "UPDATE public.authority_enforcement_state SET enabled=true,epoch=$1 WHERE singleton",
      [closed.epoch],
    );
    await readProtectedState(db, closed);
    return {
      floor,
      ceiling: latest.ceiling,
      replayed: denies.map(({ op }) => op),
      closed: closedProjects,
      unknownAccounts,
      owners: Object.fromEntries(
        ownerless.map(({ project }) => [project, input.owners![project]!]),
      ),
      authorityDigest: sharedDigest(authority),
    };
  });
}

/** Re-read privileges and structure of a closed database and require an exact,
 * separately approved release. */
export async function verifySharedRelease(
  db: DatabaseFenceConnection,
  approved: { roleAclDigest: string; schemaDigest: string },
) {
  const inventory = await readClosedInventory(db);
  const actual = sharedReleaseDigests(inventory);
  if (
    actual.roleAclDigest !== approved.roleAclDigest ||
    actual.schemaDigest !== approved.schemaDigest
  )
    throw refuse();
  return inventory;
}

/** Read with the same session settings the backup used, so digests compare. */
export async function readClosedInventory(db: DatabaseFenceConnection) {
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await db.query("SET LOCAL search_path TO pg_catalog, public, pg_temp");
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    await db.query("SET LOCAL DateStyle TO 'ISO, YMD'");
    return await readSharedBackupInventory(db);
  } finally {
    await db.query("ROLLBACK");
  }
}

/**
 * Open exactly one database for both services. `prove` runs with the gate held
 * closed, both services stopped and every login disabled. Its evidence reaches
 * both journal devices before a login is enabled, and any failure closes the
 * database again and leaves the gate closed.
 */
export async function openSharedRelease(input: {
  maintenance: SharedMaintenanceOptions;
  journal: AuthorityJournal;
  kind: PromotionRecord["kind"];
  /** Omit to reopen the original database. */
  candidate?: {
    database: SharedDatabaseIdentity;
    connectOperator: () => Promise<DatabaseFenceConnection>;
  };
  prove(scope: {
    closed: AdmissionFence;
    /** Operator session on the database about to open. */
    target: DatabaseFenceConnection;
  }): Promise<unknown>;
}): Promise<{ open: AdmissionFence; evidenceDigest: string }> {
  const { maintenance: m, journal, candidate, kind } = input;
  return withAccessLock(m.home, async () => {
    await assertNoPendingUpdate(m.home);
    if (!uuid.test(m.operation)) throw refuse();
    const plan = await readDrainPlan(
      join(m.home, "state", "shared-drain-" + m.operation + ".json"),
    );
    // Only a completed drain of this very operation can be opened again.
    if (
      !plan ||
      !("terminal" in plan) ||
      plan.fence.operation !== m.operation ||
      plan.fence.deployment !== m.identity.deployment ||
      plan.fence.epoch !== m.identity.epoch + 1 ||
      JSON.stringify(plan.fence.database) !==
        JSON.stringify(m.identity.database)
    )
      throw refuse();
    const closed = plan.fence;
    let evidenceDigest = "";
    const original = await m.connectOperator();
    const target = candidate ? await candidate.connectOperator() : original;
    const targetFence = {
      ...closed,
      database: candidate?.database ?? closed.database,
    };
    const closeBoth = async () => {
      await closeSharedDatabase(original, closed, m.operatorLogin);
      if (candidate)
        await closeSharedDatabase(target, targetFence, m.operatorLogin);
    };
    try {
      let proving = false;
      try {
        const open = await m.gate.openVerified(closed, async (exact) => {
          proving = true;
          if (!plan.processes.length) {
            // An empty plan proves nothing unless the host still vouches.
            if (!m.allStopped) throw refuse();
            await m.allStopped.assertStopped();
          }
          for (const process of plan.processes)
            await m.jobs.assertStopped(process);
          // An earlier attempt may have stopped with logins enabled.
          if (await journal.readPromotion(m.operation)) await closeBoth();
          await verifySharedDatabaseClosed(original, exact, m.operatorLogin);
          if (candidate)
            await verifySharedDatabaseClosed(
              target,
              targetFence,
              m.operatorLogin,
            );
          evidenceDigest = sharedDigest(
            await input.prove({ closed: exact, target }),
          );
          const proofDigest = await journal.recordPromotion({
            format: 1,
            fence: exact,
            database: targetFence.database,
            checkpoint: checkpointOf(await journal.verify()),
            kind,
            evidenceDigest,
          });
          await openSharedDatabase(target, targetFence, m.operatorLogin);
          return { proofDigest, database: targetFence.database };
        });
        return { open, evidenceDigest };
      } catch (error) {
        // The gate is still closed, so nothing could have started. Never
        // reach for the databases if another opening held the gate instead.
        if (proving) await closeBoth();
        throw error;
      }
    } finally {
      if (target !== original) target.release();
      original.release();
    }
  });
}
