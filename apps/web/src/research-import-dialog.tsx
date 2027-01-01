import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  DialogImportRequest,
  DialogImportReceipt,
  DialogImportSearchPage,
  DialogImportSearchQuery,
} from "@research-video/contracts";
import {
  checkImport,
  definitiveImportRefusal,
  eligible,
  freezeImport,
  importKey,
  rowKey,
  searchImport,
  submitImport,
  writable,
  type ImportScope,
  type ImportRow,
} from "./research-import-data.ts";
import {
  mergeRows,
  rangeRows,
  receiptMessage,
  reconcileTicks,
  tickRows,
  tickSummary,
  type Ticks,
} from "./research-import-state.ts";
import { wrapDialogTab } from "./dialog-focus.ts";
import { addedDay, kindLabel, sourceRowData } from "./source-row-data.ts";
import { useLibraryThumbnailVisibility } from "./library-thumbnail-visibility.ts";
import {
  libraryRowText,
  libraryKindName,
} from "./lifted/library-row-values.ts";
import {
  projectPath,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { requireCurrentResponse } from "./browser-api.ts";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import {
  pendingImportKey,
  type PendingImport,
} from "./research-import-data.ts";
import { clipTimeLabel } from "./lifted/library-detail-values.ts";
import "./research-import-dialog.css";

export type ImportFilters = Pick<
  DialogImportSearchQuery,
  "originProjectId" | "kind" | "logger" | "sort" | "q"
>;
export const initialImportFilters: ImportFilters = { sort: "new" };
export type ResearchImportDialogProps = ImportScope & {
  projectName: string;
  filters: ImportFilters;
  onFilters: (filters: ImportFilters) => void;
  onClose: () => void;
  /** Phase 4 owns the exact imported target view and toast. */
  onImported: (receipt: DialogImportReceipt) => void;
  refreshRevision?: number;
  /** An import this person sent before the connection dropped, still unanswered. */
  pending?: DialogImportRequest | undefined;
};

type Phase =
  | "search"
  | "importing"
  | "checking"
  | "unknown"
  | "retry-unknown"
  | "failed"
  | "result";
const roleName = {
  owner: "Producer",
  administrator: "Producer",
  editor: "Editor",
  researcher: "Researcher",
  viewer: "Viewer",
};
const sourceTitle = (r: ImportRow) =>
  r.source.bibliography.title?.value ??
  r.source.bibliography.url?.value ??
  r.source.sourceIdentity?.canonicalUrl ??
  kindLabel(r.source);

function RowThumbnail({ kind }: { kind: ImportRow["item"]["kind"] }) {
  switch (kind) {
    case "clip":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="#8fb8d6">
          <path d="M4 2.5v9l7-4.5z" />
        </svg>
      );
    case "still":
      return (
        <svg
          width="22"
          height="18"
          viewBox="0 0 22 18"
          fill="none"
          stroke="#7cc3ca"
          strokeWidth="1.5"
        >
          <rect x="1" y="1" width="20" height="16" rx="2" />
          <circle cx="7" cy="6.5" r="1.8" />
          <path d="M2 15l6-6 4 4 3-3 5 5" />
        </svg>
      );
    case "audio":
      return (
        <svg
          width="30"
          height="18"
          viewBox="0 0 30 18"
          fill="none"
          stroke="#c3c8d0"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M2 7v4M6 4v10M10 8v2M14 2v14M18 6v6M22 3v12M26 7v4" />
        </svg>
      );
    case "quote":
      return <span>“</span>;
  }
}

const localSource = (r: ImportRow) =>
  "localFile" in r.source.details && !!r.source.details.localFile;
const rowStatus = (r: ImportRow) =>
  r.copyStatus === "already"
    ? "Already in this Library"
    : r.copyStatus === "earlier"
      ? "An earlier version is in this Library."
      : localSource(r)
        ? "This imports as a record; on a Mac without the file it shows Source unavailable."
        : "";

function PreviewPicture({
  row,
  request,
  thumbnail = false,
  enabled = true,
}: {
  row: ImportRow;
  request: ResearchRequest;
  thumbnail?: boolean;
  enabled?: boolean;
}) {
  const path = !enabled
    ? undefined
    : row.item.kind === "still"
      ? projectPath(row.project.id) +
        "/stills/" +
        encodeURIComponent(row.item.id) +
        (thumbnail ? "/assets/thumbnail" : "/assets/display")
      : !thumbnail &&
          row.item.kind === "quote" &&
          row.source.kind !== "pdf" &&
          row.source.kind !== "offline"
        ? projectPath(row.project.id) +
          "/library-reference-pictures/quote/" +
          encodeURIComponent(row.item.id) +
          "/display"
        : undefined;
  const pictureIdentity = useMemo(
    () => ({ path, request, version: row.item.version }),
    [path, request, row.item.version],
  );
  const [picture, setPicture] = useState<{
    identity: typeof pictureIdentity;
    url: string;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      try {
        const response = await request(path, {
          signal: controller.signal,
          cache: "no-store",
        });
        requireCurrentResponse(response);
        if (
          !response.ok ||
          !response.headers
            .get("content-type")
            ?.match(/^image\/(png|jpeg|webp)(?:;|$)/u)
        )
          return;
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        requireCurrentResponse(response);
        url = URL.createObjectURL(blob);
        setPicture({ identity: pictureIdentity, url });
      } catch {
        /* Read-only metadata remains available. */
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, request, pictureIdentity]);
  return picture?.identity === pictureIdentity ? (
    <img
      className={thumbnail ? "ri-row-picture" : "ri-preview-picture"}
      src={picture.url}
      alt={thumbnail ? "" : libraryRowText(row.item)}
    />
  ) : null;
}

/** Identity changes remount the entire controller, including ticks and pending receipts. */
export function ResearchImportDialog(props: ResearchImportDialogProps) {
  return (
    <ImportDialog
      key={JSON.stringify([props.actorId, props.targetProjectId])}
      {...props}
    />
  );
}

function ImportDialog({
  request,
  actorId,
  targetProjectId,
  projectName,
  filters,
  onFilters,
  onClose,
  onImported,
  refreshRevision,
  pending,
}: ResearchImportDialogProps) {
  const scope = useMemo(
    () => ({ request, actorId, targetProjectId }),
    [request, actorId, targetProjectId],
  );
  const [page, setPage] = useState<DialogImportSearchPage>();
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [ticks, setTicks] = useState<Ticks>(new Map());
  const [showTicked, setShowTicked] = useState(false);
  const [previewKey, setPreviewKey] = useState<string>();
  const [phase, setPhase] = useState<Phase>(pending ? "unknown" : "search");
  const [banner, setBanner] = useState<{ lead: string; detail?: string }>();
  const [lost, setLost] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchError, setSearchError] = useState("");
  const [revision, setRevision] = useState(0);
  const [loadedScope, setLoadedScope] = useState<ImportScope>();
  const dialog = useRef<HTMLDialogElement>(null);
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null);
  const thumbnailVisible = useLibraryThumbnailVisibility(listElement, true);
  const searchInput = useRef<HTMLInputElement>(null);
  const previewTitle = useRef<HTMLHeadingElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const focusSearch = useRef(false);
  const focusImport = useRef(false);
  const focusRow = useRef<string | undefined>(undefined);
  const anchor = useRef<string | undefined>(undefined);
  const active = useRef(false);
  const currentScope = useRef(scope);
  const readController = useRef<AbortController | undefined>(undefined);
  const searchInFlight = useRef<AbortController | undefined>(undefined);
  const operation = useRef<DialogImportRequest | undefined>(undefined);
  // A dropped connection hides the whole page. Only what this registry holds
  // comes back, and only to the same account after a fresh access check, so
  // it holds the import's identity and none of its words.
  const drafts = useContext(ProjectDraftContext);
  const release = useRef<(() => void) | undefined>(undefined);
  const resumeScope = useRef(scope);
  const resumeSearch = useRef(false);
  const running = useRef(false);
  const currentPage = useRef<DialogImportSearchPage | undefined>(undefined);
  const lastQuery = useRef<string | undefined>(undefined);
  const lastSearchText = useRef<string | undefined>(undefined);
  const frozen = phase === "unknown" || phase === "retry-unknown";
  const busy = phase === "importing" || phase === "checking";
  const locked = busy || frozen;
  const ready = loadedScope === scope && !!page;
  const currentRole = ready ? page.targetRole : "viewer";
  const visible = ready
    ? showTicked
      ? [...ticks.values()]
          .map((t) => t.row)
          .sort((a, b) => {
            const primary =
              filters.sort === "src"
                ? sourceTitle(a).localeCompare(sourceTitle(b))
                : filters.sort === "proj"
                  ? a.project.name.localeCompare(b.project.name)
                  : filters.sort === "old"
                    ? a.item.createdAt.localeCompare(b.item.createdAt)
                    : b.item.createdAt.localeCompare(a.item.createdAt);
            return primary || rowKey(a).localeCompare(rowKey(b));
          })
      : rows
    : [];
  const preview =
    ready && previewKey
      ? visible.find((r) => rowKey(r) === previewKey)
      : undefined;
  const previewSource = preview
    ? sourceRowData(preview.source, sourceTitle(preview), [])
    : undefined;
  const summary = tickSummary(ticks, rows);
  const resultProjectCount = new Set(visible.map((row) => row.project.id)).size;
  const selectedProject = page?.projects.find(
    (p) => p.id === filters.originProjectId,
  );
  const noProjects = ready && !page.projects.length;
  const emptyText = showTicked
    ? "Nothing is ticked"
    : filters.q?.trim()
      ? `No items match “${filters.q.trim()}” in ${selectedProject?.name ?? "your other projects"}`
      : "No items match these filters";
  const importable = visible.filter((r) => eligible(r, currentRole));
  const allOn =
    importable.length > 0 && importable.every((r) => ticks.has(rowKey(r)));
  const scopeIsCurrent = () => active.current && currentScope.current === scope;

  function hold(body: DialogImportRequest) {
    operation.current = body;
    release.current?.();
    const draft: PendingImport = { body, filters };
    release.current = drafts?.bind(
      pendingImportKey(actorId, targetProjectId),
      draft,
      "Import from other projects",
    );
  }
  function settle() {
    operation.current = undefined;
    release.current?.();
    release.current = undefined;
  }

  useLayoutEffect(() => {
    active.current = true;
    currentScope.current = scope;
    operation.current = undefined;
    running.current = false;
    currentPage.current = undefined;
    lastQuery.current = undefined;
    lastSearchText.current = undefined;
    focusSearch.current = false;
    focusImport.current = false;
    focusRow.current = undefined;
    setPage(undefined);
    setRows([]);
    setTicks(new Map());
    setPreviewKey(undefined);
    setShowTicked(false);
    setPhase("search");
    setBanner(undefined);
    setLost([]);
    setLoadedScope(undefined);
    // Only the scope it was reopened for, never a later one, takes it over.
    const resumed = resumeScope.current === scope ? pending : undefined;
    resumeSearch.current = !!resumed;
    if (resumed) {
      hold(resumed);
      drafts?.consume(pendingImportKey(actorId, targetProjectId));
      focusImport.current = true;
      setPhase("unknown");
      setBanner({
        lead: "VERA lost its connection before it heard back. The import may have finished.",
        detail: "Check again to find out. Checking never adds anything twice.",
      });
    }
    return () => {
      active.current = false;
      readController.current?.abort();
      release.current?.();
      release.current = undefined;
    };
  }, [scope]);

  useLayoutEffect(() => {
    const node = dialog.current;
    const previous = document.activeElement as HTMLElement | null;
    node?.showModal();
    searchInput.current?.focus();
    return () => {
      node?.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => {
    if (preview) previewTitle.current?.focus();
  }, [previewKey, !!preview]);

  // Restore focus only after React has committed the enabled control.
  useLayoutEffect(() => {
    if (
      focusSearch.current &&
      searchInput.current &&
      !searchInput.current.disabled
    ) {
      focusSearch.current = false;
      searchInput.current.focus();
    }
    if (focusImport.current && !busy) {
      const button = importButton.current;
      if (button && !button.disabled) {
        focusImport.current = false;
        button.focus();
      } else if (!loading) {
        // Access or all ticks may have been removed. Never focus an inert button.
        focusImport.current = false;
        (searchInput.current && !searchInput.current.disabled
          ? searchInput.current
          : dialog.current?.querySelector<HTMLButtonElement>("[data-imp-close]")
        )?.focus();
      }
    }
    if (focusRow.current && !preview) {
      const key = focusRow.current;
      focusRow.current = undefined;
      Array.from(
        dialog.current?.querySelectorAll<HTMLButtonElement>(
          "[data-res-open]",
        ) ?? [],
      )
        .find((b) => b.dataset.resOpen === key)
        ?.focus();
    }
  });

  function resetResults() {
    if (locked) return;
    focusSearch.current = true;
    onFilters(initialImportFilters);
    setShowTicked(false);
    setPreviewKey(undefined);
    anchor.current = undefined;
    // In the already-unfiltered empty state React may otherwise bail out.
    setRevision((r) => r + 1);
  }

  function closePreview() {
    focusRow.current = previewKey;
    setPreviewKey(undefined);
  }

  function applyMembership(next: DialogImportSearchPage, reconcile = true) {
    const before = currentPage.current;
    const removed =
      before?.projects.filter(
        (p) => !next.projects.some((n) => n.id === p.id),
      ) ?? [];
    if (removed.length)
      setLost((old) => [...new Set([...old, ...removed.map((p) => p.name)])]);
    currentPage.current = next;
    setPage(next);
    setLoadedScope(scope);
    setRows((old) =>
      old
        .filter((r) => next.projects.some((p) => p.id === r.project.id))
        .map((r) => {
          const project = next.projects.find((p) => p.id === r.project.id)!;
          return {
            ...r,
            project,
            canImport:
              r.canImport &&
              writable(project.role) &&
              writable(next.targetRole),
          };
        }),
    );
    if (reconcile) setTicks((old) => reconcileTicks(old, next));
    else
      setTicks((old) => {
        // A pending operation's exact request is retained separately. Do not retain
        // display data for a revoked origin or target, even in the uncertain state.
        return reconcileTicks(old, { ...next, results: [] });
      });
    setPreviewKey((key) =>
      key && removed.some((p) => JSON.parse(key)[0] === p.id.toLowerCase())
        ? undefined
        : key,
    );
  }

  // Every page is independently authorized. Load all bounded pages before
  // offering Tick all, and never treat an interrupted partial read as complete.
  useEffect(() => {
    if ((locked && !resumeSearch.current) || running.current) return;
    const controller = new AbortController();
    readController.current = controller;
    searchInFlight.current = controller;
    const valid = () =>
      scopeIsCurrent() && !controller.signal.aborted && !running.current;
    const query = { ...filters, q: filters.q?.trim() || undefined, limit: 100 };
    const queryKey = JSON.stringify([
      query.originProjectId,
      query.kind,
      query.logger,
      query.sort,
      query.q,
    ]);
    const refreshing = lastQuery.current === queryKey;
    // Polling a completed query should not announce a fresh search or disable
    // a valid selection. The submit path still rechecks current access.
    const quiet = refreshing && ready && !loading && !searchError;
    if (!quiet) setLoading(true);
    setSearchError("");
    if (!refreshing) {
      setRows([]);
      setPreviewKey(undefined);
      anchor.current = undefined;
    }
    const runSearch = async () => {
      if (!valid()) return;
      lastSearchText.current = query.q ?? "";
      try {
        let offset = 0,
          loggerOffset = 0,
          hasMore = true,
          hasMoreLoggers = true;
        let results: ImportRow[] = [];
        let loggers: DialogImportSearchPage["loggers"] = [];
        let membershipKey: string | undefined;
        while (hasMore || hasMoreLoggers) {
          const next = await searchImport(
            scope,
            { ...query, offset, loggerOffset },
            controller.signal,
          );
          if (!valid()) return;
          const nextKey = JSON.stringify(
            next.projects.map((p) => [p.id, p.role, p.name]).sort(),
          );
          if (membershipKey !== undefined && membershipKey !== nextKey) {
            applyMembership(next);
            throw new Error("Project access changed during search. Try again.");
          }
          membershipKey = nextKey;
          const allowed = new Set(next.projects.map((p) => p.id));
          results = results.filter((r) => allowed.has(r.project.id));
          if (hasMore) results = mergeRows(results, next.results);
          if (hasMoreLoggers)
            loggers = [
              ...new Map(
                [...loggers, ...next.loggers].map((l) => [l.id, l]),
              ).values(),
            ];
          applyMembership(next);
          if (!refreshing || !next.hasMore)
            setRows(
              results.map((r) => {
                const project = next.projects.find(
                  (p) => p.id === r.project.id,
                )!;
                return {
                  ...r,
                  project,
                  canImport:
                    r.canImport &&
                    writable(project.role) &&
                    writable(next.targetRole),
                };
              }),
            );
          // Options on earlier pages can become stale after access changes.
          if (next.projects.length === 0) loggers = [];
          setPage({ ...next, loggers });
          hasMore = hasMore && next.hasMore;
          hasMoreLoggers = hasMoreLoggers && next.hasMoreLoggers;
          if (hasMore) offset += 100;
          if (hasMoreLoggers) loggerOffset += 100;
          if (offset > 100000 || loggerOffset > 100000)
            throw new Error("Too many results. Narrow your search.");
        }
        if (valid()) {
          lastQuery.current = queryKey;
          if (resumeSearch.current) {
            resumeSearch.current = false;
            const sent = new Set(
              operation.current?.items.map((i) =>
                importKey(i.originProjectId, i.itemId),
              ),
            );
            const role = currentPage.current?.targetRole ?? "viewer";
            setTicks((old) =>
              tickRows(
                old,
                results.filter((r) => sent.has(rowKey(r))),
                role,
                true,
              ),
            );
          }
        }
      } catch (error) {
        if (!valid()) return;
        // Failed authorization/read cannot leave stale cards or preview visible.
        setRows([]);
        setPage(undefined);
        setPreviewKey(undefined);
        if (
          error instanceof ResearchRequestError &&
          [401, 403, 404].includes(error.status)
        ) {
          setTicks(new Map());
          currentPage.current = undefined;
        }
        setSearchError("Could not search other projects. Try again.");
      } finally {
        if (searchInFlight.current === controller)
          searchInFlight.current = undefined;
        if (valid()) setLoading(false);
      }
    };
    // Match the ordinary Library search debounce. A changed query clears old
    // results immediately, but only the settled text starts network paging.
    const debounce =
      lastSearchText.current !== undefined &&
      lastSearchText.current !== (query.q ?? "");
    const timer = debounce
      ? window.setTimeout(() => void runSearch(), 220)
      : undefined;
    if (!debounce) void runSearch();
    return () => {
      controller.abort();
      if (searchInFlight.current === controller)
        searchInFlight.current = undefined;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [
    scope,
    filters.originProjectId,
    filters.kind,
    filters.logger,
    filters.sort,
    filters.q,
    revision,
    refreshRevision,
    locked,
  ]);

  useEffect(() => {
    if (busy) return;
    const timer = window.setInterval(() => {
      if (!running.current && !searchInFlight.current && (!loading || frozen))
        setRevision((r) => r + 1);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [busy, frozen, loading]);

  // Unknown is not permission to retain revoked display data. Recheck membership
  // while the pending command stays frozen; only an explicit Check again/Retry
  // may query its status or dispatch it.
  useEffect(() => {
    if (!frozen || running.current || resumeSearch.current) return;
    const controller = new AbortController();
    readController.current = controller;
    void searchImport(scope, { limit: 1 }, controller.signal)
      .then((next) => {
        if (!scopeIsCurrent() || controller.signal.aborted || running.current)
          return;
        applyMembership(next, false);
      })
      .catch((error) => {
        if (!scopeIsCurrent() || controller.signal.aborted || running.current)
          return;
        if (
          error instanceof ResearchRequestError &&
          [401, 403, 404].includes(error.status)
        ) {
          setRows([]);
          setPage(undefined);
          setPreviewKey(undefined);
          setTicks(new Map());
          currentPage.current = undefined;
        }
      });
    return () => controller.abort();
  }, [scope, frozen, revision, refreshRevision]);

  function toggle(row: ImportRow, shift = false) {
    if (locked || !ready || !eligible(row, currentRole)) return;
    const key = rowKey(row);
    const selection = shift ? rangeRows(visible, anchor.current, key) : [row];
    setTicks((old) => tickRows(old, selection, currentRole, !old.has(key)));
    anchor.current = key;
    setBanner(undefined);
    setPhase("search");
  }

  function close() {
    if (running.current) {
      setBanner({ lead: "The import can’t be stopped partway." });
      return;
    }
    onClose();
  }

  function update(patch: Partial<ImportFilters>) {
    if (locked) return;
    onFilters({ ...filters, ...patch });
  }

  async function refreshMembership(controller: AbortController) {
    const next = await searchImport(scope, { limit: 1 }, controller.signal);
    if (!scopeIsCurrent()) throw new Error("Import scope changed.");
    applyMembership(next, false);
    return next;
  }

  async function actOnImport(mode: "submit" | "check" | "retry") {
    if (
      running.current ||
      (mode === "submit" && (!ready || !writable(currentRole)))
    )
      return;
    if (
      mode === "submit" &&
      (!summary.canSubmit || loading || searchError || frozen)
    )
      return;
    const body =
      mode === "submit"
        ? freezeImport(
            [...ticks.values()].map((t) => t.selection),
            crypto.randomUUID(),
          )
        : operation.current;
    if (!body) return;
    running.current = true;
    focusImport.current = true;
    hold(body);
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    setPhase(mode === "check" ? "checking" : "importing");
    setBanner(undefined);
    let dispatched = false;
    let received = false;
    try {
      const membership = await refreshMembership(controller);
      if (
        !writable(membership.targetRole) ||
        body.items.some(
          (i) =>
            !membership.projects.some(
              (p) => p.id === i.originProjectId && writable(p.role),
            ),
        )
      ) {
        if (mode === "submit") {
          settle();
          setPhase("failed");
          setBanner({
            lead: "Nothing was imported.",
            detail: "Access changed. Your other ticks are kept.",
          });
        } else {
          setPhase("unknown");
          setBanner({
            lead: "Access changed.",
            detail:
              "The import may have finished; its outcome cannot be checked with your current access.",
          });
        }
        return;
      }
      dispatched = true;
      const receipt =
        mode === "check"
          ? await checkImport(scope, body, controller.signal)
          : await submitImport(scope, body);
      if (!scopeIsCurrent()) return;
      if (!receipt) {
        setPhase("retry-unknown");
        setBanner({
          lead: "No completed import was found yet.",
          detail:
            "The import may still finish. Try again safely with the same import. Your ticks are kept.",
        });
        return;
      }
      received = true;
      const after = await refreshMembership(controller);
      if (
        !writable(after.targetRole) ||
        body.items.some(
          (i) =>
            !after.projects.some(
              (p) => p.id === i.originProjectId && writable(p.role),
            ),
        )
      ) {
        setPhase("unknown");
        setBanner({
          lead: "Access changed.",
          detail:
            "The import may have finished; its outcome cannot be shown with your current access.",
        });
        return;
      }
      settle();
      setTicks(new Map());
      if (receipt.imported > 0) {
        focusImport.current = false;
        setPhase("result");
        onImported(receipt);
      } else {
        setPhase("result");
        setBanner({ lead: receiptMessage(receipt) });
        setRevision((r) => r + 1);
      }
    } catch (error) {
      if (!scopeIsCurrent()) return;
      if (
        error instanceof ResearchRequestError &&
        [401, 403, 404].includes(error.status) &&
        (!dispatched || received)
      ) {
        setRows([]);
        setPage(undefined);
        setTicks(new Map());
        setPreviewKey(undefined);
        currentPage.current = undefined;
      }
      if (
        mode === "submit" &&
        !received &&
        (!dispatched || definitiveImportRefusal(error))
      ) {
        settle();
        setPhase("failed");
        setBanner({
          lead: "Nothing was imported.",
          detail:
            error instanceof ResearchRequestError &&
            definitiveImportRefusal(error)
              ? `${error.message} Your ticks are kept.`
              : "VERA couldn’t complete the import. Your ticks are kept.",
        });
      } else {
        setPhase("unknown");
        setBanner(
          mode === "check"
            ? {
                lead: "Still can’t reach VERA.",
                detail:
                  "The import may have finished. Check again in a moment. Your ticks are kept.",
              }
            : {
                lead: "VERA lost its connection before it heard back. The import may have finished.",
                detail:
                  "Check again to find out. Checking never adds anything twice. Your ticks are kept.",
              },
        );
      }
    } finally {
      if (scopeIsCurrent()) {
        running.current = false;
        // Checking stopped a reopened dialog's first search. Run it now.
        if (resumeSearch.current) setRevision((r) => r + 1);
      }
    }
  }

  return (
    <dialog
      ref={dialog}
      className="ri-dialog"
      data-imp="1"
      aria-labelledby="ri-title"
      aria-describedby="ri-sub"
      aria-modal="true"
      aria-busy={busy}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        } else if (dialog.current) wrapDialogTab(dialog.current, e);
      }}
    >
      <header className="ri-header">
        <div>
          <h2 id="ri-title">Import from other projects</h2>
          <p id="ri-sub">
            {writable(currentRole)
              ? `Anyone in ${projectName} can open what you import as if it had been added here: the item and its whole source, including the full recording and transcript.`
              : "Search and open items in every project you’re a member of."}
          </p>
        </div>
        {ready && <span className="ri-role">You: {roleName[currentRole]}</span>}
        <button data-imp-close="1" disabled={busy} onClick={close}>
          Close
        </button>
      </header>
      <section className="ri-controls">
        {lost.map((name) => (
          <div className="ri-banner ri-unknown" role="alert" key={name}>
            <strong>You no longer have access to {name}.</strong> Its results
            and ticks were removed. Your other ticks are kept.
          </div>
        ))}
        {banner && (
          <div
            className={`ri-banner ri-${phase}`}
            data-imp-banner={phase}
            role={phase === "result" ? "status" : "alert"}
          >
            <strong>{banner.lead}</strong>
            {banner.detail && ` ${banner.detail}`}
          </div>
        )}
        {searchError && (
          <div role="alert" className="ri-banner">
            {searchError}{" "}
            <button disabled={locked} onClick={() => setRevision((r) => r + 1)}>
              Try again
            </button>
          </div>
        )}
        {(!ready || page.projects.length > 0) && (
          <>
            <div className="ri-filters">
              <label>
                Project{" "}
                <select
                  data-imp-proj="1"
                  disabled={locked || showTicked}
                  value={filters.originProjectId ?? ""}
                  onChange={(e) =>
                    update({ originProjectId: e.target.value || undefined })
                  }
                >
                  <option value="">
                    All my projects ({page?.projects.length ?? 0})
                  </option>
                  {page?.projects
                    .slice()
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Kind{" "}
                <select
                  data-imp-kind="1"
                  disabled={locked || showTicked}
                  value={filters.kind ?? ""}
                  onChange={(e) =>
                    update({
                      kind: (e.target.value ||
                        undefined) as ImportFilters["kind"],
                    })
                  }
                >
                  <option value="">Any</option>
                  <option value="clip">Clips</option>
                  <option value="quote">Quotes</option>
                  <option value="still">Stills</option>
                  <option value="audio">Audio</option>
                </select>
              </label>
              <label>
                Logged by{" "}
                <select
                  data-imp-by="1"
                  disabled={locked || showTicked}
                  value={filters.logger ?? ""}
                  onChange={(e) =>
                    update({ logger: e.target.value || undefined })
                  }
                >
                  <option value="">Anyone</option>
                  {page?.loggers.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Sort{" "}
                <select
                  data-imp-sort="1"
                  disabled={locked}
                  value={filters.sort}
                  onChange={(e) =>
                    update({ sort: e.target.value as ImportFilters["sort"] })
                  }
                >
                  <option value="new">Date added · newest first</option>
                  <option value="old">Date added · oldest first</option>
                  <option value="src">Source title · A–Z</option>
                  <option value="proj">Project · A–Z</option>
                </select>
              </label>
              <input
                ref={searchInput}
                type="search"
                data-imp-q="1"
                aria-label="Search other projects: text, quoted people, sources, topics and IDs"
                placeholder="Search other projects"
                disabled={locked || showTicked}
                maxLength={500}
                value={filters.q ?? ""}
                onChange={(e) => update({ q: e.target.value })}
              />
            </div>
            <div className="ri-toolbar">
              <span data-imp-shown="1" role="status">
                {loading && !showTicked
                  ? "Searching…"
                  : showTicked
                    ? `${visible.length} ticked ${visible.length === 1 ? "item" : "items"}`
                    : `${visible.length} ${visible.length === 1 ? "result" : "results"} in ${selectedProject?.name ?? `${resultProjectCount} ${resultProjectCount === 1 ? "project" : "projects"}`}`}
              </span>
              {ready && writable(currentRole) && !showTicked && (
                <label>
                  <input
                    type="checkbox"
                    data-imp-all="1"
                    checked={allOn}
                    disabled={
                      locked || loading || !importable.length || !!searchError
                    }
                    onChange={() => {
                      setTicks((old) =>
                        tickRows(old, importable, currentRole, !allOn),
                      );
                      setBanner(undefined);
                      setPhase("search");
                    }}
                  />
                  {importable.length === visible.length
                    ? `Tick all ${visible.length} results`
                    : `Tick all ${importable.length} that can be imported`}
                </label>
              )}
              {ready && writable(currentRole) && (
                <button
                  data-imp-showticked="1"
                  disabled={locked}
                  aria-pressed={showTicked}
                  onClick={() => {
                    setShowTicked(!showTicked);
                    setPreviewKey(undefined);
                    anchor.current = undefined;
                  }}
                >
                  Show ticked ({summary.count})
                </button>
              )}
              {(showTicked ||
                filters.q ||
                filters.kind ||
                filters.originProjectId ||
                filters.logger) && (
                <button
                  className="ri-link"
                  data-imp-clear="1"
                  disabled={locked}
                  onClick={resetResults}
                >
                  Show all results
                </button>
              )}
              {showTicked && (
                <p>
                  Every ticked item, from any search. Untick anything you don’t
                  want to import.
                </p>
              )}
              {ready &&
                writable(currentRole) &&
                page.projects
                  .filter(
                    (p) =>
                      p.role === "viewer" &&
                      visible.some((r) => r.project.id === p.id),
                  )
                  .map((p) => (
                    <p key={p.id} id={`ri-viewer-${p.id}`}>
                      You’re a Viewer in {p.name}. You can open its items, but
                      you can’t import them.
                    </p>
                  ))}
            </div>
          </>
        )}
      </section>
      <div className={`ri-body${preview ? " ri-has-preview" : ""}`}>
        {ready && !page.projects.length ? (
          <div className="ri-empty" data-imp-noproj="1" role="status">
            <b>You aren’t a member of any other project</b>
            <p>
              When you join another VERA project, its Library shows up here and
              you can import from it. Projects you aren’t a member of never
              appear.
            </p>
          </div>
        ) : (
          <div
            className="ri-list"
            role="list"
            aria-label={showTicked ? "Ticked items" : "Results"}
            data-imp-list="1"
            ref={setListElement}
          >
            {!visible.length && !loading && !searchError && (
              <div
                className="ri-empty ri-no-results"
                data-imp-none="1"
                role="status"
              >
                <b>{emptyText}</b>
                <p>
                  Search looks at quote and transcript text, quoted people,
                  source titles, topics and IDs in every project you’re a member
                  of.
                </p>
                <button
                  className="ri-primary"
                  disabled={locked}
                  onClick={resetResults}
                >
                  Show all results
                </button>
              </div>
            )}
            {visible.map((row) => {
              const key = rowKey(row),
                ticked = ticks.has(key),
                canTick = eligible(row, currentRole),
                text = libraryRowText(row.item);
              return (
                <div
                  role="listitem"
                  data-res={key}
                  data-row={key}
                  key={key}
                  className={`ri-row${writable(currentRole) ? " ri-writable" : ""}${previewKey === key ? " ri-selected" : ticked && canTick ? " ri-ticked" : ""}`}
                >
                  {writable(currentRole) && (
                    <input
                      type="checkbox"
                      data-tick={key}
                      data-tick-unavailable={!canTick || undefined}
                      checked={ticked && canTick}
                      disabled={locked || !canTick}
                      aria-label={`${row.copyStatus === "already" ? "Already in this Library" : "Tick for import"}: ${libraryKindName[row.item.kind]} from ${row.project.name}, ${text.slice(0, 60)}`}
                      aria-describedby={
                        row.project.role === "viewer"
                          ? `ri-viewer-${row.project.id}`
                          : undefined
                      }
                      onKeyDown={(e) => {
                        if (e.key === " " && e.shiftKey) {
                          e.preventDefault();
                          if (!e.repeat) toggle(row, true);
                        }
                      }}
                      onChange={(e) =>
                        toggle(row, !!(e.nativeEvent as MouseEvent).shiftKey)
                      }
                    />
                  )}
                  <div aria-hidden="true" className="ri-kind">
                    <span className={`ri-thumb ri-${row.item.kind}`}>
                      <RowThumbnail kind={row.item.kind} />
                      {row.item.kind === "still" && !localSource(row) && (
                        <PreviewPicture
                          row={row}
                          request={request}
                          thumbnail
                          enabled={thumbnailVisible(key)}
                        />
                      )}
                    </span>
                    <span className={`ri-kind-label ri-label-${row.item.kind}`}>
                      {libraryKindName[row.item.kind]}
                    </span>
                  </div>
                  <div className="ri-row-content">
                    <button
                      className="ri-row-open"
                      data-res-open={key}
                      disabled={locked}
                      aria-pressed={previewKey === key}
                      aria-label={`Preview ${libraryKindName[row.item.kind]} from ${row.project.name}: ${text.slice(0, 60)}`}
                      onClick={() => setPreviewKey(key)}
                    >
                      <span className={`ri-text ri-text-${row.item.kind}`}>
                        {text}
                      </span>
                      {row.item.kind !== "still" &&
                        row.item.content.speaker && (
                          <span>
                            — {row.item.content.speaker}
                            {row.item.kind === "quote" &&
                            row.item.content.speakerTitle
                              ? ", " + row.item.content.speakerTitle
                              : ""}
                          </span>
                        )}
                      <span className="ri-row-source">{sourceTitle(row)}</span>
                    </button>
                    <span className="ri-meta">
                      <span className="ri-item-id">{row.item.id}</span>
                      <strong>{row.project.name}</strong>
                      <span>
                        {row.loggerName} · {addedDay(row.item.createdAt)}
                      </span>
                    </span>
                    {rowStatus(row) && (
                      <span
                        className="ri-import-status"
                        data-already={row.copyStatus === "already" || undefined}
                      >
                        {rowStatus(row)}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {preview && (
          <aside
            className="ri-preview"
            aria-label={`Preview from ${preview.project.name}`}
          >
            <div className="ri-preview-head">
              <h3 data-pv-title="1" tabIndex={-1} ref={previewTitle}>
                {preview.item.id}
              </h3>
              <span className={`ri-kind-tag ri-tag-${preview.item.kind}`}>
                {libraryKindName[preview.item.kind]}
              </span>
              <button
                className="ri-preview-back"
                data-pv-back="1"
                disabled={locked}
                onClick={closePreview}
              >
                ← Back to results
              </button>
              <button
                className="ri-preview-close"
                data-pv-close="1"
                aria-label="Close preview"
                disabled={locked}
                onClick={closePreview}
              >
                Close ✕
              </button>
            </div>
            <div className="ri-preview-content">
              <p>In {preview.project.name}</p>
              <PreviewPicture
                key={rowKey(preview)}
                row={preview}
                request={request}
              />
              <p className={`ri-preview-text ri-text-${preview.item.kind}`}>
                {libraryRowText(preview.item)}
              </p>
              {previewSource && (
                <div className="ri-source-box">
                  <strong>
                    {previewSource.title}{" "}
                    <span>· {previewSource.kindLabel}</span>
                  </strong>
                  {previewSource.sub && (
                    <span className="ri-source-detail">
                      {previewSource.sub}
                    </span>
                  )}
                </div>
              )}
              <dl>
                {(preview.item.kind === "clip" ||
                  preview.item.kind === "audio") && (
                  <>
                    <dt>In</dt>
                    <dd className="ri-preview-time">
                      {clipTimeLabel(preview.item.content.startMs)}
                    </dd>
                    <dt>Out</dt>
                    <dd className="ri-preview-time">
                      {clipTimeLabel(preview.item.content.endMs)}
                    </dd>
                    <dt>Duration</dt>
                    <dd className="ri-preview-time">
                      {(preview.item.content.endMs -
                        preview.item.content.startMs) /
                        1000}
                      {" s"}
                    </dd>
                  </>
                )}
                {preview.item.kind === "quote" &&
                  preview.item.content.location && (
                    <>
                      <dt>Location</dt>
                      <dd>{preview.item.content.location}</dd>
                    </>
                  )}
                {(preview.item.kind === "clip" ||
                  preview.item.kind === "audio") &&
                  preview.item.content.speaker && (
                    <>
                      <dt>Quoted person</dt>
                      <dd>{preview.item.content.speaker}</dd>
                    </>
                  )}
                {preview.item.topics.length > 0 && (
                  <>
                    <dt>Topics</dt>
                    <dd>{preview.item.topics.join(", ")}</dd>
                  </>
                )}
                {preview.item.notes && (
                  <>
                    <dt>Note</dt>
                    <dd>{preview.item.notes}</dd>
                  </>
                )}
                <dt>Logged by</dt>
                <dd>
                  {preview.loggerName} · {addedDay(preview.item.createdAt)}{" "}
                  {new Date(preview.item.createdAt).getFullYear()}
                </dd>
              </dl>
              {rowStatus(preview) && (
                <p
                  className="ri-import-status"
                  data-already={preview.copyStatus === "already" || undefined}
                >
                  {rowStatus(preview)}
                </p>
              )}
              {writable(currentRole) && (
                <button
                  data-pv-tick="1"
                  aria-pressed={ticks.has(rowKey(preview))}
                  disabled={locked || !eligible(preview, currentRole)}
                  onClick={() => toggle(preview)}
                >
                  {preview.copyStatus === "already"
                    ? "Already in this Library"
                    : ticks.has(rowKey(preview))
                      ? "Ticked · untick"
                      : "Tick for import"}
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
      {(!noProjects || locked) && (
        <footer className="ri-footer">
          <div>
            <span data-imp-count="1" role="status" aria-live="polite">
              {phase === "importing"
                ? `Importing ${operation.current?.items.length ?? summary.count} items into ${projectName}’s Library…`
                : phase === "checking"
                  ? "Checking whether the import finished…"
                  : !writable(currentRole)
                    ? "Search only."
                    : frozen &&
                        summary.count < (operation.current?.items.length ?? 0)
                      ? `This import has ${operation.current!.items.length} ${operation.current!.items.length === 1 ? "item" : "items"}.`
                      : summary.count
                        ? `${summary.count} ticked${summary.outside && !showTicked ? ` (${summary.outside} not in these results)` : ""}${summary.over ? " · one import takes up to 500" : ""}`
                        : "Nothing ticked yet. Tick items, or tick all results."}
            </span>
            {busy && (
              <p data-imp-busyline="1">
                This takes a few seconds and can’t be stopped partway.
              </p>
            )}
            {ready && !writable(currentRole) && (
              <p>
                You’re a Viewer here, so you can search and open items but not
                import them. Importing needs Producer, Editor or Researcher in
                both projects. A Producer can change your role in Project
                settings.
              </p>
            )}
          </div>
          <div className="ri-actions">
            <button data-imp-cancel="1" disabled={busy} onClick={close}>
              {writable(currentRole) ? "Cancel" : "Close"}
            </button>
            {((ready && writable(currentRole)) || frozen) && (
              <>
                {phase === "retry-unknown" && (
                  <button onClick={() => void actOnImport("check")}>
                    Check again
                  </button>
                )}
                <button
                  className="ri-primary"
                  data-imp-go="1"
                  ref={importButton}
                  disabled={
                    busy ||
                    (!frozen &&
                      (!summary.canSubmit || loading || !!searchError))
                  }
                  onClick={() =>
                    void actOnImport(
                      phase === "unknown"
                        ? "check"
                        : phase === "retry-unknown"
                          ? "retry"
                          : "submit",
                    )
                  }
                >
                  {phase === "unknown"
                    ? "Check again"
                    : phase === "retry-unknown" || phase === "failed"
                      ? "Try again"
                      : summary.over
                        ? `Untick ${summary.over} to import`
                        : summary.count
                          ? `Import ${summary.count} ${summary.count === 1 ? "item" : "items"}`
                          : "Import items"}
                </button>
              </>
            )}
          </div>
        </footer>
      )}
    </dialog>
  );
}
