import {
  StillCropSchema,
  type PdfCropRequest,
  type LibraryItem,
  type StillAssetManifest,
  type PdfPreparationStatus,
} from "@research-video/contracts";

export type PdfBox = PdfCropRequest["crop"];
export type PdfPoint = { x: number; y: number };
const clamp = (n: number, low = 0, high = 1) =>
  Math.max(low, Math.min(high, n));
export function pdfPoint(
  x: number,
  y: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
): PdfPoint {
  return {
    x: clamp((x - rect.left) / rect.width),
    y: clamp((y - rect.top) / rect.height),
  };
}
export function pdfBoxBetween(a: PdfPoint, b: PdfPoint): PdfBox | undefined {
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y);
  const box = {
    x,
    y,
    width: Math.max(a.x, b.x) - x,
    height: Math.max(a.y, b.y) - y,
  };
  return box.width >= 0.005 &&
    box.height >= 0.005 &&
    StillCropSchema.safeParse(box).success
    ? box
    : undefined;
}
export const initialPdfBox: PdfBox = {
  x: 0.25,
  y: 0.25,
  width: 0.5,
  height: 0.5,
};
export function nudgePdfBox(box: PdfBox, key: string, resize: boolean): PdfBox {
  const dx = key === "ArrowLeft" ? -0.01 : key === "ArrowRight" ? 0.01 : 0;
  const dy = key === "ArrowUp" ? -0.01 : key === "ArrowDown" ? 0.01 : 0;
  return resize
    ? {
        ...box,
        width: clamp(box.width + dx, 0.005, 1 - box.x),
        height: clamp(box.height + dy, 0.005, 1 - box.y),
      }
    : {
        ...box,
        x: clamp(box.x + dx, 0, 1 - box.width),
        y: clamp(box.y + dy, 0, 1 - box.height),
      };
}
/**
 * The middle of the side a key moved, which the view should follow. Moving the
 * box leads with the side the arrow points to; resizing always moves the right
 * or bottom side.
 */
export function pdfBoxEdge(
  box: PdfBox,
  key: string,
  resize: boolean,
): PdfPoint {
  return {
    x:
      key === "ArrowLeft" && !resize
        ? box.x
        : key === "ArrowLeft" || key === "ArrowRight"
          ? box.x + box.width
          : box.x + box.width / 2,
    y:
      key === "ArrowUp" && !resize
        ? box.y
        : key === "ArrowUp" || key === "ArrowDown"
          ? box.y + box.height
          : box.y + box.height / 2,
  };
}
export function matchesTypedPdfReceipt(
  item: LibraryItem,
  page: number,
  text: string,
) {
  return (
    item.kind === "quote" &&
    item.content.pdfTypedPage?.page === page &&
    !item.content.highlight &&
    item.content.text === text
  );
}
export function matchesPdfCropReceipt(
  manifest: StillAssetManifest,
  page: number,
  digest: string,
  crop: PdfBox,
) {
  const p = manifest.provenance;
  return (
    p.kind === "pdf_page_crop" &&
    p.pdfPage?.page === page &&
    p.pdfPage.documentSha256 === digest &&
    !!p.crop &&
    (["x", "y", "width", "height"] as const).every(
      (key) => p.crop![key] === crop[key],
    )
  );
}

/** A capture belongs only to the current, successfully prepared page. */
export function pdfCaptureAllowed(
  canWrite: boolean,
  digest: string | undefined,
  preparation: PdfPreparationStatus | null | undefined,
  page: number,
  mode: "box" | "typed",
): boolean {
  if (
    !canWrite ||
    !digest ||
    !preparation ||
    preparation.documentSha256 !== digest ||
    !preparation.open ||
    !Number.isSafeInteger(page) ||
    page < 1
  )
    return false;
  const entry = preparation.pages[page - 1];
  return (
    entry?.page === page &&
    (entry.state === "ready-no-text" ||
      (mode === "box" && entry.state === "ready-text"))
  );
}
