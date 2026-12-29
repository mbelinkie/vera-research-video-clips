import {
  ResearchProjectAccessSchema,
  type AuthenticatedActor,
  type ProjectRole,
  type ResearchProjectAccess,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";

type Query = Pick<SqlDatabase, "query">;
export type HostedProjectAuthority = { ownerSubject?: string };

function configuredAdministrator(
  actor: Pick<AuthenticatedActor, "externalSubject">,
  policy: HostedProjectAuthority | undefined,
): boolean {
  return Boolean(
    policy?.ownerSubject && actor.externalSubject === policy.ownerSubject,
  );
}

/** How a write first locks its project. Many commands lock the project again,
 * exclusively, later on. A member holds only their membership row until then.
 * The Administrator holds the project itself, so two of their changes sharing
 * it would each wait for the other to finish: they take turns instead. */
export function projectWriteLock(
  actor: Pick<AuthenticatedActor, "externalSubject">,
  policy: HostedProjectAuthority | undefined,
): "FOR NO KEY UPDATE" | "FOR KEY SHARE" {
  return configuredAdministrator(actor, policy)
    ? "FOR NO KEY UPDATE"
    : "FOR KEY SHARE";
}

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
  if (!subject || !configuredAdministrator(actor, policy)) return false;
  const result = await db.query(
    `SELECT id FROM users WHERE id=$1 AND external_subject=$2
     AND NOT admission_disabled AND NOT profile_pending${lock ? " FOR SHARE" : ""}`,
    [actor.userId, subject],
  );
  return result.rows.length === 1;
}

/** The live Administrator account, for telling a project's members about it.
 * Undefined whenever nobody has that access. Never a permission check. */
export async function readVeraAdministrator(
  db: Query,
  policy: HostedProjectAuthority | undefined,
): Promise<{ userId: string; displayName: string } | undefined> {
  if (!policy?.ownerSubject) return undefined;
  const { rows } = await db.query<{ id: string; display_name: string }>(
    `SELECT id, COALESCE(NULLIF(BTRIM(display_name), ''), 'Registered member') AS display_name
     FROM users WHERE external_subject=$1
     AND NOT admission_disabled AND NOT profile_pending`,
    [policy.ownerSubject],
  );
  return rows[0] && { userId: rows[0].id, displayName: rows[0].display_name };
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
  lockAccount = false,
): Promise<ProjectRole | undefined> {
  if (configuredAdministrator(actor, policy)) {
    // On a write, hold the project before the account, as governance does.
    const project = await db.query(
      `SELECT id FROM projects WHERE id=$1 AND state <> 'closed'${lock ? ` ${projectWriteLock(actor, policy)}` : ""}`,
      [projectId],
    );
    if (project.rows.length !== 1) return undefined;
    const administrator = await isVeraAdministrator(db, actor, policy, lock);
    return effectiveProjectRole(undefined, administrator);
  }
  const result = await db.query<{ role: ProjectRole }>(
    `SELECT m.role FROM project_members m
     JOIN users u ON u.id=m.user_id
     JOIN projects p ON p.id=m.project_id
     WHERE m.project_id=$1 AND u.id=$2 AND u.external_subject=$3
       AND NOT u.admission_disabled AND NOT u.profile_pending AND p.state <> 'closed'${lock ? (lockAccount ? " FOR SHARE OF m, u" : " FOR SHARE OF m") : ""}`,
    [projectId, actor.userId, actor.externalSubject],
  );
  return effectiveProjectRole(result.rows[0]?.role, false);
}

/** A single live database observation of the caller and project. Do not
 * fabricate membership versions for administrator visits. This read is not a
 * permission token for later writes; those must recheck under their locks. */
export async function readResearchProjectAccess(
  db: Query,
  actor: Pick<AuthenticatedActor, "userId" | "externalSubject">,
  projectId: string,
  policy: HostedProjectAuthority | undefined,
): Promise<ResearchProjectAccess | undefined> {
  const administrator = configuredAdministrator(actor, policy);
  const result = await db.query<{
    project_id: string;
    project_name: string;
    project_version: number;
    project_state: "active" | "archived";
    user_id: string;
    role: ProjectRole | null;
    member_version: number | null;
    member_created_at: Date | string | null;
    member_updated_at: Date | string | null;
    admission_epoch: number;
  }>(
    `SELECT p.id AS project_id, p.name AS project_name,
            p.version AS project_version, p.state AS project_state,
            u.id AS user_id, m.role, m.version AS member_version,
            m.created_at AS member_created_at, m.updated_at AS member_updated_at,
            COALESCE(r.last_version, 0) + 1 AS admission_epoch
     FROM projects p
     JOIN users u ON u.id=$2 AND u.external_subject=$3
       AND NOT u.admission_disabled AND NOT u.profile_pending
     LEFT JOIN project_members m ON m.project_id=p.id AND m.user_id=u.id
     LEFT JOIN revoked_project_member_versions r
       ON r.project_id=m.project_id AND r.user_id=m.user_id
     WHERE p.id=$1 AND p.state <> 'closed'
       AND ($4::boolean OR m.user_id IS NOT NULL)`,
    [projectId, actor.userId, actor.externalSubject, administrator],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const membership =
    row.role === null
      ? null
      : {
          projectId: row.project_id,
          userId: row.user_id,
          role: row.role,
          version: Number(row.member_version),
          createdAt: new Date(row.member_created_at!).toISOString(),
          updatedAt: new Date(row.member_updated_at!).toISOString(),
          admissionEpoch: Number(row.admission_epoch),
        };
  return ResearchProjectAccessSchema.parse({
    kind: administrator ? "vera-administrator" : "member",
    userId: row.user_id,
    effectiveRole: effectiveProjectRole(membership?.role, administrator),
    membership,
    project: {
      id: row.project_id,
      name: row.project_name,
      version: Number(row.project_version),
      state: row.project_state,
    },
  });
}
