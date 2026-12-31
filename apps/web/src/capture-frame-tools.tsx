import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LiftedCaptureFrameTools } from "./lifted/capture-frame-tools.generated.tsx";
import {
  captureFrameValues,
  completeCaptureRange,
  type CaptureFrameActions,
  type CaptureFrameData,
} from "./lifted/capture-frame-values.ts";
import {
  captureSaveCommand,
  CaptureSaveSession,
  type CaptureAttestation,
  type CaptureSaveInput,
  type CaptureSpeech,
} from "./capture-frame-save.ts";
import { copyCapture } from "./capture-frame-copy.ts";
import type { LibraryClip } from "./library-clip-metadata.ts";
import type { ResearchRequest } from "./research-library-data.ts";

export type CaptureLogContext = {
  request: ResearchRequest;
  canWrite: boolean;
  userId: string | undefined;
  providerMediaId: string | undefined;
  actor: CaptureAttestation["actor"] | undefined;
  onSaved(item: LibraryClip): void;
  onPublicationStale(): void;
};

export function captureRecoveryMetadataVisible(
  show: boolean,
  requiresSelection: boolean,
) {
  return show || requiresSelection;
}

export function CaptureFrameTools({
  data,
  actions,
  input,
  context,
  projectName,
  onLock,
  initialMetadata,
  requiresSelection = false,
  onDraft,
}: {
  data: Omit<
    CaptureFrameData,
    "needsDescription" | "description" | "canLog" | "saving"
  >;
  actions: Omit<CaptureFrameActions, "describe" | "log" | "copy">;
  input: Omit<
    CaptureSaveInput,
    | "canWrite"
    | "userId"
    | "providerMediaId"
    | "speech"
    | "attach"
    | "attestation"
    | "description"
    | "topics"
  >;
  context: CaptureLogContext | undefined;
  projectName: string | undefined;
  onLock(locked: boolean): void;
  initialMetadata?: { description: string; topics: string } | undefined;
  requiresSelection?: boolean;
  onDraft?(metadata: { description: string; topics: string } | undefined): void;
}) {
  const [session] = useState(() => new CaptureSaveSession());
  const [speech, setSpeech] = useState<CaptureSpeech>();
  const [attestation, setAttestation] = useState<CaptureAttestation>();
  const [attach, setAttach] = useState(false);
  const [description, setDescription] = useState(
    initialMetadata?.description ?? "",
  );
  const [topics, setTopics] = useState(initialMetadata?.topics ?? "");
  const [saving, setSaving] = useState(false);
  const [locked, setLocked] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const root = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const submitting = useRef(false);
  const range = completeCaptureRange(data.marks, data.durationMs);
  const rangeKey = JSON.stringify([
    data.marks.inMs,
    data.marks.outMs,
    input.selection,
  ]);
  const [speechRange, setSpeechRange] = useState("");
  const show = data.marks.inMs !== undefined || data.marks.outMs !== undefined;
  useLayoutEffect(() => {
    active.current = true;
    session.reopen();
    return () => {
      active.current = false;
      session.close();
      onLock(false);
    };
  }, [session, onLock]);
  useEffect(() => {
    if (!captureRecoveryMetadataVisible(show, requiresSelection)) {
      session.clearSaved();
      setSpeech(undefined);
      setAttach(false);
      setAttestation(undefined);
      setDescription("");
      setTopics("");
    }
  }, [show, requiresSelection, session]);
  useEffect(() => {
    if (show) setNotice(undefined);
  }, [rangeKey, show]);
  const currentSpeech = speechRange === rangeKey ? speech : undefined;
  const canWrite = Boolean(context?.canWrite);
  const userId = context?.userId;
  const providerMediaId = context?.providerMediaId;
  const currentAttach = speechRange === rangeKey && attach;
  const currentAttestation = speechRange === rangeKey ? attestation : undefined;
  const saveInput = useMemo<CaptureSaveInput>(
    () => ({
      ...input,
      canWrite,
      userId,
      providerMediaId,
      speech: currentSpeech,
      attach: currentAttach,
      attestation: currentAttestation,
      description,
      topics,
    }),
    [
      input,
      canWrite,
      userId,
      providerMediaId,
      currentSpeech,
      currentAttach,
      currentAttestation,
      description,
      topics,
    ],
  );
  // A delayed clipboard result must not announce success for another draft.
  const copyScope = JSON.stringify([
    rangeKey,
    input.inText,
    input.outText,
    input.details,
    input.transcript?.track.contentSha256,
    input.transcript?.track.version,
    saveInput.providerMediaId,
    saveInput.userId,
    saveInput.speech,
    saveInput.attach,
    saveInput.attestation,
    description,
    saving,
    locked,
  ]);
  const copyScopeRef = useRef(copyScope);
  const copySequence = useRef(0);
  copyScopeRef.current = copyScope;
  async function copy() {
    if (saving || locked || submitting.current) {
      setNotice({
        error: true,
        text: "Finish or reconcile the current save before copying.",
      });
      return;
    }
    const sequence = ++copySequence.current;
    const result = await copyCapture(saveInput, navigator.clipboard);
    if (
      active.current &&
      copyScopeRef.current === copyScope &&
      copySequence.current === sequence
    )
      setNotice(result);
  }
  const canPreview = Boolean(show && range && !data.fieldError);
  // Only cache the UI refusal for the current immutable input. The save
  // session independently builds and validates the command on every attempt.
  const refusal = useMemo(() => {
    if (!canPreview) return "";
    try {
      captureSaveCommand(saveInput, "capture:preview");
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid clip.";
    }
  }, [canPreview, saveInput]);
  // Retain verified selections and unsaved text, including manual ranges.
  // Never retain a possibly committed command under a new idempotency key.
  useLayoutEffect(() => {
    onDraft?.(
      canWrite &&
        !saving &&
        !locked &&
        !submitting.current &&
        (requiresSelection || (show && !input.selection)
          ? Boolean(description || topics)
          : show && range && input.selection && !data.fieldError && !refusal)
        ? { description, topics }
        : undefined,
    );
  });
  async function log() {
    if (
      requiresSelection ||
      !context ||
      !projectName ||
      !range ||
      data.fieldError ||
      refusal ||
      submitting.current
    )
      return;
    submitting.current = true;
    onDraft?.(undefined);
    setSaving(true);
    setNotice(undefined);
    onLock(true);
    const result = await session.save(saveInput, context.request);
    submitting.current = false;
    if (!active.current) return;
    setSaving(false);
    setLocked(session.locked);
    onLock(session.locked);
    if (result.state === "saved") {
      context.onSaved(result.item);
      actions.clear();
      setNotice({
        error: false,
        text:
          "Logged to " +
          (projectName ?? "the selected project") +
          ". No export was requested.",
      });
    } else if (result.state === "refused") {
      setNotice({ error: true, text: result.message });
      // The view keeps the draft if only its word times changed, else clears it.
      if (result.stalePublication) context.onPublicationStale();
    }
  }
  // The design advertises C; scope it to the focused source view, never an editor.
  const logRef = useRef<(() => Promise<void>) | undefined>(undefined);
  logRef.current =
    !requiresSelection &&
    show &&
    range &&
    !data.fieldError &&
    !refusal &&
    context?.canWrite &&
    projectName
      ? log
      : undefined;
  useEffect(() => {
    const source = root.current?.closest('[data-testid="youtube-source-view"]');
    if (!source) return;
    function keydown(event: Event) {
      if (
        !(event instanceof KeyboardEvent) ||
        event.defaultPrevented ||
        event.repeat ||
        event.key.toLowerCase() !== "c" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (event.target instanceof Element &&
          event.target.closest(
            'input,textarea,select,button,[contenteditable="true"]',
          ))
      )
        return;
      if (!logRef.current) return;
      event.preventDefault();
      void logRef.current();
    }
    source.addEventListener("keydown", keydown);
    return () => source.removeEventListener("keydown", keydown);
  }, []);
  const frozen = saving || locked;
  const needsDescription =
    !input.selection &&
    Boolean(currentSpeech) &&
    (currentSpeech !== "speech" || !saveInput.attach);
  return (
    <div ref={root} className="capture-tools">
      <LiftedCaptureFrameTools
        {...captureFrameValues(
          {
            ...data,
            needsDescription,
            description,
            canLog: Boolean(
              !requiresSelection &&
              context?.canWrite &&
              context.userId &&
              projectName &&
              !refusal,
            ),
            saving,
          },
          {
            ...actions,
            clear: () => {
              if (!frozen) {
                setNotice(undefined);
                actions.clear();
              }
            },
            change: (bound, value) => {
              if (!frozen) actions.change(bound, value);
            },
            commit: (bound) => {
              if (!frozen) actions.commit(bound);
            },
            nudge: (bound, direction) => {
              if (!frozen) actions.nudge(bound, direction);
            },
            describe: (value) => {
              if (!frozen) setDescription(value);
            },
            preview: () => {
              if (!requiresSelection) actions.preview();
            },
            copy: () => {
              if (!requiresSelection) void copy();
            },
            log: () => {
              void log();
            },
          },
        )}
      />
      {requiresSelection && (
        <p role="status">
          The previous selection could not be restored. Your context and topics
          are kept; select the passage again.
        </p>
      )}
      {captureRecoveryMetadataVisible(show, requiresSelection) && (
        <fieldset
          disabled={frozen || !context?.canWrite}
          style={{
            margin: 0,
            padding: "8px 16px",
            border: 0,
            minWidth: 0,
            display: "grid",
            gap: 6,
          }}
        >
          <legend>Log to {projectName ?? "selected project"}</legend>
          {!requiresSelection && !input.selection && range && (
            <>
              <label>
                Speech status
                <select
                  value={currentSpeech ?? ""}
                  onChange={(event) => {
                    const value = event.currentTarget.value as
                      CaptureSpeech | "";
                    setSpeechRange(rangeKey);
                    setSpeech(value || undefined);
                    setAttach(false);
                    setAttestation(
                      value === "no_speech" && context?.actor
                        ? {
                            schemaVersion: 1,
                            actor: context.actor,
                            attestedAt: new Date().toISOString(),
                          }
                        : undefined,
                    );
                  }}
                >
                  <option value="">Choose speech status</option>
                  <option value="speech">Speech</option>
                  <option value="no_speech" disabled={!context?.actor}>
                    No speech (attest)
                  </option>
                  <option value="transcript_unavailable">
                    Transcript unavailable
                  </option>
                </select>
              </label>
              {currentSpeech === "speech" && (
                <label>
                  <input
                    type="checkbox"
                    checked={saveInput.attach}
                    onChange={(event) => setAttach(event.currentTarget.checked)}
                  />{" "}
                  Attach verified overlapping transcript
                </label>
              )}
            </>
          )}
          <fieldset className="capture-clip-details">
            <legend>Optional clip details</legend>
            <label>
              Topics
              <input
                value={topics}
                onChange={(event) => setTopics(event.currentTarget.value)}
                placeholder="Separate topics with commas"
              />
            </label>
            {!needsDescription && (
              <label>
                Context (optional)
                <textarea
                  value={description}
                  onChange={(event) =>
                    setDescription(event.currentTarget.value)
                  }
                  placeholder="Add a note about this clip"
                />
              </label>
            )}
          </fieldset>
          {requiresSelection && (
            <button
              type="button"
              onClick={() => {
                onDraft?.(undefined);
                actions.clear();
              }}
            >
              Discard recovered text
            </button>
          )}
        </fieldset>
      )}
      {show && !context?.canWrite && (
        <p role="status">Read-only — you cannot log clips in this project.</p>
      )}
      {show && refusal && context?.canWrite && <p role="status">{refusal}</p>}
      {notice && <p role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      {locked && (
        <p role="status">
          Retry the unchanged clip to reconcile the previous save.
        </p>
      )}
    </div>
  );
}
