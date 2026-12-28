import { requirePermission } from "@research-video/auth";
import {
  MonthlyPaidServiceLimitSchema,
  PaidServiceEntrySchema,
  PaidServicePolicySchema,
  PaidServiceSchema,
  ProjectPaidServicesSchema,
  UpdatePaidServicePolicySchema,
  type BatchOptions,
  type BatchPreflightItem,
  type PaidService,
  type PaidServiceEntry,
  type ProjectRole,
  type ProjectPaidServices,
  type UpdatePaidServicePolicy,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

import { CatalogConflictError } from "./catalog-errors.ts";
import { LanguageServiceControlPlane } from "./language-services.ts";
import {
  estimateBatchPaidWork,
  isNewBatchWork,
  isProducer,
  MonthlyLimitReachedError,
  projectBatchBudget,
  projectSpending,
  readSpending,
} from "./paid-service-limit.ts";
import { countPendingPaidRequests } from "./paid-service-requests.ts";
import {
  decidePaidUse,
  lockPaidServiceMembership,
  DEFAULT_PAID_SERVICE_POLICIES,
} from "./paid-service-policy.ts";

/** Internal store: callers authenticate and check membership before reads.
 * All queries share the caller's transaction and connection. */
export class PaidServiceStore {
  constructor(private readonly database: CloudDatabase) {}

  async readProject(
    projectId: string,
    role: ProjectRole,
    now?: Date,
    personalRole: ProjectRole | null = role,
  ): Promise<ProjectPaidServices> {
    const rows = await this.database.query(
      "SELECT service, policy, version FROM project_paid_service_policies WHERE project_id = $1",
      [projectId],
    );
    const providers = await new LanguageServiceControlPlane(
      this.database,
    ).listEnabledProviders();
    const services = PaidServiceSchema.options.map((service) => {
      const row = rows.rows.find((candidate) => candidate.service === service);
      const policy = row
        ? PaidServicePolicySchema.parse(row.policy)
        : DEFAULT_PAID_SERVICE_POLICIES[service];
      const provider =
        providers.find((candidate) => candidate.service === service) ?? null;
      return PaidServiceEntrySchema.parse({
        service,
        policy,
        version: row ? Number(row.version) : 0,
        provider,
        forYou: decidePaidUse(
          personalRole,
          policy,
          service === "narration" || provider !== null,
        ),
      });
    });
    const snapshot = now
      ? await readSpending(this.database, projectId, now)
      : undefined;
    const canEdit = isProducer(role);
    return ProjectPaidServicesSchema.parse({
      services,
      canEdit,
      ...(snapshot
        ? {
            monthlyLimit: MonthlyPaidServiceLimitSchema.parse({
              limitMicros: snapshot.limitMicros,
              currency: "USD",
              version: snapshot.version,
              canEdit,
            }),
            ...(canEdit
              ? {
                  spending: projectSpending(snapshot, role).spending,
                  pendingRequestCount: await countPendingPaidRequests(
                    this.database,
                    projectId,
                  ),
                }
              : {}),
          }
        : {}),
    });
  }

  async estimateBatch(
    projectId: string,
    role: ProjectRole,
    items: readonly BatchPreflightItem[],
    options: BatchOptions,
    now: Date,
    refuse: boolean,
  ) {
    const snapshot = await readSpending(this.database, projectId, now);
    const providers = await new LanguageServiceControlPlane(
      this.database,
    ).listEnabledProviders();
    const estimate = estimateBatchPaidWork(items, options, providers);
    // Metadata can say translation is unnecessary even when the actual
    // transcript needs it. Refuse a paid start when no estimate was available.
    if (
      refuse &&
      options.translationConsent &&
      estimate === null &&
      items.some(isNewBatchWork)
    )
      throw new MonthlyLimitReachedError("paid_estimate_unavailable", null);
    return projectBatchBudget(snapshot, role, estimate, refuse);
  }

  async update(
    projectId: string,
    accountId: string,
    serviceInput: PaidService,
    input: UpdatePaidServicePolicy,
    now: string,
    authorizeManager?: () => Promise<ProjectRole>,
  ): Promise<PaidServiceEntry> {
    const service = PaidServiceSchema.parse(serviceInput);
    const { policy, expectedVersion } =
      UpdatePaidServicePolicySchema.parse(input);
    return this.database.transaction(async () => {
      const role = authorizeManager
        ? await authorizeManager()
        : await lockPaidServiceMembership(this.database, projectId, accountId);
      requirePermission(role, "manage_project");
      const values = [projectId, service, policy, accountId, now];
      const result =
        expectedVersion === 0
          ? await this.database.query(
              `INSERT INTO project_paid_service_policies
                 (project_id, service, policy, version, updated_by, updated_at)
               VALUES ($1,$2,$3,1,$4,$5)
               ON CONFLICT (project_id, service) DO NOTHING
               RETURNING version`,
              values,
            )
          : await this.database.query(
              `UPDATE project_paid_service_policies
               SET policy=$3, version=version+1, updated_by=$4, updated_at=$5
               WHERE project_id=$1 AND service=$2 AND version=$6
                 AND version < 2147483647
               RETURNING version`,
              [...values, expectedVersion],
            );
      if (!result.rows[0])
        throw new CatalogConflictError(
          "Paid service policy version is stale or exhausted; reload before trying again.",
        );
      const personalRole = authorizeManager
        ? ((await lockPaidServiceMembership(
            this.database,
            projectId,
            accountId,
          )) ?? null)
        : role;
      const updated = (
        await this.readProject(projectId, role, undefined, personalRole)
      ).services.find((entry) => entry.service === service);
      if (!updated) throw new Error("Saved paid service policy is missing.");
      return updated;
    });
  }
}
