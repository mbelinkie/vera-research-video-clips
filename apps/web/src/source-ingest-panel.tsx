import { offReason, viewerReason, waitReason } from "./off-reason.ts";
import { useExpiryField } from "./project-expiry-drafts.tsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ApiErrorSchema,
  SourceProviderCapabilitiesResponseSchema,
  SourceSearchResponseSchema,
  type SourceProvider,
  type SourceProviderCapabilitiesResponse,
  type SourceSearchCandidate,
  type YouTubeSearchBudget,
  type YouTubeSearchFilters,
} from "@research-video/contracts";
import type { ResearchRequest } from "./research-library-data.ts";
import { YouTubePlayer } from "./youtube-player.tsx";
import { YouTubeExternalLink } from "./youtube-external-link.tsx";
import { suggestedSpokenLanguages } from "./spoken-language-choice.ts";
import {
  appendPage,
  candidateKey,
  defaultYouTubeFilters,
  resultMetadata,
  searchDraftChanged,
  searchFilterParameters,
  togglePick,
  type AppliedYouTubeSearch,
  type YouTubeFilterDraft,
} from "./youtube-search-state.ts";

type SearchScope = {
  projectId: string;
  request: ResearchRequest;
  authorization: string;
  canWrite: boolean;
  active: boolean;
  autoSearch: { query: string } | undefined;
};

/** Owned by the Add dialog, not by the conditional tab or batch review. */
export function useYouTubeSearch({
  projectId,
  request,
  authorization,
  canWrite,
  active,
  autoSearch,
}: SearchScope) {
  const [query, setQuery] = useExpiryField(
    "youtube-search:query",
    "",
    canWrite,
    "YouTube search",
  );
  const [draft, setDraft] = useExpiryField(
    "youtube-search:filters",
    defaultYouTubeFilters,
    canWrite,
    "YouTube search filters",
  );
  const [applied, setApplied] = useState<AppliedYouTubeSearch>();
  const [results, setResults] = useState<SourceSearchCandidate[]>([]);
  const [picks, setPicks] = useState<Map<string, SourceSearchCandidate>>(
    new Map(),
  );
  const [capabilities, setCapabilities] =
    useState<SourceProviderCapabilitiesResponse>();
  const [budget, setBudget] = useState<YouTubeSearchBudget>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // Kept apart from a search's own message: the next good check clears it.
  const [checkError, setCheckError] = useState("");
  const [preview, setPreview] = useState<string>();
  const pending = useRef<AbortController | null>(null);
  const budgetEpoch = useRef(0);
  const consumed = useRef<typeof autoSearch>(undefined);
  const mountedScope = useRef({ projectId, request, authorization, canWrite });

  useLayoutEffect(() => {
    const old = mountedScope.current;
    if (
      old.projectId !== projectId ||
      old.request !== request ||
      old.authorization !== authorization ||
      old.canWrite !== canWrite
    ) {
      consumed.current = autoSearch;
      setQuery("");
      setDraft(defaultYouTubeFilters());
    }
    mountedScope.current = { projectId, request, authorization, canWrite };
    setApplied(undefined);
    setResults([]);
    setPicks(new Map());
    setCapabilities(undefined);
    setBudget(undefined);
    setBusy(false);
    setMessage("");
    setCheckError("");
    setPreview(undefined);
    return () => {
      pending.current?.abort();
      pending.current = null;
      budgetEpoch.current++;
    };
  }, [projectId, request, authorization, canWrite]);

  useEffect(() => {
    if (!active || !canWrite || !projectId || !authorization) return;
    let controller: AbortController | undefined;
    async function refresh() {
      if (pending.current) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const epoch = budgetEpoch.current;
      try {
        const response = await request(
          `/api/projects/${encodeURIComponent(projectId)}/source-capabilities`,
          { signal: current.signal },
        );
        const payload: unknown = await response.json().catch(() => undefined);
        if (!response.ok) throw new Error(apiMessage(payload));
        const parsed = SourceProviderCapabilitiesResponseSchema.parse(payload);
        if (
          current.signal.aborted ||
          epoch !== budgetEpoch.current ||
          pending.current
        )
          return;
        setCheckError("");
        setCapabilities(parsed);
        setBudget(parsed.youtubeSearchBudget);
      } catch (error) {
        if (
          !current.signal.aborted &&
          epoch === budgetEpoch.current &&
          !pending.current
        )
          setCheckError(
            error instanceof Error
              ? error.message
              : "Unable to load search capabilities.",
          );
      }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    const focus = () => void refresh();
    window.addEventListener("focus", focus);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [active, projectId, request, authorization, canWrite]);

  const youtube = capabilities?.providers.find(
    (entry) => entry.provider === "youtube",
  );
  const available =
    youtube?.operations.some(
      (op) => op.operation === "search" && op.state === "available",
    ) ?? false;
  const canPreview =
    youtube?.operations.some(
      (op) => op.operation === "embed-preview" && op.state === "available",
    ) ?? false;
  const exhausted = budget?.remaining === 0;
  const dirty = searchDraftChanged(query, draft, applied);
  const parameters = searchFilterParameters(draft);
  const blocked =
    !canWrite || !authorization || !projectId || !available || exhausted;
  function edit<K extends keyof YouTubeFilterDraft>(
    key: K,
    value: YouTubeFilterDraft[K],
  ) {
    setDraft((old) => ({ ...old, [key]: value }));
  }
  async function run(snapshot: AppliedYouTubeSearch, more = false) {
    if (
      blocked ||
      pending.current ||
      !snapshot.query ||
      (more && !snapshot.cursor)
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    budgetEpoch.current++;
    setBusy(true);
    setMessage("");
    setCheckError("");
    setPreview(undefined);
    try {
      const parsed = await fetchSourceSearch(
        request,
        projectId,
        snapshot.query,
        ["youtube"],
        controller.signal,
        more && snapshot.cursor ? { youtube: snapshot.cursor } : undefined,
        snapshot.filters,
      );
      if (
        !parsed ||
        controller.signal.aborted ||
        pending.current !== controller
      )
        return;
      if (parsed.youtubeSearchBudget) setBudget(parsed.youtubeSearchBudget);
      const outcome = parsed.outcomes.find(
        (item) => item.provider === "youtube",
      );
      if (!outcome || outcome.state !== "success") {
        setMessage(
          outcome?.explanation ||
            "The search didn’t go through. Your picks are safe. Check your connection and try again.",
        );
        return;
      }
      setResults((previous) =>
        appendPage(more ? previous : [], outcome.candidates),
      );
      setApplied({
        query: snapshot.query,
        draft: snapshot.draft,
        filters: snapshot.filters,
        ...(outcome.nextCursor ? { cursor: outcome.nextCursor } : {}),
      });
    } catch (error) {
      if (!controller.signal.aborted && pending.current === controller)
        setMessage(
          error instanceof Error
            ? error.message
            : "The search didn’t go through. Your picks are safe.",
        );
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  function submit() {
    if (!parameters.ok || !query.trim()) return;
    void run({ query: query.trim(), draft, filters: parameters.filters });
  }
  // A Link submission is an explicit search, unlike opening an empty tab.
  useEffect(() => {
    if (
      !active ||
      !autoSearch ||
      consumed.current === autoSearch ||
      !capabilities ||
      busy
    )
      return;
    consumed.current = autoSearch;
    const filters = defaultYouTubeFilters();
    setQuery(autoSearch.query);
    setDraft(filters);
    const mapped = searchFilterParameters(filters);
    if (mapped.ok)
      void run({
        query: autoSearch.query.trim(),
        draft: filters,
        filters: mapped.filters,
      });
  }, [active, autoSearch, capabilities, blocked, busy]);
  function toggle(candidate: SourceSearchCandidate) {
    if (canWrite) setPicks((previous) => togglePick(previous, candidate));
  }
  return {
    canWrite,
    query,
    setQuery,
    draft,
    setDraft,
    edit,
    applied,
    results,
    picks,
    toggle,
    clearPicks: () => setPicks(new Map()),
    budget,
    busy,
    message: message || checkError,
    preview,
    setPreview,
    canPreview,
    blocked,
    available,
    capabilities,
    exhausted,
    dirty,
    parameters,
    submit,
    more: () => {
      if (applied && !dirty) void run(applied, true);
    },
  };
}

export function SourceIngestPanel({
  search,
  onLink,
  onClose,
  onContinue,
  leaving,
  onStay,
  onDiscard,
  error,
}: {
  search: ReturnType<typeof useYouTubeSearch>;
  onLink(): void;
  onClose(): void;
  onContinue(urls: string[]): void;
  leaving: boolean;
  error: string;
  onStay(): void;
  onDiscard(): void;
}) {
  const [moreFilters, setMoreFilters] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const morePanel = useRef<HTMLDivElement>(null);
  const s = search;
  const d = s.draft;
  const additional = [d.language, d.creativeCommons, d.pastLive].filter(
    Boolean,
  ).length;
  const n = s.picks.size;
  // The panel opens under its button, moved left only as far as it must be to
  // stay inside the window when a date range has pushed the button along.
  useLayoutEffect(() => {
    const keepInside = () => {
      const panel = morePanel.current;
      const row = panel?.closest(".yt-filters");
      if (!panel || !row) return;
      panel.style.left = "0px";
      const past =
        panel.getBoundingClientRect().right - row.getBoundingClientRect().right;
      if (past > 0) panel.style.left = `${-past}px`;
    };
    if (!moreFilters || s.blocked) return;
    keepInside();
    window.addEventListener("resize", keepInside);
    return () => window.removeEventListener("resize", keepInside);
  }, [moreFilters, s.blocked, d.date, d.channel, additional]);
  const noSearch = (s.capabilities && !s.available) || s.exhausted;
  const title = s.exhausted
    ? "Today’s searches are used up"
    : s.capabilities && !s.available
      ? "YouTube search isn’t set up yet"
      : s.message
        ? "The search didn’t go through"
        : s.applied
          ? "No videos found"
          : "Find videos without leaving VERA";
  const description = s.exhausted
    ? "YouTube limits how often VERA can search. Searching works again after midnight Pacific time. You can still paste a link, and your picks are safe."
    : s.capabilities && !s.available
      ? "An Owner needs to connect it to this copy of VERA. Until then, you can paste a link."
      : s.message
        ? s.message + " Your picks are safe."
        : s.applied
          ? "Try different words, or remove a filter."
          : "Tick the ones you want, then search again for more.";
  const blockedReason = offReason(
    [!s.blocked, ""],
    [!s.canWrite, viewerReason],
    [noSearch, title + "."],
    [true, "Checking whether YouTube search is available."],
  );
  return (
    <section
      id="add-youtube-panel"
      role="tabpanel"
      aria-labelledby="add-youtube-tab"
      className="research-add-youtube youtube-search-panel"
      onKeyDown={(event) => {
        if (event.key === "Escape" && moreFilters) {
          event.preventDefault();
          event.stopPropagation();
          setMoreFilters(false);
          moreButton.current?.focus();
        }
      }}
    >
      <form
        className="yt-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          s.submit();
        }}
      >
        <div className="yt-query">
          <input
            type="search"
            aria-label="Search YouTube"
            data-f="yt-q"
            value={s.query}
            maxLength={500}
            placeholder="Search YouTube"
            disabled={s.blocked}
            aria-description={blockedReason}
            onChange={(event) => s.setQuery(event.target.value)}
          />
          <button
            type="submit"
            data-f="yt-go"
            disabled={
              s.blocked || s.busy || !s.query.trim() || !s.parameters.ok
            }
            aria-description={
              blockedReason ||
              offReason(
                [s.busy, waitReason],
                [!s.query.trim(), "Type what to search for first."],
                [!s.parameters.ok, "Fix the filters first."],
              )
            }
          >
            Search
          </button>
        </div>
        <div className="yt-filters">
          <select
            aria-label="Upload date"
            data-f="yt-date"
            value={d.date}
            disabled={s.blocked}
            aria-description={blockedReason}
            onChange={(event) =>
              s.edit("date", event.target.value as YouTubeFilterDraft["date"])
            }
          >
            <option value="any">Any date</option>
            <option value="30">Past month</option>
            <option value="365">Past year</option>
            <option value="1825">Past 5 years</option>
            <option value="range">Date range</option>
          </select>
          {d.date === "range" && (
            <span className="yt-date-range">
              <input
                type="date"
                aria-label="Published from"
                data-f="yt-from"
                value={d.from}
                disabled={s.blocked}
                aria-description={blockedReason}
                onChange={(event) => s.edit("from", event.target.value)}
              />{" "}
              to{" "}
              <input
                type="date"
                aria-label="Published to"
                data-f="yt-to"
                value={d.to}
                disabled={s.blocked}
                aria-description={blockedReason}
                onChange={(event) => s.edit("to", event.target.value)}
              />
            </span>
          )}
          <select
            aria-label="Length"
            data-f="yt-len"
            value={d.length}
            disabled={s.blocked}
            aria-description={blockedReason}
            onChange={(event) =>
              s.edit(
                "length",
                event.target.value as YouTubeFilterDraft["length"],
              )
            }
          >
            <option value="any">Any length</option>
            <option value="short">Under 4 min</option>
            <option value="medium">4 to 20 min</option>
            <option value="long">Over 20 min</option>
          </select>
          <select
            aria-label="Sort by"
            data-f="yt-sort"
            value={d.order}
            disabled={s.blocked}
            aria-description={blockedReason}
            onChange={(event) =>
              s.edit("order", event.target.value as YouTubeFilterDraft["order"])
            }
          >
            <option value="relevance">Most relevant</option>
            <option value="date">Newest</option>
            <option value="viewCount">Most viewed</option>
          </select>
          <label>
            <input
              type="checkbox"
              data-f="yt-cap"
              checked={d.captions}
              disabled={s.blocked}
              aria-description={blockedReason}
              onChange={(event) => s.edit("captions", event.target.checked)}
            />
            Has captions
          </label>
          <label>
            <input
              type="checkbox"
              data-f="yt-hd"
              checked={d.hd}
              disabled={s.blocked}
              aria-description={blockedReason}
              onChange={(event) => s.edit("hd", event.target.checked)}
            />
            HD only
          </label>
          <div className="yt-more-anchor">
            <button
              ref={moreButton}
              type="button"
              data-f="yt-morefilters"
              aria-expanded={moreFilters && !s.blocked}
              disabled={s.blocked}
              aria-description={blockedReason}
              onClick={() => setMoreFilters(!moreFilters)}
            >
              More filters{additional ? ": " + additional : ""}
            </button>
            {moreFilters && !s.blocked && (
              <div
                ref={morePanel}
                className="yt-more-filters"
                role="group"
                aria-label="More filters"
              >
                <label>
                  Prefer videos in
                  <select
                    data-f="yt-lang"
                    value={d.language}
                    onChange={(event) => s.edit("language", event.target.value)}
                  >
                    <option value="">Any language</option>
                    {suggestedSpokenLanguages.map((language) => (
                      <option key={language.value} value={language.value}>
                        {language.label}
                      </option>
                    ))}
                  </select>
                  <small>Other languages can still appear.</small>
                </label>
                <label>
                  <input
                    type="checkbox"
                    data-f="yt-cc"
                    checked={d.creativeCommons}
                    onChange={(event) =>
                      s.edit("creativeCommons", event.target.checked)
                    }
                  />
                  Creative Commons only
                  <small>
                    The uploader says it can be reused with credit. Check the
                    rights before you use it.
                  </small>
                </label>
                <label>
                  <input
                    type="checkbox"
                    data-f="yt-live"
                    checked={d.pastLive}
                    onChange={(event) =>
                      s.edit("pastLive", event.target.checked)
                    }
                  />
                  Past live streams only
                  <small>
                    Hearings, press conferences and other finished broadcasts.
                  </small>
                </label>
                <div>
                  <button
                    type="button"
                    data-f="yt-mfclear"
                    onClick={() =>
                      s.setDraft((old) => ({
                        ...old,
                        language: "",
                        creativeCommons: false,
                        pastLive: false,
                      }))
                    }
                  >
                    Clear these
                  </button>
                  <button
                    type="button"
                    data-f="yt-mfdone"
                    onClick={() => {
                      setMoreFilters(false);
                      moreButton.current?.focus();
                    }}
                  >
                    Done
                  </button>
                </div>
              </div>
            )}
          </div>
          {d.channel && (
            <button
              type="button"
              data-f="yt-chan"
              aria-label="Remove channel filter"
              onClick={() => s.edit("channel", null)}
            >
              {d.channel.label} ×
            </button>
          )}
          {!s.parameters.ok && <span role="alert">{s.parameters.message}</span>}
        </div>
      </form>
      <div className="yt-columns">
        <div className="yt-results">
          {s.applied && (
            <div className="yt-results-head">
              <span role="status">YouTube results for “{s.applied.query}”</span>
              {s.dirty && (
                <span className="yt-dirty" role="status">
                  Press Search to apply your changes.
                </span>
              )}
            </div>
          )}
          {s.busy && (
            <div role="status" className="yt-results-head">
              Searching YouTube…
            </div>
          )}
          {(s.message || s.exhausted) && s.results.length > 0 && (
            <div className="yt-results-head" role="status">
              {s.exhausted
                ? "Today’s searches are used up. Your picks are safe."
                : s.message}
            </div>
          )}
          {s.results.length > 0 ? (
            <div role="list" aria-label="YouTube results" className="yt-scroll">
              {s.results.map((candidate) => {
                const key = candidateKey(candidate),
                  picked = s.picks.has(key),
                  meta = resultMetadata(candidate);
                const creator = candidate.creator || "YouTube";
                return (
                  <div
                    role="listitem"
                    className={"yt-result" + (picked ? " yt-picked" : "")}
                    key={key}
                  >
                    <input
                      type="checkbox"
                      data-f="yt-pick"
                      aria-label={"Pick " + candidate.title}
                      checked={picked}
                      disabled={
                        candidate.inProject ||
                        candidate.availability !== "available"
                      }
                      onChange={() => s.toggle(candidate)}
                    />
                    {candidate.thumbnailUrl ? (
                      <img alt="" loading="lazy" src={candidate.thumbnailUrl} />
                    ) : (
                      <span className="yt-thumbnail" />
                    )}
                    <div className="yt-result-text">
                      <strong title={candidate.title}>{candidate.title}</strong>
                      <span>
                        {candidate.channelId ? (
                          <button
                            className="yt-link"
                            type="button"
                            title="Only show this channel"
                            onClick={() =>
                              s.edit("channel", {
                                id: candidate.channelId!,
                                label: creator,
                              })
                            }
                          >
                            {creator}
                          </button>
                        ) : (
                          creator
                        )}
                        {meta.date ? " · " + meta.date : ""}
                      </span>
                      <span>
                        {[
                          meta.length,
                          meta.viewText,
                          candidate.hasCaptions && "Captions",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    <div className="yt-result-actions">
                      {candidate.inProject && (
                        <span className="yt-in-project">In this project</span>
                      )}
                      <button
                        type="button"
                        data-f="yt-preview"
                        disabled={!s.canPreview}
                        aria-description={offReason([
                          !s.canPreview,
                          "Previews are not available here.",
                        ])}
                        aria-expanded={s.preview === key}
                        onClick={() =>
                          s.setPreview(s.preview === key ? undefined : key)
                        }
                      >
                        {s.preview === key ? "Close preview" : "Preview"}
                      </button>
                      <YouTubeExternalLink
                        videoId={candidate.sourceIdentity.providerMediaId}
                      />
                    </div>
                    {s.preview === key && s.canPreview && (
                      <div className="yt-preview">
                        <YouTubePlayer
                          videoId={candidate.sourceIdentity.providerMediaId}
                          onTimeChange={() => {}}
                          onDurationChange={() => {}}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
              {s.applied?.cursor && (
                <div className="yt-more-results">
                  <button
                    type="button"
                    data-f="yt-more"
                    disabled={s.blocked || s.busy || s.dirty}
                    aria-description={
                      blockedReason ||
                      offReason(
                        [s.busy, waitReason],
                        [s.dirty, "Search again with your changes first."],
                      )
                    }
                    onClick={s.more}
                  >
                    More results
                  </button>
                  <small>Counts as one search</small>
                </div>
              )}
            </div>
          ) : (
            !s.busy && (
              <div className="yt-empty" role="status">
                <strong>{title}</strong>
                <span>{description}</span>
                {!s.applied && !s.message && !noSearch && (
                  <small>
                    Tip: a minus leaves a word out, as in heat -basketball. A
                    bar finds either word, as in heat|drought.
                  </small>
                )}
                {s.exhausted || (s.capabilities && !s.available) ? (
                  <button type="button" onClick={onLink}>
                    Paste a link
                  </button>
                ) : s.message && s.available ? (
                  <button
                    type="button"
                    onClick={s.submit}
                    disabled={s.blocked || !s.parameters.ok || !s.query.trim()}
                  >
                    Try again
                  </button>
                ) : null}
              </div>
            )
          )}
        </div>
        <section aria-label="Your picks" className="yt-picks">
          <div className="yt-results-head">
            <strong aria-live="polite">Your picks{n ? ": " + n : ""}</strong>
            {n > 0 && (
              <button
                className="yt-link"
                type="button"
                data-f="yt-clear"
                onClick={s.clearPicks}
              >
                Clear
              </button>
            )}
          </div>
          <div className="yt-scroll">
            {n === 0 ? (
              <p>
                Tick videos to collect them here. They stay when you search
                again.
              </p>
            ) : (
              [...s.picks.values()].map((candidate) => (
                <div className="yt-pick" key={candidateKey(candidate)}>
                  <div className="yt-result-text">
                    <strong title={candidate.title}>{candidate.title}</strong>
                    <span>
                      {[candidate.creator, resultMetadata(candidate).length]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                  <button
                    className="yt-link"
                    type="button"
                    data-f="yt-unpick"
                    aria-label={"Remove " + candidate.title}
                    onClick={() => s.toggle(candidate)}
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
      {error && <span role="alert">{error}</span>}
      <div className="yt-footer">
        {leaving ? (
          <>
            <span role="alert">
              Close without adding your {n === 1 ? "pick" : n + " picks"}?
            </span>
            <button type="button" data-f="yt-discard" onClick={onDiscard}>
              Close and lose picks
            </button>
            <button
              type="button"
              className="yt-gold"
              data-f="yt-stay"
              onClick={onStay}
            >
              Keep picking
            </button>
          </>
        ) : (
          <>
            <span>
              Results come from YouTube
              {s.budget && (
                <>
                  {" "}
                  ·{" "}
                  <span
                    data-f="yt-left"
                    role="status"
                    className={s.budget.remaining <= 10 ? "yt-low" : undefined}
                    title="More results uses one search too."
                  >
                    {s.budget.remaining} of {s.budget.limit} team searches left
                    today
                  </span>
                </>
              )}
            </span>
            <button type="button" data-f="yt-cancel" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="yt-gold"
              data-f="yt-continue"
              disabled={!n || leaving}
              aria-description={offReason(
                [leaving, "Choose whether to keep your picks first."],
                [!n, "Tick at least one video first."],
              )}
              onClick={() =>
                onContinue(
                  [...s.picks.values()].map(
                    (candidate) => candidate.sourceIdentity.canonicalUrl,
                  ),
                )
              }
            >
              {n
                ? "Continue with " + n + (n === 1 ? " video" : " videos")
                : "Continue"}
            </button>
          </>
        )}
      </div>
    </section>
  );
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
  youtubeFilters?: YouTubeSearchFilters,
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
        ...(youtubeFilters ? { youtubeFilters } : {}),
        ...(cursors && Object.keys(cursors).length ? { cursors } : {}),
      }),
    },
  );
  const payload: unknown = await response.json().catch(() => undefined);
  if (signal.aborted) return;
  if (!response.ok) throw new Error(apiMessage(payload));
  return SourceSearchResponseSchema.parse(payload);
}
