import type {
  AuthenticatedActor,
  ProjectRole,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";

type Query = Pick<SqlDatabase, "query">;
export type HostedProjectAuthority = { ownerSubject?: string };

/** The account-level Administrator is not the stored `administrator` role
 * (Producer). Only server configuration and the live, registered account can
 * establish this authority. Never use this result to create a membership row. */
export async function isVeraAdministrator(
  db: Query,
  actor: Pick<AuthenticatedActor, "userId" | "externalSubject">,
  policy: HostedProjectAuthority | undefined,
  lock = false,
): Promise<boolean> {
  const subject = policy?.ownerSubject;
  if (!subject || actor.externalSubject !== subject) return false;
  const result = await db.query(
    `SELECT id FROM users WHERE id=$1 AND external_subject=$2
     AND NOT admission_disabled AND NOT profile_pending${lock ? " FOR SHARE" : ""}`,
    [actor.userId, subject],
  );
  return result.rows.length === 1;
}

/** Owner-equivalent permissions, without changing the real membership. */
export function effectiveProjectRole(
  memberRole: ProjectRole | undefined,
  veraAdministrator: boolean,
): ProjectRole | undefined {
  return veraAdministrator ? "owner" : memberRole;
}

/** The project must still exist and be open to access. Closed projects are
 * not readable even by the Administrator. Membership-only actions (personal
 * state, import source, etc.) must not call this elevated path. */
export async function readEffectiveProjectRole(
  db: Query,
  actor: Pick<AuthenticatedActor, "userId" | "externalSubject">,
  projectId: string,
  policy: HostedProjectAuthority | undefined,
  lock = false,
): Promise<ProjectRole | undefined> {
  if (await isVeraAdministrator(db, actor, policy, lock)) {
    const project = await db.query(
      "SELECT id FROM projects WHERE id=$1 AND state <> 'closed'",
      [projectId],
    );
    if (project.rows.length === 1) return effectiveProjectRole(undefined, true);
    return undefined;
  }
  const result = await db.query<{ role: ProjectRole }>(
    `SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2${lock ? " FOR SHARE" : ""}`,
    [projectId, actor.userId],
  );
  return effectiveProjectRole(result.rows[0]?.role, false);
}
