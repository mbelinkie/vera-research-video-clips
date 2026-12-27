/**
 * Synthetic sounds for the Sound screen (#1006). The recording that plays, its
 * length and its drawn waveform all come from one envelope, so they agree. No
 * real recording, provider or network is involved.
 */
import { createHash } from "node:crypto";
import {
  AudioPeakCount,
  AudioPreviewLimitMs,
  AudioWaveformDetailCount,
  encodeAudioWaveformDetail,
  type AudioSpeechTranscript,
} from "@research-video/contracts";
import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  LibraryAudioNoSpeech,
  LibraryAudioSpeechError,
  type LibraryAudioTranscriber,
} from "@research-video/providers/library-audio-speech";
import { SAMPLE_TRANSCRIPT } from "./sample-data.ts";

type Actor = Parameters<SharedProjectCatalog["library"]["publishAudio"]>[0];

const RATE = 8000;
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** Loudness from 0 to 1 in each waveform slot. */
function envelope(durationMs: number, kind: "talk" | "street") {
  const next = random(kind === "talk" ? 7 : 1941);
  const slotMs = durationMs / AudioWaveformDetailCount;
  const levels = new Array<number>(AudioWaveformDetailCount).fill(0);
  const paint = (
    startMs: number,
    lengthMs: number,
    at: (t: number) => number,
  ) =>
    levels.forEach((_, slot) => {
      const t = (slot * slotMs - startMs) / lengthMs;
      if (t >= 0 && t < 1) levels[slot] = Math.max(levels[slot]!, at(t));
    });
  if (kind === "street") {
    // A steady street, a vehicle passing now and then, and short bird calls.
    for (let slot = 0; slot < levels.length; slot++)
      levels[slot] = 0.09 + next() * 0.07;
    for (let ms = 4000; ms < durationMs; ms += 14_000 + next() * 26_000) {
      const loud = 0.35 + next() * 0.5;
      paint(
        ms,
        9000 + next() * 9000,
        (t) => loud * Math.sin(Math.PI * t) ** 2 * (0.75 + next() * 0.25),
      );
    }
    for (let ms = 1500; ms < durationMs; ms += 3000 + next() * 9000)
      paint(ms, 250 + next() * 300, () => 0.3 + next() * 0.4);
    return levels;
  }
  // Talking: phrases of short syllables, with pauses between them.
  let ms = 0;
  while (ms < durationMs) {
    const phraseEnd = ms + 2500 + next() * 6000;
    const loud = 0.45 + next() * 0.5;
    while (ms < phraseEnd) {
      const length = 140 + next() * 260;
      const level = loud * (0.25 + next() * 0.75);
      const first = Math.floor(ms / slotMs);
      const last = Math.min(levels.length, Math.ceil((ms + length) / slotMs));
      for (let slot = first; slot < last; slot++)
        levels[slot] = level * (0.7 + next() * 0.3);
      ms += length;
    }
    ms += next() < 0.3 ? 2000 + next() * 4000 : 250 + next() * 700;
  }
  return levels.map((level) => Math.max(level, 0.02));
}

/** PCM, 8 kHz, mono, 8-bit, exactly as long as it says. */
export function syntheticSound(
  durationMs: number,
  kind: "talk" | "street" = "talk",
) {
  const levels = envelope(durationMs, kind);
  const encode = (lengthMs: number) => {
    const size = (lengthMs / 1000) * RATE;
    const total = (durationMs / 1000) * RATE;
    const wav = Buffer.alloc(44 + size, 128);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(RATE, 24);
    wav.writeUInt32LE(RATE, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(size, 40);
    const tone = Array.from({ length: 40 }, (_, i) =>
      Math.sin((i * Math.PI) / 20),
    );
    for (let i = 0; i < size; i++)
      wav[44 + i] = Math.round(
        128 +
          127 *
            tone[i % 40]! *
            levels[Math.floor((i / total) * levels.length)]!,
      );
    return wav;
  };
  const group = levels.length / AudioPeakCount;
  return {
    recording: () => encode(durationMs),
    preview: () => encode(Math.min(durationMs, AudioPreviewLimitMs)),
    peaks: Array.from({ length: AudioPeakCount }, (_, i) =>
      Math.max(...levels.slice(i * group, (i + 1) * group)),
    ),
    waveformDetail: encodeAudioWaveformDetail(levels),
  };
}

const DURATION_MS = 1_800_000;
export const SOUND_TITLES = {
  ready: "Interview, Dr. Lena Ortiz, take 2.m4a",
  pending: "Interview, Dr. Lena Ortiz, take 3.m4a",
  silent: "Corner of Tenth and Fairmount.wav",
  failed: "Interview, Dr. Lena Ortiz, take 4.m4a",
  missing: "Interview, Dr. Lena Ortiz, take 1.m4a",
} as const;

/** [start, length] in seconds of seven of the sample transcript's sentences. */
const CUES: readonly (readonly [number, number, number])[] = [
  [0, 14, 7.2],
  [1, 21.6, 8.1],
  [2, 34, 7.4],
  [3, 41.8, 5.9],
  [4, 50.2, 6.3],
  [7, 70.4, 6.8],
  [9, 84, 9.6],
];
const words = (audioSha256: string): AudioSpeechTranscript => ({
  audioSha256,
  language: "en",
  model: "synthetic",
  segments: CUES.map(([sentence, start, length]) => ({
    startMs: start * 1000,
    endMs: Math.round((start + length) * 1000),
    text: SAMPLE_TRANSCRIPT[sentence]![0]!,
  })),
});

/** One sound for each state the screen has, and a stand-in recognizer. */
export async function seedSounds(
  catalog: SharedProjectCatalog,
  projectId: string,
  owner: Actor,
  logger: Actor,
  pinClock: (time: string | null) => void,
) {
  const states = new Map<string, keyof typeof SOUND_TITLES>();
  for (const [state, title] of Object.entries(SOUND_TITLES) as [
    keyof typeof SOUND_TITLES,
    string,
  ][]) {
    const sound = syntheticSound(
      DURATION_MS,
      state === "silent" ? "street" : "talk",
    );
    const missing = state === "missing";
    const originalSha256 = sha256(Buffer.from("synthetic:" + title));
    pinClock("2026-11-12T17:50:00.000Z");
    const source = await catalog.library.publishAudio(
      owner,
      projectId,
      {
        kind: "audio",
        bibliography: { title: { value: title, state: "confirmed" } },
        details: { durationMs: DURATION_MS },
        idempotencyKey: `sound-fixture:${state}`,
      },
      {
        durationMs: DURATION_MS,
        peaks: sound.peaks,
        playbackDurationMs: missing ? AudioPreviewLimitMs : DURATION_MS,
        origin: missing ? { kind: "file", originalSha256 } : { kind: "url" },
        mimeType: "audio/wav",
      },
      missing ? sound.preview() : sound.recording(),
      sound.waveformDetail,
    );
    states.set(source.id, state);
    if (missing) {
      const { lease } = await catalog.library.claimAudioTranscript(
        owner,
        projectId,
        source.id,
        {
          origin: "file",
          audioSha256: originalSha256,
          durationMs: DURATION_MS,
        },
      );
      await catalog.library.completeAudioTranscript(
        owner,
        projectId,
        source.id,
        { ...lease!, outcome: "ready", transcript: words(originalSha256) },
      );
    }
    if (state !== "silent") {
      pinClock("2026-11-16T15:00:00.000Z");
      await catalog.library.createItem(logger, projectId, {
        kind: "audio",
        sourceId: source.id,
        content: {
          title: `“${SAMPLE_TRANSCRIPT[3]![0]}”`,
          startMs: 41_800,
          endMs: 47_700,
        },
        topics: [],
        notes: "",
      });
    }
  }
  pinClock(null);
  const transcribe: LibraryAudioTranscriber = async (
    sourceId,
    bytes,
    _durationMs,
    signal,
  ) => {
    const digest = sha256(bytes);
    switch (states.get(sourceId)) {
      case "ready":
        return words(digest);
      case "silent":
        throw new LibraryAudioNoSpeech(digest);
      case "failed":
        throw new LibraryAudioSpeechError(422, "Synthetic failure.");
      default:
        // Still working for as long as the page stays open.
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
    }
  };
  return transcribe;
}
