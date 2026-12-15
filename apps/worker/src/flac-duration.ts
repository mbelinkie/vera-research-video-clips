import { open } from "node:fs/promises";

/**
 * Whole audio seconds (rounded up) from a FLAC STREAMINFO header, or undefined
 * when the file is not a FLAC with a known sample count. Reads 42 bytes only.
 */
export async function flacDurationSeconds(
  path: string,
): Promise<number | undefined> {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(42);
    const { bytesRead } = await handle.read(header, 0, 42, 0);
    if (bytesRead < 42 || header.toString("latin1", 0, 4) !== "fLaC")
      return undefined;
    if ((header[4]! & 0x7f) !== 0) return undefined; // first block must be STREAMINFO
    const sampleRate =
      (header[18]! << 12) | (header[19]! << 4) | (header[20]! >> 4);
    const totalSamples =
      (header[21]! & 0x0f) * 2 ** 32 + header.readUInt32BE(22);
    if (sampleRate <= 0 || totalSamples <= 0) return undefined;
    return Math.ceil(totalSamples / sampleRate);
  } finally {
    await handle.close();
  }
}
