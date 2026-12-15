import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readAlignmentWave } from "./alignment-wave.ts";

const hash = (bytes: Buffer) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const pcm = Buffer.from([0x01, 0x80, 0xff, 0x7f, 0x12, 0x34]);

function fmt() {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt16LE(1, 0);
  bytes.writeUInt16LE(1, 2);
  bytes.writeUInt32LE(16000, 4);
  bytes.writeUInt32LE(32000, 8);
  bytes.writeUInt16LE(2, 12);
  bytes.writeUInt16LE(16, 14);
  return bytes;
}

function chunk(id: string, payload: Buffer) {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, "ascii");
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([
    header,
    payload,
    // Nonzero pad bytes must affect the container digest, not the PCM digest.
    ...(payload.length % 2 ? [Buffer.from([0xe7])] : []),
  ]);
}

function wave(...chunks: Buffer[]) {
  const bytes = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.alloc(4),
    Buffer.from("WAVE"),
    ...chunks,
  ]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

const basic = () => wave(chunk("fmt ", fmt()), chunk("data", pcm));

async function withScratch(work: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "vera-alignment-wave-test-"));
  try {
    await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readFixture(dir: string, name: string, bytes: Buffer) {
  const path = join(dir, name + ".wav");
  await writeFile(path, bytes);
  return readAlignmentWave(path);
}

function identity(bytes: Buffer, samples: Buffer) {
  return {
    containerHash: hash(bytes),
    audio: {
      hash: hash(samples),
      sampleRate: 16000,
      durationSamples: samples.length / 2,
    },
  };
}

it("identifies identical PCM in canonical and tagged WAVs independently of the container", async () => {
  await withScratch(async (dir) => {
    const plain = basic();
    const tagged = wave(
      chunk("JUNK", Buffer.from([4, 5, 6])),
      chunk("fmt ", fmt()),
      chunk("data", pcm),
      chunk("LIST", Buffer.from([7, 8, 9])),
    );
    const a = await readFixture(dir, "plain", plain);
    const b = await readFixture(dir, "tagged", tagged);
    expect(a).toEqual(identity(plain, pcm));
    expect(b).toEqual(identity(tagged, pcm));
    expect(a.audio).toEqual(b.audio);
    expect(a.containerHash).not.toBe(b.containerHash);
  });
});

it("hashes only the PCM intersection across stream buffers, excluding leading and trailing chunks", async () => {
  await withScratch(async (dir) => {
    const samples = Buffer.alloc(70 * 1024);
    for (let i = 0; i < samples.length / 2; i++) {
      samples.writeInt16LE(((i * 193) % 65536) - 32768, i * 2);
    }
    const bytes = wave(
      chunk("fmt ", fmt()),
      chunk("JUNK", Buffer.alloc(65501, 0x9a)),
      chunk("data", samples),
      chunk("LIST", Buffer.alloc(135, 0xb3)),
    );
    expect(await readFixture(dir, "streamed", bytes)).toEqual(
      identity(bytes, samples),
    );
    const changed = Buffer.from(samples);
    changed[changed.length - 1]! ^= 1;
    const changedBytes = wave(chunk("fmt ", fmt()), chunk("data", changed));
    const result = await readFixture(dir, "changed", changedBytes);
    expect(result).toEqual(identity(changedBytes, changed));
    expect(result.audio.hash).not.toBe(hash(samples));
  });
});

function replaceUInt32(bytes: Buffer, offset: number, value: number) {
  bytes.writeUInt32LE(value, offset);
  return bytes;
}

function wrongFormat(offset: number, value: number, wide = false) {
  const format = fmt();
  if (wide) format.writeUInt32LE(value, offset);
  else format.writeUInt16LE(value, offset);
  return wave(chunk("fmt ", format), chunk("data", pcm));
}

function badMagic(offset: number, magic: string) {
  const bytes = basic();
  bytes.write(magic, offset, 4, "ascii");
  return bytes;
}

function highBitId(offset: number) {
  const bytes = basic();
  bytes[offset]! |= 0x80;
  return bytes;
}

const containerError = "Invalid alignment WAV container";
const chunkError = "Invalid alignment WAV chunk";
const formatError = "Invalid alignment WAV format";
const sampleError = "Invalid alignment WAV samples";
const pcmError = "Alignment WAV must be mono 16 kHz signed 16-bit PCM";
const missingError = "Alignment WAV is missing PCM";
const incompleteError = "Incomplete alignment WAV";
const formatChunk = () => chunk("fmt ", fmt());
const dataChunk = () => chunk("data", pcm);

const truncated = basic().subarray(0, -1);
const cases: [string, Buffer, string][] = [
  ["bad RIFF", badMagic(0, "RIFX"), containerError],
  ["bad WAVE", badMagic(8, "AVI "), containerError],
  ["high-bit RIFF impostor", highBitId(0), containerError],
  ["high-bit WAVE impostor", highBitId(8), containerError],
  ["high-bit fmt impostor", highBitId(12), missingError],
  ["high-bit data impostor", highBitId(36), missingError],
  [
    "RIFF size smaller than file",
    replaceUInt32(basic(), 4, basic().length - 9),
    containerError,
  ],
  [
    "RIFF size larger than file",
    replaceUInt32(basic(), 4, basic().length - 7),
    containerError,
  ],
  ["truncated RIFF header", basic().subarray(0, 11), incompleteError],
  ["truncated container", truncated, containerError],
  [
    "truncated data with corrected RIFF size",
    replaceUInt32(Buffer.from(truncated), 4, truncated.length - 8),
    chunkError,
  ],
  [
    "partial chunk header",
    wave(formatChunk(), dataChunk(), Buffer.from([1, 2, 3])),
    incompleteError,
  ],
  [
    "oversized data declaration",
    replaceUInt32(basic(), 40, 0xffffffff),
    chunkError,
  ],
  [
    "missing ancillary pad",
    wave(
      formatChunk(),
      dataChunk(),
      chunk("JUNK", Buffer.from([1])).subarray(0, -1),
    ),
    chunkError,
  ],
  ["missing fmt", wave(dataChunk()), missingError],
  ["missing data", wave(formatChunk()), missingError],
  [
    "duplicate fmt",
    wave(formatChunk(), formatChunk(), dataChunk()),
    formatError,
  ],
  [
    "duplicate data",
    wave(formatChunk(), dataChunk(), dataChunk()),
    sampleError,
  ],
  [
    "short fmt",
    wave(chunk("fmt ", fmt().subarray(0, 14)), dataChunk()),
    formatError,
  ],
  ["float tag", wrongFormat(0, 3), pcmError],
  ["stereo", wrongFormat(2, 2), pcmError],
  ["8 kHz", wrongFormat(4, 8000, true), pcmError],
  ["bad block alignment", wrongFormat(12, 4), pcmError],
  ["8 bits", wrongFormat(14, 8), pcmError],
  [
    "empty data",
    wave(formatChunk(), chunk("data", Buffer.alloc(0))),
    sampleError,
  ],
  [
    "odd data",
    wave(formatChunk(), chunk("data", Buffer.from([1, 2, 3]))),
    sampleError,
  ],
];

it.each(cases)("rejects %s", async (_name, bytes, message) => {
  await withScratch(async (dir) => {
    await expect(readFixture(dir, "invalid", bytes)).rejects.toThrow(message);
  });
});

it("refuses a directory and a symbolic link to an otherwise valid WAV", async () => {
  await withScratch(async (dir) => {
    const sub = join(dir, "directory.wav");
    const target = join(dir, "valid.wav");
    const link = join(dir, "link.wav");
    await mkdir(sub);
    const bytes = basic();
    await writeFile(target, bytes);
    await symlink(target, link);
    await expect(readAlignmentWave(sub)).rejects.toThrow("regular file");
    await expect(readAlignmentWave(link)).rejects.toMatchObject({
      code: "ELOOP",
    });
    await expect(readAlignmentWave(target)).resolves.toEqual(
      identity(bytes, pcm),
    );
  });
});
