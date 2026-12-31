import { PaidServicePolicySchema } from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

import { CatalogProjectArchivedError } from "./catalog-errors.ts";

import type {
  PaidService,
  PaidServicePolicy,
  PaidServiceDecision,
  PaidServiceDenial,
  ProjectRole,
} from "@research-video/contracts";

export const DEFAULT_PAID_SERVICE_POLICIES = Object.freeze({
  transcription: "approval_required",
  translation: "approval_required",
  narration: "producers_and_editors",
} as const satisfies Record<PaidService, PaidServicePolicy>);

/** For narration, callers pass true: its provider setup belongs to Authoring. */
export function decidePaidUse(
  role: ProjectRole | null | undefined,
  policy: PaidServicePolicy,
  providerSetUp: boolean,
): PaidServiceDecision {
  if (!role || role === "viewer") return "not_for_viewers";
  if (!providerSetUp) return "not_set_up";
  if (policy === "off") return "off";
  if (policy === "approval_required") return "approval_required";
  if (role === "owner" || role === "administrator") return "allowed";
  if (
    role === "editor" &&
    (policy === "producers_and_editors" || policy === "everyone_except_viewers")
  )
    return "allowed";
  if (role === "researcher" && policy === "everyone_except_viewers")
    return "allowed";
  return "approval_required";
}

export class PaidServiceNotAllowedError extends Error {
  readonly statusCode = 403;
  readonly code = "paid_service_not_allowed";

  constructor(readonly decision: PaidServiceDenial) {
    super("This project does not allow this paid service for your role.");
    this.name = "PaidServiceNotAllowedError";
  }
}

/** Call inside a transaction. Match project governance's project-before-member
 * lock order. The project lock also serializes first saves and paid starts. */
export async function lockPaidServiceMembership(
  database: CloudDatabase,
  projectId: string,
  accountId: string,
): Promise<ProjectRole | undefined> {
  await database.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [
    projectId,
  ]);
  const membership = await database.query<{ role: ProjectRole }>(
    "SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 FOR SHARE",
    [projectId, accountId],
  );
  return membership.rows[0]?.role;
}

/** Call with the project lock held. */
export async function readPaidUseDecision(
  database: CloudDatabase,
  projectId: string,
  role: ProjectRole | undefined,
  service: PaidService,
): Promise<PaidServiceDecision> {
  // Every new paid step decides here: asking, approving, starting and running (#286).
  const project = await database.query<{ state: string }>(
    "SELECT state FROM projects WHERE id = $1",
    [projectId],
  );
  if (role && project.rows[0]?.state !== "active")
    throw new CatalogProjectArchivedError();
  const policy = await database.query(
    "SELECT policy FROM project_paid_service_policies WHERE project_id = $1 AND service = $2",
    [projectId, service],
  );
  const providers = await database.query(
    "SELECT id FROM language_service_providers WHERE service = $1 AND state = 'enabled' LIMIT 1",
    [service],
  );
  return decidePaidUse(
    role,
    policy.rows[0]
      ? PaidServicePolicySchema.parse(policy.rows[0].policy)
      : DEFAULT_PAID_SERVICE_POLICIES[service],
    service === "narration" || Boolean(providers.rows[0]),
  );
}

/** Check only project policy. The selected provider's grant remains independently required. */
export async function requirePaidServiceAllowed(
  database: CloudDatabase,
  projectId: string,
  accountId: string,
  service: PaidService,
): Promise<ProjectRole | undefined> {
  const role = await lockPaidServiceMembership(database, projectId, accountId);
  const decision = await readPaidUseDecision(
    database,
    projectId,
    role,
    service,
  );
  if (decision !== "allowed") throw new PaidServiceNotAllowedError(decision);
  return role;
}
