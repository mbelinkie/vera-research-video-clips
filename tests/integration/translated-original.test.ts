import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type {
  AcquiredMedia,
  MediaAcquisitionProvider,
} from "@research-video/media";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import { normalizeGeneratedTranscript } from "@research-video/transcript";
import { hostedLoggingTracks } from "../../apps/web/src/clip-request.ts";
import { computerTranslation } from "../../apps/web/src/translation-offer.tsx";
import { createTranscriptPipelineExecutor } from "../../apps/worker/src/pipeline.ts";
import { ClaimingTranscriptionWorker } from "../../apps/worker/src/worker.ts";
import { createPilotWorkerAdapter } from "../../scripts/pilot-host/worker.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";

const videoId = "M7lc1UVf-VE";

it("keeps automatic captions beside the English a computer made from them (#837)", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-837-"));
  const database = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new LocalTranscriptObjectStore(join(root, "objects")),
    );
    const owner = { userId: randomUUID(), externalSubject: "fixture:owner" };
    await catalog.registerUser(owner, "Pilot Owner", "pilot_owner");
    const project = await catalog.createProject(owner, { name: "Foreign" });
    await catalog.addVideo(
      owner,
      project.id,
      {
        youtubeVideoId: videoId,
        title: "Seoul market",
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
        durationMs: 2_000,
      },
      { automaticLocalProcessing: true },
    );
    const adapter = createPilotWorkerAdapter(
      catalog,
      owner,
      (action) => action(),
      120,
    );
    const worker = new ClaimingTranscriptionWorker(
      adapter,
      createTranscriptPipelineExecutor({
        scratchRoot: join(root, "scratch"),
        publication: adapter,
        media: {
          acquireAuthorizedSource: async (_id: string, scratch: string) => {
            const scratchPath = join(scratch, "audio.flac");
            await writeFile(scratchPath, "audio");
            return { scratchPath } as AcquiredMedia;
          },
        } as unknown as MediaAcquisitionProvider,
        captions: {
          discover: async () => [
            {
              id: "ko-orig",
              language: "ko",
              spokenLanguage: "ko",
              kind: "automatic",
              translatable: false,
              downloadAccess: "available",
            },
          ],
          acquire: async (id, track, scratch) => {
            // YouTube marks when each word of an automatic caption starts.
            const contents =
              "WEBVTT\n\n00:00.000 --> 00:02.000\n안녕하세요<00:00:01.000><c> 여러분</c>\n";
            const path = join(scratch, "original.vtt");
            await writeFile(path, contents);
            return {
              videoId: id,
              track,
              path,
              format: "vtt",
              byteSize: Buffer.byteLength(contents),
              provider: "fixture",
            };
          },
        },
        speechTranslation: {
          checkLanguageSupport: (sourceLanguage: string) => ({
            state: "supported",
            provider: "whisper.cpp",
            operation: "speech_to_text",
            sourceLanguage,
          }),
          translateSpeech: async ({ original, onProgress }) => {
            onProgress!(50);
            // The installed worker must pass this on, or no time left shows (#843).
            await vi.waitFor(async () =>
              expect(
                (
                  await catalog.getVideoTranslationStatus(
                    owner,
                    project.id,
                    videoId,
                  )
                ).progress?.percent,
              ).toBe(50),
            );
            return normalizeGeneratedTranscript({
              videoId,
              language: "en",
              provider: "whisper.cpp",
              model: "fixture",
              segments: [{ startMs: 0, endMs: 2_000, text: "Hello everyone" }],
              sourceTrackId: original.track.id,
            });
          },
        },
      }),
    );
    await worker.runOnce();
    const original = await catalog.readKeptOriginalTranscript(
      owner,
      project.id,
      videoId,
    );
    expect(original.track.schemaVersion).toBe(2);
    await catalog.startVideoTranslation(owner, project.id, videoId);
    await worker.runOnce();

    const tracks = await catalog.readPublishedClipEvidenceTracks(
      owner,
      project.id,
      videoId,
    );
    expect(tracks.english.track.schemaVersion).toBe(1);
    expect(tracks.original).toEqual(original);
    // What the page needs to say so, and to log a clip.
    expect(computerTranslation(tracks)).toEqual(original);
    expect(hostedLoggingTracks(tracks)?.display).toEqual(tracks.english);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
