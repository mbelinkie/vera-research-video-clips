import {
  CreateTranscriptionBatchResponseSchema,
  ProjectVideoWorklistItemSchema,
  type TranscriptionBatchItem,
} from "@research-video/contracts";

const fixtureId = (n: number) =>
  `019fbb95-cd76-7920-93fa-${n.toString().padStart(12, "0")}`;
export const processingFixture = {
  projectId: fixtureId(1),
  userId: fixtureId(2),
  videoId: fixtureId(3),
  siblingId: fixtureId(4),
  batchId: fixtureId(5),
  itemId: fixtureId(6),
  siblingItemId: fixtureId(7),
};
const at = "2026-12-10T12:00:00.000Z";

export function processingItem(
  videoId: string,
  itemId: string,
  state: TranscriptionBatchItem["state"] = "transcribing",
  version = 3,
  batchId = processingFixture.batchId,
): TranscriptionBatchItem {
  return {
    id: itemId,
    batchId,
    catalogVideoId: videoId,
    inputIndex: 0,
    input: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    status: "ready",
    processingNeed: "transcription",
    state,
    reviewStatus: "unreviewed",
    attempt: 1,
    version,
    createdAt: at,
    updatedAt: at,
  };
}

export function processingWorklistItem(
  projectId: string,
  item: TranscriptionBatchItem,
) {
  const videoId = item.catalogVideoId!;
  return ProjectVideoWorklistItemSchema.parse({
    projectId,
    video: {
      id: videoId,
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: "A fixture video",
      createdAt: at,
      updatedAt: at,
    },
    projectVideoVersion: 1,
    priority: "normal",
    completionPolicy: "researcher_or_administrator",
    triage: { state: "active", version: 1 },
    unreadActivityCount: 0,
    review: {
      id: fixtureId(8),
      cycleNumber: 1,
      status: "open",
      version: 1,
      openedAt: at,
    },
    activeFlagCount: 0,
    flaggers: [],
    flaggersTruncated: false,
    processing: {
      state: item.state === "canceling" ? "not_requested" : item.state,
      batchId: item.batchId,
      batchItemId: item.id,
      attempt: item.attempt,
      updatedAt: item.updatedAt,
    },
    keywordScan: {
      projectId,
      projectVideoId: videoId,
      status: "waiting_for_transcript",
      keywordSetVersion: 1,
      scannerSchemaVersion: 1,
      approvedKeywordCount: 0,
    },
    clipCount: 0,
    createdAt: at,
    updatedAt: at,
  });
}

export function processingBatch(
  projectId: string,
  items: TranscriptionBatchItem[],
) {
  return CreateTranscriptionBatchResponseSchema.parse({
    batch: {
      id: items[0]!.batchId,
      projectId,
      name: "Synthetic processing",
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
      dispatchStatus: "active",
      createdBy: processingFixture.userId,
      createdAt: at,
      updatedAt: at,
      version: 1,
    },
    items,
    summary: {
      total: items.length,
      ready: items.length,
      existingTranscripts: 0,
      duplicates: 0,
      unsupported: 0,
      metadataFailed: 0,
    },
    progress: {
      total: items.length,
      queued: 0,
      active: items.length,
      readyForReview: 0,
      blocked: 0,
      failed: 0,
      retryableFailed: 0,
      canceled: 0,
      unreviewed: items.length,
      reviewing: 0,
      reviewed: 0,
      skipped: 0,
    },
  });
}
