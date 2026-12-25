// Wire validator mirrored from Timeline #1868 (e7c840f11). Keep strict geometry and digest conventions aligned.
import { createHash } from "node:crypto";
type ResearchPageRevisionSourceV2 = Readonly<{
  kind: "research_page_revision";
  researchProjectId: string;
  sourceId: string;
  pageId: string;
  revision: number;
  revisionHash: string;
  captureId: string;
  rasterDigest: string;
  width: number;
  height: number;
}>;

export type QualifiedPdfPageGeometry = Readonly<{
  width: number;
  height: number;
  rasterWidth: number;
  rasterHeight: number;
}>;
export const PDF_PAGE_MAX_BYTES = 16 * 1024 * 1024;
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
export type PdfPageRepresentationManifestV1 = Readonly<{
  raster: Readonly<{ artifactId: string; digest: string; byteLength: number }> &
    PageSize;
  profile: Readonly<{ id: string; version: number; digest: string }>;
  logicalRegion: PageRect;
  viewport: PageSize;
  scrollOrigin: PagePoint;
  deviceScaleFactor: number;
}>;
const digestPattern = /^sha256:[0-9a-f]{64}$/u;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error("Invalid PDF page representation manifest.");
}
function exact(
  value: unknown,
  keys: readonly string[],
): asserts value is Record<string, unknown> {
  requireValid(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  );
}
function identifier(value: unknown): asserts value is string {
  requireValid(typeof value === "string" && uuidPattern.test(value));
}
function digest(value: unknown): asserts value is string {
  requireValid(typeof value === "string" && digestPattern.test(value));
}
function finite(value: unknown): asserts value is number {
  requireValid(typeof value === "number" && Number.isFinite(value));
}
function positive(value: unknown): asserts value is number {
  finite(value);
  requireValid(value > 0);
}
function positiveInteger(value: unknown): asserts value is number {
  positive(value);
  requireValid(Number.isSafeInteger(value));
}
function point(value: unknown): asserts value is PagePoint {
  exact(value, ["x", "y"]);
  finite(value.x);
  finite(value.y);
}
function size(value: unknown): asserts value is PageSize {
  exact(value, ["width", "height"]);
  positive(value.width);
  positive(value.height);
}
function rect(value: unknown): asserts value is PageRect {
  exact(value, ["x", "y", "width", "height"]);
  finite(value.x);
  finite(value.y);
  positive(value.width);
  positive(value.height);
}
function affine(value: unknown): asserts value is PageAffine {
  exact(value, ["scaleX", "scaleY", "translateX", "translateY"]);
  positive(value.scaleX);
  positive(value.scaleY);
  finite(value.translateX);
  finite(value.translateY);
}
function within(inner: PageRect, outer: PageRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}
function close(a: number, b: number): boolean {
  return Number.isFinite(a) && Math.abs(a - b) <= 1e-7;
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(object)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(object[key]))
      .join(",") +
    "}"
  );
}

/** Research's revision is numeric and belongs to a Page/source, not a local
 * capture-service revision UUID. Keep this negotiated envelope separate from
 * the existing immutable HTML manifest and legacy raster-only exchange. */
export const RESEARCH_PDF_PAGE_MANIFEST_SCHEMA =
  "vera.research-pdf-page-manifest.v1" as const;
export type ResearchPdfPageManifestV1 = Readonly<{
  schema: typeof RESEARCH_PDF_PAGE_MANIFEST_SCHEMA;
  source: ResearchPageRevisionSourceV2;
  raster: PdfPageRepresentationManifestV1["raster"];
  profile: PdfPageRepresentationManifestV1["profile"];
  logicalRegion: PageRect;
  viewport: PageSize;
  scrollOrigin: PagePoint;
  deviceScaleFactor: number;
  pdf: Omit<PdfPageRepresentationV1, "pageIndex"> &
    Readonly<{ pageIndex: number }>;
}>;
export type ResearchPdfPagePinV1 = Readonly<{
  source: ResearchPageRevisionSourceV2;
  manifestDigest: string;
  rasterArtifactId: string;
  pdfArtifactId: string;
  pdfDigest: string;
  pageIndex: number;
}>;

function researchSource(
  value: unknown,
): asserts value is ResearchPageRevisionSourceV2 {
  exact(value, [
    "kind",
    "researchProjectId",
    "sourceId",
    "pageId",
    "revision",
    "revisionHash",
    "captureId",
    "rasterDigest",
    "width",
    "height",
  ]);
  requireValid(value.kind === "research_page_revision");
  identifier(value.researchProjectId);
  identifier(value.sourceId);
  identifier(value.pageId);
  identifier(value.captureId);
  positiveInteger(value.revision);
  digest(value.revisionHash);
  digest(value.rasterDigest);
  positiveInteger(value.width);
  positiveInteger(value.height);
}

export function readResearchPdfPagePin(value: unknown): ResearchPdfPagePinV1 {
  exact(value, [
    "source",
    "manifestDigest",
    "rasterArtifactId",
    "pdfArtifactId",
    "pdfDigest",
    "pageIndex",
  ]);
  researchSource(value.source);
  digest(value.manifestDigest);
  digest(value.pdfDigest);
  identifier(value.rasterArtifactId);
  identifier(value.pdfArtifactId);
  positiveInteger(value.pageIndex);
  requireValid(
    value.pageIndex <= 100 && value.rasterArtifactId !== value.pdfArtifactId,
  );
  return structuredClone(value) as unknown as ResearchPdfPagePinV1;
}

/** Qualify only full, zero-origin, unrotated registered pages with uniform
 * transforms. Imported documents may contain multiple pages; we retain the
 * original bytes and one-based page number, never a repaginated substitute.
 * Cropped/rotated/non-default-unit or rounded registrations remain PNG-only
 * until their transforms have independent acceptance. */
export function readResearchPdfPageManifest(
  value: unknown,
): ResearchPdfPageManifestV1 {
  exact(value, [
    "schema",
    "source",
    "raster",
    "profile",
    "logicalRegion",
    "viewport",
    "scrollOrigin",
    "deviceScaleFactor",
    "pdf",
  ]);
  requireValid(value.schema === RESEARCH_PDF_PAGE_MANIFEST_SCHEMA);
  researchSource(value.source);
  exact(value.raster, [
    "artifactId",
    "digest",
    "byteLength",
    "width",
    "height",
  ]);
  identifier(value.raster.artifactId);
  digest(value.raster.digest);
  positiveInteger(value.raster.byteLength);
  positiveInteger(value.raster.width);
  positiveInteger(value.raster.height);
  requireValid(
    value.raster.digest === value.source.rasterDigest &&
      value.raster.width === value.source.width &&
      value.raster.height === value.source.height &&
      value.raster.byteLength <= 32 * 1024 * 1024 &&
      value.raster.width <= (3840 * 4320) / value.raster.height,
  );
  exact(value.profile, ["id", "version", "digest"]);
  identifier(value.profile.id);
  positiveInteger(value.profile.version);
  digest(value.profile.digest);
  rect(value.logicalRegion);
  size(value.viewport);
  point(value.scrollOrigin);
  positive(value.deviceScaleFactor);
  exact(value.pdf, [
    "version",
    "mimeType",
    "artifactId",
    "digest",
    "byteLength",
    "pageIndex",
    "pageBox",
    "rotation",
    "userUnit",
    "logicalToRaster",
    "logicalToPdf",
    "playerRect",
  ]);
  const pdf = value.pdf;
  requireValid(
    pdf.version === 1 &&
      pdf.mimeType === "application/pdf" &&
      pdf.rotation === 0 &&
      pdf.userUnit === 1,
  );
  identifier(pdf.artifactId);
  digest(pdf.digest);
  positiveInteger(pdf.byteLength);
  positiveInteger(pdf.pageIndex);
  requireValid(
    pdf.artifactId !== value.raster.artifactId &&
      pdf.byteLength <= PDF_PAGE_MAX_BYTES &&
      pdf.pageIndex <= 100,
  );
  rect(pdf.pageBox);
  affine(pdf.logicalToRaster);
  affine(pdf.logicalToPdf);
  const region = value.logicalRegion,
    box = pdf.pageBox;
  const rasterMap = pdf.logicalToRaster,
    pdfMap = pdf.logicalToPdf;
  requireValid(
    region.x === 0 &&
      region.y === 0 &&
      region.width === value.viewport.width &&
      region.height === value.viewport.height &&
      value.scrollOrigin.x === 0 &&
      value.scrollOrigin.y === 0 &&
      box.x === 0 &&
      box.y === 0 &&
      rasterMap.translateX === 0 &&
      rasterMap.translateY === 0 &&
      pdfMap.translateX === 0 &&
      pdfMap.translateY === 0 &&
      close(rasterMap.scaleX, value.deviceScaleFactor) &&
      close(rasterMap.scaleY, value.deviceScaleFactor) &&
      close(region.width * rasterMap.scaleX, value.raster.width) &&
      close(region.height * rasterMap.scaleY, value.raster.height) &&
      close(pdfMap.scaleX, pdfMap.scaleY) &&
      close(region.width * pdfMap.scaleX, box.width) &&
      close(region.height * pdfMap.scaleY, box.height),
  );
  if (pdf.playerRect !== null) {
    rect(pdf.playerRect);
    requireValid(within(pdf.playerRect, region));
  }
  return structuredClone(value) as unknown as ResearchPdfPageManifestV1;
}

export function researchPdfPageManifestDigest(value: unknown): string {
  return (
    "sha256:" +
    createHash("sha256")
      .update(canonical(readResearchPdfPageManifest(value)), "utf8")
      .digest("hex")
  );
}

/** Validate before requesting any artifact ID advertised by an envelope. */
export function verifyResearchPdfPageManifest(
  value: unknown,
  expected: ResearchPdfPagePinV1,
): ResearchPdfPageManifestV1 {
  const pin = readResearchPdfPagePin(expected),
    manifest = readResearchPdfPageManifest(value);
  requireValid(
    canonical(manifest.source) === canonical(pin.source) &&
      researchPdfPageManifestDigest(manifest) === pin.manifestDigest &&
      manifest.raster.artifactId === pin.rasterArtifactId &&
      manifest.pdf.artifactId === pin.pdfArtifactId &&
      manifest.pdf.digest === pin.pdfDigest &&
      manifest.pdf.pageIndex === pin.pageIndex,
  );
  return manifest;
}

export function verifyResearchPdfPageBytes(
  value: unknown,
  pin: ResearchPdfPagePinV1,
  raster: Uint8Array,
  pdf: Uint8Array,
): ResearchPdfPageManifestV1 {
  const manifest = verifyResearchPdfPageManifest(value, pin);
  const matches = (
    bytes: Uint8Array,
    artifact: { byteLength: number; digest: string },
  ) =>
    bytes.byteLength === artifact.byteLength &&
    "sha256:" + createHash("sha256").update(bytes).digest("hex") ===
      artifact.digest;
  requireValid(
    matches(raster, manifest.raster) &&
      matches(pdf, manifest.pdf) &&
      Buffer.from(pdf.subarray(0, 5)).equals(Buffer.from("%PDF-")),
  );
  return manifest;
}
