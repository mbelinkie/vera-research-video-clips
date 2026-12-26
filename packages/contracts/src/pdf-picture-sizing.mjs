// Standard paper stays on the existing longest-edge scale. Only unusually
// tall portrait pages (such as a captured web page) fit by width.
export const isTallPdfPage = (width, height) => height > 2 * width;

// Shared embedded-image decode limit (independent of the page canvas).
export const maxPdfImagePixels = 16_000_000;

export const maxPdfPictureWidth = 2560;
export const maxPdfPictureHeight = 8192;
export const maxPdfPicturePixels = 5_010_000;

export function pdfPictureSize(width, height) {
  if (!(
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ))
    return undefined;
  const tall = isTallPdfPage(width, height);
  const scale = Math.min(
    maxPdfPictureWidth / (tall ? width : Math.max(width, height)),
    maxPdfPictureHeight / height,
    Math.sqrt(5_000_000 / (width * height)),
  );
  const picture = {
    scale,
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
  return Number.isFinite(scale) &&
    isPdfPictureSize(picture.width, picture.height)
    ? picture
    : undefined;
}

// Rounding both edges separately gives nearly every real page, US Letter
// included, a picture whose shape is very slightly off, and Timeline refuses a
// PDF page whose picture does not register exactly. Use the largest picture at
// most 2% smaller whose edges are both whole pixels at one scale. A page with
// no such size keeps the ordinary picture.
export function registeredPdfPictureSize(width, height) {
  const picture = pdfPictureSize(width, height);
  if (!picture) return undefined;
  for (let w = picture.width; w >= picture.width * 0.98; w--) {
    const scale = w / width;
    const h = Math.round(height * scale);
    if (Math.abs(scale * height - h) <= 1e-7 && isPdfPictureSize(w, h))
      return { scale, width: w, height: h };
  }
  return picture;
}

export function isPdfPictureSize(width, height) {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= maxPdfPictureWidth &&
    // Allow rounding at the tall/ordinary boundary (at most 1.5 pixels).
    height <=
      (height >= 2 * width - 1 ? maxPdfPictureHeight : maxPdfPictureWidth) &&
    width * height <= maxPdfPicturePixels
  );
}

export function pdfViewerScale(width, height, zoom, availableWidth) {
  return isTallPdfPage(width, height)
    ? (availableWidth * zoom) / width
    : (760 * zoom) / Math.max(width, height);
}

// Keep the browser canvas within a 64 MiB RGBA allocation and a bounded
// edge even at high zoom/DPR. CSS and the text layer still use the full
// viewport, so lowering raster density never changes selection geometry.
export function pdfViewerRasterSize(width, height, density) {
  const scale = Math.min(
    density,
    2,
    16384 / Math.max(width, height),
    Math.sqrt(16_000_000 / (width * height)),
  );
  // Round down when limiting the allocation, but preserve ordinary page
  // rendering's original ceil when that fits the budget.
  const w = Math.ceil(width * scale);
  const h = Math.ceil(height * scale);
  if (w <= 16384 && h <= 16384 && w * h <= 16_000_000)
    return { width: w, height: h };
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}
