import { execFile, spawnSync } from "node:child_process";
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readImageExifOrientation } from "./image-exif-orientation.ts";
import {
  probeReferenceImage,
  probeReferenceVideo,
  renderReferenceImage,
  extractReferenceSpeech,
  renderReferenceVideo,
  streamReferencePlayback,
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

async function collectPlayback(fd: number, startSeconds: number) {
  const { stream, done } = streamReferencePlayback(fd, tools, { startSeconds });
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of stream) {
      expect(Buffer.isBuffer(chunk)).toBe(true);
      chunks.push(chunk);
    }
    await done;
    return Buffer.concat(chunks);
  } finally {
    if (!stream.readableEnded) stream.destroy();
    await done.catch(() => {});
  }
}

// Walk actual top-level MP4 boxes rather than searching arbitrary payload bytes.
function expectFragmentedMp4(bytes: Buffer, minimumFragments: number) {
  const boxes: string[] = [];
  for (let offset = 0; offset < bytes.length;) {
    expect(bytes.length - offset).toBeGreaterThanOrEqual(8);
    const size = bytes.readUInt32BE(offset);
    expect(size).toBeGreaterThanOrEqual(8);
    expect(offset + size).toBeLessThanOrEqual(bytes.length);
    boxes.push(bytes.toString("ascii", offset + 4, offset + 8));
    offset += size;
  }
  expect(boxes.slice(0, 2)).toEqual(["ftyp", "moov"]);
  expect(boxes.filter((box) => box === "moof").length).toBeGreaterThanOrEqual(
    minimumFragments,
  );
  expect(boxes.filter((box) => box === "mdat")).toHaveLength(
    boxes.filter((box) => box === "moof").length,
  );
  for (const [index, box] of boxes.entries()) {
    if (box === "moof") expect(boxes[index + 1]).toBe("mdat");
  }
}

type PlaybackProbe = {
  streams: {
    index: number;
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    pix_fmt?: string;
  }[];
  packets: {
    stream_index: number;
    pts_time?: string;
    duration_time?: string;
  }[];
};

function probePlayback(bytes: Buffer) {
  const result = spawnSync(
    tools.ffprobe,
    [
      "-v",
      "error",
      "-f",
      "mp4",
      "-i",
      "pipe:0",
      "-show_streams",
      "-show_packets",
      "-show_entries",
      "stream=index,codec_type,codec_name,width,height,pix_fmt:packet=stream_index,pts_time,duration_time",
      "-of",
      "json",
    ],
    {
      input: bytes,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const { streams, packets } = JSON.parse(result.stdout) as PlaybackProbe;
  const video = streams.find((stream) => stream.codec_type === "video");
  if (!video) throw new Error("Playback has no video track");
  // Nonseekable fragmented MP4 may omit format.duration. Measure the actual
  // packet presentation timeline, not the initial metadata or decode order.
  const videoPackets = packets.filter(
    (packet) => packet.stream_index === video.index,
  );
  const pts = videoPackets.map((packet) => Number(packet.pts_time));
  expect(pts.length).toBeGreaterThan(0);
  expect(pts.every(Number.isFinite)).toBe(true);
  const end = Math.max(
    ...videoPackets.map((packet) => {
      const duration = Number(packet.duration_time);
      return (
        Number(packet.pts_time) +
        (Number.isFinite(duration) && duration > 0 ? duration : 0.1)
      );
    }),
  );
  return { video, streams, duration: end - Math.min(...pts) };
}

describe("full-length reference playback", () => {
  let dir: string;
  const original = () => join(dir, "prores.mov");

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "research-playback-test-"));
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=640x360:rate=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "40",
      "-c:v",
      "prores_ks",
      "-pix_fmt",
      "yuv422p10le",
      "-threads:v",
      "2",
      "-c:a",
      "pcm_s16le",
      original(),
    ]);
  }, 120_000);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it.each([
    [0, 40],
    [31, 9],
  ] as const)(
    "streams from %is for approximately %is",
    async (start, duration) => {
      const before = (await readdir(dir)).sort();
      const bytes = await withFile(original(), (fd) =>
        collectPlayback(fd, start),
      );
      expectFragmentedMp4(bytes, 2);
      const observed = probePlayback(bytes);
      expect(observed.video).toMatchObject({
        codec_name: "h264",
        pix_fmt: "yuv420p",
        width: 640,
        height: 360,
      });
      expect(observed.streams).toHaveLength(2);
      expect(
        observed.streams.find((stream) => stream.codec_type === "audio")
          ?.codec_name,
      ).toBe("aac");
      expect(Math.abs(observed.duration - duration)).toBeLessThanOrEqual(1);
      expect((await readdir(dir)).sort()).toEqual(before);
    },
    120_000,
  );

  it("downscales an oversized original to bounded even dimensions", async () => {
    const path = join(dir, "oversized.mov");
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1440x800:rate=10",
      "-t",
      "3",
      "-c:v",
      "prores_ks",
      "-pix_fmt",
      "yuv422p10le",
      "-threads:v",
      "2",
      path,
    ]);
    const source = await withFile(path, (fd) => probeReferenceVideo(fd, tools));
    expect(source).toMatchObject({ width: 1440, height: 800 });
    const bytes = await withFile(path, (fd) => collectPlayback(fd, 0));
    expectFragmentedMp4(bytes, 2);
    const { video, duration, streams } = probePlayback(bytes);
    expect(video).toMatchObject({
      codec_name: "h264",
      pix_fmt: "yuv420p",
      width: 1280,
    });
    expect(video.height).toBeDefined();
    expect(video.height!).toBeGreaterThan(0);
    expect(video.height!).toBeLessThanOrEqual(1280);
    expect(video.height! % 2).toBe(0);
    expect(
      Math.abs(video.width! / video.height! - source.width / source.height),
    ).toBeLessThan(0.01);
    expect(streams).toHaveLength(1);
    expect(Math.abs(duration - 3)).toBeLessThanOrEqual(1);
  }, 120_000);
});

function corruptPngExifCrc(valid: Buffer) {
  const corrupt = Buffer.from(valid);
  let offset = 8;
  while (offset + 12 <= corrupt.length) {
    const end = offset + 8 + corrupt.readUInt32BE(offset);
    if (end + 4 > corrupt.length) break;
    const type = corrupt.toString("latin1", offset + 4, offset + 8);
    if (type === "eXIf") {
      corrupt[end] = corrupt[end]! ^ 1;
      return corrupt;
    }
    if (type === "IEND") break;
    offset = end + 4;
  }
  throw new Error("Expected a complete PNG eXIf chunk in fixture");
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
    await writeFile(
      path("bad-exif-crc.png"),
      corruptPngExifCrc(await readFile(path("exif.png"))),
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

  it("renders a portrait poster for a rotated video", async () => {
    const { thumbnail } = await withFile(path("rotated.mp4"), (fd) =>
      renderReferenceVideo(fd, tools),
    );
    const { width, height } = await sharp(thumbnail).metadata();
    expect(height).toBeGreaterThan(width!);
  }, 60_000);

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

  it("reads orientation 6 only when the PNG eXIf CRC is valid", async () => {
    const readOrientation = (name: string) =>
      withFile(path(name), async (fd) => readImageExifOrientation(fd));
    expect(await readOrientation("exif.png")).toBe(6);
    expect(await readOrientation("bad-exif-crc.png")).toBe(1);
  });

  it("stores coded dimensions for a bad PNG eXIf CRC", async () => {
    expect(
      await withFile(path("bad-exif-crc.png"), (fd) =>
        probeReferenceImage(fd, tools),
      ),
    ).toMatchObject({ width: 480, height: 240, format: "png" });
  }, 30_000);

  it("renders unrotated pixels for a bad PNG eXIf CRC", async () => {
    const thumbnail = await withFile(path("bad-exif-crc.png"), (fd) =>
      renderReferenceImage(fd, tools),
    );
    const { data, info } = await sharp(thumbnail)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 320, height: 160, channels: 3 });
    const pixel = (x: number) => {
      const at = (Math.floor(info.height / 2) * info.width + x) * info.channels;
      return [data[at]!, data[at + 1]!, data[at + 2]!];
    };
    const left = pixel(Math.floor(info.width * 0.25));
    const right = pixel(Math.floor(info.width * 0.75));
    expect(left[0]).toBeGreaterThan(150);
    expect(left[2]).toBeLessThan(100);
    expect(right[2]).toBeGreaterThan(150);
    expect(right[0]).toBeLessThan(100);
  }, 30_000);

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
