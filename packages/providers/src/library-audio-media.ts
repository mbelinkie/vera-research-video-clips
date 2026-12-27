import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AudioPeakCount,
  AudioWaveformDetailCount,
  encodeAudioWaveformDetail,
  AudioPreviewLimitMs,
  MaxAudioBytes,
  MaxAudioDurationMs,
} from "@research-video/contracts";

const PCM_SAMPLE_RATE = 8_000;
const PCM_BYTES_PER_SAMPLE = 2;
const MAX_AUDIO_SECONDS = MaxAudioDurationMs / 1_000;
// Decode a small amount past the accepted duration so an input that is just
// over the limit cannot be mistaken for a valid, exactly-limit recording.
const DURATION_PROBE_GRACE_SECONDS = 0.5;
const FFMPEG_TIMEOUT_MS = 60_000;
const MAX_FFMPEG_ALLOCATION_BYTES = 64 * 1024 * 1024;
const MAX_PROCESS_STDERR_BYTES = 64 * 1024;
const VIDEO_PROBE_STDOUT_BYTES = 64 * 1024;

type PublicAudioMimeType =
  | "audio/mpeg"
  | "audio/wav"
  | "audio/mp4"
  | "audio/ogg"
  | "audio/flac"
  | "audio/webm";

type AudioFormat = {
  demuxer: "mp3" | "wav" | "mp4" | "ogg" | "flac" | "matroska,webm";
  mimeType: PublicAudioMimeType;
  /** Containers that can carry video must be checked before audio decoding. */
  mayContainVideo: boolean;
};

type AudioInput =
  | { kind: "buffer"; bytes: Buffer; path?: string }
  | { kind: "descriptor"; fd: number };

/** The caller opens, verifies and closes a fresh original for every pass. */
export type WithVerifiedAudioFile = <T>(
  work: (file: FileHandle) => Promise<T>,
) => Promise<T>;
type WithInput = <T>(work: (input: AudioInput) => Promise<T>) => Promise<T>;

type ProcessResult = {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  outputLimitExceeded: boolean;
};

/** A supplied asset is not a supported, bounded audio recording. */
export class InvalidAudio extends Error {
  readonly code = "invalid_audio";

  constructor(message = "The supplied file is not a supported audio asset.") {
    super(message);
    this.name = "InvalidAudio";
  }
}

export async function preparePublicAudio(bytes: Buffer): Promise<{
  durationMs: number;
  peaks: number[];
  waveformDetail: string;
  mimeType: PublicAudioMimeType;
}> {
  const { pcm, durationMs, mimeType } = await decodeAudio(
    bytes,
    PCM_SAMPLE_RATE,
  );
  return {
    durationMs,
    ...waveform(pcm),
    mimeType,
  };
}

export function monoPcmWave(pcm: Buffer, sampleRate: number) {
  const wav = Buffer.allocUnsafe(44 + pcm.length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

export async function prepareReferenceAudio(bytes: Buffer, executable: string) {
  const { pcm, durationMs, mimeType } = await decodeAudio(
    bytes,
    PCM_SAMPLE_RATE,
    executable,
  );
  return referencePreview(pcm, durationMs, mimeType, (preview) =>
    preview.equals(bytes),
  );
}

export async function prepareReferenceAudioFile(
  withFile: WithVerifiedAudioFile,
  originalSha256: string,
  executable: string,
  signal: AbortSignal,
) {
  const { pcm, durationMs, mimeType } = await decodeReferenceAudioFile(
    withFile,
    PCM_SAMPLE_RATE,
    executable,
    signal,
  );
  return referencePreview(
    pcm,
    durationMs,
    mimeType,
    (preview) =>
      createHash("sha256").update(preview).digest("hex") === originalSha256,
  );
}

function referencePreview(
  pcm: Buffer,
  durationMs: number,
  mimeType: PublicAudioMimeType,
  isOriginal: (preview: Buffer) => boolean,
) {
  const samples = pcm.subarray(0, AudioPreviewLimitMs * 16);
  let preview = monoPcmWave(samples, PCM_SAMPLE_RATE);
  if (isOriginal(preview)) {
    if (samples.length > 2)
      preview = monoPcmWave(samples.subarray(0, -2), PCM_SAMPLE_RATE);
    else preview[44] = (preview[44] ?? 0) ^ 1;
  }
  return {
    durationMs,
    mimeType,
    ...waveform(pcm),
    preview,
  };
}

export async function decodeAudio(
  bytes: Buffer,
  sampleRate: number,
  executable?: string,
  maxBytes: number = MaxAudioBytes,
) {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
    throw new InvalidAudio("The audio upload is empty or malformed.");
  }
  if (bytes.byteLength > maxBytes) {
    const mib = Math.round(maxBytes / 1024 / 1024);
    throw new InvalidAudio(
      maxBytes === MaxAudioBytes
        ? `This audio exceeds the ${mib} MiB upload limit.`
        : `This audio exceeds the ${mib} MiB limit. Use a shorter recording (30 minutes or less).`,
    );
  }

  const format = detectFormat(bytes);
  if (!format) {
    throw new InvalidAudio(
      "Unsupported audio format. Upload MP3, WAV, MP4/M4A, OGG, FLAC or WebM audio.",
    );
  }

  // MP4/M4A may keep its index (moov) after the media data, so the demuxer
  // must seek. Give it a private copy of the already verified bytes; stdin
  // cannot seek. Other containers stream fine.
  if (format.demuxer === "mp4") {
    const dir = await mkdtemp(join(tmpdir(), "research-audio-"));
    try {
      const path = join(dir, "input.mp4");
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      return await decodeVerified(
        (work) => work({ kind: "buffer", bytes, path }),
        format,
        sampleRate,
        executable,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return decodeVerified(
    (work) => work({ kind: "buffer", bytes }),
    format,
    sampleRate,
    executable,
  );
}

export async function decodeReferenceAudioFile(
  withFile: WithVerifiedAudioFile,
  sampleRate: 8000 | 16000,
  executable: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const format = await withFile(async (file) => {
    // A bounded positional read preserves both MPEG sniffing lookahead and
    // the descriptor offset. The original itself is never buffered.
    const prefix = Buffer.allocUnsafe(64 * 1024 + 2);
    let offset = 0;
    while (offset < prefix.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        prefix,
        offset,
        prefix.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return detectFormat(prefix.subarray(0, offset));
  });
  signal.throwIfAborted();
  if (!format) throw new InvalidAudio("Unsupported audio format.");
  return decodeVerified(
    (work) => withFile((file) => work({ kind: "descriptor", fd: file.fd })),
    format,
    sampleRate,
    executable,
    signal,
  );
}

async function decodeVerified(
  withInput: WithInput,
  format: AudioFormat,
  sampleRate: number,
  executable: string | undefined,
  signal?: AbortSignal,
) {
  if (format.mayContainVideo)
    await withInput((input) => rejectVideo(input, format, executable, signal));

  const result = await withInput((input) =>
    runFfmpeg(
      [
        ...commonInputArgs(format, input),
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-ac",
        "1",
        "-ar",
        String(sampleRate),
        "-t",
        String(MAX_AUDIO_SECONDS + DURATION_PROBE_GRACE_SECONDS),
        "-f",
        "s16le",
        "pipe:1",
      ],
      input,
      Math.ceil(
        (MAX_AUDIO_SECONDS + DURATION_PROBE_GRACE_SECONDS) *
          sampleRate *
          PCM_BYTES_PER_SAMPLE,
      ),
      executable,
      signal,
    ),
  );

  signal?.throwIfAborted();
  if (result.timedOut || result.outputLimitExceeded) {
    throw new InvalidAudio(
      result.timedOut
        ? "Audio decoding exceeded the processing time limit."
        : "Audio decoding exceeded the output limit.",
    );
  }
  if (result.code !== 0) {
    throw new InvalidAudio("The audio could not be decoded.");
  }
  if (result.stdout.byteLength === 0 || result.stdout.byteLength % 2 !== 0) {
    throw new InvalidAudio("The audio contains no decodable samples.");
  }

  const sampleCount = result.stdout.byteLength / PCM_BYTES_PER_SAMPLE;
  if (sampleCount > (MaxAudioDurationMs * sampleRate) / 1000) {
    throw new InvalidAudio("Audio duration cannot exceed 30 minutes.");
  }
  const durationMs = Math.max(
    1,
    Math.round((sampleCount * 1_000) / sampleRate),
  );
  if (durationMs > MaxAudioDurationMs) {
    throw new InvalidAudio("Audio duration cannot exceed 30 minutes.");
  }

  return {
    durationMs,
    pcm: result.stdout,
    mimeType: format.mimeType,
  };
}

function detectFormat(bytes: Buffer): AudioFormat | undefined {
  const head = bytes.subarray(0, 12);
  const firstFour = head.subarray(0, 4).toString("latin1");

  if (
    (firstFour === "RIFF" || firstFour === "RIFX" || firstFour === "RF64") &&
    head.subarray(8, 12).toString("latin1") === "WAVE"
  ) {
    return { demuxer: "wav", mimeType: "audio/wav", mayContainVideo: false };
  }
  if (firstFour === "fLaC") {
    return { demuxer: "flac", mimeType: "audio/flac", mayContainVideo: false };
  }
  if (firstFour === "OggS") {
    return { demuxer: "ogg", mimeType: "audio/ogg", mayContainVideo: true };
  }
  if (firstFour === "\x1aE\xdf\xa3") {
    return {
      demuxer: "matroska,webm",
      mimeType: "audio/webm",
      mayContainVideo: true,
    };
  }
  if (head.subarray(4, 8).toString("latin1") === "ftyp") {
    return { demuxer: "mp4", mimeType: "audio/mp4", mayContainVideo: true };
  }
  if (looksLikeMpegAudio(bytes)) {
    return { demuxer: "mp3", mimeType: "audio/mpeg", mayContainVideo: false };
  }
  return undefined;
}

function looksLikeMpegAudio(bytes: Buffer): boolean {
  if (bytes.subarray(0, 3).toString("latin1") === "ID3") return true;

  // Do not scan an entire upload just to classify it. An MPEG frame must be
  // near the front for FFmpeg's MP3 demuxer to accept the stream anyway.
  const limit = Math.min(bytes.byteLength - 1, 64 * 1024);
  for (let offset = 0; offset < limit; offset++) {
    const first = bytes[offset] ?? -1;
    const second = bytes[offset + 1] ?? -1;
    if (first !== 0xff || (second & 0xe0) !== 0xe0) continue;

    const version = (second >> 3) & 0x03;
    const layer = (second >> 1) & 0x03;
    const third = bytes[offset + 2] ?? -1;
    const bitrate = (third >> 4) & 0x0f;
    const sampleRate = (third >> 2) & 0x03;
    if (
      version !== 0x01 &&
      layer !== 0 &&
      bitrate !== 0 &&
      bitrate !== 0x0f &&
      sampleRate !== 0x03
    ) {
      return true;
    }
  }
  return false;
}

function commonInputArgs(format: AudioFormat, input: AudioInput): string[] {
  const inputPath = input.kind === "buffer" ? input.path : undefined;
  // Reference inputs inherit only the verified seekable descriptor. Buffered
  // uploads retain their existing stdin/private temporary file behavior.
  // Do not allow a container to resolve external URLs or paths.
  return [
    "-hide_banner",
    "-nostdin",
    "-max_alloc",
    String(MAX_FFMPEG_ALLOCATION_BYTES),
    "-loglevel",
    "error",
    "-protocol_whitelist",
    input.kind === "descriptor" ? "fd" : inputPath ? "file" : "pipe",
    "-f",
    format.demuxer,
    "-i",
    input.kind === "descriptor" ? "fd:" : (inputPath ?? "pipe:0"),
  ];
}

async function rejectVideo(
  input: AudioInput,
  format: AudioFormat,
  executable?: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await runFfmpeg(
    [
      ...commonInputArgs(format, input),
      "-map",
      "0:V:0",
      "-frames:v",
      "1",
      "-an",
      "-sn",
      "-dn",
      "-f",
      "null",
      "pipe:1",
    ],
    input,
    VIDEO_PROBE_STDOUT_BYTES,
    executable,
    signal,
  );
  if (result.timedOut || result.outputLimitExceeded) {
    throw new InvalidAudio("The audio could not be inspected safely.");
  }
  if (result.code === 0) {
    throw new InvalidAudio("Video files are not supported as audio assets.");
  }
  if (!/matches no streams|does not contain any stream/iu.test(result.stderr)) {
    throw new InvalidAudio("The audio could not be inspected safely.");
  }
}

function runFfmpeg(
  args: readonly string[],
  input: AudioInput,
  maxOutputBytes: number,
  executable = process.env.FFMPEG_PATH?.trim() || "ffmpeg",
  signal?: AbortSignal,
): Promise<ProcessResult> {
  signal?.throwIfAborted();
  if (executable.includes("\0")) {
    throw new Error("FFMPEG_PATH contains a null byte.");
  }

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [...args], {
        shell: false,
        stdio: [
          input.kind === "descriptor" ? input.fd : "pipe",
          "pipe",
          "pipe",
        ],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
      });
    } catch (error) {
      reject(error);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let reason: "timeout" | "output" | "abort" | undefined;
    let processError: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const appendStderr = (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(
        -MAX_PROCESS_STDERR_BYTES,
      );
    };
    const terminate = (cause: NonNullable<typeof reason>) => {
      if (reason) return;
      reason = cause;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      killTimer.unref?.();
    };
    const abort = () => terminate("abort");

    child.stdout?.on("data", (chunk: Buffer) => {
      if (reason) return;
      if (stdoutBytes + chunk.byteLength > maxOutputBytes) {
        terminate("output");
        return;
      }
      stdoutChunks.push(Buffer.from(chunk));
      stdoutBytes += chunk.byteLength;
    });
    child.stderr?.on("data", appendStderr);
    child.stdin?.on("error", () => undefined);

    const timeout = setTimeout(() => terminate("timeout"), FFMPEG_TIMEOUT_MS);
    timeout.unref?.();
    // Even on spawn error, close follows error. Keep the original alive until
    // all child stdio closes, rather than releasing it while a child can read.
    child.once("error", (error) => {
      processError = error;
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
      if (reason === "abort") {
        reject(signal?.reason);
      } else if (processError) {
        reject(processError);
      } else {
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks),
          stderr,
          timedOut: reason === "timeout",
          outputLimitExceeded: reason === "output",
        });
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    if (input.kind === "buffer") child.stdin?.end(input.bytes);
  });
}

function waveform(pcm: Buffer) {
  const samples = pcm.length / PCM_BYTES_PER_SAMPLE;
  return {
    peaks: calculatePeaks(pcm, samples, AudioPeakCount),
    waveformDetail: encodeAudioWaveformDetail(
      calculatePeaks(pcm, samples, AudioWaveformDetailCount),
    ),
  };
}

function calculatePeaks(
  pcm: Buffer,
  sampleCount: number,
  count: number,
): number[] {
  const peaks = Array<number>(count).fill(0);
  for (let bin = 0; bin < count; bin++) {
    const start = Math.floor((bin * sampleCount) / count);
    const end = Math.min(
      sampleCount,
      Math.max(start + 1, Math.floor(((bin + 1) * sampleCount) / count)),
    );
    let peak = 0;
    for (let sample = start; sample < end; sample++) {
      const value =
        Math.abs(pcm.readInt16LE(sample * PCM_BYTES_PER_SAMPLE)) / 32_768;
      if (value > peak) peak = value;
    }
    peaks[bin] = Number.isFinite(peak) ? Math.min(1, Math.max(0, peak)) : 0;
  }
  return peaks;
}
