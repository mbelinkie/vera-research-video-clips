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
  /** Saved transcript by job ID or the provider result ID recorded at settlement. */
  savedResult: (key: string) => Promise<NormalizedTranscript | undefined>;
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
      audio?: { videoId: string; inputPath: string; language: string };
    },
  ): Promise<(SpeechToTextProvider & { alreadyPaid?: true }) | undefined> => {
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
      reused_result_id?: string | null;
    }>(
      `SELECT configuration.region,
              configuration.protected_credential_reference,
              item.duration_ms,
              earlier.state AS operation_state, earlier.reused_result_id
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
       LEFT JOIN cloud_provider_operations earlier
         ON earlier.id = job.id AND earlier.grant_id = launch_grant.id
       LEFT JOIN transcription_batch_items item
         ON item.job_id = job.id AND item.batch_id = batch.id
       WHERE provider.id = $1 AND provider.service = 'transcription'
         AND launch_grant.id = $2`,
      [providerId, context.grantId, context.operationId, context.projectId],
    );
    const row = state.rows[0];
    if (!row) throw new PaidServiceDeniedError();
    // A later step failed after the transcription was paid for, by this job or
    // by one that this Start replaced. Use what it bought: nothing is sent,
    // charged or recorded again.
    const payers =
      row.operation_state === "succeeded"
        ? [row.reused_result_id ?? context.operationId]
        : row.operation_state
          ? []
          : await earlierPayers(database, context.operationId, providerId);
    let saved: NormalizedTranscript | undefined;
    for (const jobId of payers) saved ??= await options.savedResult(jobId);
    if (saved) {
      const transcript = saved;
      return {
        alreadyPaid: true,
        checkLanguageSupport: (language) => ({
          state: "supported",
          provider: providerId,
          operation: "speech_to_text",
          sourceLanguage: language,
          version: "saved-result",
        }),
        transcribe: async () => transcript,
      };
    }
    const startOperation = {
      ...operation,
      // Prefer the duration measured from the downloaded audio; the
      // batch item's duration is only known for some sources.
      estimatedQuantity:
        context.audioSeconds ?? durationSeconds(Number(row.duration_ms)),
      quantityMeasured: context.audioSeconds !== undefined,
    };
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
    const active =
      row.operation_state &&
      ["staging", "submitted", "running"].includes(row.operation_state);
    // Capability is checked before the audio is available to identify a
    // legacy operation. This pass cannot authorize or dispatch a Start.
    if (active && adapter.recoveryFor && !context.start) {
      await operations.checkProviderOperation({
        ...startOperation,
        recoveryOnly: true,
      });
      return {
        transcribe: async () => {
          throw new PaidServiceDeniedError();
        },
        ...(adapter.checkLanguageSupport
          ? { checkLanguageSupport: adapter.checkLanguageSupport.bind(adapter) }
          : {}),
      };
    }
    const recover = active
      ? await adapter.recoveryFor?.(context.operationId, context.audio)
      : undefined;
    const admission = { ...startOperation, recoveryOnly: Boolean(recover) };
    await operations.checkProviderOperation(admission);
    if (context.start) await operations.beginProviderOperation(admission);
    if (!context.start && !recover) return adapter;
    return {
      transcribe:
        recover ??
        ((input) =>
          adapter.transcribe({
            ...input,
            beforeStart: () =>
              operations.checkProviderOperation(startOperation),
          })),
      ...(adapter.checkLanguageSupport
        ? { checkLanguageSupport: adapter.checkLanguageSupport.bind(adapter) }
        : {}),
    };
  };
}

/** Jobs that paid this provider to transcribe the same video in the same
 * language, then ended without delivering everything. A later job that did
 * deliver closes the matter: asking after that means a fresh transcription. */
async function earlierPayers(
  database: CloudDatabase,
  jobId: string,
  providerId: string,
): Promise<string[]> {
  const missed = `EXISTS (
    SELECT 1 FROM transcription_batch_items notice
    WHERE notice.job_id = % AND notice.error_code = 'paid_translation_missed')`;
  const sameVideo = (other: string) => `${other}.project_id = job.project_id
    AND ${other}.kind = 'transcription' AND ${other}.id <> job.id
    AND ${other}.payload->>'catalogVideoId' = job.payload->>'catalogVideoId'`;
  const { rows } = await database.query<{ id: string }>(
    `SELECT COALESCE(operation.reused_result_id, earlier.id::text) AS id
     FROM jobs job
     JOIN jobs earlier ON ${sameVideo("earlier")}
      AND earlier.created_at <= job.created_at
      AND earlier.payload->>'transcriptionProfile' = job.payload->>'transcriptionProfile'
      AND earlier.payload->'languageDecision'->>'resolvedLanguage'
          IS NOT DISTINCT FROM job.payload->'languageDecision'->>'resolvedLanguage'
     JOIN cloud_provider_operations operation
       ON operation.id = earlier.id AND operation.provider_id = $2
      AND operation.service = 'transcription' AND operation.state = 'succeeded'
     WHERE job.id = $1
       AND (earlier.state IN ('failed', 'canceled')
         OR (earlier.state = 'complete' AND ${missed.replace("%", "earlier.id")}))
       AND NOT EXISTS (
         SELECT 1 FROM jobs delivered
         WHERE ${sameVideo("delivered")} AND delivered.state = 'complete'
           AND delivered.created_at > earlier.created_at
           AND NOT ${missed.replace("%", "delivered.id")})
     ORDER BY earlier.created_at DESC LIMIT 5`,
    [jobId, providerId],
  );
  return rows.map((row) => row.id);
}
