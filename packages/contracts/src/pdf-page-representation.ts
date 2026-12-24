// Mirrored from Timeline 82d947b3ff39925da3c177a1e23507bbcfec7649:
// packages/contracts/src/pdf-page-representation.ts (type declarations only).
// Timeline owns this wire shape; retain top-left PDF points and half-open rectangles.
export const PDF_PAGE_MANIFEST_SCHEMA =
  "vera.pdf-page-representation-manifest.v1" as const;
export type PageSize = Readonly<{ width: number; height: number }>;
export type PagePoint = Readonly<{ x: number; y: number }>;
export type PageRect = PageSize & PagePoint;
export type PageAffine = Readonly<{
  scaleX: number;
  scaleY: number;
  translateX: number;
  translateY: number;
}>;
export type PdfPageRepresentationV1 = Readonly<{
  version: 1;
  mimeType: "application/pdf";
  artifactId: string;
  digest: string;
  byteLength: number;
  pageIndex: 1;
  pageBox: PageRect;
  rotation: 0;
  userUnit: 1;
  logicalToRaster: PageAffine;
  logicalToPdf: PageAffine;
  playerRect: PageRect | null;
}>;
