import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

import {
  ProviderExecutionError,
  ProviderFinalFailureError,
  workCanceledCode,
} from "./index.ts";
import {
  AwsS3PrivateTranscriptionStorage,
  AwsTranscribeOperationPendingError,
  AwsTranscribeSpeechToTextProvider,
  DatabaseAwsTranscribeOperationStore,
  type AwsTranscribeOperationStore,
  InMemoryAwsTranscribeOperationStore,
  type AwsS3Sender,
  type AwsTranscribeSender,
} from "./speech-aws-transcribe.ts";

const successfulOutput = new TextEncoder().encode(
  JSON.stringify({
    results: {
      language_code: "es-US",
      items: [
        {
          type: "pronunciation",
          start_time: "0.10",
          end_time: "0.45",
          alternatives: [{ content: "Hola" }],
        },
        { type: "punctuation", alternatives: [{ content: "!" }] },
        {
          type: "pronunciation",
          start_time: "0.50",
          end_time: "0.90",
          alternatives: [{ content: "mundo" }],
        },
        { type: "punctuation", alternatives: [{ content: "." }] },
      ],
    },
  }),
);

async function withAudio(
  run: (inputPath: string) => Promise<void>,
  extension = "m4a",
) {
  const directory = await mkdtemp(join(tmpdir(), "aws-transcribe-provider-"));
  const inputPath = join(directory, `authorized-audio.${extension}`);
  await writeFile(inputPath, "authorized fixture audio");
  try {
    await run(inputPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function fixture(options?: {
  statuses?: AwsTranscribeSender["get"];
  output?: Uint8Array;
  deleteFailure?: boolean;
  operationStore?: AwsTranscribeOperationStore;
}) {
  const s3: AwsS3Sender = {
    put: vi.fn(async () => undefined),
    get: vi.fn(async () => options?.output ?? successfulOutput),
    delete: vi.fn(async () => {
      if (options?.deleteFailure) throw new Error("storage is unavailable");
    }),
  };
  const transcribe: AwsTranscribeSender = {
    start: vi.fn(async () => undefined),
    get:
      options?.statuses ??
      vi.fn(async () => ({ status: "completed" as const })),
    delete: vi.fn(async () => undefined),
  };
  const storage = new AwsS3PrivateTranscriptionStorage({
    bucket: "private-transcription-fixtures",
    sender: s3,
  });
  const provider = new AwsTranscribeSpeechToTextProvider({
    region: "us-east-1",
    storage,
    transcribeSender: transcribe,
    operationStore:
      options?.operationStore ?? new InMemoryAwsTranscribeOperationStore(),
    maxPollAttempts: 1,
    pollIntervalMs: 1,
  });
  return { provider, s3, transcribe };
}

describe("AwsTranscribeSpeechToTextProvider", () => {
  it("recovers provider-private operation state from PostgreSQL storage", async () => {
    const database = new PGlite();
    await database.exec(`
      CREATE TABLE amazon_transcribe_operations (
        id text PRIMARY KEY,
        job_name text NOT NULL UNIQUE,
        video_id text NOT NULL,
        language text,
        media_format text NOT NULL,
        input_bucket text NOT NULL,
        input_key text NOT NULL,
        output_bucket text NOT NULL,
        output_key text NOT NULL,
        state text NOT NULL,
        normalized_result jsonb,
        work_id text,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL
      )
    `);
    const store = new DatabaseAwsTranscribeOperationStore(database);
    const seed = {
      id: "a".repeat(48),
      jobName: `research-video-transcribe-${"a".repeat(40)}`,
      videoId: "M7lc1UVf-VE",
      mediaFormat: "m4a" as const,
      input: { bucket: "private", key: "operation/input.m4a" },
      output: { bucket: "private", key: "operation/output.json" },
      state: "created" as const,
    };

    await expect(store.getOrCreate(seed)).resolves.toMatchObject({
      created: true,
      operation: seed,
    });
    await store.save({ ...seed, state: "running" });
    await expect(store.getOrCreate(seed)).resolves.toMatchObject({
      created: false,
      operation: { id: seed.id, state: "running" },
    });
    await database.close();
  });

  it("stages authorized local audio in job-scoped private storage and preserves canonical word timing", async () => {
    const { provider, s3, transcribe } = fixture();

    await withAudio(async (inputPath) => {
      const transcript = await provider.transcribe({
        videoId: "M7lc1UVf-VE",
        inputPath,
        language: "es-US",
      });

      expect(transcript).toMatchObject({
        track: {
          provider: "amazon-transcribe",
          model: "amazon-transcribe-standard",
          language: "es-US",
          timingPrecision: "word",
        },
        segments: [
          { startMs: 100, endMs: 450, text: "Hola!" },
          { startMs: 500, endMs: 900, text: "mundo." },
        ],
      });
      expect(transcript.tokens).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: "Hola!",
            startMs: 100,
            endMs: 450,
            timingConfidence: 1,
          }),
          expect.objectContaining({
            text: "mundo.",
            startMs: 500,
            endMs: 900,
            timingConfidence: 1,
          }),
        ]),
      );
    });

    expect(s3.put).toHaveBeenCalledWith(
      expect.objectContaining({
        contentType: "audio/m4a",
        key: expect.stringMatching(
          /^research-video-transcribe\/[a-f0-9]{48}\/input\.m4a$/u,
        ),
      }),
    );
    expect(transcribe.start).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaFileUri: expect.stringMatching(
          /^s3:\/\/private-transcription-fixtures\//u,
        ),
        outputBucket: "private-transcription-fixtures",
        outputKey: expect.stringMatching(
          /^research-video-transcribe\/[a-f0-9]{48}\/output\.json$/u,
        ),
        language: "es-US",
      }),
    );
    expect(s3.delete).toHaveBeenCalledTimes(2);
    expect(transcribe.delete).toHaveBeenCalledTimes(1);
  });

  it("resumes its deterministic operation without starting another paid job", async () => {
    const statuses = vi
      .fn<AwsTranscribeSender["get"]>()
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValueOnce({ status: "completed" });
    const { provider, transcribe } = fixture({ statuses });

    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toBeInstanceOf(AwsTranscribeOperationPendingError);
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).resolves.toMatchObject({ track: { provider: "amazon-transcribe" } });
    });

    expect(transcribe.start).toHaveBeenCalledTimes(1);
    expect(statuses).toHaveBeenCalledTimes(2);
  });

  it("recovers a pre-existing vendor job after a crash at the start boundary", async () => {
    const store: AwsTranscribeOperationStore = {
      getOrCreate: vi.fn(async (operation) => ({
        operation: { ...operation, state: "staged" as const },
        created: false,
      })),
      save: vi.fn(async () => undefined),
    };
    const { provider, s3, transcribe } = fixture({ operationStore: store });
    vi.mocked(transcribe.start).mockRejectedValueOnce({
      name: "ConflictException",
    });

    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).resolves.toMatchObject({ track: { provider: "amazon-transcribe" } });
    });

    // Amazon already owns this deterministic name, so the conflict is read
    // back instead of creating a second paid job.  The staged input is also
    // not uploaded again during recovery.
    expect(transcribe.start).toHaveBeenCalledTimes(1);
    expect(transcribe.get).toHaveBeenCalledTimes(2);
    expect(s3.put).not.toHaveBeenCalled();
  });

  it("cleans input, output, and vendor job after a failed remote job and signals local fallback", async () => {
    const { provider, s3, transcribe } = fixture({
      statuses: vi.fn(async () => ({ status: "failed" as const })),
    });

    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toMatchObject({
        code: "provider_execution_failed",
        message: expect.stringContaining("configured local speech provider"),
      });
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toMatchObject({ code: "provider_execution_failed" });
    });

    expect(s3.get).not.toHaveBeenCalled();
    expect(s3.delete).toHaveBeenCalledTimes(2);
    expect(transcribe.delete).toHaveBeenCalledTimes(1);
    expect(transcribe.start).toHaveBeenCalledTimes(1);
  });

  it("keeps a completed result pending until terminal cleanup succeeds, without rerunning recognition", async () => {
    let failCleanup = true;
    const { provider, s3, transcribe } = fixture();
    vi.mocked(s3.delete).mockImplementation(async () => {
      if (failCleanup) throw new Error("temporary delete failure");
    });

    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toBeInstanceOf(AwsTranscribeOperationPendingError);
      failCleanup = false;
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).resolves.toMatchObject({ track: { timingPrecision: "word" } });
    });

    expect(transcribe.start).toHaveBeenCalledTimes(1);
    expect(s3.get).toHaveBeenCalledTimes(1);
    expect(transcribe.delete).toHaveBeenCalledTimes(2);
  });

  it("marks only a failure Amazon reported as final", async () => {
    const statuses = vi
      .fn<AwsTranscribeSender["get"]>()
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValueOnce({ status: "failed" });
    const { provider } = fixture({ statuses });
    await withAudio(async (inputPath) => {
      const run = () =>
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath });
      const slow = await run().catch((error: unknown) => error);
      expect(slow).toBeInstanceOf(AwsTranscribeOperationPendingError);
      expect(slow).not.toBeInstanceOf(ProviderFinalFailureError);
      // The second failure comes from the stored state, not another poll.
      for (let attempt = 0; attempt < 2; attempt += 1)
        await expect(run()).rejects.toMatchObject({
          constructor: ProviderFinalFailureError,
          cleanup: "completed",
        });
    });
    expect(statuses).toHaveBeenCalledTimes(2);
  });

  it("reports a failed job as final even while its private files remain", async () => {
    const { provider } = fixture({
      statuses: vi.fn(async () => ({ status: "failed" as const })),
      deleteFailure: true,
    });
    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toMatchObject({
        constructor: ProviderFinalFailureError,
        cleanup: "failed",
      });
    });
  });

  it.each(["poll", "read"] as const)(
    "recovers the same paid job after losing contact with Amazon: %s",
    async (step) => {
      const { provider, s3, transcribe } = fixture();
      vi.mocked(
        step === "poll" ? transcribe.get : s3.get,
      ).mockRejectedValueOnce(new Error("socket hang up"));
      await withAudio(async (inputPath) => {
        const run = () =>
          provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath });
        await expect(run()).rejects.toBeInstanceOf(
          AwsTranscribeOperationPendingError,
        );
        expect(transcribe.delete).not.toHaveBeenCalled();
        await expect(run()).resolves.toMatchObject({
          track: { provider: "amazon-transcribe" },
        });
      });
      expect(transcribe.start).toHaveBeenCalledTimes(1);
    },
  );

  it("leaves the paid job running when the worker shuts down mid-poll", async () => {
    const abort = new AbortController();
    const reason = new Error("lease lost");
    const { provider, transcribe } = fixture();
    vi.mocked(transcribe.get).mockImplementationOnce(async () => {
      abort.abort(reason);
      throw reason;
    });
    await withAudio(async (inputPath) => {
      const input = { videoId: "M7lc1UVf-VE", inputPath };
      await expect(
        provider.transcribe({ ...input, signal: abort.signal }),
      ).rejects.toBe(reason);
      expect(transcribe.delete).not.toHaveBeenCalled();
      await expect(provider.transcribe(input)).resolves.toBeDefined();
    });
    expect(transcribe.start).toHaveBeenCalledTimes(1);
  });

  const inProgress = Object.assign(
    new Error("The job is IN_PROGRESS and can't be deleted."),
    { name: "BadRequestException" },
  );
  const notFound = Object.assign(
    new Error("The requested job couldn't be found."),
    { name: "BadRequestException" },
  );
  it.each([
    ["still running", { status: "running" }, true, "failed"],
    ["finished", { status: "completed" }, true, "completed"],
    ["failed", { status: "failed" }, false, "completed"],
    ["never existed", notFound, false, "completed"],
    ["unreachable", new Error("socket hang up"), true, "failed"],
  ] as const)(
    "settles a canceled job, which no retry will come back to: %s",
    async (_, amazon, billed, cleanup) => {
      const abort = new AbortController();
      const { provider, s3, transcribe } = fixture();
      const signals: (AbortSignal | undefined)[] = [];
      vi.mocked(transcribe.get)
        .mockImplementationOnce(async () => {
          abort.abort(
            Object.assign(new Error("canceled"), { code: workCanceledCode }),
          );
          throw abort.signal.reason;
        })
        .mockImplementation(async ({ signal }) => {
          signals.push(signal);
          if (amazon instanceof Error) throw amazon;
          return amazon;
        });
      vi.mocked(transcribe.delete).mockImplementation(async () => {
        if (amazon instanceof Error) throw amazon;
        if (amazon.status === "running") throw inProgress;
      });
      await withAudio(async (inputPath) => {
        await expect(
          provider.transcribe({
            videoId: "M7lc1UVf-VE",
            inputPath,
            signal: abort.signal,
          }),
        ).rejects.toMatchObject({
          constructor: ProviderFinalFailureError,
          billed,
          cleanup,
        });
      });
      // Asked once more, without the signal that already aborted.
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);
      // The private audio is deleted even while the job itself can't be.
      expect(s3.delete).toHaveBeenCalledTimes(2);
    },
  );

  it("frees a job canceled before its audio reached Amazon", async () => {
    const abort = new AbortController();
    const { provider, s3, transcribe } = fixture();
    vi.mocked(s3.put).mockImplementationOnce(async () => {
      abort.abort(
        Object.assign(new Error("canceled"), { code: workCanceledCode }),
      );
      throw abort.signal.reason;
    });
    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath,
          signal: abort.signal,
        }),
      ).rejects.toMatchObject({
        constructor: ProviderFinalFailureError,
        billed: false,
        cleanup: "completed",
      });
    });
    expect(transcribe.start).not.toHaveBeenCalled();
  });

  it("keeps a result that was paid for when canceled during cleanup", async () => {
    const abort = new AbortController();
    const { provider, transcribe } = fixture();
    vi.mocked(transcribe.delete).mockImplementationOnce(async () => {
      abort.abort(
        Object.assign(new Error("canceled"), { code: workCanceledCode }),
      );
      throw abort.signal.reason;
    });
    await withAudio(async (inputPath) => {
      const input = { videoId: "M7lc1UVf-VE", inputPath };
      await expect(
        provider.transcribe({ ...input, signal: abort.signal }),
      ).rejects.toMatchObject({
        constructor: ProviderFinalFailureError,
        billed: true,
        cleanup: "completed",
      });
      await expect(provider.transcribe(input)).resolves.toBeDefined();
    });
    expect(transcribe.start).toHaveBeenCalledTimes(1);
  });

  it("treats a job Amazon no longer has as final", async () => {
    const missing = Object.assign(
      new Error("The requested job couldn't be found."),
      { name: "BadRequestException" },
    );
    const { provider, transcribe } = fixture();
    vi.mocked(transcribe.get).mockRejectedValue(missing);
    vi.mocked(transcribe.delete).mockRejectedValue(missing);
    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toMatchObject({
        constructor: ProviderFinalFailureError,
        cleanup: "completed",
      });
    });
  });

  it("says a finished job with no usable words was still charged", async () => {
    const { provider } = fixture({
      output: new TextEncoder().encode(
        JSON.stringify({ results: { language_code: "en-US", items: [] } }),
      ),
    });
    await withAudio(async (inputPath) => {
      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toMatchObject({
        constructor: ProviderFinalFailureError,
        billed: true,
      });
    });
  });

  it("lets a new job retry audio that failed, but not the job that failed", async () => {
    const statuses = vi
      .fn<AwsTranscribeSender["get"]>()
      .mockResolvedValueOnce({ status: "failed" })
      .mockResolvedValue({ status: "completed" });
    const { provider, transcribe } = fixture({ statuses });
    await withAudio(async (inputPath) => {
      const run = (workId: string) =>
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath, workId });
      for (let attempt = 0; attempt < 2; attempt += 1)
        await expect(run("first")).rejects.toBeInstanceOf(
          ProviderFinalFailureError,
        );
      expect(transcribe.start).toHaveBeenCalledTimes(1);
      await expect(run("second")).resolves.toBeDefined();
      await expect(run("second")).resolves.toBeDefined();
    });
    expect(transcribe.start).toHaveBeenCalledTimes(2);
    const names = vi
      .mocked(transcribe.start)
      .mock.calls.map(([input]) => input.jobName);
    expect(new Set(names).size).toBe(2);
  });

  it("starts new work after a cancel, and settles the job it started", async () => {
    const { provider, transcribe } = fixture();
    await withAudio(async (inputPath) => {
      const cancel = async (workId: string) => {
        const abort = new AbortController();
        vi.mocked(transcribe.get)
          .mockImplementationOnce(async () => {
            vi.mocked(transcribe.delete).mockRejectedValueOnce(inProgress);
            abort.abort(
              Object.assign(new Error("canceled"), { code: workCanceledCode }),
            );
            throw abort.signal.reason;
          })
          .mockResolvedValueOnce({ status: "running" });
        await expect(
          provider.transcribe({
            videoId: "M7lc1UVf-VE",
            inputPath,
            workId,
            signal: abort.signal,
          }),
        ).rejects.toMatchObject({ billed: true, cleanup: "failed" });
        const { jobName } = vi.mocked(transcribe.start).mock.lastCall![0];
        expect(vi.mocked(transcribe.get).mock.lastCall![0].jobName).toBe(
          jobName,
        );
        return jobName;
      };
      const names = [await cancel("first"), await cancel("second")];
      await expect(
        provider.transcribe({
          videoId: "M7lc1UVf-VE",
          inputPath,
          workId: "third",
        }),
      ).resolves.toBeDefined();
      names.push(vi.mocked(transcribe.start).mock.lastCall![0].jobName);
      expect(new Set(names).size).toBe(3);
    });
  });

  it("keeps an unclear start open until its job is confirmed deleted", async () => {
    const { provider, transcribe } = fixture();
    vi.mocked(transcribe.start).mockRejectedValue(new Error("socket hang up"));
    vi.mocked(transcribe.delete).mockRejectedValueOnce(new Error("offline"));
    await withAudio(async (inputPath) => {
      const run = () =>
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath });
      const unclear = await run().catch((error: unknown) => error);
      expect(unclear).toBeInstanceOf(ProviderExecutionError);
      expect(unclear).not.toBeInstanceOf(ProviderFinalFailureError);
      await expect(run()).rejects.toBeInstanceOf(ProviderFinalFailureError);
    });
    expect(transcribe.start).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    "https://youtu.be/M7lc1UVf-VE",
    "s3://someone-else/audio.mp3",
    "file:///private/audio.mp3",
  ])(
    "rejects a remote or YouTube URL instead of sending it to Amazon: %s",
    async (inputPath) => {
      const { provider, s3, transcribe } = fixture();

      await expect(
        provider.transcribe({ videoId: "M7lc1UVf-VE", inputPath }),
      ).rejects.toMatchObject({ code: "provider_execution_failed" });
      expect(s3.put).not.toHaveBeenCalled();
      expect(transcribe.start).not.toHaveBeenCalled();
    },
  );
});
