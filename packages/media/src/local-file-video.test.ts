import { execFile } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { LocalFileVideoPreviewMaxBytes } from "@research-video/contracts";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SpawnMediaCommandRunner } from "./index.ts";
import {
  probeReferenceImage,
  probeReferenceVideo,
  renderReferenceImage,
  extractReferenceSpeech,
  renderReferenceVideo,
  verifyReferencePreview,
} from "./local-file-video.ts";

const execFileAsync = promisify(execFile);
const tools = {
  ffmpeg: process.env.FFMPEG_PATH ?? "ffmpeg",
  ffprobe: process.env.FFPROBE_PATH ?? "ffprobe",
};

async function withFile<T>(path: string, work: (fd: number) => Promise<T>) {
  const handle = await open(path);
  try {
    return await work(handle.fd);
  } finally {
    await handle.close();
  }
}

async function rawVideoInfo(file: string) {
  const { stdout } = await execFileAsync(tools.ffprobe, [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=codec_name,width,height,sample_aspect_ratio,duration:stream_side_data=rotation",
    "-of",
    "json",
    file,
  ]);
  const parsed = JSON.parse(stdout) as {
    streams: Array<{
      codec_name: string;
      width: number;
      height: number;
      sample_aspect_ratio?: string;
      duration?: string;
      side_data_list?: Array<{ rotation?: number }>;
    }>;
  };
  expect(parsed.streams).toHaveLength(1);
  return parsed.streams[0]!;
}

describe("reference file orientation", () => {
  let dir: string;
  const path = (name: string) => join(dir, name);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "research-orientation-test-"));
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=10",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      path("landscape.mp4"),
    ]);
    // Coded 320x180 with a 90 degree display matrix: shown as 180x320.
    for (const [name, rotation] of [
      ["rotated.mp4", "90"],
      ["upside-down.mp4", "180"],
    ] as const)
      await execFileAsync(tools.ffmpeg, [
        "-v",
        "error",
        "-display_rotation",
        rotation,
        "-i",
        path("landscape.mp4"),
        "-c",
        "copy",
        path(name),
      ]);
    for (const [name, size, sar] of [
      ["anamorphic.mp4", "720x480", "32/27"],
      ["compressed-sar.mp4", "720x480", "8/9"],
      ["large-square.mp4", "720x480", "1/1"],
      ["small-square.mp4", "160x90", "1/1"],
      ["small-anamorphic.mp4", "160x90", "2/1"],
      ["coded-oversize.mp4", "640x180", "1/2"],
      ["display-oversize.mp4", "320x180", "2/1"],
      ["bounded-anamorphic.mp4", "160x180", "2/1"],
    ] as const)
      await execFileAsync(tools.ffmpeg, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${size}:rate=10`,
        "-vf",
        `setsar=${sar}`,
        "-t",
        "1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        path(name),
      ]);
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-display_rotation",
      "90",
      "-i",
      path("anamorphic.mp4"),
      "-c",
      "copy",
      path("rotated-anamorphic.mp4"),
    ]);
    // Stored 480x240 with EXIF orientation 6: shown as 240x480.
    for (const [name, format] of [
      ["exif.jpg", "jpeg"],
      ["exif.png", "png"],
      ["exif.webp", "webp"],
    ] as const)
      await writeFile(
        path(name),
        await sharp({
          create: { width: 480, height: 240, channels: 3, background: "red" },
        })
          .composite([
            {
              input: await sharp({
                create: {
                  width: 240,
                  height: 240,
                  channels: 3,
                  background: "blue",
                },
              })
                .png()
                .toBuffer(),
              left: 240,
              top: 0,
            },
          ])
          .toFormat(format)
          .withMetadata({ orientation: 6 })
          .toBuffer(),
      );
  }, 30_000);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("stores the displayed dimensions of rotated videos", async () => {
    const probe = (name: string) =>
      withFile(path(name), (fd) => probeReferenceVideo(fd, tools));
    expect(await probe("landscape.mp4")).toMatchObject({
      width: 320,
      height: 180,
    });
    expect(await probe("rotated.mp4")).toMatchObject({
      width: 180,
      height: 320,
    });
    expect(await probe("upside-down.mp4")).toMatchObject({
      width: 320,
      height: 180,
    });
  }, 30_000);

  it.each([
    ["anamorphic.mp4", "32:27", 853, 480, false],
    ["compressed-sar.mp4", "8:9", 640, 480, false],
    ["rotated-anamorphic.mp4", "32:27", 480, 853, true],
  ] as const)(
    "stores the displayed dimensions of %s",
    async (name, sar, width, height, rotated) => {
      const raw = await rawVideoInfo(path(name));
      expect(raw).toMatchObject({
        codec_name: "h264",
        width: 720,
        height: 480,
        sample_aspect_ratio: sar,
      });
      if (rotated)
        expect(Math.abs(raw.side_data_list?.[0]?.rotation ?? 0)).toBe(90);
      const metadata = await withFile(path(name), (fd) =>
        probeReferenceVideo(fd, tools),
      );
      expect(metadata).toMatchObject({ width, height });
      // Raw stream geometry remains available for coded-dimension admission.
      expect(metadata.streams[0]).toMatchObject({
        width: 720,
        height: 480,
        sample_aspect_ratio: sar,
      });
    },
    30_000,
  );

  async function expectSquarePreview(
    bytes: Buffer,
    name: string,
    width: number,
    height: number,
  ) {
    const output = path(name);
    await writeFile(output, bytes);
    const raw = await rawVideoInfo(output);
    expect(raw).toMatchObject({
      codec_name: "h264",
      width,
      height,
      sample_aspect_ratio: "1:1",
    });
    expect(raw.side_data_list?.some(({ rotation }) => rotation)).not.toBe(true);
  }

  it.each([
    ["anamorphic.mp4", 320, 180, 16 / 9],
    ["compressed-sar.mp4", 320, 240, 4 / 3],
    ["rotated-anamorphic.mp4", 180, 320, 9 / 16],
    ["landscape.mp4", 320, 180, 16 / 9],
    ["rotated.mp4", 180, 320, 9 / 16],
    ["upside-down.mp4", 320, 180, 16 / 9],
    ["large-square.mp4", 320, 214, 3 / 2],
    ["small-square.mp4", 160, 90, 16 / 9],
    ["small-anamorphic.mp4", 320, 90, 32 / 9],
  ] as const)(
    "renders bounded square-pixel preview and poster for %s",
    async (name, width, height, aspect) => {
      const { preview, thumbnail } = await withFile(path(name), (fd) =>
        renderReferenceVideo(fd, tools),
      );
      await expectSquarePreview(preview, `preview-${name}`, width, height);
      const posterPath = path(`poster-${name}.png`);
      await writeFile(posterPath, thumbnail!);
      expect(await rawVideoInfo(posterPath)).toMatchObject({
        codec_name: "png",
        width,
        height,
        sample_aspect_ratio: "1:1",
      });
      const meta = await sharp(thumbnail).metadata();
      expect(meta).toMatchObject({ width, height });
      expect(Math.abs(meta.width! / meta.height! / aspect - 1)).toBeLessThan(
        0.01,
      );
      expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(320);
      expect(meta.width! % 2).toBe(0);
      expect(meta.height! % 2).toBe(0);
    },
    60_000,
  );

  it.each([
    ["anamorphic.mp4", 320, 180],
    ["compressed-sar.mp4", 320, 240],
    ["rotated-anamorphic.mp4", 180, 320],
  ] as const)(
    "preserves the square-pixel derivative of %s on cloud re-encode",
    async (name, width, height) => {
      const { preview } = await withFile(path(name), (fd) =>
        renderReferenceVideo(fd, tools, undefined, false),
      );
      const shared = await verifyReferencePreview(preview, tools, 1000);
      await expectSquarePreview(shared, `shared-${name}`, width, height);
    },
    60_000,
  );

  it("admits an in-bounds non-square preview and normalizes its SAR", async () => {
    const bytes = await readFile(path("bounded-anamorphic.mp4"));
    expect(await rawVideoInfo(path("bounded-anamorphic.mp4"))).toMatchObject({
      width: 160,
      height: 180,
      sample_aspect_ratio: "2:1",
    });
    const shared = await verifyReferencePreview(bytes, tools, 1000);
    await expectSquarePreview(shared, "shared-bounded.mp4", 320, 180);
  }, 60_000);

  it.each([
    ["coded-oversize.mp4", 640, "1:2", 320],
    ["display-oversize.mp4", 320, "2:1", 640],
  ] as const)(
    "refuses %s before cloud re-encode",
    async (name, codedWidth, sar, displayWidth) => {
      const bytes = await readFile(path(name));
      expect(bytes.toString("ascii", 4, 8)).toBe("ftyp");
      expect(bytes.length).toBeLessThan(LocalFileVideoPreviewMaxBytes);
      const raw = await rawVideoInfo(path(name));
      expect(raw).toMatchObject({
        codec_name: "h264",
        width: codedWidth,
        height: 180,
        sample_aspect_ratio: sar,
      });
      expect(Number(raw.duration)).toBe(1);
      expect(
        await withFile(path(name), (fd) => probeReferenceVideo(fd, tools)),
      ).toMatchObject({ width: displayWidth, height: 180, durationMs: 1000 });
      await expect(verifyReferencePreview(bytes, tools, 1000)).rejects.toThrow(
        "Invalid MP4 preview tracks or bounds.",
      );
    },
    30_000,
  );

  it.each(["exif.jpg", "exif.png", "exif.webp"])(
    "stores displayed dimensions and renders an upright thumbnail for %s",
    async (name) => {
      expect(
        await withFile(path(name), (fd) => probeReferenceImage(fd, tools)),
      ).toMatchObject({ width: 240, height: 480 });
      const thumbnail = await withFile(path(name), (fd) =>
        renderReferenceImage(fd, tools),
      );
      const meta = await sharp(thumbnail).metadata();
      expect(meta.height).toBeGreaterThan(meta.width!);
      // After a quarter turn the blue half is at the bottom (orientation 6
      // rotates the stored right half to the bottom).
      const { data, info } = await sharp(thumbnail)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pixel = (y: number) => {
        const at =
          (y * info.width + Math.floor(info.width / 2)) * info.channels;
        return [data[at]!, data[at + 1]!, data[at + 2]!];
      };
      expect(pixel(Math.floor(info.height * 0.25))[0]).toBeGreaterThan(150);
      expect(pixel(Math.floor(info.height * 0.75))[2]).toBeGreaterThan(150);
    },
    30_000,
  );

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "orients a PNG with EXIF orientation %i like sharp does",
    async (orientation) => {
      // 3x2, every pixel distinct so any wrong flip or turn is visible.
      const raw = Buffer.from(
        Array.from({ length: 6 }, (_, i) => [
          i * 40 + 10,
          255 - i * 40,
          90,
        ]).flat(),
      );
      const file = path(`orientation-${orientation}.png`);
      await writeFile(
        file,
        await sharp(raw, { raw: { width: 3, height: 2, channels: 3 } })
          .png()
          .withMetadata({ orientation })
          .toBuffer(),
      );
      const expected = await sharp(file).rotate().raw().toBuffer({
        resolveWithObject: true,
      });
      const probed = await withFile(file, (fd) =>
        probeReferenceImage(fd, tools),
      );
      expect(probed).toMatchObject({
        width: expected.info.width,
        height: expected.info.height,
      });
      const thumbnail = await withFile(file, (fd) =>
        renderReferenceImage(fd, tools),
      );
      const actual = await sharp(thumbnail)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(actual.info).toMatchObject({
        width: expected.info.width,
        height: expected.info.height,
      });
      expect(actual.data.equals(expected.data)).toBe(true);
    },
    30_000,
  );
});

describe("reference video probe sample aspect ratio", () => {
  function mockProbe(sar: string | undefined, width = 720, height = 480) {
    return vi
      .spyOn(SpawnMediaCommandRunner.prototype, "run")
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          format: { format_name: "mov", duration: "1" },
          streams: [
            {
              codec_type: "video",
              codec_name: "h264",
              width,
              height,
              sample_aspect_ratio: sar,
            },
          ],
        }),
        stderr: "",
      });
  }

  it.each([
    [undefined, 720],
    ["N/A", 720],
    ["0:1", 720],
    ["1:0", 720],
    ["-1:2", 720],
    ["1.5:2", 720],
    ["nonsense", 720],
    ["9007199254740992:1", 720],
    ["1:9007199254740992", 720],
    ["1:1", 720],
    ["32:27", 853],
    ["8:9", 640],
    ["1:10000", 1],
  ] as const)("interprets probe SAR %s", async (sar, width) => {
    const run = mockProbe(sar);
    try {
      expect(await probeReferenceVideo(0, tools)).toMatchObject({
        width,
        height: 480,
        durationMs: 1000,
      });
      expect(run.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining([
          expect.stringContaining("sample_aspect_ratio"),
        ]),
      );
    } finally {
      run.mockRestore();
    }
  });

  it.each([
    ["32768:1", 720, 480],
    ["1:2", 32769, 480],
    ["1:1", 720, 32769],
  ] as const)(
    "rejects out-of-bounds video with SAR %s and coded size %ix%i",
    async (sar, width, height) => {
      const run = mockProbe(sar, width, height);
      try {
        await expect(probeReferenceVideo(0, tools)).rejects.toThrow(
          "No supported video track was found.",
        );
      } finally {
        run.mockRestore();
      }
    },
  );
});

describe("speech extraction timeline", () => {
  it("keeps the audio start offset from the video time origin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-speech-offset-"));
    try {
      const path = join(dir, "late-audio.mkv");
      // Video from 0 s; a loud tone that only begins 2 s into the timeline.
      await execFileAsync(tools.ffmpeg, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=64x64:rate=10",
        "-itsoffset",
        "2",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
        "-t",
        "4",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        path,
      ]);
      const wav = await withFile(path, (fd) =>
        extractReferenceSpeech(fd, tools, 4000),
      );
      const pcm = wav.subarray(wav.indexOf("data") + 8);
      const rate = wav.readUInt32LE(24);
      expect(rate).toBe(16_000);
      expect(wav.readUInt16LE(22)).toBe(1);
      const energy = (fromS: number, toS: number) => {
        let peak = 0;
        for (let i = Math.floor(fromS * rate); i < toS * rate; i++)
          peak = Math.max(peak, Math.abs(pcm.readInt16LE(i * 2)));
        return peak;
      };
      expect(energy(0, 1.8)).toBeLessThan(500);
      expect(energy(2.1, 3.5)).toBeGreaterThan(3000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("QuickTime timecode tracks", () => {
  it("probes and previews an H.264/AAC .mov that has a timecode data track", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-timecode-"));
    try {
      const path = join(dir, "timecode.mov");
      await execFileAsync(tools.ffmpeg, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x90:rate=10",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440",
        "-t",
        "2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-timecode",
        "01:00:00:00",
        path,
      ]);
      const { stdout } = await execFileAsync(tools.ffprobe, [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type",
        "-of",
        "csv=p=0",
        path,
      ]);
      expect(stdout).toContain("data");
      const info = await withFile(path, (fd) => probeReferenceVideo(fd, tools));
      expect(info).toMatchObject({ width: 160, height: 90 });
      const { preview } = await withFile(path, (fd) =>
        renderReferenceVideo(fd, tools),
      );
      expect(preview.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
