import { reviewPaidStart } from "./paid-estimate.tsx";
import { normalizeYouTubeUrl } from "@research-video/providers";
import type { z } from "zod";
import {
  BatchOptionsSchema,
  batchReceiptProviderIdentity,
  type BatchPreflightItem,
  BatchPreflightRequestSchema,
  BatchPreflightResponseSchema,
  CreateTranscriptionBatchRequestSchema,
  CreateTranscriptionBatchResponseSchema,
  type BatchPreflightResponse,
  type TranscriptionExecutionPolicy,
  type CloudTranslationConsent,
  type CreateTranscriptionBatchResponse,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

/** Only these typed atomic refusals prove the named batch was not admitted. */
export function isDefiniteBulkRefusal(error: unknown): boolean {
  return (
    error instanceof ResearchRequestError &&
    ((error.status === 429 && error.code === "transcription_queue_limit") ||
      (error.status === 409 && error.code === "rights_basis_required"))
  );
}

/** The server looked the one link up, got nothing, and admitted nothing. */
export class VideoNotFoundError extends Error {
  constructor() {
    super(
      "YouTube did not return this video. Try again. If it keeps happening, check the link.",
    );
  }
}

/** A known admitted batch can only retry its exact post-admission handoff. */
export function bulkAdmissionAction(
  admission: { key: object } | undefined,
  key: object,
): "create" | "handoff" | "blocked" {
  return admission ? (admission.key === key ? "handoff" : "blocked") : "create";
}

/** Search review displays only the server's disposition, never a guessed cost or status. */
export function searchReviewStatus(item: BatchPreflightItem) {
  switch (item.status) {
    case "ready":
      return { label: "Ready", detail: "Will be transcribed.", tone: "ready" };
    case "existing-transcript":
      return {
        label: "Already transcribed",
        detail: "Already in this project. VERA will use the transcript it has.",
        tone: "ready",
      };
    case "duplicate":
      return {
        label: "Duplicate",
        detail: "Already in this project or group. It will be skipped.",
        tone: "duplicate",
      };
    default:
      return {
        label: "Can’t be added",
        detail: item.error?.message ?? "This video could not be checked.",
        tone: "blocked",
      };
  }
}

export function searchReviewAddable(items: readonly BatchPreflightItem[]) {
  return items.filter(
    (item) => item.status === "ready" || item.status === "existing-transcript",
  ).length;
}

export function searchReviewName(query: string) {
  return ("YouTube: " + (query.trim() || "search")).slice(0, 160);
}

/** Returning to the basket must never permit a second attempt after uncertain creation. */
export function canReturnToSearch(
  busy: string | undefined,
  uncertain: boolean,
  admitted: boolean,
) {
  return busy !== "create" && busy !== "handoff" && !uncertain && !admitted;
}

export function bulkInputs(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export const BatchRequestOptionsSchema = BatchPreflightRequestSchema.omit({
  inputs: true,
});
type BatchRequestOptions = z.infer<typeof BatchRequestOptionsSchema>;

function verifyOptions(
  requested: BatchRequestOptions,
  received: BatchRequestOptions,
) {
  if (
    JSON.stringify(
      BatchOptionsSchema.parse({
        ...requested,
        sourcePolicy: requested.sourcePolicy ?? received.sourcePolicy,
      }),
    ) !== JSON.stringify(BatchOptionsSchema.parse(received))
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
  options: BatchRequestOptions,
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

export type SearchPicksReview = {
  /** One row for each pick, in the order the picks were sent. */
  items: BatchPreflightItem[];
  /** The picks a batch may hold, and the server's own check of exactly those. */
  inputs: string[];
  result: BatchPreflightResponse;
};

/**
 * Check picks from YouTube search. A pick the server finds in this project is
 * shown as a duplicate and left out, whatever its transcription state. The rest
 * are checked again without it, so the cost and review ID cover only them.
 */
export async function preflightSearchPicks(
  request: ResearchRequest,
  projectId: string,
  inputs: string[],
  options: BatchRequestOptions,
  signal: AbortSignal,
): Promise<SearchPicksReview> {
  const items: BatchPreflightItem[] = [];
  let rest = inputs.map((input, inputIndex) => ({ input, inputIndex }));
  for (;;) {
    const result = await preflightBulkSources(
      request,
      projectId,
      rest.map((pick) => pick.input),
      options,
      signal,
    );
    const here = new Set<number>();
    const rows = result.items.map((item) => {
      const { inputIndex } = rest[item.inputIndex]!;
      // Existing transcripts are already scoped to this project.
      if (
        item.error?.code !== "already_in_project" &&
        item.status !== "existing-transcript"
      )
        return { ...item, inputIndex };
      here.add(inputIndex);
      return { ...item, inputIndex, status: "duplicate" as const };
    });
    if (!here.size)
      return {
        items: [...items, ...rows],
        inputs: rest.map((pick) => pick.input),
        result,
      };
    items.push(...rows.filter((row) => here.has(row.inputIndex)));
    rest = rest.filter((pick) => !here.has(pick.inputIndex));
    if (!rest.length)
      return { items, inputs: [], result: { ...result, paidEstimate: null } };
  }
}

export async function createBulkSources(
  request: ResearchRequest,
  projectId: string,
  name: string,
  inputs: string[],
  options: BatchRequestOptions,
  reviewed: BatchPreflightResponse,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const paidStart = reviewPaidStart(
    reviewed,
    options.transcriptionExecutionPolicy,
  );
  if (reviewed.projectId !== projectId || !paidStart.canStart)
    throw new ResearchScopeError(
      "Run an eligible preflight for this project first.",
    );
  verifyInputs(inputs, reviewed.items);
  verifyOptions(options, reviewed.options);
  const body = CreateTranscriptionBatchRequestSchema.parse({
    name,
    inputs,
    ...options,
    reviewedSourcePolicy: reviewed.options.sourcePolicy,
    ...(reviewed.reviewId ? { reviewId: reviewed.reviewId } : {}),
    ...paidStart.start,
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

/** A pasted link is explicit admission only for the ordinary local path.
 * Any cloud execution or transcript transfer consent keeps the reviewed flow. */
export function ordinaryYouTubeOptions(
  policy?: TranscriptionExecutionPolicy,
  consent?: CloudTranslationConsent,
): BatchRequestOptions | undefined {
  if (consent || (policy && policy.execution !== "local")) return undefined;
  return BatchRequestOptionsSchema.parse({
    executionLocation: "local",
    priority: "normal",
    transcriptionExecutionPolicy: policy ?? {
      schemaVersion: 1,
      execution: "local",
      fallback: "local",
    },
  });
}

export type AdmittedYouTubeIdentity = Readonly<{
  projectId: string;
  sourceId: string;
  videoId: string;
  canonicalUrl: string;
}>;

/** Verify the exact one-item admission; this is playback identity, not a
 * replacement for the authoritative source row or its mutation permissions. */
export function verifyAdmittedYouTubeIdentity(
  projectId: string,
  url: string,
  batch: CreateTranscriptionBatchResponse,
): AdmittedYouTubeIdentity {
  const canonical = normalizeYouTubeUrl(url);
  const item = batch.items[0];
  const legacyProviderMediaId = item
    ? batchReceiptProviderIdentity(item).providerMediaId
    : undefined;
  if (
    batch.batch.projectId !== projectId ||
    batch.items.length !== 1 ||
    !item ||
    item.inputIndex !== 0 ||
    item.batchId !== batch.batch.id ||
    item.canonicalUrl !== canonical.canonicalUrl ||
    (legacyProviderMediaId !== undefined &&
      legacyProviderMediaId !== canonical.videoId) ||
    (item.sourceIdentity &&
      (item.sourceIdentity.provider !== "youtube" ||
        item.sourceIdentity.providerMediaId !== canonical.videoId ||
        item.sourceIdentity.canonicalUrl !== canonical.canonicalUrl)) ||
    !item.catalogVideoId ||
    (item.status !== "ready" && item.status !== "existing-transcript") ||
    (batch.captureReceipt &&
      batch.captureReceipt.sourceId !== item.catalogVideoId)
  )
    throw new ResearchScopeError("The admitted video could not be verified.");
  try {
    if (normalizeYouTubeUrl(item.input).videoId !== canonical.videoId)
      throw new Error("Wrong input");
  } catch {
    throw new ResearchScopeError("The admitted video could not be verified.");
  }
  return {
    projectId,
    sourceId: item.catalogVideoId,
    videoId: canonical.videoId,
    canonicalUrl: canonical.canonicalUrl,
  };
}

export function singleAdmissionAction(
  state: "uncertain" | "admitted" | undefined,
) {
  return state === "admitted"
    ? "handoff"
    : state === "uncertain"
      ? "reconcile"
      : "lookup";
}

/** No client preflight for an ordinary single link; the normal server POST
 * still performs its own authorization, preflight, quota and job admission. */
export async function submitOrdinaryYouTube(
  request: ResearchRequest,
  projectId: string,
  url: string,
  options: BatchRequestOptions,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const ordinary = ordinaryYouTubeOptions(
    options.transcriptionExecutionPolicy,
    options.translationConsent,
  );
  if (!ordinary)
    throw new ResearchScopeError(
      "Review this provider choice before creating a batch.",
    );
  verifyOptions(options, ordinary);
  const { canonicalUrl } = normalizeYouTubeUrl(url);
  const body = CreateTranscriptionBatchRequestSchema.parse({
    ...ordinary,
    name: "Immediate review",
    inputs: [canonicalUrl],
    directAdd: true,
  });
  async function postOnce() {
    signal.throwIfAborted();
    try {
      return await readResearch(
        request,
        projectPath(projectId) + "/transcription-batches",
        CreateTranscriptionBatchResponseSchema,
        { ...jsonWrite("POST", body), signal },
      );
    } catch (cause) {
      signal.throwIfAborted();
      if (
        cause instanceof ResearchRequestError &&
        cause.status === 422 &&
        cause.code === "direct_youtube_metadata_unavailable"
      )
        throw new VideoNotFoundError();
      throw cause;
    }
  }
  // This refusal proves the first POST stopped before admitting any work.
  const response = await postOnce().catch((cause: unknown) => {
    if (!(cause instanceof VideoNotFoundError)) throw cause;
    return postOnce();
  });
  signal.throwIfAborted();
  if (
    response.batch.name !== body.name ||
    response.items[0]?.input !== canonicalUrl
  )
    throw new ResearchScopeError("Created batch does not match the request.");
  verifyOptions(ordinary, response.batch);
  verifyAdmittedYouTubeIdentity(projectId, canonicalUrl, response);
  return response;
}
