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
 * No unexplained additions, removals, restamps or role changes are accepted.
 * F3 closure and unproved new admissions remain fail-closed. */
export function assertCanonicalBaseline(
  baseline: CanonicalAuthority,
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
  actual: CanonicalAuthority,
) {
  planDenialReplay(snapshot, latest);
  const expected = index(baseline);
  for (const { action } of latest.records.slice(snapshot.sequence)) {
    if (action.kind === "committed" || action.kind === "aborted")
      throw refuse();
    if (action.kind !== "receipt-committed") continue;
    for (const receipt of action.proof.receipts) {
      const a = receipt.action;
      const user = expected.users.get(a.user);
      if (!user) throw refuse();
      if ("project" in a) {
        const key = pair(a);
        const prior = expected.members.get(key);
        if (
          !prior ||
          prior.role !== a.priorRole ||
          prior.version !== a.generation ||
          receipt.generation === null ||
          !stamp(receipt.generation) ||
          receipt.generation <= prior.version
        )
          throw refuse();
        if (a.kind === "member-remove") {
          expected.members.delete(key);
          expected.tombstones.set(key, {
            project: a.project,
            user: a.user,
            version: receipt.generation,
          });
        } else {
          expected.members.set(key, {
            ...prior,
            role: a.nextRole,
            version: receipt.generation,
          });
        }
      } else {
        if (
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
  if (!isDeepStrictEqual(expected, observed)) throw refuse();
}
