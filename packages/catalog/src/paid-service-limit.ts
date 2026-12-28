import { requirePermission } from "@research-video/auth";
import {
  MonthlyPaidServiceLimitSchema,
  PaidServiceEstimateSchema,
  languagesEquivalent,
  type BatchOptions,
  type BatchPreflightItem,
  type CloudProviderDescriptor,
  PaidServiceBudgetDenialDetailsSchema,
  PaidServiceSpendingSchema,
  ProviderPricingScheduleSchema,
  UpdatePaidServiceLimitSchema,
  type MonthlyPaidServiceLimit,
  type PaidServiceBudgetDenialDetails,
  type PaidServiceSpending,
  type ProjectRole,
  type ProviderPricingSchedule,
  type UpdatePaidServiceLimit,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

import { lockPaidServiceMembership } from "./paid-service-policy.ts";

export const ESTIMATED_TRANSLATION_CHARS_PER_SECOND = 25;

export function durationSeconds(ms: number | null | undefined): number {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0
    ? Math.ceil(ms / 1000)
    : 0;
}

/** Shared rounding for reservation and actual recorded usage. */
export function pricedQuantityMicros(
  pricing: ProviderPricingSchedule,
  quantity: number,
): number {
  const result = Math.ceil(
    (quantity / pricing.quantity) * pricing.amountMicros,
  );
  if (
    !Number.isFinite(quantity) ||
    quantity < 0 ||
    !Number.isSafeInteger(result) ||
    result < 0
  )
    throw new RangeError("Invalid priced quantity");
  return result;
}

export function estimateMicros(
  pricing: unknown,
  quantity: number,
  service: "transcription" | "translation",
): number | null {
  const parsed = ProviderPricingScheduleSchema.safeParse(pricing);
  if (
    !parsed.success ||
    parsed.data.currency !== "USD" ||
    parsed.data.unit !==
      (service === "transcription" ? "audio_seconds" : "characters") ||
    !Number.isSafeInteger(quantity) ||
    quantity < 0 ||
    (service === "transcription" && quantity === 0)
  )
    return null;
  try {
    return pricedQuantityMicros(parsed.data, quantity);
  } catch {
    return null;
  }
}

export function monthBounds(now: Date): [string, string] {
  const start = new Date(now);
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return [start.toISOString(), end.toISOString()];
}

export function computeSpending(
  limitMicros: number | null,
  spentMicros: number,
  heldMicros: number,
): PaidServiceSpending {
  for (const n of [
    spentMicros,
    heldMicros,
    ...(limitMicros === null ? [] : [limitMicros]),
  ])
    if (!Number.isSafeInteger(n) || n < 0)
      throw new RangeError("Invalid spending");
  const committed = BigInt(spentMicros) + BigInt(heldMicros);
  const remainingMicros =
    limitMicros === null ? null : Number(BigInt(limitMicros) - committed);
  if (remainingMicros !== null && !Number.isSafeInteger(remainingMicros))
    throw new RangeError("Invalid remaining");
  return {
    limitMicros,
    spentMicros,
    heldMicros,
    remainingMicros,
    warning: limitMicros !== null && committed * 5n >= BigInt(limitMicros) * 4n,
  };
}

export function fitsEstimate(
  spending: PaidServiceSpending & { uncertainOutstanding?: boolean },
  estimate: number | null,
  uncertainOutstanding = false,
): boolean {
  return (
    spending.remainingMicros === null ||
    (!uncertainOutstanding &&
      !spending.uncertainOutstanding &&
      estimate !== null &&
      Number.isSafeInteger(estimate) &&
      estimate >= 0 &&
      estimate <= spending.remainingMicros)
  );
}

export type BudgetDenial =
  "monthly_limit_reached" | "paid_estimate_unavailable";
export class MonthlyLimitReachedError extends Error {
  readonly statusCode = 409;
  readonly retryable = false;
  readonly details: PaidServiceBudgetDenialDetails;

  constructor(
    readonly code: BudgetDenial,
    estimateMicros: number | null,
    producerRemaining?: number,
  ) {
    super(
      code === "monthly_limit_reached"
        ? "This project's monthly limit for paid services is reached. Use the free local route instead."
        : "The paid service estimate is unavailable. Use the free local route instead.",
    );
    this.name = "MonthlyLimitReachedError";
    this.details = PaidServiceBudgetDenialDetailsSchema.parse({
      freeRoute: "local",
      estimateMicros,
      fits: false,
      ...(producerRemaining === undefined
        ? {}
        : { remainingMicros: producerRemaining }),
    });
  }
}

export function isProducer(role: ProjectRole): boolean {
  return role === "owner" || role === "administrator";
}

/** Never spread the internal snapshot into a public response. */
export function projectSpending(
  spending: PaidServiceSpending,
  role: ProjectRole,
) {
  if (!isProducer(role)) return { limitMicros: spending.limitMicros };
  return {
    limitMicros: spending.limitMicros,
    spending: PaidServiceSpendingSchema.parse({
      limitMicros: spending.limitMicros,
      spentMicros: spending.spentMicros,
      heldMicros: spending.heldMicros,
      remainingMicros: spending.remainingMicros,
      warning: spending.warning,
      ...(spending.byService === undefined
        ? {}
        : { byService: spending.byService }),
    }),
  };
}

/** PostgreSQL returns bigint/numeric as strings; PGlite may return numbers. */
function micros(value: unknown): number {
  if (
    typeof value !== "number" &&
    typeof value !== "bigint" &&
    !(typeof value === "string" && /^\d+$/.test(value))
  )
    throw new RangeError("Invalid stored spending");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError("Invalid stored spending");
  return n;
}

export type SpendingSnapshot = PaidServiceSpending & {
  version: number;
  uncertainOutstanding: boolean;
};

/** Caller authorizes reads. Hard admission callers must hold the project lock.
 * All aggregates and limit are from the same SQL statement snapshot. */
export async function readSpending(
  db: CloudDatabase,
  projectId: string,
  now: Date,
  /** A request being started or paid for must not count against itself. */
  exceptRequestId?: string,
): Promise<SpendingSnapshot> {
  const [start, end] = monthBounds(now);
  const result = await db.query(
    `WITH spent AS (
       SELECT u.service,
         COALESCE(SUM(u.estimated_cost_micros) FILTER (WHERE u.pricing_snapshot->>'currency'='USD'),0) AS micros,
         COUNT(*) FILTER (WHERE (u.pricing_snapshot->>'currency') IS DISTINCT FROM 'USD') AS unknown_count
       FROM cloud_provider_usage u
       JOIN cloud_provider_operations o ON o.id=u.operation_id
       WHERE o.project_id=$1 AND u.recorded_at >= $2::timestamptz AND u.recorded_at < $3::timestamptz
       GROUP BY u.service
     ), holds(service, micros) AS (
       -- An operation whose job stopped without a final answer may still be
       -- charged, so it counts for the month it began, then stops. Retry can
       -- still recover it. A translation runs inside one request, so an old
       -- open one was cut off.
       SELECT o.service, o.hold_micros FROM cloud_provider_operations o
       WHERE o.project_id=$1 AND o.state IN ('staging','submitted','running')
         AND NOT (o.created_at < $2::timestamptz AND (
           (o.service='translation'
             AND o.created_at < $4::timestamptz - interval '1 day')
           OR EXISTS (SELECT 1 FROM jobs j
             WHERE j.id=o.id AND j.state IN ('failed','canceled'))))
       UNION ALL
       -- An approval holds its maximum until its own operation takes over, it
       -- expires, or its job can no longer reach the paid step.
       SELECT r.service, r.maximum_micros FROM project_paid_service_requests r
       JOIN project_members m ON m.project_id=r.project_id AND m.user_id=r.requested_by
         AND m.role<>'viewer' AND m.created_at=r.member_since
       WHERE r.project_id=$1 AND r.id IS DISTINCT FROM $5::uuid
         AND r.operation_id IS NULL
         AND ((r.state='approved' AND r.expires_at > $4::timestamptz)
           OR (r.state='started' AND EXISTS (
             SELECT 1 FROM transcription_batch_items i
             LEFT JOIN jobs j ON j.id=i.job_id
             WHERE i.batch_id=r.batch_id
               AND (j.id IS NULL OR j.state NOT IN ('complete','failed','canceled'))
               AND (i.state IN ('queued','resolving','acquiring','transcribing',
                                'translating','aligning','uploading')
                 OR (i.state IN ('needs_language_confirmation','blocked')
                   AND r.expires_at > $4::timestamptz)))))
     ), held AS (
       SELECT service, COALESCE(SUM(micros),0) AS micros,
         COUNT(*) FILTER (WHERE micros IS NULL) AS unknown_count
       FROM holds GROUP BY service
     ), services(service) AS (VALUES ('transcription'), ('translation'), ('narration'))
     SELECT services.service, l.limit_micros, COALESCE(l.version,0) AS version,
       COALESCE(spent.micros,0) AS spent_micros, COALESCE(held.micros,0) AS held_micros,
       COALESCE(spent.unknown_count,0) + COALESCE(held.unknown_count,0) AS unknown_count
     FROM services LEFT JOIN spent USING(service) LEFT JOIN held USING(service)
     LEFT JOIN project_paid_service_limits l ON l.project_id=$1`,
    [projectId, start, end, now.toISOString(), exceptRequestId ?? null],
  );
  const first = result.rows[0];
  if (!first) throw new Error("Missing spending snapshot");
  const byService = {
    transcription: { spentMicros: 0, heldMicros: 0 },
    translation: { spentMicros: 0, heldMicros: 0 },
    narration: { spentMicros: 0, heldMicros: 0 },
  };
  let uncertainOutstanding = false;
  for (const row of result.rows) {
    const service = row.service;
    if (
      service !== "transcription" &&
      service !== "translation" &&
      service !== "narration"
    )
      throw new Error("Invalid spending service");
    byService[service] = {
      spentMicros: micros(row.spent_micros),
      heldMicros: micros(row.held_micros),
    };
    uncertainOutstanding ||= micros(row.unknown_count) > 0;
  }
  const totals = Object.values(byService);
  return {
    ...computeSpending(
      first.limit_micros === null ? null : micros(first.limit_micros),
      totals.reduce((n, s) => n + s.spentMicros, 0),
      totals.reduce((n, s) => n + s.heldMicros, 0),
    ),
    version: micros(first.version),
    uncertainOutstanding,
    byService,
  };
}

export class PaidServiceLimitVersionConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "version_conflict";
  constructor() {
    super(
      "Paid service limit version is stale or exhausted; reload before trying again.",
    );
  }
}

/** Explicit null saves persist the version, unlike a never-saved limit. */
export async function updateMonthlyLimit(
  db: CloudDatabase,
  projectId: string,
  accountId: string,
  input: UpdatePaidServiceLimit,
  now: string,
  authorizeManager?: () => Promise<ProjectRole>,
): Promise<MonthlyPaidServiceLimit> {
  const { limitMicros, expectedVersion } =
    UpdatePaidServiceLimitSchema.parse(input);
  return db.transaction(async () => {
    const role = authorizeManager
      ? await authorizeManager()
      : await lockPaidServiceMembership(db, projectId, accountId);
    requirePermission(role, "manage_project");
    const values = [projectId, limitMicros, accountId, now];
    const result =
      expectedVersion === 0
        ? await db.query(
            `INSERT INTO project_paid_service_limits
           (project_id, limit_micros, updated_by, updated_at)
         VALUES ($1,$2,$3,$4) ON CONFLICT (project_id) DO NOTHING
         RETURNING limit_micros, currency, version`,
            values,
          )
        : await db.query(
            `UPDATE project_paid_service_limits
         SET limit_micros=$2, updated_by=$3, updated_at=$4, version=version+1
         WHERE project_id=$1 AND version=$5 AND version < 2147483647
         RETURNING limit_micros, currency, version`,
            [...values, expectedVersion],
          );
    const row = result.rows[0];
    if (!row) throw new PaidServiceLimitVersionConflictError();
    return MonthlyPaidServiceLimitSchema.parse({
      limitMicros: row.limit_micros === null ? null : micros(row.limit_micros),
      currency: row.currency,
      version: micros(row.version),
      canEdit: true,
    });
  });
}

export function isNewBatchWork(item: BatchPreflightItem): boolean {
  return item.status === "ready" && item.processingNeed === "transcription";
}

/** Only new, deduplicated work contributes to the advisory estimate. */
export function estimateBatchPaidWork(
  items: readonly BatchPreflightItem[],
  options: BatchOptions,
  providers: readonly CloudProviderDescriptor[],
): { estimateMicros: number | null } | null {
  let total = 0;
  let paid = false;
  let unknown = false;
  const add = (
    service: "transcription" | "translation",
    providerId: string | undefined,
    quantity: number,
  ) => {
    paid = true;
    const provider = providers.find(
      (p) => p.id === providerId && p.service === service,
    );
    const amount = estimateMicros(provider?.pricing, quantity, service);
    if (amount === null || !Number.isSafeInteger(total + amount))
      unknown = true;
    else total += amount;
  };
  const newWork = items.filter(isNewBatchWork);
  const transcriptionProvider =
    options.transcriptionExecutionPolicy?.execution === "cloud"
      ? options.transcriptionExecutionPolicy.providerId
      : undefined;
  // A translation grant covers the whole batch. If we can issue one, include
  // every new item: the source language in metadata can be wrong.
  const estimateTranslation =
    transcriptionProvider !== undefined ||
    newWork.some(
      (item) =>
        !item.sourceLanguage ||
        !languagesEquivalent(item.sourceLanguage, options.targetLanguage),
    );
  const translation = estimateTranslation
    ? options.translationConsent
    : undefined;
  for (const item of newWork) {
    const seconds = durationSeconds(item.durationMs);
    if (transcriptionProvider !== undefined)
      add("transcription", transcriptionProvider, seconds);
    if (translation)
      add(
        "translation",
        translation.provider,
        seconds === 0
          ? -1
          : // Exact duration, rounded up once: ceil(durationSeconds * 25).
            Math.ceil(
              (item.durationMs! * ESTIMATED_TRANSLATION_CHARS_PER_SECOND) /
                1000,
            ),
      );
  }
  return paid ? { estimateMicros: unknown ? null : total } : null;
}

export function projectBatchBudget(
  snapshot: SpendingSnapshot,
  role: ProjectRole,
  estimate: ReturnType<typeof estimateBatchPaidWork>,
  refuse: boolean,
) {
  const producer = isProducer(role);
  const paidEstimate =
    estimate === null
      ? null
      : PaidServiceEstimateSchema.parse({
          currency: "USD",
          estimateMicros: estimate.estimateMicros,
          // Nothing paid starts without an estimate, even with No limit.
          fits:
            estimate.estimateMicros !== null &&
            fitsEstimate(snapshot, estimate.estimateMicros),
          ...(producer ? { warning: snapshot.warning } : {}),
        });
  if (refuse && paidEstimate && !paidEstimate.fits) {
    throw new MonthlyLimitReachedError(
      paidEstimate.estimateMicros === null || snapshot.uncertainOutstanding
        ? "paid_estimate_unavailable"
        : "monthly_limit_reached",
      paidEstimate.estimateMicros,
      producer && !snapshot.uncertainOutstanding
        ? (snapshot.remainingMicros ?? undefined)
        : undefined,
    );
  }
  return { ...projectSpending(snapshot, role), paidEstimate };
}
