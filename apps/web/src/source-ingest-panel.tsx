import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
  type FormEvent,
} from "react";

import {
  ApiErrorSchema,
  SourceProviderCapabilitiesResponseSchema,
  SourceSearchResponseSchema,
  type SourceProvider,
  type SourceProviderCapabilitiesResponse,
  type SourceSearchCandidate,
} from "@research-video/contracts";

import { apiFetch } from "./api-client.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import { YouTubePlayer } from "./youtube-player.tsx";

type SourceIngestPanelProps = Readonly<{
  projectId: string;
  request?: ResearchRequest;
  canWrite?: boolean;
  embedded?: boolean;
  /** Open on Search with this query (not sent until Search is pressed). */
  initialMode?: "paste" | "search";
  initialQuery?: string;
  authorization: string;
  url: string;
  error?: string;
  pasteMessage?: string;
  loading?: boolean;
  onUrlChange(url: string): void;
  onSubmit(): void;
  onBulkAdd(): void;
  onSearchCandidatesSelected(urls: string[]): void;
}>;

const providers: SourceProvider[] = [
  "youtube",
  "tiktok",
  "instagram",
  "facebook",
];

export function SourceIngestPanel({
  projectId,
  request,
  canWrite = true,
  embedded = false,
  initialMode = "paste",
  initialQuery = "",
  authorization,
  url,
  error,
  pasteMessage,
  loading = false,
  onUrlChange,
  onSubmit,
  onBulkAdd,
  onSearchCandidatesSelected,
}: SourceIngestPanelProps) {
  const [mode, setMode] = useState(initialMode);
  // The initial query holds until the project, session or role changes.
  const opened = useRef({ authorization, projectId, request, canWrite });
  const [capabilities, setCapabilities] =
    useState<SourceProviderCapabilitiesResponse>();
  const [query, setQuery] = useState("");
  const [selectedProviders, setSelectedProviders] = useState<
    Set<SourceProvider>
  >(new Set());
  const [results, setResults] = useState<SourceSearchCandidate[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [previewing, setPreviewing] = useState<string>();
  const [nextCursors, setNextCursors] = useState<
    Partial<Record<SourceProvider, string>>
  >({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(
    "Search does not add videos or start processing until you confirm a batch.",
  );
  const searchRequest = useRef(0);
  const searchAbort = useRef<AbortController | null>(null);
  const unique = useId();
  const pasteTab = embedded ? unique + "-paste" : "ingest-tab-paste";
  const searchTab = embedded ? unique + "-search" : "ingest-tab-search";
  const pastePanel = embedded ? unique + "-paste-panel" : "ingest-panel-paste";
  const searchPanel = embedded
    ? unique + "-search-panel"
    : "ingest-panel-search";
  const inputId = embedded ? unique + "-video-url" : "video-url";

  function invalidateSearch() {
    searchRequest.current += 1;
    searchAbort.current?.abort();
    setBusy(false);
    setResults([]);
    setSelected(new Set());
    setPreviewing(undefined);
    setNextCursors({});
  }
  const send = (path: string, init: RequestInit = {}) =>
    request
      ? request(path, init)
      : apiFetch("cloud", path, init, authorization);

  useLayoutEffect(() => {
    invalidateSearch();
    const first = opened.current;
    setQuery(
      first.authorization === authorization &&
        first.projectId === projectId &&
        first.request === request &&
        first.canWrite === canWrite
        ? initialQuery
        : "",
    );
    setMessage(
      "Search does not add videos or start processing until you confirm a batch.",
    );
    setCapabilities(undefined);
    setSelectedProviders(new Set());
    setResults([]);
    setSelected(new Set());
    setPreviewing(undefined);
    setNextCursors({});
    if (!projectId || !authorization || !canWrite) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await send(
          `/api/projects/${projectId}/source-capabilities`,
          { signal: controller.signal },
        );
        const payload = await response.json().catch(() => undefined);
        if (!response.ok) throw new Error(apiMessage(payload));
        const parsed = SourceProviderCapabilitiesResponseSchema.parse(payload);
        if (controller.signal.aborted) return;
        setCapabilities(parsed);
        const youtubeSearch = parsed.providers
          .find((entry) => entry.provider === "youtube")
          ?.operations.find((entry) => entry.operation === "search");
        setSelectedProviders(
          youtubeSearch?.state === "available"
            ? new Set<SourceProvider>(["youtube"])
            : new Set(),
        );
      } catch (caught) {
        if (!controller.signal.aborted) {
          setMessage(
            caught instanceof Error
              ? caught.message
              : "Unable to load source capabilities.",
          );
        }
      }
    })();
    return () => {
      controller.abort();
      searchAbort.current?.abort();
      searchRequest.current += 1;
    };
  }, [authorization, projectId, request, canWrite]);

  const searchCapabilities = useMemo(
    () =>
      new Map(
        (capabilities?.providers ?? []).map((entry) => [
          entry.provider,
          entry.operations.find(
            (operation) => operation.operation === "search",
          ),
        ]),
      ),
    [capabilities],
  );

  function submitPaste(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canWrite && !loading) onSubmit();
  }

  async function search(cursors?: Partial<Record<SourceProvider, string>>) {
    if (
      !canWrite ||
      busy ||
      !projectId ||
      !authorization ||
      !query.trim() ||
      !selectedProviders.size
    )
      return;
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    const requestId = ++searchRequest.current;
    if (!cursors) {
      setResults([]);
      setSelected(new Set());
      setNextCursors({});
    }
    setBusy(true);
    setPreviewing(undefined);
    try {
      const requestedProviders = [...selectedProviders];
      const parsed = await fetchSourceSearch(
        send,
        projectId,
        query,
        requestedProviders,
        controller.signal,
        cursors,
      );
      if (!parsed || searchRequest.current !== requestId) return;
      const successful = parsed.outcomes.filter(
        (outcome) => outcome.state === "success",
      );
      const found = successful.flatMap((outcome) => outcome.candidates);
      setResults((current) =>
        cursors ? dedupeCandidates([...current, ...found]) : found,
      );
      if (!cursors) setSelected(new Set());
      setNextCursors(
        Object.fromEntries(
          parsed.outcomes.flatMap((outcome) =>
            outcome.nextCursor
              ? [[outcome.provider, outcome.nextCursor] as const]
              : [],
          ),
        ),
      );
      const issues = parsed.outcomes.filter(
        (outcome) => outcome.state !== "success",
      );
      setMessage(
        issues.length
          ? issues
              .map((outcome) => outcome.explanation)
              .filter(Boolean)
              .join(" ")
          : found.length
            ? `${found.length} result${found.length === 1 ? "" : "s"} loaded. Select videos to send through batch preflight.`
            : "No matching videos were found.",
      );
    } catch (caught) {
      if (controller.signal.aborted || searchRequest.current !== requestId)
        return;
      setMessage(
        caught instanceof Error ? caught.message : "Source search failed.",
      );
    } finally {
      if (searchRequest.current === requestId) setBusy(false);
    }
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void search();
  }

  function toggleProvider(provider: SourceProvider) {
    invalidateSearch();
    setSelectedProviders((current) => {
      const next = new Set(current);
      if (next.has(provider)) next.delete(provider);
      else next.add(provider);
      return next;
    });
  }

  function toggleCandidate(candidate: SourceSearchCandidate) {
    if (!canWrite || busy) return;
    const key = candidateKey(candidate);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const selectedCandidates = results.filter((candidate) =>
    selected.has(candidateKey(candidate)),
  );

  return (
    <section className="source-ingest-panel" aria-label="Add source videos">
      <div className="ingest-mode-tabs" role="tablist" aria-label="Add videos">
        <button
          id={pasteTab}
          type="button"
          role="tab"
          aria-selected={mode === "paste"}
          aria-controls={pastePanel}
          tabIndex={mode === "paste" ? 0 : -1}
          onClick={() => setMode("paste")}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight" || event.key === "End") {
              event.preventDefault();
              setMode("search");
              document.getElementById(searchTab)?.focus();
            }
          }}
        >
          Paste URL
        </button>
        <button
          id={searchTab}
          type="button"
          role="tab"
          aria-selected={mode === "search"}
          aria-controls={searchPanel}
          tabIndex={mode === "search" ? 0 : -1}
          onClick={() => setMode("search")}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "Home") {
              event.preventDefault();
              setMode("paste");
              document.getElementById(pasteTab)?.focus();
            }
          }}
        >
          Search
        </button>
      </div>

      {mode === "paste" ? (
        <form
          id={pastePanel}
          className="loader compact-ingest ingest-tab-panel"
          role="tabpanel"
          aria-labelledby={pasteTab}
          onSubmit={submitPaste}
        >
          <label htmlFor={inputId}>YouTube URL or video ID</label>
          <div className="loader-row">
            <input
              id={inputId}
              value={url}
              onChange={(event) => onUrlChange(event.target.value)}
              aria-invalid={Boolean(error)}
            />
            <button type="submit" disabled={!canWrite || loading}>
              {loading ? "Adding video…" : "Load video"}
            </button>
            <button
              type="button"
              disabled={!canWrite}
              onClick={() => {
                if (canWrite) onBulkAdd();
              }}
            >
              Bulk add
            </button>
          </div>
          <p
            className={error ? "form-message error" : "form-message"}
            role="status"
          >
            {error ??
              pasteMessage ??
              "Open a project video from the worklist to resolve its verified transcript."}
          </p>
        </form>
      ) : (
        <form
          id={searchPanel}
          className="source-search-form ingest-tab-panel"
          role="tabpanel"
          aria-labelledby={searchTab}
          onSubmit={submitSearch}
        >
          <fieldset
            disabled={!canWrite || !projectId || !authorization || busy}
          >
            <legend>Search platforms</legend>
            <div className="source-provider-options">
              {providers.map((provider) => {
                const capability = searchCapabilities.get(provider);
                const available = capability?.state === "available";
                return (
                  <label key={provider} title={capability?.explanation}>
                    <span>
                      <input
                        type="checkbox"
                        checked={selectedProviders.has(provider)}
                        disabled={!available}
                        onChange={() => toggleProvider(provider)}
                      />
                      {providerName(provider)}
                      {!available ? " — unavailable" : ""}
                    </span>
                    {!available && capability?.explanation ? (
                      <small>{capability.explanation}</small>
                    ) : null}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <div className="loader-row">
            <input
              aria-label="Search videos"
              value={query}
              maxLength={500}
              placeholder="Search YouTube videos"
              onChange={(event) => {
                invalidateSearch();
                setQuery(event.target.value);
              }}
            />
            <button
              type="submit"
              disabled={
                !canWrite || busy || !query.trim() || !selectedProviders.size
              }
            >
              {busy ? "Searching…" : "Search"}
            </button>
          </div>
          <p className="form-message" role="status">
            {message}
          </p>
        </form>
      )}

      {mode === "search" && results.length ? (
        <div className="source-search-results">
          {results.map((candidate) => {
            const key = candidateKey(candidate);
            const isPreviewing = previewing === key;
            const previewCapability = capabilities?.providers
              .find(
                (entry) => entry.provider === candidate.sourceIdentity.provider,
              )
              ?.operations.find(
                (operation) => operation.operation === "embed-preview",
              );
            const canPreview =
              candidate.sourceIdentity.provider === "youtube" &&
              previewCapability?.state === "available";
            return (
              <article className="source-result-card" key={key}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.has(key)}
                    disabled={!canWrite || busy}
                    onChange={() => toggleCandidate(candidate)}
                  />
                  Select
                </label>
                {candidate.thumbnailUrl && !isPreviewing ? (
                  <img src={candidate.thumbnailUrl} alt="" loading="lazy" />
                ) : null}
                {isPreviewing &&
                candidate.sourceIdentity.provider === "youtube" ? (
                  <YouTubePlayer
                    videoId={candidate.sourceIdentity.providerMediaId}
                    onTimeChange={() => {}}
                    onDurationChange={() => {}}
                  />
                ) : null}
                <strong>{candidate.title}</strong>
                <span>
                  {candidate.creator ??
                    providerName(candidate.sourceIdentity.provider)}
                </span>
                <button
                  type="button"
                  disabled={!canWrite || !canPreview}
                  title={
                    canPreview
                      ? undefined
                      : (previewCapability?.explanation ??
                        "Preview is unavailable for this source.")
                  }
                  onClick={() => setPreviewing(isPreviewing ? undefined : key)}
                >
                  {isPreviewing ? "Close preview" : "Preview"}
                </button>
              </article>
            );
          })}
          <div className="source-search-actions">
            <button
              type="button"
              disabled={!canWrite || busy || !selectedCandidates.length}
              onClick={() => {
                if (!canWrite || busy) return;
                onSearchCandidatesSelected(
                  selectedCandidates.map(
                    (candidate) => candidate.sourceIdentity.canonicalUrl,
                  ),
                );
              }}
            >
              Add selected to batch ({selectedCandidates.length})
            </button>
            {Object.keys(nextCursors).length ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void search(nextCursors)}
              >
                More results
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function candidateKey(candidate: SourceSearchCandidate) {
  return `${candidate.sourceIdentity.provider}:${candidate.sourceIdentity.providerMediaId}`;
}

function dedupeCandidates(candidates: SourceSearchCandidate[]) {
  return [
    ...new Map(
      candidates.map((candidate) => [candidateKey(candidate), candidate]),
    ).values(),
  ];
}

function providerName(provider: SourceProvider) {
  if (provider === "youtube") return "YouTube";
  if (provider === "tiktok") return "TikTok";
  if (provider === "instagram") return "Instagram";
  return "Facebook";
}

function apiMessage(payload: unknown) {
  const parsed = ApiErrorSchema.safeParse(payload);
  return parsed.success
    ? parsed.data.error.message
    : "The request could not be completed.";
}

// Read-only candidate search. Even an adapter that cannot abort transport
// (desktop IPC) cannot return a stale candidate page to the mounted panel.
export async function fetchSourceSearch(
  request: ResearchRequest,
  projectId: string,
  query: string,
  providers: SourceProvider[],
  signal: AbortSignal,
  cursors?: Partial<Record<SourceProvider, string>>,
) {
  if (signal.aborted) return;
  const response = await request(
    `/api/projects/${encodeURIComponent(projectId)}/source-search`,
    {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: query.trim(),
        providers,
        pageSize: 12,
        ...(cursors && Object.keys(cursors).length ? { cursors } : {}),
      }),
    },
  );
  const payload: unknown = await response.json().catch(() => undefined);
  if (signal.aborted) return;
  if (!response.ok) throw new Error(apiMessage(payload));
  return SourceSearchResponseSchema.parse(payload);
}
