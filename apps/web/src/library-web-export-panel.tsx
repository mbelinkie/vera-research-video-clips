import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ClipLibraryEntry,
  LibrarySource,
} from "@research-video/contracts";
import type { LibraryClip } from "./library-clip-metadata.ts";
import type { ClipLibraryPresetOption } from "./clip-library-export.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import { researchError, researchRefreshMs } from "./research-refresh.ts";
import { LiftedLibraryWebExport } from "./lifted/library-web-export.generated.tsx";
import { clipTimeLabel } from "./lifted/library-detail-values.ts";
import {
  canStartWebExport,
  readWebExportPanelData,
  startWebExport,
  updateWebExport,
  webExportEvidence,
  webExportLeaf,
  webExportStatus,
} from "./library-web-export.ts";

const gold =
  "height:30px;padding:0 13px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap";
const off =
  "height:30px;padding:0 12px;border:1px solid #262b33;border-radius:6px;background:transparent;color:#8b929e;font:600 12.5px/1 Inter,sans-serif;white-space:nowrap";
const optionStyle = (on: boolean) =>
  "display:grid;gap:2px;text-align:left;padding:6px 9px;border:1px solid " +
  (on ? "#c49b50" : "#2f3540") +
  ";border-radius:6px;background:" +
  (on ? "#1b1e17" : "#0c0e12") +
  ";color:#e7e4dd;font:600 12px/1.3 Inter,sans-serif;cursor:pointer";

export function WebLibraryDetailExport({
  request,
  item,
  source,
  canWrite,
}: {
  request: ResearchRequest;
  item: LibraryClip;
  source: LibrarySource;
  canWrite: boolean;
}) {
  const scope = useMemo(
    () => ({ request, item, source, canWrite }),
    // Polling recreates item/source objects. Their identities and versions define the scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      request,
      item.projectId,
      item.id,
      item.sourceId,
      item.version,
      source.id,
      source.version,
      source.kind,
      source.providerMediaId,
      source.sourceIdentity?.providerMediaId,
      canWrite,
    ],
  );
  type Data = {
    scope: typeof scope;
    entry: ClipLibraryEntry | null;
    presets: ClipLibraryPresetOption[];
    presetReadFailed: boolean;
  };
  const [data, setData] = useState<Data>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [confirmedFor, setConfirmedFor] = useState<string>();
  const [retryRequestId, setRetryRequestId] = useState<string>();
  const retrying = retryRequestId !== undefined;
  const [presetKey, setPresetKey] = useState("application_default");
  const active = useRef<typeof scope | undefined>(undefined);
  const reading = useRef<AbortController | undefined>(undefined);
  const action = useRef<AbortController | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const refresh = useCallback(async () => {
    if (active.current !== scope || reading.current || action.current) return;
    const abort = new AbortController();
    reading.current = abort;
    try {
      const result = await readWebExportPanelData(
        scope.request,
        scope.item,
        scope.source,
        scope.canWrite,
        abort.signal,
      );
      if (active.current !== scope || abort.signal.aborted) return;
      setData({ scope, ...result });
      setError("");
    } catch (caught) {
      if (active.current === scope && !abort.signal.aborted) {
        setData(undefined);
        setError(researchError(caught, "Unable to read export status."));
      }
    } finally {
      if (reading.current === abort) reading.current = undefined;
    }
  }, [scope]);
  useLayoutEffect(() => {
    active.current = scope;
    setData(undefined);
    setError("");
    setBusy(false);
    setConfirmedFor(undefined);
    setOpen(false);
    setPicking(false);
    setRetryRequestId(undefined);
    setPresetKey("application_default");
    const load = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    load();
    const timer = window.setInterval(load, researchRefreshMs);
    return () => {
      active.current = undefined;
      reading.current?.abort();
      reading.current = undefined;
      action.current?.abort();
      action.current = undefined;
      window.clearInterval(timer);
    };
  }, [scope, refresh]);
  const current = data?.scope === scope ? data : undefined;
  const entry = current?.entry;
  const leaf = entry ? webExportLeaf(entry) : undefined;
  const presets = current?.presets ?? [];
  const preset = presets.find((option) => option.key === presetKey);
  const retryPreset =
    leaf?.resolvedSettingsSnapshot?.selectedPreset?.name ??
    leaf?.resolvedSettingsSnapshot?.legacyPreset?.name ??
    leaf?.resolvedSettingsSnapshot?.contextDefault?.name ??
    "Original export preset";
  const rightsTarget = retryRequestId ?? leaf?.requestId ?? "not_requested";
  const rights = confirmedFor === rightsTarget;
  const available = !!entry && canWrite && canStartWebExport(entry);
  let evidenceError = "";
  if (available && entry) {
    try {
      webExportEvidence(entry.clip);
    } catch {
      evidenceError =
        "This clip lacks the saved transcript evidence required for export.";
    }
  }
  const eligible = available && !evidenceError;
  const canChoosePreset = eligible && presets.length > 0;
  const canRetry = !!leaf && leaf.state === "failed" && canWrite;
  const retryTarget = canRetry && leaf?.requestId === retryRequestId;
  const canConfirmRights = canChoosePreset || (retrying && retryTarget);
  const canCancel = !!leaf && leaf.state === "queued" && canWrite;
  const canStart = !!(
    current &&
    canWrite &&
    open &&
    rights &&
    !busy &&
    (retrying ? retryTarget : eligible && preset)
  );
  const status = webExportStatus(leaf?.state);
  const presetUnavailableMessage =
    "Unable to load export presets. Checking again…";
  const message =
    error ||
    (busy
      ? "Updating export request…"
      : status.label ||
        (entry && (entry.hasMoreLeaves || entry.currentLeaves.length > 1)
          ? "Multiple export requests exist. Open VERA Desktop to manage them."
          : current && !entry
            ? "This Library item has no exportable logged clip."
            : evidenceError ||
              (!current
                ? "Checking export availability…"
                : !canWrite
                  ? "Read-only access cannot export clips."
                  : current.presetReadFailed && eligible
                    ? presetUnavailableMessage
                    : "")));
  const close = () => {
    setOpen(false);
    setPicking(false);
    setConfirmedFor(undefined);
    setRetryRequestId(undefined);
    root.current?.querySelector<HTMLElement>('[data-f="export"]')?.focus();
  };
  async function perform(operation: "start" | "cancel" | "retry") {
    if (
      active.current !== scope ||
      action.current ||
      !scope.canWrite ||
      (operation === "cancel"
        ? !canCancel
        : !canStart || (operation === "retry") !== retrying)
    )
      return;
    const abort = new AbortController();
    action.current = abort;
    reading.current?.abort();
    reading.current = undefined;
    setBusy(true);
    setError("");
    const stillCurrent = () =>
      active.current === scope &&
      action.current === abort &&
      !abort.signal.aborted;
    let failure = "";
    try {
      if (operation === "start" && preset) {
        await startWebExport({
          request,
          item,
          source,
          selection: preset.selection,
          confirmed: rights,
          ...(leaf?.state === "canceled" && confirmedFor
            ? { confirmedCanceledRequestId: confirmedFor }
            : {}),
          key: crypto.randomUUID(),
          signal: abort.signal,
          stillCurrent,
        });
      } else if (operation !== "start" && leaf) {
        await updateWebExport({
          request,
          item,
          source,
          leaf,
          operation,
          confirmed: rights,
          key: crypto.randomUUID(),
          signal: abort.signal,
          stillCurrent,
        });
      } else throw new Error("The export selection is no longer available.");
      if (stillCurrent()) close();
    } catch (caught) {
      failure = researchError(
        caught,
        "Unable to update export. Checking the saved request.",
      );
    } finally {
      if (stillCurrent()) {
        // Discard the old status before allowing another action. A response can
        // be lost after the backend committed; refresh the authoritative leaf.
        setData(undefined);
        setConfirmedFor(undefined);
        action.current = undefined;
        setBusy(false);
        await refresh();
        if (active.current === scope && failure) setError(failure);
      }
    }
  }
  return (
    <div ref={root}>
      <LiftedLibraryWebExport
        d={{
          isWeb: true,
          // No desktop deep-link contract exists yet; don't pretend to launch it.
          desktopUnavailable: true,
          desktopUnavailableReason:
            "Open VERA Desktop manually; direct handoff is not available yet.",
          mediaAct: undefined,
          canExport: true,
          isDesk: false,
          exChevron: open ? "▾" : "▸",
          exSummary: open ? "" : (preset?.label ?? "Export in VERA Desktop"),
          exToggle: () => {
            if (!busy) {
              if (open) close();
              else setOpen(true);
            }
          },
          exOpenAttr: open,
          exportOpen: open,
          exportRange: `${clipTimeLabel(item.content.startMs)} – ${clipTimeLabel(item.content.endMs)} · ${((item.content.endMs - item.content.startMs) / 1000).toFixed(1)} s`,
          exDest: "",
          exPickDest: undefined,
          exDestAttr: false,
          exDestPicking: false,
          exDests: [],
          exPreset: retrying ? retryPreset : (preset?.label ?? "Unavailable"),
          exPresetDisabled: busy || retrying || !canChoosePreset,
          exPickPreset: () => {
            if (!busy && !retrying && canChoosePreset) setPicking(!picking);
          },
          exPresetAttr: picking,
          exPresetPicking: picking && !busy && canChoosePreset && !retrying,
          exPresets: presets.map((option) => ({
            label: option.label,
            sub: "",
            on: option.key === presetKey,
            style: optionStyle(option.key === presetKey),
            pick: () => {
              if (!busy && canChoosePreset && !retrying) {
                setPresetKey(option.key);
                setConfirmedFor(undefined);
                setPicking(false);
                root.current
                  ?.querySelector<HTMLElement>('[data-f="ex-preset"]')
                  ?.focus();
              }
            },
          })),
          requestBusy: busy || !canWrite,
          rightsDisabled: busy || !canWrite || !canConfirmRights,
          webRights: rights,
          setWebRights: (event) => {
            if (!action.current && canConfirmRights)
              setConfirmedFor(event.target.checked ? rightsTarget : undefined);
          },
          exportStart: () => {
            void perform(retrying ? "retry" : "start");
          },
          exportDisabled: !canStart,
          exportStartStyle: canStart ? gold : off,
          exportCancel: () => {
            if (!busy) close();
          },
          hasDesktopStatus: false,
          hasWebStatus: !!message,
          mediaStatus: message,
          mediaStatusStyle: `font:500 12.5px/1.45 Inter,sans-serif;color:${error || message === presetUnavailableMessage ? "#efb0ad" : status.color};text-wrap:pretty`,
          canCancelRequest: canCancel,
          cancelRequest: () => {
            void perform("cancel");
          },
          canRetryRequest: canRetry,
          retryRequest: () => {
            if (!action.current && canRetry && leaf) {
              setRetryRequestId(leaf.requestId);
              setOpen(true);
              setPicking(false);
              setConfirmedFor(undefined);
            }
          },
        }}
      />
    </div>
  );
}
