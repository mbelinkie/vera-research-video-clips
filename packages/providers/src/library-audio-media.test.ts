import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  MaxAudioBytes,
  MaxAudioDurationMs,
  MaxSpeechWavBytes,
} from "@research-video/contracts";
import { decodeAudio, prepareReferenceAudio } from "./library-audio-media.ts";

const execFileAsync = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "research-audio-media-test-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("decodes an M4A whose moov atom follows the media data", async () => {
  const path = join(dir, "tail-moov.m4a");
  // No +faststart: the muxer writes moov after mdat, so the demuxer must seek.
  await execFileAsync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=120",
    "-c:a",
    "aac",
    path,
  ]);
  const bytes = await readFile(path);
  expect(bytes.indexOf("moov")).toBeGreaterThan(bytes.indexOf("mdat"));
  const decoded = await prepareReferenceAudio(bytes, ffmpeg);
  expect(decoded.mimeType).toBe("audio/mp4");
  expect(decoded.durationMs).toBeGreaterThan(119_000);
  expect(decoded.durationMs).toBeLessThan(121_000);
});

async function make(name: string, args: string[]) {
  const path = join(dir, name);
  await execFileAsync(ffmpeg, ["-v", "error", ...args, path]);
  return readFile(path);
}

it("accepts an AAC M4A with embedded PNG cover art but refuses a real video track", async () => {
  const cover = join(dir, "cover.png");
  await execFileAsync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    cover,
  ]);
  const withCover = await make("cover.m4a", [
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-i",
    cover,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-c:a",
    "aac",
    "-c:v",
    "png",
    "-disposition:v:0",
    "attached_pic",
  ]);
  const decoded = await prepareReferenceAudio(withCover, ffmpeg);
  expect(decoded.durationMs).toBeGreaterThan(1800);

  const withVideo = await make("video.mp4", [
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=64x64:rate=10",
    "-t",
    "2",
    "-c:a",
    "aac",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
  ]);
  await expect(prepareReferenceAudio(withVideo, ffmpeg)).rejects.toThrow(
    /video/i,
  );
});

it("fits a 30-minute 16 kHz mono WAV under the speech cap, above the upload cap", async () => {
  const wavBytes = 44 + (MaxAudioDurationMs / 1000) * 16_000 * 2;
  expect(wavBytes).toBeGreaterThan(MaxAudioBytes);
  expect(MaxSpeechWavBytes).toBeGreaterThanOrEqual(wavBytes);
  // Passes the size gate (fails later, on format), unlike the 50 MiB default.
  await expect(
    decodeAudio(Buffer.alloc(wavBytes), 16_000, undefined, MaxSpeechWavBytes),
  ).rejects.not.toThrow(/exceeds/);
  await expect(decodeAudio(Buffer.alloc(wavBytes), 16_000)).rejects.toThrow(
    /exceeds the 50 MiB/,
  );
});

it("rejects over-cap speech audio with an actionable message", async () => {
  await expect(
    decodeAudio(
      Buffer.alloc(MaxSpeechWavBytes + 1),
      16_000,
      undefined,
      MaxSpeechWavBytes,
    ),
  ).rejects.toThrow(/exceeds the .* MiB.*shorter/);
});
