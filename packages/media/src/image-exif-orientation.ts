import { fstatSync, readSync } from "node:fs";

const MaxOrientationProbeBytes = 128 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const exifPrefix = Buffer.from("Exif\0\0");

// Orientation is a single SHORT in TIFF's first image file directory.
function tiffOrientation(exif: Buffer) {
  const tiff = exif.subarray(0, exifPrefix.length).equals(exifPrefix)
    ? exif.subarray(exifPrefix.length)
    : exif;
  if (tiff.length < 8) return;
  const byteOrder = tiff.readUInt16BE(0);
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return;
  const read16 = (offset: number) =>
    byteOrder === 0x4949
      ? tiff.readUInt16LE(offset)
      : tiff.readUInt16BE(offset);
  const read32 = (offset: number) =>
    byteOrder === 0x4949
      ? tiff.readUInt32LE(offset)
      : tiff.readUInt32BE(offset);
  const directory = read32(4);
  if (read16(2) !== 42 || directory < 8 || directory + 2 > tiff.length) return;
  const entries = directory + 2;
  const end = entries + read16(directory) * 12;
  if (end > tiff.length) return;
  for (let entry = entries; entry < end; entry += 12) {
    if (read16(entry) !== 0x0112) continue;
    if (read16(entry + 2) !== 3 || read32(entry + 4) !== 1) return;
    const orientation = read16(entry + 8);
    return orientation >= 1 && orientation <= 8 ? orientation : undefined;
  }
}

function jpegExif(bytes: Buffer) {
  let offset = 2;
  while (offset + 1 < bytes.length && bytes[offset] === 0xff) {
    // Fill bytes can precede a marker. Image data starts at the SOS marker.
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    const payload = offset + 2;
    if (
      marker === 0xe1 &&
      length >= 2 + exifPrefix.length &&
      bytes.subarray(payload, payload + exifPrefix.length).equals(exifPrefix)
    )
      return bytes.subarray(payload, offset + length);
    offset += length;
  }
}

// PNG uses IEEE CRC-32 over the chunk type and payload.
const pngCrcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++)
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

function pngCrc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes)
    crc = (crc >>> 8) ^ pngCrcTable[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

function pngExif(bytes: Buffer) {
  let offset = pngSignature.length;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length) return;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "eXIf") {
      if (pngCrc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
        return;
      return bytes.subarray(offset + 8, end);
    }
    if (type === "IEND") return;
    offset = end + 4; // CRC
  }
}

function webpExif(bytes: Buffer) {
  const riffEnd = 8 + bytes.readUInt32LE(4);
  if (riffEnd > bytes.length) return;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const length = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + length;
    const next = end + (length % 2);
    if (next > riffEnd) return;
    if (bytes.toString("latin1", offset, offset + 4) === "EXIF")
      return bytes.subarray(offset + 8, end);
    offset = next;
  }
}

function findExif(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegExif(bytes);
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature))
    return pngExif(bytes);
  if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return webpExif(bytes);
}

export function readImageExifOrientation(fd: number) {
  const { size } = fstatSync(fd);
  if (size <= 0 || size > MaxOrientationProbeBytes) return 1;
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const read = readSync(fd, bytes, offset, size - offset, offset);
    if (!read) return 1;
    offset += read;
  }
  const exif = findExif(bytes);
  return exif ? (tiffOrientation(exif) ?? 1) : 1;
}
