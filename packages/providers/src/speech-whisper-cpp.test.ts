import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { normalizeGeneratedTranscript } from "@research-video/transcript";

import type { CommandRunner } from "./captions-local.ts";
import {
  WhisperCppSpeechToTextProvider,
  WhisperLibraryNoSpeech,
  createSpeechToTextProvider,
  createSpeechTranslationProvider,
} from "./speech-whisper-cpp.ts";

describe("WhisperCppSpeechToTextProvider", () => {
  it("preflights pinned language support without starting whisper.cpp", () => {
    const run = vi.fn<CommandRunner["run"]>();
    const provider = new WhisperCppSpeechToTextProvider({
      modelPath: "/models/model.bin",
      modelName: "fixture",
      runner: { run },
    });

    expect(provider.checkLanguageSupport("ko-KR")).toMatchObject({
      state: "supported",
      provider: "whisper.cpp",
      operation: "speech_to_text",
      sourceLanguage: "ko-KR",
      version: expect.any(String),
    });
    expect(provider.checkLanguageSupport("dz")).toMatchObject({
      state: "unsupported",
      sourceLanguage: "dz",
      reason: "language_not_supported",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("translates speech into its own English track beside the original", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "whisper-translate-"));
    const inputPath = join(scratch, "audio.flac");
    await writeFile(inputPath, "fixture audio");
    const run = vi.fn<CommandRunner["run"]>(
      async (_executable, args, options) => {
        // Pipes split lines anywhere.
        for (const chunk of [
          "read_audio_data: trying\nwhisper_print_progress_callback: progr",
          "ess =  31%\nwhisper_print_progress_callback: progress =  6",
          "3%\nwhisper_print_progress_callback: progress = 100%\n",
        ])
          options?.onStderr?.(chunk);
        await writeFile(
          `${args[args.indexOf("-of") + 1]}.json`,
          JSON.stringify({
            // whisper.cpp still names the language it heard.
            result: { language: "ko" },
            transcription: [
              { offsets: { from: 0, to: 1060 }, text: " Hello." },
              { offsets: { from: 1060, to: 4120 }, text: " Welcome to Seoul." },
            ],
          }),
        );
        return { stdout: "", stderr: "" };
      },
    );
    const provider = new WhisperCppSpeechToTextProvider({
      modelPath: "/models/ggml-large-v3-q5_0.bin",
      modelName: "ggml-large-v3-q5_0",
      runner: { run },
    });
    const original = await normalizeGeneratedTranscript({
      videoId: "M7lc1UVf-VE",
      language: "ko-KR",
      provider: "fixture",
      model: "fixture",
      segments: [{ startMs: 0, endMs: 4000, text: "안녕하세요" }],
      // Word-timed automatic captions are version 2, and both tracks must match.
      schemaVersion: 2,
    });
    try {
      const onProgress = vi.fn();
      const english = await provider.translateSpeech({
        original,
        inputPath,
        onProgress,
      });
      expect(onProgress.mock.calls).toEqual([[31], [63], [100]]);
      expect(run.mock.calls[0]![1]).toEqual(
        expect.arrayContaining(["-l", "ko", "-tr", "-pp", "-mc", "0", "-bs"]),
      );
      expect(english.track).toMatchObject({
        language: "en",
        kind: "english",
        sourceTrackId: original.track.id,
        model: "ggml-large-v3-q5_0",
        timingPrecision: "cue",
        schemaVersion: 2,
      });
      expect(
        english.segments.map(({ startMs, text }) => [startMs, text]),
      ).toEqual([
        [0, "Hello."],
        [1060, "Welcome to Seoul."],
      ]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  describe("a line repeated in translated speech", () => {
    const line = "The Internet is a tool.";
    /** Times are seconds. Words are the original's, `[Música]` included. */
    async function translated(
      heard: [from: number, to: number, text: string][],
      cues: { from: number; to: number; words: [at: number, text: string][] }[],
      timedWords = true,
    ) {
      const scratch = await mkdtemp(join(tmpdir(), "whisper-repeat-"));
      const inputPath = join(scratch, "audio.flac");
      await writeFile(inputPath, "fixture audio");
      const original = await normalizeGeneratedTranscript({
        videoId: "M7lc1UVf-VE",
        language: "es",
        provider: "fixture",
        model: "fixture",
        segments: cues.map(({ from, to, words }) => ({
          startMs: from * 1000,
          endMs: to * 1000,
          text: words.map(([, text]) => text).join(" "),
        })),
      });
      const starts = cues.flatMap(({ words }) => words.map(([at]) => at));
      if (timedWords)
        original.tokens = original.tokens.map((token, index) => ({
          ...token,
          startMs: starts[index]! * 1000,
          endMs: starts[index]! * 1000 + 300,
        }));
      const provider = new WhisperCppSpeechToTextProvider({
        modelPath: "/models/ggml-large-v3-q5_0.bin",
        modelName: "ggml-large-v3-q5_0",
        runner: {
          run: async (_executable, args) => {
            await writeFile(
              `${args[args.indexOf("-of") + 1]}.json`,
              JSON.stringify({
                result: { language: "es" },
                transcription: heard.map(([from, to, text]) => ({
                  offsets: { from: from * 1000, to: to * 1000 },
                  text,
                })),
              }),
            );
            return { stdout: "", stderr: "" };
          },
        },
      });
      try {
        const english = await provider.translateSpeech({ original, inputPath });
        return english.segments.map(({ startMs, text }) => [
          startMs / 1000,
          text,
        ]);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
    const loop = [0, 2, 4, 6, 8, 10, 12].map(
      (from): [number, number, string] => [from, from + 2, line],
    );
    const speech: [number, number, string] = [
      14,
      19,
      "Well, many people read.",
    ];

    it("is dropped over music, up to the first spoken word", async () => {
      expect(
        await translated(
          [...loop, speech],
          [
            {
              from: 8.88,
              to: 19,
              // The last repeat runs just past the first real word.
              words: [
                [8.88, "[Música"],
                [10, "suave]"],
                [13.76, "bueno"],
                [14.4, "mucha"],
              ],
            },
          ],
        ),
      ).toEqual([[14, "Well, many people read."]]);
    });

    it("is dropped where cues without word times are silent", async () => {
      expect(
        await translated(
          [...loop, speech],
          [
            {
              from: 1,
              to: 12,
              words: [
                [1, "♪"],
                [2, "(aplausos)"],
              ],
            },
            { from: 14, to: 19, words: [[14, "bueno"]] },
          ],
          false,
        ),
      ).toEqual([[14, "Well, many people read."]]);
    });

    it("stays when the speaker said it each time", async () => {
      const heard: [number, number, string][] = [
        [0, 2, "Never again."],
        [2, 4, "Never again."],
        [4, 6, "Never again."],
        speech,
      ];
      expect(
        await translated(heard, [
          {
            from: 0,
            to: 19,
            words: [
              [0.5, "Nunca"],
              [2.5, "Nunca"],
              [4.5, "Nunca"],
              [14, "bueno"],
            ],
          },
        ]),
      ).toHaveLength(4);
    });

    it("stays when said only twice, or when captions missed one line", async () => {
      expect(
        await translated(
          [[0, 2, line], [2, 4, line], [4, 6, "Another line."], speech],
          [{ from: 14, to: 19, words: [[14, "bueno"]] }],
        ),
      ).toHaveLength(4);
    });
  });

  it("offers no translation without a readable model", async () => {
    const whisperCppPath = "whisper-cli";
    for (const whisperCppTranslationModelPath of [
      undefined,
      "relative.bin",
      "/no/such/model.bin",
    ])
      expect(
        await createSpeechTranslationProvider({
          whisperCppPath,
          whisperCppTranslationModelPath,
        }),
      ).toBeUndefined();
  });

  it("is opt-in and normalizes detected-language full JSON", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "whisper-provider-"));
    const audioPath = join(scratch, "audio.flac");
    await writeFile(audioPath, "fixture audio");
    const run = vi.fn<CommandRunner["run"]>(async (_executable, args) => {
      const outputBase = args[args.indexOf("-of") + 1]!;
      await writeFile(
        `${outputBase}.json`,
        JSON.stringify({
          result: { language: "es" },
          transcription: [
            {
              offsets: { from: 500, to: 2500 },
              text: " Este es un ejemplo breve. ",
            },
          ],
        }),
      );
      return { stdout: "", stderr: "" };
    });
    const provider = createSpeechToTextProvider(
      {
        mode: "whisper-cpp",
        executable: "/opt/whisper/whisper-cli",
        modelPath: "/opt/whisper/models/ggml-large-v3-turbo.bin",
        modelName: "large-v3-turbo",
      },
      { run },
    );

    try {
      expect(createSpeechToTextProvider({ mode: "disabled" })).toBeUndefined();
      await expect(
        provider!.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath: audioPath,
        }),
      ).resolves.toMatchObject({
        track: {
          language: "es",
          kind: "original",
          source: "generated",
          provider: "whisper.cpp",
          model: "large-v3-turbo",
          timingPrecision: "cue",
        },
        segments: [
          { startMs: 500, endMs: 2_500, text: "Este es un ejemplo breve." },
        ],
      });
      expect(run.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining([
          "-l",
          "auto",
          "-ojf",
          "-np",
          "/opt/whisper/models/ggml-large-v3-turbo.bin",
        ]),
      );

      await provider!.transcribe({
        videoId: "M7lc1UVf-VE",
        inputPath: audioPath,
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "clear speech",
      stderr: "auto-detected language: ko (p = 0.999462)",
      expected: "ko",
    },
    {
      name: "audio without clear speech",
      stderr: "auto-detected language: en (p = 0.844923)",
      expected: undefined,
    },
    { name: "no answer", stderr: "", expected: undefined },
  ])("names the spoken language only when sure: $name", async (input) => {
    const run = vi.fn<CommandRunner["run"]>(async () => ({
      stdout: "",
      stderr: `whisper_full_with_state: ${input.stderr}\n`,
    }));
    const provider = new WhisperCppSpeechToTextProvider({
      modelPath: "/models/model.bin",
      modelName: "fixture",
      runner: { run },
    });
    const signal = new AbortController().signal;
    expect(
      await provider.detectLanguage({
        inputPath: "/scratch/audio.flac",
        signal,
      }),
    ).toBe(input.expected);
    expect(run).toHaveBeenCalledWith(
      "whisper-cli",
      [
        "-m",
        "/models/model.bin",
        "-f",
        "/scratch/audio.flac",
        "-l",
        "auto",
        "-dl",
      ],
      expect.objectContaining({ signal }),
    );
  });

  it("rejects malformed provider timing instead of inventing it", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "whisper-provider-"));
    const audioPath = join(scratch, "audio.flac");
    await writeFile(audioPath, "fixture audio");
    const provider = new WhisperCppSpeechToTextProvider({
      modelPath: "/models/model.bin",
      modelName: "fixture",
      runner: {
        run: async (_executable, args) => {
          const outputBase = args[args.indexOf("-of") + 1]!;
          await writeFile(
            `${outputBase}.json`,
            JSON.stringify({
              result: { language: "es" },
              transcription: [
                { offsets: { from: 2_000, to: 1_000 }, text: "bad" },
              ],
            }),
          );
          return { stdout: "", stderr: "" };
        },
      },
    });

    try {
      await expect(
        provider.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath: audioPath,
        }),
      ).rejects.toMatchObject({ code: "provider_execution_failed" });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("passes a confirmed supported hint and rejects missing or mismatched detection", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "whisper-provider-"));
    const audioPath = join(scratch, "audio.flac");
    await writeFile(audioPath, "fixture audio");
    let outputPath = "";
    const run = vi.fn<CommandRunner["run"]>(async (_executable, args) => {
      const outputBase = args[args.indexOf("-of") + 1]!;
      outputPath = `${outputBase}.json`;
      await writeFile(
        outputPath,
        JSON.stringify({
          result: { language: "ko" },
          transcription: [
            { offsets: { from: 0, to: 1_000 }, text: "한국어 예시" },
          ],
        }),
      );
      return { stdout: "", stderr: "" };
    });
    const provider = new WhisperCppSpeechToTextProvider({
      modelPath: "/models/model.bin",
      modelName: "fixture",
      runner: { run },
    });

    try {
      await expect(
        provider.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath: audioPath,
          language: "ko-KR",
        }),
      ).resolves.toMatchObject({ track: { language: "ko" } });
      expect(run.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining(["-l", "ko"]),
      );
      expect(outputPath).toBeTruthy();

      await writeFile(
        outputPath,
        JSON.stringify({
          transcription: [
            { offsets: { from: 0, to: 1_000 }, text: "missing language" },
          ],
        }),
      );
      await expect(
        provider.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath: audioPath,
          language: "ko",
        }),
      ).rejects.toMatchObject({ code: "provider_execution_failed" });

      await writeFile(
        outputPath,
        JSON.stringify({
          result: { language: "en" },
          transcription: [
            { offsets: { from: 0, to: 1_000 }, text: "wrong language" },
          ],
        }),
      );
      await expect(
        provider.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath: audioPath,
          language: "ko",
        }),
      ).rejects.toMatchObject({ code: "provider_execution_failed" });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

it("distinguishes valid empty Library recognition from failed and ordinary video recognition", async () => {
  const folder = await mkdtemp(join(tmpdir(), "whisper-library-no-speech-"));
  try {
    let output: unknown = { result: { language: "en" }, transcription: [] };
    const run = vi.fn<CommandRunner["run"]>(async (_exe, args) => {
      await writeFile(
        args[args.indexOf("-of") + 1]! + ".json",
        JSON.stringify(output),
      );
      return { stdout: "", stderr: "" };
    });
    const provider = new WhisperCppSpeechToTextProvider({
      modelPath: "/models/fixture.bin",
      modelName: "fixture",
      runner: { run },
    });
    const recognize = () =>
      provider.transcribeLibrarySource({
        sourceId: randomUUID(),
        wav: Uint8Array.of(1, 2, 3),
        scratchDirectory: folder,
      });
    await expect(recognize()).rejects.toBeInstanceOf(WhisperLibraryNoSpeech);
    const heard = (...texts: string[]) => ({
      result: { language: "en" },
      transcription: texts.map((text, index) => ({
        offsets: { from: index * 1000, to: index * 1000 + 900 },
        text,
      })),
    });
    output = heard(" [BLANK_AUDIO]", "(birds chirping)", "♪ ♪", "*wind*");
    await expect(recognize()).rejects.toBeInstanceOf(WhisperLibraryNoSpeech);
    output = heard("[Music]", "(laughs) We walked the block.");
    expect((await recognize()).segments).toHaveLength(2);
    for (const invalid of [
      { result: {}, transcription: [] },
      { result: { language: "en" } },
      {
        result: { language: "en" },
        transcription: [{ offsets: { from: 0, to: 0 }, text: "wrong" }],
      },
    ]) {
      output = invalid;
      const error = await recognize().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WhisperLibraryNoSpeech);
    }
    output = { result: { language: "en" }, transcription: [] };
    const video = join(folder, "audio.wav");
    await writeFile(video, "fixture");
    // Ordinary video recognition has always returned a normalized empty
    // track; only Library audio assigns the new typed terminal outcome.
    const ordinary = await provider.transcribe({
      videoId: "M7lc1UVf-VE",
      inputPath: video,
    });
    expect(ordinary.track.language).toBe("en");
    expect(ordinary.segments).toEqual([]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
