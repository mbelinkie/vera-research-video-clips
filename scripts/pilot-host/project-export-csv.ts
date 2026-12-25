import type { LibraryItem, LibrarySource } from "@research-video/contracts";

export type CsvValue = string | number | boolean | null | undefined;

// Keep the established clip CSV unchanged. The portable export additionally
// protects leading whitespace/control characters and uses a UTF-8 BOM.
export function exportCsvCell(value: CsvValue): string {
  const text = value == null ? "" : String(value);
  const safe =
    typeof value === "string" &&
    (/^[\s\u0000-\u001f\u007f]*[=+\-@]/u.test(text) || /^[\t\r\n]/u.test(text))
      ? "'" + text
      : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function exportCsv(rows: readonly (readonly CsvValue[])[]): string {
  return (
    "\uFEFF" +
    rows.map((row) => row.map(exportCsvCell).join(",")).join("\r\n") +
    "\r\n"
  );
}

export function itemCounts(items: readonly Pick<LibraryItem, "id" | "kind">[]) {
  const counts = { clip: 0, quote: 0, still: 0, audio: 0, total: 0 };
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new Error("Duplicate Library item in export");
    ids.add(item.id);
    counts[item.kind]++;
    counts.total++;
  }
  return counts;
}

export function assertLibraryBindings(
  projectId: string,
  sources: readonly LibrarySource[],
  items: readonly LibraryItem[],
) {
  const sourceIds = new Set(sources.map((source) => source.id));
  if (
    sourceIds.size !== sources.length ||
    sources.some((source) => source.projectId !== projectId) ||
    items.some(
      (item) => item.projectId !== projectId || !sourceIds.has(item.sourceId),
    )
  ) {
    throw new Error("Library export source/project mismatch");
  }
  return itemCounts(items);
}

export function originalExtension(mime: string): string {
  switch (mime) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    default:
      throw new Error("Unsupported kept picture type");
  }
}

export interface ExportPicture {
  sourceId: string;
  itemId?: string;
  ownerKind: "still" | "source" | "quote" | "extension_capture" | "saved_page";
  ownerId: string;
  role: "original" | "top" | "passage" | `strip-${string}`;
  relativePath: string;
  sha256: string;
  mimeType: string;
  byteCount: number;
  provenance?: string;
}

export function projectExportCsv(
  projectId: string,
  sources: readonly LibrarySource[],
  items: readonly LibraryItem[],
  pictures: readonly ExportPicture[],
  stillStatus: ReadonlyMap<string, "kept" | "no-kept-copy"> = new Map(),
) {
  const counts = assertLibraryBindings(projectId, sources, items);
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const itemById = new Map(items.map((item) => [item.id, item]));
  for (const picture of pictures) {
    const item =
      picture.itemId === undefined ? undefined : itemById.get(picture.itemId);
    if (
      !sourceById.has(picture.sourceId) ||
      (picture.itemId !== undefined && item?.sourceId !== picture.sourceId)
    ) {
      throw new Error("Library export picture/source mismatch");
    }
  }
  const sourceRows: CsvValue[][] = [
    [
      "project_id",
      "source_id",
      "kind",
      "title",
      "authors",
      "publication",
      "publisher",
      "date",
      "url",
      "canonical_url",
      "provider",
      "provider_media_id",
      "credit",
      "added_at",
      "hidden",
      "version",
      "channel",
      "source_language",
      "duration_ms",
      "submitted_url",
      "accessed_date",
      "page_count",
      "offline_subtype",
      "notes",
      "original_url",
      "page_url",
      "alt_text",
      "licence",
      "usage_note",
      "audio_role",
    ],
  ];
  for (const source of sources) {
    const b = source.bibliography;
    const d = source.details;
    sourceRows.push([
      projectId,
      source.id,
      source.kind,
      b.title?.value,
      b.authors?.value.join(" | "),
      b.publication?.value,
      b.publisher?.value,
      b.date?.value,
      b.url?.value,
      source.sourceIdentity?.canonicalUrl,
      source.sourceIdentity?.provider,
      source.sourceIdentity?.providerMediaId ?? source.providerMediaId,
      b.credit?.value,
      source.addedAt,
      source.hidden ?? false,
      source.version,
      "channel" in d ? d.channel : undefined,
      "sourceLanguage" in d ? d.sourceLanguage : undefined,
      "durationMs" in d ? d.durationMs : undefined,
      "submittedUrl" in d ? d.submittedUrl : undefined,
      "accessedDate" in d ? d.accessedDate : undefined,
      "pageCount" in d ? d.pageCount : undefined,
      "subtype" in d ? d.subtype : undefined,
      "notes" in d ? d.notes : undefined,
      "originalUrl" in d ? d.originalUrl : undefined,
      "pageUrl" in d ? d.pageUrl : undefined,
      "altText" in d ? d.altText : undefined,
      "licence" in d ? d.licence : undefined,
      "usageNote" in d ? d.usageNote : undefined,
      "role" in d ? d.role : undefined,
    ]);
  }
  const itemRows: CsvValue[][] = [
    [
      "project_id",
      "item_id",
      "source_id",
      "kind",
      "source_title",
      "source_url",
      "canonical_url",
      "title",
      "source_start_ms",
      "source_end_ms",
      "text",
      "original_text",
      "latest_display_text",
      "speaker",
      "speaker_title",
      "location",
      "surrounding_before",
      "surrounding_after",
      "highlight_page",
      "highlight_rectangles",
      "citation_override",
      "credit",
      "licence",
      "usage_note",
      "audio_role",
      "transcript_start_ms",
      "transcript_end_ms",
      "timing_precision",
      "notes",
      "topics",
      "created_by",
      "created_at",
      "updated_at",
      "version",
      "kept_copy_status",
    ],
  ];
  for (const item of items) {
    const source = sourceById.get(item.sourceId)!;
    const c = item.content;
    const timed =
      item.kind === "clip" || item.kind === "audio" ? item.content : undefined;
    const quote = item.kind === "quote" ? item.content : undefined;
    const still = item.kind === "still" ? item.content : undefined;
    const selection =
      item.kind === "clip" ? item.content.transcriptSelection : undefined;
    itemRows.push([
      projectId,
      item.id,
      item.sourceId,
      item.kind,
      source.bibliography.title?.value,
      source.bibliography.url?.value,
      source.sourceIdentity?.canonicalUrl,
      c.title,
      timed?.startMs,
      timed?.endMs,
      timed?.text ?? quote?.text,
      timed?.originalText,
      quote ? (quote.latestDisplayText ?? quote.text) : undefined,
      "speaker" in c ? c.speaker : undefined,
      quote?.speakerTitle,
      quote?.location,
      quote?.surroundingWords?.before,
      quote?.surroundingWords?.after,
      quote?.highlight?.page,
      quote?.highlight ? JSON.stringify(quote.highlight.rectangles) : undefined,
      quote?.citationOverride,
      still?.credit,
      still?.licence,
      still?.usageNote,
      item.kind === "audio" ? item.content.role : undefined,
      selection?.startMs,
      selection?.endMs,
      selection?.timingPrecision,
      item.notes,
      item.topics.join(" | "),
      item.createdBy,
      item.createdAt,
      item.updatedAt,
      item.version,
      still ? stillStatus.get(item.id) : undefined,
    ]);
  }
  const pictureRows: CsvValue[][] = [
    [
      "project_id",
      "source_id",
      "item_id",
      "owner_kind",
      "owner_id",
      "role",
      "relative_path",
      "sha256",
      "mime_type",
      "byte_count",
      "provenance",
    ],
  ];
  for (const picture of pictures) {
    pictureRows.push([
      projectId,
      picture.sourceId,
      picture.itemId,
      picture.ownerKind,
      picture.ownerId,
      picture.role,
      picture.relativePath,
      picture.sha256,
      picture.mimeType,
      picture.byteCount,
      picture.provenance,
    ]);
  }
  return {
    sourcesCsv: exportCsv(sourceRows),
    libraryCsv: exportCsv(itemRows),
    picturesCsv: exportCsv(pictureRows),
    counts: { ...counts, sources: sources.length, pictures: pictures.length },
  };
}
