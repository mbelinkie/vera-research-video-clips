import {
  ApiErrorSchema,
  ClipLibraryExportSubmissionSchema,
  ExportStoragePreflightSchema,
  PrepareClipLibraryExportRequestSchema,
  ProjectExportPresetCatalogSchema,
  SubmitClipLibraryExportRequestSchema,
  type ClipCandidate,
  type ExportSettingsSelection,
  type ExportStoragePreflight,
  type PrepareClipLibraryExportRequest,
} from "@research-video/contracts";
import { apiFetch } from "./api-client.ts";
import { relinkPreflightMessage } from "./export-preflight-message.tsx";

export type ClipLibraryPresetOption = {
  key: string;
  label: string;
  selection: ExportSettingsSelection;
};

export function clipLibraryPresetOptions(
  payload: unknown,
): ClipLibraryPresetOption[] {
  const catalog = ProjectExportPresetCatalogSchema.parse(payload);
  return [
    {
      key: "context_default",
      label: "Project default",
      selection: { base: "context_default", overrides: {} },
    },
    {
      key: "application_default",
      label: "Editing MP4",
      selection: { base: "application_default", overrides: {} },
    },
    ...catalog.projectPresets.map((preset): ClipLibraryPresetOption => ({
      key: `project:${preset.id}:${preset.currentVersion}`,
      label: `${preset.current.name} (project v${preset.currentVersion})`,
      selection: {
        base: "context_default",
        selectedPreset: {
          scope: "project",
          presetId: preset.id,
          presetVersion: preset.currentVersion,
        },
        overrides: {},
      },
    })),
    ...catalog.personalPresets.map((preset): ClipLibraryPresetOption => ({
      key: `personal:${preset.id}:${preset.currentVersion}`,
      label: `${preset.current.name} (personal v${preset.currentVersion})`,
      selection: {
        base: "context_default",
        selectedPreset: {
          scope: "personal",
          presetId: preset.id,
          presetVersion: preset.currentVersion,
        },
        overrides: {},
      },
    })),
  ];
}

export function apiError(payload: unknown, fallback: string) {
  const parsed = ApiErrorSchema.safeParse(payload);
  return new Error(parsed.success ? parsed.data.error.message : fallback);
}

function exactIds(expected: readonly string[], actual: readonly string[]) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return (
    expected.length > 0 &&
    expectedSet.size === expected.length &&
    actualSet.size === actual.length &&
    expectedSet.size === actualSet.size &&
    expected.every((id) => actualSet.has(id))
  );
}

export function exactPreflightItems(
  projectId: string,
  clipIds: readonly string[],
  preflight: ExportStoragePreflight,
) {
  return (
    preflight.projectId === projectId &&
    exactIds(
      clipIds,
      preflight.items.map((item) => item.clipId),
    )
  );
}

type ExportScope = {
  projectId: string;
  authorization: string;
  command: PrepareClipLibraryExportRequest;
};

export type ClipLibraryExportReview = ExportScope & {
  preflight: ExportStoragePreflight;
};

function normalizedCommand(command: PrepareClipLibraryExportRequest) {
  return PrepareClipLibraryExportRequestSchema.parse({
    ...command,
    clipIds: command.clipIds.toSorted(),
  });
}

function localPath(
  projectId: string,
  operation: "export-preflight" | "exports",
) {
  return `/api/projects/${encodeURIComponent(projectId)}/clip-library/${operation}`;
}

/** Review a fresh, exact local request. The caller still owns permission,
 * current scope, in-flight state and invalidation after close or changes. */
export async function prepareClipLibraryExport(
  input: ExportScope & { signal?: AbortSignal },
  transport: typeof apiFetch = apiFetch,
) {
  const command = normalizedCommand(input.command);
  const response = await transport(
    "local",
    localPath(input.projectId, "export-preflight"),
    {
      method: "POST",
      body: JSON.stringify(command),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    input.authorization,
  );
  const payload: unknown = await response.json().catch(() => undefined);
  input.signal?.throwIfAborted();
  if (!response.ok) {
    const relink = relinkPreflightMessage(response.status, payload);
    if (relink) return { kind: "relink" as const, message: relink };
    throw apiError(payload, "Unable to preflight export.");
  }
  const preflight = ExportStoragePreflightSchema.parse(payload);
  if (!exactPreflightItems(input.projectId, command.clipIds, preflight))
    throw new Error("Export preflight did not match the selected clips.");
  return {
    kind: "review" as const,
    review: {
      projectId: input.projectId,
      authorization: input.authorization,
      command,
      preflight,
    },
  };
}

type ExportClipIdentity = Pick<ClipCandidate, "id" | "projectId"> & {
  video: Pick<ClipCandidate["video"], "youtubeVideoId">;
};

type SubmitInput = ExportScope & {
  clips: readonly ExportClipIdentity[];
  review: ClipLibraryExportReview;
  confirmUnknownSources: boolean;
  sourceRightsConfirmed: boolean;
};

export function buildClipLibraryExportBody(input: SubmitInput) {
  const {
    projectId,
    clips,
    review,
    confirmUnknownSources,
    sourceRightsConfirmed,
  } = input;
  const command = normalizedCommand(input.command);
  const preflight = ExportStoragePreflightSchema.parse(review.preflight);
  if (
    review.projectId !== projectId ||
    review.authorization !== input.authorization ||
    JSON.stringify(normalizedCommand(review.command)) !==
      JSON.stringify(command) ||
    !exactPreflightItems(projectId, command.clipIds, preflight) ||
    !exactIds(
      command.clipIds,
      clips.map((clip) => clip.id),
    ) ||
    clips.some((clip) => clip.projectId !== projectId) ||
    !sourceRightsConfirmed ||
    preflight.decision === "insufficient" ||
    (preflight.decision === "confirmation_required" && !confirmUnknownSources)
  ) {
    throw new Error("The current export has not been reviewed and confirmed.");
  }
  return SubmitClipLibraryExportRequestSchema.parse({
    ...command,
    expectedPreflightFingerprint: preflight.preflightFingerprint,
    confirmUnknownSourceSizes: confirmUnknownSources,
    // Keep the old queue's preflight ordering for rights, sorted IDs for selection.
    sourceRights: preflight.items.map(({ clipId }) => {
      const clip = clips.find((candidate) => candidate.id === clipId);
      if (!clip) throw new Error("The selected clip is no longer available.");
      return {
        clipId,
        sourceRights: {
          schemaVersion: 1,
          source: "youtube",
          youtubeVideoId: clip.video.youtubeVideoId,
          confirmation: "authorized_to_process",
          disclosureVersion: 1,
        },
      };
    }),
  });
}

/** No automatic retry: a failed response may have followed a committed request.
 * Callers refresh the authoritative scoped status on success or ambiguity. */
export async function submitClipLibraryExport(
  input: SubmitInput & { signal?: AbortSignal },
  transport: typeof apiFetch = apiFetch,
) {
  const body = buildClipLibraryExportBody(input);
  const response = await transport(
    "local",
    localPath(input.projectId, "exports"),
    {
      method: "POST",
      body: JSON.stringify(body),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    input.authorization,
  );
  const payload: unknown = await response.json().catch(() => undefined);
  input.signal?.throwIfAborted();
  if (!response.ok) throw apiError(payload, "Unable to submit export.");
  const submitted = ClipLibraryExportSubmissionSchema.parse(payload);
  const exact =
    submitted.kind === "individual"
      ? submitted.request.mode === "logged" &&
        submitted.request.projectId === input.projectId &&
        body.clipIds.length === 1 &&
        submitted.request.clipId === body.clipIds[0]
      : submitted.batch.projectId === input.projectId &&
        submitted.batch.summary.total === body.clipIds.length &&
        exactIds(
          body.clipIds,
          submitted.batch.items.map((item) => item.clipId),
        );
  if (!exact)
    throw new Error("Export submission did not match the selected clips.");
  return submitted;
}

export function clipExportStatusLabel(
  status: ClipCandidate["exportStatus"] | null,
) {
  switch (status) {
    case "not_requested":
      return "Not requested";
    case "queued":
      return "Waiting";
    case "processing":
      return "Running";
    case "complete":
      return "Done";
    case "failed":
      return "Failed";
    case "canceled":
      return "Canceled";
    case null:
      return "Unavailable";
  }
}
