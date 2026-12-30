import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthorizationError } from "@research-video/auth";
import {
  DiscordIdentityObservationSchema,
  MemberEmailSchema,
  type AuthenticatedActor,
  type DiscordIdentityObservation,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";
import {
  ProjectEnrollment,
  pendingEnrollmentMailLocked,
  queueEnrollmentMailLocked,
} from "./project-enrollment.ts";

export const RegistrationRequestSchema = z.strictObject({
  // The name goes into email subjects, so it is one line of ordinary text.
  displayName: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  email: MemberEmailSchema,
  note: z.string().trim().max(2000).default(""),
});
export const RegistrationApprovalSchema = z
  .strictObject({
    projects: z
      .array(
        z.strictObject({
          projectId: z.uuid().transform((id) => id.toLowerCase()),
          role: z.enum(["administrator", "editor", "researcher", "viewer"]),
        }),
      )
      .max(100),
    canStartProjects: z.boolean(),
  })
  .refine(
    ({ projects, canStartProjects }) => projects.length > 0 || canStartProjects,
    {
      message: "Choose a project or allow this person to start projects.",
    },
  )
  .refine(
    ({ projects }) =>
      new Set(projects.map((p) => p.projectId)).size === projects.length,
    {
      message: "Choose each project only once.",
    },
  )
  .transform(({ projects, canStartProjects }) => ({
    projects: [...projects].sort((a, b) =>
      a.projectId.localeCompare(b.projectId),
    ),
    canStartProjects,
  }));

export type RegistrationApproval = z.infer<typeof RegistrationApprovalSchema>;
export type RegistrationRequest = z.infer<typeof RegistrationRequestSchema>;
export type RegistrationState =
  "pending" | "approving" | "approved" | "declined";
type RequestRow = {
  id: string;
  email: string;
  display_name: string;
  note: string;
  state: RegistrationState;
  created_at: Date | string;
  approval: unknown;
  admitted_subject: string | null;
  approval_mail_sent: boolean;
};

const conflict = (message: string) =>
  Object.assign(new Error(message), {
    statusCode: 409,
    code: "registration_conflict",
  });
const missing = () =>
  Object.assign(new Error("Account request not found."), {
    statusCode: 404,
    code: "not_found",
  });
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const hour = 3_600_000;

// The public response must never contain the private submission disposition.
export const registrationThanks = {
  message: "Thank you. Check your email for what to do next.",
} as const;

function view(row: RequestRow) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    note: row.note,
    state: row.state,
    approvalMailSent: row.approval_mail_sent,
    createdAt: new Date(row.created_at).toISOString(),
    approval:
      row.approval === null
        ? null
        : RegistrationApprovalSchema.parse(row.approval),
  };
}

type DiscordRequestRow = {
  id: string;
  discord_subject: string;
  username: string;
  observed_at: Date | string;
  state: RegistrationState;
  created_at: Date | string;
  approval: unknown;
  admitted_user_id: string | null;
};

function discordRequestView(row: DiscordRequestRow) {
  return {
    id: row.id,
    username: row.username,
    state: row.state,
    createdAt: new Date(row.created_at).toISOString(),
    approval:
      row.approval === null
        ? null
        : RegistrationApprovalSchema.parse(row.approval),
  };
}

export class AccountRegistrationRequests {
  constructor(
    private readonly db: CloudDatabase,
    private readonly ownerSubject: string | undefined,
    private readonly now: () => Date,
  ) {}

  /** This is a trusted OAuth continuation, not an HTTP body identity. A
   * request is not an account; even a known disabled identity is never
   * readmitted through this method. The legacy public thanks is unchanged. */
  async submitDiscord(
    observation: DiscordIdentityObservation,
    sourceKey: string,
  ) {
    if (!this.ownerSubject)
      throw new AuthorizationError("Account registration is unavailable.");
    const proof = DiscordIdentityObservationSchema.parse(observation);
    return this.db.transaction(async () => {
      await this.db.query(
        "SELECT singleton FROM account_registration_rate_lock WHERE singleton FOR UPDATE",
      );
      const now = this.now();
      if (
        Date.parse(proof.observedAt) > now.getTime() ||
        Date.parse(proof.observedAt) < now.getTime() - 10 * 60_000
      )
        throw conflict("Discord identity observation is invalid.");
      const cutoff = new Date(now.getTime() - hour).toISOString();
      await this.db.query(
        "DELETE FROM account_registration_attempts WHERE attempted_at <= $1",
        [cutoff],
      );
      // Same global/source budget as #875, distinct identity namespace.
      const identityKey = hash("discord-request:" + proof.subject);
      const source = hash(sourceKey);
      const counts = (
        await this.db.query<{
          identity_count: string;
          source_count: string;
          total: string;
        }>(
          `SELECT count(*) FILTER (WHERE email_key=$1) AS identity_count,
           count(*) FILTER (WHERE source_key=$2) AS source_count,
           count(*) AS total FROM account_registration_attempts`,
          [identityKey, source],
        )
      ).rows[0]!;
      if (
        Number(counts.identity_count) >= 1 ||
        Number(counts.source_count) >= 5 ||
        Number(counts.total) >= 60
      )
        return { kind: "limited" as const };
      await this.db.query(
        "INSERT INTO account_registration_attempts VALUES ($1,$2,$3)",
        [identityKey, source, now.toISOString()],
      );
      const existing = await this.db.query(
        "SELECT id FROM users WHERE external_subject=$1 UNION ALL SELECT user_id FROM discord_account_identities WHERE discord_id=$2",
        [proof.subject, proof.subject.slice("discord:".length)],
      );
      if (existing.rows.length) return { kind: "known" as const };
      const id = randomUUID();
      const inserted = await this.db.query<{ id: string }>(
        `INSERT INTO discord_registration_requests(id,discord_subject,username,observed_at,created_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (discord_subject) WHERE state <> 'declined' DO NOTHING RETURNING id`,
        [
          id,
          proof.subject,
          proof.username,
          proof.observedAt,
          now.toISOString(),
        ],
      );
      if (!inserted.rows.length) {
        const current = await this.db.query<{ id: string }>(
          "SELECT id FROM discord_registration_requests WHERE discord_subject=$1 AND state <> 'declined'",
          [proof.subject],
        );
        if (!current.rows[0]) return { kind: "limited" as const };
        return { kind: "waiting" as const, id: current.rows[0].id };
      }
      await queueEnrollmentMailLocked(
        this.db,
        {
          kind: "owner_alert",
          source: { kind: "discord_request", id },
        },
        now,
      );
      return { kind: "new" as const, id };
    });
  }

  /** New owner review projection. Keep list/get and the legacy email-only
   * routes unchanged for existing clients. No subject IDs or raw tokens. */
  async listEnrollmentReview(actor: AuthenticatedActor) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const emails = await this.db.query<RequestRow>(
        "SELECT * FROM account_registration_requests WHERE state IN ('pending','approving') OR (state='approved' AND NOT approval_mail_sent) ORDER BY created_at,id",
      );
      const discord = await this.db.query<DiscordRequestRow>(
        // Someone let in another way, such as an invitation, needs no decision.
        `SELECT * FROM discord_registration_requests r WHERE state IN ('pending','approving')
           AND NOT EXISTS (SELECT 1 FROM discord_account_identities d
             WHERE 'discord:' || d.discord_id=r.discord_subject)
         ORDER BY created_at,id`,
      );
      const invitations = await new ProjectEnrollment(
        this.db,
        this.ownerSubject,
        this.now,
      ).pendingReviewLocked(actor);
      return [
        ...emails.rows.map((row) => ({
          kind: "email_request" as const,
          request: view(row),
        })),
        ...discord.rows.map((row) => ({
          kind: "discord_request" as const,
          request: discordRequestView(row),
        })),
        ...invitations.map((invitation) => ({
          kind: "invitation" as const,
          ...invitation,
        })),
      ].sort(
        (a, b) =>
          a.request.createdAt.localeCompare(b.request.createdAt) ||
          a.request.id.localeCompare(b.request.id),
      );
    });
  }

  /** Private sender, separate from #875's password mail queue. */
  async pendingEnrollmentMail(actor: AuthenticatedActor) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      return pendingEnrollmentMailLocked(this.db);
    });
  }

  private async lockedDiscord(id: string) {
    const row = (
      await this.db.query<DiscordRequestRow>(
        "SELECT * FROM discord_registration_requests WHERE id=$1 FOR UPDATE",
        [z.uuid().parse(id)],
      )
    ).rows[0];
    if (!row) throw missing();
    return row;
  }

  async prepareDiscordApproval(
    actor: AuthenticatedActor,
    id: string,
    input: unknown,
  ) {
    const approval = RegistrationApprovalSchema.parse(input);
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.lockedDiscord(id);
      if (row.state === "declined")
        throw conflict("This request was declined.");
      if (row.approval !== null) {
        if (
          JSON.stringify(RegistrationApprovalSchema.parse(row.approval)) !==
          JSON.stringify(approval)
        )
          throw conflict(
            "Approval has already started with different choices.",
          );
        if (row.state === "approving")
          await this.checkProjects(actor, approval);
        return discordRequestView(row);
      }
      await this.checkProjects(actor, approval);
      const result = await this.db.query<DiscordRequestRow>(
        "UPDATE discord_registration_requests SET state='approving',approval=$2::jsonb WHERE id=$1 RETURNING *",
        [id, JSON.stringify(approval)],
      );
      return discordRequestView(result.rows[0]!);
    });
  }

  /** Private phase-3 admission adapter receives only the frozen, verified
   * observation and approval. Admission, identity mapping, grants and receipt
   * must commit together. No email, password link or Cognito provisioning. */
  async finishDiscordApproval(
    actor: AuthenticatedActor,
    id: string,
    admit: (
      proof: DiscordIdentityObservation,
      approval: RegistrationApproval,
    ) => Promise<string>,
  ) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.lockedDiscord(id);
      if (row.state === "approved") return discordRequestView(row);
      if (row.state !== "approving")
        throw conflict("Approve this request first.");
      const approval = RegistrationApprovalSchema.parse(row.approval);
      await this.checkProjects(actor, approval);
      const proof = DiscordIdentityObservationSchema.parse({
        subject: row.discord_subject,
        username: row.username,
        observedAt: new Date(row.observed_at).toISOString(),
      });
      const userId = z.uuid().parse(await admit(proof, approval));
      const account = await this.db.query(
        `SELECT u.id FROM users u JOIN discord_account_identities d ON d.user_id=u.id
         WHERE u.id=$1 AND d.discord_id=$2 AND NOT u.admission_disabled
           AND NOT u.profile_pending AND u.can_start_projects=$3 FOR SHARE OF u,d`,
        [
          userId,
          proof.subject.slice("discord:".length),
          approval.canStartProjects,
        ],
      );
      if (!account.rows.length)
        throw conflict("Discord admission was not established.");
      for (const grant of approval.projects) {
        const membership = await this.db.query(
          "SELECT user_id FROM project_members WHERE project_id=$1 AND user_id=$2 AND role=$3 FOR SHARE",
          [grant.projectId, userId, grant.role],
        );
        if (!membership.rows.length)
          throw conflict("Discord project grant was not established.");
      }
      const result = await this.db.query<DiscordRequestRow>(
        "UPDATE discord_registration_requests SET state='approved',admitted_user_id=$2,decided_at=$3 WHERE id=$1 RETURNING *",
        [id, userId, this.now().toISOString()],
      );
      return discordRequestView(result.rows[0]!);
    });
  }

  async reopenDiscord(actor: AuthenticatedActor, id: string) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      await this.db.query(
        "UPDATE discord_registration_requests SET state='pending',approval=NULL WHERE id=$1 AND state='approving'",
        [id],
      );
    });
  }

  async declineDiscord(actor: AuthenticatedActor, id: string) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.lockedDiscord(id);
      if (row.state === "declined") return discordRequestView(row);
      if (row.state !== "pending")
        throw conflict("Approval has already started.");
      const result = await this.db.query<DiscordRequestRow>(
        "UPDATE discord_registration_requests SET state='declined',decided_at=$2 WHERE id=$1 RETURNING *",
        [id, this.now().toISOString()],
      );
      return discordRequestView(result.rows[0]!);
    });
  }

  /** Private disposition for the mail/admission adapter, not the HTTP response.
   * The caller supplies a server-derived source key, never an untrusted header.
   * A request performs no account or membership mutation.
   */
  async submit(input: unknown, sourceKey: string) {
    if (!this.ownerSubject)
      throw new AuthorizationError("Account registration is unavailable.");
    const request = RegistrationRequestSchema.parse(input);
    return this.db.transaction(async () => {
      await this.db.query(
        "SELECT singleton FROM account_registration_rate_lock WHERE singleton FOR UPDATE",
      );
      const now = this.now();
      const cutoff = new Date(now.getTime() - hour).toISOString();
      await this.db.query(
        "DELETE FROM account_registration_attempts WHERE attempted_at <= $1",
        [cutoff],
      );
      const emailKey = hash(request.email);
      const source = hash(sourceKey);
      const counts = (
        await this.db.query<{
          email_count: string;
          source_count: string;
          total: string;
        }>(
          `SELECT count(*) FILTER (WHERE email_key = $1) AS email_count,
          count(*) FILTER (WHERE source_key = $2) AS source_count,
          count(*) AS total FROM account_registration_attempts`,
          [emailKey, source],
        )
      ).rows[0]!;
      if (
        Number(counts.email_count) >= 1 ||
        Number(counts.source_count) >= 5 ||
        Number(counts.total) >= 60
      )
        return { kind: "limited" as const };
      await this.db.query(
        "INSERT INTO account_registration_attempts VALUES ($1, $2, $3)",
        [emailKey, source, now.toISOString()],
      );
      await this.queueMail("acknowledgement", null, request.email);
      const known = await this.db.query(
        "SELECT 1 FROM verified_member_emails WHERE email = $1 LIMIT 1",
        [request.email],
      );
      if (known.rows.length)
        return { kind: "known" as const, email: request.email };
      const id = randomUUID();
      const result = await this.db.query<{ id: string }>(
        `INSERT INTO account_registration_requests(id, email, display_name, note, created_at)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (email) WHERE state <> 'declined' DO NOTHING RETURNING id`,
        [
          id,
          request.email,
          request.displayName,
          request.note,
          now.toISOString(),
        ],
      );
      if (result.rows.length) {
        await this.queueMail("owner_alert", id, request.email);
        return { kind: "new" as const, id, email: request.email };
      }
      await this.renewExpiredLink(request.email, now);
      return { kind: "waiting" as const, email: request.email };
    });
  }

  /** Asking again is how someone gets a new link after theirs ran out. Only an
   * expired, unused link of an account that is still allowed in is replaced,
   * so asking on someone's behalf can never cancel a link that still works. */
  private async renewExpiredLink(email: string, now: Date) {
    const expired = await this.db.query<{ request_id: string }>(
      `SELECT l.request_id FROM account_registration_password_links l
        JOIN account_registration_requests r ON r.id=l.request_id
        JOIN users u ON u.external_subject=r.admitted_subject
        WHERE r.email=$1 AND r.state='approved' AND NOT u.admission_disabled
          AND l.used_at IS NULL AND l.expires_at <= $2 FOR UPDATE OF r, l`,
      [email, now.toISOString()],
    );
    const id = expired.rows[0]?.request_id;
    if (!id) return;
    await this.db.query(
      "DELETE FROM account_registration_password_links WHERE request_id=$1",
      [id],
    );
    await this.db.query(
      "UPDATE account_registration_mail SET sent_at=NULL WHERE request_id=$1 AND kind='approval'",
      [id],
    );
    await this.db.query(
      "UPDATE account_registration_requests SET approval_mail_sent=false WHERE id=$1",
      [id],
    );
  }

  private async queueMail(
    kind: "acknowledgement" | "owner_alert" | "approval",
    requestId: string | null,
    email: string,
  ) {
    await this.db.query(
      "INSERT INTO account_registration_mail(id,kind,request_id,email,created_at) VALUES ($1,$2,$3,$4,$5)",
      [randomUUID(), kind, requestId, email, this.now().toISOString()],
    );
  }

  /** Private worker only. Never register this as a public HTTP endpoint.
   * Delivery must be idempotent on the supplied mail ID across crashes.
   */
  async pendingMail(actor: AuthenticatedActor) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      return (
        await this.db.query<{
          id: string;
          kind: "acknowledgement" | "owner_alert" | "approval";
          request_id: string | null;
          email: string;
        }>(
          "SELECT id,kind,request_id,email FROM account_registration_mail WHERE sent_at IS NULL ORDER BY created_at,id LIMIT 100",
        )
      ).rows;
    });
  }

  async markMailSent(actor: AuthenticatedActor, id: string) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      await this.db.query(
        "UPDATE account_registration_mail SET sent_at = $2 WHERE id = $1 AND sent_at IS NULL AND kind <> 'approval'",
        [id, this.now().toISOString()],
      );
    });
  }

  /** Serialize approval delivery and persist only the hash. A lost database
   * receipt may require a new email with a new link, never a recoverable token. */
  async deliverApprovalMail(
    actor: AuthenticatedActor,
    id: string,
    mailId: string,
    send: (link: { token: string; deliveryId: string }) => Promise<void>,
  ) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.locked(id);
      if (row.state !== "approved")
        throw conflict("No approval mail is pending.");
      if (row.approval_mail_sent) return;
      const pending = await this.db.query(
        "SELECT id FROM account_registration_mail WHERE id=$1 AND request_id=$2 AND kind='approval' AND sent_at IS NULL FOR UPDATE",
        [mailId, id],
      );
      if (!pending.rows.length) throw conflict("No approval mail is pending.");
      const token = randomBytes(32).toString("base64url");
      const tokenHash = hash(token);
      const expires = new Date(this.now().getTime() + 7 * 24 * hour);
      await this.db.query(
        "INSERT INTO account_registration_password_links(request_id, token_hash, expires_at) VALUES ($1,$2,$3)",
        [id, tokenHash, expires.toISOString()],
      );
      await send({ token, deliveryId: mailId + ":" + tokenHash });
      const sentAt = this.now().toISOString();
      await this.db.query(
        "UPDATE account_registration_mail SET sent_at=$2 WHERE id=$1",
        [mailId, sentAt],
      );
      await this.db.query(
        "UPDATE account_registration_requests SET approval_mail_sent=true WHERE id=$1",
        [id],
      );
    });
  }

  /** Hold the link lock through the injected password operation. The private
   * provider must refuse an already initialized, disabled or foreign account. */
  async choosePassword(
    token: string,
    password: string,
    setPassword: (input: {
      requestId: string;
      subject: string;
      email: string;
      password: string;
    }) => Promise<void>,
  ) {
    const expired = () =>
      Object.assign(
        new Error(
          "This link has expired or was already used. Ask for an account again with the same email to get a new one.",
        ),
        { statusCode: 410, code: "registration_link_expired" },
      );
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) throw expired();
    z.string().min(8).max(256).parse(password);
    return this.db.transaction(async () => {
      const row = (
        await this.db.query<{
          request_id: string;
          admitted_subject: string;
          email: string;
          expires_at: Date | string;
          used_at: Date | string | null;
        }>(
          `SELECT l.request_id, r.admitted_subject, r.email, l.expires_at, l.used_at
          FROM account_registration_password_links l
          JOIN account_registration_requests r ON r.id=l.request_id
          JOIN users u ON u.external_subject=r.admitted_subject
          WHERE l.token_hash=$1 AND r.state='approved' AND NOT u.admission_disabled
          FOR UPDATE OF l FOR SHARE OF u`,
          [hash(token)],
        )
      ).rows[0];
      if (
        !row ||
        row.used_at ||
        new Date(row.expires_at).getTime() <= this.now().getTime()
      )
        throw expired();
      await setPassword({
        requestId: row.request_id,
        subject: row.admitted_subject,
        email: row.email,
        password,
      });
      await this.db.query(
        "UPDATE account_registration_password_links SET used_at=$2 WHERE request_id=$1",
        [row.request_id, this.now().toISOString()],
      );
    });
  }

  /** Who to credit on the first visit: the account owner approves everyone. */
  async approverName() {
    const owner = await this.db.query<{ display_name: string | null }>(
      "SELECT display_name FROM users WHERE external_subject=$1",
      [this.ownerSubject ?? null],
    );
    return owner.rows[0]?.display_name || undefined;
  }

  async needsFirstVisit(actor: AuthenticatedActor) {
    const result = await this.db.query(
      `SELECT 1 FROM account_registration_requests r JOIN users u ON u.external_subject=r.admitted_subject
        WHERE r.state='approved' AND r.first_visit_finished_at IS NULL AND u.id=$1 AND u.external_subject=$2 AND NOT u.admission_disabled
          AND NOT EXISTS (SELECT 1 FROM chrome_capture_connections c WHERE c.user_id=u.id AND c.admission_generation=u.admission_generation)`,
      [actor.userId, actor.externalSubject],
    );
    return result.rows.length > 0;
  }

  async finishFirstVisit(actor: AuthenticatedActor) {
    await this.db.query(
      `UPDATE account_registration_requests r SET first_visit_finished_at=$3
        FROM users u WHERE r.admitted_subject=u.external_subject AND r.state='approved'
          AND r.first_visit_finished_at IS NULL AND u.id=$1 AND u.external_subject=$2 AND NOT u.admission_disabled`,
      [actor.userId, actor.externalSubject, this.now().toISOString()],
    );
  }

  private async requireOwner(actor: AuthenticatedActor) {
    if (!this.ownerSubject || actor.externalSubject !== this.ownerSubject)
      throw new AuthorizationError(
        "Only the VERA account owner can review requests.",
      );
    const registered = await this.db.query(
      "SELECT id FROM users WHERE id = $1 AND external_subject = $2 AND NOT admission_disabled AND NOT profile_pending FOR SHARE",
      [actor.userId, actor.externalSubject],
    );
    if (!registered.rows.length)
      throw new AuthorizationError(
        "Only the VERA account owner can review requests.",
      );
  }

  async list(actor: AuthenticatedActor) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const result = await this.db.query<RequestRow>(
        "SELECT * FROM account_registration_requests WHERE state IN ('pending', 'approving') OR (state = 'approved' AND NOT approval_mail_sent) ORDER BY created_at, id",
      );
      return result.rows.map(view);
    });
  }

  async get(actor: AuthenticatedActor, id: string) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = (
        await this.db.query<RequestRow>(
          "SELECT * FROM account_registration_requests WHERE id = $1",
          [z.uuid().parse(id)],
        )
      ).rows[0];
      if (!row) throw missing();
      return view(row);
    });
  }

  async projects(actor: AuthenticatedActor) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      return (
        await this.db.query<{ id: string; name: string }>(
          `SELECT p.id, p.name FROM projects p JOIN project_members m ON m.project_id = p.id
          WHERE p.kind = 'shared' AND p.state = 'active' AND m.user_id = $1 AND m.role = 'owner'
          ORDER BY p.name, p.id`,
          [actor.userId],
        )
      ).rows;
    });
  }

  private async locked(id: string) {
    const row = (
      await this.db.query<RequestRow>(
        "SELECT * FROM account_registration_requests WHERE id = $1 FOR UPDATE",
        [z.uuid().parse(id)],
      )
    ).rows[0];
    if (!row) throw missing();
    return row;
  }

  /** Freeze the exact choice before any external provider operation. A retry
   * must use the same request ID and choices; it cannot change someone's grants.
   */
  async prepareApproval(actor: AuthenticatedActor, id: string, input: unknown) {
    const approval = RegistrationApprovalSchema.parse(input);
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.locked(id);
      if (row.state === "declined")
        throw conflict("This request was declined.");
      if (row.approval !== null) {
        if (
          JSON.stringify(RegistrationApprovalSchema.parse(row.approval)) !==
          JSON.stringify(approval)
        )
          throw conflict(
            "Approval has already started with different choices.",
          );
        if (row.state === "approving")
          await this.checkProjects(actor, approval);
        return view(row);
      }
      await this.checkProjects(actor, approval);
      const result = await this.db.query<RequestRow>(
        "UPDATE account_registration_requests SET state = 'approving', approval = $2::jsonb WHERE id = $1 RETURNING *",
        [id, JSON.stringify(approval)],
      );
      return view(result.rows[0]!);
    });
  }

  private async checkProjects(
    actor: AuthenticatedActor,
    approval: RegistrationApproval,
  ) {
    for (const { projectId } of approval.projects) {
      const project = await this.db.query(
        `SELECT p.id FROM projects p JOIN project_members m ON m.project_id = p.id
          WHERE p.id = $1 AND p.kind = 'shared' AND p.state = 'active'
          AND m.user_id = $2 AND m.role = 'owner' FOR SHARE OF p, m`,
        [projectId, actor.userId],
      );
      if (!project.rows.length)
        throw new AuthorizationError("Choose only active projects you own.");
    }
  }

  /** Called only by the private admission adapter, after verifying the newly
   * provisioned immutable provider identity. Admission and final receipt must
   * commit together; a failure leaves the exact retryable approval intent.
   */
  async finishApproval(
    actor: AuthenticatedActor,
    id: string,
    subject: string,
    admit: (
      request: ReturnType<typeof view>,
      approval: RegistrationApproval,
    ) => Promise<void>,
  ) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.locked(id);
      if (row.state === "approved") {
        if (row.admitted_subject !== subject)
          throw conflict("Provider identity changed.");
        return view(row);
      }
      if (row.state !== "approving")
        throw conflict("Approve this request first.");
      const approval = RegistrationApprovalSchema.parse(row.approval);
      await this.checkProjects(actor, approval);
      await admit(view(row), approval);
      const result = await this.db.query<RequestRow>(
        "UPDATE account_registration_requests SET state = 'approved', admitted_subject = $2, decided_at = $3 WHERE id = $1 RETURNING *",
        [id, subject, this.now().toISOString()],
      );
      await this.queueMail("approval", id, row.email);
      return view(result.rows[0]!);
    });
  }

  /** A definite refusal admitted nobody, so the owner may choose again or
   * decline. An unclear provider outcome keeps the frozen intent instead. */
  async reopen(actor: AuthenticatedActor, id: string) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      await this.db.query(
        "UPDATE account_registration_requests SET state='pending', approval=NULL WHERE id=$1 AND state='approving'",
        [id],
      );
    });
  }

  async decline(actor: AuthenticatedActor, id: string) {
    return this.db.transaction(async () => {
      await this.requireOwner(actor);
      const row = await this.locked(id);
      if (row.state === "declined") return view(row);
      if (row.state !== "pending")
        throw conflict("Approval has already started.");
      const result = await this.db.query<RequestRow>(
        "UPDATE account_registration_requests SET state = 'declined', decided_at = $2 WHERE id = $1 RETURNING *",
        [id, this.now().toISOString()],
      );
      return view(result.rows[0]!);
    });
  }
}
