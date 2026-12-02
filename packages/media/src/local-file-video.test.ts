import { execFile } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  probeReferenceImage,
  probeReferenceVideo,
  renderReferenceImage,
  renderReferenceVideo,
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
