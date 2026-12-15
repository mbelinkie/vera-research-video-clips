import {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { expect, it } from "vitest";

import { readImageExifOrientation } from "./image-exif-orientation.ts";

type ByteOrder = "II" | "MM";

// A TIFF header, one 12-byte IFD entry, and a zero next-IFD pointer.
function tiff(
  order: ByteOrder,
  orientation: number,
  options: {
    tag?: number;
    type?: number;
    count?: number;
    magic?: number;
    directory?: number;
    entries?: number;
  } = {},
) {
  const bytes = Buffer.alloc(26);
  bytes.write(order);
  const u16 = (value: number, offset: number) =>
    order === "II"
      ? bytes.writeUInt16LE(value, offset)
      : bytes.writeUInt16BE(value, offset);
  const u32 = (value: number, offset: number) =>
    order === "II"
      ? bytes.writeUInt32LE(value, offset)
      : bytes.writeUInt32BE(value, offset);
  u16(options.magic ?? 42, 2);
  u32(options.directory ?? 8, 4);
  u16(options.entries ?? 1, 8);
  u16(options.tag ?? 0x0112, 10);
  u16(options.type ?? 3, 12);
  u32(options.count ?? 1, 14);
  u16(orientation, 18);
  return bytes;
}

const soi = Buffer.from([0xff, 0xd8]);
const eoi = Buffer.from([0xff, 0xd9]);
const prefix = Buffer.from("Exif\0\0");
function segment(marker: number, payload: Buffer) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}
const app1 = (bytes: Buffer) => segment(0xe1, Buffer.concat([prefix, bytes]));
const jpeg = (...segments: Buffer[]) => Buffer.concat([soi, ...segments, eoi]);

function orientationOf(bytes: Buffer) {
  const directory = mkdtempSync(join(tmpdir(), "vera-exif-test-"));
  try {
    const file = join(directory, "image");
    writeFileSync(file, bytes);
    const fd = openSync(file, "r");
    try {
      return readImageExifOrientation(fd);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each(
  (["II", "MM"] as const).flatMap((order) =>
    [1, 2, 3, 4, 5, 6, 7, 8].map((value) => [order, value] as const),
  ),
)("reads JPEG %s orientation %i", (order, value) => {
  expect(orientationOf(jpeg(app1(tiff(order, value))))).toBe(value);
});

it("skips APP0, non-EXIF APP1 and fill bytes before an EXIF marker", () => {
  expect(
    orientationOf(
      jpeg(
        segment(0xe0, Buffer.from("JFIF")),
        segment(0xe1, Buffer.from("XMP")),
        Buffer.from([0xff, 0xff]),
        app1(tiff("MM", 7)),
      ),
    ),
  ).toBe(7);
});

it.each([
  ["empty", Buffer.alloc(0)],
  ["unrecognized", Buffer.from("not an image")],
  ["SOI only", soi],
  ["no APP1", jpeg(segment(0xe0, Buffer.from("JFIF")))],
  ["non-EXIF APP1", jpeg(segment(0xe1, Buffer.from("XMP")))],
  ["after SOS", jpeg(Buffer.from([0xff, 0xda, 0, 2]), app1(tiff("II", 6)))],
  ["after EOI", jpeg(eoi, app1(tiff("II", 6)))],
  ["truncated length", Buffer.concat([soi, Buffer.from([0xff, 0xe1, 0])])],
  [
    "impossible length",
    jpeg(Buffer.from([0xff, 0xe1, 0, 1]), app1(tiff("II", 6))),
  ],
  ["truncated APP1", Buffer.concat([soi, app1(tiff("II", 6)).subarray(0, -5)])],
  ["trailing fill", Buffer.concat([soi, Buffer.from([0xff, 0xff, 0xff])])],
] as const)("defaults safely for JPEG/container %s", (_label, bytes) => {
  expect(orientationOf(bytes)).toBe(1);
});

it.each([
  [
    "invalid byte order",
    Buffer.concat([Buffer.from("ZZ"), tiff("II", 6).subarray(2)]),
  ],
  ["invalid magic", tiff("MM", 6, { magic: 43 })],
  ["missing orientation tag", tiff("II", 6, { tag: 0x0100 })],
  ["invalid type", tiff("MM", 6, { type: 4 })],
  ["invalid count", tiff("II", 6, { count: 2 })],
  ["zero orientation", tiff("II", 0)],
  ["orientation above range", tiff("MM", 9)],
  ["IFD before header", tiff("II", 6, { directory: 4 })],
  ["IFD out of bounds", tiff("MM", 6, { directory: 0xffffffff })],
  ["entry count out of bounds", tiff("II", 6, { entries: 65535 })],
  ["short header", tiff("MM", 6).subarray(0, 7)],
  ["short entry", tiff("II", 6).subarray(0, 20)],
] as const)("defaults safely for TIFF %s", (_label, bytes) => {
  expect(orientationOf(jpeg(app1(bytes)))).toBe(1);
});

function pngChunk(type: string, payload: Buffer) {
  const data = Buffer.concat([Buffer.from(type), payload]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(data));
  return Buffer.concat([length, data, crc]);
}
const png = (...chunks: Buffer[]) =>
  Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ...chunks]);

it("reads a PNG eXIf chunk only with a complete, correct CRC", () => {
  const chunk = pngChunk("eXIf", tiff("MM", 8));
  const bad = Buffer.from(chunk);
  bad[bad.length - 1]! ^= 1;
  expect(orientationOf(png(pngChunk("tEXt", Buffer.from("a\0b")), chunk))).toBe(
    8,
  );
  expect(orientationOf(png(bad))).toBe(1);
  expect(orientationOf(png(chunk.subarray(0, -1)))).toBe(1);
  expect(orientationOf(png(pngChunk("IEND", Buffer.alloc(0)), chunk))).toBe(1);
});

function riffChunk(type: string, payload: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length);
  return Buffer.concat([
    Buffer.from(type),
    size,
    payload,
    Buffer.alloc(payload.length % 2),
  ]);
}
function webp(...chunks: Buffer[]) {
  const body = Buffer.concat([Buffer.from("WEBP"), ...chunks]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("RIFF"), size, body]);
}

it("reads WebP EXIF after an odd-sized padded chunk and honors RIFF bounds", () => {
  const exif = riffChunk("EXIF", Buffer.concat([prefix, tiff("II", 5)]));
  const image = webp(riffChunk("XMP ", Buffer.from("odd")), exif);
  expect(orientationOf(image)).toBe(5);
  expect(orientationOf(webp(riffChunk("EXIF", tiff("MM", 7))))).toBe(7);
  expect(orientationOf(image.subarray(0, -1))).toBe(1);
  const shortRiff = Buffer.from(image);
  shortRiff.writeUInt32LE(4, 4);
  expect(orientationOf(shortRiff)).toBe(1);
  const missingPad = webp(
    riffChunk("EXIF", Buffer.concat([tiff("II", 6), Buffer.alloc(1)])).subarray(
      0,
      -1,
    ),
  );
  expect(orientationOf(missingPad)).toBe(1);
});
