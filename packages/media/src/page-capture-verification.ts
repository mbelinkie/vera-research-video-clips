import type { PageCapturePiece } from "@research-video/contracts";
import { inspectCapturePdf } from "./pdf-documents.ts";
import { inspectCapturePng } from "./still-images.ts";

/** Byte-level geometry independent of the chosen engine and its word list.
 * Visual same-observation registration remains an engine qualification check. */
export async function verifyPageCapturePiece(
  piece: PageCapturePiece,
): Promise<void> {
  const box = await inspectCapturePdf(piece.pdf);
  const expected = piece.geometry.pageBox;
  if (
    box.x !== expected.x ||
    box.y !== expected.y ||
    Math.abs(box.width - expected.width) > 1e-7 ||
    Math.abs(box.height - expected.height) > 1e-7
  )
    throw new Error("Capture PDF dimensions differ from its receipt.");
  const png = await inspectCapturePng(piece.png);
  if (png.width !== piece.rasterWidth || png.height !== piece.rasterHeight)
    throw new Error("Capture PNG dimensions differ from its receipt.");
}
