import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  MaxAudioBytes,
  MaxAudioDurationMs,
  MaxSpeechWavBytes,
} from "@research-video/contracts";
import { extractReferenceSpeech } from "@research-video/media/local-file-video";
import { SpawnCommandRunner } from "./captions-local.ts";
import { decodeAudio, prepareReferenceAudio } from "./library-audio-media.ts";
import { createLibraryAudioTranscriber } from "./library-audio-speech.ts";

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

// FFmpeg may add metadata chunks before PCM data; inspect chunk boundaries
// rather than assuming its WAV uses the canonical 44-byte header.
function expectFullSpeechWav(wav: Buffer) {
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
  expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
  let formatSeen = false;
  let dataSeen = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const kind = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    expect(start + size).toBeLessThanOrEqual(wav.length);
    if (kind === "fmt ") {
      expect(size).toBeGreaterThanOrEqual(16);
      expect(wav.readUInt16LE(start)).toBe(1);
      expect(wav.readUInt16LE(start + 2)).toBe(1);
      expect(wav.readUInt32LE(start + 4)).toBe(16_000);
      expect(wav.readUInt32LE(start + 8)).toBe(32_000);
      expect(wav.readUInt16LE(start + 12)).toBe(2);
      expect(wav.readUInt16LE(start + 14)).toBe(16);
      formatSeen = true;
    } else if (kind === "data") {
      // Independent literal for exactly 1800 seconds of 16-bit mono PCM.
      expect(size).toBe(57_600_000);
      let peak = 0;
      for (let i = start + size - 32_000; i < start + size; i += 2) {
        peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
      }
      expect(peak).toBeGreaterThan(1000);
      dataSeen = true;
    }
    offset = start + size + (size % 2);
  }
  expect(formatSeen).toBe(true);
  expect(dataSeen).toBe(true);
}

it("extracts a 30-minute video and passes the full 16 kHz mono WAV to Whisper", async () => {
  const path = join(dir, "thirty-minute-video.mkv");
  const durationMs = 1_800_000;
  expect(MaxAudioDurationMs).toBe(durationMs);
  // Lossless PCM avoids encoder priming/padding at the exact duration limit.
  await execFileAsync(
    ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=64x64:rate=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=16000:duration=1800",
      "-t",
      "1800",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "pcm_s16le",
      path,
    ],
    { timeout: 60_000 },
  );
  const handle = await open(path, "r");
  let extracted: Buffer;
  try {
    extracted = await extractReferenceSpeech(
      handle.fd,
      {
        ffmpeg,
        ffprobe: process.env.FFPROBE_PATH ?? "ffprobe",
      },
      durationMs,
    );
  } finally {
    await handle.close();
    await rm(path, { force: true });
  }
  expect(extracted.byteLength).toBeGreaterThan(MaxAudioBytes);
  expect(extracted.byteLength).toBeLessThanOrEqual(MaxSpeechWavBytes);
  expectFullSpeechWav(extracted);
  await expect(decodeAudio(extracted, 16_000, ffmpeg)).rejects.toThrow(
    /exceeds the 50 MiB upload limit/,
  );

  // Fake only the external Whisper command: the real transcriber must decode
  // the extracted audio, construct PCM WAV stdin, and parse Whisper's JSON.
  const run = vi
    .spyOn(SpawnCommandRunner.prototype, "run")
    .mockImplementation(async (executable, args) => {
      expect(executable).toBe("fixture-whisper");
      const outputIndex = args.indexOf("-of");
      expect(outputIndex).toBeGreaterThanOrEqual(0);
      const outputBase = args[outputIndex + 1]!;
      await writeFile(
        outputBase + ".json",
        JSON.stringify({
          result: { language: "en" },
          transcription: [
            {
              offsets: { from: 1_798_500, to: 1_799_500 },
              text: "Synthetic cue",
            },
          ],
        }),
      );
      return { stdout: "", stderr: "" };
    });
  try {
    const transcribe = createLibraryAudioTranscriber({
      executable: "fixture-whisper",
      modelPath: "fixture-model.bin",
      modelName: "fixture",
      ffmpeg,
    });
    const transcript = await transcribe(randomUUID(), extracted, durationMs);
    expect(run).toHaveBeenCalledTimes(1);
    const [executable, args, opts] = run.mock.calls[0]!;
    expect(executable).toBe("fixture-whisper");
    const inputIndex = args.indexOf("-f");
    expect(inputIndex).toBeGreaterThanOrEqual(0);
    expect(args[inputIndex + 1]).toBe("-");
    expect(args).toContain("-ojf");
    const input = opts?.stdin;
    expect(input).toBeDefined();
    if (!input) throw new Error("Missing Whisper WAV stdin");
    const wav = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    expect(wav.length).toBe(57_600_044);
    expect(wav.length).toBeGreaterThan(MaxAudioBytes);
    expect(wav.length).toBeLessThanOrEqual(MaxSpeechWavBytes);
    expect(wav.toString("ascii", 12, 16)).toBe("fmt ");
    expect(wav.toString("ascii", 36, 40)).toBe("data");
    expectFullSpeechWav(wav);
    expect(transcript).toMatchObject({
      audioSha256: createHash("sha256").update(extracted).digest("hex"),
      language: "en",
      model: "fixture",
      segments: [
        { startMs: 1_798_500, endMs: 1_799_500, text: "Synthetic cue" },
      ],
    });
  } finally {
    run.mockRestore();
  }
}, 180_000);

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
