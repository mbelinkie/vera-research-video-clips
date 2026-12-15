import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMediaTempDirectory } from "../../../tests/fixtures/media-temp-directory.ts";
import {
  commitCutClock,
  verifyCutAudioStartOffset,
  type TranscriptClockEvidence,
} from "./clip-cut-clock.ts";

const identity = {
  projectId: "project",
  clipId: "clip",
  clipVersion: 1,
  exportStartMs: 0,
  exportEndMs: 1000,
};
const clock: TranscriptClockEvidence = {
  schemaVersion: 1,
  transcriptVersionId: "transcript",
  trackId: "track",
  trackVersion: 1,
  trackContentSha256: "a".repeat(64),
  alignmentFingerprint: "b".repeat(64),
  alignmentAudioSha256: "c".repeat(64),
  firstFrame: { numerator: 0, denominator: 24 },
  frameDuration: { numerator: 1, denominator: 24 },
  frameCount: 24,
};

describe("cut clock evidence", () => {
  let root: string;
  let path: string;
  let mediaSha256: string;
  // The alignment-audio clock is source-relative, not the rendered stream's
  // AAC start timestamp. Use a nonzero signed rational as independent evidence.
  const offset = { numerator: 1, denominator: 4 };

  beforeEach(async () => {
    root = await createMediaTempDirectory("cut-clock-");
    path = join(root, "cut.mp4");
    execFileSync(
      "ffmpeg",
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=s=32x32:r=24:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        path,
      ],
      { timeout: 10_000 },
    );
    await commitCutClock(path, identity, clock, offset);
    mediaSha256 = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  function manifest() {
    return {
      ...identity,
      audioStartOffset: offset,
      transcriptClock: { ...clock, mediaSha256 },
    };
  }

  function pin() {
    return { ...identity, mediaSha256 };
  }

  it("accepts exactly the committed rational and rejects an offset one second away", async () => {
    await expect(
      verifyCutAudioStartOffset(path, manifest(), pin()),
    ).resolves.toEqual(offset);
    await expect(
      verifyCutAudioStartOffset(
        path,
        { ...manifest(), audioStartOffset: { numerator: 5, denominator: 4 } },
        pin(),
      ),
    ).rejects.toThrow("Clip audio start offset failed MP4 verification.");
  });

  it("rejects malformed rationals and an altered transcript clock", async () => {
    for (const audioStartOffset of [
      { numerator: 1, denominator: 0 },
      { numerator: 1, denominator: -4 },
      { numerator: 0.25, denominator: 1 },
      { ...offset, extra: true },
    ]) {
      await expect(
        verifyCutAudioStartOffset(
          path,
          { ...manifest(), audioStartOffset },
          pin(),
        ),
      ).rejects.toThrow("Clip audio start offset failed MP4 verification.");
    }
    await expect(
      verifyCutAudioStartOffset(
        path,
        {
          ...manifest(),
          transcriptClock: { ...manifest().transcriptClock, frameCount: 25 },
        },
        pin(),
      ),
    ).rejects.toThrow("Clip audio start offset failed MP4 verification.");
  });

  it("binds the clock to the exact export range and verified media digest", async () => {
    await expect(
      verifyCutAudioStartOffset(
        path,
        { ...manifest(), exportEndMs: 2000 },
        pin(),
      ),
    ).rejects.toThrow("Clip audio start offset failed MP4 verification.");
    await expect(
      verifyCutAudioStartOffset(path, manifest(), {
        ...pin(),
        mediaSha256: "d".repeat(64),
      }),
    ).rejects.toThrow("Clip audio start offset failed MP4 verification.");
  });

  it("rejects a damaged transcript UUID box even when the new file digest is authorized", async () => {
    const bytes = await readFile(path);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    await writeFile(path, bytes);
    mediaSha256 = createHash("sha256").update(bytes).digest("hex");
    await expect(
      verifyCutAudioStartOffset(path, manifest(), pin()),
    ).rejects.toThrow("Clip audio start offset failed MP4 verification.");
  });

  it("does not open a symlink to otherwise valid committed media", async () => {
    const alias = join(root, "alias.mp4");
    await symlink(path, alias);
    await expect(
      verifyCutAudioStartOffset(alias, manifest(), pin()),
    ).rejects.toThrow();
  });
});
