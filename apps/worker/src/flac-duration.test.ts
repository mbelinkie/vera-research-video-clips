import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { flacDurationSeconds } from "./flac-duration.ts";

function flac(sampleRate: number, totalSamples: number): Buffer {
  const buffer = Buffer.alloc(42);
  buffer.write("fLaC", 0, "latin1");
  buffer[4] = 0x80; // last block, STREAMINFO
  buffer.writeUIntBE(34, 5, 3);
  buffer[18] = sampleRate >> 12;
  buffer[19] = (sampleRate >> 4) & 0xff;
  buffer[20] = ((sampleRate & 0x0f) << 4) | 0x02;
  buffer[21] =
    (buffer[21]! & 0xf0) | (Math.floor(totalSamples / 2 ** 32) & 0x0f);
  buffer.writeUInt32BE(totalSamples >>> 0, 22);
  return buffer;
}

describe("flacDurationSeconds", () => {
  it("reads rounded-up seconds from STREAMINFO and rejects unknown input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flac-"));
    try {
      await writeFile(join(dir, "a.flac"), flac(16_000, 16_000 * 90 + 1));
      await writeFile(join(dir, "zero.flac"), flac(16_000, 0));
      await writeFile(join(dir, "bad.flac"), Buffer.alloc(42));
      expect(await flacDurationSeconds(join(dir, "a.flac"))).toBe(91);
      expect(await flacDurationSeconds(join(dir, "zero.flac"))).toBeUndefined();
      expect(await flacDurationSeconds(join(dir, "bad.flac"))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
