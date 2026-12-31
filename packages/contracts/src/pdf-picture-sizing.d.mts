export function isTallPdfPage(width: number, height: number): boolean;
export const maxPdfImagePixels: number;
export const maxPdfPictureWidth: number;
export const maxPdfPictureHeight: number;
export const maxPdfPicturePixels: number;
export function pdfPictureSize(
  width: number,
  height: number,
): { scale: number; width: number; height: number } | undefined;
export function registeredPdfPictureSize(
  width: number,
  height: number,
): { scale: number; width: number; height: number } | undefined;
export function isPdfPictureSize(width: number, height: number): boolean;
export function pdfViewerScale(
  width: number,
  height: number,
  zoom: number,
  availableWidth: number,
): number;
export function pdfViewerRasterSize(
  width: number,
  height: number,
  density: number,
): { width: number; height: number };
