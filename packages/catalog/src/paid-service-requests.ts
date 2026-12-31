import { randomUUID } from "node:crypto";

import { requirePermission } from "@research-video/auth";
import {
  PaidServiceRequestEstimateSchema,
  PaidServiceRequestSchema,
  type BatchOptions,
  type BatchPreflightItem,
  type CreatePaidServiceRequest,
  type DecidePaidServiceRequest,
  type EstimatePaidServiceRequest,
  type PaidServiceRequest,
  type PaidServiceRequestEstimate,
  type PaidServiceRequestList,
  type PaidServiceRequestState,
  type ProjectRole,
} from "@research-video/contracts";
import type { CloudDatabase, CloudQueryRow } from "@research-video/db-cloud";

import {
  ESTIMATED_TRANSLATION_CHARS_PER_SECOND,
  MonthlyLimitReachedError,
  durationSeconds,
  estimateMicros,
  fitsEstimate,
  isProducer,
  monthBounds,
  readSpending,
} from "./paid-service-limit.ts";
import {
  lockPaidServiceMembership,
  PaidServiceNotAllowedError,
  readPaidUseDecision,
} from "./paid-service-policy.ts";
import { requireConfirmedRightsBasis } from "./rights-basis.ts";

type Row = CloudQueryRow;
type RequestService = EstimatePaidServiceRequest["service"];

const maximumStepMicros = 100_000;

/** Two percent of room for measured audio, then up to the next ten cents. */
export function requestMaximumMicros(estimate: number): number {
  const maximum =
    Math.ceil((estimate * 1.02) / maximumStepMicros) * maximumStepMicros;
  return Number.isSafeInteger(maximum) ? maximum : estimate;
}

/** A refusal the person can act on. It never carries project spending. */
export class PaidServiceRequestError extends Error {
  readonly statusCode = 409;
  readonly retryable = false;
  constructor(
    readonly code:
      | "paid_estimate_changed"
      | "paid_estimate_rose"
      | "paid_approval_used"
      | "paid_request_not_open"
      | "paid_request_duplicate"
      | "paid_request_source_unavailable",
    message: string,
    readonly details: Readonly<Record<string, string | number | null>> = {},
  ) {
    super(message);
    this.name = "PaidServiceRequestError";
  }
}

export class PaidServiceRequestNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "not_found";
  constructor() {
    super("Paid service request not found.");
  }
}

function estimateChanged(estimate: number | null) {
  return new PaidServiceRequestError(
    "paid_estimate_changed",
    "Check the current estimate, then start again.",
    { estimateMicros: estimate },
  );
}

/** Paid work starts only from an estimate at least as high as today's. */
export function requireShownEstimate(
  current: number | null,
  shown: number | undefined,
): void {
  if (current === null || shown === undefined || current > shown)
    throw estimateChanged(current);
}

export function estimateRose(estimate: number, maximum: number) {
  return new PaidServiceRequestError(
    "paid_estimate_rose",
    "The estimate is now above the approved maximum. Ask a Producer again.",
    { estimateMicros: estimate, maximumMicros: maximum },
  );
}

/** One approval covers one paid attempt, even when the provider then fails. */
export function approvalUsed() {
  return new PaidServiceRequestError(
    "paid_approval_used",
    "The paid attempt you had approval for did not finish. Ask a Producer for a new approval.",
  );
}

function notOpen(state: PaidServiceRequestState) {
  return new PaidServiceRequestError(
    "paid_request_not_open",
    "This request changed. Reload it to see where it stands.",
    { state },
  );
}

/** The provider's unit for a source this long, or null when unknown. */
function quantityFor(
  service: RequestService,
  durationMs: number | undefined,
): number | null {
  const seconds = durationSeconds(durationMs);
  if (seconds === 0) return null;
  return service === "transcription"
    ? seconds
    : Math.ceil((durationMs! * ESTIMATED_TRANSLATION_CHARS_PER_SECOND) / 1000);
}

function sent(service: RequestService, quantity: number) {
  return service === "transcription"
    ? { kind: "audio" as const, seconds: quantity }
    : { kind: "transcript_text" as const, estimatedCharacters: quantity };
}

const requestColumns = `
  r.*, v.title AS source_title, provider.display_name AS provider_name,
  requester.display_name AS requester_name, decider.display_name AS decider_name`;
const requestJoins = `
  FROM project_paid_service_requests r
  JOIN videos v ON v.id = r.source_id
  JOIN language_service_providers provider ON provider.id = r.provider_id
  JOIN users requester ON requester.id = r.requested_by
  LEFT JOIN users decider ON decider.id = r.decided_by`;
/** The person who asked is still the member who asked, and may still ask. */
const requesterEligible = `EXISTS (
  SELECT 1 FROM project_members m
  WHERE m.project_id = r.project_id AND m.user_id = r.requested_by
    AND m.role <> 'viewer' AND m.created_at = r.member_since)`;
const sourceAvailable = `EXISTS (
  SELECT 1 FROM project_videos pv
  WHERE pv.project_id = r.project_id AND pv.video_id = r.source_id
    AND pv.dismissed_at IS NULL)`;

function iso(value: unknown): string | null {
  return value == null ? null : new Date(value as string | Date).toISOString();
}

function currentState(row: Row, now: Date): PaidServiceRequestState {
  return row.state === "approved" &&
    new Date(row.expires_at as string | Date).getTime() <= now.getTime()
    ? "expired"
    : (row.state as PaidServiceRequestState);
}

function mapRequest(row: Row, now: Date): PaidServiceRequest {
  const service = row.service as RequestService;
  return PaidServiceRequestSchema.parse({
    id: row.id,
    projectId: row.project_id,
    source: { id: row.source_id, title: row.source_title ?? "Untitled source" },
    service,
    provider: { id: row.provider_id, displayName: row.provider_name },
    disclosureVersion: Number(row.disclosure_version),
    targetLanguage: row.target_language,
    fallback: row.fallback,
    sent: sent(service, Number(row.quantity)),
    currency: "USD",
    estimateMicros: Number(row.estimate_micros),
    maximumMicros: Number(row.maximum_micros),
    requestedBy: { userId: row.requested_by, displayName: row.requester_name },
    message: row.message ?? null,
    state: currentState(row, now),
    decidedBy: row.decided_by
      ? { userId: row.decided_by, displayName: row.decider_name }
      : null,
    decidedAt: iso(row.decided_at),
    decisionMessage: row.decision_message ?? null,
    expiresAt: iso(row.expires_at),
    batchId: row.batch_id ?? null,
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
}

export async function countPendingPaidRequests(
  database: CloudDatabase,
  projectId: string,
): Promise<number> {
  const result = await database.query(
    `SELECT count(*) AS pending FROM project_paid_service_requests r
     WHERE r.project_id = $1 AND r.state = 'pending'
       AND ${requesterEligible} AND ${sourceAvailable}`,
    [projectId],
  );
  return Number(result.rows[0]?.pending ?? 0);
}

export type PaidStartClaim = {
  requestId: string;
  expectedVersion: number;
  estimateMicros: number;
  disclosureVersion?: number;
  consentAccepted?: true;
  /** Looked up now, never taken from the person starting. */
  durationMs: number | undefined;
};

/** Every change locks the project row first, like admission and settlement.
 * The clock is read after that lock, so a wait cannot outlive an approval. */
export class PaidServiceRequestStore {
  constructor(
    private readonly database: CloudDatabase,
    private readonly now: () => Date,
  ) {}

  async estimate(
    projectId: string,
    accountId: string,
    input: EstimatePaidServiceRequest,
    durationMs: number | undefined,
  ): Promise<PaidServiceRequestEstimate> {
    return this.database.transaction(async () => {
      const role = await lockPaidServiceMembership(
        this.database,
        projectId,
        accountId,
      );
      await this.requireAskable(projectId, role, input.service);
      await this.requireSource(projectId, input.sourceId);
      const provider = await this.requireProvider(
        input.providerId,
        input.service,
      );
      const quantity = quantityFor(input.service, durationMs);
      const estimate =
        quantity === null
          ? null
          : estimateMicros(provider.pricing, quantity, input.service);
      const maximum = estimate === null ? null : requestMaximumMicros(estimate);
      const spending = await readSpending(this.database, projectId, this.now());
      return PaidServiceRequestEstimateSchema.parse({
        provider: { id: input.providerId, displayName: provider.display_name },
        disclosureVersion: provider.disclosureVersion,
        sent: quantity === null ? null : sent(input.service, quantity),
        currency: "USD",
        estimateMicros: estimate,
        maximumMicros: maximum,
        fits: maximum !== null && fitsEstimate(spending, maximum),
        freeRoute: "local",
      });
    });
  }

  async create(
    projectId: string,
    accountId: string,
    input: CreatePaidServiceRequest,
    durationMs: number | undefined,
  ): Promise<PaidServiceRequest> {
    return this.database.transaction(async () => {
      const role = await lockPaidServiceMembership(
        this.database,
        projectId,
        accountId,
      );
      const now = this.now();
      const replay = await this.database.query<Row>(
        `SELECT id, source_id, service, provider_id, maximum_micros
         FROM project_paid_service_requests
         WHERE project_id = $1 AND requested_by = $2 AND idempotency_key = $3`,
        [projectId, accountId, input.idempotencyKey],
      );
      const prior = replay.rows[0];
      if (prior) {
        requirePermission(role, "write");
        if (
          prior.source_id !== input.sourceId ||
          prior.service !== input.service ||
          prior.provider_id !== input.providerId ||
          Number(prior.maximum_micros) > input.maximumMicros
        )
          throw new PaidServiceRequestError(
            "paid_request_duplicate",
            "This request key was already used for different work.",
          );
        return this.read(projectId, String(prior.id), now);
      }
      await this.requireAskable(projectId, role, input.service);
      await this.requireSource(projectId, input.sourceId);
      const provider = await this.requireProvider(
        input.providerId,
        input.service,
      );
      if (provider.disclosureVersion !== input.disclosureVersion)
        throw new PaidServiceRequestError(
          "paid_estimate_changed",
          "What this provider receives has changed. Check it, then ask again.",
        );
      const quantity = quantityFor(input.service, durationMs);
      const estimate =
        quantity === null
          ? null
          : estimateMicros(provider.pricing, quantity, input.service);
      if (quantity === null || estimate === null)
        throw new MonthlyLimitReachedError("paid_estimate_unavailable", null);
      const maximum = requestMaximumMicros(estimate);
      if (maximum > input.maximumMicros) throw estimateChanged(estimate);
      requireShownEstimate(estimate, input.estimateMicros);
      const open = await this.database.query<Row>(
        `SELECT id FROM project_paid_service_requests
         WHERE project_id = $1 AND requested_by = $2 AND source_id = $3
           AND service = $4
           AND (state = 'pending' OR (state = 'approved' AND expires_at > $5))
         LIMIT 1`,
        [
          projectId,
          accountId,
          input.sourceId,
          input.service,
          now.toISOString(),
        ],
      );
      if (open.rows[0])
        throw new PaidServiceRequestError(
          "paid_request_duplicate",
          "You already have an open request for this source and service.",
          { requestId: String(open.rows[0].id) },
        );
      const id = randomUUID();
      // Copy the membership start inside SQL: a JavaScript date would lose
      // microseconds and never match again.
      await this.database.query(
        `INSERT INTO project_paid_service_requests
           (id, project_id, source_id, service, provider_id, disclosure_version,
            target_language, fallback, quantity, estimate_micros, maximum_micros,
            requested_by, member_since, message, idempotency_key,
            created_at, updated_at)
         SELECT $1, m.project_id, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                m.user_id, m.created_at, $13, $14, $15, $15
         FROM project_members m WHERE m.project_id = $2 AND m.user_id = $12`,
        [
          id,
          projectId,
          input.sourceId,
          input.service,
          input.providerId,
          input.disclosureVersion,
          input.targetLanguage,
          input.fallback,
          quantity,
          estimate,
          maximum,
          accountId,
          input.message ?? null,
          input.idempotencyKey,
          now.toISOString(),
        ],
      );
      return this.read(projectId, id, now);
    });
  }

  /** The caller has checked membership. Producers see every request. */
  async list(
    projectId: string,
    accountId: string,
    role: ProjectRole,
  ): Promise<PaidServiceRequestList> {
    const producer = isProducer(role);
    const now = this.now();
    const result = await this.database.query<Row>(
      `SELECT ${requestColumns} ${requestJoins}
       WHERE r.project_id = $1 AND ($2::boolean OR r.requested_by = $3)
       ORDER BY (r.state = 'pending') DESC,
         (r.state = 'approved' AND r.expires_at > $4) DESC,
         r.updated_at DESC, r.id
       LIMIT 200`,
      [projectId, producer, accountId, now.toISOString()],
    );
    return {
      requests: result.rows.map((row) => mapRequest(row, now)),
      ...(producer
        ? {
            pendingRequestCount: await countPendingPaidRequests(
              this.database,
              projectId,
            ),
          }
        : {}),
    };
  }

  /** Approve, decline or revoke. The first decision wins. */
  async decide(
    projectId: string,
    accountId: string,
    requestId: string,
    input: DecidePaidServiceRequest,
    authorizeManager?: () => Promise<ProjectRole>,
  ): Promise<PaidServiceRequest> {
    const outcome = await this.database.transaction(async () => {
      const role = authorizeManager
        ? await authorizeManager()
        : await lockPaidServiceMembership(this.database, projectId, accountId);
      requirePermission(role, "manage_project");
      const now = this.now();
      const row = await this.lock(projectId, requestId);
      const from = input.action === "revoke" ? "approved" : "pending";
      this.requireOpen(row, from, input.expectedVersion, now);
      if (input.action !== "approve") {
        await this.move(row, now, {
          state: input.action === "revoke" ? "revoked" : "declined",
          decidedBy: accountId,
          ...(input.action === "decline" && input.message
            ? { message: input.message }
            : {}),
        });
        return this.read(projectId, requestId, now);
      }
      await requireConfirmedRightsBasis(this.database, projectId);
      const requester = await this.requireRequester(row);
      await this.requireAskable(
        projectId,
        requester,
        row.service as RequestService,
      );
      await this.requireSource(projectId, String(row.source_id));
      const provider = await this.requireProvider(
        String(row.provider_id),
        row.service as RequestService,
      );
      const maximum = Number(row.maximum_micros);
      const estimate = estimateMicros(
        provider.pricing,
        Number(row.quantity),
        row.service as RequestService,
      );
      if (estimate === null)
        throw new MonthlyLimitReachedError("paid_estimate_unavailable", null);
      if (estimate > maximum) {
        await this.move(row, now, { state: "estimate_rose" });
        return estimateRose(estimate, maximum);
      }
      const spending = await readSpending(this.database, projectId, now);
      if (!fitsEstimate(spending, maximum))
        throw new MonthlyLimitReachedError(
          spending.uncertainOutstanding
            ? "paid_estimate_unavailable"
            : "monthly_limit_reached",
          estimate,
          // Only a Producer reaches this point.
          spending.uncertainOutstanding
            ? undefined
            : (spending.remainingMicros ?? undefined),
        );
      await this.move(row, now, {
        state: "approved",
        decidedBy: accountId,
        expiresAt: monthBounds(now)[1],
      });
      return this.read(projectId, requestId, now);
    });
    // Thrown after the commit, so ending the request is not rolled back.
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }

  /** The requester takes back a request, or lets an approval go. */
  async close(
    projectId: string,
    accountId: string,
    requestId: string,
    action: "withdraw" | "release",
    expectedVersion: number,
  ): Promise<PaidServiceRequest> {
    return this.database.transaction(async () => {
      const role = await lockPaidServiceMembership(
        this.database,
        projectId,
        accountId,
      );
      requirePermission(role, "read");
      const now = this.now();
      const row = await this.lock(projectId, requestId, accountId);
      this.requireOpen(
        row,
        action === "withdraw" ? "pending" : "approved",
        expectedVersion,
        now,
      );
      await this.move(row, now, {
        state: action === "withdraw" ? "withdrawn" : "released",
      });
      return this.read(projectId, requestId, now);
    });
  }

  /** What Start needs before it looks up the source and launch grant. */
  async startContext(projectId: string, accountId: string, requestId: string) {
    const result = await this.database.query<Row>(
      `SELECT r.service, r.provider_id, r.batch_id, r.source_id
       FROM project_paid_service_requests r
       WHERE r.id = $1 AND r.project_id = $2 AND r.requested_by = $3`,
      [requestId, projectId, accountId],
    );
    const row = result.rows[0];
    if (!row) throw new PaidServiceRequestNotFoundError();
    return {
      service: row.service as RequestService,
      providerId: String(row.provider_id),
      sourceId: String(row.source_id),
      batchId: row.batch_id ? String(row.batch_id) : undefined,
    };
  }

  /** Commits "estimate rose" by itself, so the later refusal keeps it. */
  async endIfEstimateRose(
    projectId: string,
    accountId: string,
    claim: PaidStartClaim,
  ): Promise<void> {
    const refusal = await this.database.transaction(async () => {
      await lockPaidServiceMembership(this.database, projectId, accountId);
      const now = this.now();
      const row = await this.lock(projectId, claim.requestId, accountId);
      if (currentState(row, now) !== "approved") return undefined;
      const estimate = await this.startEstimate(row, claim.durationMs);
      const maximum = Number(row.maximum_micros);
      if (estimate === null || estimate <= maximum) return undefined;
      await this.move(row, now, { state: "estimate_rose" });
      return estimateRose(estimate, maximum);
    });
    if (refusal) throw refusal;
  }

  /** Inside the batch transaction, with the project and member locked.
   * A repeated Start returns the batch it already made. */
  async claimStart(
    projectId: string,
    accountId: string,
    claim: PaidStartClaim,
  ): Promise<{ batchId: string } | { row: Row }> {
    const now = this.now();
    const row = await this.lock(projectId, claim.requestId, accountId);
    if (row.state === "started" && row.batch_id)
      return { batchId: String(row.batch_id) };
    this.requireOpen(row, "approved", claim.expectedVersion, now);
    if (
      claim.consentAccepted !== true ||
      claim.disclosureVersion !== Number(row.disclosure_version)
    )
      throw new PaidServiceRequestError(
        "paid_estimate_changed",
        "Review and accept the provider disclosure before starting.",
      );
    const role = await this.requireRequester(row);
    await this.requireAskable(projectId, role, row.service as RequestService);
    await this.requireSource(projectId, String(row.source_id));
    const estimate = await this.startEstimate(row, claim.durationMs);
    if (estimate === null)
      throw new MonthlyLimitReachedError("paid_estimate_unavailable", null);
    if (estimate > Number(row.maximum_micros))
      throw estimateRose(estimate, Number(row.maximum_micros));
    requireShownEstimate(estimate, claim.estimateMicros);
    const spending = await readSpending(
      this.database,
      projectId,
      now,
      String(row.id),
    );
    if (!fitsEstimate(spending, Number(row.maximum_micros)))
      throw new MonthlyLimitReachedError(
        spending.uncertainOutstanding
          ? "paid_estimate_unavailable"
          : "monthly_limit_reached",
        estimate,
        isProducer(role) && !spending.uncertainOutstanding
          ? (spending.remainingMicros ?? undefined)
          : undefined,
      );
    return { row };
  }

  async markStarted(requestId: string, batchId: string): Promise<void> {
    await this.database.query(
      `UPDATE project_paid_service_requests
       SET state = 'started', batch_id = $2, version = version + 1, updated_at = $3
       WHERE id = $1 AND state = 'approved'`,
      [requestId, batchId, this.now().toISOString()],
    );
  }

  /** The one-source job this approval covers, built only from what was approved. */
  async startWork(
    projectId: string,
    accountId: string,
    claim: PaidStartClaim,
  ): Promise<{
    name: string;
    options: BatchOptions;
    item: BatchPreflightItem;
  }> {
    const result = await this.database.query<Row>(
      `SELECT r.*, v.youtube_video_id, v.canonical_url, v.title, v.channel,
              v.source_language, v.source_provider, v.provider_media_id
       FROM project_paid_service_requests r JOIN videos v ON v.id = r.source_id
       WHERE r.id = $1 AND r.project_id = $2 AND r.requested_by = $3`,
      [claim.requestId, projectId, accountId],
    );
    const row = result.rows[0];
    if (!row) throw new PaidServiceRequestNotFoundError();
    if (!row.youtube_video_id || !row.canonical_url || !row.title)
      throw sourceUnavailable();
    const transcription = row.service === "transcription";
    return {
      name: `Approved ${String(row.service)}: ${String(row.title)}`
        .slice(0, 160)
        .trim(),
      options: {
        targetLanguage: String(row.target_language),
        transcriptionProfile: "default",
        sourcePolicy: transcription ? "force-generate" : "prefer-existing",
        executionLocation: "local",
        priority: "normal",
        ...(transcription
          ? {
              transcriptionExecutionPolicy: {
                schemaVersion: 1 as const,
                execution: "cloud" as const,
                providerId: String(row.provider_id),
                fallback: row.fallback as "local" | "none",
              },
              ...(claim.consentAccepted === true &&
              claim.disclosureVersion !== undefined
                ? {
                    transcriptionConsent: {
                      providerId: String(row.provider_id),
                      service: "transcription" as const,
                      disclosureVersion: claim.disclosureVersion,
                      consentAccepted: true as const,
                    },
                  }
                : {}),
            }
          : {
              translationConsent: {
                provider: String(row.provider_id),
                disclosureVersion: Number(row.disclosure_version),
                transcriptTextTransferAccepted: true as const,
              },
            }),
      },
      item: {
        inputIndex: 0,
        input: String(row.canonical_url),
        status: "ready",
        processingNeed: "transcription",
        catalogVideoId: String(row.source_id),
        canonicalUrl: String(row.canonical_url),
        sourceIdentity: {
          schemaVersion: 1,
          provider: "youtube",
          providerMediaId: String(row.youtube_video_id),
          canonicalUrl: String(row.canonical_url),
        },
        title: String(row.title),
        ...(row.channel ? { channel: String(row.channel) } : {}),
        ...(claim.durationMs === undefined
          ? {}
          : { durationMs: claim.durationMs }),
        ...(row.source_language
          ? { sourceLanguage: String(row.source_language) }
          : {}),
      },
    };
  }

  private async startEstimate(row: Row, durationMs: number | undefined) {
    const service = row.service as RequestService;
    const provider = await this.requireProvider(
      String(row.provider_id),
      service,
    );
    const quantity = quantityFor(service, durationMs);
    return quantity === null
      ? null
      : estimateMicros(provider.pricing, quantity, service);
  }

  /** Off, not set up and Viewer block asking; needing approval does not. */
  private async requireAskable(
    projectId: string,
    role: ProjectRole | undefined,
    service: RequestService,
  ) {
    const decision = await readPaidUseDecision(
      this.database,
      projectId,
      role,
      service,
    );
    if (decision !== "allowed" && decision !== "approval_required")
      throw new PaidServiceNotAllowedError(decision);
    requirePermission(role, "write");
  }

  private async requireSource(projectId: string, sourceId: string) {
    const result = await this.database.query(
      `SELECT 1 FROM project_videos pv JOIN videos v ON v.id = pv.video_id
       WHERE pv.project_id = $1 AND pv.video_id = $2
         AND pv.dismissed_at IS NULL AND v.youtube_video_id IS NOT NULL`,
      [projectId, sourceId],
    );
    if (!result.rows[0]) throw sourceUnavailable();
  }

  private async requireProvider(providerId: string, service: RequestService) {
    const result = await this.database.query<Row>(
      `SELECT display_name, pricing, disclosure FROM language_service_providers
       WHERE id = $1 AND service = $2 AND state = 'enabled'`,
      [providerId, service],
    );
    const row = result.rows[0];
    if (!row) throw new PaidServiceNotAllowedError("not_set_up");
    const json = (value: unknown) =>
      typeof value === "string" ? (JSON.parse(value) as unknown) : value;
    return {
      display_name: String(row.display_name),
      pricing: json(row.pricing),
      disclosureVersion: Number(
        (json(row.disclosure) as { version: number }).version,
      ),
    };
  }

  private async requireRequester(row: Row): Promise<ProjectRole> {
    const result = await this.database.query<{ role: ProjectRole }>(
      `SELECT m.role FROM project_members m
       JOIN project_paid_service_requests r ON r.id = $1
         AND m.project_id = r.project_id AND m.user_id = r.requested_by
         AND m.created_at = r.member_since`,
      [row.id],
    );
    const role = result.rows[0]?.role;
    if (!role || role === "viewer")
      throw new PaidServiceNotAllowedError("not_for_viewers");
    return role;
  }

  /** Someone else's request looks the same as one that does not exist. */
  private async lock(
    projectId: string,
    requestId: string,
    requestedBy?: string,
  ): Promise<Row> {
    const result = await this.database.query<Row>(
      `SELECT * FROM project_paid_service_requests
       WHERE id = $1 AND project_id = $2
         AND ($3::uuid IS NULL OR requested_by = $3) FOR UPDATE`,
      [requestId, projectId, requestedBy ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new PaidServiceRequestNotFoundError();
    return row;
  }

  private requireOpen(
    row: Row,
    from: "pending" | "approved",
    expectedVersion: number,
    now: Date,
  ) {
    const state = currentState(row, now);
    if (state !== from || Number(row.version) !== expectedVersion)
      throw notOpen(state);
  }

  private async move(
    row: Row,
    now: Date,
    to: {
      state: Exclude<
        PaidServiceRequestState,
        "expired" | "started" | "pending"
      >;
      decidedBy?: string;
      message?: string;
      expiresAt?: string;
    },
  ) {
    await this.database.query(
      `UPDATE project_paid_service_requests
       SET state = $2, version = version + 1, updated_at = $3,
           decided_by = COALESCE($4, decided_by),
           decided_at = CASE WHEN $4::uuid IS NULL THEN decided_at ELSE $3 END,
           decision_message = COALESCE($5, decision_message),
           expires_at = COALESCE($6, expires_at)
       WHERE id = $1`,
      [
        row.id,
        to.state,
        now.toISOString(),
        to.decidedBy ?? null,
        to.message ?? null,
        to.expiresAt ?? null,
      ],
    );
  }

  private async read(projectId: string, requestId: string, now: Date) {
    const result = await this.database.query<Row>(
      `SELECT ${requestColumns} ${requestJoins}
       WHERE r.id = $1 AND r.project_id = $2`,
      [requestId, projectId],
    );
    if (!result.rows[0]) throw new PaidServiceRequestNotFoundError();
    return mapRequest(result.rows[0], now);
  }
}

function sourceUnavailable() {
  return new PaidServiceRequestError(
    "paid_request_source_unavailable",
    "This source is not available for paid work in this project.",
  );
}

export type JobPaidRequest = {
  id: string;
  maximumMicros: number;
  /** Started, not yet spent on other work, by someone who may still use it. */
  usable: boolean;
};

/** The approval behind a claimed job, found through the job's own batch so a
 * replacement job in that batch still has it. Call with the project locked. */
export async function findJobPaidRequest(
  database: CloudDatabase,
  input: {
    jobId: string | undefined;
    projectId: string;
    accountId: string;
    providerId: string;
    service: RequestService;
    operationId: string;
  },
): Promise<JobPaidRequest | undefined> {
  if (!input.jobId) return undefined;
  const result = await database.query<Row>(
    `SELECT r.id, r.maximum_micros,
            (r.state = 'started' AND r.requested_by = $3 AND r.provider_id = $4
              AND (r.operation_id IS NULL OR r.operation_id = $6)
              AND ${requesterEligible}) AS usable
     FROM project_paid_service_requests r
     JOIN jobs j ON j.project_id = r.project_id
       AND j.payload->>'batchId' = r.batch_id::text
     WHERE j.id = $1 AND r.project_id = $2 AND r.service = $5`,
    [
      input.jobId,
      input.projectId,
      input.accountId,
      input.providerId,
      input.service,
      input.operationId,
    ],
  );
  const row = result.rows[0];
  return row
    ? {
        id: String(row.id),
        maximumMicros: Number(row.maximum_micros),
        usable: row.usable === true,
      }
    : undefined;
}

/** Retry and a confirmed language put a stopped job back in line, and its hold
 * with it. Lock the project and check the money first, or it would take what a
 * Producer has since approved for someone else. Call before other row locks. */
export async function requireRevivedHoldFits(
  database: CloudDatabase,
  projectId: string,
  now: () => Date,
  stopped: { batchId: string } | { itemId: string },
): Promise<void> {
  const byBatch = "batchId" in stopped;
  const find = () =>
    database.query<Row>(
      `SELECT r.id, r.maximum_micros, r.estimate_micros
       FROM project_paid_service_requests r
       JOIN transcription_batch_items i ON i.batch_id = r.batch_id
       WHERE r.project_id = $1 AND r.state = 'started' AND r.operation_id IS NULL
         AND i.state IN ('failed', 'blocked', 'needs_language_confirmation')
         AND ${byBatch ? "i.batch_id" : "i.id"} = $2`,
      [projectId, byBatch ? stopped.batchId : stopped.itemId],
    );
  if (!(await find()).rows[0]) return;
  await database.query(
    "SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE",
    [projectId],
  );
  const row = (await find()).rows[0];
  if (!row) return;
  const spending = await readSpending(
    database,
    projectId,
    now(),
    String(row.id),
  );
  if (!fitsEstimate(spending, Number(row.maximum_micros)))
    throw new MonthlyLimitReachedError(
      spending.uncertainOutstanding
        ? "paid_estimate_unavailable"
        : "monthly_limit_reached",
      Number(row.estimate_micros),
    );
}

/** The measured work is above the approved maximum: free the money for good. */
export async function endPaidRequestAsRose(
  database: CloudDatabase,
  requestId: string,
  now: string,
): Promise<void> {
  await database.query(
    `UPDATE project_paid_service_requests
     SET state = 'estimate_rose', version = version + 1, updated_at = $2
     WHERE id = $1 AND state = 'started' AND operation_id IS NULL`,
    [requestId, now],
  );
}

/** Spend the approval on its one operation; that operation now holds the money. */
export async function spendPaidRequest(
  database: CloudDatabase,
  requestId: string,
  operationId: string,
): Promise<void> {
  await database.query(
    `UPDATE project_paid_service_requests SET operation_id = $2
     WHERE id = $1 AND operation_id IS NULL`,
    [requestId, operationId],
  );
}
