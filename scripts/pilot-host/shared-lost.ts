// TL#1256: restore when the original database is gone. An ordinary restore asks
// that database what was removed since the backup. Here nobody can, so the copy
// lets in only the Owner the operator names for each project, under numbers no
// earlier session or credential can hold, as a new installation. The design and
// what an independent attack changed: docs/design/1256-lost-original.md.
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  readDatabaseLocale,
  restoreSharedPilotCandidate,
  verifySharedPilotCandidate,
} from "../pilot-data.ts";
import {
  disableAccessJob,
  enableAccessJob,
  readAccessIntent,
} from "./access-intent.ts";
import {
  AuthorityJournal,
  changesSince,
  initializeAuthorityJournal,
  markJournalReplaced,
  readSurvivingJournal,
  type LaterChange,
  type MaintenanceStage,
  type SurvivingJournal,
} from "./authority-journal.ts";
import { closedProject } from "./authority-receipts.ts";
import { decryptFile, readKeyFile } from "./backup-crypto.ts";
import {
  ensurePrivateDir,
  readState,
  signInsPath,
  syncDirectory,
  writeState,
} from "./files.ts";
import { assertSnapshotReady, openSnapshot } from "./journal-snapshot.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
  type SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import { sharedReleaseDigests } from "./shared-backup-inventory.ts";
import {
  sharedDatabaseUrl,
  SharedRefusal,
  type SharedSettings,
} from "./shared-config.ts";
import {
  openSharedDatabase,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import {
  hashFile,
  unpackSharedArchive,
  verifySharedArchiveFiles,
  type HistoricalSharedManifest,
} from "./shared-historical-archive.ts";
import {
  assertNobodyHoldsLeases,
  assertPasswordsAreChecked,
  candidateNameFor,
  candidateRootFor,
  connectMaintenance,
  connectOperator,
  followRecord,
  startServices,
  stopServices,
  type SharedHostContext,
  type StagedPair,
} from "./shared-host.ts";
import {
  fencedRoles,
  sharedMaintenanceRefusal as refuse,
} from "./shared-maintenance.ts";
import {
  blockRemovedFromJoining,
  checkpointOf,
  closeProject,
  disableAccount,
  generationBlock,
  leftOut,
  sharedDigest,
  verifySharedRelease,
  withMaintenance,
} from "./shared-promotion.ts";
import {
  createSharedCandidateDatabase,
  provisionSharedRoles,
} from "./shared-provisioning.ts";
import type { ReleasePair } from "./shared-release.ts";
import { journalOf, journalPathsOf, versionProblems } from "./shared-start.ts";
import {
  assertNoSharedOperation,
  beginOperation,
  clearOperation,
  moveAside,
  operationPath,
  ownedByUs,
  pathExists,
  readOperation,
  readRecord,
  writeRecord,
  type SharedOperation,
  type SharedRecord,
} from "./shared-state.ts";
import { ownerStillRunning } from "./operations.ts";
import { pendingReleasePath } from "./update.ts";

const maxGeneration = 2147483647;
const backupFile =
  /^vera-shared-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.verabk$/u;
/** Which backups in the folder belong to the installation before this one. */
const followsNote = "follows.json";
type Follows = { replaces: string; backups: string[] };

export type LostProject = {
  id: string;
  name: string;
  kind: string;
  /** "closed" is a project deleted before the backup was made (#286). */
  state: "active" | "archived" | "closed";
  owner: string | null;
  members: number;
};
export type LostAccount = {
  id: string;
  handle: string;
  name: string;
  disabled: boolean;
};
/** What the operator reads before confirming. */
export type LostReport = {
  fingerprint: string;
  takenAt: string | null;
  releases: ReleasePair;
  projects: LostProject[];
  accounts: LostAccount[];
  newerBackups: string[];
  /** Without the journal nothing says which of these is newer or older. */
  otherBackups: string[];
  journal:
    | {
        changedAt: string;
        later: LaterChange[];
        /** #1238: read from iCloud Drive. More may have happened after it. */
        snapshot?: { file: string; madeAt: string; unfinished: string[] };
      }
    | "lost";
  /** Removed or shut out since, but not in this copy: block them at sign-in. */
  unknownAccounts: string[];
};
export type LostChoices = {
  /** Every project: a person's id, or "nobody" to leave it shut. */
  owners: Readonly<Record<string, string>>;
  keep: readonly string[];
  shutOut: readonly string[];
};
export type LostInput = LostChoices & {
  file: string;
  /** The surviving second journal folder, "lost", or "snapshot": the newest
   * copy beside the backup (#1238). */
  journal: string;
  /** Absent: look only. */
  confirm?: string;
  oldHostStopped: boolean;
  releasesFor(commits: ReleasePair): Promise<StagedPair>;
  journalKey: Uint8Array;
};

/** Projects deleted since the backup (#286), and whether the journal has the
 * receipt. Without it the deletion may not have happened, and closing cannot be
 * undone: such a project is only left without members. */
export function deletedSince(
  later: readonly LaterChange[],
): Map<string, { confirmed: boolean }> {
  const deleted = new Map<string, { confirmed: boolean }>();
  for (const { confirmed, actions } of later) {
    const project = closedProject(actions.map(({ action }) => action));
    if (project) deleted.set(project, { confirmed });
  }
  return deleted;
}

/** The operator's choices against what the copy and the journal say. Every
 * problem at once; nothing is filled in for them. */
export function lostChoiceProblems(
  report: Pick<LostReport, "projects" | "accounts" | "journal">,
  { owners, keep, shutOut }: LostChoices,
): string[] {
  const problems: string[] = [];
  const accounts = new Map(report.accounts.map((a) => [a.id, a]));
  const changes = report.journal === "lost" ? [] : report.journal.later;
  const later = changes.flatMap(({ actions }) => actions);
  const deleted = deletedSince(changes);
  const closedSince = new Set(
    later.flatMap(({ action: a }) => ("project" in a ? [] : [a.user])),
  );
  const mayOwn = (project: string, user: string): string | undefined => {
    const account = accounts.get(user);
    if (!account) return "is not an account in this backup";
    if (account.disabled || closedSince.has(user) || shutOut.includes(user))
      return "is shut out";
    const last = later
      .filter(
        ({ action: a }) =>
          "project" in a && a.project === project && a.user === user,
      )
      .at(-1)?.action;
    return last?.kind === "member-remove"
      ? "was removed from it after the backup"
      : undefined;
  };
  for (const id of Object.keys(owners))
    if (!report.projects.some((p) => p.id === id))
      problems.push(`${id} is not a project in this backup`);
  for (const project of report.projects) {
    const user = owners[project.id];
    const label = `"${project.name}" (${project.id})`;
    // Nobody can be let in here, so it needs no answer.
    const since = deleted.get(project.id);
    if (project.state === "closed" || since) {
      if (user && user !== "nobody")
        problems.push(
          since && !since.confirmed
            ? `${label} may have been deleted after the backup: it can only be left shut`
            : `${label} was deleted: it cannot have an Owner again`,
        );
      continue;
    }
    if (!user) {
      problems.push(
        `${label} needs --owner ${project.id}=USER, or =nobody to leave it shut`,
      );
      continue;
    }
    if (user === "nobody") continue;
    const why = mayOwn(project.id, user);
    if (why) problems.push(`${label}: ${user} ${why}`);
    const newest = later
      .filter(
        ({ action: a }) =>
          a.kind === "member-role" &&
          a.project === project.id &&
          a.nextRole === "owner",
      )
      .at(-1)?.action.user;
    // Removing an account hands its private projects to the Administrator (#944).
    const own = newest && !mayOwn(project.id, newest) ? newest : project.owner;
    if (project.kind === "personal" && user !== own)
      problems.push(`${label} is private: name its own Owner, or nobody`);
    if (newest && newest !== user && !mayOwn(project.id, newest))
      problems.push(
        `${label} was handed to ${newest} after the backup: name them, or nobody`,
      );
  }
  for (const id of [...keep, ...shutOut])
    if (!accounts.has(id))
      problems.push(`${id} is not an account in this backup`);
  for (const id of keep)
    if (shutOut.includes(id)) problems.push(`${id} is both kept and shut out`);
  // A snapshot may be days old, so what it does not say proves nothing.
  if (report.journal === "lost" || report.journal.snapshot)
    for (const account of report.accounts)
      if (
        !account.disabled &&
        !closedSince.has(account.id) &&
        !Object.values(owners).includes(account.id) &&
        !keep.includes(account.id) &&
        !shutOut.includes(account.id)
      )
        problems.push(
          `${report.journal === "lost" ? "Without the journal" : "From a snapshot"} nobody can tell whether ${account.handle} (${account.id}) was shut out since: use --keep or --shut-out`,
        );
  return problems;
}

/** Every database here is asked who it is. "Gone" means none of them is the
 * original, not that one name is free. */
async function assertOriginalIsGone(
  shared: SharedSettings,
  home: string,
  backup: AdmissionFence,
) {
  const record = await readRecord(home);
  const open = (await pathExists(join(shared.gateRoot, "fence.json")))
    ? await new SharedAdmissionGate(shared.gateRoot).current()
    : undefined;
  const last = open ?? record?.identity;
  const admin = await connectOperator(shared, "postgres");
  try {
    const { rows } = await admin.query<{
      name: string;
      oid: string;
      connects: boolean;
      system: string;
    }>(
      `SELECT d.datname::text AS name,d.oid::text AS oid,d.datallowconn AS connects,c.system_identifier::text AS system
       FROM pg_database d CROSS JOIN pg_control_system() c WHERE NOT d.datistemplate ORDER BY 1`,
    );
    for (const { name, oid, connects, system } of rows) {
      const still = (why: string) =>
        new Error(
          `Nothing was stopped or changed. ${why} If it is damaged, keep its PostgreSQL folder and start a new, empty server beside it.`,
        );
      if (
        [last?.database, record?.identity.database].some(
          (d) => d?.systemIdentifier === system && d.databaseOid === oid,
        )
      )
        throw still(
          `The database this Mac last opened, ${name}, is still here. Use \`restore\`.`,
        );
      let db: DatabaseFenceConnection | undefined;
      let found: { deployment: string | null; epoch: string } | undefined;
      try {
        if (!connects) throw new Error();
        db = await connectOperator(shared, name);
        const { rows: table } = await db.query<{ present: boolean }>(
          "SELECT to_regclass('public.authority_enforcement_state') IS NOT NULL AS present",
        );
        if (table[0]!.present)
          found = (
            await db.query<{ deployment: string | null; epoch: string }>(
              "SELECT deployment::text,epoch::text FROM public.authority_enforcement_state",
            )
          ).rows[0];
      } catch {
        throw still(`The database ${name} cannot be read.`);
      } finally {
        db?.release();
      }
      if (
        found?.deployment &&
        found.deployment === backup.deployment &&
        // An older copy that an update or a restore left closed is expected.
        Number(found.epoch) >=
          (last?.deployment === backup.deployment ? last.epoch : backup.epoch)
      )
        throw still(
          `The database ${name} belongs to the installation this backup came from, and is not older than it.`,
        );
    }
    return rows[0]!.system;
  } finally {
    admin.release();
  }
}

async function readyServer(
  shared: SharedSettings,
  manifest: HistoricalSharedManifest,
) {
  const { memberships, database } = manifest.inventory.roleAcl;
  const operator = String(memberships[0]?.grantor);
  if (operator !== shared.operatorLogin)
    throw new Error(
      `The backup was made by the PostgreSQL superuser "${operator}". Set SHARED_OPERATOR_LOGIN to a superuser of that name.`,
    );
  const admin = await connectOperator(shared, "postgres");
  try {
    const owner = String(database[0]?.owner);
    const { rows } = await admin.query(
      "SELECT 1 FROM pg_roles WHERE rolname=$1",
      [owner],
    );
    if (!rows.length)
      throw new Error(
        `Create the PostgreSQL role "${owner}" first; it owned the database.`,
      );
    if ((await provisionSharedRoles(admin)) === "created")
      throw new Error(
        "The four VERA logins were just created on this new server. Give each the password in its private file with \\password in psql, then run this again.",
      );
  } finally {
    admin.release();
  }
  await assertPasswordsAreChecked(shared);
  // The offline login does the work, so its password has to be right as well.
  const offline = await connectMaintenance(shared, "postgres").catch(() => {
    throw new Error(
      "PostgreSQL refused maintenance.password for vera_authority_maintenance. Set it with \\password in psql.",
    );
  });
  offline.release();
}

/** Logins are off for the whole server before a copy exists, and after a failure. */
export async function disableLogins(shared: SharedSettings) {
  const admin = await connectOperator(shared, "postgres");
  try {
    const { rows } = await admin.query<{ name: string }>(
      "SELECT rolname::text AS name FROM pg_roles WHERE rolname=ANY($1::text[]) AND rolcanlogin",
      [[...fencedRoles]],
    );
    for (const { name } of rows)
      await admin.query(`ALTER ROLE "${name}" NOLOGIN`);
    for (let tries = 0; ; tries++) {
      const { rows: left } = await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=ANY($1::text[])",
        [[...fencedRoles]],
      );
      if (!left.length) return;
      if (tries > 20) throw refuse();
      await sleep(250);
    }
  } finally {
    admin.release();
  }
}

/** Both were made by this operation, under names only it uses. */
async function dropCopy(shared: SharedSettings, operation: string) {
  const admin = await connectOperator(shared, "postgres");
  try {
    await admin.query(
      `DROP DATABASE IF EXISTS "${candidateNameFor(operation)}" WITH (FORCE)`,
    );
  } finally {
    admin.release();
  }
  await rm(candidateRootFor(shared, operation), {
    recursive: true,
    force: true,
  });
}

async function readCopy(db: DatabaseFenceConnection) {
  const { rows: projects } = await db.query<LostProject>(
    `SELECT p.id::text AS id,p.name,p.kind::text AS kind,p.state,
       (SELECT m.user_id::text FROM public.project_members m WHERE m.project_id=p.id AND m.role='owner') AS owner,
       (SELECT count(*)::int FROM public.project_members m WHERE m.project_id=p.id) AS members
     FROM public.projects p ORDER BY p.name,p.id`,
  );
  const { rows: accounts } = await db.query<LostAccount>(
    `SELECT id::text AS id,handle,display_name AS name,admission_disabled AS disabled FROM public.users ORDER BY handle`,
  );
  return { projects, accounts };
}

/** Without the journal nothing here knows which numbers were given out since the
 * backup, perhaps by an earlier restore of the same file. So start at a random
 * place in the next 500 million: an installation gives out a few thousand, so
 * meeting an earlier one again is not a practical risk. The column and JavaScript
 * hold these exactly, with room for several such restores. */
export const floorWithoutJournal = (ceiling: number) =>
  ceiling + randomInt(10_000_000, 500_000_000);

/** In one transaction, on a copy no service can reach: everybody out, every old
 * number retired, then exactly the named Owners in. */
async function applyLostAuthority(input: {
  shared: SharedSettings;
  database: SharedDatabaseIdentity;
  from: string;
  deployment: string;
  /** Undefined when the journal is lost. */
  journalCeiling: number | undefined;
  /** From a snapshot: the old installation may have gone on after it. */
  mayBeOld: boolean;
  later: readonly LaterChange[];
  choices: LostChoices;
}): Promise<number> {
  const { shared, database, later, choices } = input;
  const owners = Object.entries(choices.owners).filter(
    ([, user]) => user !== "nobody",
  );
  return withMaintenance(
    () => connectMaintenance(shared, database.databaseName),
    database,
    async (db, as) => {
      await as("vera_authority_state_owner");
      const { rows } = await db.query<{
        ceiling: number;
        deployment: string | null;
        pending: number;
      }>(
        `SELECT c.ceiling,e.deployment::text,(SELECT count(*)::int FROM public.authority_journal_permits WHERE state='pending') AS pending
         FROM public.authoring_membership_clock c CROSS JOIN public.authority_enforcement_state e`,
      );
      const before = rows[0];
      if (
        rows.length !== 1 ||
        before?.deployment !== input.from ||
        before.pending !== 0
      )
        throw refuse();
      const known = Math.max(before.ceiling, input.journalCeiling ?? 0);
      const unsure = input.journalCeiling === undefined || input.mayBeOld;
      const floor = unsure ? floorWithoutJournal(known) : known;
      const ceiling = floor + generationBlock;
      if (ceiling > maxGeneration) throw refuse();
      await db.query(
        "UPDATE public.authority_enforcement_state SET enabled=false WHERE singleton",
      );
      await db.query(
        "UPDATE public.authoring_membership_clock SET generation=$1,ceiling=$2 WHERE singleton",
        [floor, ceiling],
      );
      // They belong to the old journal, and their transaction numbers to the old
      // server. Left here they would make every later backup refuse.
      await db.query("DELETE FROM public.authority_journal_receipts");
      await db.query("DELETE FROM public.authority_journal_permits");
      await as("vera_catalog_owner");
      const shut = new Map(choices.shutOut.map((user) => [user, 0]));
      const removed: { project: string; user: string; generation: number }[] =
        [];
      for (const { action, generation } of later.flatMap((c) => c.actions))
        if ("project" in action)
          removed.push({
            project: action.project,
            user: action.user,
            generation,
          });
        else shut.set(action.user, generation);
      for (const [user, generation] of shut)
        await disableAccount(db, user, generation);
      await db.query("DELETE FROM public.project_members");
      for (const [project, user] of owners)
        await db.query(
          "INSERT INTO public.project_members(project_id,user_id,role,version) VALUES($1,$2,'owner',1)",
          [project, user],
        );
      await blockRemovedFromJoining(db, removed, unsure);
      await db.query(
        "UPDATE public.project_invitations SET state='revoked',version=version+1,updated_at=now() WHERE state='pending'",
      );
      await db.query(
        "UPDATE public.projects SET visibility='invitation_only',version=version+1,updated_at=now() WHERE visibility='open_to_join'",
      );
      await db.query("DELETE FROM public.chrome_capture_connections");
      const deleted = [...deletedSince(later)]
        .filter(([, { confirmed }]) => confirmed)
        .map(([project]) => project);
      for (const project of deleted) await closeProject(db, project);
      const { rows: checks } = await db.query<{ safe: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM public.project_members m JOIN public.users u ON u.id=m.user_id
             WHERE m.version<=$1 OR m.role<>'owner' OR u.admission_disabled)
           AND (SELECT count(*) FROM public.project_members)=$2
           AND NOT EXISTS (SELECT 1 FROM public.users WHERE id=ANY($3::uuid[]) AND NOT admission_disabled)
           AND NOT EXISTS (SELECT 1 FROM public.project_invitations WHERE state='pending')
           AND NOT EXISTS (SELECT 1 FROM public.chrome_capture_connections)
           AND NOT EXISTS (SELECT 1 FROM public.projects WHERE visibility='open_to_join')
           AND NOT EXISTS (SELECT 1 FROM public.projects WHERE id=ANY($4::uuid[]) AND state<>'closed')
           AND NOT EXISTS (SELECT 1 FROM public.project_members m JOIN public.projects p ON p.id=m.project_id
             WHERE p.state='closed') AS safe`,
        [floor, owners.length, [...shut.keys()], deleted],
      );
      if (checks[0]?.safe !== true) throw refuse();
      await as("vera_authority_state_owner");
      await db.query(
        "UPDATE public.authority_enforcement_state SET enabled=true,deployment=$1,epoch=1 WHERE singleton",
        [input.deployment],
      );
      return ceiling;
    },
  );
}

const asideName = (path: string, operation: string, word = "replaced") =>
  `${path}.${word}-${operation}`;
const replacedPaths = (ctx: SharedHostContext) => [
  ctx.shared.gateRoot,
  join(ctx.settings.home, "state", "shared-release.json"),
  join(ctx.settings.home, "state", "shared-backups.json"),
];
async function setAside(ctx: SharedHostContext, operation: string) {
  for (const path of replacedPaths(ctx))
    if (await pathExists(path)) await rename(path, asideName(path, operation));
  await mkdir(ctx.shared.gateRoot, { mode: 0o700 });
  await syncDirectory(dirname(ctx.shared.gateRoot));
  await syncDirectory(join(ctx.settings.home, "state"));
}
async function putBack(ctx: SharedHostContext, operation: string) {
  for (const path of replacedPaths(ctx)) {
    const aside = asideName(path, operation);
    if (!(await pathExists(aside))) continue;
    // An empty gate folder holds nothing worth keeping, also on a second try.
    if (
      path === ctx.shared.gateRoot &&
      (await pathExists(path)) &&
      !(await readdir(path)).length
    )
      await rmdir(path);
    if (await pathExists(path))
      await rename(path, asideName(path, operation, "abandoned"));
    await rename(aside, path);
  }
}

export const journalEntries = async (folder: string) =>
  (await readdir(folder)).filter(
    (name) => !name.startsWith("abandoned-") && name !== ".DS_Store",
  );

/** Nothing opened, so nothing may remain: the logins, the copy, the new gate and
 * the new journal go, and what was set aside comes back. Repeatable. */
async function undo(ctx: SharedHostContext, operation: SharedOperation) {
  const { shared } = ctx;
  const { home } = ctx.settings;
  const own = operation.operation;
  await disableLogins(shared);
  await dropCopy(shared, own);
  // Only a confirmed run has `to`, and it began by proving both folders empty.
  if (operation.to)
    for (const folder of [shared.journalPrimary, shared.journalSecond]) {
      const names = await journalEntries(folder);
      await moveAside(folder, join(folder, "abandoned-" + own), names);
    }
  await putBack(ctx, own);
  await rm(join(home, "staging", "historical-" + own), {
    recursive: true,
    force: true,
  });
  await clearOperation(home);
  const earlier = asideName(operationPath(home), own);
  if (await pathExists(earlier)) await rename(earlier, operationPath(home));
}

/** The gate is open for the copy. Write it down, then start. Repeatable. */
async function finish(
  ctx: SharedHostContext,
  operation: SharedOperation,
  fence: AdmissionFence,
): Promise<string[]> {
  const { home } = ctx.settings;
  const { to } = operation;
  if (!to?.objects || !to.pictures) throw refuse();
  const record: SharedRecord = {
    format: 1,
    identity: {
      deployment: fence.deployment,
      database: fence.database,
      epoch: fence.epoch,
    },
    operation: fence.operation,
    openedAt: new Date().toISOString(),
    releases: to.releases,
    roots: to.roots,
    approved: to.approved,
    objects: to.objects,
    pictures: to.pictures,
  };
  await rm(pendingReleasePath(to.roots.research), { force: true });
  await writeRecord(home, record);
  await ctx.writePlists(record);
  if (operation.oldJournal)
    await markJournalReplaced(operation.oldJournal, fence.deployment).catch(
      () =>
        ctx.log(
          `Could not mark ${operation.oldJournal} as replaced. Never use that journal for a restore again.`,
        ),
    );
  await rm(join(home, "staging", "historical-" + operation.operation), {
    recursive: true,
    force: true,
  });
  // Its follows.json says that the old installation's snapshots are used up, and
  // on a new Mac no broker may run yet. Before the services: only one may publish.
  const copied = await journalOf(ctx.shared, fence.deployment).publishOnce();
  const problems = await startServices(ctx, record);
  if (!copied)
    problems.push(
      "The new journal was NOT copied to the backup folder yet, so the old journal snapshots there still look usable. Never restore from them again. Start the services (`npm run pilot -- install --load`), and check with `status` that the journal copy is uploaded",
    );
  await followRecord(ctx, record);
  // A new Mac has neither consent nor schedules, and silence would look like
  // success with both services stopped and no backup tonight.
  const { kind, intent } = await readAccessIntent(home);
  if (!intent.api)
    problems.push(
      kind === "known"
        ? "Research is saved as stopped, so nothing was started. Run `npm run pilot -- start`"
        : "Nothing was started: this Mac has no saved consent yet. Run `npm run pilot -- install --load`",
    );
  for (const job of ["backup", "drill"] as const)
    if (!(await ctx.launchd.loaded(job)))
      problems.push(
        `The ${job} schedule is not loaded. Run \`npm run pilot -- install --load\``,
      );
  await clearOperation(home);
  if (intent.tunnel) await enableAccessJob(ctx.launchd, "tunnel");
  return problems;
}

/** For `shared-recover`: all of it, or none of it. */
export async function recoverRebuild(
  ctx: SharedHostContext,
  operation: SharedOperation,
): Promise<{ problems: string[] }> {
  const gate = new SharedAdmissionGate(ctx.shared.gateRoot);
  const fence = (await pathExists(ctx.shared.gateRoot))
    ? await gate.current()
    : undefined;
  if (
    fence?.mode === "open" &&
    fence.operation === operation.operation &&
    fence.database.databaseName === candidateNameFor(operation.operation)
  )
    return { problems: await finish(ctx, operation, fence) };
  await undo(ctx, operation);
  ctx.log(
    "The restore had not opened anything, and all of it was taken back. Run `restore-lost` again.",
  );
  return { problems: [] };
}

/**
 * Look at a backup, or restore it, when the original database is gone.
 * Both prove that the file restores; only a confirmed run opens the copy.
 */
export async function restoreLost(
  ctx: SharedHostContext,
  input: LostInput,
): Promise<{ report: LostReport; opened: boolean; problems: string[] }> {
  const { shared } = ctx;
  const { home } = ctx.settings;
  const confirmed = input.confirm !== undefined;
  const stale = await readOperation(home);
  if (
    stale &&
    (stale.kind === "rebuild" ||
      // Set aside, a half-made first opening could never be taken back.
      (stale.kind === "activate" && !(await readRecord(home))) ||
      ownedByUs(stale) ||
      (await ownerStillRunning(stale.owner)))
  )
    await assertNoSharedOperation(home);
  if (confirmed && !input.oldHostStopped)
    throw new Error(
      "If the old Mac or its disk can still start, it would go on letting people in, removed people included. Switch it off, replace the tunnel's credential, then add --old-host-stopped.",
    );

  const own = randomUUID();
  await ensurePrivateDir(join(home, "staging"));
  const staging = join(home, "staging", "historical-" + own);
  await mkdir(staging, { mode: 0o700 });
  let operation: SharedOperation | undefined;
  try {
    // A private copy: iCloud may replace the file between the check and the use.
    const encrypted = join(staging, "backup.verabk");
    await copyFile(input.file, encrypted);
    await chmod(encrypted, 0o600);
    const fileDigest = await hashFile(encrypted);
    const archive = join(staging, "archive.tar");
    await decryptFile(
      encrypted,
      await readKeyFile(ctx.settings.keyFile),
      archive,
    );
    const { root, manifest, manifestDigest, signed } =
      await unpackSharedArchive(archive, staging);
    await verifySharedArchiveFiles(root, manifest);
    if (manifest.fence.mode !== "closed") throw refuse();

    const evidence = await readEvidence(
      input,
      shared.journalSecond,
      manifest,
      manifestDigest,
      signed,
      { keyFile: ctx.settings.keyFile, into: join(staging, "journal") },
    );
    const { surviving, snapshot, later, newerBackups, otherBackups, others } =
      evidence;
    const system = await assertOriginalIsGone(shared, home, manifest.fence);
    await readyServer(shared, manifest);
    const to = confirmed
      ? await prepareTarget(ctx, input, manifest, own)
      : undefined;

    if (stale)
      await rename(operationPath(home), asideName(operationPath(home), own));
    operation = await beginOperation(home, {
      operation: own,
      kind: "rebuild",
      ...(to && { to }),
      ...(confirmed &&
        isAbsolute(input.journal) && { oldJournal: input.journal }),
    });
    await disableAccessJob(ctx.launchd, "tunnel");
    await stopServices(ctx);
    await assertNobodyHoldsLeases(ctx);
    await disableLogins(shared);

    const { database, connect } = await restoreCopy(ctx, own, root, manifest);
    const copy = await connect();
    let report: LostReport;
    try {
      const facts = await readCopy(copy);
      const known = new Set(facts.accounts.map((a) => a.id));
      const base = {
        ...facts,
        releases: manifest.releases,
        takenAt: (manifest.takenAt as string | undefined) ?? null,
        newerBackups,
        otherBackups,
        journal: surviving
          ? {
              changedAt: surviving.changedAt.toISOString(),
              later,
              ...(snapshot && { snapshot }),
            }
          : ("lost" as const),
        unknownAccounts: leftOut(
          later.flatMap(({ actions }) => actions.map(({ action }) => action)),
        ).filter((user) => !known.has(user)),
      };
      report = {
        ...base,
        // Not just the file's own hash: it cannot be known without looking.
        fingerprint: createHash("sha256")
          .update(
            JSON.stringify([
              fileDigest,
              base,
              surviving?.latest.head ?? "lost",
              system,
              shared.pgPort,
            ]),
          )
          .digest("hex")
          .slice(0, 16),
      };
      if (!confirmed) {
        await undo(ctx, operation);
        operation = undefined;
        return { report, opened: false, problems: [] };
      }
      if (input.confirm !== report.fingerprint)
        throw new Error(
          "That fingerprint does not match this backup, journal and server as they are now. Look again without --confirm.",
        );
      const wrong = lostChoiceProblems(report, input);
      if (wrong.length) throw new SharedRefusal(wrong, "Nothing was restored:");
    } finally {
      copy.release();
    }

    const deployment = randomUUID();
    const ceiling = await applyLostAuthority({
      shared,
      database,
      from: manifest.fence.deployment,
      deployment,
      journalCeiling: surviving?.latest.ceiling,
      mayBeOld: snapshot !== undefined,
      later,
      choices: input,
    });
    // Newer than this copy, and "everyone signs in again" must be true.
    await rm(signInsPath(home), { force: true });
    await setAside(ctx, own);
    const paths = journalPathsOf(shared, deployment);
    await initializeAuthorityJournal(paths, input.journalKey, ceiling);
    await writeState(join(shared.journalSecond, followsNote), {
      replaces: manifest.fence.deployment,
      backups: others,
    } satisfies Follows);
    const fence = await openCopy(ctx, own, database, connect, to!.approved, {
      journal: new AuthorityJournal(paths),
      deployment,
      evidence: { report, choices: { ...input.owners }, fileDigest },
    });
    const opened = operation;
    operation = undefined; // From here only `finish` may touch it.
    return { report, opened: true, problems: await finish(ctx, opened, fence) };
  } catch (error) {
    if (operation)
      await recoverRebuild(ctx, operation).catch((reason: unknown) => {
        throw new AggregateError(
          [error, reason],
          `${error instanceof Error ? error.message : String(error)} Taking it back also failed. Nothing is open. Run \`npm run pilot -- shared-recover\`.`,
        );
      });
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** What the journal and the backup folder can still say. */
async function readEvidence(
  input: LostInput,
  configured: string,
  manifest: HistoricalSharedManifest,
  manifestDigest: string,
  signed: Parameters<SurvivingJournal["verifyBaseline"]>[0],
  { keyFile, into }: { keyFile: string; into: string },
) {
  const own = manifest.fence.operation;
  const folder = dirname(input.file);
  const others = (await readdir(folder)).flatMap(
    (name) => backupFile.exec(name)?.[1] ?? [],
  );
  if (!isAbsolute(input.journal) && (await pathExists(join(configured, "key"))))
    throw new Error(
      `${configured} still holds a journal. Use --journal ${configured}.`,
    );
  if (input.journal === "lost") {
    // File dates change when a file is copied, so they cannot say which is newer.
    const otherBackups = others
      .map((id) => `vera-shared-${id}.verabk`)
      .filter((name) => name !== basename(input.file));
    return {
      surviving: undefined,
      snapshot: undefined,
      later: [],
      newerBackups: [],
      otherBackups,
      others,
    };
  }
  const snapshot =
    input.journal === "snapshot"
      ? await openSnapshot(folder, keyFile, manifest.fence.deployment, into)
      : undefined;
  const journal = snapshot ? await realpath(into) : input.journal;
  const surviving = await readSurvivingJournal(journal);
  const stage = await surviving.stage(own);
  if (stage?.stage !== "verified" || stage.manifestDigest !== manifestDigest)
    throw new Error(
      snapshot
        ? `The newest journal snapshot, ${snapshot.file}, does not vouch for this backup: it is older. Let iCloud finish downloading. If nothing newer comes, restore this backup with --journal-lost: that snapshot knows nothing this backup does not.`
        : "This journal does not vouch for this backup.",
    );
  surviving.verifyBaseline(signed, manifestDigest);
  const follows = await readState<Follows>(join(journal, followsNote));
  const newerBackups = [];
  for (const id of others) {
    if (follows?.backups.includes(id)) continue;
    const seen = await surviving.stage(id);
    // Every shared backup is written down here first. An older copy of the
    // folder verifies perfectly, and would miss later removals.
    if (!seen)
      throw new Error(
        `The backup folder holds vera-shared-${id}.verabk, which this journal has never seen. The journal is an old copy, or belongs to another installation.`,
      );
    if (isNewerStage(seen, stage))
      newerBackups.push(`vera-shared-${id}.verabk`);
  }
  return {
    surviving,
    snapshot,
    later: changesSince(manifest.checkpoint, surviving.latest),
    newerBackups,
    otherBackups: [],
    others,
  };
}

/** Closing for a backup ends an epoch; the hourly ones are all taken within the
 * next, and say when (#1239). */
export const isNewerStage = (
  other: Pick<MaintenanceStage, "fence" | "takenAt">,
  own: Pick<MaintenanceStage, "fence" | "takenAt">,
) =>
  other.fence.epoch !== own.fence.epoch
    ? other.fence.epoch > own.fence.epoch
    : (other.takenAt ?? "") > (own.takenAt ?? "");

/** Everything a confirmed run needs, before anything is stopped. */
async function prepareTarget(
  ctx: SharedHostContext,
  input: LostInput,
  manifest: HistoricalSharedManifest,
  own: string,
): Promise<NonNullable<SharedOperation["to"]>> {
  const { shared } = ctx;
  for (const folder of [shared.journalPrimary, shared.journalSecond])
    if ((await journalEntries(folder)).length)
      throw new Error(
        `${folder} is not empty. Point SHARED_JOURNAL_PRIMARY and SHARED_JOURNAL_SECOND at two new, empty folders, and leave the old ones as they are.`,
      );
  if (shared.journalSnapshot) await assertSnapshotReady(shared.journalSnapshot);
  else if (input.journal === "snapshot")
    throw new Error(
      "Set SHARED_JOURNAL_SAME_DISK=on in shared.env first, also with two disks. Otherwise nothing in iCloud Drive would say that this snapshot was used.",
    );
  const staged = await input.releasesFor(manifest.releases);
  const pair = {
    releases: manifest.releases,
    roots: { research: staged.research.root, authoring: staged.authoring.root },
  };
  const mismatch = await versionProblems(pair);
  if (mismatch.length)
    throw new SharedRefusal(mismatch, "Nothing was restored:");
  const files = candidateRootFor(shared, own);
  return {
    ...pair,
    // From the backup itself: whoever holds its key could have changed them,
    // and could already read everything in it.
    approved: sharedReleaseDigests(manifest.inventory),
    candidateName: candidateNameFor(own),
    objects: join(files, "objects"),
    pictures: join(files, "pictures"),
  };
}

/** The exact backup in a new, closed database, compared row for row. */
async function restoreCopy(
  ctx: SharedHostContext,
  own: string,
  root: string,
  manifest: HistoricalSharedManifest,
) {
  const { shared } = ctx;
  const name = candidateNameFor(own);
  const connect = () => connectOperator(shared, name);
  const admin = await connectOperator(shared, "postgres");
  let database: SharedDatabaseIdentity;
  try {
    await createSharedCandidateDatabase(
      admin,
      name,
      manifest.inventory.roleAcl,
      connect,
    );
    const { rows } = await admin.query<SharedDatabaseIdentity>(
      `SELECT c.system_identifier::text AS "systemIdentifier",d.datname::text AS "databaseName",d.oid::text AS "databaseOid"
       FROM pg_database d CROSS JOIN pg_control_system() c WHERE d.datname=$1`,
      [name],
    );
    database = rows[0]!;
  } finally {
    admin.release();
  }
  // Before any row goes in: rows compare equal in another encoding, yet text
  // would then sort, match and measure differently.
  const empty = await connect();
  try {
    const locale = await readDatabaseLocale(empty);
    const recorded = manifest.locale as typeof locale | undefined;
    if (
      locale.encoding !== "UTF8" ||
      (recorded && sharedDigest(recorded) !== sharedDigest(locale))
    )
      throw new Error(
        `This server stores text as ${locale.encoding}/${locale.collate}, and the backup used ${recorded ? `${recorded.encoding}/${recorded.collate}` : "UTF8"}. Create the server with the same encoding and locale.`,
      );
  } finally {
    empty.release();
  }
  const candidate = {
    sourceRoot: root,
    manifest,
    originalFence: manifest.fence,
    candidateFence: { ...manifest.fence, database },
    operatorUrl: await sharedDatabaseUrl(shared, "operator", name),
    operatorLogin: shared.operatorLogin,
    candidateRoot: candidateRootFor(shared, own),
    approved: {
      roleAclDigest: manifest.roleAclDigest,
      schemaDigest: manifest.schemaDigest,
    },
  };
  await restoreSharedPilotCandidate(candidate);
  await verifySharedPilotCandidate(candidate);
  return { database, connect };
}

async function openCopy(
  ctx: SharedHostContext,
  own: string,
  database: SharedDatabaseIdentity,
  connect: () => Promise<DatabaseFenceConnection>,
  approved: SharedRecord["approved"],
  proof: { journal: AuthorityJournal; deployment: string; evidence: unknown },
): Promise<AdmissionFence> {
  const gate = new SharedAdmissionGate(ctx.shared.gateRoot);
  const closed = await gate.initializeClosed(
    { deployment: proof.deployment, database, epoch: 1 },
    own,
  );
  const db = await connect();
  try {
    return await gate.openVerified(closed, async (exact) => {
      await verifySharedRelease(db, approved);
      const latest = await proof.journal.verify();
      const digest = await proof.journal.recordPromotion({
        format: 1,
        fence: exact,
        database,
        checkpoint: checkpointOf(latest),
        kind: "restore",
        evidenceDigest: sharedDigest(proof.evidence),
      });
      await openSharedDatabase(db, exact, ctx.shared.operatorLogin);
      return digest;
    });
  } finally {
    db.release();
  }
}
