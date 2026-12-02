import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { prepareReferenceAudio } from "./library-audio-media.ts";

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
