import {
  durationSeconds,
  type LanguageServiceControlPlane,
} from "@research-video/catalog/language-services";
import type {
  NormalizedTranscript,
  TranscriptionExecutionPolicy,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";
import type { SpeechToTextProvider } from "@research-video/providers";

import { PaidServiceDeniedError } from "./pipeline.ts";

/** Chooses the paid recognizer for a claimed job. The project setting,
 * disclosure, monthly limit and exact job are checked here right before any
 * paid work, and only `start` records an operation. */
export function createCloudSpeechToTextResolver(options: {
  database: CloudDatabase | undefined;
  operations: LanguageServiceControlPlane | undefined;
  defaultRegion: string;
  /** Throws when this worker has no such provider. */
  resolveProvider: (
    providerId: string,
    configuration: { region: string; protectedCredentialReference?: string },
  ) => SpeechToTextProvider;
  /** What this exact job already paid for and saved. */
  savedResult: (jobId: string) => Promise<NormalizedTranscript | undefined>;
}) {
  return async (
    providerId: string,
    context: {
      grantId?: string;
      projectId: string;
      start: boolean;
      operationId: string;
      attempt: number;
      policy: TranscriptionExecutionPolicy;
      audioSeconds?: number;
    },
  ): Promise<SpeechToTextProvider | undefined> => {
    const { database, operations } = options;
    if (!database || !operations || !context.grantId)
      throw new PaidServiceDeniedError();
    const operation = {
      operationId: context.operationId,
      jobId: context.operationId,
      projectId: context.projectId,
      providerId,
      service: "transcription" as const,
      grantId: context.grantId,
      attempt: context.attempt,
      policySnapshot: context.policy,
      inputMode: "direct_upload" as const,
    };
    const state = await database.query<{
      region?: string;
      protected_credential_reference?: string;
      duration_ms?: string | number | null;
      operation_state?: string | null;
    }>(
      `SELECT configuration.region,
              configuration.protected_credential_reference,
              item.duration_ms,
              (SELECT earlier.state FROM cloud_provider_operations earlier
               WHERE earlier.id = job.id
                 AND earlier.grant_id = launch_grant.id) AS operation_state
       FROM language_service_providers provider
       LEFT JOIN language_service_provider_server_configurations configuration
         ON configuration.provider_id = provider.id
       JOIN cloud_provider_launch_grants launch_grant
         ON launch_grant.provider_id = provider.id
        AND launch_grant.service = provider.service
       JOIN jobs job ON job.id = $3 AND job.project_id = $4 AND job.kind = 'transcription'
       JOIN transcription_batches batch
         ON batch.id::text = job.payload->>'batchId' AND batch.project_id = job.project_id
        AND batch.transcription_grant_id = launch_grant.id AND batch.created_by = launch_grant.account_id
        AND (launch_grant.project_id = batch.project_id OR launch_grant.project_id IS NULL)
       LEFT JOIN transcription_batch_items item
         ON item.job_id = job.id AND item.batch_id = batch.id
       WHERE provider.id = $1 AND provider.service = 'transcription'
         AND launch_grant.id = $2`,
      [providerId, context.grantId, context.operationId, context.projectId],
    );
    const row = state.rows[0];
    if (!row) throw new PaidServiceDeniedError();
    // A later step failed after this job's transcription was paid for. Use
    // what it bought: nothing is sent, charged or recorded again.
    const saved =
      row.operation_state === "succeeded"
        ? await options.savedResult(context.operationId)
        : undefined;
    if (saved)
      return {
        checkLanguageSupport: (language) => ({
          state: "supported",
          provider: providerId,
          operation: "speech_to_text",
          sourceLanguage: language,
          version: "saved-result",
        }),
        transcribe: async () => saved,
      };
    const startOperation = {
      ...operation,
      // Prefer the duration measured from the downloaded audio; the
      // batch item's duration is only known for some sources.
      estimatedQuantity:
        context.audioSeconds ?? durationSeconds(Number(row.duration_ms)),
      quantityMeasured: context.audioSeconds !== undefined,
    };
    await operations.checkProviderOperation(startOperation);
    let adapter;
    try {
      adapter = options.resolveProvider(providerId, {
        region: row.region ?? options.defaultRegion,
        ...(row.protected_credential_reference
          ? {
              protectedCredentialReference: row.protected_credential_reference,
            }
          : {}),
      });
    } catch {
      return undefined;
    }
    if (context.start) await operations.beginProviderOperation(startOperation);
    return adapter;
  };
}
