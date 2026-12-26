import { expect, it } from "vitest";
import {
  failedTimedImportDraft,
  expiredTimedImportDraft,
  retryTimedImportDraft,
  type TimedImportDraft,
} from "./timed-transcript-retry.ts";

const original = new File(["original"], "original.srt");
const english = new File(["english"], "english.srt");
const attempt: TimedImportDraft = {
  phase: "uploading",
  original,
  english,
  createIdempotencyKey: "create-1",
  finalizeIdempotencyKey: "finalize-1",
};

it("starts a fresh import with the selected files after confirmed grant expiry", () => {
  const expired = Object.assign(
    new Error("Timed transcript import grant has expired."),
    { code: "timed_transcript_import_expired", status: 409 },
  );
  const retry = failedTimedImportDraft(attempt, expired);
  expect(retry.phase).toBe("failed");
  expect(retry.original).toBe(original);
  expect(retry.english).toBe(english);
  expect(retry.createIdempotencyKey).toBeUndefined();
  expect(retry.finalizeIdempotencyKey).toBeUndefined();
});

it("preserves the attempt on an ambiguous upload failure", () => {
  expect(failedTimedImportDraft(attempt, new Error("network lost"))).toEqual({
    ...attempt,
    phase: "failed",
    error: "network lost",
  });
});

const withReceipts: TimedImportDraft = {
  ...attempt,
  importId: "import-1",
  originalReceipt: {
    objectVersionId: "v1",
    byteSize: 8,
    sha256: "a".repeat(64),
  },
  englishReceipt: {
    objectVersionId: "v2",
    byteSize: 7,
    sha256: "b".repeat(64),
  },
  finalizeTakeoverAttempts: 1,
};
const expiredStatus = {
  importId: "import-1",
  projectId: "project-1",
  catalogVideoId: "video-1",
  batchItemId: "item-1",
  state: "expired" as const,
  version: 2,
  sourceLanguage: "es",
  targetLanguage: "en" as const,
  languageDecisionId: "decision-1",
  languageDecisionVersion: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:15:00.000Z",
};

it("clears receipts, import identity, and both keys on confirmed expiry", () => {
  const expired = Object.assign(new Error("Expired"), {
    code: "timed_transcript_import_expired",
    status: 409,
  });
  expect(failedTimedImportDraft(withReceipts, expired)).toEqual({
    phase: "failed",
    original,
    english,
    error: "Expired",
  });
  expect(
    retryTimedImportDraft({ ...withReceipts, status: expiredStatus }),
  ).toEqual({
    phase: "idle",
    original,
    english,
  });
  expect(expiredTimedImportDraft(withReceipts, expiredStatus)).toMatchObject({
    phase: "failed",
    original,
    english,
  });
  expect(
    expiredTimedImportDraft(withReceipts, expiredStatus).importId,
  ).toBeUndefined();
});

it("does not discard identifiers on unrelated status or conflicts", () => {
  const stale = {
    ...withReceipts,
    status: { ...expiredStatus, importId: "other-import" },
  };
  expect(retryTimedImportDraft(stale)).toBe(stale);
  const genericConflict = Object.assign(
    new Error("Timed transcript import grant has expired."),
    {
      code: "conflict",
      status: 409,
    },
  );
  expect(failedTimedImportDraft(withReceipts, genericConflict)).toEqual({
    ...withReceipts,
    phase: "failed",
    error: genericConflict.message,
  });
});
