import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthorizationError } from "@research-video/auth";
import {
  MemberEmailSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

export const RegistrationRequestSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(160),
  email: MemberEmailSchema,
  note: z.string().trim().max(2000).default(""),
});
export const RegistrationApprovalSchema = z
  .strictObject({
    projects: z
      .array(
        z.strictObject({
          projectId: z.uuid().transform((id) => id.toLowerCase()),
          role: z.enum(["editor", "researcher", "viewer"]),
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
      return { kind: "waiting" as const, email: request.email };
    });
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
      const mail = (
        await this.db.query<{ kind: string; request_id: string | null }>(
          "UPDATE account_registration_mail SET sent_at = $2 WHERE id = $1 AND sent_at IS NULL RETURNING kind,request_id",
          [id, this.now().toISOString()],
        )
      ).rows[0];
      if (mail?.kind === "approval") {
        await this.db.query(
          "UPDATE account_registration_requests SET approval_mail_sent = true WHERE id = $1 AND state = 'approved'",
          [mail.request_id],
        );
      }
    });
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
