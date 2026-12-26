import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ActiveTranscriptBundle,
  ClaimedTranscriptionJob,
  FinalizedObject,
  NormalizedTranscript,
  TranscriptManifest,
  TranscriptUploadGrant,
} from "@research-video/contracts";
import {
  DerivedTranslationSchema,
  NormalizedTranscriptSchema,
} from "@research-video/contracts";
import * as transcriptUtilities from "@research-video/transcript";
import {
  applyAcousticAlignment,
  normalizeGeneratedTranscript,
  normalizeTranscriptFixture,
} from "@research-video/transcript";
import type {
  AcquiredMedia,
  MediaAcquisitionProvider,
} from "@research-video/media";
import {
  ProviderExecutionError,
  ProviderFinalFailureError,
  SourceUnavailableError,
  workCanceledCode,
  translateCanonicalTranscript,
  type TranslationRequest,
} from "@research-video/providers";
import { AwsTranscribeOperationPendingError } from "@research-video/providers/speech-aws-transcribe";
import { AlignmentShutdownUnconfirmedError } from "@research-video/providers/alignment-local";
import multilingualFixture from "../../../tests/fixtures/transcripts/romanian-multilingual.json" with { type: "json" };

import * as flacDuration from "./flac-duration.ts";
import {
  summarizeTranscriptTimings,
  type TranscriptTimingSample,
} from "./transcript-timing.ts";
import { WorkerBudgetDeniedError } from "./budget-denial.ts";
import {
  createTranscriptPipelineExecutor,
  LocalTranslationUnavailableError,
  PaidApprovalUsedError,
  PaidServiceDeniedError,
  PaidTermsChangedError,
  executeDerivedTranslation,
  HttpTranscriptPublicationClient,
  type ClaimedTranslationClient,
  type TranscriptPublicationClient,
} from "./pipeline.ts";
import { HttpClaimedTranslationClient } from "./translation-cloud.ts";
import {
  ActionableLanguageGateError,
  type TranscriptionExecutionContext,
} from "./worker.ts";

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  temporaryDirectories.clear();
});

describe("supplemental preferred translation worker", () => {
  it("translates directly from Romanian once and publishes a Spanish derivative", async () => {
    const original = normalizeTranscriptFixture(multilingualFixture.original);
    const projectId = randomUUID();
    const catalogVideoId = randomUUID();
    const baseTranscriptVersionId = randomUUID();
    const identity = {
      projectId,
      catalogVideoId,
      baseTranscriptVersionId,
      originalTrackId: original.track.id,
      originalContentSha256: original.track.contentSha256,
      targetLanguage: "es",
      provider: "fixture-translation",
      normalizationSchemaVersion: 1,
    };
    const translate = vi.fn(
      async (input: {
        segments: ReadonlyArray<{ id: string; text: string }>;
      }) => ({
        provider: "fixture-translation",
        segments: input.segments.map((segment, index) => ({
          sourceSegmentId: segment.id,
          text:
            index === 0
              ? "Este es un ejemplo rumano."
              : "La selección permanece vinculada por tiempo.",
        })),
      }),
    );
    const publish = vi.fn(async (input) =>
      DerivedTranslationSchema.parse({
        manifest: {
          schemaVersion: 1,
          id: randomUUID(),
          lineageId: randomUUID(),
          version: 1,
          identity,
          translatedTrackId: input.transcript.track.id,
          translatedTrackVersion: input.transcript.track.version,
          sourceTrackId: original.track.id,
          timingPrecision: "cue",
          idempotencyKey: input.idempotencyKey,
          createdBy: randomUUID(),
          createdAt: new Date().toISOString(),
          artifacts: [
            {
              type: "translated-normalized",
              objectKey: "fixture/translated.normalized.json",
              objectVersionId: "v1",
              byteSize: 123,
              sha256: "a".repeat(64),
            },
          ],
        },
        transcript: input.transcript,
      }),
    );
    const result = await executeDerivedTranslation({
      identity,
      idempotencyKey: "preferred:romanian:spanish",
      original,
      translation: { translate },
      publication: { publish },
    });
    expect(translate).toHaveBeenCalledOnce();
    expect(translate.mock.calls[0]?.[0]).toMatchObject({
      sourceLanguage: "ro",
      targetLanguage: "es",
    });
    expect(result.transcript.track).toMatchObject({
      kind: "translation",
      language: "es",
      sourceTrackId: original.track.id,
    });
    expect(publish).toHaveBeenCalledOnce();
  });
});

describe("HTTP transcript publication", () => {
  it("proxies memory upload targets through the authenticated cloud API", async () => {
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const projectId = randomUUID();
    const catalogVideoId = randomUUID();
    const lineageId = randomUUID();
    const objectKey = `projects/${projectId}/videos/${catalogVideoId}/transcripts/${lineageId}/v1/${uploadId}/english-normalized.json`;
    const bytes = new TextEncoder().encode('{"fixture":true}');
    const finalized = {
      type: "english-normalized" as const,
      objectKey,
      objectVersionId: randomUUID(),
      byteSize: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const fetchMock = vi.fn(
      async (input: string | URL | Request, _init?: RequestInit) => {
        const url = String(input);
        if (
          url.endsWith(`/api/transcription-jobs/${jobId}/transcript-uploads`)
        ) {
          return new Response(
            JSON.stringify({
              uploadId,
              jobId,
              projectId,
              catalogVideoId,
              lineageId,
              version: 1,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              targets: [
                {
                  type: "manifest",
                  objectKey: `${objectKey}.manifest`,
                  uploadUrl: `memory-upload://${encodeURIComponent(`${objectKey}.manifest`)}`,
                },
                {
                  type: "english-normalized",
                  objectKey,
                  uploadUrl: `memory-upload://${encodeURIComponent(objectKey)}`,
                },
              ],
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(finalized), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    const client = new HttpTranscriptPublicationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer fixture-worker",
      fetcher: fetchMock as unknown as typeof fetch,
    });

    const grant = await client.createUpload(jobId, {
      attempt: 2,
      lineageId,
      version: 1,
      artifactTypes: ["english-normalized"],
    });
    await expect(
      client.upload(grant.targets[1]!, bytes, "application/json"),
    ).resolves.toEqual(finalized);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      `https://api.example.test/api/transcription-jobs/${jobId}/transcript-uploads/${uploadId}/artifacts`,
    );
    const uploadRequest = JSON.parse(
      String((fetchMock.mock.calls[1]![1] as RequestInit).body),
    );
    expect(uploadRequest).toMatchObject({
      attempt: 2,
      type: "english-normalized",
      objectKey,
      contentType: "application/json",
      bytesBase64: Buffer.from(bytes).toString("base64"),
      sha256: finalized.sha256,
    });
  });
});

function claimedJob(): ClaimedTranscriptionJob {
  const jobId = randomUUID();
  const workerId = randomUUID();
  const timestamp = new Date().toISOString();
  return {
    job: {
      id: jobId,
      kind: "transcription",
      state: "claimed",
      projectId: randomUUID(),
      idempotencyKey: `transcription:${jobId}`,
      attempt: 1,
      payload: {
        batchId: randomUUID(),
        catalogVideoId: randomUUID(),
        youtubeVideoId: "M7lc1UVf-VE",
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "captions-then-generate",
        executionLocation: "local",
        priority: "normal",
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    lease: {
      jobId,
      workerId,
      attempt: 1,
      claimedAt: timestamp,
      heartbeatAt: timestamp,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  };
}

function publicationFixture() {
  const uploaded = new Map<string, Uint8Array>();
  const finalize = vi.fn(async () => ({}) as ActiveTranscriptBundle);
  const client: TranscriptPublicationClient = {
    createUpload: async (jobId, input) =>
      ({
        uploadId: randomUUID(),
        jobId,
        projectId: randomUUID(),
        catalogVideoId: randomUUID(),
        lineageId: input.lineageId,
        version: input.version,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        targets: ["manifest", ...input.artifactTypes].map((type) => ({
          type,
          objectKey: `fixture/${type}.json`,
          uploadUrl: `https://upload.invalid/${type}`,
        })),
      }) as TranscriptUploadGrant,
    upload: async (target, bytes) => {
      uploaded.set(target.type, bytes.slice());
      return {
        type: target.type,
        objectKey: target.objectKey,
        objectVersionId: randomUUID(),
        byteSize: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      } as FinalizedObject;
    },
    finalize,
  };
  return { client, uploaded, finalize };
}

function executionContext(
  overrides: Partial<TranscriptionExecutionContext> = {},
): TranscriptionExecutionContext {
  return {
    signal: new AbortController().signal,
    setStage: async () => undefined,
    recordSourcePlan: async () => undefined,
    reportProgress: () => undefined,
    observeLanguageEvidence: async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "ready",
        status: "confirmed",
        remediationReason: "none",
      },
    }),
    ...overrides,
  };
}

describe("transcript pipeline", () => {
  it("starts a caption-only worker without an audio or recognizer opt-in", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-caption-only-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const vtt = await readFile(
      new URL(
        "../../../tests/fixtures/transcripts/auto-word-timed.vtt",
        import.meta.url,
      ),
    );
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "english:auto",
            language: "en",
            kind: "automatic",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async (videoId, track, scratch) => {
          const path = join(scratch, "captions.vtt");
          await writeFile(path, vtt);
          return {
            videoId,
            track,
            path,
            format: "vtt",
            byteSize: vtt.length,
            provider: "fixture",
          };
        },
      },
    });
    await executor(claimedJob(), executionContext());
    expect(publication.finalize).toHaveBeenCalledOnce();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  describe("when YouTube does not answer", () => {
    async function run(
      step: "lookup" | "audio",
      failures: number,
      cancel?: AbortController,
      refusal: Error = new ProviderExecutionError("HTTP 503"),
    ) {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-hiccup-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      let calls = 0;
      const answer = (asked: typeof step) => {
        if (asked !== step) return;
        calls += 1;
        cancel?.abort(new Error("canceled"));
        if (calls <= failures) throw refusal;
      };
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        captions: {
          discover: async () => {
            answer("lookup");
            return [];
          },
          acquire: vi.fn(),
        },
        media: {
          acquireAuthorizedSource: async (videoId, scratch) => {
            answer("audio");
            const scratchPath = join(scratch, "audio.flac");
            await writeFile(scratchPath, "temporary audio");
            return {
              videoId,
              scratchPath,
              byteSize: 15,
              format: "flac",
              provider: "fixture",
              contentSha256: "0".repeat(64),
            };
          },
        },
        speechToText: {
          checkLanguageSupport: () => ({
            state: "supported",
            provider: "fixture-asr",
            operation: "speech_to_text",
            sourceLanguage: "en",
            version: "fixture-v1",
          }),
          transcribe: async () =>
            normalizeGeneratedTranscript({
              videoId: "M7lc1UVf-VE",
              language: "en",
              provider: "fixture-asr",
              model: "fixture-model",
              segments: [{ startMs: 0, endMs: 1_000, text: "Hello world." }],
            }),
        },
      });
      const context = executionContext();
      const outcome = await executor(
        withLanguageDecision(claimedJob(), languageDecision("en", 1)),
        cancel ? { ...context, signal: cancel.signal } : context,
      ).then(
        () => "published",
        () => "failed",
      );
      expect(await readdir(scratchRoot)).toEqual([]);
      return { outcome, calls };
    }

    it.each(["lookup", "audio"] as const)(
      "asks for the %s a second time, and no more",
      async (step) => {
        expect(await run(step, 1)).toEqual({ outcome: "published", calls: 2 });
        expect(await run(step, 2)).toEqual({ outcome: "failed", calls: 2 });
      },
    );

    it("takes an unavailable video at its word", async () => {
      const refusal = new SourceUnavailableError("gone");
      expect(await run("lookup", 1, undefined, refusal)).toEqual({
        outcome: "failed",
        calls: 1,
      });
    });

    it.each(["lookup", "audio"] as const)(
      "does not ask for the %s again after a cancellation",
      async (step) => {
        expect(await run(step, 1, new AbortController())).toEqual({
          outcome: "failed",
          calls: 1,
        });
      },
    );
  });

  it("refuses an uncaptioned source immediately without acquiring audio when recognizer is disabled", async () => {
    const scratchRoot = await mkdtemp(
      join(tmpdir(), "pipeline-no-recognizer-"),
    );
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const media = { acquireAuthorizedSource: vi.fn() };
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      media,
      captions: { discover: async () => [], acquire: vi.fn() },
    });
    await expect(
      executor(claimedJob(), executionContext()),
    ).rejects.toMatchObject({
      code: "recognizer_not_configured",
      retryable: false,
    });
    expect(media.acquireAuthorizedSource).not.toHaveBeenCalled();
    expect(publication.finalize).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  describe("a foreign video nobody asked to translate", () => {
    async function offerFixture(
      options: {
        translates?: string[];
        language?: string;
        tracks?: Array<ReturnType<typeof automaticCaption>>;
      } = {},
    ) {
      const language = options.language ?? "ko";
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-offer-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const original = await normalizeGeneratedTranscript({
        videoId: "M7lc1UVf-VE",
        language,
        provider: "fixture",
        model: "fixture",
        segments: [{ startMs: 0, endMs: 2_000, text: "안녕하세요" }],
      });
      const english = await normalizeGeneratedTranscript({
        videoId: "M7lc1UVf-VE",
        language: "en",
        provider: "whisper.cpp",
        model: "large-v3",
        segments: [{ startMs: 0, endMs: 1_500, text: "Hello" }],
        sourceTrackId: original.track.id,
      });
      const keepOriginal = vi.fn(async () => undefined);
      const readKeptOriginal = vi.fn(async () => original);
      const discover = vi.fn(
        async () =>
          options.tracks ?? [
            { ...manualCaption(language), spokenLanguage: language },
          ],
      );
      const translateSpeech = vi.fn(async () => english);
      const acquireAuthorizedSource = vi.fn(
        async (_videoId: string, scratch: string) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "audio");
          return { scratchPath } as AcquiredMedia;
        },
      );
      const execute = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: { ...publication.client, keepOriginal, readKeptOriginal },
        media: {
          acquireAuthorizedSource,
        } as unknown as MediaAcquisitionProvider,
        captions: {
          discover,
          acquire: async (videoId, track, scratch) => {
            const contents = "WEBVTT\n\n00:00.000 --> 00:02.000\n안녕하세요\n";
            const path = join(scratch, "original.vtt");
            await writeFile(path, contents);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: Buffer.byteLength(contents),
              provider: "fixture",
            };
          },
        },
        ...(options.translates
          ? {
              speechTranslation: {
                checkLanguageSupport: (sourceLanguage: string) =>
                  options.translates!.includes(sourceLanguage)
                    ? {
                        state: "supported" as const,
                        provider: "whisper.cpp",
                        operation: "speech_to_text" as const,
                        sourceLanguage,
                      }
                    : {
                        state: "unsupported" as const,
                        provider: "whisper.cpp",
                        operation: "speech_to_text" as const,
                        sourceLanguage,
                        reason: "language_not_supported" as const,
                      },
                translateSpeech,
              },
            }
          : {}),
      });
      return {
        execute,
        publication,
        original,
        english,
        keepOriginal,
        discover,
        translateSpeech,
        acquireAuthorizedSource,
        scratchRoot,
      };
    }

    it.each<[string, { language?: string; translates?: string[] }, boolean]>([
      ["can be translated", { translates: ["ko"] }, true],
      ["has no translator set up", {}, false],
      [
        "is beyond the translator",
        { language: "dz", translates: ["ko"] },
        false,
      ],
    ])(
      "keeps the original and asks a person when it %s",
      async (_name, options, translatable) => {
        const f = await offerFixture(options);
        const observed = vi.fn(executionContext().observeLanguageEvidence);
        await expect(
          f.execute(
            claimedJob(),
            executionContext({ observeLanguageEvidence: observed }),
          ),
        ).rejects.toBeInstanceOf(ActionableLanguageGateError);
        expect(f.keepOriginal).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            attempt: 1,
            translatable,
            transcript: expect.objectContaining({
              track: expect.objectContaining({ kind: "original" }),
            }),
          }),
        );
        // YouTube named the language, so nobody is asked to confirm it.
        expect(observed.mock.calls[0]![0].evidence.reportedLanguage).toBe(
          options.language ?? "ko",
        );
        expect(
          observed.mock.calls[0]![0].translationCapability,
        ).toBeUndefined();
        expect(f.translateSpeech).not.toHaveBeenCalled();
        expect(f.publication.finalize).not.toHaveBeenCalled();
        expect(await readdir(f.scratchRoot)).toEqual([]);
      },
    );

    it("keeps the spoken captions, not an uploaded translation, without asking", async () => {
      const f = await offerFixture({
        translates: ["ko"],
        tracks: [manualCaption("es"), automaticCaption("ko")],
      });
      const context = executionContext();
      const observe = vi.spyOn(context, "observeLanguageEvidence");
      await expect(f.execute(claimedJob(), context)).rejects.toMatchObject({
        code: "language_gate_actionable",
      });
      expect(observe.mock.calls[0]![0].evidence).toMatchObject({
        reportedLanguage: "ko",
        captionKind: "automatic",
      });
      expect(f.keepOriginal).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          translatable: true,
          transcript: expect.objectContaining({
            track: expect.objectContaining({ language: "ko" }),
          }),
        }),
      );
    });

    it("translates the kept original when asked, without looking it up again", async () => {
      const f = await offerFixture({ translates: ["ko"] });
      const claimed = claimedJob();
      claimed.job.payload.translateToEnglish = true;
      const stages: string[] = [];
      await f.execute(
        claimed,
        executionContext({
          setStage: async (stage) => {
            stages.push(stage);
          },
        }),
      );
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.keepOriginal).not.toHaveBeenCalled();
      expect(stages).toEqual(["acquiring", "translating", "uploading"]);
      const decode = (type: string) =>
        JSON.parse(
          new TextDecoder().decode(f.publication.uploaded.get(type)!),
        ) as unknown;
      expect(decode("original-normalized")).toEqual(f.original);
      expect(decode("english-normalized")).toEqual(f.english);
      expect(f.publication.finalize).toHaveBeenCalledTimes(1);
      expect(await readdir(f.scratchRoot)).toEqual([]);
    });

    it("publishes nothing and cleans up when translating fails", async () => {
      const f = await offerFixture({ translates: ["ko"] });
      f.translateSpeech.mockRejectedValue(new ProviderExecutionError("failed"));
      const claimed = claimedJob();
      claimed.job.payload.translateToEnglish = true;
      await expect(
        f.execute(claimed, executionContext()),
      ).rejects.toBeInstanceOf(ProviderExecutionError);
      expect(f.publication.uploaded.size).toBe(0);
      expect(f.publication.finalize).not.toHaveBeenCalled();
      expect(await readdir(f.scratchRoot)).toEqual([]);
    });
  });

  describe("a foreign video with uploaded English subtitles", () => {
    const koreanVtt =
      "WEBVTT\n\n00:00.000 --> 00:02.000\n안녕하세요\n\n00:02.000 --> 00:05.000\n반갑습니다\n";
    const englishVtt = "WEBVTT\n\n00:00.400 --> 00:04.600\nHello, welcome\n";
    const consent = {
      provider: "amazon-translate" as const,
      disclosureVersion: 1 as const,
      transcriptTextTransferAccepted: true as const,
    };

    async function pairFixture(
      options: {
        payload?: Record<string, unknown>;
        tracks?: Array<
          ReturnType<typeof automaticCaption> & { spokenLanguage?: string }
        >;
        english?: string | Error;
        original?: string | Error;
        hears?: string;
        localTranslation?: boolean;
        gate?: TranscriptionExecutionContext["observeLanguageEvidence"];
        signal?: AbortSignal;
      } = {},
    ) {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-pair-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const claimed = claimedJob();
      claimed.job.payload = { ...claimed.job.payload, ...options.payload };
      const keepOriginal = vi.fn<
        NonNullable<TranscriptPublicationClient["keepOriginal"]>
      >(async () => undefined);
      const acquired: string[] = [];
      const translate = vi.fn(async (request: TranslationRequest) => ({
        provider: "argos-local",
        segments: request.segments.map(({ id }) => ({
          sourceSegmentId: id,
          text: "Machine English",
        })),
      }));
      const paid = {
        translate: vi.fn<ClaimedTranslationClient["translate"]>(),
        transcribe: vi.fn(async () => undefined),
      };
      const translateSpeech = vi.fn();
      const transcribe = vi.fn(async () =>
        normalizeGeneratedTranscript({
          videoId: "M7lc1UVf-VE",
          language: options.hears ?? "ko",
          provider: "whisper.cpp",
          model: "fixture",
          segments: [{ startMs: 0, endMs: 2_000, text: "안녕하세요" }],
        }),
      );
      const context = executionContext({
        ...(options.gate ? { observeLanguageEvidence: options.gate } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const observe = vi.spyOn(context, "observeLanguageEvidence");
      const outcome = await createTranscriptPipelineExecutor({
        scratchRoot,
        publication: {
          ...publication.client,
          keepOriginal,
          readKeptOriginal: vi.fn(),
        },
        captions: {
          discover: async () =>
            options.tracks ?? [manualCaption("en"), automaticCaption("ko")],
          acquire: async (videoId, track, scratch) => {
            acquired.push(track.id);
            const contents =
              track.language === "en"
                ? (options.english ?? englishVtt)
                : (options.original ?? koreanVtt);
            if (contents instanceof Error) throw contents;
            const path = join(scratch, `${track.language}.vtt`);
            await writeFile(path, contents);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: Buffer.byteLength(contents),
              provider: "fixture",
            };
          },
        },
        media: {
          acquireAuthorizedSource: async (
            _videoId: string,
            scratch: string,
          ) => {
            const scratchPath = join(scratch, "audio.flac");
            await writeFile(scratchPath, "audio");
            return { scratchPath } as AcquiredMedia;
          },
        } as unknown as MediaAcquisitionProvider,
        speechToText: {
          transcribe,
          detectLanguage: async () => options.hears ?? "ko",
          checkLanguageSupport: (sourceLanguage) => ({
            state: "supported",
            provider: "whisper.cpp",
            operation: "speech_to_text",
            sourceLanguage,
          }),
        },
        speechTranslation: {
          checkLanguageSupport: (sourceLanguage) => ({
            state: "supported",
            provider: "whisper.cpp",
            operation: "speech_to_text",
            sourceLanguage,
          }),
          translateSpeech,
        },
        claimedTranslation: { translate: paid.translate },
        resolveCloudSpeechToText: paid.transcribe,
        ...(options.localTranslation ? { translation: { translate } } : {}),
      })(claimed, context).then(
        () => "published",
        (error: { code?: string }) => error.code ?? error,
      );
      const decode = <T>(type: string) =>
        JSON.parse(
          new TextDecoder().decode(publication.uploaded.get(type)!),
        ) as T;
      expect(await readdir(scratchRoot)).toEqual([]);
      expect(paid.translate).not.toHaveBeenCalled();
      expect(paid.transcribe).not.toHaveBeenCalled();
      return {
        outcome,
        publication,
        keepOriginal,
        acquired,
        translate,
        translateSpeech,
        transcribe,
        observe,
        original: () => decode<NormalizedTranscript>("original-normalized"),
        english: () => decode<NormalizedTranscript>("english-normalized"),
        manifest: () => decode<TranscriptManifest>("manifest"),
      };
    }

    it.each([
      ["with nothing set up to translate", {}],
      ["with a local translator set up", { localTranslation: true }],
      [
        "with paid translation allowed",
        { payload: { translationConsent: consent } },
      ],
      [
        "after a person confirmed Korean",
        { payload: { languageDecision: languageDecision("ko", 1) } },
      ],
      [
        "when the creator says Korean too",
        { payload: { creatorReportedLanguage: "ko" } },
      ],
    ])(
      "publishes both without asking or translating, %s",
      async (_, options) => {
        const f = await pairFixture(options);
        expect(f.outcome).toBe("published");
        expect(f.observe).toHaveBeenCalledOnce();
        expect(f.observe.mock.calls[0]![0].evidence).toMatchObject({
          source: "caption",
          captionKind: "automatic",
          reportedLanguage: "ko",
        });
        expect(f.acquired).toEqual(["fixture:auto:ko", "fixture:manual:en"]);
        const original = f.original();
        const english = f.english();
        expect(original.track).toMatchObject({
          language: "ko",
          kind: "original",
          source: "youtube-auto",
        });
        expect(original.track).not.toHaveProperty("sourceTrackId");
        expect(english.track).toMatchObject({
          language: "en",
          kind: "english",
          source: "youtube-manual",
          timingPrecision: "cue",
          sourceTrackId: original.track.id,
        });
        const times = ({ segments }: NormalizedTranscript) =>
          segments.map(({ startMs, endMs }) => [startMs, endMs]);
        expect(times(original)).toEqual([
          [0, 2_000],
          [2_000, 5_000],
        ]);
        expect(times(english)).toEqual([[400, 4_600]]);
        expect(f.manifest()).toMatchObject({
          sourceLanguage: "ko",
          targetLanguage: "en",
        });
        expect(f.publication.finalize).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ wordTiming: false }),
        );
        expect(f.keepOriginal).not.toHaveBeenCalled();
        expect(f.translate).not.toHaveBeenCalled();
        expect(f.translateSpeech).not.toHaveBeenCalled();
      },
    );

    it("asks when the creator names another language than the captions", async () => {
      const f = await pairFixture({
        payload: { creatorReportedLanguage: "en" },
      });
      expect(f.outcome).toBe("language_gate_actionable");
      expect(f.observe.mock.calls[0]![0].evidence.reportedLanguage).toBe("ko");
      expect(f.acquired).toEqual([]);
      expect(f.keepOriginal).not.toHaveBeenCalled();
    });

    it("keeps to English alone once a person says the video is English", async () => {
      const f = await pairFixture({
        payload: { languageDecision: languageDecision("en", 1) },
      });
      expect(f.outcome).toBe("published");
      expect(f.english().track).not.toHaveProperty("sourceTrackId");
      expect(f.publication.uploaded.has("original-normalized")).toBe(false);
    });

    it.each([
      ["cannot be downloaded", new ProviderExecutionError("refused"), 2],
      ["disappear", new SourceUnavailableError("gone"), 1],
      ["hold no words", "WEBVTT\n\n", 1],
      ["are not subtitles", "<html></html>", 1],
    ])(
      "keeps the original and offers English when the subtitles %s",
      async (_, english, tries) => {
        for (const options of [
          {},
          { localTranslation: true },
          { payload: { translationConsent: consent } },
        ]) {
          const f = await pairFixture({ ...options, english });
          expect(f.outcome).toBe("language_gate_actionable");
          expect(
            f.acquired.filter((id) => id === "fixture:manual:en"),
          ).toHaveLength(tries);
          expect(f.keepOriginal).toHaveBeenCalledOnce();
          expect(f.keepOriginal.mock.calls[0]![1]).toMatchObject({
            translatable: true,
            transcript: { track: { language: "ko", kind: "original" } },
          });
          expect(f.translate).not.toHaveBeenCalled();
          expect(f.translateSpeech).not.toHaveBeenCalled();
          expect(f.publication.finalize).not.toHaveBeenCalled();
        }
      },
    );

    it("translates on this computer, never by a paid service, once asked", async () => {
      const f = await pairFixture({
        english: new ProviderExecutionError("refused"),
        localTranslation: true,
        payload: { translateToEnglish: true, translationConsent: consent },
      });
      expect(f.outcome).toBe("published");
      expect(f.translate).toHaveBeenCalledOnce();
      expect(f.keepOriginal).not.toHaveBeenCalled();
      expect(f.english().track.sourceTrackId).toBe(f.original().track.id);
    });

    it("stops without offering anything when canceled", async () => {
      const controller = new AbortController();
      const reason = new Error("canceled");
      const refused = new ProviderExecutionError("refused");
      const f = await pairFixture({
        signal: controller.signal,
        get english() {
          controller.abort(reason);
          return refused;
        },
      });
      expect(f.outcome).toBe(reason);
      expect(f.keepOriginal).not.toHaveBeenCalled();
    });

    it("hears the original on this computer when its captions cannot be read", async () => {
      const f = await pairFixture({ original: "not captions" });
      expect(f.outcome).toBe("published");
      expect(f.original().track.source).toBe("generated");
      expect(f.english().track).toMatchObject({
        source: "youtube-manual",
        sourceTrackId: f.original().track.id,
      });
    });

    it("asks when it then hears another language", async () => {
      const f = await pairFixture({ original: "not captions", hears: "ja" });
      expect(f.outcome).toBe("language_gate_actionable");
      expect(f.observe.mock.calls.at(-1)![0].evidence).not.toHaveProperty(
        "reportedLanguage",
      );
      expect(f.transcribe).not.toHaveBeenCalled();
      expect(f.publication.finalize).not.toHaveBeenCalled();
    });

    it("does not pay to hear the original when its captions cannot be read", async () => {
      const f = await pairFixture({
        original: new ProviderExecutionError("refused"),
        payload: {
          languageDecision: languageDecision("ko", 1),
          transcriptionGrantId: randomUUID(),
          transcriptionExecutionPolicy: {
            schemaVersion: 1,
            execution: "cloud",
            providerId: "provider-beta",
            fallback: "local",
          },
        },
      });
      expect(f.outcome).toBe("provider_execution_failed");
      expect(f.publication.finalize).not.toHaveBeenCalled();
    });
  });

  it("fails terminally before upload when English translation is not enabled", async () => {
    const scratchRoot = await mkdtemp(
      join(tmpdir(), "pipeline-no-translation-"),
    );
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:automatic:es",
            language: "es",
            kind: "automatic",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async (videoId, track, scratch) => {
          const contents =
            "WEBVTT\n\n00:00.500 --> 00:02.500\n<00:00:00.610><c> Hola</c><00:00:01.200><c> mundo</c>\n";
          const path = join(scratch, "auto.es.vtt");
          await writeFile(path, contents);
          return {
            videoId,
            track,
            path,
            format: "vtt",
            byteSize: Buffer.byteLength(contents),
            provider: "fixture",
          };
        },
      },
    });
    await expect(
      executor(claimedJob(), executionContext()),
    ).rejects.toBeInstanceOf(LocalTranslationUnavailableError);
    expect(publication.finalize).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("stops with an actionable language gate when a confirmed language has no translation capability", async () => {
    const scratchRoot = await mkdtemp(
      join(tmpdir(), "pipeline-no-translation-gate-"),
    );
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const transcript = normalizeGeneratedTranscript({
      videoId: "M7lc1UVf-VE",
      language: "es",
      provider: "fixture-asr",
      model: "fixture-model",
      segments: [{ startMs: 0, endMs: 1_000, text: "Hola mundo." }],
    });
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      media: {
        acquireAuthorizedSource: async (videoId, scratch) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "temporary audio");
          return {
            videoId,
            scratchPath,
            byteSize: 15,
            format: "flac",
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      },
      speechToText: {
        checkLanguageSupport: () => ({
          state: "supported",
          provider: "fixture-asr",
          operation: "speech_to_text",
          sourceLanguage: "es",
          version: "fixture-v1",
        }),
        transcribe: async () => transcript,
      },
    });
    await expect(
      executor(
        withLanguageDecision(claimedJob(), languageDecision("es", 1)),
        executionContext(),
      ),
    ).rejects.toBeInstanceOf(ActionableLanguageGateError);
    expect(publication.finalize).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("publishes and pins an English automatic VTT's word starts and derived ends", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-auto-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const media = { acquireAuthorizedSource: vi.fn() };
    const speechToText = { transcribe: vi.fn() };
    const vtt = await readFile(
      new URL(
        "../../../tests/fixtures/transcripts/auto-word-timed.vtt",
        import.meta.url,
      ),
    );
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:automatic:en",
            language: "en",
            kind: "automatic",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async (videoId, track, scratch) => {
          const path = join(scratch, "auto.en.vtt");
          await writeFile(path, vtt);
          return {
            videoId,
            track,
            path,
            format: "vtt",
            byteSize: vtt.length,
            provider: "fixture",
          };
        },
      },
      media,
      speechToText,
    });
    const plans: unknown[] = [];
    await executor(
      claimedJob(),
      executionContext({
        recordSourcePlan: async (plan) => void plans.push(plan),
      }),
    );
    const transcript = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("english-normalized")),
    ) as NormalizedTranscript;
    const manifest = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("manifest")),
    ) as TranscriptManifest;
    expect(transcript.track).toMatchObject({
      source: "youtube-auto",
      timingPrecision: "estimated",
      schemaVersion: 2,
    });
    expect(transcript.tokens[1]).toMatchObject({
      text: "closely",
      startMs: 11_840,
      endMs: 12_030,
      endTiming: "derived",
    });
    expect(manifest).toMatchObject({
      timingPrecision: "estimated",
      normalizationSchemaVersion: 2,
      artifacts: expect.arrayContaining([
        expect.objectContaining({ type: "english-normalized" }),
      ]),
    });
    expect([...publication.uploaded.keys()].sort()).toEqual([
      "english-normalized",
      "english-srt",
      "manifest",
    ]);
    expect(plans).toMatchObject([
      { strategy: "caption", sourceLanguage: "en" },
    ]);
    expect(media.acquireAuthorizedSource).not.toHaveBeenCalled();
    expect(speechToText.transcribe).not.toHaveBeenCalled();
    expect(publication.finalize).toHaveBeenCalledOnce();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it.each(["caption", "generated"] as const)(
    "publishes an English %s transcript without waiting for word timing",
    async (source) => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-first-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const align = vi.fn();
      const acquireAuthorizedSource = vi.fn(
        async (videoId: string, scratch: string) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "temporary audio");
          return {
            videoId,
            scratchPath,
            byteSize: 15,
            format: "flac" as const,
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      );
      const execute = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        captions: {
          discover: async () =>
            source === "caption"
              ? [
                  {
                    id: "english:manual",
                    language: "en",
                    kind: "manual" as const,
                    translatable: false,
                    downloadAccess: "available" as const,
                  },
                ]
              : [],
          acquire: async (videoId, track, scratch) => {
            const path = join(scratch, "captions.vtt");
            const vtt =
              "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello world.\n";
            await writeFile(path, vtt);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: vtt.length,
              provider: "fixture",
            };
          },
        },
        media: { acquireAuthorizedSource },
        speechToText: {
          checkLanguageSupport: () => ({
            state: "supported",
            provider: "fixture-asr",
            operation: "speech_to_text",
            sourceLanguage: "en",
            version: "fixture-v1",
          }),
          transcribe: async () =>
            normalizeGeneratedTranscript({
              videoId: "M7lc1UVf-VE",
              language: "en",
              provider: "fixture-asr",
              model: "fixture-model",
              segments: [{ startMs: 0, endMs: 1_000, text: "Hello world." }],
            }),
        },
        alignment: { supports: () => true, align },
      });
      await execute(
        withLanguageDecision(claimedJob(), languageDecision("en", 1)),
        executionContext(),
      );
      expect(align).not.toHaveBeenCalled();
      // Captions need no audio at all; only recognition does.
      expect(acquireAuthorizedSource).toHaveBeenCalledTimes(
        source === "caption" ? 0 : 1,
      );
      expect(publication.finalize).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ wordTiming: true }),
      );
      expect(await readdir(scratchRoot)).toEqual([]);
    },
  );

  it.each(["generated", "canceled", "unconfirmed"] as const)(
    "keeps the %s foreign word alignment inside the job audio lifetime",
    async (source) => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-align-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const controller = new AbortController();
      const lostLease = new Error("Lease expired during alignment.");
      const failed = source === "canceled" || source === "unconfirmed";
      const stages: string[] = [];
      let alignmentCalls = 0;
      const acquireAuthorizedSource = vi.fn(
        async (videoId: string, scratch: string) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "temporary audio");
          return {
            videoId,
            scratchPath,
            byteSize: 15,
            format: "flac" as const,
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      );
      const transcribe = vi.fn(async () =>
        normalizeGeneratedTranscript({
          videoId: "M7lc1UVf-VE",
          language: "de",
          provider: "fixture-asr",
          model: "fixture-model",
          segments: [{ startMs: 0, endMs: 1_000, text: "Hello world." }],
        }),
      );
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        media: { acquireAuthorizedSource },
        speechToText: {
          checkLanguageSupport: () => ({
            state: "supported",
            provider: "fixture-asr",
            operation: "speech_to_text",
            sourceLanguage: "de",
            version: "fixture-v1",
          }),
          transcribe,
        },
        translation: {
          checkLanguagePair: (sourceLanguage, targetLanguage) => ({
            state: "supported",
            provider: "fixture",
            operation: "translation",
            sourceLanguage,
            targetLanguage,
            version: "fixture-v1",
          }),
          translate: async (input) => ({
            provider: "fixture",
            segments: input.segments.map((segment) => ({
              sourceSegmentId: segment.id,
              text: "Hello world.",
            })),
          }),
        },
        alignment: {
          supports: () => true,
          align: async ({ transcript, inputPath, signal }) => {
            alignmentCalls += 1;
            expect(signal).toBe(controller.signal);
            expect(transcript.track.source).toBe("generated");
            if (failed) controller.abort(lostLease);
            await expect(readFile(inputPath, "utf8")).resolves.toBe(
              "temporary audio",
            );
            if (source === "unconfirmed")
              throw new AlignmentShutdownUnconfirmedError();
            return applyAcousticAlignment(transcript, {
              artifactId: `sha256:${"a".repeat(64)}`,
              tokens: transcript.tokens.map(({ id }, index) =>
                index === 0
                  ? {
                      tokenId: id,
                      status: "acoustic",
                      startMs: 160,
                      endMs: 480,
                    }
                  : {
                      tokenId: id,
                      status: "unaligned",
                      startMs: null,
                      endMs: null,
                    },
              ),
            });
          },
        },
      });
      const claimed = withLanguageDecision(
        claimedJob(),
        languageDecision("de", 1),
      );
      const result = executor(
        claimed,
        executionContext({
          signal: controller.signal,
          setStage: async (stage) => void stages.push(stage),
        }),
      );
      if (failed) {
        if (source === "unconfirmed")
          await expect(result).rejects.toBeInstanceOf(
            AlignmentShutdownUnconfirmedError,
          );
        else await expect(result).rejects.toBe(lostLease);
        expect(publication.uploaded.size).toBe(0);
        expect(publication.finalize).not.toHaveBeenCalled();
      } else {
        await result;
        const transcript = JSON.parse(
          new TextDecoder().decode(
            publication.uploaded.get("original-normalized"),
          ),
        ) as NormalizedTranscript;
        expect(transcript.tokens[0]).toMatchObject({
          text: "Hello",
          startMs: 160,
          endMs: 480,
          alignmentStatus: "acoustic",
        });
        expect(transcript.tokens[1]).toMatchObject({
          alignmentStatus: "unaligned",
        });
        expect(transcript.track.alignment?.artifactId).toBe(
          `sha256:${"a".repeat(64)}`,
        );
        expect(publication.finalize).toHaveBeenCalledOnce();
      }
      expect(stages).toEqual([
        "resolving",
        "acquiring",
        "transcribing",
        "aligning",
        ...(failed ? [] : ["translating", "uploading"]),
      ]);
      expect(acquireAuthorizedSource).toHaveBeenCalledOnce();
      expect(transcribe).toHaveBeenCalledOnce();
      const remaining = await readdir(scratchRoot);
      if (source === "unconfirmed") {
        expect(remaining).toHaveLength(2);
        expect(remaining).toContain(`.alignment-${claimed.job.id}`);
        const retained = remaining.find((entry) =>
          entry.startsWith(claimed.job.id),
        );
        expect(retained).toBeDefined();
        await expect(
          readFile(join(scratchRoot, retained!, "audio.flac"), "utf8"),
        ).resolves.toBe("temporary audio");
        await expect(
          executor(
            {
              job: { ...claimed.job, attempt: 2 },
              lease: { ...claimed.lease, attempt: 2 },
            },
            executionContext(),
          ),
        ).rejects.toMatchObject({ code: "previous_alignment_pending" });
        expect(alignmentCalls).toBe(1);
        expect((await readdir(scratchRoot)).sort()).toEqual(remaining.sort());
      } else expect(remaining).toEqual([]);
    },
  );

  it("keeps original foreign auto word starts without transferring them to English translation", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-auto-es-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const translate = vi.fn(async (input: TranslationRequest) => ({
      provider: "fixture-translation",
      segments: input.segments.map((segment) => ({
        sourceSegmentId: segment.id,
        text: "Hello world",
      })),
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:automatic:es",
            language: "es",
            kind: "automatic",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async (videoId, track, scratch) => {
          const contents =
            "WEBVTT\n\n00:00.500 --> 00:02.500\n<00:00:00.610><c> Hola</c><00:00:01.200><c> mundo</c>\n";
          const path = join(scratch, "auto.es.vtt");
          await writeFile(path, contents);
          return {
            videoId,
            track,
            path,
            format: "vtt",
            byteSize: Buffer.byteLength(contents),
            provider: "fixture",
          };
        },
      },
      media: { acquireAuthorizedSource: vi.fn() },
      speechToText: { transcribe: vi.fn() },
      translation: { translate },
    });
    await executor(claimedJob(), executionContext());
    const original = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("original-normalized")),
    ) as NormalizedTranscript;
    const english = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("english-normalized")),
    ) as NormalizedTranscript;
    const manifest = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("manifest")),
    ) as TranscriptManifest;
    expect(original.track.timingPrecision).toBe("estimated");
    expect(original.tokens[0]).toMatchObject({
      startMs: 610,
      endMs: 1_110,
      endTiming: "derived",
    });
    expect(original.tokens[1]).toMatchObject({
      startMs: 1_200,
      endMs: 1_700,
      endTiming: "derived",
    });
    expect(english.track).toMatchObject({
      source: "translated",
      timingPrecision: "cue",
      sourceTrackId: original.track.id,
    });
    expect(
      english.tokens.every(
        (token) => token.startMs === undefined && token.endTiming === undefined,
      ),
    ).toBe(true);
    expect(manifest.timingPrecision).toBe("cue");
    expect(translate).toHaveBeenCalledOnce();
    expect(publication.finalize).toHaveBeenCalledOnce();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("uploads and pins original evidence before requesting claimed cloud translation", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const claimed = claimedJob();
    const consent = {
      provider: "amazon-translate" as const,
      disclosureVersion: 1 as const,
      transcriptTextTransferAccepted: true as const,
    };
    claimed.job.payload = {
      ...claimed.job.payload,
      translationConsent: consent,
    };
    const translate = vi.fn<ClaimedTranslationClient["translate"]>(
      async (input) => {
        const uploaded = publication.uploaded.get("original-normalized");
        expect(uploaded).toBeDefined();
        expect(input).not.toHaveProperty("source");
        const source = NormalizedTranscriptSchema.parse(
          JSON.parse(new TextDecoder().decode(uploaded)),
        );
        const transcript = await translateCanonicalTranscript(
          {
            translate: async (request) => ({
              provider: "amazon-translate",
              segments: request.segments.map((segment) => ({
                sourceSegmentId: segment.id,
                text: "Cloud-produced English.",
              })),
            }),
          },
          source,
          "en",
        );
        return {
          transcript,
          normalizedArtifact: {
            type: "english-normalized",
            objectKey: "fixture/english-normalized.json",
            objectVersionId: randomUUID(),
            byteSize: 512,
            sha256: "d".repeat(64),
          },
          subtitleArtifact: {
            type: "english-srt",
            objectKey: "fixture/english-srt.json",
            objectVersionId: randomUUID(),
            byteSize: 80,
            sha256: "e".repeat(64),
          },
        };
      },
    );
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:manual:ro",
            language: "ro",
            kind: "manual",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async (videoId, track, scratch) => {
          const path = join(scratch, "caption.vtt");
          const contents = "WEBVTT\n\n00:00.000 --> 00:00:01.000\nBună ziua.\n";
          await writeFile(path, contents);
          return {
            videoId,
            track,
            path,
            format: "vtt",
            byteSize: Buffer.byteLength(contents),
            provider: "fixture",
          };
        },
      },
      media: { acquireAuthorizedSource: vi.fn() },
      speechToText: { transcribe: vi.fn() },
      claimedTranslation: { translate },
    });

    const samples: TranscriptTimingSample[] = [];
    const toSrt = vi.spyOn(transcriptUtilities, "transcriptToSrt");
    try {
      await executor(
        claimed,
        executionContext({ timing: (sample) => samples.push(sample) }),
      );
      expect(toSrt).toHaveBeenCalledTimes(1);
    } finally {
      toSrt.mockRestore();
    }
    expect(
      samples.filter((sample) => sample.stage === "artifact-encoding"),
    ).toHaveLength(3);
    expect(
      samples.filter((sample) => sample.stage === "artifact-upload"),
    ).toHaveLength(3);
    expect(
      samples.filter((sample) => sample.stage === "translation"),
    ).toHaveLength(1);
    expect(samples.at(-1)).toMatchObject({ stage: "finalize", outcome: "ok" });

    expect(translate).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: claimed.job.id,
        attempt: claimed.lease.attempt,
        consent,
        uploadId: expect.any(String),
        sourceArtifact: expect.objectContaining({
          type: "original-normalized",
          objectVersionId: expect.any(String),
        }),
      }),
    );
    expect(publication.finalize).toHaveBeenCalledOnce();
  });

  it.each([
    { mode: "execution", local: "available" },
    { mode: "policy", local: "available" },
    ...(
      ["monthly_limit_reached", "paid_estimate_unavailable"] as const
    ).flatMap(
      (mode) =>
        [
          { mode, local: "available" },
          { mode, local: "missing" },
          { mode, local: "unsupported" },
          { mode, local: "aborted" },
          { mode, local: "fails" },
        ] as const,
    ),
  ] as const)(
    "cloud translation failure: $mode, $local",
    async ({ mode, local }) => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const claimed = claimedJob();
      claimed.job.payload = {
        ...claimed.job.payload,
        translationConsent: {
          provider: "provider-alpha",
          disclosureVersion: 3,
          transcriptTextTransferAccepted: true,
        },
      };
      const abort = new AbortController();
      const abortReason = new Error("lease lost");
      const localFailure = new Error("local translation failed");
      const upload = vi.spyOn(publication.client, "upload");
      const http = new HttpClaimedTranslationClient({
        baseUrl: "https://api.example.test",
        authorization: "Bearer fixture",
        fetcher: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: mode,
                message: "private budget detail",
                retryable: true,
                details: {
                  freeRoute: "local",
                  estimateMicros:
                    mode === "paid_estimate_unavailable" ? null : 100,
                  fits: false,
                },
              },
            }),
            { status: 409 },
          ),
      });
      const cloudTranslate = vi.fn<ClaimedTranslationClient["translate"]>(
        async (input) => {
          if (mode === "policy") throw new PaidServiceDeniedError();
          if (mode === "execution")
            throw new ProviderExecutionError("fixture cloud failure");
          if (local === "aborted") abort.abort(abortReason);
          if (local === "available" || local === "missing")
            return http.translate(input);
          throw new WorkerBudgetDeniedError(mode);
        },
      );
      const localTranslate = vi.fn(async (request) => {
        if (local === "fails") throw localFailure;
        return {
          provider: "argos-local",
          model: "fixture-es-en",
          segments: request.segments.map(
            (segment: { id: string; text: string }) => ({
              sourceSegmentId: segment.id,
              text: "Local English.",
            }),
          ),
        };
      });
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        captions: {
          discover: async () => [
            {
              id: "fixture:manual:es",
              language: "es",
              kind: "manual",
              translatable: false,
              downloadAccess: "available",
            },
          ],
          acquire: async (videoId, track, scratch) => {
            const path = join(scratch, "caption.vtt");
            const contents =
              "WEBVTT\n\n00:00.000 --> 00:00:01.000\nHola mundo.\n";
            await writeFile(path, contents);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: Buffer.byteLength(contents),
              provider: "fixture",
            };
          },
        },
        media: { acquireAuthorizedSource: vi.fn() },
        speechToText: { transcribe: vi.fn() },
        claimedTranslation: { translate: cloudTranslate },
        ...(local === "missing"
          ? {}
          : {
              translation: {
                translate: localTranslate,
                ...(local === "unsupported"
                  ? {
                      checkLanguagePair: () => ({
                        state: "unsupported" as const,
                        provider: "argos-local",
                        operation: "translation" as const,
                        sourceLanguage: "es",
                        targetLanguage: "en",
                        reason: "language_not_supported" as const,
                      }),
                    }
                  : {}),
              },
            }),
      });

      const execution = executor(
        claimed,
        executionContext({ signal: abort.signal }),
      );
      if (mode === "policy" || local !== "available") {
        if (local === "aborted") {
          await expect(execution).rejects.toBe(abortReason);
        } else if (local === "fails") {
          await expect(execution).rejects.toBe(localFailure);
        } else {
          await expect(execution).rejects.toMatchObject({
            code: mode === "policy" ? "paid_service_not_allowed" : mode,
            retryable: false,
          });
        }
        expect(cloudTranslate).toHaveBeenCalledOnce();
        expect(localTranslate).toHaveBeenCalledTimes(local === "fails" ? 1 : 0);
        expect(publication.finalize).not.toHaveBeenCalled();
        expect([...publication.uploaded.keys()]).toEqual([
          "original-normalized",
        ]);
        expect(upload).toHaveBeenCalledOnce();
        expect(await readdir(scratchRoot)).toEqual([]);
        return;
      }
      await execution;

      expect(publication.finalize).toHaveBeenCalledWith(
        claimed.job.id,
        expect.objectContaining({
          paidTranslationMissed:
            mode === "execution" ? "paid_translation_failed" : mode,
        }),
      );
      expect(cloudTranslate).toHaveBeenCalledOnce();
      expect(localTranslate).toHaveBeenCalledOnce();
      expect(localTranslate).toHaveBeenCalledWith(
        expect.objectContaining({ sourceLanguage: "es", targetLanguage: "en" }),
      );
      expect(
        NormalizedTranscriptSchema.parse(
          JSON.parse(
            new TextDecoder().decode(
              publication.uploaded.get("english-normalized"),
            ),
          ),
        ).track,
      ).toMatchObject({ provider: "argos-local", model: "fixture-es-en" });
      expect(publication.finalize).toHaveBeenCalledOnce();
      expect(
        new TextDecoder().decode(
          publication.uploaded.get("original-normalized"),
        ),
      ).toContain("Hola mundo.");
      expect(
        new TextDecoder().decode(publication.uploaded.get("english-srt")),
      ).toContain("Local English.");
      for (const type of [
        "original-normalized",
        "english-normalized",
        "english-srt",
      ]) {
        expect(
          upload.mock.calls.filter(([target]) => target.type === type),
        ).toHaveLength(1);
      }
      expect(await readdir(scratchRoot)).toEqual([]);
    },
  );

  it.each([PaidTermsChangedError, PaidApprovalUsedError])(
    "keeps a final paid refusal when the free translator cannot help: %o",
    async (Refusal) => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const claimed = claimedJob();
      claimed.job.payload = {
        ...claimed.job.payload,
        translationConsent: {
          provider: "provider-alpha",
          disclosureVersion: 3,
          transcriptTextTransferAccepted: true,
        },
      };
      const refusal = new Refusal();
      const translate = vi.fn(async () => {
        throw new Error("No approved local route.");
      });
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        captions: {
          discover: async () => [
            {
              id: "fixture:manual:es",
              language: "es",
              kind: "manual",
              translatable: false,
              downloadAccess: "available",
            },
          ],
          acquire: async (videoId, track, scratch) => {
            const path = join(scratch, "caption.vtt");
            const contents =
              "WEBVTT\n\n00:00.000 --> 00:00:01.000\nHola mundo.\n";
            await writeFile(path, contents);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: Buffer.byteLength(contents),
              provider: "fixture",
            };
          },
        },
        claimedTranslation: {
          translate: async () => {
            throw refusal;
          },
        },
        translation: { translate },
      });
      await expect(executor(claimed, executionContext())).rejects.toBe(refusal);
      expect(translate).toHaveBeenCalledOnce();
      expect(publication.finalize).not.toHaveBeenCalled();
    },
  );

  it("uses local translation by default even when a cloud client is configured", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const cloudTranslate = vi.fn();
    const localTranslate = vi.fn(async (request) => ({
      provider: "argos-local",
      model: "fixture-ro-en",
      segments: request.segments.map(
        (segment: { id: string; text: string }) => ({
          sourceSegmentId: segment.id,
          text: "Local English.",
        }),
      ),
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:manual:ro",
            language: "ro",
            kind: "manual",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async (videoId, track, scratch) => {
          const path = join(scratch, "caption.vtt");
          const contents = "WEBVTT\n\n00:00.000 --> 00:00:01.000\nBună ziua.\n";
          await writeFile(path, contents);
          return {
            videoId,
            track,
            path,
            format: "vtt",
            byteSize: Buffer.byteLength(contents),
            provider: "fixture",
          };
        },
      },
      media: { acquireAuthorizedSource: vi.fn() },
      speechToText: { transcribe: vi.fn() },
      claimedTranslation: { translate: cloudTranslate },
      translation: { translate: localTranslate },
    });

    await executor(claimedJob(), executionContext());

    expect(cloudTranslate).not.toHaveBeenCalled();
    expect(localTranslate).toHaveBeenCalledOnce();
    expect(localTranslate).toHaveBeenCalledWith(
      expect.objectContaining({ sourceLanguage: "ro", targetLanguage: "en" }),
    );
    expect(publication.finalize).toHaveBeenCalledOnce();
  });

  it("publishes YouTube-style WebVTT captions without falling back to ASR", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const media = { acquireAuthorizedSource: vi.fn() };
    const speechToText = { transcribe: vi.fn() };
    const acquire = vi.fn(async (videoId, track, scratch) => {
      if (acquire.mock.calls.length === 1) {
        throw new Error("transient caption request failure");
      }
      const path = join(scratch, "caption.vtt");
      const contents =
        "WEBVTT\nKind: captions\nLanguage: es\n\n00:00.500 --> 00:02.500\nEste es un ejemplo breve.\n";
      await writeFile(path, contents);
      return {
        videoId,
        track,
        path,
        format: "vtt" as const,
        byteSize: Buffer.byteLength(contents),
        provider: "fixture",
      };
    });
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:manual:es",
            language: "es",
            kind: "manual",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire,
      },
      media,
      speechToText,
      translation: {
        translate: async (input) => ({
          provider: "fixture-translation",
          segments: input.segments.map((segment) => ({
            sourceSegmentId: segment.id,
            text: "This is a short example.",
          })),
        }),
      },
    });
    const claimed = claimedJob();
    const unverifiedDecision = {
      ...languageDecision("es", 6),
      status: "unverified" as const,
      basis: "creator_metadata" as const,
    };
    claimed.job.payload = {
      ...claimed.job.payload,
      creatorReportedLanguage: "es",
      languageDecision: unverifiedDecision,
    };
    const samples: TranscriptTimingSample[] = [];
    const plans: unknown[] = [];
    const stages: string[] = [];

    await executor(
      claimed,
      executionContext({
        timing: (sample) => samples.push(sample),
        setStage: async (stage) => void stages.push(stage),
        recordSourcePlan: async (plan) => void plans.push(plan),
      }),
    );

    expect(media.acquireAuthorizedSource).not.toHaveBeenCalled();
    expect(speechToText.transcribe).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(
      samples
        .filter((sample) => sample.stage === "caption-acquisition")
        .map((sample) => sample.outcome),
    ).toEqual(["error", "ok"]);
    expect(
      samples.filter((sample) => sample.stage === "caption-discovery"),
    ).toHaveLength(1);
    expect(
      samples.filter(
        (sample) =>
          sample.stage === "media-acquisition" ||
          sample.stage === "speech-to-text",
      ),
    ).toEqual([]);
    expect(
      samples.filter((sample) => sample.stage === "translation"),
    ).toHaveLength(1);
    expect(stages).toEqual([
      "resolving",
      "acquiring",
      "translating",
      "uploading",
    ]);
    expect(plans).toMatchObject([
      { strategy: "caption", sourceLanguage: "es" },
    ]);
    expect([...publication.uploaded.keys()].sort()).toEqual([
      "english-normalized",
      "english-srt",
      "manifest",
      "original-normalized",
      "original-srt",
    ]);
    expect(
      new TextDecoder().decode(publication.uploaded.get("english-srt")),
    ).toContain("00:00:00,500 --> 00:00:02,500\nThis is a short example.");
    const original = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("original-normalized")),
    ) as NormalizedTranscript;
    const english = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("english-normalized")),
    ) as NormalizedTranscript;
    expect(original.track).toMatchObject({
      source: "youtube-manual",
      timingPrecision: "cue",
    });
    expect(english.track).toMatchObject({
      source: "translated",
      timingPrecision: "cue",
    });
    expect(
      original.tokens.every((token) => token.endTiming === undefined),
    ).toBe(true);
    expect(english.tokens.every((token) => token.endTiming === undefined)).toBe(
      true,
    );
    expect(await readdir(scratchRoot)).toEqual([]);
    expect(publication.finalize).toHaveBeenCalledOnce();
    expect(
      JSON.parse(new TextDecoder().decode(publication.uploaded.get("manifest")))
        .languageDecision,
    ).toEqual(unverifiedDecision);
  });

  it("falls back from failed caption acquisition to ASR and cleans scratch", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const speechToText = vi.fn(async () =>
      normalizeGeneratedTranscript({
        videoId: "M7lc1UVf-VE",
        language: "en",
        provider: "fixture-asr",
        model: "fixture-model",
        segments: [{ startMs: 0, endMs: 1_000, text: "Generated English." }],
      }),
    );
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: async () => [
          {
            id: "fixture:manual:en",
            language: "en",
            kind: "manual",
            translatable: false,
            downloadAccess: "available",
          },
        ],
        acquire: async () => {
          throw new Error("caption disappeared");
        },
      },
      media: {
        acquireAuthorizedSource: async (videoId, scratch) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "fixture audio");
          return {
            videoId,
            scratchPath,
            byteSize: 13,
            format: "flac",
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      },
      speechToText: {
        checkLanguageSupport: () => ({
          state: "supported",
          provider: "fixture-asr",
          operation: "speech_to_text",
          sourceLanguage: "en",
          version: "fixture-v1",
        }),
        transcribe: speechToText,
      },
    });
    const plans: Array<{ reason?: string }> = [];
    const claimed = claimedJob();
    claimed.job.payload = {
      ...claimed.job.payload,
      languageDecision: languageDecision("en", 1),
    };

    const samples: TranscriptTimingSample[] = [];
    const readDuration = vi.spyOn(flacDuration, "flacDurationSeconds");
    try {
      await executor(
        claimed,
        executionContext({
          recordSourcePlan: async (plan) => void plans.push(plan),
          timing: (sample) => samples.push(sample),
        }),
      );

      expect(readDuration).not.toHaveBeenCalled();
    } finally {
      readDuration.mockRestore();
    }
    expect(
      samples
        .filter((sample) => sample.stage === "caption-acquisition")
        .map((sample) => sample.outcome),
    ).toEqual(["error", "error"]);
    expect(
      samples.filter((sample) => sample.stage === "media-acquisition"),
    ).toHaveLength(1);
    expect(
      samples.filter((sample) => sample.stage === "speech-to-text"),
    ).toHaveLength(1);
    expect(
      samples.filter((sample) => sample.stage === "audio-duration"),
    ).toHaveLength(0);
    expect(plans).toContainEqual(
      expect.objectContaining({ reason: "caption-acquisition-failed" }),
    );
    expect(speechToText).toHaveBeenCalledOnce();
    expect([...publication.uploaded.keys()].sort()).toEqual([
      "english-normalized",
      "english-srt",
      "manifest",
    ]);
    const generated = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("english-normalized")),
    ) as NormalizedTranscript;
    expect(generated.track).toMatchObject({
      source: "generated",
      timingPrecision: "cue",
    });
    expect(
      generated.tokens.every((token) => token.endTiming === undefined),
    ).toBe(true);
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it.each([
    {
      mode: "execution",
      local: "supported",
      fallback: "local",
      succeeds: true,
    },
    { mode: "policy", local: "supported", fallback: "local", succeeds: false },
    { mode: "success", local: "supported", fallback: "local", succeeds: true },
    ...(
      ["monthly_limit_reached", "paid_estimate_unavailable"] as const
    ).flatMap(
      (mode) =>
        [
          { mode, local: "supported", fallback: "local", succeeds: true },
          { mode, local: "supported", fallback: "none", succeeds: false },
          { mode, local: "missing", fallback: "local", succeeds: false },
          { mode, local: "unsupported", fallback: "local", succeeds: false },
          { mode, local: "unknown", fallback: "local", succeeds: false },
          { mode, local: "aborted", fallback: "local", succeeds: false },
          { mode, local: "fails", fallback: "local", succeeds: false },
        ] as const,
    ),
  ] as const)(
    "cloud transcription start: $mode, $local, $fallback",
    async ({ mode, local, fallback, succeeds }) => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const abort = new AbortController();
      const abortReason = new Error("lease lost");
      const localFailure = new ProviderExecutionError(
        "local recognition failed",
      );
      const finishCloudSpeechToText = vi.fn(async () => undefined);
      const localTranscribe = vi.fn(async () => {
        if (local === "fails") throw localFailure;
        return normalizeGeneratedTranscript({
          videoId: "M7lc1UVf-VE",
          language: "en",
          provider: "whisper-local",
          model: "fixture-local",
          segments: [{ startMs: 0, endMs: 1_000, text: "Local fallback." }],
        });
      });
      const cloudTranscribe = vi.fn(async () => {
        if (mode !== "success")
          throw new ProviderFinalFailureError(
            "fixture cloud failure",
            "completed",
          );
        return normalizeGeneratedTranscript({
          videoId: "M7lc1UVf-VE",
          language: "en",
          provider: "provider-beta",
          model: "fixture-cloud",
          segments: [{ startMs: 0, endMs: 2_000, text: "Paid result." }],
        });
      });
      const resolveCloudSpeechToText = vi.fn(
        (providerId: string, context: { start: boolean }) => {
          if (context.start) {
            if (mode === "policy") throw new PaidServiceDeniedError();
            if (
              mode === "monthly_limit_reached" ||
              mode === "paid_estimate_unavailable"
            ) {
              if (local === "aborted") abort.abort(abortReason);
              throw Object.assign(new Error("private budget detail"), {
                code: mode,
                retryable: false,
              });
            }
          }
          return providerId === "provider-beta"
            ? {
                checkLanguageSupport: () => ({
                  state: "supported" as const,
                  provider: providerId,
                  operation: "speech_to_text" as const,
                  sourceLanguage: "en",
                  version: "fixture-v1",
                }),
                transcribe: cloudTranscribe,
              }
            : undefined;
        },
      );
      const claimed = claimedJob();
      claimed.job.payload = {
        ...claimed.job.payload,
        sourcePolicy: "force-generate",
        languageDecision: languageDecision("en", 4),
        transcriptionExecutionPolicy: {
          schemaVersion: 1,
          execution: "cloud",
          providerId: "provider-beta",
          fallback,
        },
        transcriptionGrantId: "019fbb95-cd76-7920-93fa-e23ba755ee51",
      };
      const acquireAuthorizedSource = vi.fn(
        async (videoId: string, scratch: string) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "fixture audio");
          return {
            videoId,
            scratchPath,
            byteSize: 13,
            format: "flac" as const,
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      );
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        media: { acquireAuthorizedSource },
        ...(local === "missing"
          ? {}
          : {
              speechToText: {
                ...(local === "unknown"
                  ? {}
                  : {
                      checkLanguageSupport: () => ({
                        ...(local === "unsupported"
                          ? {
                              state: "unsupported" as const,
                              reason: "language_not_supported" as const,
                            }
                          : { state: "supported" as const }),
                        provider: "whisper-local",
                        operation: "speech_to_text" as const,
                        sourceLanguage: "en",
                        version: "fixture-local-v1",
                      }),
                    }),
                transcribe: localTranscribe,
              },
            }),
        resolveCloudSpeechToText,
        finishCloudSpeechToText,
      });

      const execution = executor(
        claimed,
        executionContext({ signal: abort.signal }),
      );
      if (succeeds) {
        await execution;
        const transcript = NormalizedTranscriptSchema.parse(
          JSON.parse(
            new TextDecoder().decode(
              publication.uploaded.get("english-normalized"),
            ),
          ),
        );
        expect(transcript.track.provider).toBe(
          mode === "success" ? "provider-beta" : "whisper-local",
        );
        expect(transcript.segments[0]?.text).toBe(
          mode === "success" ? "Paid result." : "Local fallback.",
        );
        expect(publication.finalize).toHaveBeenCalledOnce();
      } else {
        if (local === "aborted") {
          await expect(execution).rejects.toBe(abortReason);
        } else if (local === "fails") {
          await expect(execution).rejects.toBe(localFailure);
        } else if (mode === "policy") {
          await expect(execution).rejects.toMatchObject({
            code: "paid_service_not_allowed",
          });
        } else {
          await expect(execution).rejects.toBeInstanceOf(
            WorkerBudgetDeniedError,
          );
          await expect(execution).rejects.toMatchObject({
            code: mode,
            retryable: false,
          });
        }
        expect(publication.finalize).not.toHaveBeenCalled();
        expect(publication.uploaded.size).toBe(0);
      }
      expect(cloudTranscribe).toHaveBeenCalledTimes(
        mode === "execution" || mode === "success" ? 1 : 0,
      );
      expect(localTranscribe).toHaveBeenCalledTimes(
        (succeeds && mode !== "success") || local === "fails" ? 1 : 0,
      );
      if (mode === "execution") {
        expect(finishCloudSpeechToText).toHaveBeenCalledExactlyOnceWith({
          operationId: claimed.job.id,
          attempt: claimed.lease.attempt,
          state: "failed",
          sanitizedFailureCode: expect.any(String),
        });
      } else if (mode === "success") {
        expect(finishCloudSpeechToText).toHaveBeenCalledExactlyOnceWith({
          operationId: claimed.job.id,
          attempt: claimed.lease.attempt,
          state: "succeeded",
          quantity: 2,
        });
      } else {
        expect(finishCloudSpeechToText).not.toHaveBeenCalled();
      }
      expect(acquireAuthorizedSource).toHaveBeenCalledOnce();
      expect(resolveCloudSpeechToText).toHaveBeenCalledTimes(2);
      expect(await readdir(scratchRoot)).toEqual([]);
      expect(resolveCloudSpeechToText).toHaveBeenNthCalledWith(
        1,
        "provider-beta",
        expect.objectContaining({
          start: false,
          projectId: claimed.job.projectId,
        }),
      );
      expect(resolveCloudSpeechToText).toHaveBeenNthCalledWith(
        2,
        "provider-beta",
        expect.objectContaining({
          start: true,
          projectId: claimed.job.projectId,
        }),
      );

      expect(resolveCloudSpeechToText).toHaveBeenCalledWith(
        "provider-beta",
        expect.objectContaining({
          grantId: "019fbb95-cd76-7920-93fa-e23ba755ee51",
          operationId: claimed.job.id,
          attempt: claimed.lease.attempt,
        }),
      );
    },
  );

  it.each([
    ["still running when polling stops", "pending", undefined],
    ["an error that settles nothing", "unclear", undefined],
    ["still running, local fallback", "pending", undefined, "local"],
    ["settles nothing, local fallback", "unclear", undefined, "local"],
    ["the provider says it failed", "final", { cleanup: "completed" }],
    ["failed, private files remain", "final", { cleanup: "failed" }],
    [
      "finished and charged, but unusable",
      "final",
      { cleanup: "completed", billed: true },
    ],
    [
      "canceled, may be charged",
      "canceled",
      { cleanup: "failed", billed: true },
    ],
    ["canceled, local fallback", "canceled", { cleanup: "completed" }, "local"],
  ] as const)(
    "passes measured seconds and settles a paid job only when final: %s",
    async (...[, kind, outcome, fallback = "none"]) => {
      const final = outcome as
        { cleanup: "completed" | "failed"; billed?: boolean } | undefined;
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const finishCloudSpeechToText = vi.fn(async () => undefined);
      const abort = new AbortController();
      const failure =
        kind === "pending"
          ? new AwsTranscribeOperationPendingError()
          : kind === "unclear"
            ? new ProviderExecutionError("fixture cloud failure")
            : new ProviderFinalFailureError(
                "fixture failed",
                final!.cleanup,
                final!.billed,
              );
      const resolveCloudSpeechToText = vi.fn((providerId: string) => ({
        checkLanguageSupport: () => ({
          state: "supported" as const,
          provider: providerId,
          operation: "speech_to_text" as const,
          sourceLanguage: "en",
          version: "fixture-v1",
        }),
        transcribe: async () => {
          if (kind === "canceled")
            abort.abort(
              Object.assign(new Error("canceled"), { code: workCanceledCode }),
            );
          throw failure;
        },
      }));
      const claimed = claimedJob();
      claimed.job.payload = {
        ...claimed.job.payload,
        sourcePolicy: "force-generate",
        languageDecision: languageDecision("en", 4),
        transcriptionExecutionPolicy: {
          schemaVersion: 1,
          execution: "cloud",
          providerId: "provider-beta",
          fallback,
        },
        transcriptionGrantId: "019fbb95-cd76-7920-93fa-e23ba755ee51",
      };
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        media: {
          acquireAuthorizedSource: async (videoId, scratch) => {
            const scratchPath = join(scratch, "audio.flac");
            const header = Buffer.alloc(42);
            header.write("fLaC", 0, "latin1");
            header[4] = 0x80;
            header.writeUIntBE(34, 5, 3);
            // 16 kHz, 90 s of samples.
            header[18] = 16_000 >> 12;
            header[19] = (16_000 >> 4) & 0xff;
            header[20] = ((16_000 & 0x0f) << 4) | 0x02;
            header.writeUInt32BE(16_000 * 90, 22);
            await writeFile(scratchPath, header);
            return {
              videoId,
              scratchPath,
              byteSize: 42,
              format: "flac",
              provider: "fixture",
              contentSha256: "0".repeat(64),
            };
          },
        },
        // Never used: only a final answer may move the work to local.
        speechToText: { transcribe: vi.fn() },
        resolveCloudSpeechToText,
        finishCloudSpeechToText,
      });

      const execution = executor(
        claimed,
        executionContext({ signal: abort.signal }),
      );
      if (final) {
        await expect(execution).rejects.toMatchObject(
          kind === "canceled"
            ? { code: workCanceledCode }
            : { code: "cloud_transcription_failed", retryable: false },
        );
        expect(finishCloudSpeechToText).toHaveBeenCalledExactlyOnceWith({
          operationId: claimed.job.id,
          attempt: claimed.lease.attempt,
          state: kind === "canceled" ? "canceled" : "failed",
          sanitizedFailureCode:
            kind === "canceled"
              ? workCanceledCode
              : "provider_execution_failed",
          ...(final.cleanup === "failed" ? { cleanup: "failed" } : {}),
          ...(final.billed ? { billed: true, quantity: 90 } : {}),
        });
      } else {
        // The operation stays open, so Retry failed recovers the same job.
        await expect(execution).rejects.toBe(failure);
        expect(finishCloudSpeechToText).not.toHaveBeenCalled();
      }
      expect(resolveCloudSpeechToText).toHaveBeenLastCalledWith(
        "provider-beta",
        expect.objectContaining({ start: true, audioSeconds: 90 }),
      );
    },
  );

  // The provider bills the whole recording, whatever was said in it (#1024).
  it.each([
    ["ends in 8 minutes of silence", 600, 120, { quantity: 600 }],
    ["has no speech", 600, 0, { quantity: 600 }],
    ["cannot be measured", undefined, 120, { quantity: 120 }],
    ["has no speech or length", undefined, 0, { billed: true }],
  ] as const)(
    "records the billed length of a paid recording that %s",
    async (_, audioSeconds, spokenSeconds, recorded) => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
      temporaryDirectories.add(scratchRoot);
      const finishCloudSpeechToText = vi.fn(async () => undefined);
      const claimed = claimedJob();
      claimed.job.payload = {
        ...claimed.job.payload,
        sourcePolicy: "force-generate",
        languageDecision: languageDecision("en", 4),
        transcriptionExecutionPolicy: {
          schemaVersion: 1,
          execution: "cloud",
          providerId: "provider-beta",
          fallback: "none",
        },
        transcriptionGrantId: "019fbb95-cd76-7920-93fa-e23ba755ee51",
      };
      const executor = createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publicationFixture().client,
        media: {
          acquireAuthorizedSource: async (videoId, scratch) => {
            const scratchPath = join(scratch, "audio.flac");
            const header = Buffer.alloc(42);
            if (audioSeconds) {
              header.write("fLaC", 0, "latin1");
              header[4] = 0x80;
              header.writeUIntBE(34, 5, 3);
              header[18] = 16_000 >> 12;
              header[19] = (16_000 >> 4) & 0xff;
              header[20] = ((16_000 & 0x0f) << 4) | 0x02;
              header.writeUInt32BE(16_000 * audioSeconds, 22);
            }
            await writeFile(scratchPath, header);
            return {
              videoId,
              scratchPath,
              byteSize: 42,
              format: "flac",
              provider: "fixture",
              contentSha256: "0".repeat(64),
            };
          },
        },
        resolveCloudSpeechToText: (providerId) => ({
          checkLanguageSupport: () => ({
            state: "supported",
            provider: providerId,
            operation: "speech_to_text",
            sourceLanguage: "en",
            version: "fixture-v1",
          }),
          transcribe: async ({ videoId }) => {
            const transcript = normalizeGeneratedTranscript({
              videoId,
              language: "en",
              provider: providerId,
              model: "fixture",
              segments: [
                {
                  startMs: 0,
                  endMs: Math.max(spokenSeconds, 1) * 1_000,
                  text: "Speech.",
                },
              ],
            });
            return spokenSeconds
              ? transcript
              : { ...transcript, segments: [], tokens: [] };
          },
        }),
        finishCloudSpeechToText,
      });
      await executor(claimed, executionContext()).catch(() => undefined);
      expect(finishCloudSpeechToText).toHaveBeenCalledExactlyOnceWith({
        operationId: claimed.job.id,
        attempt: claimed.lease.attempt,
        state: "succeeded",
        ...recorded,
      });
    },
  );

  it("observes conflicting Korean automatic caption evidence before any provider work", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const acquire = vi.fn();
    const media = { acquireAuthorizedSource: vi.fn() };
    const transcribe = vi.fn();
    const translate = vi.fn();
    const claimed = claimedJob();
    claimed.job.payload = {
      ...claimed.job.payload,
      languageDecision: languageDecision("dz", 1),
    };
    const observeLanguageEvidence = vi.fn(async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "needs_language_confirmation" as const,
        status: "conflict" as const,
        providerEvidence: request.evidence,
        remediationReason: "resolve_conflict" as const,
      },
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: {
        discover: vi.fn(async () => [automaticCaption("ko")]),
        acquire,
      },
      media,
      speechToText: { transcribe },
      translation: { translate },
    });

    await expect(
      executor(claimed, executionContext({ observeLanguageEvidence })),
    ).rejects.toMatchObject({ code: "language_gate_actionable" });

    expect(observeLanguageEvidence).toHaveBeenCalledOnce();
    expect(observeLanguageEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: claimed.lease.attempt,
        evidence: expect.objectContaining({
          source: "caption",
          provider: "caption-discovery",
          reportedLanguage: "ko",
          captionKind: "automatic",
          trackFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
    );
    expect(acquire).not.toHaveBeenCalled();
    expect(media.acquireAuthorizedSource).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(translate).not.toHaveBeenCalled();
    expect(publication.finalize).not.toHaveBeenCalled();
    expect(publication.uploaded).toEqual(new Map());
  });

  it.each([
    {
      name: "English subtitles when YouTube contradicts itself about the speech",
      tracks: [
        { ...manualCaption("en"), spokenLanguage: "en" },
        { ...automaticCaption("ko"), spokenLanguage: "en" },
      ],
    },
    {
      name: "English subtitles on speech captioned in two languages",
      tracks: [
        manualCaption("en"),
        automaticCaption("ko"),
        automaticCaption("ja"),
      ],
    },
    {
      name: "a reported spoken language that differs from the only track",
      tracks: [{ ...manualCaption("en"), spokenLanguage: "ko" }],
    },
    {
      name: "several uploaded languages with no spoken-language signal",
      tracks: [manualCaption("en"), manualCaption("es"), manualCaption("ja")],
    },
  ])("asks for the language instead of guessing from $name", async (input) => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const acquire = vi.fn();
    const claimed = claimedJob();
    const observeLanguageEvidence = vi.fn(async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "needs_language_confirmation" as const,
        status: "unverified" as const,
        providerEvidence: request.evidence,
        remediationReason: "confirm_language" as const,
      },
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: { discover: async () => input.tracks, acquire },
    });

    await expect(
      executor(claimed, executionContext({ observeLanguageEvidence })),
    ).rejects.toMatchObject({ code: "language_gate_actionable" });
    // The control plane parks the job only when the evidence is honest about
    // not knowing; a claimed language here would leave the lease dangling.
    expect(
      observeLanguageEvidence.mock.calls[0]![0].evidence,
    ).not.toHaveProperty("reportedLanguage");
    expect(acquire).not.toHaveBeenCalled();
    expect(publication.finalize).not.toHaveBeenCalled();
  });

  it.each([
    { name: "one uploaded track", tracks: [manualCaption("en")] },
    {
      name: "an uploaded track that matches the speech",
      tracks: [
        manualCaption("en"),
        manualCaption("es"),
        automaticCaption("en-US"),
      ],
    },
  ])("settles an unreported language from $name", async (input) => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const acquire = vi.fn(async (videoId, track, scratch) => {
      const contents = "WEBVTT\n\n00:00.500 --> 00:02.500\nHello world\n";
      const path = join(scratch, "manual.en.vtt");
      await writeFile(path, contents);
      return {
        videoId,
        track,
        path,
        format: "vtt" as const,
        byteSize: Buffer.byteLength(contents),
        provider: "fixture",
      };
    });
    const context = executionContext();
    const observe = vi.spyOn(context, "observeLanguageEvidence");
    await createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: { discover: async () => input.tracks, acquire },
    })(claimedJob(), context);

    expect(observe.mock.calls[0]![0].evidence.reportedLanguage).toBe("en");
    expect(publication.finalize).toHaveBeenCalledOnce();
  });

  it("blocks unsupported confirmed speech before media acquisition", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const media = { acquireAuthorizedSource: vi.fn() };
    const transcribe = vi.fn();
    const claimed = claimedJob();
    claimed.job.payload = {
      ...claimed.job.payload,
      sourcePolicy: "force-generate",
      languageDecision: languageDecision("dz", 2),
    };
    const observeLanguageEvidence = vi.fn(async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "needs_transcript" as const,
        status: "confirmed" as const,
        speechCapability: request.speechCapability,
        remediationReason: "select_supported_provider" as const,
      },
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      media,
      speechToText: {
        checkLanguageSupport: () => ({
          state: "unsupported",
          provider: "fixture-speech",
          operation: "speech_to_text",
          sourceLanguage: "dz",
          reason: "language_not_supported",
        }),
        transcribe,
      },
    });

    await expect(
      executor(claimed, executionContext({ observeLanguageEvidence })),
    ).rejects.toMatchObject({ code: "language_gate_actionable" });

    expect(observeLanguageEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        speechCapability: expect.objectContaining({ state: "unsupported" }),
      }),
    );
    expect(media.acquireAuthorizedSource).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(publication.finalize).not.toHaveBeenCalled();
  });

  it("blocks speech acquisition when no language decision is snapshotted", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const media = { acquireAuthorizedSource: vi.fn() };
    const transcribe = vi.fn();
    const claimed = claimedJob();
    claimed.job.payload = {
      ...claimed.job.payload,
      sourcePolicy: "force-generate",
    };
    const observeLanguageEvidence = vi.fn(async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "needs_language_confirmation" as const,
        status: "unknown" as const,
        remediationReason: "confirm_language" as const,
      },
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      media,
      speechToText: { transcribe },
    });

    await expect(
      executor(claimed, executionContext({ observeLanguageEvidence })),
    ).rejects.toMatchObject({ code: "language_gate_actionable" });

    expect(observeLanguageEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: expect.objectContaining({
          source: "speech_detection",
          provider: "speech-to-text",
        }),
      }),
    );
    expect(media.acquireAuthorizedSource).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(publication.finalize).not.toHaveBeenCalled();
  });

  it("blocks unsupported confirmed translation before caption acquisition", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const acquire = vi.fn();
    const claimed = claimedJob();
    claimed.job.payload = {
      ...claimed.job.payload,
      languageDecision: languageDecision("dz", 3),
    };
    const observeLanguageEvidence = vi.fn(async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "needs_translation" as const,
        status: "confirmed" as const,
        translationCapability: request.translationCapability,
        remediationReason: "select_supported_provider" as const,
      },
    }));
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      captions: { discover: async () => [automaticCaption("dz")], acquire },
      media: { acquireAuthorizedSource: vi.fn() },
      speechToText: { transcribe: vi.fn() },
      translation: {
        checkLanguagePair: () => ({
          state: "unsupported",
          provider: "fixture-translation",
          operation: "translation",
          sourceLanguage: "dz",
          targetLanguage: "en",
          reason: "language_not_supported",
        }),
        translate: vi.fn(),
      },
    });

    await expect(
      executor(claimed, executionContext({ observeLanguageEvidence })),
    ).rejects.toMatchObject({ code: "language_gate_actionable" });
    expect(observeLanguageEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        translationCapability: expect.objectContaining({
          state: "unsupported",
          sourceLanguage: "dz",
          targetLanguage: "en",
        }),
      }),
    );
    expect(acquire).not.toHaveBeenCalled();
    expect(publication.finalize).not.toHaveBeenCalled();
  });

  describe("when YouTube does not report the spoken language", () => {
    async function run(input: {
      tracks: Array<
        ReturnType<typeof manualCaption> & { spokenLanguage?: string }
      >;
      detectLanguage: () => Promise<string | undefined>;
      downloadFails?: boolean;
      cloud?: boolean;
      translates?: boolean;
      context?: Partial<TranscriptionExecutionContext>;
    }) {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
      temporaryDirectories.add(scratchRoot);
      const publication = publicationFixture();
      const evidence: Array<Record<string, unknown>> = [];
      const acquireAudio = vi.fn(async (videoId: string, scratch: string) => {
        if (input.downloadFails) throw new Error("download failed");
        const scratchPath = join(scratch, "audio.flac");
        await writeFile(scratchPath, "fixture audio");
        return {
          videoId,
          scratchPath,
          byteSize: 13,
          format: "flac" as const,
          provider: "fixture",
          contentSha256: "0".repeat(64),
        };
      });
      const transcribe = vi.fn(async () =>
        normalizeGeneratedTranscript({
          videoId: "M7lc1UVf-VE",
          language: "en",
          provider: "fixture-speech",
          model: "fixture-model",
          segments: [{ startMs: 0, endMs: 1_000, text: "Hello" }],
        }),
      );
      const detectLanguage = vi.fn(input.detectLanguage);
      const claimed = claimedJob();
      if (input.cloud)
        claimed.job.payload = {
          ...claimed.job.payload,
          transcriptionExecutionPolicy: {
            schemaVersion: 1,
            execution: "cloud",
            providerId: "provider-beta",
            fallback: "local",
          },
        };
      const outcome = await createTranscriptPipelineExecutor({
        scratchRoot,
        publication: publication.client,
        captions: {
          discover: async () => input.tracks,
          acquire: async (videoId, track, scratch) => {
            const contents = "WEBVTT\n\n00:00.500 --> 00:02.500\nHello world\n";
            const path = join(scratch, "manual.vtt");
            await writeFile(path, contents);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: Buffer.byteLength(contents),
              provider: "fixture",
            };
          },
        },
        media: { acquireAuthorizedSource: acquireAudio },
        ...(input.translates
          ? {
              translation: {
                checkLanguagePair: (sourceLanguage, targetLanguage) => ({
                  state: "supported",
                  provider: "fixture-translation",
                  operation: "translation",
                  sourceLanguage,
                  targetLanguage,
                  version: "fixture-v1",
                }),
                translate: async () => {
                  throw new ProviderExecutionError("not under test");
                },
              },
            }
          : {}),
        speechToText: {
          transcribe,
          detectLanguage,
          checkLanguageSupport: (sourceLanguage) => ({
            state: "supported",
            provider: "fixture-speech",
            operation: "speech_to_text",
            sourceLanguage,
            version: "fixture-v1",
          }),
        },
      })(
        claimed,
        executionContext({
          observeLanguageEvidence: async (request) => {
            evidence.push(request.evidence);
            const known = request.evidence.reportedLanguage !== undefined;
            return {
              evidence: request.evidence,
              gate: {
                state: known ? "ready" : "needs_language_confirmation",
                status: "unverified",
                providerEvidence: request.evidence,
                remediationReason: known ? "none" : "confirm_language",
              },
            };
          },
          ...input.context,
        }),
      ).then(
        () => "published",
        (error: { code?: string }) => error.code ?? error,
      );
      return { outcome, evidence, transcribe, detectLanguage, acquireAudio };
    }

    it("transcribes a video without captions in the language it hears", async () => {
      const result = await run({
        tracks: [],
        detectLanguage: async () => "en",
      });
      expect(result.outcome).toBe("published");
      expect(result.transcribe).toHaveBeenCalledWith(
        expect.objectContaining({ language: "en" }),
      );
      expect(result.evidence[0]).toMatchObject({
        source: "speech_detection",
        reportedLanguage: "en",
      });
      expect(result.acquireAudio).toHaveBeenCalledOnce();
    });

    it("uses uploaded captions that match the language it hears", async () => {
      const result = await run({
        tracks: [manualCaption("en"), manualCaption("de")],
        detectLanguage: async () => "en",
      });
      expect(result.outcome).toBe("published");
      expect(result.evidence).toHaveLength(1);
      expect(result.evidence[0]).toMatchObject({
        source: "speech_detection",
        reportedLanguage: "en",
      });
      expect(result.evidence[0]).not.toHaveProperty("captionKind");
      expect(result.transcribe).not.toHaveBeenCalled();
    });

    it.each([
      { name: "unsure", detectLanguage: async () => undefined },
      {
        name: "failing",
        detectLanguage: async () => {
          throw new ProviderExecutionError("whisper failed");
        },
      },
    ])("still asks when listening is $name", async ({ detectLanguage }) => {
      for (const tracks of [[], [manualCaption("en"), manualCaption("de")]]) {
        const result = await run({ tracks, detectLanguage });
        expect(result.outcome).toBe("language_gate_actionable");
        expect(result.evidence).toHaveLength(1);
        expect(result.evidence[0]).not.toHaveProperty("reportedLanguage");
        expect(result.transcribe).not.toHaveBeenCalled();
      }
    });

    it("still asks when the captions are not in the language it hears", async () => {
      const result = await run({
        tracks: [manualCaption("en"), manualCaption("de")],
        detectLanguage: async () => "ko",
      });
      expect(result.outcome).toBe("language_gate_actionable");
      expect(result.evidence[0]).not.toHaveProperty("reportedLanguage");
    });

    it("still asks about speech it has no way to put into English", async () => {
      for (const tracks of [[], [manualCaption("ko"), manualCaption("de")]]) {
        const result = await run({ tracks, detectLanguage: async () => "ko" });
        expect(result.outcome).toBe("language_gate_actionable");
        expect(result.evidence).toHaveLength(1);
        expect(result.evidence[0]).not.toHaveProperty("reportedLanguage");
        expect(result.transcribe).not.toHaveBeenCalled();
      }
    });

    it("transcribes foreign speech that can be put into English here", async () => {
      const result = await run({
        tracks: [],
        detectLanguage: async () => "ko",
        translates: true,
      });
      expect(result.transcribe).toHaveBeenCalledWith(
        expect.objectContaining({ language: "ko" }),
      );
      expect(result.evidence[0]).toMatchObject({ reportedLanguage: "ko" });
    });

    it("does not listen when YouTube already names another language", async () => {
      const result = await run({
        tracks: [{ ...manualCaption("en"), spokenLanguage: "ko" }],
        detectLanguage: async () => "en",
      });
      expect(result.outcome).toBe("language_gate_actionable");
      expect(result.acquireAudio).not.toHaveBeenCalled();
    });

    it("asks before fetching audio for paid transcription", async () => {
      const result = await run({
        tracks: [],
        cloud: true,
        detectLanguage: async () => "en",
      });
      expect(result.outcome).toBe("language_gate_actionable");
      expect(result.acquireAudio).not.toHaveBeenCalled();
    });

    it("reports a failed audio download instead of blaming the language", async () => {
      const result = await run({
        tracks: [],
        downloadFails: true,
        detectLanguage: async () => "en",
      });
      expect(result.outcome).toMatchObject({ message: "download failed" });
      expect(result.evidence).toHaveLength(0);
    });

    it("asks about captions it could not check against the audio", async () => {
      const result = await run({
        tracks: [manualCaption("en"), manualCaption("de")],
        downloadFails: true,
        detectLanguage: async () => "en",
      });
      expect(result.outcome).toBe("language_gate_actionable");
    });

    it("stops instead of asking when canceled while listening", async () => {
      const controller = new AbortController();
      const reason = new Error("canceled");
      const result = await run({
        tracks: [],
        context: { signal: controller.signal },
        detectLanguage: async () => {
          controller.abort(reason);
          throw new Error("killed");
        },
      });
      expect(result.outcome).toBe(reason);
      expect(result.evidence).toHaveLength(0);
    });
  });

  it("passes a supported confirmed hint and persists the exact claimed decision", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-"));
    temporaryDirectories.add(scratchRoot);
    const publication = publicationFixture();
    const claimed = claimedJob();
    const snapshot = languageDecision("ko", 4);
    claimed.job.payload = {
      ...claimed.job.payload,
      sourcePolicy: "force-generate",
      languageDecision: snapshot,
    };
    const transcribe = vi.fn(async () =>
      normalizeGeneratedTranscript({
        videoId: "M7lc1UVf-VE",
        language: "ko",
        provider: "fixture-speech",
        model: "fixture-model",
        segments: [{ startMs: 0, endMs: 1_000, text: "한국어" }],
      }),
    );
    const executor = createTranscriptPipelineExecutor({
      scratchRoot,
      publication: publication.client,
      media: {
        acquireAuthorizedSource: async (videoId, scratch) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "fixture audio");
          return {
            videoId,
            scratchPath,
            byteSize: 13,
            format: "flac",
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      },
      speechToText: {
        checkLanguageSupport: () => ({
          state: "supported",
          provider: "fixture-speech",
          operation: "speech_to_text",
          sourceLanguage: "ko",
          version: "fixture-v1",
        }),
        transcribe,
      },
      translation: {
        checkLanguagePair: () => ({
          state: "supported",
          provider: "fixture-translation",
          operation: "translation",
          sourceLanguage: "ko",
          targetLanguage: "en",
          version: "fixture-v1",
        }),
        translate: async (input) => ({
          provider: "fixture-translation",
          segments: input.segments.map((segment) => ({
            sourceSegmentId: segment.id,
            text: "Korean example.",
          })),
        }),
      },
    });

    await executor(claimed, executionContext());

    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ language: "ko" }),
    );
    const manifest = JSON.parse(
      new TextDecoder().decode(publication.uploaded.get("manifest")),
    );
    expect(manifest.languageDecision).toEqual(snapshot);
    const laterDecision = languageDecision("en", 5);
    expect(manifest.languageDecision).not.toEqual(laterDecision);
  });
});

function manualCaption(language: string) {
  return {
    ...automaticCaption(language),
    id: `fixture:manual:${language}`,
    kind: "manual" as const,
  };
}

function automaticCaption(language: string) {
  return {
    id: `fixture:auto:${language}`,
    language,
    kind: "automatic" as "automatic" | "manual",
    translatable: false,
    downloadAccess: "available" as const,
  };
}

function withLanguageDecision(
  claimed: ClaimedTranscriptionJob,
  decision: ReturnType<typeof languageDecision>,
): ClaimedTranscriptionJob {
  claimed.job.payload = { ...claimed.job.payload, languageDecision: decision };
  return claimed;
}

function languageDecision(language: string, decisionVersion: number) {
  return {
    schemaVersion: 1 as const,
    decisionId: `00000000-0000-4000-8000-${String(decisionVersion).padStart(12, "0")}`,
    decisionVersion,
    status: "confirmed" as const,
    basis: "user_confirmation" as const,
    resolvedLanguage: language,
  };
}

// Opt-in raw evidence is emitted by the ordinary deterministic unit fixture,
// without a real provider, network call, queue service or production media.
describe("synthetic transcript throughput (#695)", () => {
  const repeats = 5;
  const requestedDelayMs = 3;

  for (const seconds of [30, 1800]) {
    it(`measures ${seconds}s caption-only and uncaptioned bilingual work, including two fixture lanes`, async () => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "pipeline-perf-"));
      temporaryDirectories.add(scratchRoot);
      const segments = Array.from({ length: seconds / 3 }, (_, index) => ({
        startMs: index * 3000,
        endMs: (index + 1) * 3000,
        text: "A generated fixture cue.",
      }));
      const timestamp = (ms: number) =>
        new Date(ms).toISOString().slice(11, 23);
      const vtt =
        "WEBVTT\n\n" +
        segments
          .map(
            (segment) =>
              `${timestamp(segment.startMs)} --> ${timestamp(segment.endMs)}\n${segment.text}\n`,
          )
          .join("\n");

      async function run(path: "caption-only" | "stt-align-translate") {
        const samples: TranscriptTimingSample[] = [];
        const delays: number[] = [];
        const delay = async () => {
          const start = performance.now();
          await new Promise<void>((resolve) =>
            setTimeout(resolve, requestedDelayMs),
          );
          delays.push(performance.now() - start);
        };
        const publication = publicationFixture();
        const captioned = path === "caption-only";
        const language = captioned ? "en" : "es";
        const discover = vi.fn(async () => {
          await delay();
          return captioned
            ? [
                {
                  id: "fixture:en",
                  language: "en",
                  kind: "manual" as const,
                  translatable: false,
                  downloadAccess: "available" as const,
                },
              ]
            : [];
        });
        const execute = createTranscriptPipelineExecutor({
          scratchRoot,
          publication: publication.client,
          captions: {
            discover,
            acquire: async (videoId, track, scratch) => {
              await delay();
              const path = join(scratch, "fixture.vtt");
              await writeFile(path, vtt);
              return {
                videoId,
                track,
                path,
                format: "vtt",
                byteSize: Buffer.byteLength(vtt),
                provider: "fixture",
              };
            },
          },
          media: {
            acquireAuthorizedSource: async (videoId, scratch) => {
              await delay();
              const scratchPath = join(scratch, "audio.flac");
              await writeFile(scratchPath, "fixture");
              return {
                videoId,
                scratchPath,
                byteSize: 7,
                format: "flac",
                provider: "fixture",
                contentSha256: "0".repeat(64),
              };
            },
          },
          speechToText: {
            checkLanguageSupport: () => ({
              state: "supported",
              provider: "fixture",
              operation: "speech_to_text",
              sourceLanguage: language,
              version: "fixture-v1",
            }),
            transcribe: async () => {
              await delay();
              return normalizeGeneratedTranscript({
                videoId: "M7lc1UVf-VE",
                language,
                provider: "fixture",
                model: "fixture",
                segments,
              });
            },
          },
          alignment: {
            supports: () => !captioned,
            align: async ({ transcript, inputPath }) => {
              await delay();
              expect(await readFile(inputPath, "utf8")).toBe("fixture");
              // Simulated engine latency; actual alignment correctness remains
              // covered by the acoustic-alignment fixtures above.
              return transcript;
            },
          },
          translation: {
            checkLanguagePair: (sourceLanguage, targetLanguage) => ({
              state: "supported",
              provider: "fixture",
              operation: "translation",
              sourceLanguage,
              targetLanguage,
              version: "fixture-v1",
            }),
            translate: async (input) => {
              await delay();
              return {
                provider: "fixture",
                segments: input.segments.map((segment) => ({
                  sourceSegmentId: segment.id,
                  text: "A translated fixture cue.",
                })),
              };
            },
          },
        });
        const claimed = withLanguageDecision(
          claimedJob(),
          languageDecision(language, 1),
        );
        const started = performance.now();
        await execute(
          claimed,
          executionContext({ timing: (sample) => samples.push(sample) }),
        );
        const elapsedMs = performance.now() - started;
        const counts = Object.fromEntries(
          [
            "caption-discovery",
            "caption-acquisition",
            "caption-normalization",
            "media-acquisition",
            "speech-to-text",
            "alignment",
            "translation",
            "audio-duration",
            "artifact-encoding",
            "artifact-upload",
            "finalize",
          ].map((stage) => [
            stage,
            samples.filter((sample) => sample.stage === stage).length,
          ]),
        );
        expect(counts).toEqual({
          "caption-discovery": 1,
          "caption-acquisition": captioned ? 1 : 0,
          "caption-normalization": captioned ? 1 : 0,
          "media-acquisition": captioned ? 0 : 1,
          "speech-to-text": captioned ? 0 : 1,
          alignment: captioned ? 0 : 1,
          translation: captioned ? 0 : 1,
          "audio-duration": 0,
          "artifact-encoding": captioned ? 3 : 5,
          "artifact-upload": captioned ? 3 : 5,
          finalize: 1,
        });
        expect(discover).toHaveBeenCalledOnce();
        expect(publication.finalize).toHaveBeenCalledOnce();
        expect(
          samples.every(
            (sample) =>
              sample.outcome === "ok" && Number.isFinite(sample.durationMs),
          ),
        ).toBe(true);
        const injectedWaitMs = delays.reduce(
          (sum, duration) => sum + duration,
          0,
        );
        return {
          path,
          elapsedMs,
          injectedWaitMs,
          nonInjectedElapsedMs: Math.max(0, elapsedMs - injectedWaitMs),
          counts,
          samples,
        };
      }

      for (const path of ["caption-only", "stt-align-translate"] as const) {
        const observations = [];
        const started = performance.now();
        for (let index = 0; index < repeats; index++)
          observations.push(await run(path));
        const wallMs = performance.now() - started;
        const stageSummary = summarizeTranscriptTimings(
          observations.flatMap((run) => run.samples),
        );
        const latencySummary = summarizeTranscriptTimings(
          observations.map((run) => ({
            stage: "attempt",
            outcome: "ok",
            durationMs: run.elapsedMs,
          })),
        );
        if (process.env.VERA_TRANSCRIPT_BENCHMARK === "1") {
          console.log(
            JSON.stringify({
              fixtureSeconds: seconds,
              path,
              repeats,
              requestedDelayMs,
              observations,
              stageSummary,
              latencySummary,
              wallMs,
              itemsPerSecond: (repeats * 1000) / wallMs,
            }),
          );
        }
      }
      // Multi-item load runs exactly two synthetic lanes, independent scratch
      // and publication grants. It never changes production concurrency.
      const started = performance.now();
      const concurrent = await Promise.all([
        run("caption-only"),
        run("stt-align-translate"),
      ]);
      const wallMs = performance.now() - started;
      if (process.env.VERA_TRANSCRIPT_BENCHMARK === "1") {
        console.log(
          JSON.stringify({
            fixtureSeconds: seconds,
            path: "mixed-two-lane",
            requestedDelayMs,
            observations: concurrent,
            wallMs,
            itemsPerSecond: 2000 / wallMs,
          }),
        );
      }
      expect(await readdir(scratchRoot)).toEqual([]);
    });
  }
});
