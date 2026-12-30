import {
  keywordTranscriptDigest,
  keywordTimedSegment,
  staleKeywordNotice,
  type RetainedKeywordTarget,
} from "./source-route.ts";
import { offReason } from "./off-reason.ts";
import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  memo,
  useCallback,
  useId,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { z } from "zod";
import {
  AudioAssetManifestSchema,
  AudioWaveformSchema,
  decodeAudioWaveformDetail,
  AudioSpeechTranscriptSchema,
  AudioTranscriptStatusSchema,
  type AudioTranscriptStatus as TranscriptJobStatus,
  CreateItemRequestSchema,
  LibraryItemSchema,
  type LibrarySource,
  type LibraryItem,
  type NormalizedTranscript,
} from "@research-video/contracts";
import {
  deriveTranscriptSelection,
  normalizeGeneratedTranscript,
  searchTranscriptOccurrences,
  type TranscriptSelectionBoundary,
} from "@research-video/transcript";
import {
  AudioPlayer,
  PlayIcon,
  audioRoles,
  clockTenths,
  soundTime,
  type AudioRange,
} from "./audio-player.tsx";
import {
  researchError,
  sourceTitle,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import {
  jsonWrite,
  listItems,
  projectPath,
  readResearch,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  useMemberNames,
  recordAuthorDescription,
} from "./video-rail-records.ts";
import { SoundWaveform } from "./sound-waveform.tsx";
import { VirtualTranscript } from "./virtual-transcript.tsx";
import { registeredFile, useLocalOriginal } from "./local-file-player.tsx";

import { keywordPhrasesFor } from "./project-keyword-phrases.ts";
import { useProjectKeywords } from "./video-transcript-records.ts";
import {
  moveAudioBound,
  validAudioRange,
  type AudioBound,
} from "./audio-range.ts";
import {
  matchesAudioTarget,
  type AudioSelectionTarget,
} from "./source-route.ts";
import {
  type AudioTranscriptController,
  type AudioTranscriptHold,
} from "./audio-transcript-controller.ts";
import { acceptAudio, originalChecksum } from "./audio-original.ts";
import "./audio-workspace.css";

/** The catalog deduplicates topics and uses project dictionary capitalization. */
function normalizedAudioTopics(topics: readonly string[]) {
  return JSON.stringify(
    [
      ...new Set(
        topics.map((topic) =>
          topic.trim().normalize("NFKC").toLocaleLowerCase("en-US"),
        ),
      ),
    ].sort(),
  );
}

export function audioKeywordHits(
  transcript: NormalizedTranscript | undefined,
  keywords: readonly string[],
) {
  return keywords.map((label) => ({
    label,
    matches: searchTranscriptOccurrences(transcript, label),
  }));
}

export function AudioTranscriptStatus({
  error,
  status,
  hold,
  canWrite = true,
  onRetry,
}: {
  error: string | undefined;
  status?: TranscriptJobStatus | undefined;
  /** Why this app is not writing out the words itself. */
  hold?: AudioTranscriptHold | "original" | "file" | "waiting" | undefined;
  canWrite?: boolean;
  onRetry(): void;
}) {
  const unavailable = status?.state === "unavailable" || Boolean(error);
  const silent = status?.state === "no_speech";
  return (
    <div
      className="audio-transcript-status"
      role={unavailable ? "alert" : "status"}
    >
      <strong>
        {silent
          ? "No speech"
          : unavailable
            ? "Transcript unavailable"
            : "Transcript pending"}
      </strong>
      <p>
        {silent
          ? "VERA didn’t hear anyone speaking. You can still log any part of this sound."
          : unavailable
            ? "VERA couldn’t write out the words. You can still listen and log clips."
            : hold && !status?.active
              ? {
                  paused:
                    "Automatic transcripts are paused for this project. You can listen and log clips now.",
                  elsewhere:
                    "VERA writes out the words in the Mac app. Open this sound there and they’ll appear here for everyone.",
                  file: "This recording stays on its owner’s computer, so the Mac app writes out the words. Open this sound there and choose Find the file…, and they’ll appear here for everyone.",
                  original:
                    "VERA needs the original file to write out the words. Open this sound in the Mac app that has the file and they’ll appear here for everyone.",
                  waiting:
                    "VERA isn’t writing out the words yet. They’ll appear here when they’re ready. You can listen now.",
                }[hold]
              : "VERA is writing out the words. They’ll appear here when they’re ready. You can listen and log clips now."}
      </p>
      {unavailable && (error || canWrite) && (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

const pendingPoll = {
  intervalMs: 4000,
  while: (status: TranscriptJobStatus) => status.state === "pending",
};
const transcriptResponse = z.object({
  transcript: AudioSpeechTranscriptSchema.nullable(),
});
const itemPageSize = 30;
/** Saved selections use the existing source-scoped, paged catalog read. */
export async function readAudioSelections(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  page: number,
  signal: AbortSignal,
): Promise<Extract<LibraryItem, { kind: "audio" }>[]> {
  const rows = await listItems(
    request,
    projectId,
    new URLSearchParams({
      kind: "audio",
      sourceId,
      limit: String(itemPageSize),
      offset: String(page * itemPageSize),
    }),
    signal,
  );
  return rows.filter(
    (item): item is Extract<LibraryItem, { kind: "audio" }> =>
      item.kind === "audio",
  );
}

export function parseSoundTime(value: string) {
  const input = value.trim();
  const parts = /^(?:(\d+):)?(\d+(?:\.\d{1,3})?)$/.exec(input);
  if (!parts || (parts[1] !== undefined && Number(parts[2]) >= 60)) return NaN;
  const ms = Math.round((Number(parts[1] ?? 0) * 60 + Number(parts[2])) * 1000);
  return Number.isSafeInteger(ms) ? ms : NaN;
}

function SoundTimeInput({
  id,
  value,
  onChange,
}: {
  id: string;
  value: number;
  onChange(ms: number): void;
}) {
  const [draft, setDraft] = useState<string>();
  return (
    <input
      id={id}
      required
      type="text"
      inputMode="decimal"
      value={draft ?? soundTime(value)}
      onFocus={() => setDraft(soundTime(value))}
      onBlur={() => setDraft(undefined)}
      onChange={(event) => {
        const text = event.currentTarget.value;
        setDraft(text);
        onChange(parseSoundTime(text));
      }}
    />
  );
}

function SoundMenu({
  actions,
}: {
  actions: readonly { label: string; busy: boolean; run(): void }[];
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  function close() {
    setOpen(false);
    button.current?.focus();
  }
  return (
    <div
      className="audio-original-menu"
      ref={root}
      onKeyDown={(event) => {
        if (!open) return;
        if (event.key === "Escape") {
          event.stopPropagation();
          close();
        } else if (event.key === "Tab") setOpen(false);
        else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const items = Array.from(
            root.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ??
              [],
          );
          const at = items.indexOf(document.activeElement as HTMLElement);
          items[
            (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
              items.length
          ]?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={button}
        aria-label="More for this sound"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        ⋯
      </button>
      {open && (
        <div role="menu">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              role="menuitem"
              disabled={action.busy}
              onClick={() => {
                close();
                action.run();
              }}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function savedDetails(item: Extract<LibraryItem, { kind: "audio" }>) {
  const { role, speaker, text, title } = item.content;
  return [
    role && audioRoles[role],
    speaker,
    text !== title && text,
    item.notes,
    item.topics.join(" · "),
  ].filter((detail): detail is string => Boolean(detail));
}

/** "6.8 s"; exact milliseconds only when the bounds are that fine. */
function soundLength(ms: number) {
  return `${(ms / 1000).toFixed(ms % 100 === 0 ? 1 : 3)} s`;
}

/** Half an hour of words is too much to draw again on every keystroke. */
const SpeechTranscript = memo(VirtualTranscript);

type Selection = AudioRange & {
  excerpt?: (AudioRange & { text: string }) | undefined;
};

export function AudioWorkspace({
  request,
  source,
  canWrite,
  keywordTarget,
  userId,
  refreshFromProject = 0,
  file,
  onRelinked,
  onLogged,
  openSelection,
  transcriptController,
  onBack,
  onHide,
  headingRef,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  keywordTarget?: RetainedKeywordTarget | undefined;
  userId?: string | undefined;
  refreshFromProject?: number;
  file: File | undefined;
  onRelinked(file: File): void;
  onLogged(): void;
  openSelection?: AudioSelectionTarget | undefined;
  transcriptController?: AudioTranscriptController | undefined;
  onBack?: (() => void) | undefined;
  /** Hides the source for the whole project; only for those who may. */
  onHide?: ((signal: AbortSignal) => Promise<void>) | undefined;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
}) {
  const { id, projectId } = source;
  const reference = registeredFile(source);
  const original = useLocalOriginal(
    request,
    projectId,
    reference ? id : undefined,
  );

  // This screen loads after its source, so take the focus the plain heading had.
  useEffect(() => {
    if (document.activeElement === document.body) headingRef?.current?.focus();
  }, [headingRef]);

  const project = projectPath(projectId);
  const path = `${project}/audio/${id}`;
  const transcriptPath = `${path}/transcript`;
  const player = useRef<HTMLAudioElement>(null);
  const savedPlayback = useRef<((range: AudioRange) => void) | null>(null);
  const [playbackReady, setPlaybackReady] = useState(false);
  const filePicker = useRef<HTMLInputElement>(null);
  const audioDraftKey = `audio-selection:${source.id}:${source.version}`;
  const [selectionIntent, setSelectionIntent] = useExpiryField(
    audioDraftKey + ":intent",
    () => crypto.randomUUID(),
    canWrite,
    undefined,
    true,
  );
  const key = useRef(selectionIntent);
  function changeIntent() {
    key.current = crypto.randomUUID();
    setSelectionIntent(key.current);
  }
  const topicsList = useId();
  const wordAnchor = useRef<TranscriptSelectionBoundary | undefined>(undefined);
  const [logged, setLogged] = useState<{
    range: Selection | undefined;
    topics: string;
  }>();
  const [rangeDraft, setRangeDraft] = useExpiryField<
    | {
        range: Selection;
        trackId?: string;
        contentSha256?: string;
      }
    | undefined
  >(audioDraftKey + ":range", undefined, canWrite, (draft) =>
    draft?.range === logged?.range ? undefined : "Audio selection bounds",
  );
  const [name, setName] = useExpiryField(
    audioDraftKey + ":name",
    "",
    canWrite,
    "Audio selection name",
  );
  const [topics, setTopics] = useExpiryField(
    audioDraftKey + ":topics",
    "",
    canWrite,
    (value) =>
      value === logged?.topics ? undefined : "Audio selection Topics",
  );
  const [speaker, setSpeaker] = useExpiryField(
    audioDraftKey + ":speaker",
    "",
    canWrite,
    "Audio selection speaker",
  );
  const [notes, setNotes] = useExpiryField(
    audioDraftKey + ":notes",
    "",
    canWrite,
    "Audio selection note",
  );
  const [openedRange, setOpenedRange] = useState<AudioRange>();
  const handledOpen = useRef<string | undefined>(undefined);
  const [openError, setOpenError] = useState("");
  const [seekTarget, setSeekTarget] = useState<{
    intentId: string;
    ms: number;
  }>();
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [transcriptRefresh, setTranscriptRefresh] = useState(0);
  const [sourceRetry, setSourceRetry] = useState(0);
  const [relinkError, setRelinkError] = useState("");
  const [originalPlaybackFallback, setOriginalPlaybackFallback] =
    useState(false);
  const [relinking, setRelinking] = useState(false);
  const [busy, setBusy] = useState<"save">();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const write = useResearchMutation();
  const relinkRequest = useResearchMutation();
  const loadManifest = useCallback(
    (signal: AbortSignal) =>
      readResearch(request, path, AudioAssetManifestSchema, { signal }),
    [request, path],
  );
  const { data: manifest, error: manifestError } = useResearchRead(
    loadManifest,
    true,
    sourceRetry,
  );
  // Sounds saved before fine detail was kept, or a failed read, fall back to
  // the manifest's own peaks.
  const loadPeaks = useCallback(
    async (signal: AbortSignal) => {
      const { detail } = await readResearch(
        request,
        path + "/waveform",
        AudioWaveformSchema,
        { signal },
      );
      return detail === null ? null : decodeAudioWaveformDetail(detail);
    },
    [request, path],
  );
  const { data: detailPeaks } = useResearchRead(loadPeaks, Boolean(manifest));
  useEffect(() => {
    if (
      !manifest ||
      !openSelection ||
      handledOpen.current === openSelection.intentId
    )
      return;
    handledOpen.current = openSelection.intentId;
    if (!matchesAudioTarget(openSelection, source, manifest.durationMs)) {
      setOpenedRange(undefined);
      setSeekTarget(undefined);
      setOpenError(
        "The saved audio range is outside the known sound duration or has changed.",
      );
      return;
    }
    setOpenError("");
    if (canWrite) changeIntent();
    setOpenedRange({
      startMs: openSelection.startMs,
      endMs: openSelection.endMs,
    });
    setSeekTarget({
      intentId: openSelection.intentId,
      ms: openSelection.startMs,
    });
  }, [manifest, openSelection, source, canWrite]);
  const readTranscript = useCallback(
    async (signal: AbortSignal) => {
      const { transcript } = await readResearch(
        request,
        transcriptPath,
        transcriptResponse,
        { signal },
      );
      return transcript
        ? {
            ...(await normalizeGeneratedTranscript({
              videoId: id,
              language: transcript.language,
              model: transcript.model,
              provider: "whisper.cpp",
              segments: transcript.segments,
            })),
            keywordDigest: await keywordTranscriptDigest(transcript.segments),
          }
        : null;
    },
    [id, request, transcriptPath],
  );
  const transcript = useResearchRead(
    readTranscript,
    Boolean(manifest),
    transcriptRefresh + refreshFromProject,
  );
  const readStatus = useCallback(
    (signal: AbortSignal) =>
      readResearch(
        request,
        transcriptPath + "/status",
        AudioTranscriptStatusSchema,
        { signal },
      ),
    [request, transcriptPath],
  );
  const job = useResearchRead(
    readStatus,
    Boolean(manifest && transcriptController && !transcript.data),
    transcriptRefresh +
      refreshFromProject +
      (transcriptController?.revision ?? 0),
    pendingPoll,
  );
  const startTranscript = transcriptController?.start;
  const jobTarget = useMemo(
    () =>
      manifest
        ? {
            sourceId: id,
            manifest,
            registered: Boolean(reference),
            originalAvailable: original.status === "available",
            file,
          }
        : undefined,
    [manifest, id, reference, original.status, file],
  );
  useEffect(() => {
    if (job.data?.state === "ready" && !transcript.data)
      setTranscriptRefresh((value) => value + 1);
  }, [job.data?.state, transcript.data]);
  useEffect(() => {
    if (
      canWrite &&
      !transcript.data &&
      jobTarget &&
      job.data?.state === "pending" &&
      !job.data.active
    )
      startTranscript?.(jobTarget);
  }, [
    canWrite,
    transcript.data,
    jobTarget,
    job.data,
    startTranscript,
    transcriptController?.revision,
  ]);
  function retryTranscript() {
    if (
      canWrite &&
      jobTarget &&
      (job.data?.state === "unavailable" || transcriptController?.errorFor(id))
    )
      startTranscript?.(jobTarget, true);
    setTranscriptRefresh((value) => value + 1);
  }
  const [keywordNotice, setKeywordNotice] = useState("");
  const audioHit =
    keywordTarget?.kind === "audio_keyword" &&
    transcript.data &&
    manifest &&
    keywordTarget.transcriptSha256 === transcript.data.keywordDigest &&
    keywordTarget.seekMs < manifest.durationMs
      ? keywordTarget
      : undefined;
  const keywordSegment =
    audioHit &&
    transcript.data &&
    keywordTimedSegment(transcript.data.segments, audioHit);
  useEffect(() => {
    if (
      keywordTarget?.kind === "audio_keyword" &&
      (transcript.loaded || transcript.error)
    )
      setKeywordNotice(
        audioHit && keywordSegment
          ? "Opened first keyword hit."
          : staleKeywordNotice,
      );
  }, [
    keywordTarget,
    transcript.loaded,
    transcript.error,
    audioHit,
    keywordSegment,
  ]);
  const loadSelections = useCallback(
    (signal: AbortSignal) =>
      readAudioSelections(request, projectId, id, page, signal),
    [id, page, projectId, request],
  );
  const selections = useResearchRead(
    loadSelections,
    true,
    refresh + refreshFromProject,
    true,
  );
  const { memberName } = useMemberNames(
    request,
    projectId,
    true,
    refreshFromProject,
  );
  const loadTopics = useCallback(
    (signal: AbortSignal) =>
      readResearch(request, `${project}/clip-tags`, z.array(z.string()), {
        signal,
      }),
    [project, request],
  );
  const { data: existingTopics } = useResearchRead(
    loadTopics,
    canWrite,
    refresh,
  );

  function editRange(next: Selection, preserveProvenance = false) {
    setOpenedRange(undefined);
    if (canWrite) changeIntent();
    const track = transcript.data?.track;
    setRangeDraft({
      range: next,
      ...(preserveProvenance && next.excerpt
        ? {
            ...(rangeDraft?.trackId ? { trackId: rangeDraft.trackId } : {}),
            ...(rangeDraft?.contentSha256
              ? { contentSha256: rangeDraft.contentSha256 }
              : {}),
          }
        : next.excerpt && track
          ? { trackId: track.id, contentSha256: track.contentSha256 }
          : {}),
    });
  }
  function editBounds(next: AudioRange) {
    editRange({ ...range, ...next }, true);
  }
  const range: Selection | undefined = openedRange ?? rangeDraft?.range;
  const selectionUnverified = Boolean(
    range?.excerpt &&
    (!transcript.data ||
      rangeDraft?.trackId !== transcript.data.track.id ||
      rangeDraft?.contentSha256 !== transcript.data.track.contentSha256),
  );
  const selection = range
    ? selectionUnverified
      ? { startMs: range.startMs, endMs: range.endMs }
      : range
    : { startMs: 0, endMs: manifest?.durationMs ?? 0 };
  // Keep the original transcript bounds separate from editable export bounds.
  // Temporary invalid inputs must not destroy provenance when padding is restored.
  const excerpt = selection.excerpt;
  const selectionText =
    excerpt &&
    selection.startMs <= excerpt.startMs &&
    selection.endMs >= excerpt.endMs
      ? excerpt.text
      : undefined;
  async function relink(selected: File) {
    if (manifest?.origin.kind !== "file" || relinkRequest.current) return;
    const controller = new AbortController();
    relinkRequest.current = controller;
    setRelinkError("");
    setRelinking(true);
    try {
      if ((await originalChecksum(selected)) !== manifest.origin.originalSha256)
        throw new Error("This file does not match the original recording.");
      if (!controller.signal.aborted) onRelinked(selected);
    } catch (caught) {
      if (!controller.signal.aborted)
        setRelinkError(
          researchError(caught, "The original could not be relinked."),
        );
    } finally {
      relinkRequest.current = null;
      if (!controller.signal.aborted) setRelinking(false);
    }
  }

  async function mutate(
    action: "save",
    work: (signal: AbortSignal) => Promise<void>,
  ) {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(action);
    setError("");
    setMessage("");
    try {
      await work(controller.signal);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "Check the selection and try again."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(undefined);
    }
  }

  function seek(ms: number) {
    setSeekTarget({ intentId: crypto.randomUUID(), ms });
  }
  function mark(bound: AudioBound) {
    const audio = player.current;
    if (!manifest || !audio || audio.readyState === 0) return;
    const now = Math.min(
      manifest.durationMs,
      Math.round(audio.currentTime * 1000),
    );
    // Out before In would be no selection; In after Out starts a new one.
    if (bound === "endMs" && now <= selection.startMs) return;
    if (bound === "startMs" && now >= selection.endMs) {
      if (now < manifest.durationMs)
        editBounds({
          startMs: now,
          endMs: Math.min(manifest.durationMs, now + 5000),
        });
      return;
    }
    editBounds({
      startMs: selection.startMs,
      endMs: selection.endMs,
      [bound]: now,
    });
  }
  function selectWords(
    anchor: TranscriptSelectionBoundary,
    focus: TranscriptSelectionBoundary,
  ) {
    if (!transcript.data || !manifest) return;
    const passage = deriveTranscriptSelection({
      transcript: transcript.data,
      anchor,
      focus,
      sourceDurationMs: manifest.durationMs,
    });
    editRange({
      startMs: passage.exportStartMs,
      endMs: passage.exportEndMs,
      excerpt: {
        startMs: passage.transcriptStartMs,
        endMs: passage.transcriptEndMs,
        text: passage.text,
      },
    });
    seek(passage.exportStartMs);
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!canWrite || selectionUnverified || missingOriginal) return;
    void mutate("save", async (signal) => {
      const result = CreateItemRequestSchema.safeParse({
        kind: "audio",
        sourceId: id,
        idempotencyKey: key.current,
        content: {
          title: name.trim(),
          startMs: selection.startMs,
          endMs: selection.endMs,
          text: selectionText,
          speaker: speaker.trim() || undefined,
        },
        notes,
        topics: topics
          .split(",")
          .map((topic) => topic.trim())
          .filter(Boolean),
      });
      if (
        !manifest ||
        !result.success ||
        result.data.kind !== "audio" ||
        selection.endMs > manifest.durationMs
      )
        throw new Error(
          "Enter a name, valid in and out points, and Topics of up to 80 characters.",
        );
      const receipt = verifyItem(
        await readResearch(request, `${project}/items`, LibraryItemSchema, {
          ...jsonWrite("POST", result.data),
          signal,
        }),
        projectId,
        id,
      );
      if (signal.aborted) return;
      if (
        receipt.kind !== "audio" ||
        receipt.content.startMs !== result.data.content.startMs ||
        receipt.content.endMs !== result.data.content.endMs ||
        receipt.content.title !== result.data.content.title ||
        receipt.content.speaker !== result.data.content.speaker ||
        receipt.content.text !== result.data.content.text ||
        receipt.content.role !== undefined ||
        receipt.notes !== result.data.notes ||
        normalizedAudioTopics(receipt.topics) !==
          normalizedAudioTopics(result.data.topics)
      )
        throw new Error(
          "The saved audio selection did not match this request. Try again.",
        );
      changeIntent();
      setLogged({ range: rangeDraft?.range, topics });
      // Clear only what was logged: the next clip may already be typed.
      setName((now) => (now === name ? "" : now));
      setSpeaker((now) => (now === speaker ? "" : now));
      setNotes((now) => (now === notes ? "" : now));
      setPage(0);
      setRefresh((value) => value + 1);
      setMessage("Audio selection saved.");
      onLogged();
    });
  }

  const validRange = validAudioRange(selection, manifest?.durationMs ?? 0);
  const formRef = useRef<HTMLFormElement>(null);
  const [selectionActionTarget, setSelectionActionTarget] =
    useState<HTMLSpanElement | null>(null);
  // This Mac is still looking at the file. Say nothing is wrong until it is.
  const checkingOriginal = Boolean(
    reference && original.path && original.status === undefined,
  );
  const missingOriginal = Boolean(
    manifest?.origin.kind === "file" &&
    (originalPlaybackFallback ||
      !(reference
        ? original.status === "available" || checkingOriginal
        : file)),
  );
  const held =
    canWrite && jobTarget && !checkingOriginal
      ? transcriptController?.holdFor(jobTarget)
      : undefined;
  const hold =
    held === "elsewhere" && manifest?.origin.kind === "file"
      ? reference
        ? "original"
        : "file"
      : // A Viewer's app never starts one, so only a running claim means writing.
        !canWrite && job.data?.state === "pending" && !job.data.active
        ? "waiting"
        : held;
  const findOriginal = () =>
    reference ? void original.relink() : filePicker.current?.click();
  const canFindOriginal = canWrite && (!reference || Boolean(original.path));
  const canRelink =
    manifest?.origin.kind === "file" && canFindOriginal && !missingOriginal;
  const [hiding, setHiding] = useState(false);
  const hideRequest = useResearchMutation();
  async function hide() {
    if (!onHide || hideRequest.current) return;
    const controller = new AbortController();
    hideRequest.current = controller;
    setHiding(true);
    setError("");
    try {
      await onHide(controller.signal);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "Could not hide the source."));
    } finally {
      hideRequest.current = null;
      if (!controller.signal.aborted) setHiding(false);
    }
  }
  const keywords = useProjectKeywords(
    request,
    projectId,
    Boolean(transcript.data),
    refreshFromProject,
  );
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const keywordHits = useMemo(
    () =>
      audioKeywordHits(
        transcript.data ?? undefined,
        keywordPhrasesFor(keywords, transcript.data?.track.language),
      ),
    [transcript.data, keywords],
  );
  const matches = useMemo(
    () => searchTranscriptOccurrences(transcript.data ?? undefined, query),
    [transcript.data, query],
  );
  const highlights = useMemo(
    () => (query.trim() ? matches : keywordHits.flatMap((hit) => hit.matches)),
    [matches, keywordHits, query],
  );
  const selectedTokenIds = useMemo(() => {
    if (!transcript.data || !selectionText || !excerpt) return undefined;
    const ids = new Set(
      transcript.data.segments
        .filter(
          (segment) =>
            segment.startMs >= excerpt.startMs &&
            segment.endMs <= excerpt.endMs,
        )
        .map((segment) => segment.id),
    );
    return new Set(
      transcript.data.tokens
        .filter((token) => ids.has(token.segmentId))
        .map((token) => token.id),
    );
  }, [transcript.data, selectionText, excerpt]);
  const latest = useRef({ seek, selectWords });
  latest.current = { seek, selectWords };
  const transcriptHandlers = useMemo(() => {
    const select = (
      anchor: TranscriptSelectionBoundary,
      focus: TranscriptSelectionBoundary,
    ) => latest.current.selectWords(anchor, focus);
    return {
      onSelect: select,
      onSeek: (ms: number) => latest.current.seek(ms),
      onFollowSuspended: () => {},
      onWordSelect: (word: TranscriptSelectionBoundary, extend: boolean) => {
        const cue = { segmentId: word.segmentId };
        if (!extend || !wordAnchor.current) wordAnchor.current = cue;
        select(wordAnchor.current, cue);
      },
    };
  }, []);
  const activeMatch = matches[matchIndex % Math.max(1, matches.length)];
  function find(value: string) {
    setQuery(value);
    setMatchIndex(0);
  }
  function navigateMatch(step: number) {
    setMatchIndex(
      (current) =>
        (current + step + matches.length) % Math.max(1, matches.length),
    );
  }
  return (
    <section
      className="audio-workspace"
      aria-label="Audio workspace"
      tabIndex={0}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.repeat ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          (event.target instanceof window.HTMLElement &&
            event.target.closest(
              "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=menu],[role=dialog],[role=alertdialog]",
            ))
        )
          return;
        const key = event.key.toLowerCase();
        if (!missingOriginal && (key === "i" || key === "o")) {
          event.preventDefault();
          mark(key === "i" ? "startMs" : "endMs");
        }
        if (
          key === "c" &&
          canWrite &&
          !missingOriginal &&
          validRange &&
          !selectionUnverified &&
          !busy
        ) {
          event.preventDefault();
          formRef.current?.requestSubmit();
        }
      }}
    >
      {keywordNotice && <p role="status">{keywordNotice}</p>}
      <header className="audio-screen-heading">
        {onBack && (
          <>
            <button type="button" onClick={onBack}>
              ← Sources
            </button>
            <span aria-hidden="true">/</span>
          </>
        )}
        <h2 ref={headingRef} tabIndex={-1}>
          {sourceTitle(source)}
        </h2>
        <span className="audio-heading-kind">
          Audio
          {manifest
            ? ` · ${clockTenths(manifest.durationMs).split(".")[0]}`
            : ""}
        </span>
        {(canRelink || onHide) && (
          <SoundMenu
            actions={[
              ...(canRelink
                ? [
                    {
                      label: "Relink the original file…",
                      busy: relinking || original.pending,
                      run: findOriginal,
                    },
                  ]
                : []),
              ...(onHide
                ? [{ label: "Hide this source", busy: hiding, run: hide }]
                : []),
            ]}
          />
        )}
      </header>
      {missingOriginal && manifest && (
        <div className="audio-missing-original" role="status">
          <span>
            {canFindOriginal
              ? "The original file has moved."
              : "The original file isn’t on this computer."}{" "}
            You can still listen to{" "}
            {manifest.playbackDurationMs === 15000
              ? "the first 15 seconds"
              : `the first ${soundTime(manifest.playbackDurationMs)}`}{" "}
            here.{" "}
            {canFindOriginal
              ? "Find the file to hear the rest and log clips."
              : "The rest plays where the file is kept."}
          </span>
          {canFindOriginal && (
            <button
              type="button"
              className="audio-find"
              disabled={relinking || original.pending}
              onClick={findOriginal}
            >
              Find the file…
            </button>
          )}
        </div>
      )}
      <div className="audio-transcript-pane">
        {transcript.data ? (
          <>
            <div className="audio-transcript-search">
              <input
                aria-label="Search transcript"
                placeholder="Search transcript"
                value={query}
                onChange={(event) => find(event.target.value)}
              />
              <button
                type="button"
                aria-label="Previous match"
                disabled={!matches.length}
                onClick={() => navigateMatch(-1)}
              >
                ‹
              </button>
              <button
                type="button"
                aria-label="Next match"
                disabled={!matches.length}
                onClick={() => navigateMatch(1)}
              >
                ›
              </button>
              {query.trim() && (
                <span role="status">
                  {matches.length
                    ? `${(matchIndex % matches.length) + 1} / ${matches.length}`
                    : "No matches"}
                </span>
              )}
            </div>
            <div className="audio-keywords" aria-label="Keywords">
              <span className="audio-section-label">Keywords</span>
              {keywordHits
                .filter((hit) => hit.matches.length)
                .toSorted((a, b) => b.matches.length - a.matches.length)
                .map((hit) => (
                  <button
                    type="button"
                    key={hit.label}
                    onClick={() => find(hit.label)}
                    aria-pressed={query === hit.label}
                  >
                    {hit.label} <span>{hit.matches.length}</span>
                  </button>
                ))}
              {keywordHits.some((hit) => !hit.matches.length) && (
                <span>
                  +{keywordHits.filter((hit) => !hit.matches.length).length} no
                  hits
                </span>
              )}
            </div>
            <section aria-label="Speech transcript" className="audio-speech">
              <SpeechTranscript
                segments={transcript.data.segments}
                tokens={transcript.data.tokens}
                keywordReveal={
                  keywordSegment && audioHit
                    ? {
                        intentId: audioHit.intentId,
                        segmentId: keywordSegment.id,
                      }
                    : undefined
                }
                follow={false}
                wrapCues
                searchMatches={highlights}
                {...(!missingOriginal && selectedTokenIds
                  ? { selectedTokenIds }
                  : {})}
                {...(activeMatch
                  ? { activeSearchMatchId: activeMatch.id }
                  : {})}
                {...transcriptHandlers}
              />
            </section>
          </>
        ) : (
          <AudioTranscriptStatus
            error={
              transcript.error ||
              job.error ||
              (job.data?.state === "pending" && !job.data.active
                ? transcriptController?.errorFor(id)
                : undefined)
            }
            status={
              job.data?.state === "unavailable" &&
              transcriptController?.working(id)
                ? { ...job.data, state: "pending" }
                : job.data
            }
            hold={hold}
            canWrite={canWrite}
            onRetry={retryTranscript}
          />
        )}
      </div>
      <div className="audio-right-pane">
        {!manifest &&
          (manifestError ? (
            <p role="alert">
              {manifestError}{" "}
              <button
                type="button"
                onClick={() => setSourceRetry((value) => value + 1)}
              >
                Try again
              </button>
            </p>
          ) : (
            <p role="status">Loading waveform…</p>
          ))}
        {manifest && (
          <>
            <div className="audio-transport-pane">
              <AudioPlayer
                request={request}
                path={path}
                manifest={manifest}
                peaks={detailPeaks ?? undefined}
                player={player}
                file={file}
                originalUrl={original.url}
                onOriginalError={original.refresh}
                originalChecks={original.checks}
                hideOriginalNotice
                onOriginalFallback={setOriginalPlaybackFallback}
                range={validRange ? selection : undefined}
                onRange={editBounds}
                Waveform={SoundWaveform}
                seekTarget={seekTarget}
                keywordSeek={keywordSegment ? audioHit : undefined}
                onMark={mark}
                missingOriginal={missingOriginal}
                savedPlaybackRef={savedPlayback}
                onPlaybackReady={setPlaybackReady}
                selectionActionTarget={
                  canWrite ? selectionActionTarget : undefined
                }
              />
              {manifest.origin.kind === "file" && (
                <>
                  {canWrite && !reference && (
                    <input
                      hidden
                      ref={filePicker}
                      type="file"
                      accept={acceptAudio}
                      onChange={(event) => {
                        const selected = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (selected) void relink(selected);
                      }}
                    />
                  )}
                  {(relinking || original.pending) && (
                    <p role="status">Verifying original…</p>
                  )}
                  {(relinkError || original.error) && (
                    <p role="alert">{relinkError || original.error}</p>
                  )}
                </>
              )}
            </div>
            {canWrite && missingOriginal && (
              <section className="audio-find-first">
                <h3>New clip</h3>
                <p>
                  Find the file first, so the clip is cut from the full-quality
                  sound.
                </p>
              </section>
            )}
            {canWrite && !missingOriginal && (
              <form ref={formRef} className="audio-form" onSubmit={save}>
                <div className="audio-form-heading">
                  <h3>New clip</h3>
                  <span>
                    {validRange
                      ? soundLength(selection.endMs - selection.startMs)
                      : "—"}
                  </span>
                </div>
                <div className="audio-bounds">
                  {(["startMs", "endMs"] as const).map((bound, index) => (
                    <div key={bound}>
                      <label htmlFor={topicsList + bound}>
                        {index ? "Out" : "In"}
                      </label>
                      <div className="audio-nudge">
                        <button
                          type="button"
                          aria-label={
                            (index ? "Out" : "In") + " a little earlier"
                          }
                          onClick={() =>
                            editBounds(
                              moveAudioBound(
                                selection,
                                bound,
                                selection[bound] - 100,
                                manifest.durationMs,
                              ),
                            )
                          }
                        >
                          ‹
                        </button>
                        <SoundTimeInput
                          id={topicsList + bound}
                          value={selection[bound]}
                          onChange={(ms) =>
                            editBounds({
                              startMs: selection.startMs,
                              endMs: selection.endMs,
                              [bound]: ms,
                            })
                          }
                        />
                        <button
                          type="button"
                          aria-label={
                            (index ? "Out" : "In") + " a little later"
                          }
                          onClick={() =>
                            editBounds(
                              moveAudioBound(
                                selection,
                                bound,
                                selection[bound] + 100,
                                manifest.durationMs,
                              ),
                            )
                          }
                        >
                          ›
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <label>
                  Name
                  <input
                    required
                    name="clip-name"
                    placeholder="What’s in this part?"
                    maxLength={500}
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      changeIntent();
                    }}
                  />
                </label>
                <div className="audio-form-metadata">
                  <label>
                    Speaker
                    <input
                      name="speaker"
                      value={speaker}
                      placeholder="Optional"
                      maxLength={300}
                      onChange={(event) => {
                        setSpeaker(event.target.value);
                        changeIntent();
                      }}
                    />
                  </label>
                  <label>
                    Topics
                    <input
                      value={topics}
                      placeholder="Separate with commas"
                      list={topicsList}
                      onChange={(event) => {
                        setTopics(event.target.value);
                        changeIntent();
                      }}
                    />
                    <datalist id={topicsList}>
                      {existingTopics?.map((topic) => (
                        <option key={topic} value={topic} />
                      ))}
                    </datalist>
                  </label>
                </div>
                <label>
                  Note
                  <textarea
                    rows={1}
                    name="note"
                    value={notes}
                    placeholder="Optional"
                    maxLength={20000}
                    onChange={(event) => {
                      setNotes(event.target.value);
                      changeIntent();
                    }}
                  />
                </label>
                {selectionText && (
                  <blockquote className="audio-excerpt-accessible">
                    {selectionText}
                  </blockquote>
                )}
                {selectionUnverified && (
                  <p role="status">
                    The previous transcript selection has not been verified.
                    Select it again, or{" "}
                    <button
                      type="button"
                      onClick={() =>
                        editRange({
                          startMs: selection.startMs,
                          endMs: selection.endMs,
                        })
                      }
                    >
                      use time bounds only
                    </button>
                    .
                  </p>
                )}
                <div className="audio-form-actions">
                  <span ref={setSelectionActionTarget} />
                  <button
                    type="submit"
                    disabled={
                      Boolean(busy) || !validRange || selectionUnverified
                    }
                    aria-description={
                      busy
                        ? "Wait for the current operation to finish."
                        : !validRange
                          ? "Enter a valid start and end time."
                          : selectionUnverified
                            ? "Select the transcript range again or use time bounds only."
                            : undefined
                    }
                  >
                    {busy === "save" ? "Saving…" : "Log clip · C"}
                  </button>
                </div>
              </form>
            )}
          </>
        )}
        {openError && <p role="alert">{openError}</p>}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        <section className="audio-logged" aria-label="Saved audio selections">
          <h3>
            Logged from this sound
            {page === 0 && selections.data
              ? ` · ${selections.data.length}${selections.data.length === itemPageSize ? "+" : ""}`
              : ""}
          </h3>
          {selections.error && (
            <p role="alert">
              {selections.error}{" "}
              <button type="button" onClick={() => setRefresh(refresh + 1)}>
                Try again
              </button>
            </p>
          )}
          {Boolean(selections.data?.length) && (
            <ul className="audio-selections">
              {selections.data?.map(
                (item) =>
                  item.kind === "audio" && (
                    <li key={item.id}>
                      <button
                        type="button"
                        title={savedDetails(item).join("\n") || undefined}
                        aria-description={recordAuthorDescription(
                          item.createdBy,
                          userId,
                          memberName,
                        )}
                        onClick={() => {
                          editRange({
                            startMs: item.content.startMs,
                            endMs: item.content.endMs,
                            // Saved records have export bounds only. Conservatively
                            // retain their text only while those bounds are covered.
                            excerpt: item.content.text
                              ? {
                                  startMs: item.content.startMs,
                                  endMs: item.content.endMs,
                                  text: item.content.text,
                                }
                              : undefined,
                          });
                          seek(item.content.startMs);
                        }}
                      >
                        {item.content.title ?? "Audio selection"}
                      </button>
                      <div className="audio-saved-line">
                        <span className="audio-saved-author">
                          {item.createdBy === userId
                            ? "You"
                            : memberName(item.createdBy)}
                          {" · "}
                          {item.createdAt && (
                            <time dateTime={item.createdAt}>
                              {new Date(item.createdAt).toLocaleDateString(
                                "en-GB",
                                { day: "numeric", month: "short" },
                              )}
                            </time>
                          )}
                        </span>
                        <span className="audio-saved-range">
                          {clockTenths(item.content.startMs)} –{" "}
                          {clockTenths(item.content.endMs)}
                        </span>
                        {!missingOriginal && manifest && (
                          <button
                            type="button"
                            className="audio-saved-play"
                            aria-label={`Play ${item.content.title ?? "audio selection"}`}
                            disabled={
                              !playbackReady ||
                              !validAudioRange(
                                item.content,
                                manifest.durationMs,
                              )
                            }
                            onClick={() =>
                              savedPlayback.current?.(item.content)
                            }
                          >
                            <PlayIcon size={11} />
                          </button>
                        )}
                      </div>
                      {/* The card is the approved two lines; the Library
                          shows the rest, and it is read out and on hover here. */}
                      {savedDetails(item).map((detail, index) => (
                        <p key={index} className="audio-saved-detail">
                          {detail}
                        </p>
                      ))}
                    </li>
                  ),
              )}
            </ul>
          )}
          {(page > 0 || selections.data?.length === itemPageSize) && (
            <div className="research-pagination">
              <button
                type="button"
                disabled={page === 0}
                aria-description={offReason([
                  page === 0,
                  "Already on the first page.",
                ])}
                onClick={() => setPage(page - 1)}
              >
                Previous
              </button>
              <span>Page {page + 1}</span>
              <button
                type="button"
                disabled={
                  selections.data?.length !== itemPageSize || page >= 3333
                }
                aria-description={offReason([
                  selections.data?.length !== itemPageSize || page >= 3333,
                  "Already on the last page.",
                ])}
                onClick={() => setPage(page + 1)}
              >
                Next
              </button>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
