import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import {
  ClipCandidateSchema,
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
import {
  cutLoggedClips,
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
      [".locks", a.id, b.id].sort(),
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
      [".locks", clip.id, `${clip.id}-v2`].sort(),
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
