import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  PageCaptureGeometrySchema,
  PageCaptureLimits,
  PageCaptureObservationSchema,
  PageCapturePieceSchema,
  PageCaptureRequestSchema,
  validatePageCaptureObservation,
  type PageCaptureInput,
  type PageCaptureEngine,
  type PageCapturePiece,
  type PageCaptureResult,
  type PdfPageRepresentationV1,
} from "@research-video/contracts";
import { createPageCaptureCoordinator } from "@research-video/providers/page-capture";
import type { TranscriptObjectStore } from "@research-video/storage";

const id = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const versionId = z.string().min(1).max(1024);
const maxManifestBytes = 16 * 1024 * 1024;
const identity = {
  artifactId: id,
  digest,
  byteLength: z.int().positive(),
};
const asset = z.strictObject({ ...identity, versionId });
const representation = PageCaptureGeometrySchema.extend({
  ...identity,
  version: z.literal(1),
  mimeType: z.literal("application/pdf"),
});
const retainedPiece = PageCapturePieceSchema.omit({
  pdf: true,
  png: true,
  geometry: true,
}).extend({
  representation,
  pdfVersionId: versionId,
  raster: asset,
});
const manifestSchema = z.strictObject({
  schema: z.literal("vera.retained-public-page-capture.v1"),
  projectId: id,
  sourceId: id,
  captureId: id,
  request: PageCaptureRequestSchema,
  engine: z.strictObject({
    name: z.string().min(1).max(100),
    version: z.string().min(1).max(100),
  }),
  observation: PageCaptureObservationSchema.omit({
    top: true,
    passage: true,
  }).extend({
    top: retainedPiece,
    passage: retainedPiece.optional(),
  }),
});
const pinSchema = z.strictObject({
  captureId: id,
  digest,
  byteLength: z.int().positive().max(maxManifestBytes),
  versionId,
});
export type RetainedPublicPageCapturePin = z.infer<typeof pinSchema>;
type Capture = Extract<PageCaptureResult, { status: "captured" }>;
type Asset = z.infer<typeof asset>;
type RetainedPiece = z.infer<typeof retainedPiece>;

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
function failed(): never {
  throw new Error("The retained public page capture could not be verified.");
}

/** Private, exact-version object-store boundary. The caller authorizes the project
 * and source before invoking this port and persists the returned opaque pin.
 * The manifest is committed last; no existing Page revision or raster is changed.
 * An engine is never needed on the read path. No public URLs or object keys are
 * exposed to a browser by this server-only module. */
export function createRetainedPublicPageCaptureService(
  store: TranscriptObjectStore,
  engines: readonly PageCaptureEngine[],
  verifyPiece?: (piece: PageCapturePiece) => Promise<void>,
) {
  const capture = createPageCaptureCoordinator(engines, verifyPiece);
  function prefix(projectId: string, sourceId: string, captureId: string) {
    return `projects/${id.parse(projectId)}/public-page-captures/${id.parse(sourceId)}/${id.parse(captureId)}`;
  }
  function assetKey(root: string, artifactId: string, checksum: string) {
    return `${root}/${id.parse(artifactId)}/${digest.parse(checksum).slice(7)}`;
  }
  async function readAsset(
    root: string,
    ref: Asset,
    contentType: string,
    cap: number,
  ) {
    if (ref.byteLength > cap) failed();
    const key = assetKey(root, ref.artifactId, ref.digest);
    const object = await store.getBounded(key, ref.versionId, ref.byteLength);
    if (
      !object ||
      object.key !== key ||
      object.versionId !== ref.versionId ||
      object.contentType !== contentType ||
      object.bytes.byteLength !== ref.byteLength ||
      "sha256:" + object.sha256 !== ref.digest ||
      "sha256:" + sha(object.bytes) !== ref.digest
    )
      failed();
    return Uint8Array.from(object.bytes);
  }
  async function save(
    projectId: string,
    sourceId: string,
    input: PageCaptureInput,
    result: Capture,
  ) {
    const request = PageCaptureRequestSchema.parse(input);
    const captureId = randomUUID();
    const root = prefix(projectId, sourceId, captureId);
    const written: { key: string; versionId: string }[] = [];
    const put = async (key: string, bytes: Uint8Array, contentType: string) => {
      const checksum = sha(bytes);
      const stored = await store.put({
        key,
        bytes,
        contentType,
        sha256: checksum,
      });
      if (stored.key !== key || !stored.versionId) failed();
      written.push({ key, versionId: stored.versionId });
      return {
        digest: "sha256:" + checksum,
        byteLength: bytes.byteLength,
        versionId: stored.versionId,
      };
    };
    const retainAsset = async (
      bytes: Uint8Array,
      contentType: string,
      cap: number,
    ): Promise<Asset> => {
      if (!bytes.byteLength || bytes.byteLength > cap) failed();
      const artifactId = randomUUID();
      const key = assetKey(root, artifactId, "sha256:" + sha(bytes));
      const ref = { artifactId, ...(await put(key, bytes, contentType)) };
      await readAsset(root, ref, contentType, cap);
      return ref;
    };
    const retainPiece = async (
      piece: PageCapturePiece,
    ): Promise<RetainedPiece> => {
      const { pdf, png, geometry, ...metadata } = piece;
      const pdfAsset = await retainAsset(
        pdf,
        "application/pdf",
        PageCaptureLimits.pdfBytes,
      );
      const raster = await retainAsset(
        png,
        "image/png",
        PageCaptureLimits.pngBytes,
      );
      const { versionId: pdfVersionId, ...pdfIdentity } = pdfAsset;
      const pdfRepresentation: PdfPageRepresentationV1 = {
        ...geometry,
        ...pdfIdentity,
        version: 1,
        mimeType: "application/pdf",
      };
      return retainedPiece.parse({
        ...metadata,
        representation: pdfRepresentation,
        raster,
        pdfVersionId,
      });
    };
    try {
      const { top, passage, ...metadata } = result.observation;
      const manifest = manifestSchema.parse({
        schema: "vera.retained-public-page-capture.v1",
        projectId,
        sourceId,
        captureId,
        request,
        engine: result.engine,
        observation: {
          ...metadata,
          top: await retainPiece(top),
          ...(passage ? { passage: await retainPiece(passage) } : {}),
        },
      });
      const bytes = Buffer.from(JSON.stringify(manifest));
      if (bytes.byteLength > maxManifestBytes) failed();
      const key = root + "/manifest";
      const pin = pinSchema.parse({
        captureId,
        ...(await put(key, bytes, "application/json")),
      });
      // Validate the exact retained version before returning its publication pin.
      const verified = await store.getBounded(
        key,
        pin.versionId,
        pin.byteLength,
      );
      if (
        !verified ||
        verified.key !== key ||
        verified.versionId !== pin.versionId ||
        verified.contentType !== "application/json" ||
        verified.bytes.byteLength !== pin.byteLength ||
        "sha256:" + verified.sha256 !== pin.digest ||
        "sha256:" + sha(verified.bytes) !== pin.digest
      )
        failed();
      return pin;
    } catch {
      // Only remove versions created by this failed publication; never another capture.
      await Promise.allSettled(
        written.map((ref) => store.deleteVersion(ref.key, ref.versionId)),
      );
      failed();
    }
  }
  return {
    async captureAndSave(
      projectId: string,
      sourceId: string,
      input: PageCaptureInput,
    ) {
      id.parse(projectId);
      id.parse(sourceId);
      const result = await capture(input);
      if (result.status === "refused") return result;
      return {
        status: "saved" as const,
        pin: await save(projectId, sourceId, input, result),
      };
    },
    async read(
      projectId: string,
      sourceId: string,
      input: RetainedPublicPageCapturePin,
    ): Promise<Capture> {
      try {
        const pin = pinSchema.parse(input);
        const root = prefix(projectId, sourceId, pin.captureId);
        const key = root + "/manifest";
        const object = await store.getBounded(
          key,
          pin.versionId,
          pin.byteLength,
        );
        if (
          !object ||
          object.key !== key ||
          object.versionId !== pin.versionId ||
          object.contentType !== "application/json" ||
          object.bytes.byteLength !== pin.byteLength ||
          "sha256:" + object.sha256 !== pin.digest ||
          "sha256:" + sha(object.bytes) !== pin.digest
        )
          failed();
        const manifest = manifestSchema.parse(
          JSON.parse(Buffer.from(object.bytes).toString("utf8")),
        );
        if (
          manifest.projectId !== projectId ||
          manifest.sourceId !== sourceId ||
          manifest.captureId !== pin.captureId
        )
          failed();
        const readPiece = async (
          piece: RetainedPiece,
        ): Promise<PageCapturePiece> => {
          const {
            representation: pdfRepresentation,
            pdfVersionId,
            raster,
            ...metadata
          } = piece;
          const {
            artifactId,
            digest,
            byteLength,
            version: _version,
            mimeType: _mimeType,
            ...geometry
          } = pdfRepresentation;
          if (raster.artifactId === artifactId) failed();
          const pdf = await readAsset(
            root,
            { artifactId, digest, byteLength, versionId: pdfVersionId },
            "application/pdf",
            PageCaptureLimits.pdfBytes,
          );
          const png = await readAsset(
            root,
            raster,
            "image/png",
            PageCaptureLimits.pngBytes,
          );
          return { ...metadata, geometry, pdf, png };
        };
        const { top, passage, ...metadata } = manifest.observation;
        const observation = {
          ...metadata,
          top: await readPiece(top),
          ...(passage ? { passage: await readPiece(passage) } : {}),
        };
        const checked = validatePageCaptureObservation(
          manifest.request,
          observation,
        );
        if (checked.status !== "captured") failed();
        return { ...checked, engine: manifest.engine };
      } catch {
        return failed();
      }
    },
  };
}
