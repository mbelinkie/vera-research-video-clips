import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  VideoTranslationStatusSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { normalizeGeneratedTranscript } from "@research-video/transcript";
import { HttpTranscriptPublicationClient } from "../../worker/src/pipeline.ts";
import { createCloudApi } from "./app.ts";

const actor: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "cognito:fixture:worker",
};
const videoId = "M7lc1UVf-VE";

it("serves the translation offer to a worker and to the page", async () => {
  const jobId = randomUUID();
  const projectId = randomUUID();
  const transcript = await normalizeGeneratedTranscript({
    videoId,
    language: "ko",
    provider: "fixture",
    model: "fixture",
    segments: [{ startMs: 0, endMs: 1_000, text: "안녕하세요" }],
  });
  const offered = {
    language: "ko",
    languageName: "Korean",
    state: "offered" as const,
  };
  const catalog = {
    keepOriginalTranscript: vi.fn(async () => undefined),
    readKeptOriginalForJob: vi.fn(async () => transcript),
    readKeptOriginalTranscript: vi.fn(async () => transcript),
    getVideoTranslationStatus: vi.fn(async (): Promise<unknown> => offered),
    startVideoTranslation: vi.fn(async () => offered),
    cancelVideoTranslation: vi.fn(async () => offered),
    addEnglishSubtitles: vi.fn(async () => undefined),
  };
  const app = createCloudApi({
    catalog: catalog as unknown as SharedProjectCatalog,
    authenticate: async () => actor,
  });
  // The worker's own client, over the real routes.
  const worker = new HttpTranscriptPublicationClient({
    baseUrl: "http://127.0.0.1",
    authorization: "Bearer fixture",
    fetcher: async (url, init) => {
      const reply = await app.inject({
        method: "POST",
        url: new URL(url as URL).pathname,
        headers: { "content-type": "application/json" },
        payload: init!.body as string,
      });
      return new Response(reply.statusCode === 204 ? null : reply.body, {
        status: reply.statusCode,
      });
    },
  });
  const kept = { attempt: 1, translatable: true, transcript };
  await worker.keepOriginal(jobId, kept);
  expect(catalog.keepOriginalTranscript).toHaveBeenCalledWith(
    actor,
    jobId,
    kept,
  );
  expect(await worker.readKeptOriginal(jobId, 2)).toEqual(transcript);
  expect(catalog.readKeptOriginalForJob).toHaveBeenCalledWith(actor, jobId, 2);

  const base = `/api/projects/${projectId}/transcripts`;
  const status = await app.inject({ url: `${base}/translation/${videoId}` });
  expect(status.json()).toEqual(offered);
  expect(status.headers["cache-control"]).toBe("no-store");
  const paused = { ...offered, state: "paused" };
  catalog.getVideoTranslationStatus.mockResolvedValueOnce(paused);
  const pausedReply = await app.inject({
    url: `${base}/translation/${videoId}`,
  });
  expect(pausedReply.statusCode).toBe(200);
  expect(pausedReply.headers["cache-control"]).toBe("no-store");
  expect(VideoTranslationStatusSchema.parse(pausedReply.json())).toEqual(
    paused,
  );
  expect(catalog.getVideoTranslationStatus).toHaveBeenLastCalledWith(
    actor,
    projectId,
    videoId,
  );
  expect(
    (await app.inject({ url: `${base}/original/${videoId}` })).json(),
  ).toEqual(transcript);
  const post = (path: string, payload?: object) =>
    app.inject({
      method: "POST",
      url: `${base}/translation/${videoId}${path}`,
      ...(payload ? { payload } : {}),
    });
  expect((await post("")).json()).toEqual(offered);
  expect((await post("/cancel")).json()).toEqual(offered);
  const subtitles = { format: "srt", text: "1\n..." };
  expect((await post("/english-subtitles", subtitles)).statusCode).toBe(204);
  expect(catalog.addEnglishSubtitles).toHaveBeenCalledWith(
    actor,
    projectId,
    videoId,
    subtitles,
  );
  await app.close();
});
