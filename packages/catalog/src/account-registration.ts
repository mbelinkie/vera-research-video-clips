import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthorizationError } from "@research-video/auth";
import {
  MemberEmailSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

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

export class AccountRegistrationRequests {
  constructor(
    private readonly db: CloudDatabase,
    private readonly ownerSubject: string | undefined,
    private readonly now: () => Date,
  ) {}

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
