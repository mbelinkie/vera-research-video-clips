import { offReason } from "./off-reason.ts";
import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { z } from "zod";
import {
  AudioAssetManifestSchema,
  AudioSpeechTranscriptSchema,
  CreateItemRequestSchema,
  LibraryItemSchema,
  MaxAudioBytes,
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
  audioRoles,
  audioTime,
  type AudioRange,
} from "./audio-player.tsx";
import {
  researchError,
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
import { VirtualTranscript } from "./virtual-transcript.tsx";
import {
  LocalOriginalStatus,
  registeredFile,
  useLocalOriginal,
} from "./local-file-player.tsx";

import { useProjectKeywords } from "./video-transcript-records.ts";
import "./audio-workspace.css";

export const acceptAudio = "audio/*,.wav,.mp3,.m4a,.ogg,.flac,.webm";

export async function originalChecksum(file: File) {
  if (file.size === 0 || file.size > MaxAudioBytes)
    throw new Error("Select a nonempty audio file of 50 MiB or less.");
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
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
  onRetry,
}: {
  error: string | undefined;
  onRetry(): void;
}) {
  return (
    <div className="audio-transcript-status" role={error ? "alert" : "status"}>
      <strong>{error ? "Transcript unavailable" : "Transcript pending"}</strong>
      <p>
        {error
          ? "VERA couldn’t read the words. You can still listen and log clips."
          : "The words will appear here when they’re ready. You can listen and log clips now."}
      </p>
      {error && (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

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

type Selection = AudioRange & {
  excerpt?: (AudioRange & { text: string }) | undefined;
};

export function AudioWorkspace({
  request,
  source,
  canWrite,
  userId,
  refreshFromProject = 0,
  file,
  onRelinked,
  onLogged,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  userId?: string | undefined;
  refreshFromProject?: number;
  file: File | undefined;
  onRelinked(file: File): void;
  onLogged(): void;
}) {
  const { id, projectId } = source;
  const reference = registeredFile(source);
  const original = useLocalOriginal(
    request,
    projectId,
    reference ? id : undefined,
  );
  const fullPlayback = Boolean(file || original.url);
  const project = projectPath(projectId);
  const path = `${project}/audio/${id}`;
  const transcriptPath = `${path}/transcript`;
  const player = useRef<HTMLAudioElement>(null);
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
  const [rangeDraft, setRangeDraft] = useExpiryField<
    | {
        range: Selection;
        trackId?: string;
        contentSha256?: string;
      }
    | undefined
  >(audioDraftKey + ":range", undefined, canWrite, "Audio selection bounds");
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
    "Audio selection Topics",
  );
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [transcriptRefresh, setTranscriptRefresh] = useState(0);
  const [sourceRetry, setSourceRetry] = useState(0);
  const [relinkError, setRelinkError] = useState("");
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
  const readTranscript = useCallback(
    async (signal: AbortSignal) => {
      const { transcript } = await readResearch(
        request,
        transcriptPath,
        transcriptResponse,
        { signal },
      );
      return transcript
        ? normalizeGeneratedTranscript({
            videoId: id,
            language: transcript.language,
            model: transcript.model,
            provider: "whisper.cpp",
            segments: transcript.segments,
          })
        : null;
    },
    [id, request, transcriptPath],
  );
  const transcript = useResearchRead(
    readTranscript,
    Boolean(manifest),
    transcriptRefresh + refreshFromProject,
  );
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

  function editRange(next: Selection) {
    changeIntent();
    const track = transcript.data?.track;
    setRangeDraft({
      range: next,
      ...(next.excerpt && track
        ? { trackId: track.id, contentSha256: track.contentSha256 }
        : {}),
    });
  }
  const range = rangeDraft?.range;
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
    if (
      player.current &&
      manifest &&
      ms <= (fullPlayback ? manifest.durationMs : manifest.playbackDurationMs)
    ) {
      player.current.currentTime = ms / 1000;
    }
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
    if (!canWrite || selectionUnverified) return;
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
        },
        topics: topics
          .split(",")
          .map((topic) => topic.trim())
          .filter(Boolean),
      });
      if (!manifest || !result.success || selection.endMs > manifest.durationMs)
        throw new Error(
          "Enter a name, valid in and out points, and Topics of up to 80 characters.",
        );
      verifyItem(
        await readResearch(request, `${project}/items`, LibraryItemSchema, {
          ...jsonWrite("POST", result.data),
          signal,
        }),
        projectId,
        id,
      );
      if (signal.aborted) return;
      changeIntent();
      setName("");
      setPage(0);
      setRefresh((value) => value + 1);
      setMessage("Audio selection saved.");
      onLogged();
    });
  }

  const validRange =
    selection.startMs >= 0 &&
    selection.startMs < selection.endMs &&
    selection.endMs <= (manifest?.durationMs ?? 0);
  const keywords = useProjectKeywords(
    request,
    projectId,
    Boolean(transcript.data),
    refreshFromProject,
  );
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const keywordHits = useMemo(
    () => audioKeywordHits(transcript.data ?? undefined, keywords),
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
    <section className="audio-workspace" aria-label="Audio workspace">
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
              <p className="audio-timing-note">
                Approximate cue timing. Click a word, then Shift-click another
                to select a passage. Adjust in and out as needed.
              </p>
              <VirtualTranscript
                segments={transcript.data.segments}
                tokens={transcript.data.tokens}
                follow={false}
                wrapCues
                searchMatches={highlights}
                {...(activeMatch
                  ? { activeSearchMatchId: activeMatch.id }
                  : {})}
                {...(canWrite
                  ? {
                      onWordSelect: (
                        word: TranscriptSelectionBoundary,
                        extend: boolean,
                      ) => {
                        if (!extend || !wordAnchor.current)
                          wordAnchor.current = word;
                        selectWords(wordAnchor.current, word);
                      },
                    }
                  : {})}
                onFollowSuspended={() => {}}
                onSeek={seek}
                onSelect={canWrite ? selectWords : () => {}}
              />
            </section>
          </>
        ) : (
          <AudioTranscriptStatus
            error={transcript.error}
            onRetry={() => setTranscriptRefresh((value) => value + 1)}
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
                player={player}
                file={file}
                originalUrl={original.url}
                onOriginalError={original.refresh}
                originalChecks={original.checks}
                range={validRange ? selection : undefined}
              />
              {reference && (
                <>
                  <p className="muted">
                    {reference.format.toUpperCase()} ·{" "}
                    {audioTime(manifest.durationMs)}
                  </p>
                  <LocalOriginalStatus
                    original={original}
                    canWrite={canWrite}
                  />
                </>
              )}
              {canWrite && manifest.origin.kind === "file" && !reference && (
                <>
                  <label>
                    {file ? "Relink original again" : "Relink original"}
                    <input
                      type="file"
                      accept={acceptAudio}
                      disabled={relinking || Boolean(busy)}
                      onChange={(event) => {
                        const original = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (original) void relink(original);
                      }}
                    />
                  </label>
                  {file && (
                    <p className="muted">Original linked on this device.</p>
                  )}
                  {relinking && <p role="status">Verifying original…</p>}
                  {relinkError && <p role="alert">{relinkError}</p>}
                </>
              )}
            </div>
            {canWrite && (
              <form className="audio-form" onSubmit={save}>
                <h3>New clip</h3>
                <label>
                  Name
                  <input
                    required
                    placeholder="What’s in this part?"
                    maxLength={500}
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      changeIntent();
                    }}
                  />
                </label>
                <div className="audio-bounds">
                  {(["startMs", "endMs"] as const).map((bound, index) => (
                    <div key={bound}>
                      <label>
                        {index ? "Out (seconds)" : "In (seconds)"}
                        <input
                          type="number"
                          min="0"
                          max={manifest.durationMs / 1000}
                          step="0.001"
                          required
                          value={
                            Number.isNaN(selection[bound])
                              ? ""
                              : selection[bound] / 1000
                          }
                          onChange={(event) =>
                            editRange({
                              ...selection,
                              [bound]: Math.round(
                                event.target.valueAsNumber * 1000,
                              ),
                            })
                          }
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          const audio = player.current;
                          if (audio && audio.readyState > 0)
                            editRange({
                              ...selection,
                              [bound]: Math.min(
                                manifest.durationMs,
                                Math.round(audio.currentTime * 1000),
                              ),
                            });
                        }}
                      >
                        {index ? "Set out from player" : "Set in from player"}
                      </button>
                    </div>
                  ))}
                </div>
                {selectionText && <blockquote>{selectionText}</blockquote>}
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
                <button
                  type="submit"
                  disabled={Boolean(busy) || !validRange || selectionUnverified}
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
                  {busy === "save" ? "Saving…" : "Log clip"}
                </button>
              </form>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        <section aria-label="Saved audio selections">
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
          {selections.data?.length === 0 && (
            <p className="muted">No clips logged yet.</p>
          )}
          {Boolean(selections.data?.length) && (
            <ul className="audio-selections">
              {selections.data?.map(
                (item) =>
                  item.kind === "audio" && (
                    <li key={item.id}>
                      <button
                        type="button"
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
                      <span className="audio-saved-author">
                        {item.createdBy === userId
                          ? "You"
                          : memberName(item.createdBy)}{" "}
                        {item.createdAt && (
                          <time dateTime={item.createdAt}>
                            {new Date(item.createdAt).toLocaleDateString()}
                          </time>
                        )}
                      </span>
                      <span>
                        {audioTime(item.content.startMs)}–
                        {audioTime(item.content.endMs)}
                        {item.content.role
                          ? ` · ${audioRoles[item.content.role]}`
                          : ""}
                      </span>
                      {item.content.text && <p>{item.content.text}</p>}
                      {item.topics.length > 0 && (
                        <p className="research-topics">
                          {item.topics.join(" · ")}
                        </p>
                      )}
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
