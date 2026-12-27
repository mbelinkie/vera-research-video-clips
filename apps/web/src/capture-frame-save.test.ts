import { describe, expect, it, vi } from "vitest";
import { deriveTranscriptSelection } from "@research-video/transcript";
import type {
  NormalizedTranscript,
  LibraryItem,
  PublishedClipEvidenceTracks,
} from "@research-video/contracts";
import {
  CaptureSaveSession,
  captureLoggingTracks,
  captureSaveCommand,
  type CaptureSaveInput,
} from "./capture-frame-save.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CaptureFrameTools,
  captureRecoveryMetadataVisible,
} from "./capture-frame-tools.tsx";
import {
  validatedExpiryDraft,
  draftFromSelection,
} from "./youtube-source-view.tsx";
import type { ResearchRequest } from "./research-library-data.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";
const trackId = "44444444-4444-4444-8444-444444444444";
const segmentId = "55555555-5555-4555-8555-555555555555";
const itemId = "66666666-6666-4666-8666-666666666666";
const otherId = "77777777-7777-4777-8777-777777777777";
const timestamp = "2026-01-01T00:00:00.000Z";
const videoId = "Rf7pT2vNc8E";
const url = "https://www.youtube.com/watch?v=" + videoId;
const transcript: NormalizedTranscript = {
  track: {
    id: trackId,
    videoId,
    language: "en",
    kind: "english",
    source: "fixture",
    provider: "fixture",
    timingPrecision: "cue",
    schemaVersion: 1,
    contentSha256: "0".repeat(64),
    version: 1,
  },
  segments: [
    {
      id: segmentId,
      trackId,
      ordinal: 0,
      startMs: 1000,
      endMs: 2000,
      text: "Real fixture words",
    },
  ],
  tokens: [],
};
const selection = deriveTranscriptSelection({
  transcript,
  anchor: { segmentId },
  focus: { segmentId },
});
const input: CaptureSaveInput = {
  projectId,
  sourceId,
  userId,
  canWrite: true,
  providerMediaId: videoId,
  details: { sourceId, url, title: "Fixture video" },
  transcript,
  marks: { inMs: 1000, outMs: 2000 },
  durationMs: 5000,
  inText: "1",
  outText: "2",
  selection,
  speech: undefined,
  attach: false,
  attestation: undefined,
  description: "Context",
  topics: " trees, , streets\nheat ",
};
const item: LibraryItem = {
  id: itemId,
  projectId,
  sourceId,
  createdBy: userId,
  version: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
  kind: "clip",
  content: { startMs: 1000, endMs: 2000, text: "Real fixture words" },
  notes: "Context",
  topics: ["trees", "streets", "heat"],
};
describe("expiry recovery uses the current save preview", () => {
  const published: PublishedClipEvidenceTracks = {
    transcriptVersionId: trackId,
    preferredLanguage: "en",
    english: transcript,
    original: transcript,
  };
  it("keeps metadata visible until a fresh selection, and hides it after discard", () => {
    expect(captureRecoveryMetadataVisible(false, true)).toBe(true);
    expect(captureRecoveryMetadataVisible(true, false)).toBe(true);
    expect(captureRecoveryMetadataVisible(false, false)).toBe(false);
  });
  it("renders recovered text with no selected range, log, copy or preview action", () => {
    const markup = renderToStaticMarkup(
      createElement(CaptureFrameTools, {
        data: {
          marks: {},
          durationMs: input.durationMs,
          compact: false,
          inText: "",
          outText: "",
          previewing: false,
        },
        actions: {
          clear: vi.fn(),
          change: vi.fn(),
          commit: vi.fn(),
          nudge: vi.fn(),
          preview: vi.fn(),
        },
        input: {
          ...input,
          marks: {},
          inText: "",
          outText: "",
          selection: undefined,
        },
        context: {
          request: vi.fn(),
          canWrite: true,
          userId,
          providerMediaId: videoId,
          actor: undefined,
          onSaved: vi.fn(),
          onPublicationStale: vi.fn(),
        },
        projectName: "Fixture project",
        onLock: vi.fn(),
        initialMetadata: {
          description: "Recovered note",
          topics: "original topics",
        },
        requiresSelection: true,
      }),
    );
    expect(markup).toContain("Recovered note");
    expect(markup).toContain("original topics");
    expect(markup).toContain("Discard recovered text");
    expect(markup).toContain("select the passage again");
    expect(markup).not.toContain("Log clip");
    expect(markup).not.toContain("Copy with citation");
    expect(markup).not.toContain("▶ Preview");
    expect(markup).not.toContain("Speech status");
    expect(markup).not.toContain("Real fixture words");
  });
  it("restores canonical selection only with the current verified publication", () => {
    expect(validatedExpiryDraft(selection, { ...input, published })).toEqual(
      draftFromSelection(selection),
    );
  });
  it("withholds malformed, stale, unauthorized or beyond-duration evidence", () => {
    expect(
      validatedExpiryDraft(undefined, { ...input, published }),
    ).toBeUndefined();
    for (const candidate of [
      { ...selection, text: "wrong words" },
      { ...selection, transcriptVersion: 2 },
      { ...selection, transcriptEndMs: 3000 },
    ])
      expect(
        validatedExpiryDraft(candidate, { ...input, published }),
      ).toBeUndefined();
    expect(
      validatedExpiryDraft(selection, {
        ...input,
        published,
        durationMs: 1500,
      }),
    ).toBeUndefined();
    expect(
      validatedExpiryDraft(selection, { ...input, published, canWrite: false }),
    ).toBeUndefined();
  });
});
function response(value: unknown = item, status = 201) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("capture log command", () => {
  it("uses the exact canonical range, evidence, source and Topics", () => {
    const command = captureSaveCommand(input, "capture:test");
    expect(command).toMatchObject({
      kind: "clip",
      sourceId,
      clip: {
        idempotencyKey: "capture:test",
        video: {
          youtubeVideoId: videoId,
          canonicalUrl: url,
          title: "Fixture video",
        },
        selection,
        languageEvidence: {
          native: { trackId, text: "Real fixture words" },
          english: { trackId, text: "Real fixture words" },
        },
        notes: "Context",
        tags: ["trees", "streets", "heat"],
      },
    });
  });
  it("pins translated and preferred publications, including attached manual ranges", () => {
    const original: NormalizedTranscript = {
      ...transcript,
      track: {
        ...transcript.track,
        id: otherId,
        kind: "original",
        language: "ro",
      },
      segments: transcript.segments.map((segment) => ({
        ...segment,
        trackId: otherId,
        text: "Cuvinte reale",
      })),
    };
    const english: NormalizedTranscript = {
      ...transcript,
      track: { ...transcript.track, sourceTrackId: otherId },
    };
    const published: PublishedClipEvidenceTracks = {
      transcriptVersionId: itemId,
      preferredLanguage: "en",
      original,
      english,
    };
    const translated = { ...input, transcript: english, published };
    const command = captureSaveCommand(translated, "capture:test");
    expect(
      captureSaveCommand(
        {
          ...translated,
          desktopPreferredEvidence: { state: "required", language: "en" },
        },
        "capture:test",
      ),
    ).toEqual(command);
    const nativeSelection = deriveTranscriptSelection({
      transcript: original,
      anchor: { segmentId },
      focus: { segmentId },
    });
    expect(
      captureSaveCommand(
        {
          ...translated,
          transcript: original,
          selection: nativeSelection,
          published: { ...published, preferredLanguage: "ro" },
          desktopPreferredEvidence: { state: "required", language: "ro" },
        },
        "capture:test",
      ).clip.selection,
    ).toMatchObject({ trackId: otherId });

    const nativePreference = { ...published, preferredLanguage: "ro" };
    const fromEnglish = captureSaveCommand(
      { ...translated, transcript: original, published: nativePreference },
      "capture:test",
    );
    const fromOriginal = captureSaveCommand(
      {
        ...translated,
        transcript: original,
        published: nativePreference,
        selection: nativeSelection,
      },
      "capture:test",
    );
    expect(fromEnglish.clip.selection).toMatchObject({
      trackId: english.track.id,
      transcriptStartMs: selection.transcriptStartMs,
      transcriptEndMs: selection.transcriptEndMs,
    });
    expect(fromOriginal.clip.languageEvidence).toEqual(
      fromEnglish.clip.languageEvidence,
    );
    expect(fromEnglish.clip.languageEvidence).toEqual(
      command.clip.languageEvidence,
    );
    expect(() =>
      captureSaveCommand(
        {
          ...translated,
          transcript: original,
          published: nativePreference,
          selection: {
            ...selection,
            transcriptVersion: selection.transcriptVersion + 1,
          },
        },
        "capture:test",
      ),
    ).toThrow("The transcript selection changed");
    expect(command).toMatchObject({
      publication: { transcriptVersionId: itemId },
      clip: {
        video: { sourceLanguage: "ro" },
        languageEvidence: {
          native: { trackId: otherId, text: "Cuvinte reale" },
          english: { trackId, text: "Real fixture words" },
        },
      },
    });
    expect(
      captureSaveCommand(
        { ...translated, selection: undefined, speech: "speech", attach: true },
        "capture:test",
      ),
    ).toMatchObject({
      publication: { transcriptVersionId: itemId },
      clip: {
        selection: {
          selectionType: "player_time_range",
          transcriptAttachment: { trackId },
        },
        languageEvidence: command.clip.languageEvidence,
      },
    });
    const preferred: NormalizedTranscript = {
      ...transcript,
      track: {
        ...transcript.track,
        id: sourceId,
        kind: "translation",
        language: "es",
        sourceTrackId: otherId,
      },
      segments: transcript.segments.map((segment) => ({
        ...segment,
        trackId: sourceId,
        text: "Palabras reales",
      })),
    };
    const preferredSelection = deriveTranscriptSelection({
      transcript: preferred,
      anchor: { segmentId },
      focus: { segmentId },
    });
    const preferredPublication = {
      ...published,
      preferredLanguage: "es-MX",
      preferred,
      preferredTranslationVersionId: projectId,
    };
    expect(
      captureSaveCommand(
        {
          ...translated,
          transcript: preferred,
          selection: preferredSelection,
          published: preferredPublication,
          desktopPreferredEvidence: { state: "required", language: "es" },
        },
        "capture:test",
      ),
    ).toMatchObject({
      publication: {
        transcriptVersionId: itemId,
        preferredTranslationVersionId: projectId,
      },
      clip: {
        selection: { trackId: sourceId },
        languageEvidence: {
          preferred: { trackId: sourceId, text: "Palabras reales" },
        },
      },
    });
    expect(() =>
      captureSaveCommand(
        { ...translated, published: { ...published, preferredLanguage: "es" } },
        "capture:test",
      ),
    ).toThrow();
    expect(() =>
      captureSaveCommand(
        {
          ...translated,
          published: {
            ...published,
            original: { ...original, track: { ...original.track, version: 2 } },
          },
        },
        "capture:test",
      ),
    ).toThrow();
    expect(() =>
      captureSaveCommand(
        {
          ...translated,
          transcript: {
            ...english,
            track: { ...english.track, contentSha256: "1".repeat(64) },
          },
        },
        "capture:test",
      ),
    ).toThrow();
  });
  it("refuses changed or translated evidence, cross-source data and invalid fields", () => {
    for (const override of [
      { selection: { ...selection, transcriptVersion: 2 } },
      { selection: { ...selection, text: "wrong" } },
      {
        transcript: {
          ...transcript,
          track: { ...transcript.track, sourceTrackId: otherId },
        },
      },
      { providerMediaId: "abcdefghijk" },
      { details: { ...input.details!, sourceId: otherId } },
      { outText: "1" },
      { durationMs: 1500 },
      { marks: { inMs: 2000, outMs: 1000 } },
    ])
      expect(() =>
        captureSaveCommand({ ...input, ...override }, "capture:test"),
      ).toThrow();
  });
  it.each(["no_speech", "transcript_unavailable"] as const)(
    "asks in plain words for the missing %s description",
    (speech) => {
      const manual = {
        ...input,
        selection: undefined,
        speech,
        attestation: {
          schemaVersion: 1 as const,
          actor: { id: userId, handle: "mira", displayName: "Mira" },
          attestedAt: timestamp,
        },
      };
      expect(() =>
        captureSaveCommand({ ...manual, description: " " }, "capture:test"),
      ).toThrow(/^Add a description of what’s on screen in this range\.$/u);
      expect(
        captureSaveCommand(manual, "capture:test").clip.selection,
      ).toMatchObject({ speechStatus: speech });
    },
  );
  it("never shows a clip rule's raw code", () => {
    let message = "";
    try {
      captureSaveCommand({ ...input, topics: "t".repeat(500) }, "capture:test");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toMatch(/[[{]|"code"/u);
  });
  it("does not infer speech and requires real overlap or explicit context", () => {
    const manual = { ...input, selection: undefined, description: "" };
    expect(() => captureSaveCommand(manual, "capture:test")).toThrow(
      /speech status/,
    );
    expect(() =>
      captureSaveCommand({ ...manual, speech: "speech" }, "capture:test"),
    ).toThrow(/context|describe/);
    const command = captureSaveCommand(
      { ...manual, speech: "speech", attach: true },
      "capture:test",
    );
    expect(command.clip.selection).toMatchObject({
      selectionType: "player_time_range",
      origin: "manual_player",
      speechStatus: "speech",
      transcriptAttachment: { trackId, text: "Real fixture words" },
    });
    expect(command.clip.languageEvidence).toBeDefined();
    // A source can have no English publication at all. Attaching evidence
    // must not silently become an unattached manual clip.
    expect(() =>
      captureSaveCommand(
        {
          ...manual,
          transcript: undefined,
          published: undefined,
          speech: "speech",
          attach: true,
        },
        "capture:test",
      ),
    ).toThrow(
      /Verified native and required preferred-language transcript evidence is unavailable/,
    );
    expect(() =>
      captureSaveCommand(
        {
          ...manual,
          speech: "speech",
          attach: true,
          marks: { inMs: 3000, outMs: 4000 },
          inText: "3",
          outText: "4",
        },
        "capture:test",
      ),
    ).toThrow(/overlaps/);
    expect(() =>
      captureSaveCommand(
        { ...manual, speech: "transcript_unavailable" },
        "capture:test",
      ),
    ).toThrow(/description|comment/);
    const unavailable = captureSaveCommand(
      { ...manual, speech: "transcript_unavailable", description: "A diagram" },
      "capture:test",
    );
    expect(unavailable.clip.languageEvidence).toBeUndefined();
    const attestation = {
      schemaVersion: 1 as const,
      actor: { id: userId, handle: "fixture", displayName: "Fixture Member" },
      attestedAt: timestamp,
    };
    expect(() =>
      captureSaveCommand(
        { ...manual, speech: "no_speech", description: "A diagram" },
        "capture:test",
      ),
    ).toThrow(/attest/);
    expect(
      captureSaveCommand(
        {
          ...manual,
          speech: "no_speech",
          description: "A diagram",
          attestation,
        },
        "capture:test",
      ).clip.selection,
    ).toMatchObject({
      speechStatus: "no_speech",
      noSpeechAttestation: attestation,
    });
  });
});

describe("desktop preferred evidence policy", () => {
  it("refuses every otherwise valid manual range before key or request when preferred evidence is missing", async () => {
    const original: NormalizedTranscript = {
      ...transcript,
      track: {
        ...transcript.track,
        id: otherId,
        kind: "original",
        language: "ro",
      },
      segments: transcript.segments.map((segment) => ({
        ...segment,
        trackId: otherId,
      })),
    };
    const english: NormalizedTranscript = {
      ...transcript,
      track: { ...transcript.track, sourceTrackId: otherId },
    };
    const published: PublishedClipEvidenceTracks = {
      transcriptVersionId: itemId,
      preferredLanguage: "es",
      original,
      english,
    };
    const request = vi.fn<ResearchRequest>(async () => response());
    const key = vi.fn(() => "capture:1");
    const session = new CaptureSaveSession(key);
    for (const speech of [
      "speech",
      "no_speech",
      "transcript_unavailable",
    ] as const) {
      const manual = {
        ...input,
        transcript: english,
        published,
        selection: undefined,
        speech,
        attestation: {
          schemaVersion: 1 as const,
          actor: {
            id: userId,
            handle: "fixture",
            displayName: "Fixture Member",
          },
          attestedAt: timestamp,
        },
      };
      expect(
        captureSaveCommand(manual, "capture:hosted").clip.selection,
      ).toMatchObject({ speechStatus: speech });
      const desktop = {
        ...manual,
        desktopPreferredEvidence: {
          state: "required" as const,
          language: "es",
        },
      };
      expect(await session.save(desktop, request)).toMatchObject({
        state: "refused",
        message: expect.stringContaining("preferred-language"),
      });
    }
    for (const policy of [
      { state: "checking" } as const,
      { state: "required", language: "es" } as const,
    ]) {
      expect(
        await session.save(
          {
            ...input,
            selection: undefined,
            speech: "speech",
            desktopPreferredEvidence: policy,
          },
          request,
        ),
      ).toMatchObject({ state: "refused" });
    }
    expect(key).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    const ready = { ...published, preferredLanguage: "en" };
    expect(
      captureSaveCommand(
        {
          ...input,
          transcript: english,
          published: ready,
          desktopPreferredEvidence: { state: "required", language: "en" },
        },
        "capture:ready",
      ).publication,
    ).toEqual({ transcriptVersionId: itemId });
    expect(() =>
      captureSaveCommand(
        {
          ...input,
          transcript: english,
          published: ready,
          desktopPreferredEvidence: { state: "required", language: "es" },
        },
        "capture:wrong",
      ),
    ).toThrow("preferred-language");
  });
});

describe("the track clips are logged from", () => {
  const original: NormalizedTranscript = {
    ...transcript,
    track: {
      ...transcript.track,
      id: otherId,
      kind: "original",
      language: "ko",
    },
  };
  const english: NormalizedTranscript = {
    ...transcript,
    track: { ...transcript.track, sourceTrackId: otherId },
  };
  const read = (preferredLanguage: string, language = preferredLanguage) =>
    captureLoggingTracks(
      { transcriptVersionId: itemId, preferredLanguage, original, english },
      { state: "required", language },
      videoId,
    );

  it("is the one in the preferred language, and none when that is missing", () => {
    expect(read("ko").tracks?.display).toBe(original);
    expect(read("en").tracks?.display).toBe(english);
    for (const refused of [read("es"), read("ko", "en")])
      expect(refused).toEqual({
        refusal: expect.stringContaining("preferred-language transcript"),
      });
  });
});

describe("capture save session", () => {
  it("makes no write for viewers, invalid selections, or missing evidence", async () => {
    const request = vi.fn<ResearchRequest>();
    const session = new CaptureSaveSession(() => "capture:1");
    for (const override of [
      { canWrite: false },
      { outText: "" },
      { transcript: undefined },
      { userId: undefined },
    ])
      expect(
        await session.save({ ...input, ...override }, request),
      ).toMatchObject({ state: "refused" });
    expect(request).not.toHaveBeenCalled();
  });
  it("returns the actual scoped item receipt and suppresses duplicate submissions", async () => {
    let finish!: (value: Response) => void;
    const request = vi.fn<ResearchRequest>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const session = new CaptureSaveSession(() => "capture:1");
    const pending = session.save(input, request);
    expect(await session.save(input, request)).toEqual({ state: "ignored" });
    finish(response());
    expect(await pending).toEqual({ state: "saved", item });
    expect(await session.save(input, request)).toEqual({ state: "ignored" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(
      "/api/projects/" + projectId + "/items",
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(
      captureSaveCommand(input, "capture:1"),
    );
  });
  it("accepts a clip that was tightened to its words as it was saved", async () => {
    const tightened = {
      ...item,
      content: { ...item.content, startMs: 1200, endMs: 1700 },
    };
    const words = (timed: boolean): CaptureSaveInput => {
      const track: NormalizedTranscript = {
        ...transcript,
        track: {
          ...transcript.track,
          timingPrecision: timed ? "word" : "cue",
        },
        tokens: ["Real", "fixture", "words"].map((text, ordinal) => ({
          id: `00000000-0000-4000-8000-00000000090${ordinal}`,
          segmentId,
          ordinal,
          text,
          ...(timed
            ? { startMs: 1000 + ordinal * 300, endMs: 1400 + ordinal * 300 }
            : {}),
        })),
      };
      const [first, last] = [track.tokens[0]!, track.tokens[2]!];
      return {
        ...input,
        transcript: track,
        selection: deriveTranscriptSelection({
          transcript: track,
          anchor: { segmentId, tokenId: first.id },
          focus: { segmentId, tokenId: last.id },
        }),
      };
    };
    const save = (draft: typeof input) =>
      new CaptureSaveSession(() => "capture:1").save(draft, async () =>
        response(tightened),
      );
    expect(await save(words(false))).toEqual({
      state: "saved",
      item: tightened,
    });
    // Exact word times are never changed, so that answer is another clip's.
    expect(await save(words(true))).toMatchObject({ state: "refused" });
    // Nor is a whole caption ever tightened.
    expect(await save(input)).toMatchObject({ state: "refused" });
  });
  it("retries an uncertain outcome with identical payload and key, refusing a changed draft", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(response());
    const session = new CaptureSaveSession(() => "capture:1");
    expect(await session.save(input, request)).toMatchObject({
      state: "refused",
    });
    expect(session.locked).toBe(true);
    expect(
      await session.save({ ...input, topics: "changed" }, request),
    ).toMatchObject({
      state: "refused",
      message: expect.stringMatching(/previous save/),
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await session.save(input, request)).toEqual({
      state: "saved",
      item,
    });
    expect(request.mock.calls[0]?.[1]?.body).toEqual(
      request.mock.calls[1]?.[1]?.body,
    );
    expect(session.locked).toBe(false);
  });
  it("allows correction after a definitive refusal and never confirms mismatched receipts", async () => {
    const keys = vi
      .fn()
      .mockReturnValueOnce("capture:1")
      .mockReturnValueOnce("capture:2");
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response({ ...item, sourceId: otherId }));
    const session = new CaptureSaveSession(keys);
    expect(await session.save(input, request)).toMatchObject({
      state: "refused",
    });
    expect(session.locked).toBe(false);
    expect(
      await session.save({ ...input, topics: "corrected" }, request),
    ).toMatchObject({ state: "refused" });
    expect(session.locked).toBe(true);
    expect(
      JSON.parse(String(request.mock.calls[1]?.[1]?.body)).clip.idempotencyKey,
    ).toBe("capture:2");
  });
  it("unlocks and requests reload after an authoritative stale publication refusal", async () => {
    const published: PublishedClipEvidenceTracks = {
      transcriptVersionId: itemId,
      preferredLanguage: "en",
      original: transcript,
      english: transcript,
    };
    const message =
      "Published clip evidence changed or is unavailable. Reload the transcript and reselect before logging.";
    const session = new CaptureSaveSession(() => "capture:stale");
    const request = vi.fn<ResearchRequest>(async () =>
      Response.json(
        { error: { code: "conflict", message, retryable: false } },
        { status: 409 },
      ),
    );
    expect(await session.save({ ...input, published }, request)).toEqual({
      state: "refused",
      message,
      stalePublication: true,
    });
    expect(session.locked).toBe(false);
  });
  it("ignores a late response when the source scope closes, even if the fake request ignores abort", async () => {
    let finish!: (value: Response) => void;
    const request = vi.fn<ResearchRequest>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const session = new CaptureSaveSession(() => "capture:1");
    const pending = session.save(input, request);
    session.close();
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    finish(response());
    expect(await pending).toEqual({ state: "ignored" });
    expect(await session.save(input, request)).toEqual({ state: "ignored" });
  });
});
