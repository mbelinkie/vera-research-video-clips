import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AuthorizationError,
  requireProjectDecision,
} from "@research-video/auth";
import {
  ChangeEnrollmentPolicySchema,
  DiscordIdentityObservationSchema,
  EnrollmentInvitationSchema,
  EnrollmentInviteCommandSchema,
  EnrollmentPolicyProjectionSchema,
  EnrollmentTokenSchema,
  MemberEmailSchema,
  ProjectRoleSchema,
  type AuthenticatedActor,
  type DiscordIdentityObservation,
  type EnrollmentInvitation,
  type EnrollmentInvitationState,
  type EnrollmentPolicy,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

export const enrollmentLifetimeMs = 7 * 24 * 60 * 60 * 1000;
export const newEnrollmentSecret = () => randomBytes(32).toString("base64url");
export const enrollmentDigest = (token: string) =>
  createHash("sha256").update(EnrollmentTokenSchema.parse(token)).digest("hex");

export const enrollmentConflict = (message: string) =>
  Object.assign(new Error(message), {
    statusCode: 409,
    code: "enrollment_conflict",
  });
export const unavailableEnrollment = () =>
  Object.assign(
    new Error("Ask the person who sent the invitation for a new one."),
    {
      statusCode: 410,
      code: "enrollment_unavailable",
    },
  );

export const wrongDiscordEnrollment = () =>
  Object.assign(
    new Error("This invitation is for a different Discord account."),
    {
      statusCode: 403,
      code: "enrollment_wrong_discord_account",
    },
  );

export function invitationUsable(
  invitation: { state: EnrollmentInvitationState; expiresAt: string },
  now: Date,
) {
  return (
    (invitation.state === "awaiting_approval" ||
      invitation.state === "approved") &&
    Date.parse(invitation.expiresAt) > now.getTime()
  );
}

export function discordTargetMatch(
  target: { username: string; subject: string | null },
  observation: DiscordIdentityObservation,
) {
  return target.subject === null
    ? target.username === observation.username
    : target.subject === observation.subject;
}

export function approvedAtCreation(
  isAccountOwner: boolean,
  policy: EnrollmentPolicy,
) {
  return isAccountOwner || policy === "producer";
}

export async function requireEnrollmentOwner(
  db: CloudDatabase,
  ownerSubject: string | undefined,
  actor: AuthenticatedActor,
) {
  if (!ownerSubject || actor.externalSubject !== ownerSubject)
    throw new AuthorizationError(
      "Only the VERA account owner can manage enrollment.",
    );
  const owner = await db.query(
    `SELECT id FROM users WHERE id=$1 AND external_subject=$2
       AND NOT admission_disabled AND NOT profile_pending FOR SHARE`,
    [actor.userId, actor.externalSubject],
  );
  if (!owner.rows.length)
    throw new AuthorizationError(
      "Only the VERA account owner can manage enrollment.",
    );
}

type InvitationRow = {
  id: string;
  project_id: string;
  inviter_user_id: string;
  target_kind: "email" | "discord";
  target: string;
  role: EnrollmentInvitation["role"];
  state: EnrollmentInvitationState;
  version: number;
  idempotency_key: string;
  token_hash: string | null;
  discord_subject: string | null;
  proof_at: Date | string | null;
  created_at: Date | string;
  expires_at: Date | string;
  consumed_user_id: string | null;
};

function view(row: InvitationRow): EnrollmentInvitation {
  return EnrollmentInvitationSchema.parse({
    id: row.id,
    projectId: row.project_id,
    inviterUserId: row.inviter_user_id,
    target:
      row.target_kind === "email"
        ? { kind: "email", email: row.target }
        : { kind: "discord", username: row.target },
    role: row.role,
    state: row.state,
    version: row.version,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  });
}

/** Private mail queue: the owner recipient is resolved by the private sender,
 * never from a Discord claimant. The legacy registration sender cannot see
 * these rows, and there is no bearer secret in a durable intent. */
export const EnrollmentMailIntentSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("owner_alert"),
    source: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("invitation"), id: z.uuid() }),
      z.strictObject({ kind: z.literal("discord_request"), id: z.uuid() }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("invitation"),
    invitationId: z.uuid(),
    email: MemberEmailSchema,
  }),
  z.strictObject({
    kind: z.literal("email_ready"),
    invitationId: z.uuid(),
    email: MemberEmailSchema,
  }),
  z.strictObject({
    kind: z.literal("member_granted"),
    actorUserId: z.uuid(),
    commandKey: z.string().min(1).max(512),
    email: MemberEmailSchema,
  }),
]);
export type EnrollmentMailIntent = z.infer<typeof EnrollmentMailIntentSchema>;

export async function queueEnrollmentMailLocked(
  db: CloudDatabase,
  input: EnrollmentMailIntent,
  now: Date,
) {
  const intent = EnrollmentMailIntentSchema.parse(input);
  const invitationId =
    intent.kind === "owner_alert"
      ? intent.source.kind === "invitation"
        ? intent.source.id
        : null
      : intent.kind === "member_granted"
        ? null
        : intent.invitationId;
  const discordRequestId =
    intent.kind === "owner_alert" && intent.source.kind === "discord_request"
      ? intent.source.id
      : null;
  if (intent.kind === "invitation" || intent.kind === "email_ready") {
    const recipient = await db.query(
      "SELECT id FROM project_enrollment_invitations WHERE id=$1 AND target_kind='email' AND target=$2 FOR SHARE",
      [intent.invitationId, intent.email],
    );
    if (!recipient.rows.length)
      throw enrollmentConflict("Invitation mail recipient changed.");
  }
  await db.query(
    `INSERT INTO project_enrollment_mail
      (id,kind,invitation_id,discord_request_id,command_actor_id,command_key,recipient_email,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [
      randomUUID(),
      intent.kind,
      invitationId,
      discordRequestId,
      intent.kind === "member_granted" ? intent.actorUserId : null,
      intent.kind === "member_granted" ? intent.commandKey : null,
      intent.kind === "owner_alert" ? null : intent.email,
      now.toISOString(),
    ],
  );
}

type EnrollmentMailRow = {
  id: string;
  kind: EnrollmentMailIntent["kind"];
  invitation_id: string | null;
  discord_request_id: string | null;
  command_actor_id: string | null;
  command_key: string | null;
  recipient_email: string | null;
};

export async function pendingEnrollmentMailLocked(db: CloudDatabase) {
  const rows = await db.query<EnrollmentMailRow>(
    `SELECT id,kind,invitation_id,discord_request_id,command_actor_id,command_key,recipient_email
     FROM project_enrollment_mail WHERE sent_at IS NULL ORDER BY created_at,id LIMIT 100`,
  );
  return rows.rows.map((row) => ({
    id: row.id,
    intent: EnrollmentMailIntentSchema.parse(
      row.kind === "owner_alert"
        ? {
            kind: row.kind,
            source:
              row.invitation_id !== null
                ? { kind: "invitation", id: row.invitation_id }
                : { kind: "discord_request", id: row.discord_request_id },
          }
        : row.kind === "member_granted"
          ? {
              kind: row.kind,
              actorUserId: row.command_actor_id,
              commandKey: row.command_key,
              email: row.recipient_email,
            }
          : {
              kind: row.kind,
              invitationId: row.invitation_id,
              email: row.recipient_email,
            },
    ),
  }));
}

/** Lifecycle storage only. The Locked methods must run within the calling
 * catalog's authority transaction (project/member locks first), not directly
 * from HTTP. No operation here creates a user or grants membership. */
export class ProjectEnrollment {
  constructor(
    private readonly db: CloudDatabase,
    private readonly ownerSubject: string | undefined,
    private readonly now: () => Date,
  ) {}

  private async policyLocked() {
    const row = (
      await this.db.query(
        "SELECT policy,version FROM project_enrollment_policy WHERE singleton FOR SHARE",
      )
    ).rows[0];
    return EnrollmentPolicyProjectionSchema.parse(row);
  }

  async readPolicy(actor: AuthenticatedActor) {
    return this.db.transaction(async () => {
      await requireEnrollmentOwner(this.db, this.ownerSubject, actor);
      return this.policyLocked();
    });
  }

  async changePolicy(actor: AuthenticatedActor, input: unknown) {
    const change = ChangeEnrollmentPolicySchema.parse(input);
    return this.db.transaction(async () => {
      await requireEnrollmentOwner(this.db, this.ownerSubject, actor);
      const result = await this.db.query(
        `UPDATE project_enrollment_policy SET policy=$1,version=version+1
         WHERE singleton AND version=$2 RETURNING policy,version`,
        [change.policy, change.expectedVersion],
      );
      if (!result.rows.length)
        throw enrollmentConflict("Enrollment policy changed. Reload it.");
      return EnrollmentPolicyProjectionSchema.parse(result.rows[0]);
    });
  }

  private async requireInviter(
    projectId: string,
    userId: string,
    role: EnrollmentInvitation["role"],
    subject?: string,
  ) {
    const row = (
      await this.db.query<{ role: string }>(
        `SELECT m.role FROM projects p JOIN project_members m ON m.project_id=p.id
       JOIN users u ON u.id=m.user_id
       WHERE p.id=$1 AND p.state='active' AND p.kind='shared' AND u.id=$2
         AND NOT u.admission_disabled AND NOT u.profile_pending
         AND ($3::text IS NULL OR u.external_subject=$3) FOR SHARE OF p,u,m`,
        [projectId, userId, subject ?? null],
      )
    ).rows[0];
    requireProjectDecision({
      operation: "invite",
      actorRole: row ? ProjectRoleSchema.parse(row.role) : undefined,
      targetRole: undefined,
      proposedRole: role,
      selfTarget: false,
    });
  }

  /** Caller has resolved the address as genuinely unregistered (not stale,
   * disabled or ambiguous) and converted a personal project if necessary.
   * A replay never recovers a plaintext Discord link. */
  async createPendingLocked(
    actor: AuthenticatedActor,
    projectId: string,
    input: unknown,
  ) {
    if (!this.ownerSubject)
      throw new AuthorizationError("Enrollment is unavailable.");
    const command = EnrollmentInviteCommandSchema.parse(input);
    await this.requireInviter(
      projectId,
      actor.userId,
      command.role,
      actor.externalSubject,
    );
    const target =
      command.target.kind === "email"
        ? command.target.email
        : command.target.username;
    const existing = (
      await this.db.query<InvitationRow>(
        `SELECT * FROM project_enrollment_invitations
       WHERE inviter_user_id=$1 AND idempotency_key=$2 FOR UPDATE`,
        [actor.userId, command.idempotencyKey],
      )
    ).rows[0];
    const now = this.now();
    if (existing) {
      if (
        existing.project_id !== projectId.toLowerCase() ||
        existing.target_kind !== command.target.kind ||
        existing.target !== target ||
        existing.role !== command.role
      )
        throw enrollmentConflict(
          "Invitation command was already used with different choices.",
        );
      if (!invitationUsable(view(existing), now)) throw unavailableEnrollment();
      return { invitation: view(existing) };
    }
    await this.db.query(
      `UPDATE project_enrollment_invitations SET state='expired',version=version+1,updated_at=$4
       WHERE project_id=$1 AND target_kind=$2 AND target=$3
         AND state IN ('awaiting_approval','approved') AND expires_at <= $4`,
      [projectId, command.target.kind, target, now.toISOString()],
    );
    const policy = await this.policyLocked();
    const automatic = approvedAtCreation(
      actor.externalSubject === this.ownerSubject,
      policy.policy,
    );
    const token =
      command.target.kind === "discord" ? newEnrollmentSecret() : undefined;
    const id = randomUUID();
    const inserted = await this.db.query<InvitationRow>(
      `INSERT INTO project_enrollment_invitations
       (id,project_id,inviter_user_id,role,target_kind,target,idempotency_key,state,token_hash,
        approved_at,created_at,expires_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$11)
       ON CONFLICT DO NOTHING RETURNING *`,
      [
        id,
        projectId,
        actor.userId,
        command.role,
        command.target.kind,
        target,
        command.idempotencyKey,
        automatic ? "approved" : "awaiting_approval",
        token ? enrollmentDigest(token) : null,
        automatic ? now.toISOString() : null,
        now.toISOString(),
        new Date(now.getTime() + enrollmentLifetimeMs).toISOString(),
      ],
    );
    if (!inserted.rows[0])
      throw enrollmentConflict("An active invitation already exists.");
    if (actor.externalSubject !== this.ownerSubject)
      await queueEnrollmentMailLocked(
        this.db,
        { kind: "owner_alert", source: { kind: "invitation", id } },
        now,
      );
    if (command.target.kind === "email")
      await queueEnrollmentMailLocked(
        this.db,
        { kind: "invitation", invitationId: id, email: target },
        now,
      );
    return { invitation: view(inserted.rows[0]), ...(token ? { token } : {}) };
  }

  async locate(id: string) {
    const row = (
      await this.db.query<InvitationRow>(
        "SELECT * FROM project_enrollment_invitations WHERE id=$1",
        [z.uuid().parse(id)],
      )
    ).rows[0];
    if (!row) throw unavailableEnrollment();
    return view(row);
  }

  async locateToken(token: string) {
    if (!EnrollmentTokenSchema.safeParse(token).success)
      throw unavailableEnrollment();
    const row = (
      await this.db.query<InvitationRow>(
        "SELECT * FROM project_enrollment_invitations WHERE token_hash=$1",
        [enrollmentDigest(token)],
      )
    ).rows[0];
    if (!row) throw unavailableEnrollment();
    this.requireUsable(row, this.now());
    return view(row);
  }

  async currentLocked(id: string) {
    const row = await this.locked(id);
    this.requireUsable(row, this.now());
    return view(row);
  }

  async listProjectLocked(projectId: string) {
    const rows = await this.db.query<InvitationRow>(
      `SELECT * FROM project_enrollment_invitations WHERE project_id=$1 AND state IN ('awaiting_approval','approved') AND expires_at>$2 ORDER BY created_at,id`,
      [projectId, this.now().toISOString()],
    );
    return rows.rows.map(view);
  }

  private async locked(id: string) {
    const row = (
      await this.db.query<InvitationRow>(
        "SELECT * FROM project_enrollment_invitations WHERE id=$1 FOR UPDATE",
        [z.uuid().parse(id)],
      )
    ).rows[0];
    if (!row) throw unavailableEnrollment();
    return row;
  }

  private requireUsable(row: InvitationRow, now: Date) {
    if (!invitationUsable(view(row), now)) throw unavailableEnrollment();
  }

  private requireVersion(row: InvitationRow, version: number) {
    if (row.version !== version)
      throw enrollmentConflict("Invitation changed. Reload it.");
  }

  /** Owner approval freezes the original project and role; it cannot grant
   * arbitrary access to a project where the inviter is no longer a Producer. */
  async approveLocked(actor: AuthenticatedActor, id: string, version: number) {
    await requireEnrollmentOwner(this.db, this.ownerSubject, actor);
    const row = await this.locked(id);
    const now = this.now();
    this.requireUsable(row, now);
    this.requireVersion(row, version);
    await this.requireInviter(row.project_id, row.inviter_user_id, row.role);
    if (row.state === "approved") return view(row);
    const result = await this.db.query<InvitationRow>(
      `UPDATE project_enrollment_invitations SET state='approved',approved_at=$2,
       version=version+1,updated_at=$2 WHERE id=$1 RETURNING *`,
      [id, now.toISOString()],
    );
    return view(result.rows[0]!);
  }

  /** Cancelling means the same thing at every version. Sending the email or an
   * arrival changes the version, and must not keep a link alive. */
  async cancelLocked(actor: AuthenticatedActor, projectId: string, id: string) {
    const row = await this.locked(id);
    if (row.project_id !== projectId.toLowerCase())
      throw unavailableEnrollment();
    await this.requireInviter(
      projectId,
      actor.userId,
      row.role,
      actor.externalSubject,
    );
    return this.cancelRowLocked(row);
  }

  async declineLocked(actor: AuthenticatedActor, id: string, version: number) {
    await requireEnrollmentOwner(this.db, this.ownerSubject, actor);
    const row = await this.locked(id);
    if (row.state !== "awaiting_approval") throw unavailableEnrollment();
    this.requireVersion(row, version);
    return this.cancelRowLocked(row);
  }

  private async cancelRowLocked(row: InvitationRow) {
    const now = this.now();
    this.requireUsable(row, now);
    const result = await this.db.query<InvitationRow>(
      `UPDATE project_enrollment_invitations SET state='cancelled',
       version=version+1,updated_at=$2 WHERE id=$1 RETURNING *`,
      [row.id, now.toISOString()],
    );
    return view(result.rows[0]!);
  }

  /** Private delivery worker: issue exactly one hash inside the same locked
   * transaction as email delivery. A failed send must roll the transaction back.
   * Rotation/reissue is a separate authorized command, not a replay. */
  async issueEmailTokenLocked(
    actor: AuthenticatedActor,
    id: string,
    suppliedToken?: string,
  ) {
    await requireEnrollmentOwner(this.db, this.ownerSubject, actor);
    const row = await this.locked(id);
    const now = this.now();
    this.requireUsable(row, now);
    if (row.target_kind !== "email" || row.token_hash !== null)
      throw enrollmentConflict("No new email invitation token is pending.");
    const token =
      suppliedToken === undefined
        ? newEnrollmentSecret()
        : EnrollmentTokenSchema.parse(suppliedToken);
    await this.db.query(
      `UPDATE project_enrollment_invitations SET token_hash=$2,
       version=version+1,updated_at=$3 WHERE id=$1`,
      [id, enrollmentDigest(token), now.toISOString()],
    );
    return token;
  }

  /** Stable private delivery token is derived by the worker from its
   * secret and invitation id; retry after ambiguous send uses the same link. */
  async deliverMailLocked(
    actor: AuthenticatedActor,
    id: string,
    token: string | undefined,
    send: (intent: EnrollmentMailIntent, token?: string) => Promise<void>,
  ) {
    const pending = (await pendingEnrollmentMailLocked(this.db)).find(
      (row) => row.id === id,
    );
    if (!pending) return;
    const { intent } = pending;
    const row =
      intent.kind === "invitation" || intent.kind === "email_ready"
        ? await this.locked(intent.invitationId)
        : undefined;
    const locked = await this.db.query(
      "SELECT id FROM project_enrollment_mail WHERE id=$1 AND sent_at IS NULL FOR UPDATE",
      [id],
    );
    if (!locked.rows.length) return;
    if (row) {
      if (invitationUsable(view(row), this.now())) {
        if (!token)
          throw enrollmentConflict(
            "Private invitation delivery key is unavailable.",
          );
        if (row.token_hash === null)
          await this.issueEmailTokenLocked(actor, row.id, token);
        else if (row.token_hash !== enrollmentDigest(token))
          throw enrollmentConflict("Private invitation delivery key changed.");
        await send(intent, token);
      }
    } else {
      await send(intent);
    }
    await this.db.query(
      "UPDATE project_enrollment_mail SET sent_at=$2 WHERE id=$1 AND sent_at IS NULL",
      [id, this.now().toISOString()],
    );
  }

  private async tokenRowLocked(token: string) {
    if (!EnrollmentTokenSchema.safeParse(token).success)
      throw unavailableEnrollment();
    const row = (
      await this.db.query<InvitationRow>(
        "SELECT * FROM project_enrollment_invitations WHERE token_hash=$1 FOR UPDATE",
        [enrollmentDigest(token)],
      )
    ).rows[0];
    if (!row) throw unavailableEnrollment();
    this.requireUsable(row, this.now());
    return row;
  }

  /** A link by itself is not a Discord identity. The caller supplies only
   * trusted provider proof from its one-use browser-bound OAuth attempt. */
  async bindDiscordLocked(token: string, input: DiscordIdentityObservation) {
    const observation = DiscordIdentityObservationSchema.parse(input);
    const row = await this.tokenRowLocked(token);
    const now = this.now();
    if (
      row.target_kind !== "discord" ||
      Date.parse(observation.observedAt) > now.getTime() ||
      Date.parse(observation.observedAt) < new Date(row.created_at).getTime()
    )
      throw unavailableEnrollment();
    if (
      !discordTargetMatch(
        { username: row.target, subject: row.discord_subject },
        observation,
      )
    )
      throw wrongDiscordEnrollment();
    if (row.discord_subject !== null) return view(row);
    await this.requireInviter(row.project_id, row.inviter_user_id, row.role);
    const result = await this.db.query<InvitationRow>(
      `UPDATE project_enrollment_invitations SET discord_subject=$2,proof_at=$3,
       version=version+1,updated_at=$4 WHERE id=$1 RETURNING *`,
      [row.id, observation.subject, observation.observedAt, now.toISOString()],
    );
    return view(result.rows[0]!);
  }

  /** Safe pre-claim projection. An invalid or terminal token never reveals a
   * project or recipient. No grant, proof binding, or use occurs here. */
  async inspect(token: string) {
    return this.db.transaction(async () => {
      try {
        const row = await this.tokenRowLocked(token);
        return { state: "setup" as const, target: view(row).target };
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "enrollment_unavailable"
        )
          return { state: "unavailable" as const };
        throw error;
      }
    });
  }

  /** Final claim runs in the caller's membership/admission transaction.
   * It must verify the provider identity, create/reconcile the canonical
   * account, and apply exactly the recorded role in the callback. The caller
   * must not call this with a user ID or Discord observation from HTTP. */
  async consumeLocked(
    token: string,
    proof:
      | { kind: "email"; email: string }
      | { kind: "discord"; observation: DiscordIdentityObservation },
    admitAndGrant: (invitation: EnrollmentInvitation) => Promise<string>,
  ) {
    return this.consumeRowLocked(
      await this.tokenRowLocked(token),
      proof,
      admitAndGrant,
    );
  }

  /** Owner approval after arrival uses only the durable, immutable OAuth binding. */
  async consumeBoundDiscordLocked(
    id: string,
    admitAndGrant: (
      invitation: EnrollmentInvitation,
      observation: DiscordIdentityObservation,
    ) => Promise<string>,
  ) {
    const row = await this.locked(id);
    if (row.target_kind !== "discord" || !row.discord_subject || !row.proof_at)
      return undefined;
    const observation = DiscordIdentityObservationSchema.parse({
      subject: row.discord_subject,
      username: row.target,
      observedAt: new Date(row.proof_at).toISOString(),
    });
    return this.consumeRowLocked(
      row,
      { kind: "discord", observation },
      (invitation) => admitAndGrant(invitation, observation),
    );
  }

  private async consumeRowLocked(
    row: InvitationRow,
    proof:
      | { kind: "email"; email: string }
      | { kind: "discord"; observation: DiscordIdentityObservation },
    admitAndGrant: (invitation: EnrollmentInvitation) => Promise<string>,
  ) {
    this.requireUsable(row, this.now());
    if (row.state !== "approved" || row.target_kind !== proof.kind)
      throw unavailableEnrollment();
    if (proof.kind === "email") {
      if (MemberEmailSchema.parse(proof.email) !== row.target)
        throw unavailableEnrollment();
    } else {
      const observation = DiscordIdentityObservationSchema.parse(
        proof.observation,
      );
      if (
        row.discord_subject === null ||
        row.discord_subject !== observation.subject ||
        Date.parse(observation.observedAt) > this.now().getTime() ||
        Date.parse(observation.observedAt) < new Date(row.created_at).getTime()
      )
        throw unavailableEnrollment();
    }
    await this.requireInviter(row.project_id, row.inviter_user_id, row.role);
    const userId = z.uuid().parse(await admitAndGrant(view(row)));
    // A successful callback must have installed the canonical live account
    // and exactly this project's role. Never consume on a partial grant.
    const member = await this.db.query(
      `SELECT u.id FROM users u JOIN project_members m ON m.user_id=u.id
       WHERE u.id=$1 AND m.project_id=$2 AND m.role=$3
       AND NOT u.admission_disabled AND NOT u.profile_pending
       AND (($4='email' AND EXISTS (
         SELECT 1 FROM verified_member_emails e WHERE e.user_id=u.id AND e.email=$5
       )) OR ($4='discord' AND EXISTS (
         SELECT 1 FROM discord_account_identities d WHERE d.user_id=u.id AND d.discord_id=$6
       ))) FOR SHARE OF u,m`,
      [
        userId,
        row.project_id,
        row.role,
        row.target_kind,
        row.target,
        row.discord_subject?.slice("discord:".length) ?? null,
      ],
    );
    if (!member.rows.length)
      throw enrollmentConflict(
        "Enrollment account or project grant was not established.",
      );
    const now = this.now();
    this.requireUsable(row, now);
    const result = await this.db.query<InvitationRow>(
      `UPDATE project_enrollment_invitations SET state='consumed',consumed_user_id=$2,
       version=version+1,updated_at=$3 WHERE id=$1 RETURNING *`,
      [row.id, userId, now.toISOString()],
    );
    return view(result.rows[0]!);
  }

  /** The owner review's new invitation entries, separate from #875's public
   * registration API. Expired links never keep the actionable badge active. */
  async pendingReviewLocked(actor: AuthenticatedActor) {
    await requireEnrollmentOwner(this.db, this.ownerSubject, actor);
    const rows = await this.db.query<
      InvitationRow & {
        inviter_name: string;
        project_name: string;
      }
    >(
      `SELECT i.*, u.display_name AS inviter_name, p.name AS project_name
       FROM project_enrollment_invitations i
       JOIN users u ON u.id=i.inviter_user_id
       JOIN projects p ON p.id=i.project_id
       WHERE i.state='awaiting_approval' AND i.expires_at > $1
       ORDER BY i.created_at,i.id`,
      [this.now().toISOString()],
    );
    return rows.rows.map((row) => ({
      request: view(row),
      inviterName: row.inviter_name,
      projectName: row.project_name,
    }));
  }
}
