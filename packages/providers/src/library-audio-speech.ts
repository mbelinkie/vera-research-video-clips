import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AudioSpeechTranscriptSchema,
  MaxSpeechWavBytes,
  type AudioSpeechTranscript,
} from "@research-video/contracts";
import {
  decodeAudio,
  decodeReferenceAudioFile,
  monoPcmWave,
  type WithVerifiedAudioFile,
} from "./library-audio-media.ts";
import {
  WhisperCppSpeechToTextProvider,
  WhisperLibraryNoSpeech,
} from "./speech-whisper-cpp.ts";

export type LibraryAudioTranscriber = (
  sourceId: string,
  bytes: Buffer,
  durationMs: number,
  signal?: AbortSignal,
) => Promise<AudioSpeechTranscript>;

export type LibraryReferenceAudioTranscriber = (
  sourceId: string,
  withFile: WithVerifiedAudioFile,
  originalSha256: string,
  durationMs: number,
  signal: AbortSignal,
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

/** Verified, successfully decoded input and successful empty recognition. */
export class LibraryAudioNoSpeech extends LibraryAudioSpeechError {
  constructor(readonly audioSha256: string) {
    super(422, "No speech was detected in this audio.");
  }
}

export function createLibraryAudioTranscriber(options: {
  executable: string;
  modelPath: string;
  modelName: string;
  ffmpeg?: string;
}): LibraryAudioTranscriber & { reference: LibraryReferenceAudioTranscriber } {
  const whisper = new WhisperCppSpeechToTextProvider({
    ...options,
    timeoutMs: 15 * 60_000,
  });
  let active = false;
  const transcribe = async (
    sourceId: string,
    decode: () => Promise<{ pcm: Buffer }>,
    audioSha256: () => string,
    durationMs: number,
    signal?: AbortSignal,
  ) => {
    if (active)
      throw new LibraryAudioSpeechError(
        429,
        "A Speech source is already being transcribed. Try again shortly.",
      );
    active = true;
    try {
      // Descriptor verification errors belong to the caller (including relink
      // and cancellation), not to Whisper's generic recognition error.
      const { pcm } = await decode();
      signal?.throwIfAborted();
      if (!pcm.length)
        throw new LibraryAudioSpeechError(422, "The audio is empty.");
      try {
        const folder = await mkdtemp(join(tmpdir(), "research-audio-"));
        try {
          const wav = monoPcmWave(pcm, 16_000);
          const transcript = await whisper.transcribeLibrarySource({
            sourceId,
            wav,
            scratchDirectory: folder,
            ...(signal ? { signal } : {}),
          });
          signal?.throwIfAborted();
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
              "Speech timing does not match the audio.",
            );
          return AudioSpeechTranscriptSchema.parse({
            audioSha256: audioSha256(),
            language: transcript.track.language,
            model: options.modelName,
            segments,
          });
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof WhisperLibraryNoSpeech)
          throw new LibraryAudioNoSpeech(audioSha256());
        if (error instanceof LibraryAudioSpeechError) throw error;
        throw new LibraryAudioSpeechError(
          422,
          "Speech transcription failed. Check the audio format and local Whisper setup, then try again.",
        );
      }
    } finally {
      active = false;
    }
  };
  const buffered: LibraryAudioTranscriber = async (
    sourceId,
    bytes,
    durationMs,
    signal,
  ) => {
    try {
      return await transcribe(
        sourceId,
        () => decodeAudio(bytes, 16_000, options.ffmpeg, MaxSpeechWavBytes),
        () => createHash("sha256").update(bytes).digest("hex"),
        durationMs,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LibraryAudioSpeechError) throw error;
      throw new LibraryAudioSpeechError(
        422,
        "Speech transcription failed. Check the audio format and local Whisper setup, then try again.",
      );
    }
  };
  const reference: LibraryReferenceAudioTranscriber = (
    sourceId,
    withFile,
    originalSha256,
    durationMs,
    signal,
  ) =>
    transcribe(
      sourceId,
      () =>
        decodeReferenceAudioFile(
          withFile,
          16_000,
          options.ffmpeg ?? (process.env.FFMPEG_PATH?.trim() || "ffmpeg"),
          signal,
        ),
      () => originalSha256,
      durationMs,
      signal,
    );
  return Object.assign(buffered, { reference });
}
