import { useEffect, useRef, useState } from "react";
import {
  normalizeProjectKeywordPhrase,
  type ProjectKeyword,
  type ProjectKeywordCatalog,
  type ProjectRole,
} from "@research-video/contracts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";
import {
  canEditKeywords,
  keywordCount,
  KeywordRequestError,
  quickKeyword,
  readKeywords,
  toggleKeyword,
  visibleKeywords,
  writeKeyword,
  type KeywordCommand,
  type KeywordScope,
} from "./project-keywords-model.ts";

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
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pending, setPending] = useState<KeywordCommand>();
  const writable = canEditKeywords(role, source.archived);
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
        if (!cancelled && valid(scope) && !operation.current) setCatalog(next);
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

  async function save(command: KeywordCommand) {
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
      const result = await writeKeyword(scope, command);
      if (!valid(scope)) return;
      confirmed = true;
      setPending(undefined);
      if (command.method === "POST") setLabel("");
      setNotice(
        command.method === "POST"
          ? `Added ${result.keyword.label}.`
          : `${result.keyword.label} ${result.keyword.enabled ? "enabled" : "disabled"}.`,
      );
      latest.current.source.onKeywordsChanged?.();
      const refreshed = await readKeywords(scope);
      if (valid(scope)) {
        const persisted = refreshed.keywords.find(
          (k) => k.id === result.keyword.id,
        );
        if (
          refreshed.keywordSetVersion < result.keywordSetVersion ||
          !persisted ||
          persisted.version < result.keyword.version ||
          (persisted.version === result.keyword.version &&
            (persisted.label !== result.keyword.label ||
              persisted.enabled !== result.keyword.enabled))
        )
          throw new Error("Could not verify the persisted keyword.");
        if (persisted.version > result.keyword.version)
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
      if (confirmed) setCatalog(undefined);
      else if (
        cause instanceof KeywordRequestError &&
        !cause.retryable &&
        cause.status < 500
      ) {
        setPending(undefined);
        if (
          cause.code === "stale_change" ||
          cause.code === "phrase_owned" ||
          cause.code === "keyword_exists"
        ) {
          try {
            const refreshed = await readKeywords(scope);
            if (valid(scope)) setCatalog(refreshed);
          } catch {
            if (valid(scope)) setCatalog(undefined);
          }
        } else if (cause.status === 401 || cause.status === 403)
          setCatalog(undefined);
      }
    } finally {
      if (valid(scope)) {
        operation.current = false;
        setBusy(false);
      }
    }
  }

  function add() {
    if (!catalog || !writable || operation.current || pending) return;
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

  // Do not display old data during the render before effect cleanup.
  const current = active.current && valid(active.current) ? catalog : undefined;
  const locked = busy || Boolean(pending);
  const disabledReason = "Wait for the current keyword request to finish.";
  const disabled = {
    disabled: locked,
    "aria-description": locked ? disabledReason : undefined,
  };
  const counts = current?.counts;
  const off = current?.keywords.filter((k) => !k.enabled).length ?? 0;
  return (
    <section className="ps-card" data-sub="keywords" tabIndex={-1}>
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
        counts?.updating ||
        Boolean(counts?.failedSourceCount) ||
        Boolean(counts?.notCurrentSourceCount)) && (
        <div role="status" className="ps-kw-status" data-kw-status="1">
          {notice && <span>{notice}</span>}
          {counts?.updating && (
            <span className="ps-note">
              Updating match counts. Until it finishes, counts show the last
              scan.
            </span>
          )}
          {!!counts?.failedSourceCount && (
            <span className="ps-note">
              Could not count {counts.failedSourceCount} sources.
            </span>
          )}
          {!!counts?.notCurrentSourceCount && (
            <span className="ps-note">
              Counts are not current for {counts.notCurrentSourceCount} sources.
            </span>
          )}
        </div>
      )}
      {error && (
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
          />
          <button
            className="ps-btn ps-btn-gold"
            type="submit"
            data-kw-add="1"
            {...disabled}
          >
            Add
          </button>
        </form>
      )}
      {current &&
        (current.keywords.length ? (
          <ul className="ps-kw-list" aria-label="Keywords" data-kw-list="1">
            {visibleKeywords(current).map((k) => (
              <li key={k.id} data-kw-row={k.id}>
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
                        .map((a) => a.phrase + (a.enabled ? "" : " (disabled)"))
                        .join(", ")}
                    </span>
                  )}
                  {k.description && (
                    <span className="ps-note">{k.description}</span>
                  )}
                </div>
                <div className="ps-row ps-kw-actions">
                  <span className="ps-kw-mono">
                    {keywordCount(k, current.counts.updating)}
                  </span>
                  {writable && (
                    <button
                      type="button"
                      className="ps-btn"
                      data-kw-act={k.id}
                      aria-label={`${k.enabled ? "Disable" : "Enable"} ${k.label}`}
                      onClick={() => toggle(k)}
                      {...disabled}
                    >
                      {k.enabled ? "Disable" : "Enable"}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div data-kw-empty="1" className="ps-kw-empty">
            <strong>No keywords yet</strong>
            <span className="ps-note">
              {writable
                ? "Add a keyword to mark it in Research transcripts."
                : "The Producers haven’t added any keywords."}
            </span>
          </div>
        ))}
    </section>
  );
}
