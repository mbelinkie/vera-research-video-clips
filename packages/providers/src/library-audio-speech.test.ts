import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { MaxAudioBytes } from "@research-video/contracts";
import {
  monoPcmWave,
  type WithVerifiedAudioFile,
} from "./library-audio-media.ts";
import { createLibraryAudioTranscriber } from "./library-audio-speech.ts";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const exec = promisify(execFile);

it("shares the speech lock, honors abort, and binds descriptor speech to the original hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reference-speech-test-"));
  try {
    const path = join(dir, "large.wav");
    await exec(ffmpeg, [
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
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    const originalSha256 = hash.digest("hex");
    // Fake Whisper consumes the bounded 16kHz WAV over stdin and emits
    // real provider JSON. No model or network request is involved.
    const fake = join(dir, "whisper");
    await writeFile(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const hash = crypto.createHash("sha256");
let size = 0;
process.stdin.on("data", chunk => { size += chunk.length; hash.update(chunk); });
process.stdin.on("end", () => {
  if (![32044, 9600044].includes(size)) process.exit(1);
  fs.writeFileSync(process.argv[process.argv.indexOf("-of") + 1] + ".json",
    JSON.stringify({result:{language:"en"}, transcription:[{offsets:{from:0,to:500},text:hash.digest("hex")}]}));
});
`,
      { mode: 0o700 },
    );
    const transcribe = createLibraryAudioTranscriber({
      executable: fake,
      modelPath: join(dir, "unused.bin"),
      modelName: "fixture",
      ffmpeg,
    });
    let handles = 0;
    const withFile: WithVerifiedAudioFile = async (work) => {
      handles++;
      const file = await open(path, "r");
      try {
        return await work(file);
      } finally {
        await file.close();
      }
    };
    const controller = new AbortController();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sourceId = randomUUID();
    const pending = transcribe.reference(
      sourceId,
      async (work) => {
        markEntered();
        await resumed;
        return withFile(work);
      },
      originalSha256,
      300_000,
      controller.signal,
    );
    await entered;
    const small = monoPcmWave(Buffer.alloc(32_000), 16_000);
    try {
      await expect(transcribe(sourceId, small, 1000)).rejects.toMatchObject({
        statusCode: 429,
      });
    } finally {
      controller.abort();
      resume();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    }
    const transcript = await transcribe.reference(
      sourceId,
      withFile,
      originalSha256,
      300_000,
      new AbortController().signal,
    );
    expect(transcript.audioSha256).toBe(originalSha256);
    expect(transcript.segments[0]?.text).toMatch(/^[a-f0-9]{64}$/);
    expect(transcript.segments[0]?.text).not.toBe(originalSha256);
    expect(handles).toBe(3);
    const buffered = await transcribe(sourceId, small, 1000);
    expect(buffered.audioSha256).toBe(
      createHash("sha256").update(small).digest("hex"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);
