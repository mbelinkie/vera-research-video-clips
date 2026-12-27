import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";

import {
  ClipCandidateSchema,
  ClipRangeRevisionListSchema,
  type ClipCandidate,
} from "@research-video/contracts";
import {
  FfmpegVideoRangeRenderer,
  FfprobeVideoInspector,
  hashMediaFile,
  readAlignmentWave,
  SpawnMediaCommandRunner,
  type MediaInspector,
} from "@research-video/media";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createMediaTempDirectory } from "../../../tests/fixtures/media-temp-directory.ts";
import wordFixture from "../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import bilingualFixture from "../../../tests/fixtures/transcripts/spanish-bilingual.json" with { type: "json" };

import { verifyCutAudioStartOffset } from "./clip-cut-clock.ts";
import { createLocalAgent } from "./app.ts";
import {
  clipCutPackageName,
  cutLoggedClips,
  locatePinnedClipCut,
  locateVerifiedClipCut,
  type ClipCutterDependencies,
  type CutLoggedClipsRequest,
} from "./clip-cutter.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755e301";
const baseTranscript = normalizeTranscriptFixture(wordFixture);
const originalSpanish = normalizeTranscriptFixture(bilingualFixture.original);
const englishSpanish = normalizeTranscriptFixture(bilingualFixture.english);

function makeClip(
  id = randomUUID(),
  videoId = "M7lc1UVf-VE",
  language = "en",
): ClipCandidate {
  const spanish = language !== "en";
  const transcript = spanish ? originalSpanish : baseTranscript;
  return ClipCandidateSchema.parse({
    id,
    projectId,
    catalogVideoId: randomUUID(),
    video: {
      youtubeVideoId: videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      title: "Authorized sample",
      sourceLanguage: language,
    },
    selection: {
      trackId: transcript.track.id,
      transcriptVersion: 1,
      firstSegmentId: transcript.segments[0]!.id,
      lastSegmentId: transcript.segments.at(-1)!.id,
      transcriptStartMs: 500,
      transcriptEndMs: 2_500,
      exportStartMs: 0,
      exportEndMs: 3_400,
      text: "authorized clip",
      timingPrecision: "word",
    },
    englishText: "authorized clip",
    notes: "",
    tags: [],
    researchStatus: "candidate",
    exportStatus: "not_requested",
    createdBy: randomUUID(),
    version: 1,
    createdAt: "2026-11-11T12:00:00.000Z",
    updatedAt: "2026-11-11T12:00:00.000Z",
  });
}

const tempRoots: string[] = [];
afterEach(async () => {
  for (const path of tempRoots.splice(0))
    await rm(path, { recursive: true, force: true });
});

async function fakeCutter(clips: ClipCandidate[]) {
  const root = await createMediaTempDirectory("logged-cut-");
  tempRoots.push(root);
  const exportDirectory = join(root, "exports");
  const sources: string[] = [];
  const catalog = {
    getAuthorizedClip: vi.fn(async ({ clipId }: { clipId: string }) => {
      const clip = clips.find((candidate) => candidate.id === clipId);
      if (!clip) throw new Error("Not authorized to read the clip.");
      return clip;
    }),
    isRightsBasisConfirmed: vi.fn(async () => true),
  };
  const transcripts = {
    getVerifiedTracks: vi.fn(async ({ clip }: { clip: ClipCandidate }) => {
      const isForeign = clip.video.sourceLanguage === "es";
      return {
        english: {
          ...(isForeign ? englishSpanish : baseTranscript),
          track: {
            ...(isForeign ? englishSpanish.track : baseTranscript.track),
            videoId: clip.video.youtubeVideoId,
          },
        },
        ...(isForeign
          ? {
              original: {
                ...originalSpanish,
                track: {
                  ...originalSpanish.track,
                  videoId: clip.video.youtubeVideoId,
                },
              },
            }
          : {}),
        transcriptVersionId: "019fbb95-cd76-7920-93fa-e23ba755e399",
      };
    }),
  };
  const acquirer = {
    acquireAuthorizedVideo: vi.fn(
      async ({
        videoId,
        scratchDirectory,
      }: {
        videoId: string;
        scratchDirectory: string;
      }) => {
        sources.push(scratchDirectory);
        const scratchPath = join(scratchDirectory, `video-${videoId}.mp4`);
        await writeFile(scratchPath, "sample media");
        return {
          videoId,
          scratchPath,
          format: "mp4" as const,
          byteSize: 12,
          contentSha256: await hashMediaFile(scratchPath),
        };
      },
    ),
  };
  const renderer = {
    render: vi.fn(async ({ outputPath }: { outputPath: string }) => {
      await writeFile(outputPath, "rendered fixture");
    }),
  };
  const inspector = {
    inspect: vi.fn<MediaInspector["inspect"]>(async (path) => {
      const durationMs = path.includes(".stage-") ? 3_400 : 10_000;
      return {
        durationMs,
        videoCodec: "h264",
        audioCodec: "aac",
        videoDurationMs: durationMs,
        audioDurationMs: durationMs,
        videoStartMs: 0,
        audioStartMs: 0,
      };
    }),
  };
  const deps: ClipCutterDependencies = {
    catalog,
    transcripts,
    acquirer,
    renderer,
    inspector,
    exportDirectory,
  };
  const request: CutLoggedClipsRequest = {
    projectId,
    clipIds: clips.map((clip) => clip.id),
    authorization: "Bearer private-fixture",
    authorizationConfirmed: true,
  };
  return {
    root,
    exportDirectory,
    sources,
    deps,
    request,
    catalog,
    transcripts,
    acquirer,
    renderer,
    inspector,
  };
}

describe("foreground logged clip cutter", () => {
  it("cuts nothing new until the project's rights basis is confirmed", async () => {
    const clip = makeClip();
    const f = await fakeCutter([clip]);
    f.catalog.isRightsBasisConfirmed.mockResolvedValue(false);
    const refusal = {
      statusCode: 409,
      code: "rights_basis_required",
      message:
        "A Producer must confirm this project's rights basis before paid online work or media export.",
    };
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toMatchObject(
      refusal,
    );
    clip.exportStatus = "queued";
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toMatchObject(
      refusal,
    );
    expect(f.acquirer.acquireAuthorizedVideo).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual([]);

    clip.exportStatus = "complete";
    await expect(cutLoggedClips(f.request, f.deps)).resolves.toHaveLength(1);
  });

  it("binds a fractional, offset cut to the measured alignment audio and exact MP4", async () => {
    const clip = makeClip();
    clip.selection.exportStartMs = 400;
    const other = makeClip();
    other.selection.exportStartMs = 400;
    const f = await fakeCutter([clip, other]);
    const runner = new SpawnMediaCommandRunner();
    const sourcePath = join(f.root, "source.mp4");
    const sourceAudioOnly = join(f.root, "source-audio.m4a");
    const sourceAudio = join(f.root, "source.flac");
    const alignment = join(f.root, "alignment.wav");
    const ffmpeg = (args: string[]) =>
      runner.run(
        "ffmpeg",
        ["-nostdin", "-hide_banner", "-loglevel", "error", ...args],
        { timeoutMs: 30_000 },
      );
    await ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=64x64:r=24000/1001:d=4",
      "-itsoffset",
      "0.217125",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      "-colorspace",
      "bt709",
      "-color_range",
      "tv",
      "-x264-params",
      "colorprim=bt709:transfer=bt709:colormatrix=bt709",
      "-c:a",
      "aac",
      "-movie_timescale",
      "48000",
      "-output_ts_offset",
      "2",
      sourcePath,
    ]);
    await ffmpeg([
      "-i",
      sourcePath,
      "-map",
      "0:a:0",
      "-c:a",
      "copy",
      sourceAudioOnly,
    ]);
    await ffmpeg([
      "-n",
      "-i",
      sourceAudioOnly,
      "-map",
      "0:a:0",
      "-vn",
      "-c:a",
      "flac",
      sourceAudio,
    ]);
    await ffmpeg([
      "-n",
      "-i",
      sourceAudio,
      "-map",
      "0:a:0",
      "-vn",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      "-metadata",
      "comment=alignment worker metadata",
      alignment,
    ]);
    const { stdout } = await runner.run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=duration_ts",
      "-of",
      "default=nk=1:nw=1",
      alignment,
    ]);
    const durationSamples = Number(stdout.trim());
    expect(durationSamples).toBeGreaterThan(60_000);
    const waveform = await readAlignmentWave(alignment);
    expect(waveform.audio.durationSamples).toBe(durationSamples);
    f.transcripts.getVerifiedTracks.mockImplementation(
      async ({ clip: { id } }) => {
        const transcript = structuredClone(baseTranscript);
        transcript.track.alignment = {
          artifactId: "numbered-cut-alignment",
          fingerprint: "f".repeat(64),
          sourceContentSha256: transcript.track.contentSha256,
          audio: {
            hash:
              id === clip.id ? waveform.audio.hash : `sha256:${"0".repeat(64)}`,
            sampleRate: 16_000,
            durationSamples,
          },
        };
        return {
          english: transcript,
          transcriptVersionId: "019fbb95-cd76-7920-93fa-e23ba755e399",
        };
      },
    );
    f.acquirer.acquireAuthorizedVideo.mockImplementation(
      async ({ videoId, scratchDirectory }) => {
        const scratchPath = join(scratchDirectory, `video-${videoId}.mp4`);
        await copyFile(sourcePath, scratchPath);
        return {
          videoId,
          scratchPath,
          format: "mp4",
          byteSize: (await stat(scratchPath)).size,
          contentSha256: await hashMediaFile(scratchPath),
        };
      },
    );
    const renderer = new FfmpegVideoRangeRenderer();
    const prepare = vi.spyOn(renderer, "prepareSourceClock");
    f.deps.renderer = renderer;
    f.deps.inspector = new FfprobeVideoInspector();
    const [verified, mismatch] = await cutLoggedClips(f.request, f.deps);
    expect(prepare).toHaveBeenCalledTimes(1);
    const a = JSON.parse(await readFile(verified!.manifestPath, "utf8"));
    const b = JSON.parse(await readFile(mismatch!.manifestPath, "utf8"));
    const mediaSha256 = await hashMediaFile(verified!.mediaPath);
    expect(a.audioStartOffset).toEqual({ numerator: 9398, denominator: 48000 });
    expect(a.transcriptClock).toMatchObject({
      schemaVersion: 1,
      mediaSha256,
      alignmentAudioSha256: waveform.audio.hash,
      frameDuration: { numerator: 1001, denominator: 24000 },
      frameCount: expect.any(Number),
    });
    const { firstFrame } = a.transcriptClock;
    const { numerator, denominator } = a.audioStartOffset;
    // The first retained source frame is frame 10 at 24000/1001 fps.
    expect(
      (BigInt(firstFrame.numerator) * BigInt(denominator) +
        BigInt(numerator) * BigInt(firstFrame.denominator)) *
        24000n,
    ).toBe(10010n * BigInt(firstFrame.denominator) * BigInt(denominator));
    expect(b.transcriptClock).toBeUndefined();
    expect(b.audioStartOffset).toBeUndefined();
    const baseline = await readFile(mismatch!.mediaPath);
    const bound = await readFile(verified!.mediaPath);
    expect(bound.subarray(0, baseline.length)).toEqual(baseline);
    expect(bound.length - baseline.length).toBe(112);
    expect(bound.subarray(-52, -48).toString()).toBe("uuid");
    const { mediaSha256: _mediaDigest, ...embeddedEvidence } =
      a.transcriptClock;
    const fields = [
      ...Object.keys(embeddedEvidence),
      "denominator",
      "numerator",
    ].sort();
    expect(bound.subarray(-32)).toEqual(
      createHash("sha256")
        .update(JSON.stringify(embeddedEvidence, fields))
        .digest(),
    );
    // Match the wire format independently of the producer and verifier helpers.
    const offsetEvidence = {
      audioStartOffset: { denominator, numerator },
      clipId: clip.id,
      clipVersion: 1,
      exportEndMs: clip.selection.exportEndMs,
      exportStartMs: clip.selection.exportStartMs,
      projectId,
      transcriptClockSha256: bound.subarray(-32).toString("hex"),
    };
    expect(bound.subarray(-104, -88).toString("hex")).toBe(
      "c30e9fa558be458a9873487a4c1824c6",
    );
    expect(bound.subarray(-88, -56)).toEqual(
      createHash("sha256").update(JSON.stringify(offsetEvidence)).digest(),
    );
    expect(await f.deps.inspector.inspect(verified!.mediaPath)).toEqual(
      await f.deps.inspector.inspect(mismatch!.mediaPath),
    );

    const [pinned] = await cutLoggedClips(
      { ...f.request, clipIds: [clip.id], expectedClipVersion: 1 },
      f.deps,
    );
    expect(pinned!.folder).toBe(join(f.exportDirectory, `${clip.id}-v1`));
    const savedManifest = await readFile(pinned!.manifestPath, "utf8");
    const savedMedia = await readFile(pinned!.mediaPath);
    const record = JSON.parse(savedManifest);
    const pin = { projectId, clipId: clip.id, clipVersion: 1, mediaSha256 };
    clip.version = 2;
    const catalogReads = f.catalog.getAuthorizedClip.mock.calls.length;
    await expect(
      verifyCutAudioStartOffset(pinned!.mediaPath, record, pin),
    ).resolves.toEqual(a.audioStartOffset);
    expect(f.catalog.getAuthorizedClip).toHaveBeenCalledTimes(catalogReads);
    expect(await readFile(pinned!.manifestPath, "utf8")).toBe(savedManifest);
    expect(await readFile(pinned!.mediaPath)).toEqual(savedMedia);

    await expect(
      verifyCutAudioStartOffset(pinned!.mediaPath, record, {
        ...pin,
        clipVersion: 2,
      }),
    ).rejects.toThrow(/pinned revision/u);
    await expect(
      verifyCutAudioStartOffset(
        pinned!.mediaPath,
        { ...record, clipVersion: 2 },
        { ...pin, clipVersion: 2 },
      ),
    ).rejects.toThrow(/offset failed/u);
    await expect(
      verifyCutAudioStartOffset(
        pinned!.mediaPath,
        { ...record, audioStartOffset: { numerator: 0, denominator } },
        pin,
      ),
    ).rejects.toThrow(/offset failed/u);
    const { audioStartOffset: _offset, ...legacyRecord } = record;
    await expect(
      verifyCutAudioStartOffset(pinned!.mediaPath, legacyRecord, pin),
    ).rejects.toThrow(/offset failed/u);

    const legacyPath = join(f.root, "legacy.mp4");
    await writeFile(
      legacyPath,
      Buffer.concat([baseline, savedMedia.subarray(-56)]),
    );
    const legacyHash = await hashMediaFile(legacyPath);
    legacyRecord.transcriptClock.mediaSha256 = legacyHash;
    await expect(
      verifyCutAudioStartOffset(legacyPath, legacyRecord, {
        ...pin,
        mediaSha256: legacyHash,
      }),
    ).resolves.toBeUndefined();
    await expect(
      verifyCutAudioStartOffset(
        legacyPath,
        { ...legacyRecord, audioStartOffset: record.audioStartOffset },
        { ...pin, mediaSha256: legacyHash },
      ),
    ).rejects.toThrow(/offset failed/u);

    const tamperedPath = join(f.root, "tampered.mp4");
    const tampered = Buffer.from(savedMedia);
    tampered[tampered.length - 57] = tampered[tampered.length - 57]! ^ 1;
    await writeFile(tamperedPath, tampered);
    const tamperedHash = await hashMediaFile(tamperedPath);
    await expect(
      verifyCutAudioStartOffset(
        tamperedPath,
        {
          ...record,
          transcriptClock: {
            ...record.transcriptClock,
            mediaSha256: tamperedHash,
          },
        },
        { ...pin, mediaSha256: tamperedHash },
      ),
    ).rejects.toThrow(/offset failed/u);
  }, 45_000);

  it.each([
    { videoSeconds: 2, audioSeconds: 4, complete: false },
    { videoSeconds: 4, audioSeconds: 2, complete: false },
    { videoSeconds: 4, audioSeconds: 4, complete: true },
  ])(
    "checks each real output stream (video $videoSeconds s, audio $audioSeconds s)",
    async ({ videoSeconds, audioSeconds, complete }) => {
      const clip = makeClip();
      clip.selection.exportStartMs = 400;
      const f = await fakeCutter([clip]);
      const runner = new SpawnMediaCommandRunner();
      const inspector = new FfprobeVideoInspector();
      f.deps.inspector = inspector;
      f.deps.renderer = new FfmpegVideoRangeRenderer();
      f.acquirer.acquireAuthorizedVideo.mockImplementation(
        async ({ videoId, scratchDirectory }) => {
          const scratchPath = join(scratchDirectory, `video-${videoId}.mp4`);
          await runner.run(
            "ffmpeg",
            [
              "-hide_banner",
              "-nostdin",
              "-loglevel",
              "error",
              "-f",
              "lavfi",
              "-i",
              `color=c=blue:s=160x90:r=25:d=${videoSeconds}`,
              "-f",
              "lavfi",
              "-i",
              `sine=frequency=440:sample_rate=48000:duration=${audioSeconds}`,
              "-c:v",
              "libx264",
              "-pix_fmt",
              "yuv420p",
              "-c:a",
              "aac",
              "-n",
              scratchPath,
            ],
            { timeoutMs: 30_000 },
          );
          return {
            videoId,
            scratchPath,
            format: "mp4" as const,
            byteSize: (await stat(scratchPath)).size,
            contentSha256: await hashMediaFile(scratchPath),
          };
        },
      );
      if (!complete) {
        await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
          /verification/u,
        );
        expect(await readdir(f.exportDirectory)).toEqual([".locks"]);
      } else {
        const [result] = await cutLoggedClips(f.request, f.deps);
        expect(result!.subtitlePaths).toHaveLength(1);
        expect(await readFile(result!.subtitlePaths[0]!, "utf8")).toContain(
          "00:00:03,000",
        );
        expect(await inspector.inspect(result!.mediaPath)).toMatchObject({
          durationMs: 3000,
          videoCodec: "h264",
          audioCodec: "aac",
          videoDurationMs: 3000,
          audioDurationMs: 3000,
          videoStartMs: 0,
          audioStartMs: 0,
        });
      }
    },
    60_000,
  );

  it.each([
    {
      label: "missing video duration",
      coverage: { audioDurationMs: 3400, videoStartMs: 0, audioStartMs: 0 },
    },
    {
      label: "missing audio duration",
      coverage: { videoDurationMs: 3400, videoStartMs: 0, audioStartMs: 0 },
    },
    {
      label: "invalid video duration",
      coverage: {
        videoDurationMs: NaN,
        audioDurationMs: 3400,
        videoStartMs: 0,
        audioStartMs: 0,
      },
    },
    {
      label: "missing audio start",
      coverage: {
        videoDurationMs: 3400,
        audioDurationMs: 3400,
        videoStartMs: 0,
      },
    },
    {
      label: "late video start",
      coverage: {
        videoDurationMs: 3400,
        audioDurationMs: 3400,
        videoStartMs: 400,
        audioStartMs: 0,
      },
    },
    {
      label: "short audio",
      coverage: {
        videoDurationMs: 3400,
        audioDurationMs: 3000,
        videoStartMs: 0,
        audioStartMs: 0,
      },
    },
    {
      label: "short video",
      coverage: {
        videoDurationMs: 3000,
        audioDurationMs: 3400,
        videoStartMs: 0,
        audioStartMs: 0,
      },
    },
  ])(
    "refuses $label despite a complete container duration",
    async ({ coverage }) => {
      const f = await fakeCutter([makeClip()]);
      const inspect = f.inspector.inspect.getMockImplementation()!;
      f.inspector.inspect.mockImplementation(async (path) =>
        path.includes(".stage-")
          ? {
              durationMs: 3400,
              videoCodec: "h264",
              audioCodec: "aac",
              ...coverage,
            }
          : inspect(path),
      );
      await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
        /per-stream range coverage verification/u,
      );
      expect(await readdir(f.exportDirectory)).toEqual([".locks"]);
    },
  );

  it("accepts frame and encoder rounding while retaining subtitles", async () => {
    const f = await fakeCutter([makeClip()]);
    const inspect = f.inspector.inspect.getMockImplementation()!;
    f.inspector.inspect.mockImplementation(async (path) =>
      path.includes(".stage-")
        ? {
            durationMs: 3400,
            videoCodec: "h264",
            audioCodec: "aac",
            videoDurationMs: 3360,
            audioDurationMs: 3379,
            videoStartMs: 40,
            audioStartMs: -10,
            videoFrameDurationMs: 40,
          }
        : inspect(path),
    );
    const [result] = await cutLoggedClips(f.request, f.deps);
    expect(await readFile(result!.subtitlePaths[0]!, "utf8")).toContain(
      "00:00:03,400",
    );
  });

  it("pre-authorizes two same-video clips, fetches once, stages verified packages and deletes source", async () => {
    const a = makeClip(),
      b = makeClip();
    const f = await fakeCutter([a, b]);
    const result = await cutLoggedClips(f.request, f.deps);
    expect(f.catalog.getAuthorizedClip).toHaveBeenCalledTimes(2);
    expect(f.transcripts.getVerifiedTracks).toHaveBeenCalledTimes(2);
    expect(f.acquirer.acquireAuthorizedVideo).toHaveBeenCalledTimes(1);
    expect(f.renderer.render).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(2);
    expect((await readdir(f.exportDirectory)).sort()).toEqual(
      [".cut-digests", ".locks", a.id, b.id].sort(),
    );
    for (const item of result) {
      const manifest = JSON.parse(await readFile(item.manifestPath, "utf8"));
      expect(manifest).toMatchObject({
        clipId: item.clipId,
        sourceVideoId: a.video.youtubeVideoId,
        exportStartMs: 0,
        exportEndMs: 3400,
        outputDurationMs: 3400,
      });
      expect(manifest.artifacts).toHaveLength(2);
      expect(item.subtitlePaths).toHaveLength(1);
      expect(await readFile(item.subtitlePaths[0]!, "utf8")).toContain(
        "00:00:03,400",
      );
      expect(JSON.stringify(manifest)).not.toContain(f.root);
      expect(JSON.stringify(manifest)).not.toContain("private-fixture");
    }
    expect(await readdir(f.root)).toEqual(["exports"]);
  });

  it("uses distinct acquisitions for different authorized sources", async () => {
    const f = await fakeCutter([
      makeClip(),
      makeClip(randomUUID(), "QXR6cL7eJB8"),
    ]);
    await cutLoggedClips(f.request, f.deps);
    expect(f.acquirer.acquireAuthorizedVideo).toHaveBeenCalledTimes(2);
    expect(new Set(f.sources).size).toBe(2);
    expect(
      (await readdir(f.exportDirectory)).filter((name) =>
        name.startsWith(".scratch"),
      ),
    ).toHaveLength(0);
  });

  it("refuses missing authentication, rights and repeated IDs before any source call", async () => {
    const f = await fakeCutter([makeClip()]);
    for (const change of [
      { authorization: "" },
      { authorizationConfirmed: false },
      { clipIds: [f.request.clipIds[0]!, f.request.clipIds[0]!] },
    ]) {
      await expect(
        cutLoggedClips(
          { ...f.request, ...change } as CutLoggedClipsRequest,
          f.deps,
        ),
      ).rejects.toThrow();
    }
    expect(f.catalog.getAuthorizedClip).not.toHaveBeenCalled();
    expect(f.acquirer.acquireAuthorizedVideo).not.toHaveBeenCalled();
  });

  it("preflights all clips and refuses forged catalog IDs or wrong track version", async () => {
    const f = await fakeCutter([makeClip(), makeClip()]);
    f.catalog.getAuthorizedClip.mockImplementationOnce(async () => makeClip());
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
      /identity/u,
    );
    expect(f.acquirer.acquireAuthorizedVideo).not.toHaveBeenCalled();
    const g = await fakeCutter([makeClip(), makeClip()]);
    g.transcripts.getVerifiedTracks.mockImplementationOnce(
      async ({ clip }) => ({
        english: {
          ...baseTranscript,
          track: {
            ...baseTranscript.track,
            videoId: clip.video.youtubeVideoId,
            version: 2,
          },
        },
        transcriptVersionId: randomUUID(),
      }),
    );
    await expect(cutLoggedClips(g.request, g.deps)).rejects.toThrow(
      /track and version/u,
    );
    expect(g.acquirer.acquireAuthorizedVideo).not.toHaveBeenCalled();
  });

  it("produces independently bounded Spanish and English subtitles", async () => {
    const f = await fakeCutter([makeClip(randomUUID(), "M7lc1UVf-VE", "es")]);
    const [result] = await cutLoggedClips(f.request, f.deps);
    expect(result!.subtitlePaths.map((path) => path.split("/").at(-1))).toEqual(
      [`${f.request.clipIds[0]}.en.srt`, `${f.request.clipIds[0]}.es.srt`],
    );
    expect(await readFile(result!.subtitlePaths[0]!, "utf8")).toContain(
      "This is a short example.",
    );
    expect(await readFile(result!.subtitlePaths[1]!, "utf8")).toContain(
      "Este es un ejemplo breve.",
    );
  });

  it("rejects ranges beyond the source and invalid rendered codecs", async () => {
    const f = await fakeCutter([makeClip()]);
    f.inspector.inspect.mockImplementationOnce(async () => ({
      durationMs: 500,
      videoCodec: "h264",
      audioCodec: "aac",
    }));
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(/beyond/u);
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(
      (await readdir(f.exportDirectory)).filter((name) =>
        name.startsWith(".scratch"),
      ),
    ).toHaveLength(0);
    const g = await fakeCutter([makeClip()]);
    g.inspector.inspect.mockImplementation(async (path) =>
      path.includes(".stage-")
        ? { durationMs: 3_400, videoCodec: "hevc", audioCodec: "aac" }
        : { durationMs: 10_000, videoCodec: "h264", audioCodec: "aac" },
    );
    await expect(cutLoggedClips(g.request, g.deps)).rejects.toThrow(
      /verification/u,
    );
    expect(
      (await readdir(g.exportDirectory)).filter((name) =>
        name.startsWith(".stage-"),
      ),
    ).toHaveLength(0);
  });

  it("does not delete a shared source during sibling renders; failure removes scratch", async () => {
    const f = await fakeCutter([makeClip(), makeClip()]);
    f.renderer.render
      .mockImplementationOnce(async ({ outputPath }) => {
        expect(f.sources).toHaveLength(1);
        expect(await readdir(f.sources[0]!)).toHaveLength(1);
        await writeFile(outputPath, "good first output");
      })
      .mockImplementationOnce(async () => {
        expect(await readdir(f.sources[0]!)).toHaveLength(1);
        throw new Error("FFmpeg failed.");
      });
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
      /FFmpeg failed/u,
    );
    expect(
      (await readdir(f.exportDirectory)).filter((name) =>
        name.startsWith(".scratch"),
      ),
    ).toHaveLength(0);
    expect(
      (await readdir(f.exportDirectory)).filter((name) =>
        name.startsWith(".stage-"),
      ),
    ).toHaveLength(0);
    // Already verified/promoted sibling output is never erased by a later failure.
    expect(await readdir(f.exportDirectory)).toContain(f.request.clipIds[0]!);
  });

  it("cleanup failure is non-success even when render succeeded", async () => {
    const f = await fakeCutter([makeClip()]);
    f.deps.removeScratch = async () => {
      throw new Error("filesystem denied removal");
    };
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
      /cleanup failed/u,
    );
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    expect(
      (await readdir(f.exportDirectory)).filter((name) =>
        name.startsWith(".scratch"),
      ),
    ).toHaveLength(1);
  });

  it("refuses success when cleanup silently leaves the full source behind", async () => {
    const f = await fakeCutter([makeClip()]);
    f.deps.removeScratch = async () => {};
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
      /cleanup failed/u,
    );
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    expect(
      (await readdir(f.exportDirectory)).filter((name) =>
        name.startsWith(".scratch"),
      ),
    ).toHaveLength(1);
  });

  it("refuses a stale expected revision before reading tracks or acquiring media", async () => {
    const f = await fakeCutter([makeClip()]);
    await expect(
      cutLoggedClips({ ...f.request, expectedClipVersion: 2 }, f.deps),
    ).rejects.toThrow(/expected clip revision/u);
    expect(f.catalog.getAuthorizedClip).toHaveBeenCalledExactlyOnceWith({
      projectId,
      clipId: f.request.clipIds[0],
      authorization: f.request.authorization,
    });
    expect(f.transcripts.getVerifiedTracks).not.toHaveBeenCalled();
    expect(f.acquirer.acquireAuthorizedVideo).not.toHaveBeenCalled();
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("rejects invalid or ambiguous expected revisions at the cutter boundary", async () => {
    const f = await fakeCutter([makeClip(), makeClip()]);
    for (const expectedClipVersion of [
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        cutLoggedClips(
          {
            ...f.request,
            clipIds: [f.request.clipIds[0]!],
            expectedClipVersion,
          },
          f.deps,
        ),
      ).rejects.toThrow();
    }
    await expect(
      cutLoggedClips({ ...f.request, expectedClipVersion: 1 }, f.deps),
    ).rejects.toThrow(/exactly one clip ID/u);
    expect(f.catalog.getAuthorizedClip).not.toHaveBeenCalled();
    expect(f.acquirer.acquireAuthorizedVideo).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("renders a new revision without replacing the old equal-bounds package", async () => {
    const clip = makeClip();
    const f = await fakeCutter([clip]);
    const [old] = await cutLoggedClips(f.request, f.deps);
    const oldManifest = await readFile(old!.manifestPath, "utf8");
    const oldMedia = await readFile(old!.mediaPath);
    const oldSubtitle = await readFile(old!.subtitlePaths[0]!);
    expect(old!.folder).toBe(join(f.exportDirectory, clip.id));
    expect(JSON.parse(oldManifest).clipVersion).toBe(1);

    // The catalog revision advances, but all source/selection fields stay equal.
    clip.version = 2;
    f.renderer.render.mockImplementation(async ({ outputPath }) => {
      await writeFile(outputPath, "new revision media");
    });
    const request = { ...f.request, expectedClipVersion: 2 };
    const [current] = await cutLoggedClips(request, f.deps);
    expect(current!.folder).toBe(join(f.exportDirectory, `${clip.id}-v2`));
    const manifest = JSON.parse(await readFile(current!.manifestPath, "utf8"));
    expect(manifest).toMatchObject({
      clipId: clip.id,
      clipVersion: clip.version,
      selectionTrackId: clip.selection.trackId,
      selectionTrackVersion: clip.selection.transcriptVersion,
      exportStartMs: clip.selection.exportStartMs,
      exportEndMs: clip.selection.exportEndMs,
    });
    expect(await readFile(current!.mediaPath, "utf8")).toBe(
      "new revision media",
    );
    expect(manifest.artifacts).toContainEqual(
      expect.objectContaining({
        name: `${clip.id}.mp4`,
        sha256: await hashMediaFile(current!.mediaPath),
      }),
    );
    expect(await readFile(old!.manifestPath, "utf8")).toBe(oldManifest);
    expect(await readFile(old!.mediaPath)).toEqual(oldMedia);
    expect(await readFile(old!.subtitlePaths[0]!)).toEqual(oldSubtitle);
    await expect(cutLoggedClips(request, f.deps)).rejects.toThrow(
      /already exists/u,
    );
    expect(f.acquirer.acquireAuthorizedVideo).toHaveBeenCalledTimes(2);
    expect((await readdir(f.exportDirectory)).sort()).toEqual(
      [".cut-digests", ".locks", clip.id, `${clip.id}-v2`].sort(),
    );
    expect(await readdir(join(f.exportDirectory, ".locks"))).toEqual([]);
  });

  it("refuses overwrite before acquisition, preserving the prior package", async () => {
    const f = await fakeCutter([makeClip()]);
    const first = await cutLoggedClips(f.request, f.deps);
    const original = await readFile(first[0]!.manifestPath, "utf8");
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
      /already exists/u,
    );
    expect(f.acquirer.acquireAuthorizedVideo).toHaveBeenCalledTimes(1);
    expect(await readFile(first[0]!.manifestPath, "utf8")).toBe(original);
  });
});

describe("saved range revisions of a logged clip", () => {
  function revisedClip(clip: ClipCandidate, rangeRevision: number) {
    return ClipCandidateSchema.parse({
      ...clip,
      version: clip.version + 1,
      rangeRevision,
      selection: { ...clip.selection, exportStartMs: 100, exportEndMs: 3_500 },
    });
  }

  it("keeps the earlier verified cut on its own range and cuts the new range beside it", async () => {
    const original = makeClip();
    const clips = [original];
    const f = await fakeCutter(clips);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const firstManifest = await readFile(first!.manifestPath, "utf8");
    const firstMedia = await readFile(first!.mediaPath);
    expect(first!.folder).toBe(join(f.exportDirectory, original.id));

    // The editor saves a new range; the same clip id now reads as revision 2.
    clips[0] = revisedClip(original, 2);
    const [second] = await cutLoggedClips(f.request, f.deps);
    expect(second!.folder).toBe(
      join(f.exportDirectory, clipCutPackageName(original.id, 2)),
    );
    expect(second!.folder).not.toBe(first!.folder);
    expect(
      JSON.parse(await readFile(second!.manifestPath, "utf8")),
    ).toMatchObject({
      clipId: original.id,
      rangeRevision: 2,
      exportStartMs: 100,
    });
    expect(
      JSON.parse(firstManifest) as Record<string, unknown>,
    ).not.toHaveProperty("rangeRevision");

    // The earlier package is byte-for-byte what was verified for its range.
    expect(await readFile(first!.manifestPath, "utf8")).toBe(firstManifest);
    expect(await readFile(first!.mediaPath)).toEqual(firstMedia);

    const earlier = {
      exportDirectory: f.exportDirectory,
      clipId: original.id,
      exportStartMs: 0,
      exportEndMs: 3_400,
    };
    await expect(locateVerifiedClipCut(earlier)).resolves.toMatchObject({
      state: "available",
      cut: { folder: first!.folder, manifestPath: first!.manifestPath },
    });
    await expect(
      locateVerifiedClipCut({
        ...earlier,
        rangeRevision: 2,
        exportStartMs: 100,
        exportEndMs: 3_500,
      }),
    ).resolves.toMatchObject({
      state: "available",
      cut: { folder: second!.folder },
    });
  });

  it("refuses to adopt a revision two cut whose trusted digest is missing", async () => {
    const original = makeClip();
    const revised = revisedClip(original, 2);
    const f = await fakeCutter([revised]);
    await cutLoggedClips(f.request, f.deps);
    const recordPath = join(
      f.exportDirectory,
      ".cut-digests",
      `${original.id}-r2.json`,
    );
    const input = {
      exportDirectory: f.exportDirectory,
      clipId: original.id,
      rangeRevision: 2,
      exportStartMs: 100,
      exportEndMs: 3500,
    };
    await expect(locateVerifiedClipCut(input)).resolves.toMatchObject({
      state: "available",
    });
    await rm(recordPath);
    await expect(locateVerifiedClipCut(input)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    await expect(readFile(recordPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("records the cut's digests outside the package when it is cut", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const [cut] = await cutLoggedClips(f.request, f.deps);
    const recordPath = join(
      f.exportDirectory,
      ".cut-digests",
      `${original.id}.json`,
    );
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    const manifestBytes = await readFile(cut!.manifestPath);
    expect(record).toMatchObject({
      clipId: original.id,
      rangeRevision: 1,
      exportStartMs: 0,
      exportEndMs: 3_400,
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
    });
    expect(record.artifacts).toEqual(
      JSON.parse(manifestBytes.toString("utf8")).artifacts,
    );
    // Nothing extra inside the verified package folder.
    expect((await readdir(cut!.folder)).sort()).toEqual(
      [
        `${original.id}.json`,
        `${original.id}.mp4`,
        `${original.id}.en.srt`,
      ].sort(),
    );
  });

  it("detects a replaced MP4 whose manifest entry was rewritten to match", async () => {
    const original = makeClip();
    const clips = [original];
    const f = await fakeCutter(clips);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const earlier = {
      exportDirectory: f.exportDirectory,
      clipId: original.id,
      exportStartMs: 0,
      exportEndMs: 3_400,
    };
    await expect(locateVerifiedClipCut(earlier)).resolves.toMatchObject({
      state: "available",
    });

    const manifestBytes = await readFile(first!.manifestPath, "utf8");
    const manifest = JSON.parse(manifestBytes) as {
      artifacts: Array<{ name: string; byteSize: number; sha256: string }>;
    };
    const mediaEntry = manifest.artifacts.find((artifact) =>
      artifact.name.endsWith(".mp4"),
    )!;
    const originalMedia = await readFile(first!.mediaPath);
    const replaceMedia = async (replacement: Buffer) => {
      await writeFile(first!.mediaPath, replacement);
      mediaEntry.byteSize = replacement.byteLength;
      mediaEntry.sha256 = createHash("sha256")
        .update(replacement)
        .digest("hex");
      // The range fields, clip id and every other byte of the manifest stay as
      // cut; only the media entry is made to agree with the new file.
      await writeFile(
        first!.manifestPath,
        JSON.stringify(manifest, null, 2) + "\n",
      );
    };

    // Different size and hash, entry rewritten to match.
    await replaceMedia(Buffer.from("a different, longer replacement video"));
    await expect(locateVerifiedClipCut(earlier)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });

    // Same size, different bytes, entry rewritten to match.
    const sameSize = Buffer.from(originalMedia);
    sameSize[0] = sameSize[0]! ^ 0xff;
    await replaceMedia(sameSize);
    await expect(locateVerifiedClipCut(earlier)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });

    // The original bytes and manifest, restored, verify again.
    await writeFile(first!.mediaPath, originalMedia);
    await writeFile(first!.manifestPath, manifestBytes);
    await expect(locateVerifiedClipCut(earlier)).resolves.toMatchObject({
      state: "available",
    });
  });

  it("cuts the same range again after its package was removed", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const recordPath = join(
      f.exportDirectory,
      ".cut-digests",
      `${original.id}.json`,
    );
    const committedDigest = await readFile(recordPath);
    await rm(first!.folder, { recursive: true });
    const [again] = await cutLoggedClips(f.request, f.deps);
    expect(await readFile(recordPath)).toEqual(committedDigest);
    await expect(
      locateVerifiedClipCut({
        exportDirectory: f.exportDirectory,
        clipId: original.id,
        exportStartMs: 0,
        exportEndMs: 3_400,
      }),
    ).resolves.toMatchObject({
      state: "available",
      cut: { folder: again!.folder },
    });
  });

  /**
   * A package cut before the upgrade: its folder and manifest exist, but the
   * cutter wrote no digest record for it.
   */
  async function preUpgradeCut() {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const recordPath = join(
      f.exportDirectory,
      ".cut-digests",
      `${original.id}.json`,
    );
    await rm(recordPath);
    const manifest = JSON.parse(await readFile(first!.manifestPath, "utf8"));
    delete manifest.cutDigestRequired;
    await writeFile(
      first!.manifestPath,
      JSON.stringify(manifest, null, 2) + "\n",
    );
    return {
      original,
      f,
      first: first!,
      recordPath,
      lookup: () =>
        locateVerifiedClipCut({
          exportDirectory: f.exportDirectory,
          clipId: original.id,
          exportStartMs: 0,
          exportEndMs: 3_400,
        }),
    };
  }

  it("refuses to adopt a new revision one package with a missing or malformed digest", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    await cutLoggedClips(f.request, f.deps);
    const path = join(f.exportDirectory, ".cut-digests", `${original.id}.json`);
    const input = {
      exportDirectory: f.exportDirectory,
      clipId: original.id,
      exportStartMs: 0,
      exportEndMs: 3400,
    };
    await rm(path);
    await expect(locateVerifiedClipCut(input)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(path, "{bad json");
    await expect(locateVerifiedClipCut(input)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    expect(await readFile(path, "utf8")).toBe("{bad json");
  });

  it("adopts an intact pre-upgrade cut on first lookup and records its digests", async () => {
    const { first, recordPath, lookup } = await preUpgradeCut();
    await expect(lookup()).resolves.toMatchObject({
      state: "available",
      cut: { folder: first.folder },
    });
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    expect(record).toMatchObject({
      schemaVersion: 1,
      legacyAdopted: true,
      rangeRevision: 1,
      exportStartMs: 0,
      exportEndMs: 3_400,
      manifestSha256: createHash("sha256")
        .update(await readFile(first.manifestPath))
        .digest("hex"),
    });
    await expect(lookup()).resolves.toMatchObject({ state: "available" });
  });

  it("does not trust an adopted cut whose media and manifest were replaced afterwards", async () => {
    const { first, lookup } = await preUpgradeCut();
    await expect(lookup()).resolves.toMatchObject({ state: "available" });
    const manifest = JSON.parse(await readFile(first.manifestPath, "utf8"));
    const media = manifest.artifacts.find((artifact: { name: string }) =>
      artifact.name.endsWith(".mp4"),
    );
    const replacement = Buffer.from("a replacement video");
    await writeFile(first.mediaPath, replacement);
    media.byteSize = replacement.byteLength;
    media.sha256 = createHash("sha256").update(replacement).digest("hex");
    await writeFile(
      first.manifestPath,
      JSON.stringify(manifest, null, 2) + "\n",
    );
    await expect(lookup()).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
  });

  it("does not adopt a pre-upgrade cut that fails its own checksums or names another range", async () => {
    // Bytes changed on disk before the first lookup.
    const tampered = await preUpgradeCut();
    await writeFile(tampered.first.mediaPath, "tampered before adoption");
    await expect(tampered.lookup()).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    await expect(readFile(tampered.recordPath)).rejects.toMatchObject({
      code: "ENOENT",
    });

    // The pinned revision's bounds are not the bounds the package was cut for.
    const other = await preUpgradeCut();
    await expect(
      locateVerifiedClipCut({
        exportDirectory: other.f.exportDirectory,
        clipId: other.original.id,
        exportStartMs: 100,
        exportEndMs: 3_500,
      }),
    ).resolves.toEqual({ state: "unavailable", reason: "range_mismatch" });
    await expect(readFile(other.recordPath)).rejects.toMatchObject({
      code: "ENOENT",
    });

    // A package that names a different clip is not adopted under this one.
    const foreign = await preUpgradeCut();
    const manifest = JSON.parse(
      await readFile(foreign.first.manifestPath, "utf8"),
    );
    manifest.clipId = randomUUID();
    await writeFile(
      foreign.first.manifestPath,
      JSON.stringify(manifest, null, 2) + "\n",
    );
    await expect(foreign.lookup()).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    await expect(readFile(foreign.recordPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  /** The catalog's revision history for a clip, as the cloud API serves it. */
  function revisionHistory(original: ClipCandidate, revised: ClipCandidate) {
    const base = {
      clipId: original.id,
      projectId: original.projectId,
      video: original.video,
      createdBy: original.createdBy,
      createdAt: original.createdAt,
    };
    return ClipRangeRevisionListSchema.parse({
      projectId: original.projectId,
      clipId: original.id,
      revisions: [
        {
          ...base,
          rangeRevision: 1,
          firstClipVersion: original.version,
          lastClipVersion: original.version,
          current: false,
          selection: original.selection,
          languageEvidence: {
            schemaVersion: 3,
            state: "unavailable",
            reason: "transcript_unavailable",
          },
          supersededBy: original.createdBy,
          supersededAt: revised.updatedAt,
        },
        {
          ...base,
          rangeRevision: revised.rangeRevision,
          firstClipVersion: revised.version,
          current: true,
          selection: revised.selection,
          languageEvidence: {
            schemaVersion: 3,
            state: "unavailable",
            reason: "transcript_unavailable",
          },
        },
      ],
      currentClipVersion: revised.version,
      fetchedAt: revised.updatedAt,
    });
  }

  it("resolves exact version-qualified cuts without substituting a newer revision", async () => {
    const original = makeClip();
    const clips = [original];
    const f = await fakeCutter(clips);
    const [first] = await cutLoggedClips(
      { ...f.request, expectedClipVersion: 1 },
      f.deps,
    );
    const revised = revisedClip(original, 2);
    clips[0] = revised;
    const [second] = await cutLoggedClips(
      { ...f.request, expectedClipVersion: 2 },
      f.deps,
    );
    const lookup = (clipVersion: number) =>
      locatePinnedClipCut(
        {
          projectId,
          clipId: original.id,
          clipVersion,
          authorization: f.request.authorization,
        },
        {
          revisions: {
            getAuthorizedRangeRevisions: async () =>
              revisionHistory(original, revised),
          },
          exportDirectory: f.exportDirectory,
        },
      );
    await expect(lookup(1)).resolves.toMatchObject({
      state: "available",
      cut: { folder: first!.folder },
    });
    await expect(lookup(2)).resolves.toMatchObject({
      state: "available",
      cut: { folder: second!.folder },
    });
    await rm(join(f.exportDirectory, ".cut-digests", `${original.id}-v2.json`));
    await expect(lookup(2)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    // A genuine pre-upgrade version-qualified rev1 package can be adopted.
    await rm(join(f.exportDirectory, ".cut-digests", `${original.id}-v1.json`));
    await expect(lookup(1)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    const legacyManifest = JSON.parse(
      await readFile(first!.manifestPath, "utf8"),
    );
    delete legacyManifest.cutDigestRequired;
    await writeFile(
      first!.manifestPath,
      JSON.stringify(legacyManifest, null, 2) + "\n",
    );
    await expect(lookup(1)).resolves.toMatchObject({
      state: "available",
      cut: { folder: first!.folder },
    });
    await rm(first!.folder, { recursive: true });
    await expect(lookup(1)).resolves.toEqual({
      state: "unavailable",
      reason: "not_cut",
    });
  });

  it("resolves a persisted pin to the earlier cut through the local agent after the range is revised", async () => {
    const original = makeClip();
    const clips = [original];
    const f = await fakeCutter(clips);
    const [first] = await cutLoggedClips(f.request, f.deps);

    // The pin (an authoring snapshot's clipVersion) was persisted at version 1;
    // the editor then saved a new range and the clip's current range changed.
    const pin = { clipId: original.id, clipVersion: original.version };
    const revised = revisedClip(original, 2);
    clips[0] = revised;
    const getAuthorizedRangeRevisions = vi.fn(
      async (_input: {
        projectId: string;
        clipId: string;
        authorization: string;
      }) => revisionHistory(original, revised),
    );
    const app = createLocalAgent({
      locatePinnedClipCut: (input) =>
        locatePinnedClipCut(input, {
          revisions: { getAuthorizedRangeRevisions },
          exportDirectory: f.exportDirectory,
        }),
    });
    try {
      const lookup = (clipVersion: number, authorization = "Bearer pin-test") =>
        app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/clips/${pin.clipId}/pinned-cut`,
          headers: { authorization },
          payload: { clipVersion },
        });

      const earlier = await lookup(pin.clipVersion);
      expect(earlier.statusCode).toBe(200);
      expect(earlier.json()).toMatchObject({
        state: "available",
        cut: { folder: first!.folder, manifestPath: first!.manifestPath },
      });
      // The caller's own credential reaches the authenticated catalog read.
      expect(getAuthorizedRangeRevisions).toHaveBeenLastCalledWith({
        projectId,
        clipId: original.id,
        authorization: "Bearer pin-test",
      });

      // The current range was never cut: reported, never substituted by the
      // earlier media.
      const current = await lookup(revised.version);
      expect(current.json()).toEqual({
        state: "unavailable",
        reason: "not_cut",
      });
      // A version no saved range covers (history without its first range).
      getAuthorizedRangeRevisions.mockResolvedValueOnce({
        ...revisionHistory(original, revised),
        revisions: [revisionHistory(original, revised).revisions[1]!],
      });
      expect((await lookup(pin.clipVersion)).json()).toEqual({
        state: "unavailable",
        reason: "unknown_version",
      });

      // The pinned cut's bytes were replaced after verification.
      await writeFile(first!.mediaPath, "tampered");
      expect((await lookup(pin.clipVersion)).json()).toEqual({
        state: "unavailable",
        reason: "bytes_unverifiable",
      });
    } finally {
      await app.close();
    }
  });

  it("recovers a pre-rename orphan digest for a distinct retry of the same pin", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const recordPath = join(
      f.exportDirectory,
      ".cut-digests",
      `${original.id}.json`,
    );
    const heldStage = join(f.root, "interrupted-stage");
    const heldRecord = join(f.root, "interrupted-digest");
    const target = join(f.exportDirectory, original.id);
    let interruptedStage = "";
    let digestA = "";
    let inodeA = 0n;
    const lookup = () =>
      locatePinnedClipCut(
        {
          projectId,
          clipId: original.id,
          clipVersion: original.version,
          authorization: f.request.authorization,
        },
        {
          revisions: {
            getAuthorizedRangeRevisions: async () =>
              revisionHistory(original, revisedClip(original, 2)),
          },
          exportDirectory: f.exportDirectory,
        },
      );
    await expect(
      cutLoggedClips(f.request, {
        ...f.deps,
        beforePromote: async (stage, destination) => {
          expect(destination).toBe(target);
          await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
          await expect(lookup()).resolves.toEqual({
            state: "unavailable",
            reason: "not_cut",
          });
          digestA = await readFile(recordPath, "utf8");
          interruptedStage = stage;
          inodeA = (await stat(stage, { bigint: true })).ino;
          expect(
            await readFile(join(stage, `${original.id}.mp4`), "utf8"),
          ).toBe("rendered fixture");
          // Preserve the actual directory and record inodes through ordinary
          // exception cleanup, then restore them after the owner exits.
          await rename(stage, heldStage);
          await rename(recordPath, heldRecord);
          throw new Error("simulated interruption before rename");
        },
      }),
    ).rejects.toThrow("simulated interruption before rename");
    expect(interruptedStage).not.toBe("");
    await rename(heldStage, interruptedStage);
    await rename(heldRecord, recordPath);
    expect((await stat(interruptedStage, { bigint: true })).ino).toBe(inodeA);
    expect(await readFile(recordPath, "utf8")).toBe(digestA);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "distinct valid fixture bytes");
    });
    const [retried] = await cutLoggedClips(f.request, f.deps);
    await expect(lookup()).resolves.toMatchObject({
      state: "available",
      cut: { folder: target },
    });
    expect(await readFile(retried!.mediaPath, "utf8")).toBe(
      "distinct valid fixture bytes",
    );
    const digestB = await readFile(recordPath, "utf8");
    expect(digestB).not.toBe(digestA);
    expect(JSON.parse(digestB)).toMatchObject({
      manifestSha256: await hashMediaFile(retried!.manifestPath),
      artifacts: expect.arrayContaining([
        expect.objectContaining({
          name: `${original.id}.mp4`,
          sha256: await hashMediaFile(retried!.mediaPath),
          byteSize: (await stat(retried!.mediaPath)).size,
        }),
      ]),
    });
    await expect(stat(interruptedStage)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  function digestPath(root: string, packageName: string) {
    return join(root, ".cut-digests", `${packageName}.json`);
  }

  async function expectPackageDigest(
    folder: string,
    clipId: string,
    recordPath: string,
  ) {
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    expect(record.manifestSha256).toBe(
      await hashMediaFile(join(folder, `${clipId}.json`)),
    );
    expect(record.artifacts).toEqual(
      JSON.parse(await readFile(join(folder, `${clipId}.json`), "utf8"))
        .artifacts,
    );
    for (const artifact of record.artifacts) {
      const path = join(folder, artifact.name);
      expect(await hashMediaFile(path)).toBe(artifact.sha256);
      expect((await stat(path)).size).toBe(artifact.byteSize);
    }
  }

  async function interruptBeforeRename(
    f: Awaited<ReturnType<typeof fakeCutter>>,
    request = f.request,
  ) {
    let stage = "";
    let target = "";
    let recordPath = "";
    let digest = "";
    const heldStage = join(f.root, "held-stage");
    const heldRecord = join(f.root, "held-record");
    await expect(
      cutLoggedClips(request, {
        ...f.deps,
        beforePromote: async (privateStage, destination) => {
          stage = privateStage;
          target = destination;
          recordPath = digestPath(f.exportDirectory, basename(target));
          digest = await readFile(recordPath, "utf8");
          await expectPackageDigest(stage, request.clipIds[0]!, recordPath);
          await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
          await rename(stage, heldStage);
          await rename(recordPath, heldRecord);
          throw new Error("preserved pre-rename interruption");
        },
      }),
    ).rejects.toThrow("preserved pre-rename interruption");
    await rename(heldStage, stage);
    await rename(heldRecord, recordPath);
    expect(await readFile(recordPath, "utf8")).toBe(digest);
    const identity = await stat(stage, { bigint: true });
    expect(JSON.parse(digest).stageWitness).toEqual({
      name: basename(stage),
      dev: identity.dev.toString(),
      ino: identity.ino.toString(),
      birthtimeNs: identity.birthtimeNs.toString(),
    });
    return { stage, target, recordPath, digest };
  }

  it("retains the trusted digest after an interruption immediately after rename", async () => {
    const clip = makeClip();
    const f = await fakeCutter([clip]);
    const target = join(f.exportDirectory, clip.id);
    const recordPath = digestPath(f.exportDirectory, clip.id);
    const lookup = () =>
      locateVerifiedClipCut({
        exportDirectory: f.exportDirectory,
        clipId: clip.id,
        exportStartMs: 0,
        exportEndMs: 3400,
      });
    let committedDigest = "";
    let stage = "";
    await expect(
      cutLoggedClips(f.request, {
        ...f.deps,
        beforePromote: async (privateStage) => {
          stage = privateStage;
          committedDigest = await readFile(recordPath, "utf8");
        },
        afterPromote: async (destination) => {
          expect(destination).toBe(target);
          await expect(stat(stage)).rejects.toMatchObject({ code: "ENOENT" });
          await expectPackageDigest(target, clip.id, recordPath);
          throw new Error("interrupted after rename");
        },
      }),
    ).rejects.toThrow("interrupted after rename");
    expect(await readFile(recordPath, "utf8")).toBe(committedDigest);
    await expect(lookup()).resolves.toMatchObject({
      state: "available",
      cut: { folder: target },
    });
    await expect(cutLoggedClips(f.request, f.deps)).rejects.toThrow(
      "refusing overwrite",
    );
    await expectPackageDigest(target, clip.id, recordPath);
    expect(await readFile(recordPath, "utf8")).toBe(committedDigest);

    // A missing committed directory is not evidence of an aborted promotion.
    await rm(target, { recursive: true });
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "different post-commit media");
    });
    const [recut] = await cutLoggedClips(f.request, f.deps);
    expect(recut!.folder).toBe(target);
    expect(await readFile(recut!.mediaPath, "utf8")).toBe(
      "different post-commit media",
    );
    expect(await readFile(recordPath, "utf8")).toBe(committedDigest);
    expect(await hashMediaFile(recut!.manifestPath)).not.toBe(
      JSON.parse(committedDigest).manifestSha256,
    );
    await expect(lookup()).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });

    // Even stripping the fresh marker and rewriting the manifest to match the
    // current bytes cannot cause adoption in the presence of the old record.
    const manifest = JSON.parse(await readFile(recut!.manifestPath, "utf8"));
    delete manifest.cutDigestRequired;
    await writeFile(
      recut!.manifestPath,
      JSON.stringify(manifest, null, 2) + "\n",
    );
    await expect(lookup()).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    expect(await readFile(recordPath, "utf8")).toBe(committedDigest);
  });

  it.each([
    "wrong inode",
    "missing stage",
    "symlink",
    "unsafe name",
    "wrong bounds",
    "witnessless",
    "legacy",
    "malformed",
  ] as const)("preserves an ambiguous orphan digest: %s", async (kind) => {
    const clip = makeClip();
    const f = await fakeCutter([clip]);
    const { stage, target, recordPath, digest } =
      await interruptBeforeRename(f);
    const record = JSON.parse(digest);
    const held = join(f.root, "original-private-directory");
    if (
      kind === "wrong inode" ||
      kind === "missing stage" ||
      kind === "symlink"
    ) {
      await rename(stage, held);
      if (kind === "wrong inode") {
        await mkdir(stage);
        await writeFile(join(stage, "unrelated"), "must survive");
      } else if (kind === "symlink") {
        await symlink(held, stage, "dir");
      }
    } else if (kind === "unsafe name") {
      record.stageWitness.name = "../original-private-directory";
    } else if (kind === "wrong bounds") {
      record.exportEndMs += 1;
    } else if (kind === "witnessless" || kind === "legacy") {
      delete record.stageWitness;
      if (kind === "legacy") record.legacyAdopted = true;
    }
    const ambiguous =
      kind === "malformed" ? "{invalid" : JSON.stringify(record);
    await writeFile(recordPath, ambiguous);
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "distinct retry for ambiguous witness");
    });
    const [recut] = await cutLoggedClips(f.request, f.deps);
    expect(recut!.folder).toBe(target);
    expect(await readFile(recordPath, "utf8")).toBe(ambiguous);
    expect(await readFile(recut!.mediaPath, "utf8")).toBe(
      "distinct retry for ambiguous witness",
    );
    expect(await hashMediaFile(recut!.manifestPath)).not.toBe(
      JSON.parse(digest).manifestSha256,
    );
    const oldStage = ["wrong inode", "missing stage", "symlink"].includes(kind)
      ? held
      : stage;
    expect(await hashMediaFile(join(oldStage, `${clip.id}.json`))).toBe(
      JSON.parse(digest).manifestSha256,
    );
    if (kind === "wrong inode")
      expect(await readFile(join(stage, "unrelated"), "utf8")).toBe(
        "must survive",
      );
    if (kind === "symlink")
      expect(await readFile(join(stage, `${clip.id}.mp4`), "utf8")).toBe(
        "rendered fixture",
      );
    if (kind === "missing stage")
      await expect(stat(stage)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      locateVerifiedClipCut({
        exportDirectory: f.exportDirectory,
        clipId: clip.id,
        exportStartMs: 0,
        exportEndMs: 3400,
      }),
    ).resolves.toEqual({
      state: "unavailable",
      reason: kind === "wrong bounds" ? "range_mismatch" : "bytes_unverifiable",
    });
  });

  it("cleans only its own unpublished digest after an ordinary pre-rename failure", async () => {
    const clip = makeClip();
    const f = await fakeCutter([clip]);
    const recordPath = digestPath(f.exportDirectory, clip.id);
    let stage = "";
    let target = "";
    await expect(
      cutLoggedClips(f.request, {
        ...f.deps,
        beforePromote: async (privateStage, destination) => {
          stage = privateStage;
          target = destination;
          await expectPackageDigest(stage, clip.id, recordPath);
          throw new Error("ordinary failure before rename");
        },
      }),
    ).rejects.toThrow("ordinary failure before rename");
    for (const path of [stage, target, recordPath]) {
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const [retry] = await cutLoggedClips(f.request, f.deps);
    expect(retry!.folder).toBe(target);
    await expectPackageDigest(target, clip.id, recordPath);
  });

  it("refuses a competing same-clip writer and a target appearing before rename", async () => {
    const clip = makeClip();
    const other = makeClip();
    const f = await fakeCutter([clip, other]);
    const request = { ...f.request, clipIds: [clip.id] };
    const otherTarget = join(f.exportDirectory, other.id);
    const otherRecord = digestPath(f.exportDirectory, other.id);
    let otherDigest = "";
    const recordPath = digestPath(f.exportDirectory, clip.id);
    const target = join(f.exportDirectory, clip.id);
    const lockPath = join(f.exportDirectory, ".locks", `${clip.id}.lock`);
    let stage = "";
    let digest = "";
    await expect(
      cutLoggedClips(request, {
        ...f.deps,
        beforePromote: async (privateStage, destination) => {
          stage = privateStage;
          expect(destination).toBe(target);
          digest = await readFile(recordPath, "utf8");
          const lock = await stat(lockPath, { bigint: true });
          // Exact-version writer uses the same lock even though its target differs.
          await expect(
            cutLoggedClips({ ...request, expectedClipVersion: 1 }, f.deps),
          ).rejects.toMatchObject({ code: "EEXIST" });
          expect((await stat(lockPath, { bigint: true })).ino).toBe(lock.ino);
          expect(f.renderer.render).toHaveBeenCalledTimes(1);
          await expect(
            stat(join(f.exportDirectory, `${clip.id}-v1`)),
          ).rejects.toMatchObject({ code: "ENOENT" });
          await expect(
            stat(digestPath(f.exportDirectory, `${clip.id}-v1`)),
          ).rejects.toMatchObject({ code: "ENOENT" });
          // An unrelated clip can publish while this lock is held, without
          // consuming or retiring this writer's pending record.
          const [independent] = await cutLoggedClips(
            { ...request, clipIds: [other.id] },
            f.deps,
          );
          expect(independent!.folder).toBe(otherTarget);
          await expectPackageDigest(otherTarget, other.id, otherRecord);
          otherDigest = await readFile(otherRecord, "utf8");
          expect(await readFile(recordPath, "utf8")).toBe(digest);
          expect((await stat(lockPath, { bigint: true })).ino).toBe(lock.ino);
          // A byte-identical copy does not prove the actual stage was promoted.
          await cp(stage, target, { recursive: true, errorOnExist: true });
          await expectPackageDigest(target, clip.id, recordPath);
          await expect(
            locateVerifiedClipCut({
              exportDirectory: f.exportDirectory,
              clipId: clip.id,
              exportStartMs: 0,
              exportEndMs: 3400,
            }),
          ).resolves.toEqual({
            state: "unavailable",
            reason: "bytes_unverifiable",
          });
          await writeFile(join(target, "do-not-overwrite"), "existing target");
        },
      }),
    ).rejects.toThrow("refusing overwrite");
    expect(await readFile(join(target, "do-not-overwrite"), "utf8")).toBe(
      "existing target",
    );
    expect(await readFile(recordPath, "utf8")).toBe(digest);
    await expectPackageDigest(stage, clip.id, recordPath);
    await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await rm(target, { recursive: true });
    const [retry] = await cutLoggedClips(request, f.deps);
    expect(retry!.folder).toBe(target);
    await expectPackageDigest(target, clip.id, recordPath);
    await expect(stat(stage)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(otherRecord, "utf8")).toBe(otherDigest);
    await expectPackageDigest(otherTarget, other.id, otherRecord);
  });

  it("recovers only the interrupted exact-version digest, preserving earlier range and version siblings", async () => {
    const original = makeClip();
    const clips = [original];
    const f = await fakeCutter(clips);
    const [earlier] = await cutLoggedClips(f.request, f.deps);
    const [versionOne] = await cutLoggedClips(
      { ...f.request, expectedClipVersion: 1 },
      f.deps,
    );
    const revised = revisedClip(original, 2);
    clips[0] = revised;
    const [rangeTwo] = await cutLoggedClips(f.request, f.deps);
    const siblings = await Promise.all(
      [earlier!, versionOne!, rangeTwo!].map(async (cut) => {
        const path = digestPath(f.exportDirectory, basename(cut.folder));
        return { cut, path, digest: await readFile(path, "utf8") };
      }),
    );
    const request = { ...f.request, expectedClipVersion: 2 };
    const orphan = await interruptBeforeRename(f, request);
    expect(orphan.target).toBe(join(f.exportDirectory, `${original.id}-v2`));
    const lookup = (clipVersion: number) =>
      locatePinnedClipCut(
        {
          projectId,
          clipId: original.id,
          clipVersion,
          authorization: f.request.authorization,
        },
        {
          revisions: {
            getAuthorizedRangeRevisions: async () =>
              revisionHistory(original, revised),
          },
          exportDirectory: f.exportDirectory,
        },
      );
    await expect(lookup(2)).resolves.toEqual({
      state: "unavailable",
      reason: "not_cut",
    });
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "distinct version two media");
    });
    const [retry] = await cutLoggedClips(request, f.deps);
    expect(retry!.folder).toBe(orphan.target);
    expect(await readFile(retry!.mediaPath, "utf8")).toBe(
      "distinct version two media",
    );
    expect(await readFile(orphan.recordPath, "utf8")).not.toBe(orphan.digest);
    await expectPackageDigest(retry!.folder, original.id, orphan.recordPath);
    await expect(stat(orphan.stage)).rejects.toMatchObject({ code: "ENOENT" });
    for (const sibling of siblings) {
      expect(await readFile(sibling.path, "utf8")).toBe(sibling.digest);
      await expectPackageDigest(sibling.cut.folder, original.id, sibling.path);
    }
    await expect(lookup(1)).resolves.toMatchObject({
      state: "available",
      cut: { folder: versionOne!.folder },
    });
    await expect(lookup(2)).resolves.toMatchObject({
      state: "available",
      cut: { folder: retry!.folder },
    });
  });

  it("keeps a genuinely adopted legacy digest immutable through deletion and distinct recut", async () => {
    const { first, recordPath, lookup, f, original } = await preUpgradeCut();
    await expect(lookup()).resolves.toMatchObject({ state: "available" });
    const digest = await readFile(recordPath, "utf8");
    expect(JSON.parse(digest)).toMatchObject({ legacyAdopted: true });
    expect(JSON.parse(digest)).not.toHaveProperty("stageWitness");
    await expectPackageDigest(first.folder, original.id, recordPath);
    await rm(first.folder, { recursive: true });
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "distinct legacy recut");
    });
    const [retry] = await cutLoggedClips(f.request, f.deps);
    expect(retry!.folder).toBe(first.folder);
    expect(await readFile(recordPath, "utf8")).toBe(digest);
    expect(await readFile(retry!.mediaPath, "utf8")).toBe(
      "distinct legacy recut",
    );
    expect(await hashMediaFile(retry!.manifestPath)).not.toBe(
      JSON.parse(digest).manifestSha256,
    );
    await expect(lookup()).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
  });

  it("rejects a byte-different recut for a pin to an earlier range", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const recordPath = join(
      f.exportDirectory,
      ".cut-digests",
      `${original.id}.json`,
    );
    const committedDigest = await readFile(recordPath);
    await rm(first!.folder, { recursive: true });
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "different rendered bytes");
    });
    await cutLoggedClips(f.request, f.deps);
    expect(await readFile(recordPath)).toEqual(committedDigest);

    await expect(
      locatePinnedClipCut(
        {
          projectId,
          clipId: original.id,
          clipVersion: original.version,
          authorization: f.request.authorization,
        },
        {
          revisions: {
            getAuthorizedRangeRevisions: async () =>
              revisionHistory(original, revisedClip(original, 2)),
          },
          exportDirectory: f.exportDirectory,
        },
      ),
    ).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
  });

  it("resolves the first cut from a history of 1,001 saved ranges", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const history = revisionHistory(original, revisedClip(original, 2));
    const archived = history.revisions[0]!;
    await expect(
      locatePinnedClipCut(
        {
          projectId,
          clipId: original.id,
          clipVersion: original.version,
          authorization: f.request.authorization,
        },
        {
          revisions: {
            getAuthorizedRangeRevisions: async () =>
              ClipRangeRevisionListSchema.parse({
                ...history,
                currentClipVersion: 1_001,
                revisions: [
                  ...Array.from({ length: 1_000 }, (_, index) => ({
                    ...archived,
                    rangeRevision: index + 1,
                    firstClipVersion: index + 1,
                    lastClipVersion: index + 1,
                  })),
                  {
                    ...history.revisions[1]!,
                    rangeRevision: 1_001,
                    firstClipVersion: 1_001,
                  },
                ],
              }),
          },
          exportDirectory: f.exportDirectory,
        },
      ),
    ).resolves.toMatchObject({
      state: "available",
      cut: { folder: first!.folder },
    });
  });

  it("never resolves a pin to current media unless the version exists", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    await cutLoggedClips(f.request, f.deps);
    const base = {
      clipId: original.id,
      projectId: original.projectId,
      video: original.video,
      createdBy: original.createdBy,
      createdAt: original.createdAt,
      selection: original.selection,
      languageEvidence: {
        schemaVersion: 3,
        state: "unavailable",
        reason: "transcript_unavailable",
      },
    };
    // Three saved ranges; the clip is at version 3.
    const history = ClipRangeRevisionListSchema.parse({
      projectId: original.projectId,
      clipId: original.id,
      revisions: [
        {
          ...base,
          rangeRevision: 1,
          firstClipVersion: 1,
          lastClipVersion: 1,
          current: false,
          supersededBy: original.createdBy,
          supersededAt: original.updatedAt,
        },
        {
          ...base,
          rangeRevision: 2,
          firstClipVersion: 2,
          lastClipVersion: 2,
          current: false,
          supersededBy: original.createdBy,
          supersededAt: original.updatedAt,
        },
        { ...base, rangeRevision: 3, firstClipVersion: 3, current: true },
      ],
      currentClipVersion: 3,
      fetchedAt: original.updatedAt,
    });
    const lookup = (clipVersion: number) =>
      locatePinnedClipCut(
        {
          projectId: original.projectId,
          clipId: original.id,
          clipVersion,
          authorization: "Bearer pin-test",
        },
        {
          revisions: { getAuthorizedRangeRevisions: async () => history },
          exportDirectory: f.exportDirectory,
        },
      );
    const unknown = { state: "unavailable", reason: "unknown_version" };
    await expect(lookup(999)).resolves.toEqual(unknown);
    await expect(lookup(4)).resolves.toEqual(unknown);
    await expect(lookup(0)).resolves.toEqual(unknown);
    await expect(lookup(-1)).resolves.toEqual(unknown);
    // Version 3 is the current revision (revision 3), which was never cut;
    // revision 1's media is not offered for it.
    await expect(lookup(3)).resolves.toEqual({
      state: "unavailable",
      reason: "not_cut",
    });
  });

  it("does not look up a pin the catalog refuses to the caller", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    await cutLoggedClips(f.request, f.deps);
    const app = createLocalAgent({
      locatePinnedClipCut: (input) =>
        locatePinnedClipCut(input, {
          revisions: {
            getAuthorizedRangeRevisions: async () => {
              throw Object.assign(new Error("Project clip is unavailable."), {
                statusCode: 403,
              });
            },
          },
          exportDirectory: f.exportDirectory,
        }),
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/clips/${original.id}/pinned-cut`,
        headers: { authorization: "Bearer outsider" },
        payload: { clipVersion: 1 },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).not.toHaveProperty("cut");
    } finally {
      await app.close();
    }
  });

  it("reports, rather than substitutes, a cut that is missing, for another range, or no longer verifiable", async () => {
    const original = makeClip();
    const clips = [original];
    const f = await fakeCutter(clips);
    const [first] = await cutLoggedClips(f.request, f.deps);
    const earlier = {
      exportDirectory: f.exportDirectory,
      clipId: original.id,
      exportStartMs: 0,
      exportEndMs: 3_400,
    };

    // Revision 2 was saved but never cut: no fallback to revision 1 media.
    await expect(
      locateVerifiedClipCut({
        ...earlier,
        rangeRevision: 2,
        exportStartMs: 100,
        exportEndMs: 3_500,
      }),
    ).resolves.toEqual({ state: "unavailable", reason: "not_cut" });
    // Asking for revision 1 with revision 2's bounds is not the cut on disk.
    await expect(
      locateVerifiedClipCut({
        ...earlier,
        exportStartMs: 100,
        exportEndMs: 3_500,
      }),
    ).resolves.toEqual({ state: "unavailable", reason: "range_mismatch" });
    // The exact old bytes were changed or removed after verification.
    await writeFile(first!.mediaPath, "tampered");
    await expect(locateVerifiedClipCut(earlier)).resolves.toEqual({
      state: "unavailable",
      reason: "bytes_unverifiable",
    });
    await rm(first!.folder, { recursive: true });
    await expect(locateVerifiedClipCut(earlier)).resolves.toEqual({
      state: "unavailable",
      reason: "not_cut",
    });
  });
});
