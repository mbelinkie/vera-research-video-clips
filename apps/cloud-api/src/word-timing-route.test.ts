import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import { createCloudApi } from "./app.ts";

const actor: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "cognito:fixture:worker",
};

it("serves the word-timing worker and the reader's status poll", async () => {
  const jobId = randomUUID();
  const projectId = randomUUID();
  const transcriptVersionId = randomUUID();
  const catalog = {
    claimWordTimingJob: vi.fn(async () => undefined),
    heartbeatWordTimingJob: vi.fn(async () => undefined),
    failWordTimingJob: vi.fn(async () => undefined),
    completeWordTiming: vi.fn(async () => ({ outcome: "published" as const })),
    getTranscriptWordTimingStatus: vi.fn(async () => ({
      transcriptVersionId,
      state: "pending" as const,
    })),
  };
  const app = createCloudApi({
    catalog: catalog as unknown as SharedProjectCatalog,
    authenticate: async () => actor,
  });
  const post = (path: string, payload: object) =>
    app.inject({
      method: "POST",
      url: `/api/transcription-jobs/word-timing/${path}`,
      payload,
    });
  expect((await post("claim", { leaseSeconds: 120 })).statusCode).toBe(204);
  expect(catalog.claimWordTimingJob).toHaveBeenCalledWith(actor, 120);
  expect(
    (await post(`${jobId}/heartbeat`, { attempt: 1, leaseSeconds: 120 }))
      .statusCode,
  ).toBe(204);
  const failure = { attempt: 1, code: "word_timing_failed", retryable: true };
  expect((await post(`${jobId}/fail`, failure)).statusCode).toBe(204);
  expect(catalog.failWordTimingJob).toHaveBeenCalledWith(actor, jobId, failure);
  // A three-hour video has tens of thousands of words.
  const result = {
    attempt: 1,
    artifactId: "fixture",
    tokens: Array.from({ length: 40_000 }, (_, index) => ({
      tokenId: randomUUID(),
      status: "acoustic" as const,
      startMs: index * 300,
      endMs: index * 300 + 200,
    })),
  };
  const completed = await post(`${jobId}/complete`, result);
  expect(completed.json()).toEqual({ outcome: "published" });
  expect(catalog.completeWordTiming).toHaveBeenCalledWith(actor, jobId, result);

  const status = await app.inject({
    url: `/api/projects/${projectId}/transcripts/word-timing/M7lc1UVf-VE`,
  });
  expect(status.json()).toEqual({ transcriptVersionId, state: "pending" });
  expect(status.headers["cache-control"]).toBe("no-store");
  await app.close();
});
