import {
  ClipLanguageEvidenceV2Schema,
  ClipLibraryPageSchema,
  CreateClipExportRequestSchema,
  ExportSettingsPreviewSchema,
  ExportRequestSchema,
  ProjectExportPresetCatalogSchema,
  CancelLoggedExportResponseSchema,
  RetryLoggedExportResponseSchema,
  confirmedClipExportSourceRights,
  clipExportProviderMediaId,
  primaryLanguage,
  languagesEquivalent,
  type ClipCandidate,
  type ClipLibraryEntry,
  type ExportSettingsSelection,
  type ExportRequest,
  type LibrarySource,
} from "@research-video/contracts";
import {
  clipLibraryPresetOptions,
  type ClipLibraryPresetOption,
} from "./clip-library-export.ts";
import type { LibraryClip } from "./library-clip-metadata.ts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

type Leaf = ClipLibraryEntry["currentLeaves"][number];

export function webExportStatus(state: Leaf["state"] | undefined) {
  switch (state) {
    case "queued":
      return { label: "Waiting for VERA Desktop", color: "#e8cf95" };
    case "claimed":
    case "processing":
      return { label: "Exporting in VERA Desktop…", color: "#e8cf95" };
    case "needs_user_action":
      return {
        label: "Export needs attention in VERA Desktop.",
        color: "#e8cf95",
      };
    case "complete":
      return {
        label: "Done. The exported file is on that computer.",
        color: "#9ed6b4",
      };
    case "failed":
      return { label: "Export failed in VERA Desktop.", color: "#efb0ad" };
    case "canceled":
      return { label: "Export canceled.", color: "#c3c8d0" };
    default:
      return { label: "", color: "#c3c8d0" };
  }
}

/** Classify exact saved evidence, not the UI's current transcript or language guess. */
export function webExportEvidence(clip: ClipCandidate) {
  const attestation =
    clip.selection.selectionType === "player_time_range"
      ? clip.selection.noSpeechAttestation
      : undefined;
  if (attestation)
    return {
      sourceLanguageClass: "unknown" as const,
      noSpeechAttestation: attestation,
    };
  if (
    clip.selection.selectionType === "player_time_range" &&
    !clip.selection.transcriptAttachment
  )
    throw new Error("This saved range has no attached transcript evidence.");
  const evidence = ClipLanguageEvidenceV2Schema.parse(clip.languageEvidence);
  const native = primaryLanguage(evidence.native.language);
  const sourceLanguageClass =
    native === "und"
      ? "unknown"
      : native === "mul"
        ? "mixed"
        : evidence.native.trackId === evidence.english.trackId &&
            languagesEquivalent(evidence.native.language, "en")
          ? "confirmed_english"
          : languagesEquivalent(evidence.native.language, "en")
            ? "mixed"
            : "foreign";
  return {
    sourceLanguageClass,
    ...(sourceLanguageClass === "confirmed_english"
      ? {}
      : {
          subtitleTracks: {
            original: {
              trackId: evidence.native.trackId,
              trackVersion: evidence.native.trackVersion,
            },
            english: {
              trackId: evidence.english.trackId,
              trackVersion: evidence.english.trackVersion,
            },
          },
        }),
  } as const;
}

export function exactWebExportClip(
  clip: ClipCandidate,
  item: LibraryClip,
  source: LibrarySource,
) {
  if (
    source.kind !== "youtube" ||
    source.id !== item.sourceId ||
    source.projectId !== item.projectId ||
    clip.id !== item.id ||
    clip.projectId !== item.projectId ||
    clip.catalogVideoId !== item.sourceId ||
    clip.version < item.version ||
    clip.selection.exportStartMs !== item.content.startMs ||
    clip.selection.exportEndMs !== item.content.endMs ||
    clipExportProviderMediaId(clip.video) !==
      (source.sourceIdentity?.providerMediaId ?? source.providerMediaId)
  )
    throw new ResearchScopeError(
      "Export evidence did not match this saved clip.",
    );
  return clip;
}

export async function readWebExportEntry(
  request: ResearchRequest,
  item: LibraryClip,
  source: LibrarySource,
  signal?: AbortSignal,
) {
  const page = await readResearch(
    request,
    `${projectPath(item.projectId)}/clip-library?limit=1&clipId=${encodeURIComponent(item.id)}`,
    ClipLibraryPageSchema,
    signal ? { signal } : undefined,
  );
  if (page.projectId !== item.projectId || page.entries.length > 1)
    throw new ResearchScopeError("Export status did not match this project.");
  const entry = page.entries[0];
  if (!entry) return null;
  exactWebExportClip(entry.clip, item, source);
  return entry;
}

export async function readWebExportPresets(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  return clipLibraryPresetOptions(
    await readResearch(
      request,
      `${projectPath(projectId)}/export-presets`,
      ProjectExportPresetCatalogSchema,
      { signal },
    ),
  );
}

/** Preset availability must not hide a fresh, authorized export status. */
export async function readWebExportPanelData(
  request: ResearchRequest,
  item: LibraryClip,
  source: LibrarySource,
  canWrite: boolean,
  signal: AbortSignal,
): Promise<{
  entry: ClipLibraryEntry | null;
  presets: ClipLibraryPresetOption[];
  presetReadFailed: boolean;
}> {
  const [entry, presets] = await Promise.allSettled([
    readWebExportEntry(request, item, source, signal),
    canWrite
      ? readWebExportPresets(request, item.projectId, signal)
      : Promise.resolve([]),
  ]);
  signal.throwIfAborted();
  if (entry.status === "rejected") throw entry.reason;
  if (presets.status === "rejected") {
    const reason: unknown = presets.reason;
    // Match Research's fail-closed scope/access refusal semantics.
    if (
      reason instanceof ResearchScopeError ||
      (reason instanceof ResearchRequestError &&
        [401, 403, 404].includes(reason.status))
    )
      throw reason;
    return { entry: entry.value, presets: [], presetReadFailed: true };
  }
  return {
    entry: entry.value,
    presets: presets.value,
    presetReadFailed: false,
  };
}

/** Select only an unambiguous current request; never cancel an arbitrary leaf. */
export function webExportLeaf(entry: ClipLibraryEntry) {
  // A failed request can remain in the history after a newer export starts.
  const candidates = entry.currentLeaves.filter(
    (leaf) =>
      leaf.state !== "complete" &&
      (leaf.state !== "failed" || entry.clip.exportStatus === "failed"),
  );
  // The catalog lists completed leaves last. A visible completed leaf means
  // the full set of actionable leaves is already present.
  const completed = entry.currentLeaves.find(
    (leaf) => leaf.state === "complete",
  );
  if ((entry.hasMoreLeaves && !completed) || candidates.length > 1)
    return undefined;
  return candidates[0] ?? completed;
}

export function canStartWebExport(entry: ClipLibraryEntry) {
  return (
    (entry.clip.exportStatus === "not_requested" &&
      !entry.hasMoreLeaves &&
      entry.currentLeaves.length === 0) ||
    (entry.clip.exportStatus === "canceled" &&
      webExportLeaf(entry)?.state === "canceled")
  );
}

export function webExportBody(
  clip: ClipCandidate,
  selection: ExportSettingsSelection,
  fingerprint: string,
  confirmed: boolean,
  key: string,
) {
  if (!confirmed)
    throw new Error("Confirm rights for this exact source first.");
  return CreateClipExportRequestSchema.parse({
    idempotencyKey: key,
    requestOrigin: "clip_library",
    ...webExportEvidence(clip),
    sourceRights: confirmedClipExportSourceRights(clip.video),
    settingsSelection: selection,
    expectedResolutionFingerprint: fingerprint,
  });
}

function exactReceipt(
  receipt: ExportRequest,
  item: LibraryClip,
  clip: ClipCandidate,
) {
  if (
    receipt.mode !== "logged" ||
    receipt.projectId !== item.projectId ||
    receipt.clipId !== item.id ||
    clipExportProviderMediaId(receipt.video) !==
      clipExportProviderMediaId(clip.video)
  )
    throw new ResearchScopeError(
      "Export receipt did not match the saved clip.",
    );
  return receipt;
}

export async function startWebExport(input: {
  request: ResearchRequest;
  item: LibraryClip;
  source: LibrarySource;
  selection: ExportSettingsSelection;
  confirmed: boolean;
  confirmedCanceledRequestId?: string;
  key: string;
  signal: AbortSignal;
  stillCurrent(): boolean;
}) {
  const {
    request,
    item,
    source,
    selection,
    confirmed,
    confirmedCanceledRequestId,
    key,
    signal,
    stillCurrent,
  } = input;
  if (!confirmed || !stillCurrent())
    throw new Error("Export confirmation expired.");
  const entry = await readWebExportEntry(request, item, source, signal);
  if (
    !entry ||
    !canStartWebExport(entry) ||
    webExportLeaf(entry)?.requestId !== confirmedCanceledRequestId
  )
    throw new Error("Refresh the current export before starting another.");
  const evidence = webExportEvidence(entry.clip);
  const preview = await readResearch(
    request,
    `${projectPath(item.projectId)}/export-settings/preview`,
    ExportSettingsPreviewSchema,
    {
      ...jsonWrite("POST", {
        sourceLanguageClass: evidence.sourceLanguageClass,
        selection,
      }),
      signal,
    },
  );
  signal.throwIfAborted();
  if (
    !stillCurrent() ||
    preview.issues.length ||
    !preview.snapshot.resolutionFingerprint
  )
    throw new Error("Export settings changed or are unsupported.");
  const body = webExportBody(
    entry.clip,
    selection,
    preview.snapshot.resolutionFingerprint,
    confirmed,
    key,
  );
  return exactReceipt(
    await readResearch(
      request,
      `${projectPath(item.projectId)}/clips/${encodeURIComponent(item.id)}/exports`,
      ExportRequestSchema,
      jsonWrite("POST", { ...body, confirmedCanceledRequestId }),
    ),
    item,
    entry.clip,
  );
}

export async function updateWebExport(input: {
  request: ResearchRequest;
  item: LibraryClip;
  source: LibrarySource;
  leaf: Leaf;
  operation: "cancel" | "retry";
  confirmed: boolean;
  key: string;
  signal: AbortSignal;
  stillCurrent(): boolean;
}) {
  const {
    request,
    item,
    source,
    leaf,
    operation,
    confirmed,
    key,
    signal,
    stillCurrent,
  } = input;
  const entry = await readWebExportEntry(request, item, source, signal);
  const current = entry && webExportLeaf(entry);
  if (
    !entry ||
    !current ||
    current.requestId !== leaf.requestId ||
    current.state !== leaf.state ||
    !stillCurrent() ||
    (operation === "cancel"
      ? current.state !== "queued"
      : current.state !== "failed" || !confirmed)
  )
    throw new Error("Export status changed. Refresh before continuing.");
  const path = `${projectPath(item.projectId)}/export-requests/${encodeURIComponent(current.requestId)}/${operation}`;
  const init = jsonWrite("POST", { idempotencyKey: key });
  const receipt =
    operation === "cancel"
      ? (
          await readResearch(
            request,
            path,
            CancelLoggedExportResponseSchema,
            init,
          )
        ).request
      : (
          await readResearch(
            request,
            path,
            RetryLoggedExportResponseSchema,
            init,
          )
        ).request;
  if (
    operation === "cancel"
      ? receipt.id !== current.requestId
      : receipt.retryOfRequestId !== current.requestId
  )
    throw new ResearchScopeError(
      "Export recovery receipt did not match the current request.",
    );
  return exactReceipt(receipt, item, entry.clip);
}
