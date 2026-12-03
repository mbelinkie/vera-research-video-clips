import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

import wordFixture from "../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import bilingualFixture from "../../../tests/fixtures/transcripts/spanish-bilingual.json" with { type: "json" };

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
  const root = await mkdtemp(join(await realpath(tmpdir()), "logged-cut-"));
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
    expect(a.transcriptClock).toMatchObject({
      schemaVersion: 1,
      mediaSha256,
      alignmentAudioSha256: waveform.audio.hash,
      frameDuration: { numerator: 1001, denominator: 24000 },
      frameCount: expect.any(Number),
    });
    const { firstFrame } = a.transcriptClock;
    expect(
      firstFrame.numerator / firstFrame.denominator,
    ).toBeGreaterThanOrEqual(0.4);
    expect(firstFrame.numerator / firstFrame.denominator).toBeLessThan(0.45);
    expect(b.transcriptClock).toBeUndefined();
    const baseline = await readFile(mismatch!.mediaPath);
    const bound = await readFile(verified!.mediaPath);
    expect(bound.subarray(0, baseline.length)).toEqual(baseline);
    expect(
      bound.subarray(baseline.length + 4, baseline.length + 8).toString(),
    ).toBe("uuid");
    const { mediaSha256: _mediaDigest, ...embeddedEvidence } =
      a.transcriptClock;
    const fields = [
      ...Object.keys(embeddedEvidence),
      "denominator",
      "numerator",
    ].sort();
    expect(bound.subarray(baseline.length + 24)).toEqual(
      createHash("sha256")
        .update(JSON.stringify(embeddedEvidence, fields))
        .digest(),
    );
    expect(await f.deps.inspector.inspect(verified!.mediaPath)).toEqual(
      await f.deps.inspector.inspect(mismatch!.mediaPath),
    );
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
    await rm(first!.folder, { recursive: true });
    const [again] = await cutLoggedClips(f.request, f.deps);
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

  it("rejects a byte-different recut for a pin to an earlier range", async () => {
    const original = makeClip();
    const f = await fakeCutter([original]);
    const [first] = await cutLoggedClips(f.request, f.deps);
    await rm(first!.folder, { recursive: true });
    f.renderer.render.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, "different rendered bytes");
    });
    await cutLoggedClips(f.request, f.deps);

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
