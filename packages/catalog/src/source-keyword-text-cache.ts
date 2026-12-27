import {
  AudioSpeechTranscriptSchema,
  AudioAssetManifestSchema,
  LocalVideoTranscriptSchema,
  LocalFileDetailsSchema,
  ProjectKeywordScanAliasInputSchema,
  sameLocalFile,
  type ProjectKeywordScanAliasInput,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";
import {
  keywordTerms,
  scanKeywordText,
  MaxKeywordTextCharacters,
} from "@research-video/transcript";
import { readPdfAsset, readPdfDocumentRow } from "./library-pdf-assets.ts";
import { readSavedPageWords } from "./saved-pages.ts";

export const SourceTextMatcherVersion = 1;
export type PdfTextReader = (bytes: Uint8Array) => Promise<string[]>;
type Input = {
  project_id: string;
  source_id: string;
  text_kind: string;
  content_key: string;
  keyword_set_version: number;
  evidence: unknown;
  saved_page_id: string | null;
};
type Count = {
  keywordId: string;
  occurrenceCount: number;
  first: {
    aliasId: string;
    firstTerm: number;
    page?: number;
    startMs?: number;
  };
};

/** Discover only a bounded batch of exact uncached inputs. No source data or
 * object-store credentials leave the authorized catalog. One cache row per
 * source keeps repeated edits/restarts from accumulating historical counts. */
export async function discoverSourceTextInputs(
  db: Pick<SqlDatabase, "query">,
  projectId: string,
) {
  const { rows } = await db.query<Input>(
    `SELECT i.project_id,i.source_id,i.text_kind,i.content_key,
    i.evidence,i.saved_page_id,p.keyword_set_version
    FROM current_source_keyword_text i JOIN projects p ON p.id=i.project_id
    LEFT JOIN source_keyword_text_hits c ON (c.project_id,c.source_id)=(i.project_id,i.source_id)
      AND c.content_key=i.content_key AND c.keyword_set_version=p.keyword_set_version
      AND c.matcher_version=$2
    WHERE i.project_id=$1 AND p.state='active' AND i.content_key IS NOT NULL
      AND (c.source_id IS NULL OR (c.state='error' AND c.retry_after<=now()))
    ORDER BY i.hidden_at NULLS FIRST,i.source_id LIMIT 4`,
    [projectId, SourceTextMatcherVersion],
  );
  return rows;
}

export async function sourceTextAliases(
  db: Pick<SqlDatabase, "query">,
  projectId: string,
) {
  const { rows } = await db.query(
    `SELECT a.keyword_id AS "keywordId",a.id AS "aliasId",a.language,a.phrase
    FROM project_keyword_aliases a JOIN project_keywords k ON (k.project_id,k.id)=(a.project_id,a.keyword_id)
    WHERE a.project_id=$1 AND a.enabled AND k.enabled ORDER BY a.keyword_id,a.id LIMIT 20001`,
    [projectId],
  );
  if (rows.length > 20000)
    throw new Error("Keyword vocabulary exceeds the scanning limit.");
  return rows.map((row) => ProjectKeywordScanAliasInputSchema.parse(row));
}

/** No partial results: a failed read, size refusal or parser error publishes
 * only a retryable error, never zero or the successfully read prefix. */
export async function countSourceText(
  db: Pick<SqlDatabase, "query">,
  store: TranscriptObjectStore,
  input: Input,
  aliases: readonly ProjectKeywordScanAliasInput[],
  readPdf: PdfTextReader,
) {
  let sections: {
    text: string | readonly { text: string; startMs: number; endMs: number }[];
    language?: string;
    page?: number;
  }[];
  const evidence = input.evidence;
  switch (input.text_kind) {
    case "web_page":
      if (typeof evidence !== "string") throw new Error("Invalid web text.");
      sections = [{ text: evidence }];
      break;
    case "saved_page": {
      if (!input.saved_page_id || !Array.isArray(evidence))
        throw new Error("Invalid saved page identity.");
      const { object, text } = await readSavedPageWords(
        db,
        store,
        input.project_id,
        input.saved_page_id,
      );
      if (
        object.sha256 !== evidence[1] ||
        object.versionId !== evidence[2] ||
        object.key !== evidence[3]
      )
        throw new Error("Saved page changed.");
      sections = [
        { text: text.words.map((word) => word.before + word.text).join("") },
      ];
      break;
    }
    case "pdf": {
      if (!Array.isArray(evidence)) throw new Error("Invalid PDF identity.");
      const ref = await readPdfDocumentRow(
        db,
        input.project_id,
        input.source_id,
      );
      if (
        ref.sha256 !== evidence[0] ||
        ref.versionId !== evidence[1] ||
        ref.key !== evidence[2] ||
        ref.byteSize !== evidence[3] ||
        ref.pageCount !== evidence[4]
      )
        throw new Error("PDF changed.");
      const object = await readPdfAsset(
        store,
        input.project_id,
        input.source_id,
        ref,
      );
      const pages = await readPdf(object.bytes);
      if (
        pages.length !== ref.pageCount ||
        pages.some((p) => typeof p !== "string")
      )
        throw new Error("Incomplete PDF text.");
      sections = pages.map((text, index) => ({ text, page: index + 1 }));
      break;
    }
    case "audio": {
      if (!Array.isArray(evidence)) throw new Error("Invalid audio identity.");
      const transcript = AudioSpeechTranscriptSchema.parse(evidence[0]);
      const manifest = AudioAssetManifestSchema.parse(evidence[1]);
      const expected =
        manifest.origin.kind === "file"
          ? manifest.origin.originalSha256
          : manifest.playbackSha256;
      if (
        transcript.audioSha256 !== expected ||
        manifest.playbackSha256 !== evidence[2] ||
        transcript.segments.some((s) => s.endMs > manifest.durationMs)
      )
        throw new Error("Audio transcript changed.");
      sections = [{ text: transcript.segments, language: transcript.language }];
      break;
    }
    case "local_video": {
      if (!Array.isArray(evidence))
        throw new Error("Invalid local video identity.");
      const transcript = LocalVideoTranscriptSchema.parse(evidence[0]);
      const original = LocalFileDetailsSchema.parse(evidence[1]);
      if (
        !sameLocalFile(original, transcript.original) ||
        transcript.segments.some((s) => s.endMs > evidence[2])
      )
        throw new Error("Local video transcript changed.");
      sections = [{ text: transcript.segments, language: transcript.language }];
      break;
    }
    default:
      throw new Error("Unsupported keyword text.");
  }
  const counts = new Map<string, Count>();
  let characters = 0,
    hasText = false,
    occurrences = 0;
  for (const section of sections) {
    const text =
      typeof section.text === "string"
        ? section.text
        : section.text.map((s) => s.text).join(" ");
    characters += text.length;
    if (characters > MaxKeywordTextCharacters)
      throw new Error("Source text exceeds the scanning limit.");
    if (!keywordTerms(text).length) continue;
    hasText = true;
    for (const match of scanKeywordText(
      section.text,
      section.language,
      aliases,
    )) {
      if (++occurrences > 100_000)
        throw new Error("Source hits exceed the scanning limit.");
      const count = counts.get(match.keywordId);
      if (count) count.occurrenceCount++;
      else
        counts.set(match.keywordId, {
          keywordId: match.keywordId,
          occurrenceCount: 1,
          first: {
            aliasId: match.aliasId,
            firstTerm: match.firstTerm,
            ...(section.page === undefined ? {} : { page: section.page }),
            ...(match.startMs === undefined ? {} : { startMs: match.startMs }),
          },
        });
    }
  }
  if (counts.size > 200)
    throw new Error("Source hits exceed the keyword limit.");
  return {
    state: hasText ? ("complete" as const) : ("no_text" as const),
    counts: [...counts.values()],
  };
}

/** An exact-current compare-and-publish. The cache is only consumed under
 * the same compound identity; even an edit concurrent with this statement
 * cannot expose stale counts. A newer set cannot be overwritten by an old one. */
export async function publishSourceTextHits(
  db: Pick<SqlDatabase, "query">,
  input: Input,
  result: { state: "complete" | "no_text" | "error"; counts: Count[] },
) {
  const { rows } = await db.query(
    `INSERT INTO source_keyword_text_hits(project_id,source_id,content_key,keyword_set_version,matcher_version,state,keyword_counts,retry_after)
    SELECT i.project_id,i.source_id,i.content_key,p.keyword_set_version,$5,$6,$7::jsonb,
      CASE WHEN $6='error' THEN now()+interval '30 seconds' END
    FROM current_source_keyword_text i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.source_id=$2 AND i.content_key=$3 AND p.keyword_set_version=$4
      AND p.state='active'
    ON CONFLICT(project_id,source_id) DO UPDATE SET content_key=excluded.content_key,
      keyword_set_version=excluded.keyword_set_version,matcher_version=excluded.matcher_version,
      state=excluded.state,keyword_counts=excluded.keyword_counts,retry_after=excluded.retry_after
    WHERE source_keyword_text_hits.keyword_set_version<=excluded.keyword_set_version
      AND source_keyword_text_hits.matcher_version<=excluded.matcher_version
      AND NOT (source_keyword_text_hits.content_key=excluded.content_key
        AND source_keyword_text_hits.keyword_set_version=excluded.keyword_set_version
        AND source_keyword_text_hits.matcher_version=excluded.matcher_version
        AND source_keyword_text_hits.state IN ('complete','no_text'))
    RETURNING source_id`,
    [
      input.project_id,
      input.source_id,
      input.content_key,
      input.keyword_set_version,
      SourceTextMatcherVersion,
      result.state,
      JSON.stringify(result.counts),
    ],
  );
  return rows.length === 1;
}
