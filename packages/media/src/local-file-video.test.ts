import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fstatSync, readSync } from "node:fs";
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
import { LocalFileVideoPreviewMaxBytes } from "@research-video/contracts";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readImageExifOrientation } from "./image-exif-orientation.ts";
import { SpawnMediaCommandRunner } from "./index.ts";
import {
  probeReferenceImage,
  probeReferenceVideo,
  renderReferenceImage,
  extractReferenceSpeech,
  renderReferenceVideo,
  streamReferencePlayback,
  verifyReferencePreview,
} from "./local-file-video.ts";

const execFileAsync = promisify(execFile);
// Observe the actual subprocess and argv, never replace FFmpeg with a mock.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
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

async function bounded<T>(promise: Promise<T>, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Playback did not settle")),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Keep ownership of the test's own subprocess even if a regression causes
// done to settle too early or never settle. Never kill any unrelated process.
async function withPlaybackChild(
  fd: number,
  options: Parameters<typeof streamReferencePlayback>[2],
  work: (
    playback: ReturnType<typeof streamReferencePlayback>,
    child: ReturnType<typeof spawn>,
  ) => Promise<void>,
  executable = tools.ffmpeg,
) {
  const playback = streamReferencePlayback(
    fd,
    { ...tools, ffmpeg: executable },
    options,
  );
  const child = vi.mocked(spawn).mock.results.at(-1)?.value;
  if (!child) throw new Error("Expected a real playback child");
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  try {
    await work(playback, child);
  } finally {
    playback.stream.destroy();
    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    )
      child.kill("SIGKILL");
    await bounded(closed);
    await bounded(playback.done.catch(() => {}));
  }
}

function expectReaped(child: ReturnType<typeof spawn>) {
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(child.pid).toBeDefined();
  expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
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

  it.each(["abort", "destroy", "destroy with error"] as const)(
    "reaps a real FFmpeg child after midstream %s without closing the caller's fd",
    async (action) => {
      const controller = new AbortController();
      await withFile(original(), async (fd) => {
        const before = fstatSync(fd);
        const header = Buffer.alloc(16);
        expect(readSync(fd, header, 0, header.length, 0)).toBe(header.length);
        await withPlaybackChild(
          fd,
          { startSeconds: 0, signal: controller.signal },
          async ({ stream, done }, child) => {
            // Wait for real bytes, then stop reading so a full-length
            // transcode cannot race to completion before cancellation.
            await bounded(once(stream, "readable"));
            const first = stream.read(8) as Buffer | null;
            expect(first?.toString("ascii", 4)).toBe("ftyp");
            expect(child.exitCode).toBeNull();
            expect(child.signalCode).toBeNull();
            const reason =
              action === "abort"
                ? /Playback canceled/
                : action === "destroy"
                  ? /Playback stream closed before completion/
                  : /consumer failed/;
            const rejected = expect(bounded(done)).rejects.toThrow(reason);
            if (action === "abort") controller.abort();
            else if (action === "destroy") stream.destroy();
            else stream.destroy(new Error("consumer failed"));
            await rejected;
            expect(stream.destroyed).toBe(true);
            expectReaped(child);
          },
        );
        expect(fstatSync(fd)).toMatchObject({
          ino: before.ino,
          size: before.size,
        });
        const after = Buffer.alloc(header.length);
        expect(readSync(fd, after, 0, after.length, 0)).toBe(after.length);
        expect(after).toEqual(header);
      });
    },
    40_000,
  );

  it("escalates to SIGKILL if a subprocess ignores SIGTERM", async () => {
    // A real, deterministic child which installs its signal handler before
    // emitting readiness. Real FFmpeg cancellation is exercised separately.
    const executable = join(dir, "ignore-term.cjs");
    await writeFile(
      executable,
      "#!/usr/bin/env node\nprocess.on('SIGTERM', () => {});\nprocess.stdout.write('ready');\nsetInterval(() => {}, 1000);\n",
      { mode: 0o700 },
    );
    const controller = new AbortController();
    await withFile(original(), (fd) =>
      withPlaybackChild(
        fd,
        { startSeconds: 0, signal: controller.signal },
        async ({ stream, done }, child) => {
          await bounded(once(stream, "readable"));
          expect(stream.read()?.toString()).toBe("ready");
          const rejected = expect(bounded(done)).rejects.toThrow(
            /Playback canceled/,
          );
          controller.abort();
          await rejected;
          expect(child.signalCode).toBe("SIGKILL");
          expectReaped(child);
        },
        executable,
      ),
    );
  }, 40_000);

  it("does not treat a canceled child that exits zero as successful playback", async () => {
    const executable = join(dir, "clean-term.cjs");
    await writeFile(
      executable,
      "#!/usr/bin/env node\nprocess.on('SIGTERM', () => process.exit(0));\nprocess.stdout.write('ready');\nsetInterval(() => {}, 1000);\n",
      { mode: 0o700 },
    );
    await withFile(original(), (fd) =>
      withPlaybackChild(
        fd,
        { startSeconds: 0 },
        async ({ stream, done }, child) => {
          await bounded(once(stream, "readable"));
          expect(stream.read()?.toString()).toBe("ready");
          const rejected = expect(bounded(done)).rejects.toThrow(
            /Playback stream closed before completion/,
          );
          stream.destroy();
          await rejected;
          expect(child.exitCode).toBe(0);
          expectReaped(child);
        },
        executable,
      ),
    );
  }, 40_000);

  it("reports failure after partial output and drains diagnostics without exposing them", async () => {
    const executable = join(dir, "partial-output.cjs");
    await writeFile(
      executable,
      "#!/usr/bin/env node\nprocess.stdout.write('partial');\nprocess.stderr.write('private-source-metadata '.repeat(50000), () => { process.exitCode = 7; });\n",
      { mode: 0o700 },
    );
    await withFile(original(), (fd) =>
      withPlaybackChild(
        fd,
        { startSeconds: 0 },
        async ({ stream, done }, child) => {
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          await expect(bounded(done)).rejects.toThrow(
            "Playback transcode failed (7): FFmpeg reported an error.",
          );
          expect(Buffer.concat(chunks).toString()).toBe("partial");
          expect(child.exitCode).toBe(7);
          expectReaped(child);
        },
        executable,
      ),
    );
  }, 40_000);

  it("rejects invalid offsets, bad executables and pre-aborted signals before spawn", async () => {
    await withFile(original(), async (fd) => {
      const calls = vi.mocked(spawn).mock.calls.length;
      for (const startSeconds of [-1, NaN, Infinity, -Infinity, 1e21]) {
        expect(() =>
          streamReferencePlayback(fd, tools, { startSeconds }),
        ).toThrow(/Invalid playback start time/);
      }
      for (const ffmpeg of ["", "  ", "ffmpeg\0invalid"]) {
        expect(() =>
          streamReferencePlayback(
            fd,
            { ...tools, ffmpeg },
            { startSeconds: 0 },
          ),
        ).toThrow(/Media provider executable is invalid/);
      }
      expect(() =>
        streamReferencePlayback(fd, tools, {
          startSeconds: 0,
          signal: AbortSignal.abort(),
        }),
      ).toThrow(/Playback canceled/);
      expect(vi.mocked(spawn).mock.calls).toHaveLength(calls);
      expect(fstatSync(fd).size).toBeGreaterThan(0);
    });
  });

  it("rejects an unavailable executable and closes the stream", async () => {
    await withFile(original(), (fd) =>
      withPlaybackChild(
        fd,
        { startSeconds: 0 },
        async ({ stream, done }, child) => {
          await expect(bounded(done)).rejects.toThrow(
            /Could not run the configured playback command/,
          );
          expect(stream.destroyed).toBe(true);
          expect(child.pid).toBeUndefined();
          expect(fstatSync(fd).size).toBeGreaterThan(0);
        },
        join(dir, "missing-executable"),
      ),
    );
  }, 40_000);

  it.each(["corrupt.mov", "audio-only.mov", "forbidden.avi"])(
    "rejects %s without leaving a subprocess",
    async (name) => {
      const path = join(dir, name);
      if (name === "corrupt.mov") {
        await writeFile(path, "not media");
      } else {
        await execFileAsync(tools.ffmpeg, [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          name === "audio-only.mov"
            ? "sine=duration=1"
            : "testsrc2=size=64x64:rate=10:duration=1",
          ...(name === "audio-only.mov"
            ? ["-c:a", "pcm_s16le"]
            : ["-c:v", "mpeg4"]),
          path,
        ]);
      }
      if (name === "forbidden.avi") {
        // Valid video in a container deliberately excluded by admission.
        const { stdout } = await execFileAsync(tools.ffprobe, [
          "-v",
          "error",
          "-show_entries",
          "format=format_name:stream=codec_type",
          "-of",
          "json",
          path,
        ]);
        expect(JSON.parse(stdout)).toMatchObject({
          format: { format_name: "avi" },
          streams: [{ codec_type: "video" }],
        });
      }
      const before = (await readdir(dir)).sort();
      await withFile(path, (fd) =>
        withPlaybackChild(
          fd,
          { startSeconds: 0 },
          async ({ stream, done }, child) => {
            stream.resume();
            await expect(bounded(done)).rejects.toThrow(
              /Playback transcode failed/,
            );
            expectReaped(child);
            expect(child.exitCode).not.toBe(0);
            expect(fstatSync(fd).size).toBeGreaterThan(0);
          },
        ),
      );
      expect((await readdir(dir)).sort()).toEqual(before);
    },
    40_000,
  );

  it("uses only guarded descriptor input and a fragmented MP4 stdout destination", async () => {
    const before = (await readdir(dir)).sort();
    await withFile(original(), async (fd) => {
      const sourceStat = fstatSync(fd);
      const bytes = await collectPlayback(fd, 39);
      expectFragmentedMp4(bytes, 1);
      expect(vi.mocked(spawn).mock.lastCall).toEqual([
        tools.ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-max_alloc",
          "67108864",
          "-protocol_whitelist",
          "fd",
          "-format_whitelist",
          "mov,matroska,webm",
          "-ss",
          "39.000000",
          "-i",
          "fd:",
          "-map",
          "0:V:0",
          "-map",
          "0:a:0?",
          "-map_metadata",
          "-1",
          "-map_chapters",
          "-1",
          "-vf",
          expect.stringContaining("min(1280,iw)"),
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-pix_fmt",
          "yuv420p",
          "-crf",
          "23",
          "-maxrate",
          "4M",
          "-bufsize",
          "8M",
          "-force_key_frames",
          "expr:gte(t,n_forced*2)",
          "-c:a",
          "aac",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof",
          "-f",
          "mp4",
          "pipe:1",
        ],
        {
          shell: false,
          stdio: [fd, "pipe", "pipe"],
          env: {
            PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
            LC_ALL: "C",
          },
        },
      ]);
      expect(fstatSync(fd)).toMatchObject({
        ino: sourceStat.ino,
        size: sourceStat.size,
      });
    });
    expect((await readdir(dir)).sort()).toEqual(before);
  }, 40_000);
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
