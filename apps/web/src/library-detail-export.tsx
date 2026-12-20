import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ClipCandidate } from "@research-video/contracts";
import type { apiFetch } from "./api-client.ts";
import {
  prepareClipLibraryExport,
  submitClipLibraryExport,
  type ClipLibraryExportReview,
  type ClipLibraryPresetOption,
} from "./clip-library-export.ts";
import {
  ExportPreflightMessageLine,
  type ExportPreflightMessage,
} from "./export-preflight-message.tsx";
import { LiftedLibraryDetailExport } from "./lifted/library-detail-export.generated.tsx";
import { libraryDetailExportValues } from "./lifted/library-detail-values.ts";

type Candidate = Pick<ClipCandidate, "id" | "projectId" | "catalogVideoId"> & {
  video: Pick<ClipCandidate["video"], "youtubeVideoId">;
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
      busy: false,
      message: unavailable,
    });
    await prepare();
  }
  function close() {
    invalidate();
    publish({ ...clear, open: false, pickingPreset: false, busy: submitting });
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
    youtubeVideoId: exact ? candidate.video.youtubeVideoId : "",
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

/** Desktop-only caller supplies a scoped controller and actual durable status.
 * Cancel closes the sheet; it does not cancel an export job. */
export function LibraryDetailExport({
  controller,
  status,
}: {
  controller: LibraryDetailExportController;
  status: string;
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
    destination: "Configured local export location",
    status,
    onToggle: () => {
      if (state.open) close();
      else void controller.open();
    },
    onPresetPicker: controller.togglePreset,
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
        webActions={null}
        review={
          <div style={{ gridColumn: "1 / -1", display: "grid", gap: 6 }}>
            <span>The destination is configured outside this sheet.</span>
            {state.message && (
              <ExportPreflightMessageLine message={state.message} fallback="" />
            )}
            {preflight && (
              <>
                <span>
                  {preflight.availableBytes.toLocaleString()} bytes available ·{" "}
                  {preflight.knownRequiredBytes.toLocaleString()} bytes required
                </span>
                {preflight.items.map((item) => {
                  const settings = item.resolvedSettingsSnapshot.settings;
                  return (
                    <span key={item.clipId}>
                      {settings.videoCodec.toUpperCase()} /{" "}
                      {settings.audioCodec.toUpperCase()} /{" "}
                      {settings.container.toUpperCase()} ·{" "}
                      {item.outputEstimatedBytes.toLocaleString()} estimated
                      bytes · fingerprint{" "}
                      {item.resolvedSettingsSnapshot.resolutionFingerprint?.slice(
                        0,
                        12,
                      )}
                    </span>
                  );
                })}
                {preflight.decision === "confirmation_required" && (
                  <label>
                    <input
                      type="checkbox"
                      checked={state.unknown}
                      onChange={(event) =>
                        controller.confirmUnknown(event.target.checked)
                      }
                    />{" "}
                    Continue with unknown source sizes and recheck measured
                    space before rendering
                  </label>
                )}
                {preflight.decision !== "insufficient" && (
                  <label>
                    <input
                      type="checkbox"
                      checked={state.rights}
                      onChange={(event) =>
                        controller.confirmRights(event.target.checked)
                      }
                    />{" "}
                    I confirm I am authorized to process this exact YouTube
                    source ({controller.youtubeVideoId}) for this export.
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
