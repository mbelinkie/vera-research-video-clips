import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AudioSpeechTranscriptSchema,
  MaxSpeechWavBytes,
  type AudioSpeechTranscript,
} from "@research-video/contracts";
import { decodeAudio, monoPcmWave } from "./library-audio-media.ts";
import { WhisperCppSpeechToTextProvider } from "./speech-whisper-cpp.ts";

export type LibraryAudioTranscriber = (
  sourceId: string,
  bytes: Buffer,
  durationMs: number,
  signal?: AbortSignal,
) => Promise<AudioSpeechTranscript>;

export class LibraryAudioSpeechError extends Error {
  readonly code = "library_audio_speech_failed";

  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function createLibraryAudioTranscriber(options: {
  executable: string;
  modelPath: string;
  modelName: string;
  ffmpeg?: string;
}): LibraryAudioTranscriber {
  const whisper = new WhisperCppSpeechToTextProvider({
    ...options,
    timeoutMs: 15 * 60_000,
  });
  let active = false;
  return async (sourceId, bytes, durationMs, signal) => {
    if (active)
      throw new LibraryAudioSpeechError(
        429,
        "A Speech source is already being transcribed. Try again shortly.",
      );
    active = true;
    try {
      const { pcm } = await decodeAudio(
        bytes,
        16_000,
        options.ffmpeg,
        MaxSpeechWavBytes,
      );
      signal?.throwIfAborted();
      const folder = await mkdtemp(join(tmpdir(), "research-audio-"));
      try {
        const wav = monoPcmWave(pcm, 16_000);
        const transcript = await whisper.transcribeLibrarySource({
          sourceId,
          wav,
          scratchDirectory: folder,
          ...(signal ? { signal } : {}),
        });
        const segments = transcript.segments
          .map(({ startMs, endMs, text }) => ({
            startMs,
            endMs: Math.min(endMs, durationMs),
            text,
          }))
          .filter(({ startMs, endMs }) => endMs > startMs);
        if (!segments.length)
          throw new LibraryAudioSpeechError(
            422,
            "No speech was detected in this audio.",
          );
        return AudioSpeechTranscriptSchema.parse({
          audioSha256: createHash("sha256").update(bytes).digest("hex"),
          language: transcript.track.language,
          model: options.modelName,
          segments,
        });
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    } catch (error) {
      if (error instanceof LibraryAudioSpeechError) throw error;
      throw new LibraryAudioSpeechError(
        422,
        "Speech transcription failed. Check the audio format and local Whisper setup, then try again.",
      );
    } finally {
      active = false;
    }
  };
}
