import { describe, expect, it, vi } from "vitest";

import type { NormalizedTranscript } from "@research-video/contracts";

import { HttpClaimedTranslationClient } from "./translation-cloud.ts";

const source = {
  track: {
    id: "019fbb95-cd76-7920-93fa-e23ba755ee31",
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
      id: "019fbb95-cd76-7920-93fa-e23ba755ee32",
      trackId: "019fbb95-cd76-7920-93fa-e23ba755ee31",
      ordinal: 0,
      startMs: 0,
      endMs: 1_000,
      text: "Bună ziua",
    },
  ],
  tokens: [],
} satisfies NormalizedTranscript;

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

const translated = {
  track: {
    ...source.track,
    id: "019fbb95-cd76-7920-93fa-e23ba755ee33",
    language: "en",
    kind: "english",
    source: "translated",
    provider: "amazon-translate",
    sourceTrackId: source.track.id,
    contentSha256: "b".repeat(64),
  },
  segments: [
    {
      id: "019fbb95-cd76-7920-93fa-e23ba755ee34",
      trackId: "019fbb95-cd76-7920-93fa-e23ba755ee33",
      ordinal: 0,
      startMs: 0,
      endMs: 1_000,
      text: "Hello",
    },
  ],
  tokens: [],
} satisfies NormalizedTranscript;

describe("HttpClaimedTranslationClient", () => {
  it("sends the exact claimed job and closed consent to the cloud API", async () => {
    const fetcher = vi.fn(
      async (_url: URL | RequestInfo, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            transcript: translated,
            normalizedArtifact,
            subtitleArtifact,
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    const client = new HttpClaimedTranslationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer access-token",
      fetcher: fetcher as typeof fetch,
    });

    await expect(
      client.translate({
        jobId: "019fbb95-cd76-7920-93fa-e23ba755ee35",
        attempt: 2,
        consent: {
          provider: "amazon-translate",
          disclosureVersion: 1,
          transcriptTextTransferAccepted: true,
        },
        uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
        sourceArtifact,
        targetLanguage: "en",
      }),
    ).resolves.toEqual({
      transcript: translated,
      normalizedArtifact,
      subtitleArtifact,
    });

    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://api.example.test/api/transcription-jobs/019fbb95-cd76-7920-93fa-e23ba755ee35/translate",
    );
    expect(init?.headers).toMatchObject({
      authorization: "Bearer access-token",
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      attempt: 2,
      consent: { transcriptTextTransferAccepted: true },
      uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
      sourceArtifact: { objectVersionId: "version-1" },
      targetLanguage: "en",
    });
  });

  it.each([
    [
      "paid_service_not_allowed",
      403,
      "This project does not allow this paid service for your role.",
    ],
    [
      "paid_approval_used",
      409,
      "The approval was used by a paid attempt that did not finish.",
    ],
    [
      "monthly_limit_reached",
      409,
      "This project's monthly limit for paid services is reached. Use the free local route instead.",
    ],
    [
      "paid_estimate_unavailable",
      409,
      "The paid service estimate is unavailable. Use the free local route instead.",
    ],
  ] as const)(
    "preserves %s without exposing the remote message",
    async (code, status, message) => {
      const client = new HttpClaimedTranslationClient({
        baseUrl: "https://api.example.test",
        authorization: "Bearer fixture",
        fetcher: async () =>
          new Response(
            JSON.stringify({
              error: {
                code,
                ...(status === 403
                  ? { decision: "off" }
                  : {
                      details: {
                        freeRoute: "local",
                        estimateMicros:
                          code === "paid_estimate_unavailable" ? null : 100,
                        fits: false,
                        remainingMicros: 0,
                      },
                    }),
                message: "private fixture detail",
                retryable: status === 409,
              },
            }),
            { status },
          ),
      });
      const result = client.translate({
        jobId: "019fbb95-cd76-7920-93fa-e23ba755ee35",
        attempt: 1,
        consent: {
          provider: "amazon-translate",
          disclosureVersion: 1,
          transcriptTextTransferAccepted: true,
        },
        uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
        sourceArtifact,
        targetLanguage: "en",
      });
      await expect(result).rejects.toMatchObject({
        code,
        retryable: false,
        message,
      });
      await expect(result).rejects.not.toHaveProperty("details");
      await expect(result).rejects.not.toHaveProperty("cause");
    },
  );

  it("carries the rights basis refusal instead of a generic failure", async () => {
    const client = new HttpClaimedTranslationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer fixture",
      fetcher: async () =>
        Response.json(
          {
            error: {
              code: "rights_basis_required",
              message: "private fixture detail",
              retryable: false,
            },
          },
          { status: 409 },
        ),
    });
    await expect(
      client.translate({
        jobId: "019fbb95-cd76-7920-93fa-e23ba755ee35",
        attempt: 1,
        consent: {
          provider: "amazon-translate",
          disclosureVersion: 1,
          transcriptTextTransferAccepted: true,
        },
        uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
        sourceArtifact,
        targetLanguage: "en",
      }),
    ).rejects.toMatchObject({
      code: "rights_basis_required",
      message:
        "A Producer must confirm this project's rights basis before paid online work or media export.",
    });
  });

  it.each([
    [
      {
        error: {
          code: "unrelated_conflict",
          message: "Ordinary conflict.",
          retryable: false,
        },
      },
      "Ordinary conflict.",
    ],
    [
      {
        error: {
          code: "monthly_limit_reached",
          message: "malformed",
          retryable: "false",
        },
      },
      "Cloud translation failed (409).",
    ],
  ])(
    "does not classify an unrelated or malformed 409 as a budget refusal",
    async (payload, message) => {
      const client = new HttpClaimedTranslationClient({
        baseUrl: "https://api.example.test",
        authorization: "Bearer fixture",
        fetcher: async () =>
          new Response(JSON.stringify(payload), { status: 409 }),
      });
      await expect(
        client.translate({
          jobId: "019fbb95-cd76-7920-93fa-e23ba755ee35",
          attempt: 1,
          consent: {
            provider: "amazon-translate",
            disclosureVersion: 1,
            transcriptTextTransferAccepted: true,
          },
          uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
          sourceArtifact,
          targetLanguage: "en",
        }),
      ).rejects.toMatchObject({
        code: "transcript_pipeline_failed",
        retryable: true,
        message,
      });
    },
  );

  it("returns only the bounded API failure", async () => {
    const client = new HttpClaimedTranslationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer access-token",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "cloud_translation_unavailable",
              message: "Cloud translation is currently unavailable.",
              retryable: true,
            },
          }),
          { status: 503 },
        ),
    });

    await expect(
      client.translate({
        jobId: "019fbb95-cd76-7920-93fa-e23ba755ee35",
        attempt: 1,
        consent: {
          provider: "amazon-translate",
          disclosureVersion: 1,
          transcriptTextTransferAccepted: true,
        },
        uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
        sourceArtifact,
        targetLanguage: "en",
      }),
    ).rejects.toThrow("Cloud translation is currently unavailable.");
  });

  const question = {
    jobId: "019fbb95-cd76-7920-93fa-e23ba755ee35",
    attempt: 1,
    consent: {
      provider: "amazon-translate",
      disclosureVersion: 1,
      transcriptTextTransferAccepted: true,
    },
    uploadId: "019fbb95-cd76-7920-93fa-e23ba755ee36",
    sourceArtifact,
    targetLanguage: "en",
  } as const;
  const answer = {
    transcript: translated,
    normalizedArtifact,
    subtitleArtifact,
  };

  // #1022: the paid work may be done, so no answer is never a failure.
  it("asks the same question again when no answer from Research arrives", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(
        new Response("<html>Bad gateway</html>", { status: 502 }),
      )
      .mockResolvedValueOnce(new Response('{"transcript":', { status: 200 }))
      .mockResolvedValueOnce(Response.json(answer));
    const client = new HttpClaimedTranslationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer fixture",
      fetcher,
      retryDelaysMs: [0, 0, 0],
    });
    await expect(client.translate(question)).resolves.toEqual(answer);
    expect(new Set(fetcher.mock.calls.map(([, init]) => init?.body)).size).toBe(
      1,
    );
  });

  it.each([
    [
      "no answer ever arrives",
      () => Promise.reject(new TypeError("fetch failed")),
    ],
    [
      "the paid result is saved but not delivered",
      async () =>
        Response.json(
          {
            error: {
              code: "paid_translation_saved",
              message: "Saved.",
              retryable: false,
            },
          },
          { status: 409 },
        ),
    ],
  ])("leaves it to a retry when %s", async (_, fetcher) => {
    const client = new HttpClaimedTranslationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer fixture",
      fetcher,
      retryDelaysMs: [0],
    });
    await expect(client.translate(question)).rejects.toMatchObject({
      code: "paid_translation_unconfirmed",
      retryable: true,
    });
  });

  it("stops asking once its worker stops", async () => {
    const stop = new AbortController();
    const reason = new Error("lease lost");
    const fetcher = vi.fn(async () => {
      stop.abort(reason);
      throw new TypeError("fetch failed");
    });
    const client = new HttpClaimedTranslationClient({
      baseUrl: "https://api.example.test",
      authorization: "Bearer fixture",
      fetcher,
    });
    await expect(
      client.translate({ ...question, signal: stop.signal }),
    ).rejects.toBe(reason);
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
