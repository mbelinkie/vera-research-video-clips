import { MonthlyLimitReachedError } from "@research-video/catalog/language-services";
import { describe, expect, it, vi } from "vitest";

import { AuthorizationError } from "@research-video/auth";
import {
  PaidServiceNotAllowedError,
  type SharedProjectCatalog,
} from "@research-video/catalog";
import type { LanguageServiceControlPlane } from "@research-video/catalog/language-services";
import type {
  AuthenticatedActor,
  NormalizedTranscript,
} from "@research-video/contracts";
import type { TranslationRequest } from "@research-video/providers";

import { HttpClaimedTranslationClient } from "../../worker/src/translation-cloud.ts";
import { createCloudApi } from "./app.ts";

const actor: AuthenticatedActor = {
  userId: "019fbb95-cd76-7920-93fa-e23ba755ee31",
  externalSubject: "cognito:https://issuer.example:subject",
};
const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee39";
const grantId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const jobId = "019fbb95-cd76-7920-93fa-e23ba755ee32";
const uploadId = "019fbb95-cd76-7920-93fa-e23ba755ee35";
const source = {
  track: {
    id: "019fbb95-cd76-7920-93fa-e23ba755ee33",
    videoId: "Romanian001",
    language: "ro",
    kind: "original",
    source: "generated",
    provider: "fixture",
    timingPrecision: "cue",
    schemaVersion: 1,
    contentSha256: "a".repeat(64),
    version: 1,
  },
  segments: [
    {
      id: "019fbb95-cd76-7920-93fa-e23ba755ee34",
      trackId: "019fbb95-cd76-7920-93fa-e23ba755ee33",
      ordinal: 0,
      startMs: 0,
      endMs: 1_000,
      text: "Bună ziua",
    },
  ],
  tokens: [],
} satisfies NormalizedTranscript;
const consent = {
  provider: "amazon-translate" as const,
  disclosureVersion: 1 as const,
  transcriptTextTransferAccepted: true as const,
};
const sourceArtifact = {
  type: "original-normalized" as const,
  objectKey: "projects/project/transcripts/upload/original-normalized.json",
  objectVersionId: "version-1",
  byteSize: 512,
  sha256: "c".repeat(64),
};
const normalizedArtifact = {
  type: "english-normalized" as const,
  objectKey: "projects/project/transcripts/upload/english-normalized.json",
  objectVersionId: "version-english-1",
  byteSize: 512,
  sha256: "d".repeat(64),
};
const subtitleArtifact = {
  type: "english-srt" as const,
  objectKey: "projects/project/transcripts/upload/english-srt.json",
  objectVersionId: "version-srt-1",
  byteSize: 80,
  sha256: "e".repeat(64),
};

/** Nothing is paid for yet, and the one call runs here. */
const firstCall = {
  readPaidTranslation: async () => undefined,
  whileProviderCallRuns: (_id: string, call: () => Promise<unknown>) => call(),
};

describe("claimed transcription translation route", () => {
  it("authorizes the exact lease and invokes only the injected cloud provider", async () => {
    const loadClaimedTranscriptTranslationSource = vi.fn(async () => source);
    const getClaimedTranscriptTranslationPublication = vi.fn(
      async () => undefined,
    );
    const translate = vi.fn(async (input: TranslationRequest) => ({
      provider: "amazon-translate",
      segments: input.segments.map((segment) => ({
        sourceSegmentId: segment.id,
        text: "Hello",
      })),
    }));
    const beginProviderOperation = vi.fn(async () => undefined);
    const checkProviderOperation = vi.fn(async () => undefined);
    const finishProviderOperation = vi.fn(async () => undefined);
    const requireClaimedTranslationGrant = vi.fn(async () => ({
      grantId,
      projectId,
    }));
    const app = createCloudApi({
      catalog: {
        loadClaimedTranscriptTranslationSource,
        getClaimedTranscriptTranslationPublication,
        requireClaimedTranslationGrant,
        publishClaimedTranscriptTranslation: async (
          _actor: AuthenticatedActor,
          _jobId: string,
          input: { transcript: NormalizedTranscript },
        ) => ({
          transcript: input.transcript,
          normalizedArtifact,
          subtitleArtifact,
        }),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
      translationProvider: { translate },
      languageServices: {
        ...firstCall,
        beginProviderOperation,
        checkProviderOperation,
        finishProviderOperation,
      } as unknown as LanguageServiceControlPlane,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/translate`,
      payload: {
        attempt: 2,
        consent,
        uploadId,
        sourceArtifact,
        targetLanguage: "en",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(loadClaimedTranscriptTranslationSource).toHaveBeenCalledWith(
      actor,
      jobId,
      {
        attempt: 2,
        consent,
        uploadId,
        sourceArtifact,
        targetLanguage: "en",
      },
    );
    expect(beginProviderOperation).toHaveBeenCalledWith(
      expect.objectContaining({ projectId, grantId, service: "translation" }),
    );
    expect(translate).toHaveBeenCalledOnce();
    expect(response.json()).toMatchObject({
      transcript: {
        track: {
          kind: "english",
          language: "en",
          provider: "amazon-translate",
          sourceTrackId: source.track.id,
        },
        segments: [{ text: "Hello", startMs: 0, endMs: 1_000 }],
      },
    });
    await app.close();
  });

  it("reserves the character estimate and refuses over-budget work for the calling person", async () => {
    const multi = {
      ...source,
      segments: [
        { ...source.segments[0]!, text: "Bună ziua" },
        {
          ...source.segments[0]!,
          id: "019fbb95-cd76-7920-93fa-e23ba755ee36",
          ordinal: 1,
          text: "Mulțumesc",
        },
      ],
    };
    const translate = vi.fn(async (input: TranslationRequest) => ({
      provider: "amazon-translate",
      segments: input.segments.map((segment) => ({
        sourceSegmentId: segment.id,
        text: "Hi",
      })),
    }));
    const finishProviderOperation = vi.fn(async () => undefined);
    let refuse = false;
    const beginProviderOperation = vi.fn(async () => {
      if (refuse)
        throw new MonthlyLimitReachedError("monthly_limit_reached", 18, 5);
    });
    const app = createCloudApi({
      catalog: {
        loadClaimedTranscriptTranslationSource: async () => multi,
        getClaimedTranscriptTranslationPublication: async () => undefined,
        requireClaimedTranslationGrant: async () => ({ grantId, projectId }),
        publishClaimedTranscriptTranslation: async (
          _actor: AuthenticatedActor,
          _jobId: string,
          input: { transcript: NormalizedTranscript },
        ) => ({
          transcript: input.transcript,
          normalizedArtifact,
          subtitleArtifact,
        }),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
      translationProvider: { translate },
      languageServices: {
        ...firstCall,
        beginProviderOperation,
        checkProviderOperation: async () => undefined,
        finishProviderOperation,
      } as unknown as LanguageServiceControlPlane,
    });
    const request = {
      method: "POST" as const,
      url: `/api/transcription-jobs/${jobId}/translate`,
      payload: {
        attempt: 1,
        consent,
        uploadId,
        sourceArtifact,
        targetLanguage: "en",
      },
    };
    expect((await app.inject(request)).statusCode).toBe(200);
    expect(beginProviderOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        estimatedQuantity: 18,
        callerId: actor.userId,
      }),
    );
    expect(finishProviderOperation).toHaveBeenCalledWith(
      expect.objectContaining({ state: "succeeded", quantity: 18 }),
    );

    refuse = true;
    translate.mockClear();
    const refused = await app.inject(request);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({
      code: "monthly_limit_reached",
      details: {
        freeRoute: "local",
        estimateMicros: 18,
        fits: false,
        remainingMicros: 5,
      },
    });
    expect(translate).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(["missing", "off", "cached"] as const)(
    "never invokes provider for %s control-plane state",
    async (state) => {
      const translate = vi.fn();
      const beginProviderOperation = vi.fn(async () => {
        throw new PaidServiceNotAllowedError("off");
      });
      const cached = {
        transcript: source,
        normalizedArtifact,
        subtitleArtifact,
      };
      const app = createCloudApi({
        catalog: {
          loadClaimedTranscriptTranslationSource: async () => source,
          getClaimedTranscriptTranslationPublication: async () =>
            state === "cached" ? cached : undefined,
          requireClaimedTranslationGrant: async () => ({ grantId, projectId }),
        } as unknown as SharedProjectCatalog,
        authenticate: async () => actor,
        translationProvider: { translate },
        ...(state === "off"
          ? {
              languageServices: {
                ...firstCall,
                checkProviderOperation: async () => undefined,
                beginProviderOperation,
              } as unknown as LanguageServiceControlPlane,
            }
          : {}),
      });
      const response = await app.inject({
        method: "POST",
        url: `/api/transcription-jobs/${jobId}/translate`,
        payload: {
          attempt: 1,
          consent,
          uploadId,
          sourceArtifact,
          targetLanguage: "en",
        },
      });
      if (state === "cached") {
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(cached);
      } else {
        expect(response.statusCode).toBe(403);
        expect(response.json().error).toMatchObject({
          code: "paid_service_not_allowed",
          decision: state === "off" ? "off" : "not_set_up",
        });
      }
      expect(translate).not.toHaveBeenCalled();
      expect(beginProviderOperation).toHaveBeenCalledTimes(
        state === "off" ? 1 : 0,
      );
      if (state === "off") {
        // Cross the actual worker HTTP boundary using Fastify injection, with
        // no listener, real credentials, provider traffic or external data.
        const worker = new HttpClaimedTranslationClient({
          baseUrl: "https://fixture.invalid",
          authorization: "Bearer fixture",
          fetcher: async (url, init) => {
            const response = await app.inject({
              method: "POST",
              url: new URL(String(url)).pathname,
              headers: {
                authorization: "Bearer fixture",
                "content-type": "application/json",
              },
              payload: String(init?.body),
            });
            return new Response(response.body, { status: response.statusCode });
          },
        });
        await expect(
          worker.translate({
            jobId,
            attempt: 1,
            consent,
            uploadId,
            sourceArtifact,
            targetLanguage: "en",
          }),
        ).rejects.toMatchObject({
          code: "paid_service_not_allowed",
          retryable: false,
          message:
            "This project does not allow this paid service for your role.",
        });
        expect(translate).not.toHaveBeenCalled();
      }
      await app.close();
    },
  );

  it("rejects missing consent before authorization or provider work", async () => {
    const loadClaimedTranscriptTranslationSource = vi.fn();
    const translate = vi.fn();
    const app = createCloudApi({
      catalog: {
        loadClaimedTranscriptTranslationSource,
        getClaimedTranscriptTranslationPublication: vi.fn(),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
      translationProvider: { translate },
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/translate`,
      payload: { attempt: 1, uploadId, sourceArtifact, targetLanguage: "en" },
    });

    expect(response.statusCode).toBe(400);
    expect(loadClaimedTranscriptTranslationSource).not.toHaveBeenCalled();
    expect(translate).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects client-supplied transcript text and bounds provider unavailability", async () => {
    const loadClaimedTranscriptTranslationSource = vi.fn(async () => source);
    const app = createCloudApi({
      catalog: {
        loadClaimedTranscriptTranslationSource,
        getClaimedTranscriptTranslationPublication: async () => undefined,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });

    const extraText = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/translate`,
      payload: {
        attempt: 1,
        consent,
        uploadId,
        sourceArtifact,
        source,
        targetLanguage: "en",
      },
    });
    expect(extraText.statusCode).toBe(400);
    expect(loadClaimedTranscriptTranslationSource).not.toHaveBeenCalled();

    const unavailable = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/translate`,
      payload: {
        attempt: 1,
        consent,
        uploadId,
        sourceArtifact,
        targetLanguage: "en",
      },
    });
    expect(unavailable.statusCode).toBe(403);
    expect(unavailable.json()).toEqual({
      error: {
        code: "paid_service_not_allowed",
        decision: "not_set_up",
        message: "This project does not allow this paid service for your role.",
        retryable: false,
      },
    });
    await app.close();
  });

  it("never calls Translate when project or lease authorization fails", async () => {
    const translate = vi.fn();
    const app = createCloudApi({
      catalog: {
        loadClaimedTranscriptTranslationSource: async () => {
          throw new AuthorizationError("Not authorized.");
        },
        getClaimedTranscriptTranslationPublication: vi.fn(),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
      translationProvider: { translate },
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/translate`,
      payload: {
        attempt: 1,
        consent,
        uploadId,
        sourceArtifact,
        targetLanguage: "en",
      },
    });

    expect(response.statusCode).toBe(403);
    expect(translate).not.toHaveBeenCalled();
    await app.close();
  });
});
