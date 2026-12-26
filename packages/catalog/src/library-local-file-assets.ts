import { createHash } from "node:crypto";
import {
  LocalFileThumbnailMaxBytes,
  LocalFileVideoPreviewMaxBytes,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";
import { assetKeyDigest, assetKeyId } from "./library-asset-key.ts";
import { CatalogNotFoundError } from "./catalog-errors.ts";

type Session = Pick<SqlDatabase, "query">;
export type LocalFileAssetRole = "thumbnail" | "preview";

const assetTypes = {
  thumbnail: { mime: "image/webp", limit: LocalFileThumbnailMaxBytes },
  preview: { mime: "video/mp4", limit: LocalFileVideoPreviewMaxBytes },
} as const;

export const libraryLocalFileAssetMimeType = (role: LocalFileAssetRole) =>
  assetTypes[role].mime;

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const libraryLocalFileObjectKey = (
  projectId: string,
  sourceId: string,
  role: LocalFileAssetRole,
  sha256: string,
) => {
  if (role !== "thumbnail" && role !== "preview")
    throw new Error("Invalid library asset role.");
  return `projects/${assetKeyId(projectId)}/library/local-files/${assetKeyId(sourceId)}/${role}/${assetKeyDigest(sha256)}`;
};

function unavailable() {
  return Object.assign(
    new Error("The shared derivative could not be verified."),
    {
      statusCode: 503,
      code: "local_file_preview_unavailable",
    },
  );
}

async function verifiedObject(
  store: TranscriptObjectStore,
  key: string,
  versionId: string,
  role: LocalFileAssetRole,
  sha256: string,
  size: number,
) {
  const { limit, mime } = assetTypes[role];
  const object = await store
    .getBounded(key, versionId, limit)
    .catch(() => undefined);
  if (
    !object ||
    object.key !== key ||
    object.versionId !== versionId ||
    object.contentType !== mime ||
    object.bytes.byteLength !== size ||
    object.sha256 !== sha256 ||
    digest(object.bytes) !== sha256
  )
    throw unavailable();
  return object;
}

export async function keepLocalFileAsset(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  role: LocalFileAssetRole,
  bytes: Uint8Array,
) {
  const { limit, mime } = assetTypes[role];
  if (!bytes.length || bytes.length > limit) throw unavailable();
  const sha256 = digest(bytes);
  const key = libraryLocalFileObjectKey(projectId, sourceId, role, sha256);
  const { versionId } = await store.put({
    key,
    bytes,
    sha256,
    contentType: mime,
  });
  if (!versionId) throw unavailable();
  await verifiedObject(store, key, versionId, role, sha256, bytes.length);
  await tx.query(
    `INSERT INTO library_local_file_assets (project_id,source_id,role,sha256,object_version_id,byte_size)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [projectId, sourceId, role, sha256, versionId, bytes.length],
  );
}

export async function readLocalFileAsset(
  db: Session,
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  role: LocalFileAssetRole,
) {
  const {
    rows: [row],
  } = await db.query<{
    sha256: string;
    object_version_id: string;
    byte_size: number;
    published_project_id: string | null;
    published_owner_id: string | null;
  }>(
    `SELECT sha256, object_version_id, byte_size, published_project_id, published_owner_id FROM library_local_file_assets
     WHERE project_id=$1 AND source_id=$2 AND role=$3`,
    [projectId, sourceId, role],
  );
  if (!row)
    throw new CatalogNotFoundError("This source has no shared derivative.");
  return verifiedObject(
    store,
    libraryLocalFileObjectKey(
      row.published_project_id ?? projectId,
      row.published_owner_id ?? sourceId,
      role,
      row.sha256,
    ),
    row.object_version_id,
    role,
    row.sha256,
    row.byte_size,
  );
}
