import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  BatchOptionsSchema,
  batchReceiptProviderIdentity,
  type BatchPreflightItem,
  BatchPreflightRequestSchema,
  BatchPreflightResponseSchema,
  CreateTranscriptionBatchRequestSchema,
  CreateTranscriptionBatchResponseSchema,
  type BatchPreflightResponse,
  type BatchOptions,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

/** Only this typed atomic refusal proves the named batch was not admitted. */
export function isDefiniteBulkQuotaRefusal(error: unknown): boolean {
  return (
    error instanceof ResearchRequestError &&
    error.status === 429 &&
    error.code === "transcription_queue_limit"
  );
}

/** A known admitted batch can only retry its exact post-admission handoff. */
export function bulkAdmissionAction(
  admission: { key: object } | undefined,
  key: object,
): "create" | "handoff" | "blocked" {
  return admission ? (admission.key === key ? "handoff" : "blocked") : "create";
}

export function bulkInputs(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function verifyOptions(options: BatchOptions, reviewed: BatchOptions) {
  if (
    JSON.stringify(BatchOptionsSchema.parse(options)) !==
    JSON.stringify(BatchOptionsSchema.parse(reviewed))
  )
    throw new ResearchScopeError("Preflight options do not match the request.");
}

function verifyInputs(
  inputs: readonly string[],
  items: readonly BatchPreflightItem[],
) {
  if (
    items.length !== inputs.length ||
    new Set(items.map((item) => item.inputIndex)).size !== inputs.length ||
    items.some((item) => {
      if (inputs[item.inputIndex] !== item.input) return true;
      const { providerMediaId, canonicalUrl } =
        batchReceiptProviderIdentity(item);
      if (providerMediaId === undefined && canonicalUrl === undefined)
        return false;
      try {
        const expected = normalizeYouTubeUrl(item.input);
        return (
          (providerMediaId !== undefined &&
            providerMediaId !== expected.videoId) ||
          (canonicalUrl !== undefined &&
            normalizeYouTubeUrl(canonicalUrl).videoId !== expected.videoId)
        );
      } catch {
        return true;
      }
    })
  )
    throw new ResearchScopeError(
      "Batch response does not match the reviewed inputs.",
    );
}

export async function preflightBulkSources(
  request: ResearchRequest,
  projectId: string,
  inputs: string[],
  options: BatchOptions,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const body = BatchPreflightRequestSchema.parse({ inputs, ...options });
  const response = await readResearch(
    request,
    projectPath(projectId) + "/videos/preflight",
    BatchPreflightResponseSchema,
    { ...jsonWrite("POST", body), signal },
  );
  signal.throwIfAborted();
  if (response.projectId !== projectId)
    throw new ResearchScopeError("Preflight belongs to another project.");
  verifyInputs(body.inputs, response.items);
  verifyOptions(options, response.options);
  return response;
}

export async function createBulkSources(
  request: ResearchRequest,
  projectId: string,
  name: string,
  inputs: string[],
  options: BatchOptions,
  reviewed: BatchPreflightResponse,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (reviewed.projectId !== projectId || reviewed.paidEstimate?.fits === false)
    throw new ResearchScopeError(
      "Run an eligible preflight for this project first.",
    );
  verifyInputs(inputs, reviewed.items);
  verifyOptions(options, reviewed.options);
  const body = CreateTranscriptionBatchRequestSchema.parse({
    name,
    inputs,
    ...options,
    ...(reviewed.reviewId ? { reviewId: reviewed.reviewId } : {}),
  });
  const response = await readResearch(
    request,
    projectPath(projectId) + "/transcription-batches",
    CreateTranscriptionBatchResponseSchema,
    { ...jsonWrite("POST", body), signal },
  );
  signal.throwIfAborted();
  if (
    response.batch.projectId !== projectId ||
    response.batch.name !== body.name ||
    response.items.some((item) => item.batchId !== response.batch.id)
  )
    throw new ResearchScopeError("Created batch does not match the request.");
  verifyInputs(body.inputs, response.items);
  return response;
}
