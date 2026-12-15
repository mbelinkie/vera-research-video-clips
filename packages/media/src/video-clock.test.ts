import {
  mkdtemp,
  realpath,
  rm,
  readFile,
  writeFile,
  readdir,
  truncate,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SpawnMediaCommandRunner } from "./index.ts";
import { FfmpegRangeRenderer } from "./video.ts";
import { prepareSourceAudioClock, observeVideoClock } from "./video-clock.ts";
import { exec, ffmpeg, ffprobe, makeVideo } from "./video-test-fixture.ts";

describe("source audio and video clocks", () => {
  let root: string;
  let sourcePath: string;
  const runner = new SpawnMediaCommandRunner();
  const tools = { ffmpeg, runner, timeoutMs: 10_000 };
  const prepare = (path: string) =>
    prepareSourceAudioClock({
      ...tools,
      sourcePath: path,
      scratchDirectory: root,
    });
  const seconds = (value: { numerator: number; denominator: number }) =>
    value.numerator / value.denominator;

  beforeAll(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "research-clock-"));
    sourcePath = join(root, "source.mp4");
    await makeVideo(sourcePath);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("prepares exact native and alignment sample clocks", async () => {
    const clock = await prepare(sourcePath);
    expect(clock).toBeDefined();
    expect(clock!.native).toEqual({
      first: 0n,
      rate: 48000n,
      samples: 153600n,
    });
    expect(clock!.audio).toMatchObject({
      sampleRate: 16000,
      durationSamples: 51200,
      hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    expect(await prepare(sourcePath)).toEqual(clock);
    expect(
      (await readdir(root)).filter((name) => name.startsWith(".clock-")),
    ).toEqual([]);
  });

  it("observes actual cut source-frame origin, cadence and count against the PCM clock", async () => {
    const sourceAudioClock = await prepare(sourcePath);
    expect(sourceAudioClock).toBeDefined();
    const renderer = new FfmpegRangeRenderer({ executable: ffmpeg, ffprobe });
    const clock = await renderer.render({
      sourcePath,
      outputPath: join(root, "observed.mp4"),
      startMs: 1200,
      endMs: 2400,
      sourceAudioClock: sourceAudioClock!,
      alignmentAudio: sourceAudioClock!.audio,
    });
    expect(clock).toBeDefined();
    expect(seconds(clock!.audioStartOffset)).toBe(0);
    expect(seconds(clock!.firstFrame)).toBeCloseTo(1.2, 8);
    expect(seconds(clock!.frameDuration)).toBeCloseTo(0.1, 8);
    expect(clock!.frameCount).toBe(12);
    expect(
      (await readdir(root)).filter((name) => name.startsWith(".clock-")),
    ).toEqual([]);
  });

  it("does not guess an audio clock for silent video", async () => {
    const silent = join(root, "silent.mp4");
    await makeVideo(silent, false);
    expect(await prepare(silent)).toBeUndefined();
  });

  it("does not certify a truncated faststart source with intact headers", async () => {
    const damaged = join(root, "damaged.mp4");
    const bytes = await readFile(sourcePath);
    await writeFile(
      damaged,
      bytes.subarray(0, Math.floor(bytes.length * 0.75)),
    );
    expect(await prepare(damaged)).toBeUndefined();
  });

  it("does not certify a truncated encoded output even with the original frame trace", async () => {
    const sourceAudio = await prepare(sourcePath);
    expect(sourceAudio).toBeDefined();
    const outputPath = join(root, "damaged-output.mp4");
    const clock = await observeVideoClock({
      runner,
      timeoutMs: 10_000,
      sourceAudio: sourceAudio!,
      outputPath,
      ffprobe,
      render: async (extraArgs) => {
        await exec(ffmpeg, [
          "-v",
          "error",
          "-i",
          sourcePath,
          "-ss",
          "1.2",
          "-t",
          "1.2",
          "-c:v",
          "libx264",
          "-threads",
          "1",
          "-c:a",
          "aac",
          "-fps_mode:v",
          "passthrough",
          "-movflags",
          "+faststart",
          ...extraArgs,
          outputPath,
        ]);
        await truncate(
          outputPath,
          Math.floor((await stat(outputPath)).size * 0.75),
        );
      },
    });
    expect(clock).toBeUndefined();
    expect(
      (await readdir(root)).filter((name) => name.startsWith(".clock-")),
    ).toEqual([]);
  });
});
