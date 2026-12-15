import { mkdtemp, realpath, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FfmpegRangeRenderer, FfprobeMediaInspector } from "./video.ts";
import { exec, ffmpeg, ffprobe, makeVideo } from "./video-test-fixture.ts";

describe("FfmpegRangeRenderer", () => {
  let root: string;
  let sourcePath: string;
  const renderer = new FfmpegRangeRenderer({ executable: ffmpeg, ffprobe });
  const inspector = new FfprobeMediaInspector({ executable: ffprobe });

  beforeAll(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "research-cut-"));
    sourcePath = join(root, "source.mp4");
    await makeVideo(sourcePath);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("cuts from the requested source frame, for the requested duration, with audio", async () => {
    const outputPath = join(root, "cut.mp4");
    await renderer.render({
      sourcePath,
      outputPath,
      startMs: 1200,
      endMs: 2400,
    });
    const media = await inspector.inspect(outputPath);
    expect(media).toMatchObject({ videoCodec: "h264", audioCodec: "aac" });
    expect(Math.abs(media.durationMs - 1200)).toBeLessThanOrEqual(100);
    expect(Math.abs(media.videoDurationMs! - 1200)).toBeLessThanOrEqual(100);
    expect(Math.abs(media.audioDurationMs! - 1200)).toBeLessThanOrEqual(100);
    expect(Math.abs(media.videoStartMs!)).toBeLessThanOrEqual(100);

    // Independently decode pixels, not output timestamps (which reset to zero).
    const decode = async (path: string) =>
      (
        await exec(
          ffmpeg,
          [
            "-v",
            "error",
            "-i",
            path,
            "-map",
            "0:v:0",
            "-pix_fmt",
            "gray",
            "-f",
            "rawvideo",
            "-threads",
            "1",
            "pipe:1",
          ],
          { encoding: "buffer" },
        )
      ).stdout;
    const source = await decode(sourcePath);
    const cut = await decode(outputPath);
    const size = 96 * 64;
    expect(source.length).toBe(32 * size);
    expect(Math.abs(cut.length / size - 12)).toBeLessThanOrEqual(1);
    const first = cut.subarray(0, size);
    const distances = Array.from({ length: 32 }, (_, frame) =>
      first.reduce(
        (sum, pixel, index) =>
          sum + Math.abs(pixel - source[frame * size + index]!),
        0,
      ),
    );
    const nearest = distances.indexOf(Math.min(...distances));
    expect(Math.abs(nearest - 12)).toBeLessThanOrEqual(1);
  });

  it.each([
    [2000, 1000],
    [-100, 1000],
    [2900, 4000],
    [3500, 4000],
  ])(
    "rejects invalid or out-of-bounds range %i–%i before creating output",
    async (startMs, endMs) => {
      const outputPath = join(root, `invalid-${startMs}-${endMs}.mp4`);
      await expect(
        renderer.render({ sourcePath, outputPath, startMs, endMs }),
      ).rejects.toThrow(/bounds|beyond/i);
      expect(await readdir(root)).not.toContain(outputPath.split("/").pop());
    },
  );
});
