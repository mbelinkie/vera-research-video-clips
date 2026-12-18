import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MediaCommandRunner } from "./index.ts";
import { prepareSourceAudioClock } from "./video-clock.ts";

// Tiny structural fixtures, independent of installed FFmpeg versions. The
// synthetic decoder returns internally consistent PCM even on truncated input.
function box(type: string, payload: number, extended = false) {
  const header = extended ? 16 : 8;
  const bytes = Buffer.alloc(header + payload);
  bytes.writeUInt32BE(extended ? 1 : bytes.length);
  bytes.write(type, 4, "latin1");
  if (extended) bytes.writeBigUInt64BE(BigInt(bytes.length), 8);
  return bytes;
}
function mp4(extended = false) {
  return Buffer.concat([
    box("ftyp", 8),
    box("moov", 0),
    box("mdat", 8, extended),
  ]);
}
function wave() {
  const bytes = Buffer.alloc(52);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(44, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(8, 40);
  return bytes;
}

describe("source clock integrity independent of decoder behavior", () => {
  let root: string;
  let sourcePath: string;
  beforeEach(async () => {
    root = await mkdtemp(
      join(await realpath(tmpdir()), "research-clock-integrity-"),
    );
    sourcePath = join(root, "source.mp4");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  function prepare(fatalDecodeError = false) {
    const runner: MediaCommandRunner = {
      async run(_executable, args) {
        if (fatalDecodeError && args.includes("-xerror"))
          throw new Error("Synthetic fatal decoder error");
        const trace = args[args.indexOf("-stats_enc_pre:a") + 1]!;
        const output = args.at(-1)!;
        if (output.endsWith(".flac")) {
          await writeFile(output, "synthetic FLAC");
          await writeFile(trace, "0 0 1/48000 0 12\n");
        } else {
          await writeFile(output, wave());
          await writeFile(trace, "0 0 1/16000 0 4\n");
        }
        return { stdout: "", stderr: "" };
      },
    };
    return prepareSourceAudioClock({
      ffmpeg: "synthetic",
      runner,
      timeoutMs: 1000,
      sourcePath,
      scratchDirectory: root,
    });
  }
  it("certifies internally consistent PCM from complete ordinary and extended boxes", async () => {
    for (const extended of [false, true]) {
      await writeFile(sourcePath, mp4(extended));
      expect(await prepare()).toMatchObject({
        native: { first: 0n, rate: 48000n, samples: 12n },
        audio: { durationSamples: 4 },
      });
    }
  });
  it("does not certify truncated finite MP4 boxes even when decoding succeeds", async () => {
    for (const extended of [false, true]) {
      const bytes = mp4(extended);
      await writeFile(sourcePath, bytes.subarray(0, bytes.length - 4));
      expect(await prepare()).toBeUndefined();
    }
  });
  it("does not certify when the decoder reports a fatal error", async () => {
    await writeFile(sourcePath, mp4());
    expect(await prepare(true)).toBeUndefined();
  });
});
