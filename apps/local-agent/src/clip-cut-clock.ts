import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, open } from "node:fs/promises";

import { sha256Fingerprint } from "@research-video/export-settings";
import type { VerifiedVideoClock } from "@research-video/media";
import { z } from "zod";

type CutIdentity = {
  projectId: string;
  clipId: string;
  clipVersion: number;
  exportStartMs: number;
  exportEndMs: number;
};

export type TranscriptClockEvidence = Omit<
  VerifiedVideoClock,
  "audioStartOffset"
> & {
  schemaVersion: 1;
  transcriptVersionId: string;
  trackId: string;
  trackVersion: number;
  trackContentSha256: string;
  alignmentFingerprint: string;
  alignmentAudioSha256: string;
};

type AudioStartOffset = VerifiedVideoClock["audioStartOffset"];
type ClockManifest = CutIdentity & {
  audioStartOffset?: unknown;
  transcriptClock?: TranscriptClockEvidence & { mediaSha256: string };
};

const offsetSchema = z.strictObject({
  numerator: z.number().int(),
  denominator: z.number().int().positive(),
});
const transcriptClockId = "8a4266a98b524776bd451c894db33d53";
const audioStartOffsetId = "c30e9fa558be458a9873487a4c1824c6";
const boxSize = 56;
const boxHeaderSize = 24;

function uuidBox(id: string, digest: Buffer): Buffer {
  const box = Buffer.alloc(boxSize);
  box.writeUInt32BE(boxSize);
  box.write("uuid", 4, "ascii");
  box.write(id, 8, "hex");
  digest.copy(box, boxHeaderSize);
  return box;
}

function transcriptDigest(clock: TranscriptClockEvidence): Buffer {
  const fields = [...Object.keys(clock), "denominator", "numerator"].sort();
  return createHash("sha256").update(JSON.stringify(clock, fields)).digest();
}

function offsetBox(
  { clipId, clipVersion, exportEndMs, exportStartMs, projectId }: CutIdentity,
  audioStartOffset: AudioStartOffset,
  clockDigest: Buffer,
): Buffer {
  return uuidBox(
    audioStartOffsetId,
    Buffer.from(
      sha256Fingerprint({
        audioStartOffset,
        clipId,
        clipVersion,
        exportEndMs,
        exportStartMs,
        projectId,
        transcriptClockSha256: clockDigest.toString("hex"),
      }),
      "hex",
    ),
  );
}

/** Keep the existing transcript clock at EOF for readers of version 1. */
export async function commitCutClock(
  path: string,
  identity: CutIdentity,
  clock: TranscriptClockEvidence,
  offset: AudioStartOffset,
): Promise<void> {
  const digest = transcriptDigest(clock);
  await appendFile(
    path,
    Buffer.concat([
      offsetBox(identity, offset, digest),
      uuidBox(transcriptClockId, digest),
    ]),
  );
}

/** Verify the offset for an already authorized pin and byte-verified MP4. */
export async function verifyCutAudioStartOffset(
  path: string,
  manifest: ClockManifest,
  verified: Pick<CutIdentity, "projectId" | "clipId" | "clipVersion"> & {
    mediaSha256: string;
  },
): Promise<AudioStartOffset | undefined> {
  if (
    manifest.projectId !== verified.projectId ||
    manifest.clipId !== verified.clipId ||
    manifest.clipVersion !== verified.clipVersion
  ) {
    throw new Error("Clip manifest does not match the pinned revision.");
  }
  const tail = Buffer.alloc(boxSize * 2);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Cut MP4 is not a regular file.");
    if (info.size >= tail.length) {
      const { bytesRead } = await file.read(
        tail,
        0,
        tail.length,
        info.size - tail.length,
      );
      if (bytesRead !== tail.length)
        throw new Error("Cut MP4 changed during verification.");
    }
  } finally {
    await file.close();
  }
  const stored = tail.subarray(0, boxSize);
  const hasOffsetBox =
    stored.toString("hex", 8, boxHeaderSize) === audioStartOffsetId;
  if (manifest.audioStartOffset === undefined && !hasOffsetBox) return;
  const offset = offsetSchema.safeParse(manifest.audioStartOffset);
  const clock = manifest.transcriptClock;
  if (offset.success && clock?.mediaSha256 === verified.mediaSha256) {
    const { mediaSha256: _mediaSha256, ...evidence } = clock;
    const digest = transcriptDigest(evidence);
    if (
      stored.equals(offsetBox(manifest, offset.data, digest)) &&
      tail.subarray(boxSize).equals(uuidBox(transcriptClockId, digest))
    ) {
      return offset.data;
    }
  }
  throw new Error("Clip audio start offset failed MP4 verification.");
}
