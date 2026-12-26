import type {
  ManualTimedTranscriptActivationStatus,
  ManualTimedTranscriptCandidateReviewPage,
  ManualTimedTranscriptImportStatus,
  ManualTimedTranscriptUploadReceipt,
} from "@research-video/contracts";

export type TimedImportDraft = Readonly<{
  phase:
    | "idle"
    | "creating"
    | "uploading"
    | "finalizing"
    | "finalized"
    | "reviewing"
    | "activating"
    | "activated"
    | "failed";
  original?: File;
  english?: File;
  importId?: string;
  originalReceipt?: ManualTimedTranscriptUploadReceipt;
  englishReceipt?: ManualTimedTranscriptUploadReceipt;
  createIdempotencyKey?: string;
  finalizeIdempotencyKey?: string;
  finalizeTakeoverAttempts?: number;
  status?: ManualTimedTranscriptImportStatus;
  review?: ManualTimedTranscriptCandidateReviewPage;
  activationIdempotencyKey?: string;
  activation?: ManualTimedTranscriptActivationStatus;
  error?: string;
}>;

export function failedTimedImportDraft(
  draft: TimedImportDraft,
  error: unknown,
): TimedImportDraft {
  const expired =
    error instanceof Error &&
    "code" in error &&
    error.code === "timed_transcript_import_expired" &&
    "status" in error &&
    error.status === 409;
  return {
    ...(expired ? freshTimedImportDraft(draft) : draft),
    phase: "failed",
    error:
      error instanceof Error ? error.message : "Unexpected request failure.",
  };
}

/** Only the matching server-confirmed expired attempt may discard its IDs. */
export function retryTimedImportDraft(
  draft: TimedImportDraft,
): TimedImportDraft {
  return draft.importId &&
    draft.status?.importId === draft.importId &&
    draft.status.state === "expired"
    ? freshTimedImportDraft(draft)
    : draft;
}

function freshTimedImportDraft(draft: TimedImportDraft): TimedImportDraft {
  return {
    phase: "idle",
    ...(draft.original ? { original: draft.original } : {}),
    ...(draft.english ? { english: draft.english } : {}),
  };
}

export function expiredTimedImportDraft(
  draft: TimedImportDraft,
  status: ManualTimedTranscriptImportStatus,
): TimedImportDraft {
  const retry = retryTimedImportDraft({ ...draft, status });
  return {
    ...retry,
    phase: "failed",
    error: "Timed transcript import grant has expired. Import again to retry.",
  };
}
