import { libraryAudioObjectKey } from "../packages/catalog/src/library-audio-assets.ts";
import {
  libraryLocalFileAssetMimeType,
  libraryLocalFileObjectKey,
  type LocalFileAssetRole,
} from "../packages/catalog/src/library-local-file-assets.ts";
import type { CloudDatabase } from "../packages/db-cloud/src/index.ts";

type Database = Pick<CloudDatabase, "query">;

export type PilotObjectReference = {
  object_key: string;
  object_version_id: string;
  sha256: string;
  byte_size: string;
  mime_type?: string;
};

export type CatalogObjectReference =
  | PilotObjectReference
  | {
      object_key: string;
      object_version_id: null;
      sha256: string | null;
      byte_size: string | null;
    };

type LibraryReference = Omit<PilotObjectReference, "object_key"> & {
  project_id: string;
  source_id: string;
};

const directObjectColumns = ["object_key", "object_version_id"];
const manifestColumns = ["manifest_object_key", "manifest_object_version_id"];

function directObjects(table: string) {
  return {
    table,
    columns: directObjectColumns,
    read: async (db: Database) =>
      (
        await db.query<PilotObjectReference>(`
          SELECT object_key, object_version_id, sha256, byte_size::text
          FROM ${table} ORDER BY object_key, object_version_id`)
      ).rows,
  };
}

function manifestLinks(
  table: string,
  artifactTable: string,
  artifactVersionColumn: string,
) {
  return {
    table,
    columns: manifestColumns,
    read: async (db: Database) => {
      const missing = await db.query(`
        SELECT 1 FROM ${table} AS version
        WHERE NOT EXISTS (
          SELECT 1 FROM ${artifactTable} AS artifact
          WHERE artifact.${artifactVersionColumn} = version.id
            AND artifact.object_key = version.manifest_object_key
            AND artifact.object_version_id = version.manifest_object_version_id
            AND artifact.sha256 = version.manifest_sha256
        ) LIMIT 1`);
      if (missing.rows.length)
        throw new Error(
          `Catalog manifest reference is missing from ${artifactTable}`,
        );
      // The pinned version is already backed up by the artifact table.
      return [];
    },
  };
}

function contentAddressedObjects(
  table: string,
  columns: string[],
  sql: string,
) {
  return {
    table,
    columns,
    read: async (db: Database) =>
      (
        await db.query<CatalogObjectReference>(`
          SELECT object_key, NULL::text AS object_version_id, sha256, byte_size::text
          FROM (${sql}) AS objects ORDER BY object_key, sha256, byte_size`)
      ).rows,
  };
}

// Keep the original reference order for complete backups written before #294.
// JSONB field access also supports restoring catalogs predating publication IDs.
// Keep every logical reference for restore comparison; backup writers deduplicate
// physical versions by (key, version), checking every descriptor for conflicts.
const objectSources = [
  directObjects("transcript_artifacts"),
  manifestLinks(
    "transcript_versions",
    "transcript_artifacts",
    "transcript_version_id",
  ),
  directObjects("library_still_assets"),
  directObjects("extension_capture_assets"),
  directObjects("library_reference_pictures"),
  {
    table: "library_audio_assets",
    columns: ["object_version_id"],
    read: async (db: Database) => {
      const { rows } = await db.query<LibraryReference>(`
        SELECT COALESCE(to_jsonb(a)->>'published_project_id', a.project_id::text) AS project_id,
               COALESCE(to_jsonb(a)->>'published_owner_id', a.source_id::text) AS source_id,
               object_version_id,
               playback_sha256 AS sha256, byte_size::text, mime_type
        FROM library_audio_assets a ORDER BY a.project_id, a.source_id`);
      return rows.map(({ project_id, source_id, ...ref }) => ({
        object_key: libraryAudioObjectKey(project_id, source_id, ref.sha256),
        ...ref,
      }));
    },
  },
  {
    table: "library_local_file_assets",
    columns: ["object_version_id"],
    read: async (db: Database) => {
      const { rows } = await db.query<
        LibraryReference & { role: LocalFileAssetRole }
      >(`
        SELECT COALESCE(to_jsonb(a)->>'published_project_id', a.project_id::text) AS project_id,
               COALESCE(to_jsonb(a)->>'published_owner_id', a.source_id::text) AS source_id,
               role, sha256, object_version_id, byte_size::text
        FROM library_local_file_assets a ORDER BY a.project_id, a.source_id, role`);
      return rows.map(({ project_id, source_id, role, ...ref }) => ({
        object_key: libraryLocalFileObjectKey(
          project_id,
          source_id,
          role,
          ref.sha256,
        ),
        ...ref,
        mime_type: libraryLocalFileAssetMimeType(role),
      }));
    },
  },
  directObjects("transcript_translation_artifacts"),
  manifestLinks(
    "transcript_translation_versions",
    "transcript_translation_artifacts",
    "translation_version_id",
  ),
  {
    table: "project_keyword_scans",
    columns: ["artifact_object_key", "artifact_object_version_id"],
    read: async (db: Database) =>
      (
        await db.query<PilotObjectReference>(`
          SELECT artifact_object_key AS object_key,
                 artifact_object_version_id AS object_version_id,
                 artifact_sha256 AS sha256, artifact_size_bytes::text AS byte_size
          FROM project_keyword_scans WHERE artifact_object_key IS NOT NULL
          ORDER BY artifact_object_key, artifact_object_version_id`)
      ).rows,
  },
  contentAddressedObjects(
    "local_model_feed_snapshots",
    ["raw_feed_artifact_id"],
    `
    SELECT raw_feed_artifact_id AS object_key, feed_sha256 AS sha256,
           raw_feed_byte_size AS byte_size FROM local_model_feed_snapshots`,
  ),
  contentAddressedObjects(
    "local_model_candidates",
    ["raw_entry_artifact_id"],
    `
    SELECT raw_entry_artifact_id AS object_key, raw_entry_sha256 AS sha256,
           NULL::bigint AS byte_size FROM local_model_candidates`,
  ),
  // Evaluation evidence is a list of content-addressed IDs. The package
  // itself is linked from quality_results only when bytes were acquired.
  contentAddressedObjects(
    "local_model_evaluations",
    ["raw_evidence_artifact_ids"],
    `
    SELECT jsonb_array_elements_text(raw_evidence_artifact_ids) AS object_key,
           NULL::text AS sha256, NULL::bigint AS byte_size FROM local_model_evaluations
    UNION ALL
    SELECT quality_results->>'artifactId', artifact_sha256, byte_size
    FROM local_model_evaluations WHERE quality_results->>'artifactId' IS NOT NULL`,
  ),
  contentAddressedObjects(
    "local_model_versions",
    ["mirrored_artifact_id"],
    `
    SELECT mirrored_artifact_id AS object_key, artifact_sha256 AS sha256,
           artifact_byte_size AS byte_size FROM local_model_versions`,
  ),
  {
    table: "library_page_captures",
    columns: directObjectColumns,
    read: async (db: Database) =>
      (
        await db.query<PilotObjectReference>(`
          SELECT object_key, object_version_id,
                 substring(raster_digest FROM 8) AS sha256, byte_size::text,
                 'image/png' AS mime_type
          FROM library_page_captures ORDER BY object_key, object_version_id`)
      ).rows,
  },
  directObjects("library_pdf_documents"),
  directObjects("library_pdf_pages"),
  {
    table: "library_pdf_page_representations",
    columns: ["pdf_artifact_id", "raster_artifact_id"],
    read: async (db: Database) => {
      const missing = await db.query(`
        SELECT 1 FROM library_pdf_page_representations AS representation
        WHERE NOT EXISTS (
          SELECT 1 FROM library_pdf_documents AS document
          JOIN library_pdf_pages AS picture USING (project_id, source_id)
          WHERE document.project_id = representation.project_id
            AND document.source_id = representation.source_id
            AND picture.page_number = representation.page_number
            AND document.object_version_id = representation.document_version_id
            AND document.sha256 = representation.document_sha256
            AND picture.object_version_id = representation.picture_version_id
            AND picture.sha256 = representation.picture_sha256
        ) LIMIT 1`);
      if (missing.rows.length)
        throw new Error("Catalog PDF page representation reference is missing");
      // Artifact UUIDs are aliases, not object keys. Both exact versions are
      // already backed up by library_pdf_documents and library_pdf_pages.
      return [];
    },
  },
  directObjects("library_saved_pages"),
  directObjects("library_saved_page_strips"),
];

const excludedColumns = [
  // Upload grants and timed-import receipts identify disposable staging bytes.
  // Finalized copies are already pinned by the transcript artifact table.
  "transcript_upload_targets.object_key",
  "manual_timed_transcript_import_targets.object_key",
  "manual_timed_transcript_imports.original_object_version_id",
  "manual_timed_transcript_imports.english_object_version_id",
  // These pointers address provider-owned temporary buckets.
  "amazon_transcribe_operations.input_key",
  "amazon_transcribe_operations.output_key",
];
const coveredColumns = new Set([
  ...objectSources.flatMap(({ table, columns }) =>
    columns.map((column) => `${table}.${column}`),
  ),
  ...excludedColumns,
]);

export async function readPilotObjectReferences(db: Database) {
  // Discover pointers from PostgreSQL itself, including empty tables and newly
  // added columns on tables that already participate in backups.
  const { rows } = await db.query<{ table_name: string; column_name: string }>(`
    SELECT c.relname AS table_name, a.attname AS column_name
    FROM pg_catalog.pg_attribute AS a
    JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND a.attnum > 0 AND NOT a.attisdropped
      AND (
        a.attname::text ~ '(^|_)(object|storage|blob|s3)_(key|version_id|path|uri|url|locator)$'
        OR a.attname::text ~ '(^|_)artifact_ids?$'
        OR a.attname IN ('input_key', 'output_key')
      )
    ORDER BY c.relname, a.attname`);
  const unknown = rows
    .map(({ table_name, column_name }) => `${table_name}.${column_name}`)
    .filter((column) => !coveredColumns.has(column));
  if (unknown.length)
    throw new Error(
      `Pilot backup coverage is missing for ${unknown.join(", ")}`,
    );

  const present = new Set(rows.map(({ table_name }) => table_name));
  const tables: string[] = [];
  const references: CatalogObjectReference[] = [];
  let audioFiles = 0;
  for (const source of objectSources) {
    if (!present.has(source.table)) continue;
    const refs = await source.read(db);
    if (source.table === "library_audio_assets") audioFiles = refs.length;
    tables.push(source.table);
    for (const ref of refs) references.push(ref);
  }
  return { tables, references, audioFiles };
}
