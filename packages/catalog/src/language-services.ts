import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  CloudProviderAccessRequestSchema,
  CloudProviderDescriptorSchema,
  CloudProviderPreferenceSchema,
  CloudProviderSelectionPreferenceSchema,
  CloudProviderServerConfigurationSchema,
  CloudProviderUsageSchema,
  LocalModelCandidateSchema,
  LocalModelEvaluationFindingSchema,
  LocalModelOperationSchema,
  LocalModelSourceSchema,
  LocalModelVersionSchema,
  NormalizedTranscriptSchema,
  languagesEquivalent,
  ProviderPricingScheduleSchema,
  ProjectProviderConsentSchema,
  ProjectProviderConsentEvidenceSchema,
  ProjectProviderLaunchAuthoritySchema,
  type BatchOptions,
  SignedLocalModelCatalogReleaseSchema,
  type AuthenticatedActor,
  type CloudProviderAccessDecision,
  type CloudProviderAccessRequest,
  type CloudProviderDescriptor,
  type CloudProviderPreference,
  type CloudProviderSelectionPreference,
  type UpdateCloudProviderSelectionPreferenceRequest,
  type ClearCloudProviderPreferenceRequest,
  type EvaluateLocalModelCandidateRequest,
  type LocalModelCandidate,
  type LocalModelOperation,
  type LocalModelSource,
  type LocalModelVersion,
  type NormalizedTranscript,
  type ProjectRole,
  type ProjectProviderConsent,
  type ProjectProviderConsentEvidence,
  type RefreshLocalModelSourceRequest,
  type RevokeCloudProviderLaunchGrantRequest,
  type SignedLocalModelCatalogRelease,
  type UpdateCloudProviderConfigurationRequest,
  type UpdateCloudProviderPreferenceRequest,
  type UpdateCloudProviderStateRequest,
  type UpdateLocalModelVersionAvailabilityRequest,
  type UpdateLocalModelSourceRequest,
  type WithdrawCloudProviderAccessRequest,
} from "@research-video/contracts";
import {
  asCloudDatabase,
  type CloudDatabase,
  type CloudDatabaseInput,
  type CloudQueryRow,
} from "@research-video/db-cloud";

import {
  lockPaidServiceMembership,
  PaidServiceNotAllowedError,
  readPaidUseDecision,
  requirePaidServiceAllowed,
} from "./paid-service-policy.ts";
import {
  endPaidRequestAsRose,
  estimateRose,
  approvalUsed,
  findJobPaidRequest,
  spendPaidRequest,
  type JobPaidRequest,
} from "./paid-service-requests.ts";
import {
  estimateMicros,
  fitsEstimate,
  isProducer,
  MonthlyLimitReachedError,
  pricedQuantityMicros,
  readSpending,
} from "./paid-service-limit.ts";
import { requireConfirmedRightsBasis } from "./rights-basis.ts";
export {
  durationSeconds,
  MonthlyLimitReachedError,
} from "./paid-service-limit.ts";

export class LanguageServiceNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "not_found";
}

export class LanguageServiceConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "conflict";
}

export class LanguageServiceInvalidRequestError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_request";
}

/** What the person accepted at Start no longer stands: the provider or its
 * disclosure changed, or the authority was revoked. */
export class PaidTermsChangedError extends Error {
  readonly statusCode = 409;
  readonly code = "paid_terms_changed";
  constructor() {
    super("The provider launch authority is no longer active.");
  }
}

export class LanguageServiceIdempotencyError extends Error {
  readonly statusCode = 409;
  readonly code = "idempotency_conflict";
}

export interface LocalModelCatalogReleaseSigner {
  readonly keyId: string;
  sign(payload: Uint8Array): Promise<string>;
}

export type AdminCloudProvider = {
  descriptor: CloudProviderDescriptor;
  recommended: boolean;
  version: number;
  serverConfiguration?: ReturnType<
    typeof CloudProviderServerConfigurationSchema.parse
  >;
};

export type LocalModelArtifactSource = {
  catalogReleaseId: string;
  versionId: string;
  mirroredArtifactId: string;
  artifactSha256: string;
  artifactByteSize: number;
};

export function deterministicProviderOperationId(
  jobId: string,
  service: "translation" | "transcription",
  providerId: string,
) {
  const hex = createHash("sha256")
    .update(`${jobId}\0${service}\0${providerId}`)
    .digest("hex")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type ProviderOperationStart = {
  operationId: string;
  /** Who is asking now. A worker can run work another member launched, so only
   * this person's own role decides whether a refusal shows what is left. */
  callerId?: string;
  /** Trusted job identity, required to establish lineage of a legacy active row. */
  jobId?: string;
  projectId: string;
  providerId: string;
  service: "translation" | "transcription";
  grantId: string;
  attempt: number;
  /** Trusted quantity, in whole audio seconds or characters. */
  estimatedQuantity: number;
  /** The quantity was counted from the audio or text about to be sent. An
   * approved maximum cannot be checked against a guess. */
  quantityMeasured?: boolean;
  /** The worker has a bound provider recovery that cannot start new work. */
  recoveryOnly?: boolean;
  policySnapshot: unknown;
  inputMode:
    | "text_segments"
    | "object_uri"
    | "direct_upload"
    | "byte_stream"
    | "source_url";
};

type Row = CloudQueryRow;

function mapSelectionPreference(row: Row): CloudProviderSelectionPreference {
  return CloudProviderSelectionPreferenceSchema.parse({
    service: row.service,
    providerId: row.provider_id,
    version: Number(row.version),
    updatedAt: iso(row.updated_at),
  });
}

/** The chosen provider and service, never a preference or historical account
 * approval, determine the consent required for a new batch. */
export function batchProviderConsents(
  options: BatchOptions,
): ProjectProviderConsent[] {
  const consents: ProjectProviderConsent[] = [];
  const policy = options.transcriptionExecutionPolicy;
  if (policy?.execution === "cloud") {
    const consent = options.transcriptionConsent;
    if (
      !consent ||
      consent.providerId !== policy.providerId ||
      consent.service !== "transcription"
    )
      throw new LanguageServiceInvalidRequestError(
        "Explicit consent to the selected transcription provider is required.",
      );
    consents.push(ProjectProviderConsentSchema.parse(consent));
  }
  if (options.translationConsent) {
    consents.push(
      ProjectProviderConsentSchema.parse({
        providerId: options.translationConsent.provider,
        service: "translation",
        disclosureVersion: options.translationConsent.disclosureVersion,
        consentAccepted:
          options.translationConsent.transcriptTextTransferAccepted,
      }),
    );
  }
  return consents;
}

// The Amazon descriptors ship with a zero placeholder. Other providers may
// actually be free. Require a rate the spending ledger can use.
function requireProviderPrice(providerId: string, pricing: unknown) {
  if (providerId !== "amazon-transcribe" && providerId !== "amazon-translate")
    return;
  const service =
    providerId === "amazon-transcribe" ? "transcription" : "translation";
  if (!estimateMicros(pricing, 1, service))
    throw new LanguageServiceInvalidRequestError(
      "Set a positive USD price in the correct units before enabling this service.",
    );
}

/** Call only inside the project admission transaction, with policy or the
 * one-job request already checked. Lock the actual provider until commit. */
async function readProjectProviderConsentEvidence(
  database: CloudDatabase,
  actor: AuthenticatedActor,
  projectId: string,
  input: ProjectProviderConsent,
  now: Date,
): Promise<ProjectProviderConsentEvidence> {
  const consent = ProjectProviderConsentSchema.parse(input);
  const result = await database.query<Row>(
    `SELECT * FROM language_service_providers
       WHERE id = $1 AND service = $2 AND state = 'enabled' FOR SHARE`,
    [consent.providerId, consent.service],
  );
  if (!result.rows[0])
    throw new LanguageServiceInvalidRequestError(
      "The selected provider is not enabled for new work.",
    );
  const provider = mapProviderDescriptor(result.rows[0]);
  requireProviderPrice(provider.id, provider.pricing);
  if (provider.disclosure.version !== consent.disclosureVersion)
    throw new LanguageServiceConflictError(
      "The provider disclosure has changed.",
    );
  return ProjectProviderConsentEvidenceSchema.parse({
    projectId,
    accountId: actor.userId,
    providerId: consent.providerId,
    service: consent.service,
    disclosureVersion: consent.disclosureVersion,
    consentAcceptedAt: now.toISOString(),
  });
}

/** Internal batch writer: the caller has already locked project membership
 * and checked direct policy or claimed the exact approved job. The grant is
 * inserted in the same transaction as its batch, never returned to a client.
 * It lasts as long as that batch: only the batch's own jobs can use it, and
 * the setting, disclosure and limit are checked again right before paid work.
 * So expires_at, which every grant row must have, does not end it (#963). */
export async function insertBatchProviderAuthority(
  database: CloudDatabase,
  actor: AuthenticatedActor,
  projectId: string,
  consent: ProjectProviderConsent,
  now: Date,
  acceptedEstimateMicros?: number,
): Promise<string> {
  const evidence = await readProjectProviderConsentEvidence(
    database,
    actor,
    projectId,
    consent,
    now,
  );
  const grant = ProjectProviderLaunchAuthoritySchema.parse({
    ...evidence,
    id: randomUUID(),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
    version: 1,
  });
  await database.query(
    `INSERT INTO cloud_provider_launch_grants
       (id, provider_id, service, account_id, grant_reference_sha256, issued_at,
        expires_at, project_id, project_disclosure_version, project_consent_accepted_at,
        accepted_estimate_micros)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      grant.id,
      grant.providerId,
      grant.service,
      grant.accountId,
      sha256(randomBytes(32).toString("base64url")),
      grant.issuedAt,
      grant.expiresAt,
      grant.projectId,
      grant.disclosureVersion,
      grant.consentAcceptedAt,
      acceptedEstimateMicros ?? null,
    ],
  );
  return grant.id;
}

export type ProviderOperationTurn = "started" | "in_progress";

type ProviderOperationOutcome = {
  operationId: string;
  /** Absent when nobody saw how the work ended. */
  attempt?: number;
  state: "succeeded" | "failed" | "canceled";
  cleanup: "completed" | "failed";
  sanitizedFailureCode?: string;
  quantity?: number;
  /** Charged, even if the quantity is unknown: then the held estimate counts
   * as spent, so spending is never understated. */
  billed?: boolean;
  /** What a paid translation returned, kept so that no attempt buys it again. */
  result?: PaidTranslationResult;
  reusedFromWorkId?: string;
};

type PaidTranslationResult = {
  sourceSha256: string;
  targetLanguage: string;
  transcript: NormalizedTranscript;
};

/** How long a translation call counts as running after its server last said
 * so. Much longer than a slow database, much shorter than a person's wait. */
const providerCallLeaseMs = 5 * 60_000;
/** Calls begun before this was recorded had no sign of life to read. */
const callEndsAt = `COALESCE(o.call_expires_at, o.created_at + interval '10 minutes')`;
/** Open paid work, aliased `o`, that nobody will come back to. A worker told of
 * a cancel reports the real cost within a minute, so it is given five (#1023). */
const abandoned = (now: string) =>
  `((o.service = 'translation' AND ${callEndsAt} <= ${now})
    OR (o.service = 'transcription' AND EXISTS (
      SELECT 1 FROM jobs job WHERE job.id = o.id AND job.state = 'canceled'
        AND job.updated_at <= ${now} - interval '5 minutes')))`;
const unknownOutcome = (service: string) =>
  ({
    state: service === "translation" ? "failed" : "canceled",
    cleanup: service === "translation" ? "completed" : "failed",
    billed: true,
    sanitizedFailureCode: "outcome_unknown",
  }) as const;

/**
 * Durable, provider-neutral control plane. Project grants never expose a secret;
 * historical account grants retain their original read/receipt behavior.
 */
export class LanguageServiceControlPlane {
  readonly #database: CloudDatabase;

  constructor(
    database: CloudDatabaseInput,
    private readonly now: () => Date = () => new Date(),
    private readonly signer?: LocalModelCatalogReleaseSigner,
  ) {
    this.#database = asCloudDatabase(database);
  }

  async synchronizeDeployedProviders(
    descriptors: readonly CloudProviderDescriptor[],
  ): Promise<void> {
    for (const value of descriptors) {
      const descriptor = CloudProviderDescriptorSchema.parse(value);
      await this.#database.query(
        `INSERT INTO language_service_providers
           (id, service, display_name, adapter_contract_version,
            configuration_revision, capability_revision, supported_languages,
            input_modes, disclosure, pricing, state, recommended, version,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'draft', false, 1, $11, $11)
         ON CONFLICT (id) DO UPDATE SET
           service = EXCLUDED.service,
           display_name = EXCLUDED.display_name,
           adapter_contract_version = EXCLUDED.adapter_contract_version,
           capability_revision = EXCLUDED.capability_revision,
           supported_languages = EXCLUDED.supported_languages,
           input_modes = EXCLUDED.input_modes,
           updated_at = EXCLUDED.updated_at`,
        [
          descriptor.id,
          descriptor.service,
          descriptor.displayName,
          descriptor.adapterContractVersion,
          descriptor.configurationRevision,
          descriptor.capabilityRevision,
          JSON.stringify(descriptor.supportedLanguages),
          JSON.stringify(descriptor.inputModes),
          JSON.stringify(descriptor.disclosure),
          JSON.stringify(descriptor.pricing),
          this.now().toISOString(),
        ],
      );
    }
  }

  async listEnabledProviders(): Promise<CloudProviderDescriptor[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM language_service_providers
       WHERE state = 'enabled' ORDER BY service, recommended DESC, display_name, id`,
    );
    return result.rows.map(mapProviderDescriptor);
  }

  async listAdminProviders(): Promise<AdminCloudProvider[]> {
    const result = await this.#database.query<Row>(
      `SELECT p.*, c.region, c.protected_credential_reference,
              c.version AS configuration_version, c.updated_at AS configuration_updated_at
       FROM language_service_providers p
       LEFT JOIN language_service_provider_server_configurations c
         ON c.provider_id = p.id
       ORDER BY p.service, p.display_name`,
    );
    return result.rows.map((row) => ({
      descriptor: mapProviderDescriptor(row),
      recommended: Boolean(row.recommended),
      version: Number(row.version),
      ...(row.configuration_version === null ||
      row.configuration_version === undefined
        ? {}
        : {
            serverConfiguration: CloudProviderServerConfigurationSchema.parse({
              providerId: row.id,
              ...(row.region ? { region: row.region } : {}),
              ...(row.protected_credential_reference
                ? {
                    protectedCredentialReference:
                      row.protected_credential_reference,
                  }
                : {}),
              version: Number(row.configuration_version),
              updatedAt: iso(row.configuration_updated_at),
            }),
          }),
    }));
  }

  async getProviderRuntimeConfiguration(providerId: string): Promise<{
    region?: string;
    protectedCredentialReference?: string;
    configurationRevision: string;
  }> {
    const result = await this.#database.query<Row>(
      `SELECT provider.configuration_revision, configuration.region,
              configuration.protected_credential_reference
       FROM language_service_providers provider
       LEFT JOIN language_service_provider_server_configurations configuration
         ON configuration.provider_id = provider.id
       WHERE provider.id = $1`,
      [providerId],
    );
    if (!result.rows[0])
      throw new LanguageServiceNotFoundError("Provider not found.");
    return {
      configurationRevision: String(result.rows[0].configuration_revision),
      ...(result.rows[0].region
        ? { region: String(result.rows[0].region) }
        : {}),
      ...(result.rows[0].protected_credential_reference
        ? {
            protectedCredentialReference: String(
              result.rows[0].protected_credential_reference,
            ),
          }
        : {}),
    };
  }

  async updateProviderState(
    actor: AuthenticatedActor,
    providerId: string,
    request: UpdateCloudProviderStateRequest,
  ): Promise<AdminCloudProvider> {
    return this.#mutate(
      actor,
      "provider_state",
      request.idempotencyKey,
      {
        providerId,
        request,
      },
      async () => {
        if (request.recommended === true && request.state !== "enabled") {
          throw new LanguageServiceInvalidRequestError(
            "Only an enabled provider can be recommended.",
          );
        }
        const now = this.now().toISOString();
        if (request.recommended) {
          await this.#database.query(
            `UPDATE language_service_providers
             SET recommended = false, version = version + 1, updated_at = $1
             WHERE service = (SELECT service FROM language_service_providers WHERE id = $2)
               AND id <> $2 AND recommended = true`,
            [now, providerId],
          );
        }
        const updated = await this.#database.query<Row>(
          `UPDATE language_service_providers
         SET state = $1,
             recommended = COALESCE($2, recommended),
             version = version + 1,
             updated_at = $3
         WHERE id = $4 AND version = $5
         RETURNING id`,
          [
            request.state,
            request.recommended ?? null,
            now,
            providerId,
            request.expectedVersion,
          ],
        );
        if (!updated.rows[0])
          await this.#throwMissingOrStaleProvider(providerId);
        return this.#validateUpdatedProvider(providerId);
      },
    );
  }

  async updateProviderConfiguration(
    actor: AuthenticatedActor,
    providerId: string,
    request: UpdateCloudProviderConfigurationRequest,
  ): Promise<AdminCloudProvider> {
    return this.#mutate(
      actor,
      "provider_configuration",
      request.idempotencyKey,
      {
        providerId,
        request,
      },
      async () => {
        const current = await this.#getAdminProvider(providerId);
        if (current.version !== request.expectedVersion) {
          throw new LanguageServiceConflictError(
            "Provider configuration is stale.",
          );
        }
        const now = this.now().toISOString();
        const nextRevision = `admin-${current.version + 1}`;
        const updated = await this.#database.query<Row>(
          `UPDATE language_service_providers
         SET configuration_revision = $1,
             pricing = COALESCE($2, pricing),
             disclosure = COALESCE($3, disclosure),
             version = version + 1,
             updated_at = $4
         WHERE id = $5 AND version = $6 RETURNING version`,
          [
            nextRevision,
            request.pricing ? JSON.stringify(request.pricing) : null,
            request.disclosure ? JSON.stringify(request.disclosure) : null,
            now,
            providerId,
            request.expectedVersion,
          ],
        );
        if (!updated.rows[0])
          throw new LanguageServiceConflictError(
            "Provider configuration is stale.",
          );
        const priorConfigVersion = current.serverConfiguration?.version ?? 0;
        const changesServerConfiguration =
          request.region !== undefined ||
          request.protectedCredentialReference !== undefined;
        if (
          changesServerConfiguration &&
          !current.serverConfiguration &&
          !request.protectedCredentialReference
        ) {
          throw new LanguageServiceInvalidRequestError(
            "A new provider configuration requires a protected credential reference.",
          );
        }
        if (changesServerConfiguration) {
          await this.#database.query(
            `INSERT INTO language_service_provider_server_configurations
           (provider_id, region, protected_credential_reference, version, updated_at)
         VALUES ($1, $2, $3, 1, $4)
         ON CONFLICT (provider_id) DO UPDATE SET
           region = COALESCE(EXCLUDED.region, language_service_provider_server_configurations.region),
           protected_credential_reference = COALESCE(
             EXCLUDED.protected_credential_reference,
             language_service_provider_server_configurations.protected_credential_reference
           ),
           version = language_service_provider_server_configurations.version + 1,
           updated_at = EXCLUDED.updated_at`,
            [
              providerId,
              request.region ?? null,
              request.protectedCredentialReference ??
                current.serverConfiguration?.protectedCredentialReference,
              now,
            ],
          );
        }
        const changedFields = [
          ...(request.region !== undefined ? ["region"] : []),
          ...(request.protectedCredentialReference !== undefined
            ? ["protected_credential_reference"]
            : []),
          ...(request.pricing !== undefined ? ["pricing"] : []),
          ...(request.disclosure !== undefined ? ["disclosure"] : []),
        ];
        await this.#database.query(
          `INSERT INTO language_service_provider_configuration_audits
           (id, provider_id, actor_id, prior_version, next_version,
            changed_fields, reason, changed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            randomUUID(),
            providerId,
            actor.userId,
            priorConfigVersion,
            priorConfigVersion + 1,
            JSON.stringify(changedFields),
            request.reason,
            now,
          ],
        );
        return this.#validateUpdatedProvider(providerId);
      },
    );
  }

  async listAccountAccess(
    actor: AuthenticatedActor,
  ): Promise<CloudProviderAccessRequest[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM cloud_provider_access_requests
       WHERE account_id = $1 ORDER BY created_at DESC`,
      [actor.userId],
    );
    return result.rows.map(mapAccessRequest);
  }

  async getAccountProviderPreferences(
    actor: AuthenticatedActor,
  ): Promise<CloudProviderPreference[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM cloud_provider_account_preferences
       WHERE account_id = $1 AND access_request_id IS NOT NULL ORDER BY service`,
      [actor.userId],
    );
    return result.rows.map((row) =>
      CloudProviderPreferenceSchema.parse({
        service: row.service,
        providerId: row.provider_id,
        accessRequestId: row.access_request_id,
        version: Number(row.version),
        updatedAt: iso(row.updated_at),
      }),
    );
  }

  /** Convenience only: no access request, grant, consent or operation is created. */
  async getAccountProviderSelectionPreferences(
    actor: AuthenticatedActor,
  ): Promise<CloudProviderSelectionPreference[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM cloud_provider_account_preferences
       WHERE account_id = $1 ORDER BY service`,
      [actor.userId],
    );
    return result.rows.map(mapSelectionPreference);
  }

  async updateAccountProviderSelectionPreference(
    actor: AuthenticatedActor,
    service: "translation" | "transcription",
    request: UpdateCloudProviderSelectionPreferenceRequest,
  ): Promise<CloudProviderSelectionPreference> {
    return this.#mutate(
      actor,
      "provider_selection_preference",
      request.idempotencyKey,
      { service, request },
      async () => {
        const provider = await this.#getAdminProvider(request.providerId);
        if (
          provider.descriptor.service !== service ||
          provider.descriptor.state !== "enabled"
        )
          throw new LanguageServiceInvalidRequestError(
            "That provider is not available for this service.",
          );
        const now = this.now().toISOString();
        const result =
          request.expectedVersion === 0
            ? await this.#database.query<Row>(
                `INSERT INTO cloud_provider_account_preferences
                (account_id, service, provider_id, access_request_id, version, updated_at)
               VALUES ($1, $2, $3, NULL, 1, $4)
               ON CONFLICT (account_id, service) DO NOTHING RETURNING *`,
                [actor.userId, service, request.providerId, now],
              )
            : await this.#database.query<Row>(
                `UPDATE cloud_provider_account_preferences
                SET provider_id = $1, access_request_id = NULL,
                    version = version + 1, updated_at = $2
                WHERE account_id = $3 AND service = $4 AND version = $5
                RETURNING *`,
                [
                  request.providerId,
                  now,
                  actor.userId,
                  service,
                  request.expectedVersion,
                ],
              );
        if (!result.rows[0])
          throw new LanguageServiceConflictError(
            "The provider preference is stale; reload before changing it.",
          );
        return mapSelectionPreference(result.rows[0]);
      },
    );
  }

  async updateAccountProviderPreference(
    actor: AuthenticatedActor,
    service: "translation" | "transcription",
    request: UpdateCloudProviderPreferenceRequest,
  ): Promise<CloudProviderPreference> {
    return this.#mutate(
      actor,
      "provider_preference",
      request.idempotencyKey,
      { service, request },
      async () => {
        await this.requireApprovedProviderAccess(
          actor,
          request.providerId,
          service,
        );
        const access = await this.#database.query<Row>(
          `SELECT 1 FROM cloud_provider_access_requests
           WHERE id = $1 AND account_id = $2 AND provider_id = $3
             AND service = $4 AND state = 'approved'`,
          [request.accessRequestId, actor.userId, request.providerId, service],
        );
        if (!access.rows[0])
          throw new LanguageServiceInvalidRequestError(
            "The provider preference requires its exact approved access request.",
          );
        const now = this.now().toISOString();
        const result =
          request.expectedVersion === 0
            ? await this.#database.query<Row>(
                `INSERT INTO cloud_provider_account_preferences
                   (account_id, service, provider_id, access_request_id, version, updated_at)
                 VALUES ($1, $2, $3, $4, 1, $5)
                 ON CONFLICT (account_id, service) DO NOTHING RETURNING *`,
                [
                  actor.userId,
                  service,
                  request.providerId,
                  request.accessRequestId,
                  now,
                ],
              )
            : await this.#database.query<Row>(
                `UPDATE cloud_provider_account_preferences
                 SET provider_id = $1, access_request_id = $2,
                     version = version + 1, updated_at = $3
                 WHERE account_id = $4 AND service = $5 AND version = $6
                 RETURNING *`,
                [
                  request.providerId,
                  request.accessRequestId,
                  now,
                  actor.userId,
                  service,
                  request.expectedVersion,
                ],
              );
        if (!result.rows[0])
          throw new LanguageServiceConflictError(
            "The provider preference is stale; reload before changing it.",
          );
        return CloudProviderPreferenceSchema.parse({
          service: result.rows[0].service,
          providerId: result.rows[0].provider_id,
          accessRequestId: result.rows[0].access_request_id,
          version: Number(result.rows[0].version),
          updatedAt: iso(result.rows[0].updated_at),
        });
      },
    );
  }

  async clearAccountProviderPreference(
    actor: AuthenticatedActor,
    service: "translation" | "transcription",
    request: ClearCloudProviderPreferenceRequest,
  ): Promise<void> {
    await this.#mutate(
      actor,
      "clear_provider_preference",
      request.idempotencyKey,
      { service, request },
      async () => {
        const removed = await this.#database.query<Row>(
          `DELETE FROM cloud_provider_account_preferences
           WHERE account_id = $1 AND service = $2 AND version = $3
           RETURNING account_id`,
          [actor.userId, service, request.expectedVersion],
        );
        if (!removed.rows[0])
          throw new LanguageServiceConflictError(
            "The provider preference is stale; reload before clearing it.",
          );
        return { cleared: true };
      },
    );
  }

  async withdrawProviderAccess(
    actor: AuthenticatedActor,
    requestId: string,
    request: WithdrawCloudProviderAccessRequest,
  ): Promise<CloudProviderAccessRequest> {
    return this.#mutate(
      actor,
      "withdraw_provider_access",
      request.idempotencyKey,
      {
        requestId,
        request,
      },
      async () => {
        const now = this.now().toISOString();
        const result = await this.#database.query<Row>(
          `UPDATE cloud_provider_access_requests
         SET state = 'withdrawn', version = version + 1, updated_at = $1
         WHERE id = $2 AND account_id = $3 AND state = 'requested' AND version = $4
         RETURNING id`,
          [now, requestId, actor.userId, request.expectedVersion],
        );
        if (!result.rows[0])
          throw new LanguageServiceConflictError(
            "The access request is missing, stale, or no longer withdrawable.",
          );
        return this.#getAccessRequest(requestId);
      },
    );
  }

  async listPendingAccessRequests(): Promise<CloudProviderAccessRequest[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM cloud_provider_access_requests
       WHERE state = 'requested' ORDER BY created_at`,
    );
    return result.rows.map(mapAccessRequest);
  }

  async requireApprovedProviderAccess(
    actor: AuthenticatedActor,
    providerId: string,
    service: "translation" | "transcription",
  ): Promise<CloudProviderAccessRequest> {
    const result = await this.#database.query<Row>(
      `SELECT access.*
       FROM cloud_provider_access_requests access
       JOIN language_service_providers provider
         ON provider.id = access.provider_id AND provider.service = access.service
       WHERE access.account_id = $1 AND access.provider_id = $2
         AND access.service = $3 AND access.state = 'approved'
         AND provider.state = 'enabled'
       ORDER BY access.updated_at DESC LIMIT 1`,
      [actor.userId, providerId, service],
    );
    if (!result.rows[0]) {
      throw new LanguageServiceInvalidRequestError(
        "Approved access to the selected provider is required.",
      );
    }
    return mapAccessRequest(result.rows[0]);
  }

  async requireProviderAvailable(
    providerId: string,
    service: "translation" | "transcription",
    existingOperationId?: string,
  ): Promise<void> {
    const result = await this.#database.query<Row>(
      `SELECT 1 FROM language_service_providers
       WHERE id = $1 AND service = $2
         AND (
           state = 'enabled'
           OR EXISTS (
             SELECT 1 FROM cloud_provider_operations operation
             WHERE operation.id = $3 AND operation.provider_id = $1
               AND operation.service = $2
               AND operation.state IN ('staging', 'submitted', 'running')
           )
         )`,
      [providerId, service, existingOperationId ?? null],
    );
    if (!result.rows[0]) {
      throw new LanguageServiceInvalidRequestError(
        "The selected provider is not enabled for new work.",
      );
    }
  }

  /** Validate the direct project-policy path and the current disclosure.
   * This only prepares evidence; it does not issue a grant or admit a job.
   * Start integration must repeat the checks inside the batch transaction.
   * The separately approved one-job path is handled by the paid request flow.
   */
  async prepareProjectProviderConsent(
    actor: AuthenticatedActor,
    projectId: string,
    input: ProjectProviderConsent,
  ): Promise<ProjectProviderConsentEvidence> {
    const consent = ProjectProviderConsentSchema.parse(input);
    return this.#database.transaction(async () => {
      await requirePaidServiceAllowed(
        this.#database,
        projectId,
        actor.userId,
        consent.service,
      );
      return readProjectProviderConsentEvidence(
        this.#database,
        actor,
        projectId,
        consent,
        this.now(),
      );
    });
  }

  async requireActiveLaunchGrant(
    actor: AuthenticatedActor,
    providerId: string,
    service: "translation" | "transcription",
    accessRequestId: string,
  ): Promise<{ id: string; expiresAt: string }> {
    const result = await this.#database.query<Row>(
      `SELECT launch_grant.id, launch_grant.expires_at
       FROM cloud_provider_launch_grants launch_grant
       JOIN cloud_provider_access_requests access
         ON access.id = launch_grant.access_request_id
       JOIN language_service_providers provider
         ON provider.id = launch_grant.provider_id AND provider.service = launch_grant.service
       WHERE launch_grant.account_id = $1 AND launch_grant.provider_id = $2
         AND launch_grant.service = $3 AND launch_grant.access_request_id = $4
         AND launch_grant.revoked_at IS NULL AND launch_grant.expires_at > $5
         AND access.state = 'approved' AND provider.state = 'enabled'
       ORDER BY launch_grant.expires_at DESC LIMIT 1`,
      [
        actor.userId,
        providerId,
        service,
        accessRequestId,
        this.now().toISOString(),
      ],
    );
    if (!result.rows[0]) {
      throw new LanguageServiceInvalidRequestError(
        "An active launch grant for the selected provider is required.",
      );
    }
    return {
      id: String(result.rows[0].id),
      expiresAt: iso(result.rows[0].expires_at),
    };
  }

  async decideProviderAccess(
    actor: AuthenticatedActor,
    requestId: string,
    request: CloudProviderAccessDecision,
  ): Promise<CloudProviderAccessRequest> {
    return this.#mutate(
      actor,
      "decide_provider_access",
      request.idempotencyKey,
      {
        requestId,
        request,
      },
      async () => {
        const nextState =
          request.action === "approve"
            ? "approved"
            : request.action === "deny"
              ? "denied"
              : "revoked";
        const allowedPrior =
          request.action === "revoke" ? "approved" : "requested";
        const now = this.now().toISOString();
        const result = await this.#database.query<Row>(
          `UPDATE cloud_provider_access_requests
         SET state = $1, decision_by = $2, decision_at = $3,
             decision_reason = $4, version = version + 1, updated_at = $3
         WHERE id = $5 AND state = $6 AND version = $7 RETURNING id`,
          [
            nextState,
            actor.userId,
            now,
            request.reason ?? null,
            requestId,
            allowedPrior,
            request.expectedVersion,
          ],
        );
        if (!result.rows[0])
          throw new LanguageServiceConflictError(
            "The access request is missing, stale, or no longer decidable.",
          );
        if (nextState === "revoked") {
          await this.#database.query(
            `UPDATE cloud_provider_launch_grants SET revoked_at = $1
           WHERE access_request_id = $2 AND revoked_at IS NULL`,
            [now, requestId],
          );
        }
        return this.#getAccessRequest(requestId);
      },
    );
  }

  async revokeLaunchGrant(
    actor: AuthenticatedActor,
    grantId: string,
    request: RevokeCloudProviderLaunchGrantRequest,
  ): Promise<void> {
    await this.#mutate(
      actor,
      "revoke_provider_grant",
      request.idempotencyKey,
      {
        grantId,
        request,
      },
      async () => {
        const result = await this.#database.query<Row>(
          `UPDATE cloud_provider_launch_grants
           SET revoked_at = $1, version = version + 1
           WHERE id = $2 AND account_id = $3 AND revoked_at IS NULL
             AND version = $4 RETURNING id`,
          [
            this.now().toISOString(),
            grantId,
            actor.userId,
            request.expectedVersion,
          ],
        );
        if (!result.rows[0])
          throw new LanguageServiceNotFoundError("Grant not found.");
        return { revoked: true };
      },
    );
  }

  async listUsage(): Promise<
    ReturnType<typeof CloudProviderUsageSchema.parse>[]
  > {
    const result = await this.#database.query<Row>(
      `SELECT * FROM cloud_provider_usage ORDER BY recorded_at DESC`,
    );
    return result.rows.map((row) =>
      CloudProviderUsageSchema.parse({
        id: row.id,
        providerId: row.provider_id,
        service: row.service,
        accountId: row.account_id,
        ...(row.operation_id ? { operationId: row.operation_id } : {}),
        pricing: json(row.pricing_snapshot),
        quantity: Number(row.quantity),
        estimatedCostMicros: Number(row.estimated_cost_micros),
        recordedAt: iso(row.recorded_at),
      }),
    );
  }

  /** Transcription resumes its one provider job by name, so an attempt may
   * always go on with it. A translation is one call that nothing can resume:
   * only the caller told "started" may make it. "in_progress" means another
   * attempt's call may still be running, so wait for that one (#1021). */
  async beginProviderOperation(
    input: ProviderOperationStart,
  ): Promise<ProviderOperationTurn> {
    return this.authorizeProviderOperation(input, true);
  }

  /** What this job's translation already paid for. Only the worker holding the
   * job, while still a member of its project, can read it. */
  async readPaidTranslation(input: {
    operationId: string;
    grantId: string;
    jobId: string;
    attempt: number;
    workerId: string;
    sourceSha256: string;
    targetLanguage: string;
  }): Promise<NormalizedTranscript | undefined> {
    const { rows } = await this.#database.query<Row>(
      `SELECT o.result FROM cloud_provider_operations o
       JOIN worker_leases lease ON lease.job_id = $3 AND lease.attempt = $4
        AND lease.worker_id = $5 AND lease.expires_at > $6
       JOIN project_members member ON member.project_id = o.project_id
        AND member.user_id = lease.worker_id AND member.role <> 'viewer'
       WHERE o.id = $1 AND o.grant_id = $2 AND o.service = 'translation'
         AND o.state = 'succeeded' AND o.result IS NOT NULL`,
      [
        input.operationId,
        input.grantId,
        input.jobId,
        input.attempt,
        input.workerId,
        this.now().toISOString(),
      ],
    );
    if (!rows[0]) return undefined;
    const result = json(rows[0].result) as PaidTranslationResult;
    if (
      result.sourceSha256 !== input.sourceSha256 ||
      !languagesEquivalent(result.targetLanguage, input.targetLanguage)
    )
      throw new LanguageServiceConflictError(
        "The claimed job already paid to translate a different source.",
      );
    return NormalizedTranscriptSchema.parse(result.transcript);
  }

  /** Whether a translation call is running, in this server or another one. */
  async isProviderCallRunning(operationId: string): Promise<boolean> {
    const { rows } = await this.#database.query<Row>(
      `SELECT 1 FROM cloud_provider_operations o
       WHERE o.id = $1 AND o.state IN ('staging', 'submitted', 'running')
         AND ${callEndsAt} > $2::timestamptz`,
      [operationId, this.now().toISOString()],
    );
    return Boolean(rows[0]);
  }

  /** Makes the call, telling other attempts that it is alive. If this server
   * stops, the promise ends with it and the call is settled as spent. */
  async whileProviderCallRuns<Result>(
    operationId: string,
    call: () => Promise<Result>,
  ): Promise<Result> {
    const timer = setInterval(() => {
      void this.#database
        .query(
          `UPDATE cloud_provider_operations SET call_expires_at = $2
           WHERE id = $1 AND state IN ('staging', 'submitted', 'running')`,
          [operationId, this.#callExpiry()],
        )
        .catch(() => undefined);
    }, providerCallLeaseMs / 5);
    timer.unref?.();
    try {
      return await call();
    } finally {
      clearInterval(timer);
    }
  }

  #callExpiry(): string {
    return new Date(this.now().getTime() + providerCallLeaseMs).toISOString();
  }

  /** Settles paid work that nobody will come back to, as spent: what a
   * provider did is unknown, and unknown is never recorded as free. */
  async settleAbandonedOperations(): Promise<void> {
    const { rows } = await this.#database.query<Row>(
      `SELECT o.id, o.service FROM cloud_provider_operations o
       WHERE o.state IN ('staging', 'submitted', 'running')
         AND o.hold_micros IS NOT NULL AND ${abandoned("$1::timestamptz")}
       ORDER BY o.created_at LIMIT 50`,
      [this.now().toISOString()],
    );
    for (const { id, service } of rows)
      await this.#settle({
        operationId: String(id),
        ...unknownOutcome(String(service)),
        abandonedOnly: true,
      });
  }

  /** Capability lookup must not create a durable operation or attempt. */
  async checkProviderOperation(input: ProviderOperationStart): Promise<void> {
    await this.authorizeProviderOperation(input, false);
  }

  private async authorizeProviderOperation(
    input: ProviderOperationStart,
    start: boolean,
  ): Promise<ProviderOperationTurn> {
    let turn: ProviderOperationTurn = "started";
    const refusal = await this.#database.transaction(async () => {
      // Lock project before authority rows to serialize policy changes and new starts.
      await this.#database.query(
        "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
        [input.projectId],
      );
      const expectedOperationId =
        input.jobId &&
        (input.service === "transcription"
          ? input.jobId
          : deterministicProviderOperationId(
              input.jobId,
              input.service,
              input.providerId,
            ));
      const scoped =
        expectedOperationId === input.operationId
          ? await this.#database.query<Row>(
              `SELECT launch_grant.account_id, provider.configuration_revision,
                  provider.capability_revision, provider.pricing,
                  launch_grant.accepted_estimate_micros,
                  true AS unexpired,
                  (launch_grant.revoked_at IS NULL AND provider.state = 'enabled'
                   AND launch_grant.project_disclosure_version = (provider.disclosure->>'version')::integer) AS active
           FROM cloud_provider_launch_grants launch_grant
           JOIN language_service_providers provider
             ON provider.id = launch_grant.provider_id AND provider.service = launch_grant.service
           WHERE launch_grant.id = $1 AND launch_grant.provider_id = $2
             AND launch_grant.service = $3 AND launch_grant.project_id = $4
             AND EXISTS (
               SELECT 1 FROM jobs job
               JOIN transcription_batches batch
                 ON batch.id::text = job.payload->>'batchId' AND batch.project_id = job.project_id
               WHERE job.id = $5 AND job.kind = 'transcription'
                 AND job.project_id = launch_grant.project_id
                 AND batch.created_by = launch_grant.account_id
                 AND CASE WHEN $3 = 'transcription' THEN batch.transcription_grant_id
                          ELSE batch.translation_grant_id END = launch_grant.id
             )
           FOR SHARE OF launch_grant, provider`,
              [
                input.grantId,
                input.providerId,
                input.service,
                input.projectId,
                input.jobId,
              ],
            )
          : undefined;
      const authority = scoped?.rows[0]
        ? scoped
        : await this.#database.query<Row>(
            `SELECT launch_grant.account_id, provider.configuration_revision,
                provider.capability_revision, provider.pricing,
                launch_grant.expires_at > $4 AS unexpired,
                (launch_grant.revoked_at IS NULL
                  AND access.state = 'approved' AND provider.state = 'enabled') AS active
         FROM cloud_provider_launch_grants launch_grant
         JOIN cloud_provider_access_requests access ON access.id = launch_grant.access_request_id
         JOIN language_service_providers provider
           ON provider.id = launch_grant.provider_id AND provider.service = launch_grant.service
         WHERE launch_grant.id = $1 AND launch_grant.provider_id = $2 AND launch_grant.service = $3
         FOR SHARE OF launch_grant, access, provider`,
            [
              input.grantId,
              input.providerId,
              input.service,
              this.now().toISOString(),
            ],
          );
      const row = authority.rows[0];
      if (!row) throw new PaidTermsChangedError();
      const accountId = String(row.account_id);
      // A worker that missed the cancel must not start paying for the job.
      const canceled = await this.#database.query<Row>(
        "SELECT 1 FROM jobs WHERE id = $1 AND state = 'canceled'",
        [input.jobId ?? null],
      );
      if (canceled.rows[0])
        throw new LanguageServiceConflictError("This job was canceled.");
      const readOperation = async () =>
        (
          await this.#database.query<Row>(
            `SELECT project_id, account_id, provider_id, service, grant_id, policy_snapshot, input_mode, state, pricing_snapshot, hold_micros,
                ${callEndsAt} > $2::timestamptz AS call_running
         FROM cloud_provider_operations o WHERE id = $1 FOR UPDATE`,
            [input.operationId, this.now().toISOString()],
          )
        ).rows[0];
      const existing = await readOperation();
      // Legacy active rows have no project attribution. Reuse only when the
      // same durable job and batch still establish the project and grant.
      let legacyProjectMatches = false;
      if (
        existing?.project_id === null &&
        ["staging", "submitted", "running"].includes(String(existing.state)) &&
        input.jobId &&
        input.operationId ===
          (input.service === "transcription"
            ? input.jobId
            : deterministicProviderOperationId(
                input.jobId,
                input.service,
                input.providerId,
              ))
      ) {
        const lineage = await this.#database.query<Row>(
          `SELECT job.id FROM jobs job
           JOIN transcription_batches batch
             ON batch.id::text = job.payload->>'batchId' AND batch.project_id = job.project_id
           WHERE job.id = $1 AND job.kind = 'transcription'
             AND job.project_id = $2 AND batch.created_by = $3
             AND CASE WHEN $4 = 'transcription'
               THEN batch.transcription_grant_id ELSE batch.translation_grant_id END = $5`,
          [
            input.jobId,
            input.projectId,
            accountId,
            input.service,
            input.grantId,
          ],
        );
        legacyProjectMatches = Boolean(lineage.rows[0]);
      }
      const matches = (operation: Row) =>
        (operation.project_id === input.projectId ||
          (operation.project_id === null && legacyProjectMatches)) &&
        operation.account_id === accountId &&
        operation.provider_id === input.providerId &&
        operation.service === input.service &&
        operation.grant_id === input.grantId &&
        operation.input_mode === input.inputMode &&
        canonicalJson(json(operation.policy_snapshot)) ===
          canonicalJson(input.policySnapshot);
      const conflict = () =>
        new LanguageServiceConflictError(
          "The durable provider operation identity belongs to different work.",
        );
      if (existing && !matches(existing)) throw conflict();
      const activeRetry =
        existing &&
        ["staging", "submitted", "running"].includes(String(existing.state));
      // A transcription reservation alone does not prove the provider has
      // the job. A translation retry can only wait for its one call.
      const recovering =
        activeRetry && (input.service === "translation" || input.recoveryOnly);
      if (input.recoveryOnly && !activeRetry) throw conflict();
      let holdMicros: number | null = null;
      let approval: JobPaidRequest | undefined;
      if (!recovering) {
        if (!existing || activeRetry)
          await requireConfirmedRightsBasis(this.#database, input.projectId);
        approval = await findJobPaidRequest(this.#database, {
          ...input,
          jobId: input.jobId,
          accountId,
        });
        if (approval)
          await this.#requireUsableApproval(input, accountId, approval);
        else
          await requirePaidServiceAllowed(
            this.#database,
            input.projectId,
            accountId,
            input.service,
          );
        // Start already checked the short-lived grant of an approved job,
        // which may then wait in the queue. Revoking it still stops the job.
        if (!row.active || !(row.unexpired || approval))
          throw new PaidTermsChangedError();
        const pricing = json(existing?.pricing_snapshot ?? row.pricing);
        requireProviderPrice(input.providerId, pricing);
        // A completed provider operation cannot be restarted with the same
        // durable ID; only a verified publication receipt may replay its result.
        if (existing && !activeRetry) {
          if (approval && existing.state !== "succeeded") throw approvalUsed();
          throw new LanguageServiceConflictError(
            "The provider operation is already terminal.",
          );
        }
        if (start) {
          // A legacy grant proves consent to transfer text, but cannot prove
          // acceptance of a translation estimate. Keep recovery for active calls.
          if (
            input.service === "translation" &&
            !approval &&
            scoped?.rows[0]?.accepted_estimate_micros == null
          )
            throw new MonthlyLimitReachedError(
              "paid_estimate_unavailable",
              null,
            );
          holdMicros = estimateMicros(
            pricing,
            input.estimatedQuantity,
            input.service,
          );
          if (approval && (!input.quantityMeasured || holdMicros === null))
            throw new MonthlyLimitReachedError(
              "paid_estimate_unavailable",
              null,
            );
          if (approval && holdMicros! > approval.maximumMicros) {
            await endPaidRequestAsRose(
              this.#database,
              approval.id,
              this.now().toISOString(),
            );
            return estimateRose(holdMicros!, approval.maximumMicros);
          }
          const spending = await readSpending(
            this.#database,
            input.projectId,
            this.now(),
            approval?.id,
          );
          // The original reservation is already included in held money.
          const additional =
            activeRetry && holdMicros !== null
              ? Math.max(0, holdMicros - Number(existing.hold_micros))
              : holdMicros;
          if (!fitsEstimate(spending, additional)) {
            throw new MonthlyLimitReachedError(
              holdMicros === null || spending.uncertainOutstanding
                ? "paid_estimate_unavailable"
                : "monthly_limit_reached",
              holdMicros,
              !spending.uncertainOutstanding &&
                (await this.#callerIsProducer(input))
                ? (spending.remainingMicros ?? undefined)
                : undefined,
            );
          }
        }
      }
      if (!start) return undefined;
      if (activeRetry && input.service === "translation") {
        if (existing.call_running) {
          turn = "in_progress";
          return undefined;
        }
        // The server making the call stopped. It may have been billed, so it
        // counts as spent, and only a person's new Start buys it again.
        await this.#settleLocked({
          operationId: input.operationId,
          ...unknownOutcome(input.service),
          quantity: input.estimatedQuantity,
        });
        return new LanguageServiceConflictError(
          "The paid translation was cut off, so its result is unknown.",
        );
      }
      const now = this.now().toISOString();
      await this.#database.query(
        `INSERT INTO cloud_provider_operations
           (id, provider_id, service, account_id, grant_id, policy_snapshot,
            configuration_revision, capability_revision, input_mode, state,
            cleanup_state, created_at, updated_at, project_id, hold_micros,
            call_expires_at, pricing_snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', 'pending', $10, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE SET hold_micros = EXCLUDED.hold_micros
         WHERE EXCLUDED.hold_micros IS NOT NULL
           AND (cloud_provider_operations.hold_micros IS NULL
                OR cloud_provider_operations.hold_micros < EXCLUDED.hold_micros)`,
        [
          input.operationId,
          input.providerId,
          input.service,
          accountId,
          input.grantId,
          JSON.stringify(input.policySnapshot),
          row.configuration_revision,
          row.capability_revision,
          input.inputMode,
          now,
          input.projectId,
          holdMicros,
          input.service === "translation" ? this.#callExpiry() : null,
          JSON.stringify(json(row.pricing)),
        ],
      );
      const operation = await readOperation();
      if (
        !operation ||
        !matches(operation) ||
        !["staging", "submitted", "running"].includes(String(operation.state))
      )
        throw conflict();
      await this.#database.query(
        `INSERT INTO cloud_provider_operation_attempts
           (operation_id, attempt, state, progress_percent, started_at)
         VALUES ($1, $2, 'running', 0, $3)
         ON CONFLICT (operation_id, attempt) DO NOTHING`,
        [input.operationId, input.attempt, now],
      );
      if (approval)
        await spendPaidRequest(this.#database, approval.id, input.operationId);
      return undefined;
    });
    // Thrown after the commit, so the ended approval stays ended.
    if (refusal) throw refusal;
    return turn;
  }

  /** An approved job is bound to its approval even if the policy later allows
   * its owner to start work directly. Off still stops it. */
  async #requireUsableApproval(
    input: ProviderOperationStart,
    accountId: string,
    approval: JobPaidRequest,
  ): Promise<void> {
    const role = await lockPaidServiceMembership(
      this.#database,
      input.projectId,
      accountId,
    );
    const decision = await readPaidUseDecision(
      this.#database,
      input.projectId,
      role,
      input.service,
    );
    if (decision !== "allowed" && decision !== "approval_required")
      throw new PaidServiceNotAllowedError(decision);
    if (!approval.usable)
      throw new PaidServiceNotAllowedError("approval_required");
  }

  async #callerIsProducer(input: ProviderOperationStart): Promise<boolean> {
    if (!input.callerId) return false;
    const member = await this.#database.query<{ role: ProjectRole }>(
      "SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2",
      [input.projectId, input.callerId],
    );
    return Boolean(member.rows[0] && isProducer(member.rows[0].role));
  }

  async finishProviderOperation(
    input: ProviderOperationOutcome & { attempt: number },
  ): Promise<void> {
    await this.#settle(input);
  }

  async #settle(
    input: ProviderOperationOutcome & { abandonedOnly?: true },
  ): Promise<void> {
    await this.#database.transaction(async () => {
      // Serialize settlement with admission and limit saves. Read attribution
      // without locking the operation first to preserve project-first order.
      const attribution = await this.#database.query<Row>(
        "SELECT project_id FROM cloud_provider_operations WHERE id = $1",
        [input.operationId],
      );
      const projectId = attribution.rows[0]?.project_id;
      if (projectId != null) {
        await this.#database.query(
          "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
          [projectId],
        );
      }
      await this.#settleLocked(input);
    });
  }

  /** The caller holds the project's lock inside a transaction. */
  async #settleLocked(
    input: ProviderOperationOutcome & { abandonedOnly?: true },
  ): Promise<void> {
    const now = this.now().toISOString();
    const operation = await this.#database.query<Row>(
      `SELECT o.*, COALESCE(o.pricing_snapshot, provider.pricing) AS pricing,
              ${abandoned("$2::timestamptz")} AS abandoned
       FROM cloud_provider_operations o
       JOIN language_service_providers provider
         ON provider.id = o.provider_id AND provider.service = o.service
       WHERE o.id = $1 FOR UPDATE`,
      [input.operationId, now],
    );
    const row = operation.rows[0];
    if (!row)
      throw new LanguageServiceNotFoundError("Provider operation not found.");
    const chargeHold = input.billed === true && input.quantity === undefined;
    const charged = input.quantity !== undefined || chargeHold;
    const settled = ["succeeded", "failed", "canceled"].includes(
      String(row.state),
    );
    if (settled) {
      // A charge that its settlement did not know about is still spending.
      if (
        input.abandonedOnly ||
        !charged ||
        !(await this.#isUnrecordedCharge(row, input.attempt))
      )
        return;
    } else if (input.abandonedOnly && !row.abandoned) return;
    // Neither a quantity nor an estimate: stay open as an uncertain cost.
    if (chargeHold && row.hold_micros == null) return;
    const failureCode = input.sanitizedFailureCode
      ?.replace(/[^a-z0-9_.-]/giu, "_")
      .slice(0, 160);
    if (!settled)
      await this.#database.query(
        `UPDATE cloud_provider_operations
         SET state = $2, cleanup_state = $3,
             cleanup_completed_at = CASE
               WHEN $3 = 'completed' THEN $4::timestamptz
               ELSE NULL::timestamptz
             END,
             cleanup_failure_code = CASE WHEN $3 = 'failed' THEN $5 ELSE NULL END,
             terminal_at = $4::timestamptz, updated_at = $4::timestamptz,
             result = $6, reused_from_work_id = $7
         WHERE id = $1`,
        [
          input.operationId,
          input.state,
          input.cleanup,
          now,
          failureCode ?? "cleanup_failed",
          input.result ? JSON.stringify(input.result) : null,
          input.reusedFromWorkId ?? null,
        ],
      );
    // An outcome nobody saw settles every attempt that was still open.
    await this.#database.query(
      `UPDATE cloud_provider_operation_attempts
       SET state = $3,
           progress_percent = CASE WHEN $3 = 'succeeded' THEN 100 ELSE progress_percent END,
           sanitized_failure_code = $4, finished_at = $5
       WHERE operation_id = $1
         AND (attempt = $2 OR ($2::integer IS NULL AND finished_at IS NULL))`,
      [
        input.operationId,
        input.attempt ?? null,
        input.state,
        failureCode ?? null,
        now,
      ],
    );
    if (!charged) return;
    const pricing = ProviderPricingScheduleSchema.parse(json(row.pricing));
    const estimatedCostMicros = chargeHold
      ? Number(row.hold_micros)
      : pricedQuantityMicros(pricing, input.quantity!);
    const quantity =
      input.quantity ??
      (pricing.amountMicros > 0
        ? (estimatedCostMicros / pricing.amountMicros) * pricing.quantity
        : 0);
    await this.#database.query(
      `INSERT INTO cloud_provider_usage
         (id, provider_id, service, account_id, operation_id,
          pricing_snapshot, quantity, estimated_cost_micros, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        randomUUID(),
        row.provider_id,
        row.service,
        row.account_id,
        input.operationId,
        JSON.stringify(pricing),
        quantity,
        estimatedCostMicros,
        // Work nobody finished belongs to the month that held its money.
        input.attempt === undefined ? row.created_at : now,
      ],
    );
  }

  /** Each translation attempt that started is its own provider call. Attempts
   * at a transcription share one provider job, which is charged once. */
  async #isUnrecordedCharge(
    operation: Row,
    attempt: number | undefined,
  ): Promise<boolean> {
    const { rows } = await this.#database.query<Row>(
      operation.service === "translation"
        ? `SELECT 1 FROM cloud_provider_operation_attempts
           WHERE operation_id = $1 AND attempt = $2 AND finished_at IS NULL`
        : `SELECT 1 WHERE $2::integer IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM cloud_provider_usage WHERE operation_id = $1)`,
      [operation.id, attempt ?? null],
    );
    return Boolean(rows[0]);
  }

  async synchronizeLocalModelSources(
    sources: readonly LocalModelSource[],
  ): Promise<void> {
    for (const value of sources) {
      const source = LocalModelSourceSchema.parse(value);
      await this.#database.query(
        `INSERT INTO local_model_sources
           (id, adapter, source_url, state, refresh_interval_hours, version, created_at, updated_at)
         VALUES ($1, $2, $3, 'disabled', $4, 1, $5, $5)
         ON CONFLICT (id) DO UPDATE SET adapter = EXCLUDED.adapter,
           source_url = EXCLUDED.source_url,
           refresh_interval_hours = EXCLUDED.refresh_interval_hours,
           updated_at = EXCLUDED.updated_at`,
        [
          source.id,
          source.adapter,
          source.sourceUrl,
          source.refreshIntervalHours,
          this.now().toISOString(),
        ],
      );
    }
  }

  async listLocalModelSources(): Promise<LocalModelSource[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM local_model_sources ORDER BY id`,
    );
    return result.rows.map(mapLocalModelSource);
  }

  async updateLocalModelSource(
    actor: AuthenticatedActor,
    sourceId: string,
    request: UpdateLocalModelSourceRequest,
  ): Promise<LocalModelSource> {
    return this.#mutate(
      actor,
      "update_local_model_source",
      request.idempotencyKey,
      { sourceId, request },
      async () => {
        const result = await this.#database.query<Row>(
          `UPDATE local_model_sources
           SET state = $1,
               refresh_interval_hours = COALESCE($2, refresh_interval_hours),
               version = version + 1,
               updated_at = $3
           WHERE id = $4 AND version = $5 RETURNING *`,
          [
            request.state,
            request.refreshIntervalHours ?? null,
            this.now().toISOString(),
            sourceId,
            request.expectedVersion,
          ],
        );
        if (!result.rows[0]) {
          throw new LanguageServiceConflictError(
            "Local-model source is missing or stale.",
          );
        }
        return mapLocalModelSource(result.rows[0]);
      },
    );
  }

  async queueSourceRefresh(
    actor: AuthenticatedActor,
    sourceId: string,
    request: RefreshLocalModelSourceRequest,
  ): Promise<LocalModelOperation> {
    return this.#mutate(
      actor,
      "refresh_local_model_source",
      request.idempotencyKey,
      {
        sourceId,
        request,
      },
      async () => {
        const source = await this.#database.query<Row>(
          `SELECT version FROM local_model_sources WHERE id = $1`,
          [sourceId],
        );
        if (!source.rows[0])
          throw new LanguageServiceNotFoundError(
            "Local-model source not found.",
          );
        if (Number(source.rows[0].version) !== request.expectedVersion) {
          throw new LanguageServiceConflictError(
            "Local-model source is stale.",
          );
        }
        return this.#insertModelOperation(
          actor,
          "refresh_source",
          request.idempotencyKey,
          { sourceId },
        );
      },
    );
  }

  async listLocalModelCandidates(): Promise<LocalModelCandidate[]> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM local_model_candidates ORDER BY discovered_at DESC`,
    );
    return result.rows.map(mapLocalModelCandidate);
  }

  async queueCandidateEvaluation(
    actor: AuthenticatedActor,
    candidateId: string,
    request: EvaluateLocalModelCandidateRequest,
  ): Promise<LocalModelOperation> {
    return this.#mutate(
      actor,
      "evaluate_local_model_candidate",
      request.idempotencyKey,
      {
        candidateId,
        request,
      },
      async () => {
        const updated = await this.#database.query<Row>(
          `UPDATE local_model_candidates
         SET state = 'evaluating', version = version + 1
         WHERE id = $1 AND state = 'discovered' AND version = $2 RETURNING id`,
          [candidateId, request.expectedVersion],
        );
        if (!updated.rows[0])
          throw new LanguageServiceConflictError(
            "Candidate is missing or no longer discoverable.",
          );
        return this.#insertModelOperation(
          actor,
          "evaluate_candidate",
          request.idempotencyKey,
          { candidateId },
        );
      },
    );
  }

  async listLocalModelVersions(): Promise<LocalModelVersion[]> {
    const result = await this.#database.query<Row>(
      `SELECT version.*, candidate.package_version, candidate.runtime_version
       FROM local_model_versions version
       JOIN local_model_candidates candidate ON candidate.id = version.candidate_id
       ORDER BY version.source_language, version.target_language,
                version.availability_changed_at DESC`,
    );
    return result.rows.map(mapLocalModelVersion);
  }

  async updateLocalModelAvailability(
    actor: AuthenticatedActor,
    versionId: string,
    request: UpdateLocalModelVersionAvailabilityRequest,
  ): Promise<{
    version: LocalModelVersion;
    release: SignedLocalModelCatalogRelease;
  }> {
    return this.#mutate(
      actor,
      "update_local_model_availability",
      request.idempotencyKey,
      {
        versionId,
        request,
      },
      async () => {
        if (!this.signer)
          throw new LanguageServiceConflictError(
            "Catalog signing is not configured.",
          );
        const evidence = await this.#database.query<Row>(
          `SELECT v.*, e.findings, candidate.package_version,
                  candidate.runtime_version
           FROM local_model_versions v
         JOIN local_model_evaluations e ON e.id = v.evaluation_id
         JOIN local_model_candidates candidate ON candidate.id = v.candidate_id
         WHERE v.id = $1`,
          [versionId],
        );
        const row = evidence.rows[0];
        if (!row)
          throw new LanguageServiceNotFoundError(
            "Local-model version not found.",
          );
        if (Number(row.availability_version) !== request.expectedVersion) {
          throw new LanguageServiceConflictError(
            "Local-model availability is stale.",
          );
        }
        const findings = LocalModelEvaluationFindingSchema.array().safeParse(
          json(row.findings),
        );
        if (!findings.success)
          throw new LanguageServiceConflictError(
            "The model evaluation findings are invalid and cannot be approved.",
          );
        const hardFailure = findings.data.some(
          (finding) =>
            finding.class === "hard_safety" && finding.state === "fail",
        );
        if (
          hardFailure &&
          ["enabled", "enabled_by_override"].includes(request.state)
        ) {
          throw new LanguageServiceInvalidRequestError(
            "A hard-unsafe model cannot be enabled.",
          );
        }
        const advisory = findings.data.some(
          (finding) =>
            finding.class === "recommendation" &&
            finding.state === "not_recommended",
        );
        if (advisory && request.state === "enabled") {
          throw new LanguageServiceInvalidRequestError(
            "A not-recommended model requires an audited override.",
          );
        }
        if (!advisory && request.state === "enabled_by_override") {
          throw new LanguageServiceInvalidRequestError(
            "An override is only valid for recommendation findings.",
          );
        }
        const now = this.now().toISOString();
        if (["enabled", "enabled_by_override"].includes(request.state)) {
          const siblings = await this.#database.query<Row>(
            `SELECT id, availability_version FROM local_model_versions
           WHERE source_language = $1 AND target_language = $2 AND runtime_family = $3
             AND id <> $4 AND availability_state IN ('enabled', 'enabled_by_override')`,
            [
              row.source_language,
              row.target_language,
              row.runtime_family,
              versionId,
            ],
          );
          for (const sibling of siblings.rows) {
            await this.#database.query(
              `UPDATE local_model_versions SET availability_state = 'disabled',
               availability_version = availability_version + 1,
               availability_changed_at = $1, availability_changed_by = NULL,
               override_reason = NULL WHERE id = $2`,
              [now, sibling.id],
            );
            await this.#insertAvailabilityAudit(
              sibling.id as string,
              actor.userId,
              Number(sibling.availability_version),
              Number(sibling.availability_version) + 1,
              "disabled",
              "Automatically disabled when another version was activated.",
              now,
            );
          }
        }
        const updated = await this.#database.query<Row>(
          `UPDATE local_model_versions SET availability_state = $1,
           availability_version = availability_version + 1,
           availability_changed_at = $2,
           availability_changed_by = $3,
           override_reason = $4
         WHERE id = $5 AND availability_version = $6 RETURNING *`,
          [
            request.state,
            now,
            request.state === "enabled_by_override" ? actor.userId : null,
            request.state === "enabled_by_override"
              ? request.overrideReason
              : null,
            versionId,
            request.expectedVersion,
          ],
        );
        if (!updated.rows[0])
          throw new LanguageServiceConflictError(
            "Local-model availability is stale.",
          );
        await this.#insertAvailabilityAudit(
          versionId,
          actor.userId,
          request.expectedVersion,
          request.expectedVersion + 1,
          request.state,
          request.overrideReason ?? request.reason,
          now,
        );
        const release = await this.#publishCatalogRelease(now);
        return {
          version: mapLocalModelVersion({
            ...updated.rows[0],
            package_version: row.package_version,
            runtime_version: row.runtime_version,
          }),
          release,
        };
      },
    );
  }

  async getLocalModelCatalog(): Promise<
    SignedLocalModelCatalogRelease | undefined
  > {
    const result = await this.#database.query<Row>(
      `SELECT * FROM signed_local_model_catalog_releases ORDER BY sequence DESC LIMIT 1`,
    );
    if (!result.rows[0]) return undefined;
    return this.#mapRelease(result.rows[0]);
  }

  async getLocalModelArtifactSource(
    catalogReleaseId: string,
    versionId: string,
  ): Promise<LocalModelArtifactSource> {
    const result = await this.#database.query<Row>(
      `SELECT release.id AS catalog_release_id, version.id AS version_id,
              version.mirrored_artifact_id, version.artifact_sha256,
              version.artifact_byte_size
       FROM signed_local_model_catalog_releases release
       JOIN signed_local_model_catalog_release_versions release_version
         ON release_version.release_id = release.id
       JOIN local_model_versions version
         ON version.id = release_version.local_model_version_id
       WHERE release.id = $1 AND version.id = $2
         AND release.sequence = (
           SELECT MAX(sequence) FROM signed_local_model_catalog_releases
         )
         AND version.availability_state IN ('enabled', 'enabled_by_override')`,
      [catalogReleaseId, versionId],
    );
    const row = result.rows[0];
    if (!row)
      throw new LanguageServiceNotFoundError(
        "The model is not downloadable from the current signed catalog.",
      );
    return {
      catalogReleaseId: String(row.catalog_release_id),
      versionId: String(row.version_id),
      mirroredArtifactId: String(row.mirrored_artifact_id),
      artifactSha256: String(row.artifact_sha256),
      artifactByteSize: Number(row.artifact_byte_size),
    };
  }

  async #validateUpdatedProvider(providerId: string) {
    const provider = await this.#getAdminProvider(providerId);
    if (provider.descriptor.state === "enabled")
      requireProviderPrice(providerId, provider.descriptor.pricing);
    return provider;
  }

  async #getAdminProvider(providerId: string): Promise<AdminCloudProvider> {
    const providers = await this.listAdminProviders();
    const provider = providers.find(
      (candidate) => candidate.descriptor.id === providerId,
    );
    if (!provider)
      throw new LanguageServiceNotFoundError(
        "Language-service provider not found.",
      );
    return provider;
  }

  async #throwMissingOrStaleProvider(providerId: string): Promise<never> {
    const result = await this.#database.query<Row>(
      `SELECT id FROM language_service_providers WHERE id = $1`,
      [providerId],
    );
    if (!result.rows[0])
      throw new LanguageServiceNotFoundError(
        "Language-service provider not found.",
      );
    throw new LanguageServiceConflictError(
      "Language-service provider configuration is stale.",
    );
  }

  async #getAccessRequest(id: string): Promise<CloudProviderAccessRequest> {
    const result = await this.#database.query<Row>(
      `SELECT * FROM cloud_provider_access_requests WHERE id = $1`,
      [id],
    );
    if (!result.rows[0])
      throw new LanguageServiceNotFoundError(
        "Provider access request not found.",
      );
    return mapAccessRequest(result.rows[0]);
  }

  async #insertModelOperation(
    actor: AuthenticatedActor,
    kind: "refresh_source" | "evaluate_candidate",
    idempotencyKey: string,
    reference: { sourceId: string } | { candidateId: string },
  ): Promise<LocalModelOperation> {
    const id = randomUUID();
    const createdAt = this.now().toISOString();
    await this.#database.query(
      `INSERT INTO local_model_operations
         (id, kind, source_id, candidate_id, state, version, idempotency_key,
          progress_percent, created_by, created_at)
       VALUES ($1, $2, $3, $4, 'queued', 1, $5, 0, $6, $7)`,
      [
        id,
        kind,
        "sourceId" in reference ? reference.sourceId : null,
        "candidateId" in reference ? reference.candidateId : null,
        idempotencyKey,
        actor.userId,
        createdAt,
      ],
    );
    return LocalModelOperationSchema.parse({
      id,
      kind,
      ...reference,
      state: "queued",
      version: 1,
      idempotencyKey,
      progressPercent: 0,
      createdBy: actor.userId,
      createdAt,
    });
  }

  async #insertAvailabilityAudit(
    versionId: string,
    actorId: string,
    priorVersion: number,
    nextVersion: number,
    state: string,
    reason: string,
    changedAt: string,
  ) {
    await this.#database.query(
      `INSERT INTO local_model_availability_audits
         (id, local_model_version_id, actor_id, prior_version, next_version, state, reason, changed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        versionId,
        actorId,
        priorVersion,
        nextVersion,
        state,
        reason,
        changedAt,
      ],
    );
  }

  async #publishCatalogRelease(
    publishedAt: string,
  ): Promise<SignedLocalModelCatalogRelease> {
    if (!this.signer)
      throw new LanguageServiceConflictError(
        "Catalog signing is not configured.",
      );
    const versions = await this.listLocalModelVersions();
    const enabled = versions.filter((version) =>
      ["enabled", "enabled_by_override"].includes(version.availability.state),
    );
    const revokedVersionIds = versions
      .filter((version) => version.availability.state === "revoked")
      .map((version) => version.id);
    const sequenceResult = await this.#database.query<Row>(
      `SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM signed_local_model_catalog_releases`,
    );
    const sequence = Number(sequenceResult.rows[0]?.next_sequence ?? 1);
    const expiresAt = new Date(
      Date.parse(publishedAt) + 7 * 24 * 60 * 60 * 1_000,
    ).toISOString();
    const payload = {
      contractVersion: 1 as const,
      sequence,
      publishedAt,
      expiresAt,
      versions: enabled,
      revokedVersionIds,
    };
    const canonical = canonicalJson(payload);
    const catalogSha256 = sha256(canonical);
    const signatureBase64 = await this.signer.sign(
      new TextEncoder().encode(canonical),
    );
    const id = randomUUID();
    await this.#database.query(
      `INSERT INTO signed_local_model_catalog_releases
         (id, sequence, catalog_sha256, signing_key_id, signature_base64, published_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        sequence,
        catalogSha256,
        this.signer.keyId,
        signatureBase64,
        publishedAt,
      ],
    );
    for (const version of enabled) {
      await this.#database.query(
        `INSERT INTO signed_local_model_catalog_release_versions
           (release_id, local_model_version_id) VALUES ($1, $2)`,
        [id, version.id],
      );
    }
    for (const revokedVersionId of revokedVersionIds) {
      await this.#database.query(
        `INSERT INTO signed_local_model_catalog_release_revocations
           (release_id, local_model_version_id) VALUES ($1, $2)`,
        [id, revokedVersionId],
      );
    }
    return SignedLocalModelCatalogReleaseSchema.parse({
      contractVersion: 1,
      id,
      sequence,
      catalogSha256,
      signingKeyId: this.signer.keyId,
      signatureBase64,
      publishedAt,
      expiresAt,
      canonicalPayload: canonical,
      versions: enabled,
      revokedVersionIds,
    });
  }

  async #mapRelease(row: Row): Promise<SignedLocalModelCatalogRelease> {
    const versions = await this.#database.query<Row>(
      `SELECT v.*, candidate.package_version, candidate.runtime_version
       FROM local_model_versions v
       JOIN signed_local_model_catalog_release_versions rv
         ON rv.local_model_version_id = v.id
       JOIN local_model_candidates candidate ON candidate.id = v.candidate_id
       WHERE rv.release_id = $1 ORDER BY v.source_language, v.target_language`,
      [row.id],
    );
    const revocations = await this.#database.query<Row>(
      `SELECT local_model_version_id
       FROM signed_local_model_catalog_release_revocations
       WHERE release_id = $1 ORDER BY local_model_version_id`,
      [row.id],
    );
    const publishedAt = iso(row.published_at);
    const expiresAt = new Date(
      Date.parse(publishedAt) + 7 * 24 * 60 * 60 * 1_000,
    ).toISOString();
    const payload = {
      contractVersion: 1 as const,
      sequence: Number(row.sequence),
      publishedAt,
      expiresAt,
      versions: versions.rows.map(mapLocalModelVersion),
      revokedVersionIds: revocations.rows.map(
        (revocation) => revocation.local_model_version_id,
      ),
    };
    const canonicalPayload = canonicalJson(payload);
    if (sha256(canonicalPayload) !== row.catalog_sha256)
      throw new LanguageServiceConflictError(
        "The persisted catalog release no longer matches its signed payload.",
      );
    return SignedLocalModelCatalogReleaseSchema.parse({
      contractVersion: 1,
      id: row.id,
      sequence: Number(row.sequence),
      catalogSha256: row.catalog_sha256,
      signingKeyId: row.signing_key_id,
      signatureBase64: row.signature_base64,
      publishedAt,
      expiresAt,
      canonicalPayload,
      versions: payload.versions,
      revokedVersionIds: payload.revokedVersionIds,
    });
  }

  async #mutate<Result>(
    actor: AuthenticatedActor,
    commandType: string,
    idempotencyKey: string,
    request: unknown,
    action: () => Promise<Result>,
  ): Promise<Result> {
    return this.#database.transaction(async () => {
      const requestSha256 = sha256(canonicalJson(request));
      const replay = await this.#database.query<Row>(
        `SELECT request_sha256, response_json FROM language_service_command_receipts
         WHERE actor_id = $1 AND command_type = $2 AND idempotency_key = $3`,
        [actor.userId, commandType, idempotencyKey],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_sha256 !== requestSha256) {
          throw new LanguageServiceIdempotencyError(
            "That idempotency key was already used for different input.",
          );
        }
        return json(replay.rows[0].response_json) as Result;
      }
      const result = await action();
      await this.#database.query(
        `INSERT INTO language_service_command_receipts
           (id, actor_id, command_type, idempotency_key, request_sha256, response_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          randomUUID(),
          actor.userId,
          commandType,
          idempotencyKey,
          requestSha256,
          JSON.stringify(result ?? null),
          this.now().toISOString(),
        ],
      );
      return result;
    });
  }
}

function mapProviderDescriptor(row: Row): CloudProviderDescriptor {
  return CloudProviderDescriptorSchema.parse({
    id: row.id,
    service: row.service,
    displayName: row.display_name,
    adapterContractVersion: Number(row.adapter_contract_version),
    configurationRevision: row.configuration_revision,
    capabilityRevision: row.capability_revision,
    supportedLanguages: json(row.supported_languages),
    inputModes: json(row.input_modes),
    disclosure: json(row.disclosure),
    pricing: json(row.pricing),
    state: row.state,
  });
}

function mapAccessRequest(row: Row): CloudProviderAccessRequest {
  return CloudProviderAccessRequestSchema.parse({
    id: row.id,
    providerId: row.provider_id,
    service: row.service,
    accountId: row.account_id,
    disclosureVersion: Number(row.disclosure_version),
    consentAcceptedAt: iso(row.consent_accepted_at),
    state: row.state,
    ...(row.decision_by ? { decisionBy: row.decision_by } : {}),
    ...(row.decision_at ? { decisionAt: iso(row.decision_at) } : {}),
    ...(row.decision_reason ? { decisionReason: row.decision_reason } : {}),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
}

function mapLocalModelSource(row: Row): LocalModelSource {
  return LocalModelSourceSchema.parse({
    id: row.id,
    adapter: row.adapter,
    sourceUrl: row.source_url,
    state: row.state,
    refreshIntervalHours: Number(row.refresh_interval_hours),
    version: Number(row.version),
  });
}

function mapLocalModelCandidate(row: Row): LocalModelCandidate {
  return LocalModelCandidateSchema.parse({
    id: row.id,
    sourceId: row.source_id,
    feedSnapshotId: row.feed_snapshot_id,
    sourceLanguage: row.source_language,
    targetLanguage: row.target_language,
    packageVersion: row.package_version,
    runtimeFamily: row.runtime_family,
    runtimeVersion: row.runtime_version,
    artifactUrl: row.artifact_url,
    rawEntry: json(row.raw_entry),
    rawEntrySha256: row.raw_entry_sha256,
    rawEntryArtifactId: row.raw_entry_artifact_id,
    version: Number(row.version),
    state: row.state,
    discoveredAt: iso(row.discovered_at),
  });
}

function mapLocalModelVersion(row: Row): LocalModelVersion {
  return LocalModelVersionSchema.parse({
    id: row.id,
    candidateId: row.candidate_id,
    evaluationId: row.evaluation_id,
    sourceLanguage: row.source_language,
    targetLanguage: row.target_language,
    packageVersion: row.package_version,
    runtimeFamily: row.runtime_family,
    runtimeVersion: row.runtime_version,
    artifactSha256: row.artifact_sha256,
    artifactByteSize: Number(row.artifact_byte_size),
    mirroredArtifactId: row.mirrored_artifact_id,
    availability: {
      state: row.availability_state,
      version: Number(row.availability_version),
      changedAt: iso(row.availability_changed_at),
      ...(row.availability_changed_by
        ? { changedBy: row.availability_changed_by }
        : {}),
      ...(row.override_reason ? { overrideReason: row.override_reason } : {}),
    },
  });
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

function json(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
