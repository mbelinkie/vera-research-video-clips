// TL#1256. Complete canonical authority projection, not a general data digest.
// Unexpected changes (including unproved new grants) are deliberately refused.
import { isDeepStrictEqual } from "node:util";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import {
  planDenialReplay,
  type JournalCheckpoint,
  type VerifiedJournal,
} from "./authority-journal.ts";
import { sharedMaintenanceRefusal as refuse } from "./shared-maintenance.ts";

export type CanonicalAuthority = {
  projects: string[];
  users: { user: string; disabled: boolean; generation: string }[];
  members: { project: string; user: string; role: string; version: number }[];
  tombstones: { project: string; user: string; version: number }[];
};

const pair = (r: { project: string; user: string }) => r.project + ":" + r.user;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const stamp = (n: number) => Number.isInteger(n) && n > 0 && n <= 2147483647;
function indexed<T>(items: T[], key: (item: T) => string) {
  const map = new Map(items.map((item) => [key(item), item]));
  if (map.size !== items.length) throw refuse();
  return map;
}

function index(state: CanonicalAuthority) {
  const projects = indexed(state.projects, (p) => p);
  const users = indexed(state.users, (u) => u.user);
  const members = indexed(state.members, pair);
  const tombstones = indexed(state.tombstones, pair);
  if (
    [...projects.keys(), ...users.keys()].some((id) => !uuid.test(id)) ||
    state.users.some(
      (u) =>
        typeof u.disabled !== "boolean" ||
        !/^(0|[1-9][0-9]*)$/u.test(u.generation),
    ) ||
    [...state.members, ...state.tombstones].some(
      (m) =>
        !projects.has(m.project) || !users.has(m.user) || !stamp(m.version),
    ) ||
    state.members.some(
      (m) =>
        !["owner", "administrator", "editor", "researcher", "viewer"].includes(
          m.role,
        ) || (tombstones.get(pair(m))?.version ?? 0) >= m.version,
    )
  )
    throw refuse();
  return { projects, users, members, tombstones };
}

/** Must run on the already independently attested catalog-owner transaction,
 * with the database and both services fenced. Excludes PII and unrelated fields. */
export async function readCanonicalAuthority(
  db: DatabaseFenceConnection,
): Promise<CanonicalAuthority> {
  const { rows: projects } = await db.query<{ id: string }>(
    "SELECT id::text FROM public.projects ORDER BY id",
  );
  const { rows: users } = await db.query<CanonicalAuthority["users"][number]>(
    'SELECT id::text AS "user",admission_disabled AS disabled,admission_generation::text AS generation FROM public.users ORDER BY id',
  );
  const { rows: members } = await db.query<
    CanonicalAuthority["members"][number]
  >(
    'SELECT project_id::text AS project,user_id::text AS "user",role,version FROM public.project_members ORDER BY project_id,user_id',
  );
  const { rows: tombstones } = await db.query<
    CanonicalAuthority["tombstones"][number]
  >(
    'SELECT project_id::text AS project,user_id::text AS "user",last_version AS version FROM public.revoked_project_member_versions ORDER BY project_id,user_id',
  );
  const result = {
    projects: projects.map((p) => p.id),
    users,
    members,
    tombstones,
  };
  index(result);
  return result;
}

/** Apply only exact anchored committed receipts to the entire old projection.
 * No unexplained removal, restamp, role change or tombstone is accepted.
 * A permanent closure is the journaled removal of every member. People keep joining between backups and
 * only removals are journaled, so a newer admission is recognised by its
 * number: the catalog's clock can only have issued it after this projection. */
export function assertCanonicalBaseline(
  baseline: CanonicalAuthority,
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
  actual: CanonicalAuthority,
) {
  planDenialReplay(snapshot, latest);
  const expected = index(baseline);
  const issued = Math.max(
    0,
    ...baseline.members.map((m) => m.version),
    ...baseline.tombstones.map((t) => t.version),
  );
  const joined = new Set<string>();
  for (const { action } of latest.records.slice(snapshot.sequence)) {
    if (action.kind === "committed" || action.kind === "aborted")
      throw refuse();
    if (action.kind !== "receipt-committed") continue;
    for (const receipt of action.proof.receipts) {
      const a = receipt.action;
      const user = expected.users.get(a.user);
      // Someone who joined after the projection and has since been changed.
      const newcomer = "project" in a && !expected.members.has(pair(a));
      // Someone who signed up since has no account in the projection either,
      // however often their membership has changed (#944).
      if (!user && !("project" in a)) {
        if (a.priorDisabled) throw refuse();
        if (a.kind === "user-disable" && receipt.generation !== null)
          expected.users.set(a.user, {
            user: a.user,
            disabled: true,
            generation: String(receipt.generation),
          });
        continue;
      }
      if ("project" in a) {
        const key = pair(a);
        if (newcomer && a.generation <= issued) throw refuse();
        const prior =
          expected.members.get(key) ??
          ({
            project: a.project,
            user: a.user,
            role: a.priorRole,
            version: a.generation,
          } satisfies CanonicalAuthority["members"][number]);
        if (
          (expected.tombstones.get(key)?.version ?? 0) >= prior.version ||
          prior.role !== a.priorRole ||
          prior.version !== a.generation ||
          receipt.generation === null ||
          !stamp(receipt.generation) ||
          receipt.generation <= prior.version
        )
          throw refuse();
        if (a.kind === "member-remove") {
          // A project made and then closed since has no member left to show it
          // was real; its owner's journaled removal does (#286).
          if (newcomer && a.priorRole === "owner") joined.add(a.project);
          expected.members.delete(key);
          expected.tombstones.set(key, {
            project: a.project,
            user: a.user,
            version: receipt.generation,
          });
        } else {
          // Handed over since it was made, so no untouched member row shows
          // that this project is new (#944).
          if (newcomer) joined.add(a.project);
          expected.members.set(key, {
            ...prior,
            role: a.nextRole,
            version: receipt.generation,
          });
        }
      } else {
        if (
          !user ||
          user.disabled !== a.priorDisabled ||
          user.generation !== String(a.generation)
        )
          throw refuse();
        if (a.kind === "user-delete") {
          if (
            receipt.generation !== null ||
            [...expected.members.values()].some((m) => m.user === a.user)
          )
            throw refuse();
          expected.users.delete(a.user);
          for (const [key, row] of expected.tombstones)
            if (row.user === a.user) expected.tombstones.delete(key);
        } else {
          if (receipt.generation === null || receipt.generation <= a.generation)
            throw refuse();
          expected.users.set(a.user, {
            ...user,
            disabled: true,
            generation: String(receipt.generation),
          });
        }
      }
    }
  }
  const observed = index(actual);
  for (const [key, member] of observed.members) {
    if (expected.members.has(key)) continue;
    if (member.version <= issued) throw refuse();
    joined.add(member.project);
    expected.members.set(key, member);
  }
  for (const id of observed.users.keys())
    if (!expected.users.has(id) && !baseline.users.some((u) => u.user === id))
      expected.users.set(id, observed.users.get(id)!);
  // A new project arrives with its first member; one without is a contradiction.
  for (const id of observed.projects.keys())
    if (!expected.projects.has(id) && joined.has(id))
      expected.projects.set(id, id);
  const sorted = (state: ReturnType<typeof index>) =>
    Object.values(state).map((map) =>
      [...(map as Map<string, unknown>)].sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  if (!isDeepStrictEqual(sorted(expected), sorted(observed))) throw refuse();
}
