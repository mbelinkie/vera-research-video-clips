import {
  AudioSpeechTranscriptSchema,
  StillAssetManifestSchema,
  PdfPreparationStatusSchema,
  type PdfPreparationStatus,
  type LibrarySource,
  type StillAssetManifest,
} from "@research-video/contracts";
import { z } from "zod";
import {
  listItems,
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { verifyStillReceipt } from "./still-workspace-values.ts";

/** Only scoped persisted media can supply a row picture or readiness. */
export type SourceRowMediaTarget = {
  projectId: string;
  sourceId: string;
  kind: "local-image" | "kept-image" | "speech" | "pdf";
  originalUrl?: string;
};

export function sourceRowMediaTarget(
  projectId: string,
  source: LibrarySource,
): SourceRowMediaTarget | undefined {
  if (source.projectId !== projectId) return undefined;
  const scope = { projectId, sourceId: source.id };
  // Public YouTube posters do not use the authenticated media reader.
  if (source.kind === "youtube") return undefined;
  if (source.kind === "pdf") return { ...scope, kind: "pdf" };
  if (source.kind === "image") {
    if ("localFile" in source.details && source.details.localFile)
      return { ...scope, kind: "local-image" };
    // Counted source pages include every saved still, even hidden ones.
    // An explicit zero cannot supply a direct-original candidate. Unknown
    // counts still require the scoped lookup; positive counts never replace
    // its receipt, visibility or provenance checks.
    if (
      source.loggedCounts !== undefined &&
      !source.loggedCounts.some(({ kind }) => kind === "still")
    )
      return undefined;
    const originalUrl =
      "originalUrl" in source.details ? source.details.originalUrl : undefined;
    return {
      ...scope,
      kind: "kept-image",
      ...(originalUrl && { originalUrl }),
    };
  }
  if (
    source.kind === "audio" &&
    "role" in source.details &&
    source.details.role === "speech"
  )
    return { ...scope, kind: "speech" };
  return undefined;
}

/** Public poster only; never pass a provider URL to the member's API client. */
export function sourceRowYouTubePoster(
  projectId: string,
  source: LibrarySource,
): string | undefined {
  if (source.projectId !== projectId || source.kind !== "youtube")
    return undefined;
  const videoId =
    source.sourceIdentity?.providerMediaId ?? source.providerMediaId;
  if (!videoId || !/^[A-Za-z0-9_-]{11}$/u.test(videoId)) return undefined;
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export type SourceRowMedia = {
  picturePath?: string;
  pictureRevision?: string;
  transcriptReady?: boolean;
  pdfPreparation?: PdfPreparationStatus;
};

function directOriginal(
  manifest: StillAssetManifest,
  originalUrl: string | undefined,
) {
  const p = manifest.provenance;
  return (
    (p.kind === "file" || p.kind === "url") &&
    !p.crop &&
    !p.parentItemId &&
    !p.capturePicture &&
    (!originalUrl || p.sourceUrl === originalUrl)
  );
}

// Refuse an incomplete search rather than choose an arbitrary sibling still.
// One extra row detects an overfull result without unbounded pagination.
const maxStillCandidates = 8;

export async function readSourceRowMedia(
  request: ResearchRequest,
  target: SourceRowMediaTarget,
  signal: AbortSignal,
): Promise<SourceRowMedia> {
  signal.throwIfAborted();
  const { projectId, sourceId, kind } = target;
  const base = projectPath(projectId);
  const id = encodeURIComponent(sourceId);
  if (kind === "local-image")
    return { picturePath: `${base}/local-files/${id}/thumbnail` };
  if (kind === "pdf") {
    const path = `${base}/pdfs/${id}`;
    const status = await readResearch(
      request,
      path + "/preparation",
      PdfPreparationStatusSchema,
      { signal },
    );
    return {
      pdfPreparation: status,
      ...(status.thumbnailSha256 && {
        picturePath: path + "/thumbnail",
        pictureRevision: status.thumbnailSha256,
      }),
    };
  }
  if (kind === "speech") {
    // The existing GET authorizes and binds the saved transcript to this
    // exact audio source. Reduce to a boolean; never retain the speech text.
    const { transcript } = await readResearch(
      request,
      `${base}/audio/${id}/transcript`,
      z.strictObject({ transcript: AudioSpeechTranscriptSchema.nullable() }),
      { signal },
    );
    return { transcriptReady: transcript !== null };
  }
  const rows = await listItems(
    request,
    projectId,
    new URLSearchParams({
      kind: "still",
      sourceId,
      hidden: "exclude",
      limit: String(maxStillCandidates + 1),
      offset: "0",
    }),
    signal,
  );
  const seen = new Set<string>();
  for (const row of rows) {
    verifyStillReceipt(row, { projectId, sourceId });
    if (row.hidden || seen.has(row.id))
      throw new ResearchScopeError("Invalid source picture candidates.");
    seen.add(row.id);
  }
  if (rows.length > maxStillCandidates) return {};
  let result: SourceRowMedia | undefined;
  for (const row of rows) {
    const path = `${base}/stills/${encodeURIComponent(row.id)}/assets`;
    const manifest = await readResearch(
      request,
      path,
      StillAssetManifestSchema,
      { signal },
    );
    if (!directOriginal(manifest, target.originalUrl)) continue;
    if (result) return {}; // Ambiguous ownership: no arbitrary choice.
    result = {
      picturePath: path + "/thumbnail",
      pictureRevision: manifest.assets.thumbnail.versionId,
    };
  }
  signal.throwIfAborted();
  return result ?? {};
}
