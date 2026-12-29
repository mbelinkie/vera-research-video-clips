import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  gateCaptionLanguage,
  InvalidYouTubeUrlError,
  TranscriptSourceAcquirer,
  TranscriptSourceResolver,
  YouTubeDataApiDurationMetadataProvider,
  YouTubeDataApiSearchProvider,
  YouTubeReleaseVideoProvider,
  looksLikeReleaseLink,
  normalizeReleaseYouTubeLink,
  YouTubeOEmbedMetadataProvider,
  normalizeYouTubeUrl,
  captionSettlesSpokenLanguage,
  selectTranscriptSource,
  uploadedEnglishPair,
  SourceSearchProviderError,
  youtubeSourceIdentity,
} from "./index.ts";
import {
  YtDlpCaptionProvider,
  createCaptionProvider,
  normalizeAcquiredCaption,
  type CommandRunner,
} from "./captions-local.ts";
import timedBrowserFixture from "../../../tests/fixtures/transcripts/auto-word-timed.json" with { type: "json" };

describe("caption language gate", () => {
  const automaticKorean = {
    id: "fixture:auto:ko",
    language: "ko",
    kind: "automatic" as const,
    translatable: false,
    downloadAccess: "available" as const,
  };

  it("rejects a conflicting automatic provider claim without relabeling its candidate", () => {
    const result = gateCaptionLanguage({
      track: automaticKorean,
      confirmedDecision: {
        schemaVersion: 1,
        decisionId: "11111111-1111-4111-8111-111111111111",
        decisionVersion: 2,
        status: "confirmed",
        basis: "user_confirmation",
        resolvedLanguage: "dz",
      },
    });

    expect(result).toMatchObject({
      state: "conflict",
      providerLanguage: "ko",
      confirmedLanguage: "dz",
      reason: "provider_confirmed_language_conflict",
    });
    expect(result.track).toBe(automaticKorean);
    expect(automaticKorean).toMatchObject({
      id: "fixture:auto:ko",
      language: "ko",
    });
  });

  it("also surfaces creator metadata conflict and preserves an exact matching decision", () => {
    expect(
      gateCaptionLanguage({ track: automaticKorean, creatorLanguage: "dz" }),
    ).toMatchObject({
      state: "conflict",
      reason: "provider_creator_language_conflict",
      providerLanguage: "ko",
      creatorLanguage: "dz",
    });

    const accepted = gateCaptionLanguage({
      track: automaticKorean,
      creatorLanguage: "dz",
      confirmedDecision: {
        schemaVersion: 1,
        decisionId: "22222222-2222-4222-8222-222222222222",
        decisionVersion: 3,
        status: "confirmed",
        basis: "user_confirmation",
        resolvedLanguage: "ko-KR",
      },
    });
    expect(accepted).toMatchObject({
      state: "accepted",
      providerLanguage: "ko",
      resolvedLanguage: "ko-KR",
    });
    expect(accepted.track).toBe(automaticKorean);
  });
});

describe("normalizeYouTubeUrl", () => {
  it.each([
    "https://www.youtube.com/watch?v=M7lc1UVf-VE&t=12s",
    "https://youtu.be/M7lc1UVf-VE?si=fixture",
    "youtube.com/shorts/M7lc1UVf-VE",
    "https://m.youtube.com/live/M7lc1UVf-VE",
    "https://www.youtube-nocookie.com/embed/M7lc1UVf-VE",
    "M7lc1UVf-VE",
  ])("normalizes %s", (input) => {
    expect(normalizeYouTubeUrl(input)).toEqual({
      videoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    });
  });

  it("rejects non-video and lookalike URLs", () => {
    expect(() =>
      normalizeYouTubeUrl("https://youtube.example/watch?v=M7lc1UVf-VE"),
    ).toThrow(InvalidYouTubeUrlError);
    expect(() =>
      normalizeYouTubeUrl("https://youtube.com/playlist?list=PL123"),
    ).toThrow(InvalidYouTubeUrlError);
  });
});

describe("official YouTube search", () => {
  it("normalizes bounded video-only results and preserves pagination", async () => {
    const fetcher = vi.fn(
      async (input: URL | RequestInfo) =>
        new Response(
          JSON.stringify({
            nextPageToken: "next-page",
            items: [
              {
                id: { videoId: "M7lc1UVf-VE" },
                snippet: {
                  title: "Research &amp; reporting",
                  channelTitle: "Fixture Channel",
                  channelId: "UCabcdefghijklmnopqrstuv",
                  publishedAt: "2026-08-24T12:00:00Z",
                  thumbnails: {
                    high: {
                      url: "https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg",
                    },
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const provider = new YouTubeDataApiSearchProvider(
      "server-only-key",
      fetcher as typeof fetch,
      "https://youtube.test/search",
    );

    await expect(
      provider.search({ query: "research workflow", pageSize: 100 }),
    ).resolves.toEqual({
      candidates: [
        expect.objectContaining({
          sourceIdentity: youtubeSourceIdentity("M7lc1UVf-VE"),
          title: "Research & reporting",
          creator: "Fixture Channel",
          channelId: "UCabcdefghijklmnopqrstuv",
          availability: "available",
        }),
      ],
      nextCursor: "next-page",
    });
    const requested = new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(requested.searchParams.get("type")).toBe("video");
    expect(requested.searchParams.get("videoEmbeddable")).toBe("true");
    expect(requested.searchParams.get("videoSyndicated")).toBe("true");
    expect(requested.searchParams.get("maxResults")).toBe("25");
    expect(requested.searchParams.get("key")).toBe("server-only-key");
  });

  const searchFixture = {
    nextPageToken: "next",
    items: ["M7lc1UVf-VE", "abcdefghijk", "12345678901", "ZYXWVUTSRQP"].map(
      (videoId, i) => ({
        id: { videoId },
        snippet: {
          title: "Title " + i,
          channelTitle: "Channel " + i,
          publishedAt: "2026-05-14T12:00:00Z",
          thumbnails: { high: { url: "https://example.test/" + i } },
        },
      }),
    ),
  };
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  const fixtureProvider = (fetcher: typeof fetch) =>
    new YouTubeDataApiSearchProvider(
      "fixture-key",
      fetcher,
      "https://youtube.test/search",
      "https://youtube.test/videos",
    );

  it("forwards all official filters and operators and enriches exactly once in original order", async () => {
    const fetcher = vi.fn(
      async (input: URL | RequestInfo, _init?: RequestInit) => {
        if (new URL(String(input)).pathname === "/search")
          return response(searchFixture);
        return response({
          items: [
            {
              id: "12345678901",
              contentDetails: { duration: "bad", caption: true },
              statistics: { viewCount: "9007199254740992" },
            },
            {
              id: "abcdefghijk",
              contentDetails: { duration: "PT0S", caption: "false" },
              statistics: { viewCount: "0" },
            },
            {
              id: "M7lc1UVf-VE",
              contentDetails: { duration: "PT1H2M3S", caption: "true" },
              statistics: { viewCount: "123" },
              snippet: { title: "Wrong title" },
            },
            {
              id: "unknown1234",
              contentDetails: { duration: "PT8S", caption: "true" },
            },
            null,
          ],
        });
      },
    );
    const youtubeFilters = {
      publishedAfter: "2026-05-14T04:00:00.000Z",
      publishedBefore: "2026-05-15T03:59:59.999Z",
      videoDuration: "short",
      order: "date",
      channelId: "UC" + "a".repeat(22),
      videoCaption: "closedCaption",
      videoDefinition: "high",
      relevanceLanguage: "es",
      videoLicense: "creativeCommon",
      eventType: "completed",
    } as const;
    const page = await fixtureProvider(fetcher).search({
      query: "  a|b -word  ",
      pageSize: 12,
      cursor: "previous",
      youtubeFilters,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const search = new URL(String(fetcher.mock.calls[0]![0]));
    expect(Object.fromEntries(search.searchParams)).toMatchObject({
      ...youtubeFilters,
      q: "a|b -word",
      pageToken: "previous",
      type: "video",
      videoEmbeddable: "true",
      videoSyndicated: "true",
    });
    const details = new URL(String(fetcher.mock.calls[1]![0]));
    expect(Object.fromEntries(details.searchParams)).toEqual({
      part: "contentDetails,statistics",
      id: "M7lc1UVf-VE,abcdefghijk,12345678901,ZYXWVUTSRQP",
    });
    expect(fetcher.mock.calls[1]![1]?.headers).toMatchObject({
      "x-goog-api-key": "fixture-key",
    });
    expect(page.nextCursor).toBe("next");
    expect(
      page.candidates.map((c) => [
        c.sourceIdentity.providerMediaId,
        c.title,
        c.thumbnailUrl,
        c.provenance.resultPosition,
      ]),
    ).toEqual(
      searchFixture.items.map((item, i) => [
        item.id.videoId,
        item.snippet.title,
        item.snippet.thumbnails.high.url,
        i,
      ]),
    );
    expect(page.candidates[0]).toMatchObject({
      durationMs: 3723000,
      viewCount: 123,
      hasCaptions: true,
      publishedAt: "2026-05-14T12:00:00.000Z",
    });
    expect(page.candidates[1]).toMatchObject({ viewCount: 0 });
    expect(page.candidates[1]).not.toHaveProperty("hasCaptions");
    expect(page.candidates[1]).not.toHaveProperty("durationMs");
    for (const candidate of page.candidates.slice(2)) {
      expect(candidate).not.toHaveProperty("durationMs");
      expect(candidate).not.toHaveProperty("viewCount");
      expect(candidate).not.toHaveProperty("hasCaptions");
    }
  });

  it.each([
    [503, {}, false],
    [403, { error: { errors: [{ reason: "quotaExceeded" }] } }, true],
    [403, { error: { errors: [{ reason: "dailyLimitExceeded" }] } }, true],
    [429, { error: { errors: [{ reason: "rateLimitExceeded" }] } }, false],
    [200, { items: null }, false],
  ] as const)(
    "keeps base cards when details return %s (%j)",
    async (status, payload, exhausted) => {
      const fetcher = vi.fn(async (input: URL | RequestInfo) =>
        new URL(String(input)).pathname === "/search"
          ? response(searchFixture)
          : response(payload, status),
      );
      const page = await fixtureProvider(fetcher).search({
        query: "fixture",
        pageSize: 12,
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(page.candidates.map((c) => c.title)).toEqual([
        "Title 0",
        "Title 1",
        "Title 2",
        "Title 3",
      ]);
      expect(
        page.candidates.every(
          (c) =>
            !("durationMs" in c) &&
            !("hasCaptions" in c) &&
            !("viewCount" in c),
        ),
      ).toBe(true);
      expect(page.dailyQuotaExhausted).toBe(exhausted ? true : undefined);
      expect(page.nextCursor).toBe("next");
    },
  );

  it("skips empty details, rejects invalid filters before fetch and propagates cancellation", async () => {
    const fetcher = vi.fn(async () => response({ items: [] }));
    const provider = fixtureProvider(fetcher);
    await expect(
      provider.search({ query: "fixture", pageSize: 12 }),
    ).resolves.toEqual({ candidates: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(
      provider.search({
        query: "fixture",
        pageSize: 12,
        youtubeFilters: { channelId: "@invalid" },
      }),
    ).rejects.toMatchObject({ state: "unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const aborted = vi.fn(async (input: URL | RequestInfo) => {
      if (new URL(String(input)).pathname === "/search")
        return response(searchFixture);
      controller.abort();
      throw new Error("transport interrupted");
    });
    await expect(
      fixtureProvider(aborted).search({
        query: "fixture",
        pageSize: 12,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(aborted).toHaveBeenCalledTimes(2);
  });

  it("classifies quota and credential errors without exposing raw responses", async () => {
    const quota = new YouTubeDataApiSearchProvider(
      "secret",
      (async () =>
        new Response(
          JSON.stringify({
            error: { errors: [{ reason: "quotaExceeded" }] },
          }),
          { status: 403 },
        )) as typeof fetch,
    );
    await expect(
      quota.search({ query: "fixture", pageSize: 10 }),
    ).rejects.toMatchObject({
      state: "quota-limited",
      dailyQuotaExhausted: true,
      message: expect.not.stringContaining("secret"),
    } satisfies Partial<SourceSearchProviderError>);

    const invalid = new YouTubeDataApiSearchProvider(
      "secret",
      (async () =>
        new Response(
          JSON.stringify({ error: { errors: [{ reason: "keyInvalid" }] } }),
          { status: 403 },
        )) as typeof fetch,
    );
    await expect(
      invalid.search({ query: "fixture", pageSize: 10 }),
    ).rejects.toMatchObject({
      state: "auth-required",
    });
  });
});

describe("YtDlpCaptionProvider", () => {
  it("is opt-in through the provider configuration boundary", () => {
    expect(
      createCaptionProvider({ mode: "disabled", ytDlpPath: "yt-dlp" }),
    ).toBeUndefined();
    expect(
      createCaptionProvider({
        mode: "yt-dlp",
        ytDlpPath: "/opt/tools/yt-dlp",
      }),
    ).toBeInstanceOf(YtDlpCaptionProvider);
  });

  it("normalizes manual and automatic tracks from provider metadata", async () => {
    const run = vi.fn(async () => ({
      stdout: "en\tes, en, live_chat\ten\n",
      stderr: "",
    }));
    const provider = new YtDlpCaptionProvider({
      executable: "/opt/tools/yt-dlp",
      runner: { run },
    });

    await expect(provider.discover("M7lc1UVf-VE")).resolves.toEqual([
      {
        id: "yt-dlp:manual:en",
        language: "en",
        kind: "manual",
        translatable: false,
        downloadAccess: "available",
        spokenLanguage: "en",
      },
      {
        id: "yt-dlp:manual:es",
        language: "es",
        kind: "manual",
        translatable: false,
        downloadAccess: "available",
        spokenLanguage: "en",
      },
      {
        id: "yt-dlp:automatic:en",
        language: "en",
        kind: "automatic",
        translatable: false,
        downloadAccess: "available",
        spokenLanguage: "en",
      },
    ]);
    expect(run).toHaveBeenCalledWith(
      "/opt/tools/yt-dlp",
      [
        "--no-config",
        "--no-playlist",
        "--skip-download",
        "--no-js-runtimes",
        "--extractor-args",
        "youtube:player_client=tv_samsung,visionos",
        "--print",
        "%(language|-)s\t%(subtitles|-)l\t%(automatic_captions|-)l",
        "--no-warnings",
        "--",
        "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      ],
      { timeoutMs: 120_000 },
    );
  });

  it("does not mislabel translated automatic-caption aliases as source speech", async () => {
    const provider = new YtDlpCaptionProvider({
      runner: {
        run: vi.fn(async () => ({
          stdout: "-\t-\tes-orig, en, fr\n",
          stderr: "",
        })),
      },
    });

    await expect(provider.discover("M7lc1UVf-VE")).resolves.toEqual([
      {
        id: "yt-dlp:automatic:es-orig",
        language: "es",
        kind: "automatic",
        translatable: false,
        downloadAccess: "available",
        spokenLanguage: "es",
      },
    ]);
  });

  it("reports both languages when YouTube contradicts its own automatic captions", async () => {
    const provider = new YtDlpCaptionProvider({
      runner: {
        run: vi.fn(async () => ({
          stdout: "en\ten\tko-orig, en\n",
          stderr: "",
        })),
      },
    });

    const tracks = await provider.discover("M7lc1UVf-VE");
    expect(
      tracks.map(({ language, spokenLanguage }) => [language, spokenLanguage]),
    ).toEqual([
      ["en", "en"],
      ["ko", "en"],
    ]);
  });

  it("reads the language of uploaded tracks that carry a YouTube track ID", async () => {
    // Real lists from two public videos. The suffix names the track, not a
    // language, and must survive only in the ID that yt-dlp downloads by.
    const provider = new YtDlpCaptionProvider({
      runner: {
        run: vi.fn(async () => ({
          stdout:
            "es\ten-j3PyPqV-e1s, en-US-njLgzgtehjs, es-ES-7eCR4kqQbL4, sr-Latn-ekavsk, x-notalanguage\t-\n",
          stderr: "",
        })),
      },
    });

    const tracks = await provider.discover("M7lc1UVf-VE");
    expect(tracks.map(({ id, language }) => [id, language])).toEqual([
      ["yt-dlp:manual:en-j3PyPqV-e1s", "en"],
      ["yt-dlp:manual:en-US-njLgzgtehjs", "en-US"],
      ["yt-dlp:manual:es-ES-7eCR4kqQbL4", "es-ES"],
      ["yt-dlp:manual:sr-Latn-ekavsk", "sr-Latn-ekavsk"],
    ]);
    expect(tracks.every((track) => track.spokenLanguage === "es")).toBe(true);
  });

  it("acquires only the selected track into isolated scratch storage", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "caption-provider-"));
    const run = vi.fn<CommandRunner["run"]>(async (_executable, args) => {
      const outputIndex = args.indexOf("--output");
      const template = args[outputIndex + 1];
      expect(template).toBeDefined();
      await writeFile(
        template!.replace("%(ext)s", "es.vtt"),
        "WEBVTT\n\n00:00.000 --> 00:01.000\nHola\n",
      );
      return { stdout: "", stderr: "" };
    });
    const provider = new YtDlpCaptionProvider({ runner: { run } });
    const track = {
      id: "yt-dlp:manual:es",
      language: "es",
      kind: "manual" as const,
      translatable: false,
      downloadAccess: "available" as const,
    };

    try {
      const acquired = await provider.acquire("M7lc1UVf-VE", track, scratch);
      expect(acquired).toMatchObject({
        videoId: "M7lc1UVf-VE",
        track,
        format: "vtt",
        provider: "yt-dlp",
      });
      expect(acquired.byteSize).toBeGreaterThan(0);
      expect(acquired.path.startsWith(`${scratch}/caption-`)).toBe(true);
      expect(run.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining([
          "--write-subs",
          "--no-write-auto-subs",
          "--sub-langs",
          "es",
          "--sub-format",
          "vtt",
        ]),
      );

      await expect(
        provider.acquire("M7lc1UVf-VE", track, scratch),
      ).resolves.toEqual(acquired);
      expect(run).toHaveBeenCalledTimes(1);
      await expect(normalizeAcquiredCaption(acquired)).resolves.toMatchObject({
        track: {
          language: "es",
          kind: "original",
          source: "youtube-manual",
          timingPrecision: "cue",
        },
        segments: [{ startMs: 0, endMs: 1_000, text: "Hola" }],
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("keeps YouTube automatic-caption inline starts and derived ends through VTT acquisition", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "caption-auto-provider-"));
    const sourceVtt = await readFile(
      new URL(
        "../../../tests/fixtures/transcripts/auto-word-timed.vtt",
        import.meta.url,
      ),
    );
    const run = vi.fn<CommandRunner["run"]>(async (_executable, args) => {
      const template = args[args.indexOf("--output") + 1]!;
      await writeFile(template.replace("%(ext)s", "en.vtt"), sourceVtt);
      return { stdout: "", stderr: "" };
    });
    const provider = new YtDlpCaptionProvider({ runner: { run } });
    const track = {
      id: "yt-dlp:automatic:en",
      language: "en",
      kind: "automatic" as const,
      translatable: false,
      downloadAccess: "available" as const,
    };
    try {
      const acquired = await provider.acquire("M7lc1UVf-VE", track, scratch);
      expect(run.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining([
          "--write-auto-subs",
          "--no-write-subs",
          "--sub-langs",
          "en",
          "--sub-format",
          "vtt",
          "--skip-download",
        ]),
      );
      const transcript = await normalizeAcquiredCaption(acquired);
      expect(transcript.track).toMatchObject({
        source: "youtube-auto",
        timingPrecision: "estimated",
        schemaVersion: 2,
      });
      expect(transcript.tokens.slice(0, 4)).toMatchObject([
        { text: "Look", startMs: 11_500, endMs: 11_840, endTiming: "derived" },
        {
          text: "closely",
          startMs: 11_840,
          endMs: 12_030,
          endTiming: "derived",
        },
        { text: "now", startMs: 12_030, endMs: 12_530, endTiming: "derived" },
        {
          text: "please",
          startMs: 12_900,
          endMs: 13_100,
          endTiming: "derived",
        },
      ]);
      // The browser's fixture must remain a faithful output of this exact VTT.
      expect(transcript).toEqual(timedBrowserFixture);
      await expect(
        provider.acquire("M7lc1UVf-VE", track, scratch),
      ).resolves.toEqual(acquired);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("refuses to acquire a track the adapter did not mark available", async () => {
    const run = vi.fn<CommandRunner["run"]>();
    const provider = new YtDlpCaptionProvider({ runner: { run } });

    await expect(
      provider.acquire(
        "M7lc1UVf-VE",
        {
          id: "owner-only",
          language: "en",
          kind: "manual",
          translatable: false,
          downloadAccess: "authorization-required",
        },
        "/tmp/not-used",
      ),
    ).rejects.toThrow("not available");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("YouTubeOEmbedMetadataProvider", () => {
  it("passes cancellation to oEmbed and does not start an already aborted lookup", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal!.reason),
            { once: true },
          );
        }),
    );
    const provider = new YouTubeOEmbedMetadataProvider(fetcher);
    const result = provider.resolve("M7lc1UVf-VE", controller.signal);
    const assertion = expect(result).rejects.toThrow("cancel fixture");
    controller.abort(new Error("cancel fixture"));
    await assertion;
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    await expect(
      provider.resolve("M7lc1UVf-VE", controller.signal),
    ).rejects.toThrow("cancel fixture");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  const answer = () => Response.json({ title: "API demo" });

  it.each([
    {
      name: "a dropped connection",
      first: async () => Promise.reject(new TypeError("fetch failed")),
    },
    {
      name: "a server error",
      first: async () => new Response("", { status: 503 }),
    },
    {
      name: "a rate limit",
      first: async () => new Response("", { status: 429 }),
    },
  ])("asks YouTube once more after $name", async ({ first }) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(first)
      .mockImplementationOnce(async () => answer());
    await expect(
      new YouTubeOEmbedMetadataProvider(fetcher, undefined, 0).resolve(
        "M7lc1UVf-VE",
      ),
    ).resolves.toMatchObject({ title: "API demo" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("takes YouTube's word that a video is missing, and stops after two tries", async () => {
    const missing = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response("", { status: 404 }));
    await expect(
      new YouTubeOEmbedMetadataProvider(missing, undefined, 0).resolve(
        "M7lc1UVf-VE",
      ),
    ).rejects.toThrow("(404)");
    expect(missing).toHaveBeenCalledTimes(1);

    const down = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response("", { status: 503 }));
    await expect(
      new YouTubeOEmbedMetadataProvider(down, undefined, 0).resolve(
        "M7lc1UVf-VE",
      ),
    ).rejects.toThrow("(503)");
    expect(down).toHaveBeenCalledTimes(2);
  });

  it("normalizes the provider response behind the metadata boundary", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          title: "API demo",
          author_name: "Google Developers",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const provider = new YouTubeOEmbedMetadataProvider(fetcher);

    await expect(provider.resolve("M7lc1UVf-VE")).resolves.toEqual({
      videoId: "M7lc1UVf-VE",
      title: "API demo",
      channel: "Google Developers",
    });
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("format=json");
  });

  it("retains the terminal transport error after retrying", async () => {
    const cause = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connection reset"), {
        code: "ECONNRESET",
      }),
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockRejectedValueOnce(cause);
    const provider = new YouTubeOEmbedMetadataProvider(fetcher, undefined, 0);
    await expect(provider.resolve("M7lc1UVf-VE")).rejects.toMatchObject({
      reason: "network",
      cause,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("classifies an interrupted oEmbed response body as a network failure", async () => {
    const cause = new TypeError("terminated", {
      cause: Object.assign(new Error("socket closed"), {
        code: "UND_ERR_SOCKET",
      }),
    });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(cause);
      },
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    const provider = new YouTubeOEmbedMetadataProvider(fetcher);
    await expect(provider.resolve("M7lc1UVf-VE")).rejects.toMatchObject({
      reason: "network",
      upstreamStatus: 200,
      cause,
    });
  });

  it.each([
    ["private broken payload", "invalid-json"],
    ["null", "missing-title"],
  ])("classifies malformed oEmbed data (%s)", async (body, reason) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    const provider = new YouTubeOEmbedMetadataProvider(fetcher);
    await expect(provider.resolve("M7lc1UVf-VE")).rejects.toMatchObject({
      reason,
      upstreamStatus: 200,
    });
  });
});

describe("YouTubeDataApiDurationMetadataProvider", () => {
  const base = {
    resolve: async (videoId: string) => ({ videoId, title: "API demo" }),
  };
  const answering = (duration: string, status = 200) =>
    vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [{ id: "M7lc1UVf-VE", contentDetails: { duration } }],
        }),
        { status },
      ),
    );

  it("propagates outer cancellation through the base and duration requests", async () => {
    const controller = new AbortController();
    const metadata = { resolve: vi.fn(base.resolve) };
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal!.reason),
            { once: true },
          );
          started();
        }),
    );
    const provider = new YouTubeDataApiDurationMetadataProvider(
      metadata,
      "fixture-key",
      fetcher,
    );
    const result = provider.resolve("M7lc1UVf-VE", controller.signal);
    const assertion = expect(result).rejects.toThrow("cancel duration");
    await entered;
    expect(metadata.resolve).toHaveBeenCalledWith(
      "M7lc1UVf-VE",
      controller.signal,
    );
    controller.abort(new Error("cancel duration"));
    await assertion;
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("adds the video length, sending the key in a header", async () => {
    const fetcher = answering("PT1H2M3S");
    const provider = new YouTubeDataApiDurationMetadataProvider(
      base,
      "test-key",
      fetcher,
    );

    await expect(provider.resolve("M7lc1UVf-VE")).resolves.toEqual({
      videoId: "M7lc1UVf-VE",
      title: "API demo",
      durationMs: 3_723_000,
    });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toContain("part=contentDetails&id=M7lc1UVf-VE");
    expect(String(url)).not.toContain("test-key");
    expect(init?.headers).toMatchObject({ "x-goog-api-key": "test-key" });
  });

  it.each([
    ["a live or upcoming video", answering("P0D")],
    ["a refused request", answering("PT5S", 403)],
    ["a network failure", vi.fn<typeof fetch>().mockRejectedValue(new Error())],
  ])("leaves the length unknown for %s", async (_case, fetcher) => {
    const provider = new YouTubeDataApiDurationMetadataProvider(
      base,
      "test-key",
      fetcher,
    );

    await expect(provider.resolve("M7lc1UVf-VE")).resolves.toEqual({
      videoId: "M7lc1UVf-VE",
      title: "API demo",
    });
  });
});

const available = {
  translatable: true,
  downloadAccess: "available" as const,
};

describe("selectTranscriptSource", () => {
  it("uses deterministic manual/automatic target then original-language precedence", () => {
    const tracks = [
      {
        id: "es-manual",
        language: "es",
        kind: "manual" as const,
        ...available,
      },
      {
        id: "en-auto",
        language: "en",
        kind: "automatic" as const,
        ...available,
      },
      {
        id: "en-manual",
        language: "en-US",
        kind: "manual" as const,
        ...available,
      },
    ];

    expect(
      selectTranscriptSource(tracks, {
        targetLanguage: "en",
        sourceLanguage: "es",
        sourcePolicy: "prefer-existing",
      }),
    ).toMatchObject({
      strategy: "caption",
      track: { id: "en-manual" },
      requiresTranslation: false,
      reason: "manual-target-language",
    });
    expect(
      selectTranscriptSource(tracks.slice(0, 2), {
        targetLanguage: "en",
        sourceLanguage: "es",
        sourcePolicy: "captions-then-generate",
      }),
    ).toMatchObject({
      track: { id: "en-auto" },
      reason: "automatic-target-language",
    });
  });

  it("prefers a known original language and preserves it for translation", () => {
    const plan = selectTranscriptSource(
      [
        { id: "fr", language: "fr", kind: "manual", ...available },
        { id: "es", language: "es-MX", kind: "manual", ...available },
      ],
      {
        targetLanguage: "en",
        sourceLanguage: "es",
        sourcePolicy: "prefer-existing",
      },
    );

    expect(plan).toMatchObject({
      strategy: "caption",
      track: { id: "es", language: "es-MX" },
      sourceLanguage: "es-MX",
      requiresTranslation: true,
      reason: "manual-original-language",
    });
  });

  it.each([
    ["automatic captions", { id: "ko", kind: "automatic" as const }, "ko"],
    [
      "a reported spoken language",
      { id: "ko", kind: "manual" as const, spokenLanguage: "ko" },
      "ko",
    ],
  ])(
    "prefers the spoken language over an uploaded translation, known from %s",
    (_, spoken, expected) => {
      const plan = selectTranscriptSource(
        [
          { id: "es", language: "es", kind: "manual", ...available },
          { language: "ko", ...available, ...spoken },
        ],
        { targetLanguage: "en", sourcePolicy: "prefer-existing" },
      );
      expect(plan).toMatchObject({ track: { id: expected } });
    },
  );

  it("still prefers uploaded captions in the spoken language", () => {
    const plan = selectTranscriptSource(
      [
        { id: "ko-auto", language: "ko", kind: "automatic", ...available },
        { id: "ko-manual", language: "ko", kind: "manual", ...available },
        { id: "es", language: "es", kind: "manual", ...available },
      ],
      { targetLanguage: "en", sourcePolicy: "prefer-existing" },
    );
    expect(plan).toMatchObject({ track: { id: "ko-manual" } });
  });

  describe("with uploaded English subtitles", () => {
    const options = {
      targetLanguage: "en",
      sourcePolicy: "prefer-existing" as const,
    };
    const english = {
      id: "en",
      language: "en-GB",
      kind: "manual" as const,
      ...available,
    };
    const korean = {
      id: "ko-auto",
      language: "ko",
      kind: "automatic" as const,
      ...available,
    };

    it("keeps the spoken captions as the original, with the English beside them", () => {
      const tracks = [english, korean];
      const plan = selectTranscriptSource(tracks, options);
      expect(plan).toMatchObject({
        track: { id: "ko-auto" },
        sourceLanguage: "ko",
        requiresTranslation: false,
        reason: "automatic-original-language",
      });
      expect(captionSettlesSpokenLanguage(tracks, korean)).toBe(true);
      expect(uploadedEnglishPair(tracks, options)).toEqual({
        original: korean,
        english,
      });
    });

    it("prefers an uploaded original to the automatic one", () => {
      const uploaded = { ...korean, id: "ko", kind: "manual" as const };
      expect(uploadedEnglishPair([english, korean, uploaded], options)).toEqual(
        { original: uploaded, english },
      );
    });

    it.each([
      [
        "two spoken languages",
        [korean, { ...korean, id: "ja-auto", language: "ja" }],
      ],
      ["a different reported language", [{ ...korean, spokenLanguage: "en" }]],
      ["no captions of the speech", [{ ...english, spokenLanguage: "ko" }]],
    ])("leaves the choice to a person given %s", (_, others) => {
      const tracks = [english, ...others];
      const plan = selectTranscriptSource(tracks, options);
      expect(uploadedEnglishPair(tracks, options)).toBeUndefined();
      expect(plan).toMatchObject({ track: { language: "en-GB" } });
      expect(captionSettlesSpokenLanguage(tracks, english)).toBe(false);
    });

    it("takes a person's answer over conflicting signals", () => {
      const tracks = [english, { ...korean, spokenLanguage: "ja" }];
      expect(
        uploadedEnglishPair(tracks, { ...options, confirmedLanguage: "ko" }),
      ).toMatchObject({ original: { id: "ko-auto" } });
      expect(
        uploadedEnglishPair([english, korean], {
          ...options,
          confirmedLanguage: "en",
        }),
      ).toBeUndefined();
    });

    it("changes nothing for an English video", () => {
      const automatic = { ...korean, id: "en-auto", language: "en" };
      for (const tracks of [
        [english, automatic],
        // What YouTube's automatic captions say has always settled this.
        [
          { ...english, spokenLanguage: "ko" },
          { ...automatic, spokenLanguage: "ko" },
        ],
      ]) {
        expect(uploadedEnglishPair(tracks, options)).toBeUndefined();
        expect(selectTranscriptSource(tracks, options)).toMatchObject({
          track: { id: "en" },
          reason: "manual-target-language",
        });
        expect(captionSettlesSpokenLanguage(tracks, tracks[0]!)).toBe(true);
      }
    });

    it("does not count subtitles that cannot be downloaded", () => {
      const locked = {
        ...english,
        downloadAccess: "authorization-required" as const,
      };
      expect(uploadedEnglishPair([locked, korean], options)).toBeUndefined();
    });
  });

  it("falls back honestly when captions are absent, inaccessible, or generation is forced", () => {
    expect(
      selectTranscriptSource([], {
        targetLanguage: "en",
        sourcePolicy: "prefer-existing",
      }),
    ).toMatchObject({
      strategy: "speech-to-text",
      reason: "no-caption-tracks",
    });
    expect(
      selectTranscriptSource(
        [
          {
            id: "owner-only",
            language: "en",
            kind: "manual",
            translatable: true,
            downloadAccess: "authorization-required",
          },
        ],
        { targetLanguage: "en", sourcePolicy: "prefer-existing" },
      ),
    ).toMatchObject({
      strategy: "speech-to-text",
      reason: "no-downloadable-caption-tracks",
    });
    expect(
      selectTranscriptSource(
        [
          {
            id: "usable",
            language: "en",
            kind: "manual",
            ...available,
          },
        ],
        { targetLanguage: "en", sourcePolicy: "force-generate" },
      ),
    ).toMatchObject({
      strategy: "speech-to-text",
      reason: "forced-generation",
    });
  });

  it("resolves through the caption-discovery provider boundary", async () => {
    const discover = vi.fn(async () => [
      {
        id: "fixture-caption",
        language: "en",
        kind: "manual" as const,
        ...available,
      },
    ]);
    const resolver = new TranscriptSourceResolver({ discover });

    await expect(
      resolver.resolve("M7lc1UVf-VE", {
        targetLanguage: "en",
        sourcePolicy: "prefer-existing",
      }),
    ).resolves.toMatchObject({
      strategy: "caption",
      track: { id: "fixture-caption" },
    });
    expect(discover).toHaveBeenCalledWith("M7lc1UVf-VE", undefined);
  });

  it("acquires only the deterministic winning caption track", async () => {
    const discover = vi.fn(async () => [
      {
        id: "yt-dlp:manual:es",
        language: "es",
        kind: "manual" as const,
        ...available,
      },
      {
        id: "yt-dlp:automatic:en",
        language: "en",
        kind: "automatic" as const,
        ...available,
      },
    ]);
    const acquire = vi.fn(async (_videoId, track) => ({
      videoId: "M7lc1UVf-VE",
      track,
      path: "/private/scratch/caption.en.vtt",
      format: "vtt" as const,
      byteSize: 120,
      provider: "fixture",
    }));
    const acquirer = new TranscriptSourceAcquirer({ discover, acquire });

    await expect(
      acquirer.resolveAndAcquire(
        "M7lc1UVf-VE",
        {
          targetLanguage: "en",
          sourceLanguage: "es",
          sourcePolicy: "prefer-existing",
        },
        "/private/scratch",
      ),
    ).resolves.toMatchObject({
      plan: {
        strategy: "caption",
        track: { id: "yt-dlp:automatic:en" },
      },
      caption: { path: "/private/scratch/caption.en.vtt" },
    });
    expect(acquire).toHaveBeenCalledWith(
      "M7lc1UVf-VE",
      expect.objectContaining({ id: "yt-dlp:automatic:en" }),
      "/private/scratch",
      undefined,
    );
  });

  it("does not acquire captions when policy requires speech recognition", async () => {
    const acquire = vi.fn();
    const acquirer = new TranscriptSourceAcquirer({
      discover: vi.fn(async () => [
        {
          id: "yt-dlp:manual:en",
          language: "en",
          kind: "manual" as const,
          ...available,
        },
      ]),
      acquire,
    });

    await expect(
      acquirer.resolveAndAcquire(
        "M7lc1UVf-VE",
        { targetLanguage: "en", sourcePolicy: "force-generate" },
        "/private/scratch",
      ),
    ).resolves.toMatchObject({
      plan: { strategy: "speech-to-text", reason: "forced-generation" },
    });
    expect(acquire).not.toHaveBeenCalled();
  });
});

describe("release video details", () => {
  const id = "M7lc1UVf-VE";
  const other = "abcdefghijk";
  const now = new Date("2026-12-26T00:00:00Z");
  const item = {
    id,
    snippet: { title: "A &amp; B <text>", publishedAt: "2026-11-01T00:00:00Z" },
    status: { privacyStatus: "public", uploadStatus: "processed" },
  };

  it("uses a fixed HTTPS details endpoint, key header, exact IDs and authoritative dates", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ items: [item] }),
    );
    const provider = new YouTubeReleaseVideoProvider(
      "fake-key",
      fetcher,
      () => now,
    );
    const found = await provider.resolveMany([id, other, id]);
    expect(found.get(id)).toEqual({
      videoId: id,
      title: "A & B <text>",
      publishedAt: "2026-11-01T00:00:00.000Z",
      metadataFetchedAt: now.toISOString(),
    });
    expect(found.has(other)).toBe(false);
    const [url, options] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://www.googleapis.com/youtube/v3/videos?part=snippet%2Cstatus&id=M7lc1UVf-VE%2Cabcdefghijk",
    );
    expect(options).toMatchObject({
      redirect: "error",
      headers: { "x-goog-api-key": "fake-key" },
    });
    await expect(
      provider.resolveMany(["https://example.com"]),
    ).rejects.toBeInstanceOf(InvalidYouTubeUrlError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("distinguishes missing/private from outage, mismatched and malformed responses", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const provider = new YouTubeReleaseVideoProvider("fake-key", fetcher);
    fetcher.mockResolvedValueOnce(Response.json({ items: [] }));
    expect((await provider.resolveMany([id])).size).toBe(0);
    fetcher.mockResolvedValueOnce(
      Response.json({ items: [{ id, status: { privacyStatus: "private" } }] }),
    );
    expect((await provider.resolveMany([id])).size).toBe(0);
    for (const payload of [
      { items: [{ ...item, id: other }] },
      { items: [{ ...item, snippet: { title: "A", publishedAt: "bad" } }] },
      { items: [null] },
      { items: [item, item] },
      {},
    ]) {
      fetcher.mockResolvedValueOnce(Response.json(payload));
      await expect(provider.resolveMany([id])).rejects.toThrow(
        "temporarily unavailable",
      );
    }
    fetcher.mockResolvedValueOnce(new Response("fake-key", { status: 503 }));
    await expect(provider.resolveMany([id])).rejects.toThrow(
      "temporarily unavailable",
    );
    const abort = new AbortController();
    abort.abort();
    await expect(
      provider.resolveMany([id], abort.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects malformed pasted URLs without treating them as keywords", () => {
    for (const value of [
      "https://example.com/watch?v=M7lc1UVf-VE",
      "https://user:pass@youtu.be/M7lc1UVf-VE",
      "ftp://youtu.be/M7lc1UVf-VE",
      "https://youtu.be:444/M7lc1UVf-VE",
    ]) {
      expect(looksLikeReleaseLink(value)).toBe(true);
      expect(() => normalizeReleaseYouTubeLink(value)).toThrow(
        InvalidYouTubeUrlError,
      );
    }
    expect(normalizeReleaseYouTubeLink("youtu.be/M7lc1UVf-VE").videoId).toBe(
      id,
    );
    expect(
      normalizeReleaseYouTubeLink("youtube.com/shorts/M7lc1UVf-VE").videoId,
    ).toBe(id);
    for (const words of [
      "a documentary film",
      "immigration",
      "Oppenheimer",
      "real-estate",
      "McCarthyism",
      "Dr.No",
      "Re:Zero",
    ])
      expect(looksLikeReleaseLink(words), words).toBe(false);
    for (const link of [id, "youtu.be/immigration", "www.youtube.com"])
      expect(looksLikeReleaseLink(link), link).toBe(true);
  });

  it("release search does not impose Research embedding filters", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        items: [{ id: { videoId: id }, snippet: item.snippet }],
      }),
    );
    const provider = new YouTubeDataApiSearchProvider("fake-key", fetcher);
    const page = await provider.search({
      query: "fixture title",
      pageSize: 12,
      releaseSearch: true,
    });
    expect(page.candidates).toMatchObject([
      { title: "A & B <text>", publishedAt: "2026-11-01T00:00:00.000Z" },
    ]);
    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.has("videoEmbeddable")).toBe(false);
    expect(url.searchParams.has("videoSyndicated")).toBe(false);
    // One search, then one lookup for the lengths the approved list shows.
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetcher.mock.calls[1]![0])).pathname).toMatch(
      /\/videos$/,
    );
  });
});
