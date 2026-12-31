import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { z } from "zod";
import {
  CreateItemRequestSchema,
  LibraryItemSchema,
  LocalVideoTranscriptSchema,
  type LibrarySource,
} from "@research-video/contracts";
import {
  deriveTranscriptSelection,
  normalizeGeneratedTranscript,
  type TranscriptSelectionBoundary,
} from "@research-video/transcript";
import { audioTime } from "./audio-range.ts";
import {
  LocalOriginalStatus,
  LocalVideoPlayer,
  localFilePath,
  originalHelp,
  registeredFile,
  useLocalOriginal,
} from "./local-file-player.tsx";
import {
  researchError,
  ResearchImage,
  sourceTitle,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import {
  jsonWrite,
  listAllItems,
  projectPath,
  readResearch,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";
import { seekLocalSource } from "./local-file-player-values.ts";
import {
  savedRangeOutside,
  keywordTranscriptDigest,
  keywordTimedSegment,
  staleKeywordNotice,
  type RetainedKeywordTarget,
  type LocalClipTarget,
} from "./source-route.ts";
import {
  useMemberNames,
  recordAuthorDescription,
} from "./video-rail-records.ts";
import { VirtualTranscript } from "./virtual-transcript.tsx";

const TranscriptResponse = z.object({
  transcript: LocalVideoTranscriptSchema.nullable(),
});

export function LocalFilesWorkspace({
  source,
  openClip,
  keywordTarget,
  request,
  canWrite,
  userId,
  refreshFromProject = 0,
  onLogged,
}: {
  source: LibrarySource;
  /** The Library clip this source was opened from. */
  openClip?: LocalClipTarget | undefined;
  keywordTarget?: RetainedKeywordTarget | undefined;
  request: ResearchRequest;
  canWrite: boolean;
  userId?: string | undefined;
  refreshFromProject?: number;
  onLogged(): void;
}) {
  const { id, projectId, kind, details } = source;
  const identity = registeredFile(source);
  const path = localFilePath(projectId, id);
  const original = useLocalOriginal(request, projectId, id);
  const durationMs = "durationMs" in details ? (details.durationMs ?? 0) : 0;
  return (
    <section className="research-detail" aria-label="File by reference">
      {identity && (
        <p className="muted">
          {identity.format.toUpperCase()}
          {"width" in details && details.width && details.height
            ? ` · ${details.width} × ${details.height}`
            : ""}
          {durationMs > 0 ? ` · ${audioTime(durationMs)}` : ""}
        </p>
      )}
      <ResearchImage
        request={request}
        path={path + "/thumbnail"}
        alt={sourceTitle(source)}
      />
      <LocalOriginalStatus original={original} canWrite={canWrite} />
      {kind === "local_video" && (
        <LocalVideoWorkspace
          request={request}
          path={path}
          source={source}
          openClip={openClip}
          keywordTarget={keywordTarget}
          durationMs={durationMs}
          originalUrl={original.url}
          pastPreviewHelp={originalHelp(original, canWrite)}
          onOriginalError={original.refresh}
          originalChecks={original.checks}
          canWrite={canWrite}
          userId={userId}
          refreshFromProject={refreshFromProject}
          onLogged={onLogged}
        />
      )}
    </section>
  );
}

function LocalVideoWorkspace({
  request,
  path,
  source,
  openClip,
  keywordTarget,
  durationMs,
  originalUrl,
  pastPreviewHelp,
  onOriginalError,
  originalChecks,
  canWrite,
  userId,
  refreshFromProject = 0,
  onLogged,
}: {
  onOriginalError: () => void;
  originalChecks: number;
  request: ResearchRequest;
  path: string;
  source: LibrarySource;
  openClip: LocalClipTarget | undefined;
  keywordTarget: RetainedKeywordTarget | undefined;
  durationMs: number;
  originalUrl: string | undefined;
  pastPreviewHelp: string;
  canWrite: boolean;
  userId?: string | undefined;
  refreshFromProject?: number;
  onLogged(): void;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const anchor = useRef<TranscriptSelectionBoundary>(undefined);
  const clipKey = `local-clip:${source.id}:${source.version}`;
  const [intent, setIntent] = useExpiryField(
    clipKey + ":intent",
    () => crypto.randomUUID(),
    canWrite,
    undefined,
    true,
  );
  const idempotencyKey = useRef(intent);
  const write = useResearchMutation();
  const [transcriptRefresh, setTranscriptRefresh] = useState(0);
  const [clipRefresh, setClipRefresh] = useState(0);
  const [busy, setBusy] = useState<"save" | "speech">();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [savedBounds, setSavedBounds] = useState<{
    start: string;
    end: string;
  }>();
  const [start, setStart] = useExpiryField(
    clipKey + ":start",
    "0",
    canWrite,
    (value) => (value === savedBounds?.start ? undefined : "Local clip bounds"),
  );
  const [end, setEnd] = useExpiryField(
    clipKey + ":end",
    String(durationMs / 1000),
    canWrite,
    (value) => (value === savedBounds?.end ? undefined : "Local clip bounds"),
  );
  const [title, setTitle] = useExpiryField(
    clipKey + ":title",
    "",
    canWrite,
    "Local clip title",
  );
  const [topics, setTopics] = useExpiryField(
    clipKey + ":topics",
    "",
    canWrite,
    "Local clip Topics",
  );
  const [notes, setNotes] = useExpiryField(
    clipKey + ":notes",
    "",
    canWrite,
    "Local clip note",
  );
  const [selectedDraft, setSelectedDraft] = useExpiryField<
    | {
        trackId: string;
        contentSha256: string;
        excerpt: { startMs: number; endMs: number; text: string };
      }
    | undefined
  >(clipKey + ":selection", undefined, canWrite, "Local transcript selection");
  const [range, setRange] = useState<{
    sourcePath: string;
    id: string;
    startMs: number;
    endMs: number;
  }>();
  const [openNotice, setOpenNotice] = useState("");
  // Where a saved clip opens, and the video element that has gone there: the
  // original can replace the shared preview a moment later.
  const openAt = useRef<number>(undefined);
  const openedIn = useRef<HTMLVideoElement>(null);
  const openedClip = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!openClip || openedClip.current === openClip.intentId) return;
    openedClip.current = openClip.intentId;
    const { clipId, startMs, endMs } = openClip;
    if (startMs < 0 || endMs <= startMs || endMs > durationMs) {
      setOpenNotice(savedRangeOutside);
      return;
    }
    setRange({ sourcePath: path, id: clipId, startMs, endMs });
    setSavedBounds({
      start: String(startMs / 1000),
      end: String(endMs / 1000),
    });
    setStart(String(startMs / 1000));
    setEnd(String(endMs / 1000));
    setOpenNotice("Opened at the saved clip range.");
    openAt.current = startMs;
    openedIn.current = null;
    showOpenClip();
  }, [openClip, durationMs, path]);
  const transcriptPath = path + "/transcript";
  const loadTranscript = useCallback(
    async (signal: AbortSignal) => {
      const { transcript: value } = await readResearch(
        request,
        transcriptPath,
        TranscriptResponse,
        { signal },
      );
      return value
        ? {
            ...(await normalizeGeneratedTranscript({
              videoId: source.id,
              language: value.language,
              model: value.model,
              provider: "whisper.cpp",
              segments: value.segments,
            })),
            keywordDigest: await keywordTranscriptDigest(value.segments),
          }
        : null;
    },
    [request, source.id, transcriptPath],
  );
  const stored = useResearchRead<Awaited<ReturnType<typeof loadTranscript>>>(
    loadTranscript,
    true,
    transcriptRefresh,
  );
  const transcript = stored.data;
  const videoHit =
    keywordTarget?.kind === "local_video_keyword" &&
    transcript &&
    transcript.keywordDigest === keywordTarget.transcriptSha256 &&
    keywordTarget.seekMs < durationMs
      ? keywordTarget
      : undefined;
  const keywordSegment =
    videoHit &&
    transcript &&
    keywordTimedSegment(transcript.segments, videoHit);
  const handledKeyword = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (
      keywordTarget?.kind !== "local_video_keyword" ||
      handledKeyword.current === keywordTarget.intentId ||
      (!stored.loaded && !stored.error)
    )
      return;
    handledKeyword.current = keywordTarget.intentId;
    if (!videoHit || !keywordSegment) {
      setOpenNotice(staleKeywordNotice);
      return;
    }
    openAt.current = videoHit.seekMs;
    openedIn.current = null;
    setOpenNotice("Opened first keyword hit.");
    showOpenClip();
  }, [keywordTarget, stored.loaded, stored.error, videoHit, keywordSegment]);

  const selected =
    selectedDraft &&
    selectedDraft.trackId === transcript?.track.id &&
    selectedDraft.contentSha256 === transcript.track.contentSha256
      ? selectedDraft.excerpt
      : undefined;
  const selectionUnverified = Boolean(selectedDraft && !selected);
  const loadClips = useCallback(
    (signal: AbortSignal) =>
      listAllItems(request, source.projectId, signal, {
        kind: "clip",
        sourceId: source.id,
      }),
    [request, source.id, source.projectId],
  );
  const clips = useResearchRead(
    loadClips,
    true,
    clipRefresh + refreshFromProject,
    true,
  );
  const { memberName } = useMemberNames(
    request,
    source.projectId,
    true,
    refreshFromProject,
  );

  async function mutate(
    kind: "save" | "speech",
    action: (signal: AbortSignal) => Promise<void>,
  ) {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(kind);
    setError("");
    setMessage("");
    try {
      await action(controller.signal);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(
          researchError(caught, "Research could not complete this action."),
        );
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(undefined);
    }
  }

  function move(ms: number) {
    const element = player.current;
    if (!element) return false;
    const offset = element.dataset.convertedOffsetMs;
    return seekLocalSource(
      element,
      ms,
      offset === undefined ? undefined : Number(offset),
    );
  }

  /** Go to the opened clip's In, once in each video element that can. */
  function showOpenClip() {
    if (openAt.current === undefined || openedIn.current === player.current)
      return;
    if (move(openAt.current)) openedIn.current = player.current;
  }

  function seek(ms: number) {
    openAt.current = undefined;
    setOpenNotice("");
    move(ms);
  }

  function selectWords(
    first: TranscriptSelectionBoundary,
    last: TranscriptSelectionBoundary,
  ) {
    if (!canWrite || !transcript) return;
    const passage = deriveTranscriptSelection({
      transcript,
      anchor: first,
      focus: last,
      sourceDurationMs: durationMs,
    });
    setSelectedDraft({
      trackId: transcript.track.id,
      contentSha256: transcript.track.contentSha256,
      excerpt: {
        startMs: passage.transcriptStartMs,
        endMs: passage.transcriptEndMs,
        text: passage.text,
      },
    });
    setStart(String(passage.exportStartMs / 1000));
    setEnd(String(passage.exportEndMs / 1000));
    idempotencyKey.current = crypto.randomUUID();
    setIntent(idempotencyKey.current);
    seek(passage.exportStartMs);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selectionUnverified) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    void mutate("save", async (signal) => {
      const startMs = Math.round(Number(start) * 1000);
      const endMs = Math.round(Number(end) * 1000);
      const title = String(fields.get("title")).trim();
      const notes = String(fields.get("notes")).trim();
      const excerpt =
        selected && selected.startMs >= startMs && selected.endMs <= endMs
          ? selected
          : undefined;
      const input = CreateItemRequestSchema.safeParse({
        kind: "clip",
        sourceId: source.id,
        idempotencyKey: idempotencyKey.current,
        content: {
          title: title || undefined,
          startMs,
          endMs,
          ...(excerpt && {
            text: excerpt.text,
            transcriptSelection: {
              startMs: excerpt.startMs,
              endMs: excerpt.endMs,
              timingPrecision: "cue",
            },
          }),
        },
        topics: String(fields.get("topics"))
          .split(",")
          .map((topic) => topic.trim())
          .filter(Boolean),
        notes: notes || undefined,
      });
      if (!input.success || endMs > durationMs)
        throw new Error(
          "Enter valid in and out points within the source duration, and check your title, notes and Topics.",
        );
      verifyItem(
        await readResearch(
          request,
          projectPath(source.projectId) + "/items",
          LibraryItemSchema,
          {
            ...jsonWrite("POST", input.data),
            signal,
          },
        ),
        source.projectId,
        source.id,
      );
      if (signal.aborted) return;
      setSavedBounds({ start, end });
      form.reset();
      setTitle("");
      setTopics("");
      setNotes("");
      setSelectedDraft(undefined);
      idempotencyKey.current = crypto.randomUUID();
      setIntent(idempotencyKey.current);
      setClipRefresh((value) => value + 1);
      setMessage("Clip saved to Library.");
      onLogged();
    });
  }

  return (
    <>
      <LocalVideoPlayer
        request={request}
        path={path}
        originalUrl={originalUrl}
        onOriginalError={onOriginalError}
        originalChecks={originalChecks}
        player={player}
        durationMs={durationMs}
        range={range?.sourcePath === path ? range : undefined}
        rangeIdentity={range?.sourcePath === path ? range.id : undefined}
        onReady={showOpenClip}
        pastPreviewHelp={pastPreviewHelp}
      />
      {openNotice && <p role="status">{openNotice}</p>}
      <section aria-label="Local video transcript">
        <h3>Transcript</h3>
        {stored.error && (
          <p role="alert">
            {stored.error}{" "}
            <button
              type="button"
              onClick={() => setTranscriptRefresh((value) => value + 1)}
            >
              Try again
            </button>
          </p>
        )}
        {transcript ? (
          <>
            <p className="muted">
              Approximate cue timing. Select words to set the clip range.
            </p>
            <VirtualTranscript
              segments={transcript.segments}
              tokens={transcript.tokens}
              keywordReveal={
                keywordSegment && videoHit
                  ? {
                      intentId: videoHit.intentId,
                      segmentId: keywordSegment.id,
                    }
                  : undefined
              }
              follow={false}
              wrapCues
              onFollowSuspended={() => {}}
              onSeek={seek}
              onSelect={selectWords}
              {...(canWrite && {
                onWordSelect: (
                  word: TranscriptSelectionBoundary,
                  extend: boolean,
                ) => {
                  if (!extend || !anchor.current) anchor.current = word;
                  selectWords(anchor.current, word);
                },
              })}
            />
          </>
        ) : (
          stored.loaded &&
          (canWrite && originalUrl ? (
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() =>
                void mutate("speech", async (signal) => {
                  await readResearch(
                    request,
                    transcriptPath,
                    LocalVideoTranscriptSchema,
                    { method: "POST", signal },
                    "local",
                  );
                  if (!signal.aborted)
                    setTranscriptRefresh((value) => value + 1);
                })
              }
            >
              {busy === "speech" ? "Transcribing…" : "Transcribe on this Mac"}
            </button>
          ) : (
            <p>No transcript yet.</p>
          ))
        )}
      </section>
      {canWrite && (
        <form
          className="audio-form"
          onSubmit={save}
          onChange={() => {
            idempotencyKey.current = crypto.randomUUID();
            setIntent(idempotencyKey.current);
          }}
        >
          <h3>Log a clip</h3>
          <fieldset disabled={Boolean(busy)}>
            <label>
              Title{" "}
              <input
                name="title"
                maxLength={500}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <div className="audio-bounds">
              <label>
                In (seconds){" "}
                <input
                  type="number"
                  required
                  min="0"
                  max={durationMs / 1000}
                  step=".001"
                  value={start}
                  onChange={(event) => setStart(event.currentTarget.value)}
                />
              </label>
              <label>
                Out (seconds){" "}
                <input
                  type="number"
                  required
                  min=".001"
                  max={durationMs / 1000}
                  step=".001"
                  value={end}
                  onChange={(event) => setEnd(event.currentTarget.value)}
                />
              </label>
            </div>
            <label>
              Topics (comma separated){" "}
              <input
                name="topics"
                value={topics}
                onChange={(event) => setTopics(event.target.value)}
              />
            </label>
            <label>
              Notes{" "}
              <textarea
                name="notes"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
              />
            </label>
          </fieldset>
          {selectionUnverified && (
            <p role="status">
              The previous transcript selection has not been verified. Select it
              again, or{" "}
              <button
                type="button"
                onClick={() => {
                  setSelectedDraft(undefined);
                  idempotencyKey.current = crypto.randomUUID();
                  setIntent(idempotencyKey.current);
                }}
              >
                use time bounds only
              </button>
              .
            </p>
          )}
          <button
            type="submit"
            disabled={Boolean(busy) || !durationMs || selectionUnverified}
            aria-description={
              busy
                ? "Wait for the current operation to finish."
                : !durationMs
                  ? "The video duration is not available."
                  : selectionUnverified
                    ? "Select the transcript range again or use time bounds only."
                    : undefined
            }
          >
            {busy === "save" ? "Saving…" : "Log clip"}
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {clips.error && <p role="alert">{clips.error}</p>}
      {!!clips.data?.length && (
        <section aria-label="Saved clips">
          <h3>Saved clips</h3>
          <ul>
            {clips.data.map(
              (clip) =>
                clip.kind === "clip" && (
                  <li key={clip.id}>
                    <button
                      type="button"
                      aria-description={recordAuthorDescription(
                        clip.createdBy,
                        userId,
                        memberName,
                      )}
                      onClick={() => {
                        setRange({
                          sourcePath: path,
                          id: clip.id,
                          startMs: clip.content.startMs,
                          endMs: clip.content.endMs,
                        });
                        seek(clip.content.startMs);
                      }}
                    >
                      {clip.content.title ?? "Clip"} ·{" "}
                      {audioTime(clip.content.startMs)}–
                      {audioTime(clip.content.endMs)}
                    </button>
                    {clip.topics.length > 0 && <p>{clip.topics.join(" · ")}</p>}
                  </li>
                ),
            )}
          </ul>
        </section>
      )}
    </>
  );
}
