import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  AudioPeakCount,
  AudioWaveformDetailCount,
  decodeAudioWaveformDetail,
  AudioPreviewLimitMs,
  MaxAudioBytes,
  MaxAudioDurationMs,
  MaxSpeechWavBytes,
} from "@research-video/contracts";
import { extractReferenceSpeech } from "@research-video/media/local-file-video";
import { SpawnCommandRunner } from "./captions-local.ts";
import {
  decodeAudio,
  monoPcmWave,
  prepareReferenceAudio,
  prepareReferenceAudioFile,
  type WithVerifiedAudioFile,
} from "./library-audio-media.ts";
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

async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function fixtureFile(
  path: string,
  opened: number[] = [],
): WithVerifiedAudioFile {
  return async (work) => {
    const file = await open(path, "r");
    opened.push(file.fd);
    try {
      return await work(file);
    } finally {
      await file.close();
    }
  };
}

async function prepareFile(
  path: string,
  opened: number[] = [],
  signal = new AbortController().signal,
) {
  return prepareReferenceAudioFile(
    fixtureFile(path, opened),
    await fileHash(path),
    ffmpeg,
    signal,
  );
}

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
  const passes: number[] = [];
  expect(await prepareFile(path, passes)).toEqual(decoded);
  expect(passes).toHaveLength(3); // prefix, video inspection, decode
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
  expect(await prepareFile(join(dir, "cover.m4a"))).toEqual(decoded);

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
  await expect(prepareFile(join(dir, "video.mp4"))).rejects.toThrow(/video/i);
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

it("derives a bounded preview and whole-source peaks from a large seekable WAV", async () => {
  const path = join(dir, "large.wav");
  await execFileAsync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=300",
    "-ac",
    "2",
    "-c:a",
    "pcm_s16le",
    path,
  ]);
  expect((await stat(path)).size).toBeGreaterThan(MaxAudioBytes);
  const passes: number[] = [];
  const result = await prepareFile(path, passes);
  expect(passes).toHaveLength(2);
  expect(result.durationMs).toBe(300_000);
  expect(result.mimeType).toBe("audio/wav");
  expect(result.peaks).toHaveLength(AudioPeakCount);
  expect(result.peaks.every((peak) => peak > 0 && peak <= 1)).toBe(true);
  const detail = decodeAudioWaveformDetail(result.waveformDetail);
  expect(detail).toHaveLength(AudioWaveformDetailCount);
  expect(detail.every((peak) => peak > 0 && peak <= 1)).toBe(true);
  expect(result.preview.length).toBe(44 + AudioPreviewLimitMs * 16);
}, 30_000);

it.each([1, 8000])(
  "keeps an already normalized %i-sample preview distinct from the original",
  async (samples) => {
    const path = join(dir, `tiny-${samples}.wav`);
    const bytes = monoPcmWave(Buffer.alloc(samples * 2), 8000);
    await writeFile(path, bytes);
    const result = await prepareFile(path);
    expect(result.preview.equals(bytes)).toBe(false);
    expect(result).toEqual(await prepareReferenceAudio(bytes, ffmpeg));
    expect(result.preview.length).toBe(samples === 1 ? 46 : bytes.length - 2);
  },
);

it("refuses over-duration reference audio even with a small original", async () => {
  const path = join(dir, "too-long.wav");
  await execFileAsync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=8000:cl=mono",
    "-t",
    "1801",
    "-c:a",
    "pcm_s16le",
    path,
  ]);
  expect((await stat(path)).size).toBeLessThan(MaxAudioBytes);
  await expect(prepareFile(path)).rejects.toThrow(/30 minutes/);
}, 30_000);

it("does not open a descriptor after cancellation", async () => {
  const controller = new AbortController();
  const reason = new Error("fixture cancelled");
  controller.abort(reason);
  const withFile: WithVerifiedAudioFile = async () => {
    throw new Error("unexpected open");
  };
  await expect(
    prepareReferenceAudioFile(withFile, "unused", ffmpeg, controller.signal),
  ).rejects.toBe(reason);
});

it("refuses oversized decoder output before accepting PCM", async () => {
  const path = join(dir, "oversized-output.wav");
  await writeFile(path, monoPcmWave(Buffer.alloc(16_000), 8000));
  const executable = join(dir, "oversized-decoder");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const chunk = Buffer.alloc(1024 * 1024);
let remaining = 29;
process.stdout.on("error", () => process.exit(1));
function send() {
  if (!remaining--) return;
  process.stdout.write(chunk, send);
}
send();
`,
    { mode: 0o700 },
  );
  await expect(
    prepareReferenceAudioFile(
      fixtureFile(path),
      await fileHash(path),
      executable,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/output limit/);
}, 15_000);

it("terminates a running descriptor decoder before the caller closes its handle", async () => {
  const path = join(dir, "abort.wav");
  await writeFile(path, monoPcmWave(Buffer.alloc(16_000), 8000));
  const executable = join(dir, "abort-decoder");
  const ready = join(dir, "decoder-ready");
  const stopped = join(dir, "decoder-stopped");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs = require("node:fs");
if (!fs.fstatSync(0).isFile()) process.exit(1);
const args = process.argv.slice(2);
if (args[args.indexOf("-protocol_whitelist")+1] !== "fd" || args[args.indexOf("-i")+1] !== "fd:") process.exit(1);
process.on("SIGTERM", () => {
  setTimeout(() => { fs.writeFileSync(${JSON.stringify(stopped)}, "stopped"); process.exit(0); }, 100);
});
fs.writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 100);
`,
    { mode: 0o700 },
  );
  const controller = new AbortController();
  const reason = new Error("stop running decoder");
  let passes = 0;
  const withFile: WithVerifiedAudioFile = async (work) => {
    const file = await open(path);
    const pass = ++passes;
    try {
      return await work(file);
    } finally {
      try {
        if (pass === 2 && controller.signal.aborted)
          expect(await readFile(stopped, "utf8")).toBe("stopped");
      } finally {
        await file.close();
      }
    }
  };
  const pending = prepareReferenceAudioFile(
    withFile,
    await fileHash(path),
    executable,
    controller.signal,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await vi.waitFor(
      async () => expect(await readFile(ready, "utf8")).toBe("ready"),
      { timeout: 5000 },
    );
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(passes).toBe(2);
  } finally {
    controller.abort(reason);
    await pending;
  }
}, 15_000);
