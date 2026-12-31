import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import {
  useContext,
  useLayoutEffect,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  normalizeProjectKeywordPhrase,
  type ProjectKeyword,
  type ProjectKeywordCatalog,
  type ProjectKeywordSuggestion,
  type ProjectRole,
} from "@research-video/contracts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";
import {
  canEditKeywords,
  detailsKeyword,
  keywordDraft,
  keywordDraftChanged,
  keywordLanguages,
  keywordLanguageName,
  sameKeywordDetails,
  type KeywordDraft,
  type KeywordShow,
  type KeywordSort,
  keywordCount,
  keywordSaveNotice,
  KeywordRequestError,
  quickKeyword,
  pendingSuggestions,
  readKeywords,
  reviewConflict,
  reviewNotice,
  reviewSuggestion,
  suggestionKeywordLabel,
  toggleKeyword,
  visibleKeywords,
  writeKeyword,
  writeReview,
  type KeywordCommand,
  type KeywordReview,
  type KeywordScope,
} from "./project-keywords-model.ts";

import { researchRequest } from "./research-library-data.ts";
import { readSourceKeywordHits } from "./source-keyword-read.ts";
import { useResearchRead } from "./research-refresh.ts";

const POLL_MS = 3000;

export function ProjectKeywordsCard({
  source,
  role,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
}) {
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const active = useRef<KeywordScope | null>(null);
  const operation = useRef(false);
  const [catalog, setCatalog] = useState<ProjectKeywordCatalog>();
  const [busy, setBusy] = useState(true);
  const [label, setLabel] = useState("");
  const [draft, setDraft] = useState<KeywordDraft>();
  const [find, setFind] = useState("");
  const [show, setShow] = useState<KeywordShow>("all");
  const [sort, setSort] = useState<KeywordSort>("name");
  const section = useRef<HTMLElement>(null);
  const returnFocus = useRef<string | undefined>(undefined);
  const formLabel = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pending, setPending] = useState<KeywordCommand | KeywordReview>();
  const writable = canEditKeywords(role, source.archived);
  const registry = useContext(ProjectDraftContext);
  const key = "settings:keywords";
  type SavedKeyword = {
    label: string;
    edit?: Omit<KeywordDraft, "original">;
    original?: { id: string; version: number };
  };
  useLayoutEffect(() => {
    if (!registry || !writable || !catalog) return;
    const saved = registry.peek<SavedKeyword>(key)?.value;
    if (!saved) return;
    const current = catalog.keywords.find((k) => k.id === saved.original?.id);
    // Keep the expected version from the start of the edit. A concurrent
    // change must go through the ordinary keyword conflict flow.
    if (saved.original && !current) return;
    const original = current &&
      saved.original && { ...current, version: saved.original.version };
    registry.consume(key);
    setLabel(saved.label);
    if (saved.edit)
      setDraft({ ...saved.edit, ...(original ? { original } : {}) });
  }, [registry, writable, catalog]);
  useLayoutEffect(() => {
    if (!registry || !writable || !catalog) return;
    const changed =
      draft &&
      (draft.original
        ? keywordDraftChanged(draft)
        : draft.label ||
          draft.description ||
          draft.aliases.some((a) => a.phrase));
    if (!label && !changed) return;
    const original = draft?.original;
    return registry.bind(
      key,
      {
        label,
        ...(draft
          ? {
              edit: {
                label: draft.label,
                description: draft.description,
                aliases: draft.aliases,
              },
            }
          : {}),
        ...(original
          ? { original: { id: original.id, version: original.version } }
          : {}),
      } satisfies SavedKeyword,
      "Project keyword",
    );
  }, [registry, writable, catalog, label, draft]);
  const valid = (scope: KeywordScope) =>
    active.current === scope && !scope.signal.aborted && scope.isCurrent();

  async function load(scope: KeywordScope) {
    if (!valid(scope) || operation.current) return;
    operation.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await readKeywords(scope);
      if (valid(scope)) setCatalog(result);
    } catch (cause) {
      if (valid(scope)) {
        setCatalog(undefined);
        setError(
          cause instanceof Error ? cause.message : "Could not read keywords.",
        );
      }
    } finally {
      if (valid(scope)) {
        operation.current = false;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    const scope: KeywordScope = {
      projectId: source.projectId,
      selfUserId: source.selfUserId,
      auth: {
        ...source.auth,
        onUnavailable: (reason) =>
          latest.current.source.auth.onUnavailable?.(reason),
      },
      signal: controller.signal,
      isCurrent: () => {
        const current = latest.current;
        return (
          current.source.projectId === source.projectId &&
          current.source.selfUserId === source.selfUserId &&
          current.source.auth.authorization === source.auth.authorization &&
          current.source.auth.csrfToken === source.auth.csrfToken &&
          current.role === role &&
          current.source.archived === source.archived &&
          (current.source.isCurrent?.() ?? true)
        );
      },
      writable: () =>
        canEditKeywords(latest.current.role, latest.current.source.archived),
    };
    active.current = scope;
    operation.current = false;
    setCatalog(undefined);
    setPending(undefined);
    setLabel("");
    setDraft(undefined);
    returnFocus.current = undefined;
    setFind("");
    setShow("all");
    setSort("name");
    setNotice(undefined);
    setError(undefined);
    setBusy(true);
    if (role) void load(scope);
    return () => {
      controller.abort();
      active.current = null;
    };
    // A changed scope starts a fresh lifetime. Callbacks use latest.current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    source.projectId,
    source.selfUserId,
    source.auth.authorization,
    source.auth.csrfToken,
    source.archived,
    role,
  ]);

  useEffect(() => {
    const scope = active.current;
    if (!scope || !catalog?.counts.updating || busy || pending || error) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (!valid(scope) || operation.current) return;
      try {
        const next = await readKeywords(scope);
        if (!cancelled && valid(scope) && !operation.current) {
          setCatalog(next);
          // As in r7, the message goes once counting ends.
          if (!next.counts.updating) setNotice(undefined);
        }
      } catch (cause) {
        if (!cancelled && valid(scope) && !operation.current) {
          setCatalog(undefined);
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not refresh keyword counts.",
          );
        }
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, busy, pending, error]);

  async function save(command: KeywordCommand | KeywordReview) {
    const scope = active.current;
    if (!scope || !valid(scope) || operation.current || !scope.writable())
      return;
    operation.current = true;
    setBusy(true);
    setPending(command);
    setError(undefined);
    setNotice(undefined);
    let confirmed = false;
    try {
      let result: { keywordSetVersion: number; keyword?: ProjectKeyword };
      let message: (updating: boolean) => string;
      if ("suggestionId" in command) {
        const reviewed = await writeReview(scope, command);
        const { keywordSetVersion, keyword } = reviewed;
        result = { keywordSetVersion, ...(keyword ? { keyword } : {}) };
        message = (updating) => reviewNotice(reviewed, updating);
      } else {
        const written = await writeKeyword(scope, command);
        result = written;
        message = (updating) =>
          keywordSaveNotice(command, written.keyword, updating);
      }
      if (!valid(scope)) return;
      confirmed = true;
      setPending(undefined);
      if ("suggestionId" in command)
        returnFocus.current = "[data-kw-suggestions] button";
      else if (command.method === "POST") setLabel("");
      if (draft) closeDraft();
      setNotice(message(false));
      // A rejected suggestion changes no keyword.
      if (result.keyword) latest.current.source.onKeywordsChanged?.();
      const refreshed = await readKeywords(scope);
      if (valid(scope)) {
        const saved = result.keyword;
        const persisted = refreshed.keywords.find((k) => k.id === saved?.id);
        if (
          refreshed.keywordSetVersion < result.keywordSetVersion ||
          ("suggestionId" in command &&
            pendingSuggestions(refreshed).some(
              (s) => s.id === command.suggestionId,
            )) ||
          (saved &&
            (!persisted ||
              persisted.version < saved.version ||
              (refreshed.keywordSetVersion === result.keywordSetVersion &&
                !sameKeywordDetails(persisted, saved))))
        )
          throw new Error("Could not verify the persisted keyword.");
        setNotice(message(refreshed.counts.updating));
        if (
          saved &&
          persisted &&
          (persisted.version > saved.version ||
            !sameKeywordDetails(persisted, saved))
        )
          setNotice(
            "Saved, then changed in another session. Showing the latest list.",
          );
        setCatalog(refreshed);
      }
    } catch (cause) {
      if (!valid(scope)) return;
      setError(
        confirmed
          ? "Saved, but could not read the latest keyword list."
          : cause instanceof Error
            ? cause.message
            : "Could not save keyword.",
      );
      if (cause instanceof KeywordRequestError && cause.status === 403) {
        // A denied write must not let a successful read re-enable controls
        // using the role cached when the settings dialog was opened.
        setPending(undefined);
        setCatalog(undefined);
        latest.current.source.onKeywordPermissionDenied?.();
      } else if (confirmed) setCatalog(undefined);
      else if (
        cause instanceof KeywordRequestError &&
        !cause.retryable &&
        cause.status < 500
      ) {
        setPending(undefined);
        if (
          ("suggestionId" in command && cause.status !== 401) ||
          cause.code === "stale_change" ||
          cause.code === "phrase_owned" ||
          cause.code === "keyword_exists"
        ) {
          try {
            const refreshed = await readKeywords(scope);
            if (valid(scope)) {
              setCatalog(refreshed);
              if ("suggestionId" in command)
                setError(reviewConflict(command, refreshed, cause.message));
            }
          } catch {
            if (valid(scope)) setCatalog(undefined);
          }
        } else if (cause.status === 401) setCatalog(undefined);
      }
    } finally {
      if (valid(scope)) {
        operation.current = false;
        setBusy(false);
      }
    }
  }

  function openDraft(k?: ProjectKeyword) {
    if (operation.current || pending || !writable) return;
    returnFocus.current = k ? `[data-kw-act="${k.id}"]` : "[data-kw-details]";
    setError(undefined);
    setDraft(keywordDraft(label, k));
  }
  function closeDraft() {
    setDraft(undefined);
    setError(undefined);
  }
  const draftOpen = !!draft;
  const draftId = draft?.original?.id;
  useEffect(() => {
    if (draftOpen && !busy) formLabel.current?.focus();
    else if (!draftOpen && returnFocus.current && !busy) {
      (
        section.current?.querySelector<HTMLElement>(returnFocus.current) ??
        section.current?.querySelector<HTMLElement>(
          '[aria-label="Find keywords"]',
        )
      )?.focus();
      returnFocus.current = undefined;
    }
  }, [draftId, draftOpen, busy]);
  function submitDraft() {
    if (!catalog || !draft || !writable || operation.current || pending) return;
    try {
      if (!keywordDraftChanged(draft)) {
        closeDraft();
        return;
      }
      void save(detailsKeyword(catalog, draft, crypto.randomUUID()));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save keyword.",
      );
    }
  }
  function add() {
    if (!catalog || !writable || operation.current || pending || draft) return;
    try {
      const command = quickKeyword(
        catalog.projectId,
        label,
        crypto.randomUUID(),
      );
      void save(command);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Enter a keyword.");
    }
  }

  function toggle(keyword: ProjectKeyword) {
    if (!catalog || !writable || operation.current || pending) return;
    try {
      void save(toggleKeyword(catalog, keyword, crypto.randomUUID()));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not change keyword.",
      );
    }
  }

  function review(
    suggestion: ProjectKeywordSuggestion,
    action: "approve" | "reject",
  ) {
    if (!catalog || !writable || operation.current || pending || draft) return;
    returnFocus.current = `[data-kw-suggestion="${suggestion.id}"] [data-kw-review="${action}"]`;
    try {
      void save(
        reviewSuggestion(catalog, suggestion, action, crypto.randomUUID()),
      );
    } catch (cause) {
      returnFocus.current = undefined;
      setNotice(undefined);
      setError(
        cause instanceof Error ? cause.message : "Could not review suggestion.",
      );
    }
  }

  // Do not display old data during the render before effect cleanup.
  const current = active.current && valid(active.current) ? catalog : undefined;
  const loadVisibleCounts = useCallback(
    async (signal: AbortSignal) => {
      const scope = active.current;
      if (!scope || !valid(scope)) throw new Error("Settings closed.");
      const page = await readSourceKeywordHits(
        researchRequest({
          ...scope.auth,
          isCurrent: () => valid(scope),
        }),
        scope.projectId,
        {
          limit: 1,
          offset: 0,
          hidden: "exclude",
          selectedKeywordIds: [],
          sort: "date",
          direction: "desc",
        },
        signal,
      );
      if (!valid(scope)) throw new Error("Settings closed.");
      return page;
      // The current scope and exact catalog version own this reader.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [
      source.projectId,
      source.selfUserId,
      source.auth.authorization,
      source.auth.csrfToken,
      source.archived,
      role,
      current,
    ],
  );
  const visibleRead = useResearchRead(loadVisibleCounts, !!current, 0, true);
  const visibleCounts =
    !visibleRead.error &&
    visibleRead.data?.keywordSetVersion === current?.keywordSetVersion
      ? visibleRead.data
      : undefined;
  useEffect(() => {
    if (
      !current ||
      !visibleRead.data ||
      visibleRead.error ||
      visibleRead.data.keywordSetVersion <= current.keywordSetVersion ||
      operation.current ||
      pending ||
      draft
    )
      return;
    const scope = active.current;
    if (scope && valid(scope)) void load(scope);
    // Only a newly verified, different set can trigger a catalog refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleRead.data, current, pending, draft, visibleRead.error]);
  const visibleById = new Map(
    visibleCounts?.totals.map((total) => [total.keywordId, total]),
  );
  function visibleKeywordCount(k: ProjectKeyword) {
    const total = visibleById.get(k.id);
    if (!k.enabled) return keywordCount(k, false);
    if (!total) return visibleRead.error ? "Count unavailable" : "Counting…";
    const counted = {
      ...k,
      matchCount: total.occurrenceCount,
      sourceCount: total.sourceCount,
    };
    return keywordCount(
      counted,
      !!visibleCounts?.visiblePendingSourceCount,
      !!visibleCounts?.visibleErrorSourceCount,
    );
  }
  const locked = busy || Boolean(pending);
  const disabledReason = "Wait for the current keyword request to finish.";
  const disabled = {
    disabled: locked,
    "aria-description": locked ? disabledReason : undefined,
  };
  const counts = visibleCounts;
  const off = current?.keywords.filter((k) => !k.enabled).length ?? 0;
  // Only for people the server lets answer them.
  const suggestions = current && writable ? pendingSuggestions(current) : [];
  const rows = current
    ? visibleKeywords(
        {
          ...current,
          keywords: current.keywords.map((k) => ({
            ...k,
            matchCount: visibleById.get(k.id)?.occurrenceCount ?? 0,
          })),
        },
        find,
        show,
        sort,
      ).map((k) => current.keywords.find((original) => original.id === k.id)!)
    : [];
  const displayed =
    draft?.original && current && !rows.some((k) => k.id === draft.original!.id)
      ? [
          ...rows,
          ...current.keywords.filter((k) => k.id === draft.original!.id),
        ]
      : rows;
  const editForm = draft && writable && current && (
    <form
      className="ps-kw-form"
      data-kw-form="1"
      aria-label={
        draft.original ? `Edit “${draft.original.label}”` : "New keyword"
      }
      onSubmit={(event) => {
        event.preventDefault();
        submitDraft();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !locked) {
          event.stopPropagation();
          closeDraft();
        }
      }}
    >
      <strong>
        {draft.original ? `Edit “${draft.original.label}”` : "New keyword"}
      </strong>
      <label className="ps-field">
        <span className="ps-label">Keyword</span>
        <input
          ref={formLabel}
          data-kw-f-label="1"
          className="ps-text"
          maxLength={120}
          value={draft.label}
          onInput={(e) => setDraft({ ...draft, label: e.currentTarget.value })}
          {...disabled}
        />
      </label>
      <label className="ps-field">
        <span className="ps-label">Description · optional</span>
        <textarea
          className="ps-textarea"
          rows={2}
          maxLength={1000}
          value={draft.description}
          onInput={(e) =>
            setDraft({ ...draft, description: e.currentTarget.value })
          }
          {...disabled}
        />
      </label>
      <div
        className="ps-kw-form-aliases"
        role="group"
        aria-label="Also matches"
      >
        <span className="ps-label">Also matches · optional</span>
        <span className="ps-note">
          The keyword itself always matches. Add other spellings, plurals or the
          same idea in another language.
        </span>
        {draft.aliases
          .filter((a) => !a.implicit)
          .map((a, i) => {
            const patch = (change: Partial<typeof a>) =>
              setDraft({
                ...draft,
                aliases: draft.aliases.map((x) =>
                  x.key === a.key ? { ...x, ...change } : x,
                ),
              });
            const languages: [string, string][] = keywordLanguages.map(
              ([value, name]) => [value, name],
            );
            if (!languages.some(([value]) => value === a.language))
              languages.push([a.language, a.language]);
            return (
              <div
                className="ps-row ps-kw-alias"
                key={a.key}
                data-kw-f-alias={a.key}
              >
                <input
                  className="ps-text"
                  aria-label={`Phrase ${i + 1}`}
                  maxLength={160}
                  value={a.phrase}
                  onInput={(e) => patch({ phrase: e.currentTarget.value })}
                  disabled={locked || !a.enabled}
                  aria-description={
                    locked
                      ? disabledReason
                      : !a.enabled
                        ? "Restore this phrase to edit it."
                        : undefined
                  }
                />
                <select
                  className="ps-select"
                  aria-label={`Language for phrase ${i + 1}`}
                  value={a.language}
                  onChange={(e) => patch({ language: e.currentTarget.value })}
                  disabled={locked || !a.enabled}
                  aria-description={
                    locked
                      ? disabledReason
                      : !a.enabled
                        ? "Restore this phrase to edit it."
                        : undefined
                  }
                >
                  {languages.map(([value, name]) => (
                    <option key={value} value={value}>
                      {name}
                    </option>
                  ))}
                </select>
                <button
                  className="ps-btn"
                  type="button"
                  {...disabled}
                  aria-label={`${a.id ? (a.enabled ? "Disable" : "Restore") : "Remove"} phrase ${a.phrase || i + 1}`}
                  onClick={() =>
                    a.id
                      ? patch({ enabled: !a.enabled })
                      : setDraft({
                          ...draft,
                          aliases: draft.aliases.filter((x) => x.key !== a.key),
                        })
                  }
                >
                  {a.id ? (a.enabled ? "Disable" : "Restore") : "Remove"}
                </button>
              </div>
            );
          })}
        <button
          type="button"
          className="ps-btn"
          data-kw-f-addalias="1"
          {...disabled}
          onClick={() =>
            setDraft({
              ...draft,
              aliases: [
                ...draft.aliases,
                {
                  key: crypto.randomUUID(),
                  phrase: "",
                  language: "en",
                  enabled: true,
                },
              ],
            })
          }
        >
          + Add phrase
        </button>
      </div>
      {error && (
        <span className="ps-kw-form-error" role="alert">
          {error}
        </span>
      )}
      {error && pending && (
        <button
          type="button"
          className="ps-btn"
          disabled={busy}
          onClick={() => void save(pending)}
        >
          Retry save
        </button>
      )}
      <div className="ps-row">
        <button
          className="ps-btn ps-btn-gold"
          type="submit"
          data-kw-f-save="1"
          {...disabled}
        >
          {draft.original ? "Save keyword" : "Add keyword"}
        </button>
        <button
          className="ps-btn"
          type="button"
          onClick={closeDraft}
          data-kw-f-cancel="1"
          {...disabled}
        >
          Cancel
        </button>
        {draft.original?.enabled && (
          <button
            className="ps-btn ps-kw-disable"
            type="button"
            {...disabled}
            onClick={() => toggle(draft.original!)}
          >
            Disable keyword
          </button>
        )}
      </div>
    </form>
  );
  return (
    <section
      ref={section}
      className="ps-card"
      data-sub="keywords"
      tabIndex={-1}
    >
      <div className="ps-head">
        <span className="ps-title">Keywords</span>
        {current && (
          <span className="ps-kw-mono" data-kw-summary="1">
            {current.keywords.length}{" "}
            {current.keywords.length === 1 ? "keyword" : "keywords"}
            {off ? ` · ${off} disabled` : ""}
          </span>
        )}
      </div>
      <span className="ps-note">
        VERA marks these words in transcripts in Research, so the team can focus
        on what matters. They aren’t Labels: Labels are what people put on
        Library items. Matching ignores capitals and finds whole words and
        phrases; a phrase set to one language only matches transcripts in that
        language.
      </span>
      <div className="ps-kw-when">
        <strong>When it applies</strong>
        <span>
          Marks Research transcripts after it’s saved. Match counts update in
          the background.
        </span>
      </div>
      {!role && (
        <span role="status" className="ps-note">
          Reading project membership…
        </span>
      )}
      {role && !current && busy && (
        <span role="status" className="ps-note">
          Reading keywords…
        </span>
      )}
      {(notice ||
        counts?.visiblePendingSourceCount ||
        Boolean(counts?.visibleErrorSourceCount) ||
        !!visibleRead.error) && (
        <div role="status" className="ps-kw-status" data-kw-status="1">
          {notice && <span>{notice}</span>}
          {!!counts?.visiblePendingSourceCount && (
            <span className="ps-note">
              Updating match counts. Counts show completed current sources.
            </span>
          )}
          {!!counts?.visibleErrorSourceCount && (
            <span className="ps-note">
              Could not count {counts.visibleErrorSourceCount} sources.
            </span>
          )}
          {visibleRead.error && (
            <span className="ps-note">
              Could not read current Sources counts.
            </span>
          )}
        </div>
      )}
      {error && (!draft || !current) && (
        <div className="ps-failed">
          <span role="alert">{error}</span>
          {pending && writable ? (
            <div className="ps-row">
              <button
                type="button"
                className="ps-btn"
                disabled={busy}
                aria-description={busy ? disabledReason : undefined}
                onClick={() => void save(pending)}
              >
                Retry save
              </button>
            </div>
          ) : (
            !current &&
            role && (
              <div className="ps-row">
                <button
                  type="button"
                  className="ps-btn"
                  disabled={busy}
                  aria-description={busy ? disabledReason : undefined}
                  onClick={() => active.current && void load(active.current)}
                >
                  Retry reading
                </button>
              </div>
            )
          )}
        </div>
      )}
      {current && writable && (
        <form
          className="ps-row ps-kw-quick"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <input
            className="ps-text"
            type="text"
            aria-label="New keyword"
            data-kw-quick="1"
            placeholder="Add a keyword, like rip current"
            value={label}
            onInput={(event) => setLabel(event.currentTarget.value)}
            {...disabled}
            disabled={locked || !!draft}
            aria-description={
              locked
                ? disabledReason
                : draft
                  ? "Finish or cancel the open keyword form first."
                  : undefined
            }
          />
          <button
            className="ps-btn ps-btn-gold"
            type="submit"
            data-kw-add="1"
            {...disabled}
            disabled={locked || !!draft}
            aria-description={
              locked
                ? disabledReason
                : draft
                  ? "Finish or cancel the open keyword form first."
                  : undefined
            }
          >
            Add
          </button>
          <button
            className="ps-btn"
            type="button"
            data-kw-details="1"
            {...disabled}
            disabled={locked || !!draft}
            aria-description={
              locked
                ? disabledReason
                : draft
                  ? "Finish or cancel the open keyword form first."
                  : undefined
            }
            onClick={() => openDraft()}
          >
            Add with details…
          </button>
        </form>
      )}
      {draft && !draft.original && editForm}
      {current && suggestions.length > 0 && (
        <div className="ps-stack" data-kw-suggestions="1">
          <span className="ps-label">
            Suggested by the team · {suggestions.length}
          </span>
          <ul className="ps-kw-list" aria-label="Suggested keywords">
            {suggestions.map((s) => (
              <li key={s.id} data-kw-suggestion={s.id}>
                <div className="ps-kw-description">
                  <span className="ps-kw-label">
                    <strong>{suggestionKeywordLabel(current, s)}</strong>
                    {current.keywords.some(
                      (k) => k.id === s.keywordId && !k.enabled,
                    ) && <span className="ps-kw-disabled">Disabled</span>}
                  </span>
                  <span className="ps-note">
                    {s.keywordId
                      ? "New phrase for this keyword: "
                      : "New keyword, matches: "}
                    {s.phrase} ({keywordLanguageName(s.language)}) · from{" "}
                    {s.proposedBy.displayName}
                  </span>
                  {s.proposedDescription && (
                    <span className="ps-note ps-kw-row-description">
                      {s.proposedDescription}
                    </span>
                  )}
                  {s.rationale && (
                    <span className="ps-note ps-kw-row-description">
                      Why: {s.rationale}
                    </span>
                  )}
                </div>
                <div className="ps-row ps-kw-actions">
                  {(["approve", "reject"] as const).map((action) => {
                    const name = action === "approve" ? "Approve" : "Reject";
                    return (
                      <button
                        key={action}
                        type="button"
                        className="ps-btn"
                        data-kw-review={action}
                        aria-label={`${name} ${s.phrase}`}
                        onClick={() => review(s, action)}
                        disabled={locked || !!draft}
                        aria-description={
                          locked
                            ? disabledReason
                            : draft
                              ? "Finish or cancel the open keyword form first."
                              : undefined
                        }
                      >
                        {name}
                      </button>
                    );
                  })}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {current && (
        <div className="ps-row ps-kw-filter">
          <input
            type="search"
            className="ps-text"
            aria-label="Find keywords"
            placeholder="Find a keyword or phrase"
            value={find}
            onInput={(e) => setFind(e.currentTarget.value)}
          />
          <select
            className="ps-select"
            aria-label="Show keywords"
            value={show}
            onChange={(e) => setShow(e.currentTarget.value as KeywordShow)}
          >
            <option value="all">All ({current.keywords.length})</option>
            <option value="on">
              Enabled ({current.keywords.length - off})
            </option>
            <option value="off">Disabled ({off})</option>
          </select>
          <select
            className="ps-select"
            aria-label="Sort keywords"
            value={sort}
            onChange={(e) => setSort(e.currentTarget.value as KeywordSort)}
          >
            <option value="name">Name A–Z</option>
            <option value="most">Most matches</option>
            <option value="fewest">Fewest matches</option>
          </select>
        </div>
      )}
      {current && (find.trim() || show !== "all") && (
        <span className="ps-note" role="status">
          Showing {rows.length} of {current.keywords.length}
          {find.trim() ? ` · matching “${find.trim()}”` : ""}
        </span>
      )}
      {current &&
        (displayed.length ? (
          <ul className="ps-kw-list" aria-label="Keywords" data-kw-list="1">
            {displayed.map((k) => (
              <li
                key={k.id}
                data-kw-row={k.id}
                data-kw-disabled={!k.enabled || undefined}
              >
                <div className="ps-kw-description">
                  <span className="ps-kw-label">
                    <strong data-kw-label="1">{k.label}</strong>
                    {!k.enabled && (
                      <span className="ps-kw-disabled">Disabled</span>
                    )}
                  </span>
                  {k.aliases.some(
                    (a) =>
                      a.language !== "mul" ||
                      a.normalizedPhrase !==
                        normalizeProjectKeywordPhrase(k.label),
                  ) && (
                    <span className="ps-note">
                      Also matches:{" "}
                      {k.aliases
                        .filter(
                          (a) =>
                            a.language !== "mul" ||
                            a.normalizedPhrase !==
                              normalizeProjectKeywordPhrase(k.label),
                        )
                        .map(
                          (a) =>
                            a.phrase +
                            (a.language === "mul"
                              ? ""
                              : ` (${keywordLanguageName(a.language)})`) +
                            (a.enabled ? "" : " · disabled"),
                        )
                        .join(" · ")}
                    </span>
                  )}
                  {k.description && (
                    <span className="ps-note ps-kw-row-description">
                      {k.description}
                    </span>
                  )}
                </div>
                <div className="ps-row ps-kw-actions">
                  {k.enabled &&
                  (visibleById.get(k.id)?.occurrenceCount ?? 0) > 0 &&
                  source.onOpenKeywordSources ? (
                    <button
                      type="button"
                      className="ps-kw-count ps-kw-mono"
                      data-kw-count={k.id}
                      aria-label={`Open Research filtered to “${k.label}”: ${visibleKeywordCount(k)}`}
                      disabled={!!draft || locked}
                      onClick={() => {
                        if (active.current && valid(active.current))
                          source.onOpenKeywordSources?.(k);
                      }}
                    >
                      {visibleKeywordCount(k)}
                    </button>
                  ) : (
                    <span className="ps-kw-mono ps-kw-count-plain">
                      {visibleKeywordCount(k)}
                    </span>
                  )}
                  {writable && (
                    <button
                      type="button"
                      className="ps-btn"
                      data-kw-act={k.id}
                      aria-label={`${k.enabled ? "Edit" : "Restore"} ${k.label}`}
                      onClick={() => (k.enabled ? openDraft(k) : toggle(k))}
                      {...disabled}
                      disabled={locked || !!draft}
                      aria-description={
                        locked
                          ? disabledReason
                          : draft
                            ? "Finish or cancel the open keyword form first."
                            : undefined
                      }
                    >
                      {k.enabled ? "Edit" : "Restore"}
                    </button>
                  )}
                </div>
                {draft?.original?.id === k.id && editForm}
              </li>
            ))}
          </ul>
        ) : current.keywords.length ? (
          <span role="status" className="ps-note">
            {find.trim()
              ? `No keywords match “${find.trim()}”.`
              : "No keywords match this filter."}
          </span>
        ) : (
          <div data-kw-empty="1" className="ps-kw-empty">
            <strong>No keywords yet</strong>
            <span className="ps-note">
              {writable
                ? "Add the words and phrases the team should watch for, like a place, a person or an idea. A plain list is enough; descriptions and other phrases are optional."
                : "A Producer can add the words and phrases the team should watch for."}
            </span>
          </div>
        ))}
    </section>
  );
}
