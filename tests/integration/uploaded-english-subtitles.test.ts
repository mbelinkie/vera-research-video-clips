import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AuthenticatedActor,
  CaptionTrackCandidate,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  createTranscriptPipelineExecutor,
  type TranscriptPublicationClient,
} from "../../apps/worker/src/pipeline.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import { confirmRightsBasis } from "../fixtures/rights-basis.ts";
import { allowFixturePaidTranslation } from "../fixtures/paid-translation.ts";
import { SharedProjectCatalog } from "@research-video/catalog";

const videoId = "M7lc1UVf-VE";
const consent = {
  provider: "amazon-translate" as const,
  disclosureVersion: 1 as const,
  transcriptTextTransferAccepted: true as const,
};
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function caption(
  language: string,
  kind: "manual" | "automatic",
  spokenLanguage = "ko",
): CaptionTrackCandidate {
  return {
    id: `fixture:${kind}:${language}`,
    language,
    kind,
    translatable: false,
    downloadAccess: "available",
    spokenLanguage,
  };
}

/** The real worker pipeline against the real catalog and database. */
async function run(options: {
  tracks?: CaptionTrackCandidate[];
  englishFails?: boolean;
  consented?: boolean;
  /** Changes the English the worker sends, as a faulty worker might. */
  alterEnglish?: (track: Record<string, unknown>) => void;
}) {
  const database = await createMigratedCloudTestDatabase();
  cleanups.push(() => database.close());
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(database, store);
  const worker: AuthenticatedActor = {
    userId: randomUUID(),
    externalSubject: "fixture:worker",
  };
  await catalog.registerUser(worker, "Worker");
  const project = await catalog.createProject(worker, { name: "Foreign" });
  if (options.consented) {
    await confirmRightsBasis(catalog, worker, project.id);
    await allowFixturePaidTranslation(database, catalog, worker, project.id);
  }
  const { batch } = await catalog.createTranscriptionBatch(worker, {
    projectId: project.id,
    name: "Paste",
    ...(options.consented ? { acceptedEstimateMicros: 1_000_000 } : {}),
    options: {
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
      ...(options.consented ? { translationConsent: consent } : {}),
    },
    items: [
      {
        inputIndex: 0,
        input: `https://youtu.be/${videoId}`,
        status: "ready",
        processingNeed: "transcription",
        youtubeVideoId: videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
        title: "Seoul market",
        durationMs: 60_000,
      },
    ],
  });
  const claimed = (await catalog.claimTranscriptionJob(worker, "local", 120))!;
  const publication: TranscriptPublicationClient = {
    createUpload: (jobId, { attempt, ...input }) =>
      catalog.createClaimedTranscriptUpload(worker, jobId, attempt, input),
    upload: async (target, sent, contentType) => {
      let bytes = sent;
      if (target.type === "english-normalized" && options.alterEnglish) {
        const transcript = JSON.parse(new TextDecoder().decode(sent));
        options.alterEnglish(transcript.track);
        bytes = new TextEncoder().encode(JSON.stringify(transcript));
      }
      const stored = await store.put({
        key: target.objectKey,
        bytes,
        contentType,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      return {
        type: target.type,
        objectKey: stored.key,
        objectVersionId: stored.versionId,
        byteSize: bytes.byteLength,
        sha256: stored.sha256,
      };
    },
    finalize: (jobId, { attempt, ...input }) =>
      catalog.finalizeTranscript(worker, input, { jobId, attempt }),
    keepOriginal: (jobId, input) =>
      catalog.keepOriginalTranscript(worker, jobId, input),
    readKeptOriginal: (jobId, attempt) =>
      catalog.readKeptOriginalForJob(worker, jobId, attempt),
  };
  const scratchRoot = await mkdtemp(join(tmpdir(), "uploaded-english-"));
  cleanups.push(() => rm(scratchRoot, { recursive: true, force: true }));
  const paid = vi.fn();
  const outcome = await createTranscriptPipelineExecutor({
    scratchRoot,
    publication,
    claimedTranslation: { translate: paid },
    captions: {
      discover: async () =>
        options.tracks ?? [caption("en", "manual"), caption("ko", "automatic")],
      acquire: async (_videoId, track, scratch) => {
        if (track.language === "en" && options.englishFails)
          throw new Error("refused");
        const contents =
          track.language === "en"
            ? "WEBVTT\n\n00:00.400 --> 00:01.600\nHello everyone\n"
            : // Real automatic captions time each word, uploaded ones never do.
              "WEBVTT\n\n00:00.000 --> 00:02.000\n안녕하세요<00:00:01.000><c> 여러분</c>\n";
        const path = join(scratch, `${track.language}.vtt`);
        await writeFile(path, contents);
        return {
          videoId,
          track,
          path,
          format: "vtt",
          byteSize: Buffer.byteLength(contents),
          provider: "yt-dlp",
        };
      },
    },
  })(claimed, {
    signal: new AbortController().signal,
    setStage: async () => undefined,
    recordSourcePlan: async () => undefined,
    reportProgress: () => undefined,
    observeLanguageEvidence: (request) =>
      catalog.observeWorkerLanguageEvidence(worker, claimed.job.id, request),
  }).then(
    () => "published",
    (error: { code?: string; message: string }) => error.code ?? error.message,
  );
  expect(paid).not.toHaveBeenCalled();
  expect(await readdir(scratchRoot)).toEqual([]);
  return {
    outcome,
    item: (await catalog.getTranscriptionBatch(worker, project.id, batch.id))
      .items[0]!,
    evidence: () =>
      catalog.readPublishedClipEvidenceTracks(worker, project.id, videoId),
    translation: () =>
      catalog.getVideoTranslationStatus(worker, project.id, videoId),
  };
}

describe("English subtitles uploaded with a foreign video", () => {
  it.each([false, true])(
    "are published beside the original (paid translation allowed: %s)",
    async (consented) => {
      const f = await run({ consented });
      expect(f.outcome).toBe("published");
      expect(f.item.state).toBe("ready_for_review");
      const { original, english } = await f.evidence();
      expect(original!.track).toMatchObject({
        language: "ko",
        source: "youtube-auto",
        timingPrecision: "estimated",
      });
      expect(english.track).toMatchObject({
        language: "en",
        source: "youtube-manual",
        sourceTrackId: original!.track.id,
      });
      expect(original!.segments[0]).toMatchObject({ startMs: 0, endMs: 2_000 });
      expect(english.segments[0]).toMatchObject({ startMs: 400, endMs: 1_600 });
    },
  );

  it.each([false, true])(
    "leave the original and an offer when unreadable (paid translation allowed: %s)",
    async (consented) => {
      const f = await run({ consented, englishFails: true });
      expect(f.outcome).toBe("language_gate_actionable");
      expect(f.item).toMatchObject({
        state: "blocked",
        error: { code: "translation_offered" },
      });
      expect(await f.translation()).toMatchObject({ language: "ko" });
    },
  );

  it("still ask when YouTube contradicts itself about the speech", async () => {
    const f = await run({
      tracks: [caption("en", "manual", "en"), caption("ko", "automatic", "en")],
    });
    expect(f.outcome).toBe("language_gate_actionable");
    expect(f.item.state).toBe("needs_language_confirmation");
  });

  it.each<[string, (track: Record<string, unknown>) => void]>([
    [
      "passes for the paid result",
      (track) => (track.provider = consent.provider),
    ],
    ["belongs to no original", (track) => delete track.sourceTrackId],
    ["belongs to another video", (track) => (track.videoId = "aaaaaaaaaaa")],
  ])(
    "are refused on a paid job when the English %s",
    async (_, alterEnglish) => {
      const f = await run({ consented: true, alterEnglish });
      expect(f.outcome).toBe("transcript_integrity_failed");
      expect(f.item.state).not.toBe("ready_for_review");
    },
  );
});
