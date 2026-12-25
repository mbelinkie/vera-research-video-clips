import sharp, { type Metadata } from "sharp";

export type NormalizedCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type StillImage = {
  bytes: Buffer;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
};
export type PreparedStill = {
  original: StillImage;
  display: StillImage;
  thumbnail: StillImage;
};

export class InvalidStillImage extends Error {}

export const MAX_STILL_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 25_000_000;
const decodeOptions = {
  failOn: "warning",
  limitInputPixels: MAX_PIXELS,
} as const;

function sniff(bytes: Buffer): StillImage["mimeType"] {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  throw new InvalidStillImage("Choose a JPEG, PNG or WebP image.");
}

function isAnimatedPng(bytes: Buffer) {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IEND") break;
    offset += size + 12;
  }
  return false;
}

function snapPixelEdge(value: number) {
  const nearest = Math.round(value);
  // Normalized addition and pixel scaling can introduce a few ULPs of error.
  return Math.abs(value - nearest) <= 2 * Number.EPSILON * Math.abs(value)
    ? nearest
    : value;
}

function outwardPixelRange(start: number, end: number, limit: number) {
  const left = Math.floor(snapPixelEdge(start));
  const right = Math.min(limit, Math.ceil(snapPixelEdge(end)));
  // Do not collapse an otherwise valid, extremely narrow fractional crop.
  return right > left
    ? ([left, right] as const)
    : ([Math.floor(start), Math.min(limit, Math.ceil(end))] as const);
}

function cropPixels(crop: NormalizedCrop, width: number, height: number) {
  const { x, y, width: w, height: h } = crop;
  if (
    ![x, y, w, h].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    w <= 0 ||
    h <= 0 ||
    x + w > 1 ||
    y + h > 1
  )
    throw new InvalidStillImage("Crop must fit within the image.");
  const [left, right] = outwardPixelRange(x * width, (x + w) * width, width);
  const [top, bottom] = outwardPixelRange(y * height, (y + h) * height, height);
  if (right <= left || bottom <= top)
    throw new InvalidStillImage("Crop must contain at least one pixel.");
  return { left, top, width: right - left, height: bottom - top };
}

function validateMetadata(
  metadata: Metadata,
  mimeType: StillImage["mimeType"],
  bytes: Buffer,
) {
  if (
    mimeType !== "image/" + metadata.format ||
    !metadata.width ||
    !metadata.height
  )
    throw new InvalidStillImage("The image format could not be verified.");
  if (metadata.width * metadata.height > MAX_PIXELS)
    throw new InvalidStillImage("This image exceeds the 25 megapixel limit.");
  if (
    (metadata.pages ?? 1) > 1 ||
    (mimeType === "image/png" && isAnimatedPng(bytes))
  )
    throw new InvalidStillImage("Choose a single-frame image.");
  return { width: metadata.width, height: metadata.height };
}

export async function prepareStill(
  bytes: Buffer,
  crop?: NormalizedCrop,
): Promise<PreparedStill> {
  if (bytes.byteLength > MAX_STILL_BYTES)
    throw new InvalidStillImage("This image exceeds the 20 MiB limit.");
  const mimeType = sniff(bytes);
  try {
    const input = sharp(bytes, decodeOptions);
    const size = validateMetadata(await input.metadata(), mimeType, bytes);
    const oriented = await input
      .autoOrient()
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = oriented.info;
    const raster = sharp(oriented.data, {
      raw: { width, height, channels },
      limitInputPixels: MAX_PIXELS,
    });
    if (crop) raster.extract(cropPixels(crop, width, height));
    const full = await raster
      .webp({ lossless: true })
      .toBuffer({ resolveWithObject: true });
    if (full.data.length > MAX_STILL_BYTES)
      throw new InvalidStillImage(
        "The processed image exceeds the 20 MiB limit.",
      );
    const display: StillImage = {
      bytes: full.data,
      mimeType: "image/webp",
      width: full.info.width,
      height: full.info.height,
    };
    const thumb = await sharp(display.bytes, decodeOptions)
      .resize({
        width: 320,
        height: 320,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true });
    return {
      original: crop ? display : { bytes, mimeType, ...size },
      display,
      thumbnail: {
        bytes: thumb.data,
        mimeType: "image/webp",
        width: thumb.info.width,
        height: thumb.info.height,
      },
    };
  } catch (error) {
    if (error instanceof InvalidStillImage) throw error;
    throw new InvalidStillImage(
      "The image could not be decoded within the supported image limits.",
    );
  }
}

export async function prepareReferenceThumbnail(bytes: Buffer) {
  const mimeType = sniff(bytes);
  const image = sharp(bytes, decodeOptions);
  const { width, height } = validateMetadata(
    await image.metadata(),
    mimeType,
    bytes,
  );
  if (width > 320 || height > 320)
    throw new InvalidStillImage("The thumbnail must fit within 320 pixels.");
  return image
    .autoOrient()
    .resize(320, 320, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 65 })
    .toBuffer();
}

/** Verify a paired capture PNG without rewriting its original immutable bytes. */
export async function inspectCapturePng(bytes: Uint8Array) {
  const original = Buffer.from(bytes);
  if (original.byteLength > MAX_STILL_BYTES || sniff(original) !== "image/png")
    throw new InvalidStillImage("Expected a bounded PNG capture.");
  const image = sharp(original, decodeOptions);
  const size = validateMetadata(await image.metadata(), "image/png", original);
  // Metadata alone does not prove the image decodes.
  await image.stats();
  return size;
}

export class WrongStripSize extends InvalidStillImage {}

/**
 * Verify one strip of a saved page without rewriting its bytes. The size is
 * compared before decoding, and decoding proves the picture is whole.
 */
export async function inspectPageStrip(
  bytes: Uint8Array,
  expected: { width: number; height: number },
): Promise<"image/png" | "image/jpeg"> {
  const original = Buffer.from(bytes);
  if (original.byteLength > MAX_STILL_BYTES)
    throw new InvalidStillImage("This image exceeds the 20 MiB limit.");
  const mimeType = sniff(original);
  if (mimeType === "image/webp")
    throw new InvalidStillImage("Expected a PNG or JPEG page picture.");
  try {
    const image = sharp(original, decodeOptions);
    const metadata = await image.metadata();
    const size = validateMetadata(metadata, mimeType, original);
    if (size.width !== expected.width || size.height !== expected.height)
      throw new WrongStripSize("The page picture is not the stated size.");
    // A rotated picture would not line up with its words.
    if ((metadata.orientation ?? 1) !== 1)
      throw new InvalidStillImage("Expected an unrotated page picture.");
    await image.stats();
  } catch (error) {
    if (error instanceof InvalidStillImage) throw error;
    throw new InvalidStillImage("The page picture could not be decoded.");
  }
  return mimeType;
}
