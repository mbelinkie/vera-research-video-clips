import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import { normalizeGeneratedTranscript } from "@research-video/transcript";
import {
  type NormalizedTranscript,
  LanguageCapabilityResultSchema,
  languagesEquivalent,
  normalizeLanguageTag,
  type LanguageCapabilityResult,
} from "@research-video/contracts";

import type { CommandRunner } from "./captions-local.ts";
import { SpawnCommandRunner } from "./captions-local.ts";
import {
  ProviderExecutionError,
  type SpeechToTextProvider,
  type SpeechTranslationProvider,
} from "./index.ts";

export type WhisperCppSpeechToTextOptions = {
  executable?: string;
  modelPath: string;
  modelName: string;
  runner?: CommandRunner;
  timeoutMs?: number;
};

type WhisperJson = {
  result?: { language?: unknown };
  transcription?: unknown;
};

/**
 * Pinned to the upstream Whisper tokenizer/whisper.cpp language map recorded
 * in docs/research/PUNCH-001-provider-language-capabilities-2026-08-23.md.
 * Keep this list local to the adapter so a runtime upgrade has one explicit
 * capability-review point.
 */
export const whisperCppLanguageCapabilityVersion =
  "whisper.cpp-openai-whisper-language-map-2026-08-23";

/** Clear speech scores above 0.99; a plain tone scored 0.84 as English. */
const minimumLanguageConfidence = 0.95;

const whisperCppLanguageCodes = new Set([
  "af",
  "am",
  "ar",
  "as",
  "az",
  "ba",
  "be",
  "bg",
  "bn",
  "bo",
  "br",
  "bs",
  "ca",
  "cs",
  "cy",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "eu",
  "fa",
  "fi",
  "fo",
  "fr",
  "gl",
  "gu",
  "ha",
  "haw",
  "he",
  "hi",
  "hr",
  "ht",
  "hu",
  "hy",
  "id",
  "is",
  "it",
  "ja",
  "jw",
  "ka",
  "kk",
  "km",
  "kn",
  "ko",
  "la",
  "lb",
  "ln",
  "lo",
  "lt",
  "lv",
  "mg",
  "mi",
  "mk",
  "ml",
  "mn",
  "mr",
  "ms",
  "mt",
  "my",
  "ne",
  "nl",
  "nn",
  "no",
  "oc",
  "pa",
  "pl",
  "ps",
  "pt",
  "ro",
  "ru",
  "sa",
  "sd",
  "si",
  "sk",
  "sl",
  "sn",
  "so",
  "sq",
  "sr",
  "su",
  "sv",
  "sw",
  "ta",
  "te",
  "tg",
  "th",
  "tk",
  "tl",
  "tr",
  "tt",
  "uk",
  "ur",
  "uz",
  "vi",
  "yi",
  "yo",
  "yue",
  "zh",
]);

/** What whisper.cpp writes for sound without words: [BLANK_AUDIO], (birds), ♪. */
const soundMarker = /^(?:\s*(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫.…]+))+\s*$/u;

/** A successful Library recognition that heard nothing, or only sound markers. */
export class WhisperLibraryNoSpeech extends Error {}

export class WhisperCppSpeechToTextProvider
  implements SpeechToTextProvider, SpeechTranslationProvider
{
  readonly #executable: string;
  readonly #modelPath: string;
  readonly #modelName: string;
  readonly #runner: CommandRunner;
  readonly #timeoutMs: number;

  constructor(options: WhisperCppSpeechToTextOptions) {
    this.#executable = validPath(
      options.executable ?? "whisper-cli",
      "executable",
    );
    this.#modelPath = validPath(options.modelPath, "model path");
    this.#modelName = options.modelName.trim();
    if (!this.#modelName) {
      throw new ProviderExecutionError("Whisper model name is required.");
    }
    this.#runner = options.runner ?? new SpawnCommandRunner();
    this.#timeoutMs = options.timeoutMs ?? 12 * 60 * 60 * 1_000;
  }

  checkLanguageSupport(language: string): LanguageCapabilityResult {
    const normalizedLanguage = normalizeLanguageTag(language);
    const supported = whisperCppLanguageCodes.has(
      primaryLanguage(normalizedLanguage),
    );
    return LanguageCapabilityResultSchema.parse({
      state: supported ? "supported" : "unsupported",
      provider: "whisper.cpp",
      operation: "speech_to_text",
      sourceLanguage: normalizedLanguage,
      version: whisperCppLanguageCapabilityVersion,
      ...(supported ? {} : { reason: "language_not_supported" }),
    });
  }

  async detectLanguage(input: { inputPath: string; signal?: AbortSignal }) {
    const { stderr } = await this.#runner.run(
      this.#executable,
      [
        "-m",
        this.#modelPath,
        "-f",
        validPath(input.inputPath, "audio input path"),
        "-l",
        "auto",
        "-dl",
      ],
      {
        timeoutMs: 10 * 60 * 1_000,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    const answer = /auto-detected language: (\S+) \(p = ([\d.]+)\)/u.exec(
      stderr,
    );
    return answer && Number(answer[2]) >= minimumLanguageConfidence
      ? normalizeLanguageTag(answer[1]!)
      : undefined;
  }

  async transcribe(input: {
    videoId: string;
    inputPath: string;
    language?: string;
    signal?: AbortSignal;
  }) {
    validateVideoId(input.videoId);
    return this.#transcribe(input);
  }

  /** Whisper's own translation, straight from the audio. The model must be a
   * full multilingual one: large-v3-turbo repeats the original language. */
  async translateSpeech(input: {
    original: NormalizedTranscript;
    inputPath: string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
  }) {
    const { track } = input.original;
    validateVideoId(track.videoId);
    if (this.checkLanguageSupport(track.language).state !== "supported")
      throw new ProviderExecutionError(
        "The configured whisper.cpp runtime does not translate this language.",
      );
    const json = await this.#listen({
      videoId: track.videoId,
      inputPath: input.inputPath,
      language: whisperLanguage(track.language),
      translate: true,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    });
    const segments = withoutInventedRepeats(
      parseWhisperJson(json).segments,
      input.original,
    );
    if (!segments.length)
      throw new ProviderExecutionError("whisper.cpp translated no speech.");
    return normalizeGeneratedTranscript({
      videoId: track.videoId,
      language: "en",
      provider: "whisper.cpp",
      model: this.#modelName,
      segments,
      sourceTrackId: track.id,
      schemaVersion: track.schemaVersion,
      version: track.version,
    });
  }

  async transcribeLibrarySource(input: {
    sourceId: string;
    wav: Uint8Array;
    scratchDirectory: string;
    signal?: AbortSignal;
  }) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(input.sourceId))
      throw new ProviderExecutionError("Invalid Library source ID.");
    return this.#transcribe({
      ...input,
      videoId: input.sourceId,
      inputPath: "-",
      outputDirectory: input.scratchDirectory,
      stdin: input.wav,
      libraryAudio: true,
    });
  }

  async #transcribe(input: {
    videoId: string;
    inputPath: string;
    language?: string;
    signal?: AbortSignal;
    outputDirectory?: string;
    stdin?: Uint8Array;
    libraryAudio?: true;
  }) {
    if (
      input.language &&
      this.checkLanguageSupport(input.language).state !== "supported"
    ) {
      throw new ProviderExecutionError(
        "The configured whisper.cpp runtime does not support the confirmed language hint.",
      );
    }
    const json = await this.#listen({
      ...input,
      language: whisperLanguage(input.language),
    });
    const parsed = parseWhisperJson(json, input.language);
    if (
      input.libraryAudio &&
      parsed.segments.every(({ text }) => soundMarker.test(text))
    )
      throw new WhisperLibraryNoSpeech();
    return normalizeGeneratedTranscript({
      videoId: input.videoId,
      language: parsed.language,
      provider: "whisper.cpp",
      model: this.#modelName,
      segments: parsed.segments,
    });
  }

  /** Runs whisper.cpp over one file and returns its full JSON. */
  async #listen(input: {
    videoId: string;
    inputPath: string;
    language: string;
    translate?: true;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
    outputDirectory?: string;
    stdin?: Uint8Array;
  }): Promise<string> {
    validPath(input.inputPath, "audio input path");
    if (!input.stdin) {
      const inputInfo = await stat(input.inputPath).catch(() => undefined);
      if (!inputInfo?.isFile() || inputInfo.size <= 0) {
        throw new ProviderExecutionError(
          "Speech-recognition audio input is missing or empty.",
        );
      }
    }
    const outputBase = join(
      input.outputDirectory ?? dirname(input.inputPath),
      `whisper-${input.videoId}-${shortHash(this.#modelName)}${input.translate ? "-en" : ""}`,
    );
    const outputPath = `${outputBase}.json`;
    const existing = await readFile(outputPath, "utf8").catch(() => undefined);
    if (existing) return existing;
    await this.#runner.run(
      this.#executable,
      [
        "-m",
        this.#modelPath,
        "-f",
        input.inputPath,
        "-l",
        input.language,
        // On real Korean speech the defaults repeated one sentence to the end.
        // Not carrying text over stops that; one candidate is faster (#817).
        ...(input.translate
          ? ["-tr", "-pp", "-mc", "0", "-bs", "1", "-bo", "1"]
          : []),
        "-ojf",
        "-of",
        outputBase,
        "-np",
      ],
      {
        timeoutMs: this.#timeoutMs,
        ...(input.stdin ? { stdin: input.stdin } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.onProgress
          ? { onStderr: progressReader(input.onProgress) }
          : {}),
      },
    );
    const json = await readFile(outputPath, "utf8").catch(() => undefined);
    if (!json)
      throw new ProviderExecutionError(
        "whisper.cpp completed without producing full JSON output.",
      );
    return json;
  }
}

export function createSpeechToTextProvider(
  configuration:
    | { mode: "disabled" }
    | {
        mode: "whisper-cpp";
        executable: string;
        modelPath: string;
        modelName: string;
      },
  runner?: CommandRunner,
): SpeechToTextProvider | undefined {
  if (configuration.mode === "disabled") return undefined;
  return new WhisperCppSpeechToTextProvider({
    executable: configuration.executable,
    modelPath: configuration.modelPath,
    modelName: configuration.modelName,
    ...(runner ? { runner } : {}),
  });
}

/** Translation is optional: without a readable model nothing else changes and
 * Research says it can't translate. */
export async function createSpeechTranslationProvider(configuration: {
  whisperCppPath: string;
  whisperCppTranslationModelPath?: string | undefined;
}): Promise<SpeechTranslationProvider | undefined> {
  const modelPath = configuration.whisperCppTranslationModelPath;
  if (!modelPath || !isAbsolute(modelPath)) return undefined;
  const readable = await access(modelPath, constants.R_OK).then(
    () => true,
    () => false,
  );
  return readable
    ? new WhisperCppSpeechToTextProvider({
        executable: configuration.whisperCppPath,
        modelPath,
        modelName: basename(modelPath, ".bin"),
      })
    : undefined;
}

/** Finds whisper.cpp's `-pp` lines in output that arrives in pieces. */
function progressReader(onProgress: (percent: number) => void) {
  let unread = "";
  return (text: string) => {
    const lines = (unread + text).split("\n");
    unread = lines.pop()!.slice(-200);
    for (const line of lines) {
      const percent = Number(/progress =\s*(\d+)%/u.exec(line)?.[1]);
      if (percent > 0 && percent <= 100) onProgress(percent);
    }
  };
}

function parseWhisperJson(json: string, requestedLanguageHint?: string) {
  let payload: WhisperJson;
  try {
    payload = JSON.parse(json) as WhisperJson;
  } catch {
    throw new ProviderExecutionError("whisper.cpp returned invalid JSON.");
  }
  const detected = payload.result?.language;
  const detectedLanguage =
    typeof detected === "string" && detected.trim()
      ? normalizeLanguageTag(detected)
      : undefined;
  const requestedLanguage = requestedLanguageHint?.trim()
    ? normalizeLanguageTag(requestedLanguageHint)
    : undefined;
  if (!detectedLanguage) {
    throw new ProviderExecutionError(
      "whisper.cpp output did not identify the spoken language.",
    );
  }
  if (
    requestedLanguage &&
    !languagesEquivalent(detectedLanguage, requestedLanguage)
  ) {
    throw new ProviderExecutionError(
      "whisper.cpp detected a language that does not match the confirmed language hint.",
    );
  }
  if (!Array.isArray(payload.transcription)) {
    throw new ProviderExecutionError(
      "whisper.cpp output omitted the transcription array.",
    );
  }
  const segments = payload.transcription.map((value, index) => {
    if (!value || typeof value !== "object") return invalidSegment(index);
    const record = value as Record<string, unknown>;
    const offsets = record.offsets;
    if (!offsets || typeof offsets !== "object") return invalidSegment(index);
    const { from, to } = offsets as Record<string, unknown>;
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      (from as number) < 0 ||
      (to as number) <= (from as number) ||
      !text
    ) {
      return invalidSegment(index);
    }
    return { startMs: from as number, endMs: to as number, text };
  });
  return { language: detectedLanguage, segments };
}

/** How many times running Whisper must give a line before it can be a loop. */
const LOOP_LINES = 3;

/** Over music Whisper can invent a line and repeat it until someone speaks. Drops
 * such a run when the original has no words during most of it, so a speaker who
 * really repeats a line keeps every one. */
function withoutInventedRepeats<
  T extends { startMs: number; endMs: number; text: string },
>(lines: T[], original: NormalizedTranscript): T[] {
  const spoken = spokenTimes(original);
  const kept: T[] = [];
  for (let from = 0, to: number; from < lines.length; from = to) {
    to = from + 1;
    while (lines[to]?.text === lines[from]!.text) to += 1;
    const run = lines.slice(from, to);
    const unspoken = (line: T) =>
      !spoken.some(
        ({ startMs, endMs }) => startMs < line.endMs && endMs > line.startMs,
      );
    if (
      run.length < LOOP_LINES ||
      run.filter(unspoken).length * 2 <= run.length
    )
      kept.push(...run);
  }
  return kept;
}

/** When the original has words: each word's own time, or its cue's without one.
 * Sound labels such as "[Música]" and "♪" are not words. */
function spokenTimes({ segments, tokens }: NormalizedTranscript) {
  return segments.flatMap((segment) => {
    let label = false;
    const words = tokens.filter(({ segmentId, text }) => {
      if (segmentId !== segment.id) return false;
      if (/^[[(]/u.test(text)) label = true;
      const word = !label && /[\p{L}\p{N}]/u.test(text);
      if (/[\])]\p{P}*$/u.test(text)) label = false;
      return word;
    });
    const timed = words.flatMap(({ startMs, endMs }) =>
      startMs === undefined ? [] : [{ startMs, endMs: endMs ?? startMs + 1 }],
    );
    return timed.length || !words.length ? timed : [segment];
  });
}

function invalidSegment(index: number): never {
  throw new ProviderExecutionError(
    `whisper.cpp returned an invalid transcription segment at index ${index}.`,
  );
}

function whisperLanguage(language?: string) {
  if (!language?.trim()) return "auto";
  return primaryLanguage(normalizeLanguageTag(language));
}

function primaryLanguage(language: string) {
  return language.toLowerCase().split("-", 1)[0]!;
}

function validPath(path: string, label: string) {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new ProviderExecutionError(`Whisper ${label} is invalid.`);
  }
  return trimmed;
}

function validateVideoId(videoId: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new ProviderExecutionError("Invalid YouTube video ID.");
  }
}

function shortHash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}
