import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ProjectExportPresetCatalogSchema,
  clipExportProviderMediaId,
  type ClipCandidate,
  type ClipExportSourceVideo,
  type LibrarySource,
} from "@research-video/contracts";
import {
  readExactClipCandidate,
  type LibraryClip,
} from "./library-clip-metadata.ts";
import {
  projectPath,
  readResearch,
  type ResearchRequest,
} from "./research-library-data.ts";
import { researchError, researchRefreshMs } from "./research-refresh.ts";
import { desktopBridge, type apiFetch } from "./api-client.ts";
import {
  clipExportStatusLabel,
  clipLibraryPresetOptions,
  prepareClipLibraryExport,
  submitClipLibraryExport,
  type ClipLibraryExportReview,
  type ClipLibraryPresetOption,
} from "./clip-library-export.ts";
import {
  ExportPreflightMessageLine,
  type ExportPreflightMessage,
} from "./export-preflight-message.tsx";
import {
  LocalOriginalStatus,
  localFilePath,
  registeredFile,
  type useLocalOriginal,
} from "./local-file-player.tsx";
import { LiftedLibraryDetailExport } from "./lifted/library-detail-export.generated.tsx";
import { libraryDetailExportValues } from "./lifted/library-detail-values.ts";
import "./library-detail-export.css";

type Candidate = Pick<ClipCandidate, "id" | "projectId" | "catalogVideoId"> & {
  video: ClipExportSourceVideo;
  selection: Pick<ClipCandidate["selection"], "exportStartMs" | "exportEndMs">;
};

export type LibraryDetailExportScope = {
  projectId: string;
  itemId: string;
  sourceId: string;
  authorization: string;
  candidate: Candidate | null;
  unavailable: string;
  presets: readonly ClipLibraryPresetOption[];
  transport?: typeof apiFetch;
  chooseDestination?: (() => Promise<unknown>) | undefined;
  /** Refresh the authoritative candidate after success or ambiguous submission. */
  refresh(): Promise<void>;
};

type SheetState = {
  open: boolean;
  pickingPreset: boolean;
  presetKey: string;
  busy: boolean;
  review: ClipLibraryExportReview | null;
  rights: boolean;
  unknown: boolean;
  message: ExportPreflightMessage;
  canStart: boolean;
};

/** One controller per exact item/version/auth/permission lifetime. All handlers
 * recheck current state synchronously, independently of the rendered buttons. */
export function createLibraryDetailExportController(
  scope: LibraryDetailExportScope,
) {
  const candidate = scope.candidate;
  const exact =
    candidate &&
    candidate.projectId === scope.projectId &&
    candidate.id === scope.itemId &&
    candidate.catalogVideoId === scope.sourceId;
  const unavailable =
    scope.unavailable ||
    (!exact || !scope.authorization
      ? "No matching exportable clip is available."
      : "");
  const defaultKey = scope.presets[0]?.key ?? "";
  const listeners = new Set<() => void>();
  let state: SheetState = {
    open: false,
    pickingPreset: false,
    presetKey: defaultKey,
    busy: false,
    review: null,
    rights: false,
    unknown: false,
    message: "",
    canStart: false,
  };
  let generation = 0;
  let active = true;
  let submitting = false;
  let choosingDestination = false;
  let refreshRequired = false;
  let abort: AbortController | undefined;
  const canInteract = () =>
    active && state.open && !unavailable && !state.busy && !submitting;
  const publish = (patch: Partial<SheetState>) => {
    state = { ...state, ...patch };
    state.canStart =
      canInteract() &&
      !!state.review &&
      state.rights &&
      state.review.preflight.decision !== "insufficient" &&
      (state.review.preflight.decision !== "confirmation_required" ||
        state.unknown);
    for (const listener of listeners) listener();
  };
  const invalidate = () => {
    generation++;
    abort?.abort();
    abort = undefined;
  };
  const clear = {
    review: null,
    rights: false,
    unknown: false,
    message: "",
  } as const;
  const command = () => {
    const option = scope.presets.find((p) => p.key === state.presetKey);
    return (
      option && { clipIds: [scope.itemId], settingsSelection: option.selection }
    );
  };
  async function prepare() {
    if (!active || !state.open || unavailable || state.busy || submitting)
      return;
    if (refreshRequired) {
      const refreshAttempt = generation;
      publish({
        ...clear,
        busy: true,
        message: "Refreshing current export status…",
      });
      try {
        await scope.refresh();
        refreshRequired = false;
      } catch {
        if (active && state.open && refreshAttempt === generation)
          publish({
            busy: false,
            message:
              "Unable to refresh export status. Check the current job before exporting again.",
          });
        return;
      }
      if (!active || !state.open || refreshAttempt !== generation) return;
      publish({ busy: false });
    }
    const request = command();
    if (!request) {
      publish({ ...clear, message: "No export preset is available." });
      return;
    }
    invalidate();
    const attempt = generation;
    abort = new AbortController();
    publish({
      ...clear,
      busy: true,
      message: "Checking storage and export settings…",
    });
    try {
      const result = await prepareClipLibraryExport(
        {
          projectId: scope.projectId,
          authorization: scope.authorization,
          command: request,
          signal: abort.signal,
        },
        scope.transport,
      );
      if (!active || attempt !== generation) return;
      if (result.kind === "relink")
        publish({ busy: false, message: result.message });
      else
        publish({
          busy: false,
          review: result.review,
          message:
            result.review.preflight.decision === "insufficient"
              ? "Insufficient local storage for this export."
              : "",
        });
    } catch (error) {
      if (active && attempt === generation)
        publish({
          busy: false,
          message:
            error instanceof Error
              ? error.message
              : "Unable to preflight export.",
        });
    }
  }
  async function open() {
    if (!active || state.open || submitting) return;
    publish({
      ...clear,
      open: true,
      pickingPreset: false,
      busy: choosingDestination,
      message: unavailable,
    });
    await prepare();
  }
  function close() {
    invalidate();
    publish({
      ...clear,
      open: false,
      pickingPreset: false,
      busy: submitting || choosingDestination,
    });
  }
  async function changeDestination() {
    if (!canInteract() || !scope.chooseDestination) return;
    choosingDestination = true;
    publish({ ...clear, busy: true, pickingPreset: false });
    let message = "";
    try {
      await scope.chooseDestination();
    } catch (error) {
      message =
        error instanceof Error
          ? error.message
          : "Unable to change the export folder.";
    } finally {
      choosingDestination = false;
    }
    if (!active) return;
    publish({ busy: false, message: state.open ? message : "" });
    if (!message) await prepare();
  }
  async function start() {
    if (!state.canStart || !canInteract() || !candidate || !state.review)
      return;
    const request = command();
    if (!request) return;
    const { review, rights, unknown } = state;
    const attempt = generation;
    submitting = true;
    publish({ ...clear, busy: true, message: "Submitting export…" });
    try {
      await submitClipLibraryExport(
        {
          projectId: scope.projectId,
          authorization: scope.authorization,
          command: request,
          clips: [candidate],
          review,
          sourceRightsConfirmed: rights,
          confirmUnknownSources: unknown,
        },
        scope.transport,
      );
      if (active && attempt === generation)
        publish({ message: "Export submitted. Refreshing status…" });
    } catch (error) {
      if (active && attempt === generation)
        publish({
          message:
            error instanceof Error ? error.message : "Unable to submit export.",
        });
    } finally {
      // A response failure can follow a durable commit. Never replay it.
      try {
        if (active) {
          refreshRequired = true;
          await scope.refresh();
          refreshRequired = false;
        }
      } catch {
        if (active && attempt === generation)
          publish({
            message:
              "Unable to refresh export status. Check the current job before exporting again.",
          });
      }
      submitting = false;
      if (active) publish({ busy: false });
    }
  }
  return {
    unavailable,
    range:
      candidate && exact
        ? ([
            candidate.selection.exportStartMs,
            candidate.selection.exportEndMs,
          ] as const)
        : null,
    presets: scope.presets,
    providerMediaId: exact ? clipExportProviderMediaId(candidate.video) : "",
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    activate() {
      active = true;
    },
    dispose() {
      active = false;
      close();
    },
    open,
    close,
    start,
    changeDestination: scope.chooseDestination ? changeDestination : undefined,
    togglePreset() {
      if (canInteract()) publish({ pickingPreset: !state.pickingPreset });
    },
    async pickPreset(key: string) {
      if (
        !canInteract() ||
        !state.pickingPreset ||
        !scope.presets.some((p) => p.key === key)
      )
        return;
      publish({ pickingPreset: false });
      if (key !== state.presetKey) {
        publish({ ...clear, presetKey: key });
        await prepare();
      }
    },
    confirmRights(checked: boolean) {
      if (canInteract() && state.review) publish({ rights: checked });
    },
    confirmUnknown(checked: boolean) {
      if (
        canInteract() &&
        state.review?.preflight.decision === "confirmation_required"
      )
        publish({ unknown: checked });
    },
    recheck: prepare,
  };
}

export type LibraryDetailExportController = ReturnType<
  typeof createLibraryDetailExportController
>;

function storageSize(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes.toLocaleString()} bytes`;
}

/** Desktop-only caller supplies a scoped controller and actual durable status.
 * Cancel closes the sheet; it does not cancel an export job. */
export function LibraryDetailExport({
  controller,
  status,
  localOriginal,
}: {
  controller: LibraryDetailExportController;
  status: string;
  localOriginal?:
    | {
        original: ReturnType<typeof useLocalOriginal>;
        canWrite: boolean;
      }
    | undefined;
}) {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const wrapper = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    controller.activate();
    return () => controller.dispose();
  }, [controller]);
  function focus(selector: string) {
    wrapper.current?.querySelector<HTMLElement>(selector)?.focus();
  }
  const close = () => {
    controller.close();
    focus('[data-f="export"]');
  };
  const values = libraryDetailExportValues({
    ...state,
    range: controller.range,
    presets: controller.presets,
    unavailable: controller.unavailable,
    destination: "Configured location",
    status,
    onToggle: () => {
      if (state.open) close();
      else {
        localOriginal?.original.refresh();
        void controller.open();
      }
    },
    onPresetPicker: controller.togglePreset,
    onDestinationPicker: controller.changeDestination,
    onPreset: (key) => {
      void controller.pickPreset(key);
      focus('[data-f="ex-preset"]');
    },
    onStart: () => {
      void controller.start();
    },
    onCancel: close,
  });
  const preflight = state.review?.preflight;
  return (
    <div
      ref={wrapper}
      onKeyDown={(event) => {
        if (event.key === "Escape" && state.open) {
          event.preventDefault();
          event.stopPropagation();
          if (state.pickingPreset) {
            controller.togglePreset();
            focus('[data-f="ex-preset"]');
          } else close();
        }
      }}
    >
      <LiftedLibraryDetailExport
        {...values}
        d={{
          ...values.d,
          exSummary:
            !state.open && localOriginal?.original.status === "relink_required"
              ? "Relink required on this Mac"
              : values.d.exSummary,
        }}
        webActions={null}
        review={
          <div className="library-export-review">
            {localOriginal && <LocalOriginalStatus {...localOriginal} />}
            {state.message && (
              <ExportPreflightMessageLine message={state.message} fallback="" />
            )}
            {preflight && (
              <>
                <span>
                  <span
                    title={`${preflight.availableBytes.toLocaleString()} bytes available`}
                  >
                    {storageSize(preflight.availableBytes)} available
                  </span>{" "}
                  ·{" "}
                  <span
                    title={`${preflight.knownRequiredBytes.toLocaleString()} bytes required`}
                  >
                    {storageSize(preflight.knownRequiredBytes)} required
                  </span>
                </span>
                {preflight.items.map((item) => {
                  const settings = item.resolvedSettingsSnapshot.settings;
                  return (
                    <span key={item.clipId}>
                      {settings.videoCodec.toUpperCase()} /{" "}
                      {settings.audioCodec.toUpperCase()} /{" "}
                      {settings.container.toUpperCase()} ·{" "}
                      <span
                        title={`${item.outputEstimatedBytes.toLocaleString()} estimated bytes`}
                      >
                        {storageSize(item.outputEstimatedBytes)} estimated
                      </span>{" "}
                      · fingerprint{" "}
                      {item.resolvedSettingsSnapshot.resolutionFingerprint?.slice(
                        0,
                        12,
                      )}
                    </span>
                  );
                })}
                {preflight.decision === "confirmation_required" && (
                  <label className="library-export-confirmation">
                    <input
                      type="checkbox"
                      checked={state.unknown}
                      onChange={(event) =>
                        controller.confirmUnknown(event.target.checked)
                      }
                    />
                    <span>
                      Continue with unknown source sizes and recheck measured
                      space before rendering
                    </span>
                  </label>
                )}
                {preflight.decision !== "insufficient" && (
                  <label className="library-export-confirmation">
                    <input
                      type="checkbox"
                      checked={state.rights}
                      onChange={(event) =>
                        controller.confirmRights(event.target.checked)
                      }
                    />
                    <span>
                      I confirm I am authorized to process this exact YouTube
                      source ({controller.providerMediaId}) for this export.
                    </span>
                  </label>
                )}
              </>
            )}
            {!controller.unavailable && !state.busy && !preflight && (
              <button type="button" onClick={() => void controller.recheck()}>
                Recheck export settings
              </button>
            )}
          </div>
        }
      />
    </div>
  );
}

/** Candidate lookup is cloud-authoritative; execution still uses the local
 * bridge. Refuse unsupported media even if an unrelated candidate exists. */
export function desktopLibraryExportRefusal(input: {
  canWrite: boolean;
  authorization: string;
  item: LibraryClip;
  source: LibrarySource | undefined;
  candidate: ClipCandidate | null | undefined;
  error: string;
  presets: readonly ClipLibraryPresetOption[];
}) {
  const { item, source, candidate } = input;
  if (!input.canWrite || !input.authorization)
    return "Read-only access cannot export clips.";
  if (
    !source ||
    source.projectId !== item.projectId ||
    source.id !== item.sourceId
  )
    return "The clip source is unavailable.";
  if (source.kind !== "youtube")
    return "This source has no supported local export candidate.";
  if (input.error) return input.error;
  if (candidate === undefined) return "Checking export availability…";
  if (
    !candidate ||
    candidate.id !== item.id ||
    candidate.projectId !== item.projectId ||
    candidate.catalogVideoId !== item.sourceId ||
    candidate.version !== item.version ||
    candidate.selection.exportStartMs !== item.content.startMs ||
    candidate.selection.exportEndMs !== item.content.endMs ||
    clipExportProviderMediaId(candidate.video) !==
      (source.sourceIdentity?.providerMediaId ?? source.providerMediaId)
  )
    return "No matching exportable clip is available.";
  if (!input.presets.length) return "No export preset is available.";
  return "";
}

export function DesktopLibraryDetailExport({
  request,
  item,
  source,
  canWrite,
  authorization,
  original,
}: {
  request: ResearchRequest;
  item: LibraryClip;
  source: LibrarySource | undefined;
  canWrite: boolean;
  authorization: string;
  original?: ReturnType<typeof useLocalOriginal> | undefined;
}) {
  const bridge = desktopBridge();
  const chooseDestination = useMemo(
    () =>
      typeof bridge?.chooseSetupTarget === "function"
        ? () => bridge.chooseSetupTarget("output_root")
        : undefined,
    [bridge],
  );
  // The record version, source identity/version, permission and request all
  // define a new lifetime. Never show a previous scope's candidate or review.
  const scope = useMemo(
    () => ({ request, item, source, canWrite, authorization }),
    // Catalog polling recreates records without changing their versions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      request,
      item.projectId,
      item.id,
      item.sourceId,
      item.version,
      source?.id,
      source?.version,
      source?.kind,
      source?.providerMediaId,
      source?.sourceIdentity?.providerMediaId,
      canWrite,
      authorization,
    ],
  );
  type Receipt = {
    scope: typeof scope;
    candidate: ClipCandidate | null;
    presets: ClipLibraryPresetOption[];
    error: string;
  };
  const [receipt, setReceipt] = useState<Receipt>();
  const current = useRef<typeof scope | undefined>(undefined);
  const pending = useRef<AbortController | undefined>(undefined);
  const refresh = useCallback(async () => {
    if (current.current !== scope) throw new Error("Export scope changed.");
    pending.current?.abort();
    const abort = new AbortController();
    pending.current = abort;
    try {
      const [candidate, presets] = await Promise.all([
        readExactClipCandidate(scope.request, scope.item, abort.signal),
        scope.canWrite
          ? readResearch(
              scope.request,
              `${projectPath(scope.item.projectId)}/export-presets`,
              ProjectExportPresetCatalogSchema,
              { signal: abort.signal },
            ).then(clipLibraryPresetOptions)
          : Promise.resolve([]),
      ]);
      abort.signal.throwIfAborted();
      if (current.current !== scope) throw new Error("Export scope changed.");
      setReceipt({ scope, candidate, presets, error: "" });
    } catch (error) {
      if (!abort.signal.aborted && current.current === scope)
        setReceipt({
          scope,
          candidate: null,
          presets: [],
          error: researchError(error, "Unable to read export availability."),
        });
      throw error;
    } finally {
      if (pending.current === abort) pending.current = undefined;
    }
  }, [scope]);
  useLayoutEffect(() => {
    current.current = scope;
    const load = () => {
      if (!pending.current && document.visibilityState === "visible")
        void refresh().catch(() => undefined);
    };
    load();
    const timer = window.setInterval(load, researchRefreshMs);
    return () => {
      current.current = undefined;
      pending.current?.abort();
      pending.current = undefined;
      window.clearInterval(timer);
    };
  }, [scope, refresh]);
  const data = receipt?.scope === scope ? receipt : undefined;
  const candidate = data?.candidate;
  const presets = data?.presets ?? [];
  const unavailable = desktopLibraryExportRefusal({
    ...scope,
    candidate,
    presets,
    error: data?.error ?? "",
  });
  // A status-only poll does not discard an open sheet. A changed immutable
  // candidate/version, preset catalog or refusal does discard confirmations.
  const fingerprint = JSON.stringify([
    candidate?.id,
    candidate?.version,
    candidate?.rangeRevision,
    candidate?.video,
    candidate?.selection,
    presets,
    unavailable,
  ]);
  const controller = useMemo(
    () =>
      createLibraryDetailExportController({
        projectId: scope.item.projectId,
        itemId: scope.item.id,
        sourceId: scope.item.sourceId,
        authorization: scope.authorization,
        candidate: candidate ?? null,
        unavailable,
        presets,
        chooseDestination,
        refresh,
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }),
    [scope, fingerprint, refresh, chooseDestination],
  );
  return (
    <LibraryDetailExport
      controller={controller}
      localOriginal={
        authorization &&
        source?.kind === "local_video" &&
        source.projectId === item.projectId &&
        source.id === item.sourceId &&
        registeredFile(source) &&
        original?.path === localFilePath(item.projectId, item.sourceId)
          ? { original, canWrite }
          : undefined
      }
      status={
        candidate
          ? `Export status: ${clipExportStatusLabel(candidate.exportStatus)}`
          : ""
      }
    />
  );
}
