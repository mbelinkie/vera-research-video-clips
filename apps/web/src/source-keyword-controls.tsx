import { useState, type RefObject } from "react";
import type {
  SourceKeywordHits,
  SourceKeywordHitsPage,
} from "@research-video/contracts";
import {
  rowKeywordParts,
  sortSourceKeywords,
  type SourceKeywordSort,
} from "./source-keyword-values.ts";
import "./source-keyword-controls.css";

export function SourceKeywordControls({
  page,
  error,
  selected,
  canEdit,
  onEdit,
  onToggle,
  onClear,
  onRetry,
  clearRef,
}: {
  page:
    | Pick<
        SourceKeywordHitsPage,
        "totals" | "visiblePendingSourceCount" | "visibleErrorSourceCount"
      >
    | undefined;
  error: string | undefined;
  selected: readonly string[];
  canEdit: boolean;
  onEdit: (() => void) | undefined;
  onToggle(id: string): void;
  onClear(): void;
  onRetry(): void;
  clearRef: RefObject<HTMLButtonElement | null>;
}) {
  const [showZero, setShowZero] = useState(false);
  const totals = sortSourceKeywords(page?.totals ?? []);
  const zero = totals.filter(
    (entry) => !entry.occurrenceCount && !selected.includes(entry.keywordId),
  );
  return (
    <div className="source-keyword-controls" role="group" aria-label="Keywords">
      <span className="source-keyword-heading">KEYWORDS</span>
      {error ? (
        <span role="status">
          Keyword counts unavailable.{" "}
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        </span>
      ) : !page ? (
        <span role="status">Loading keywords…</span>
      ) : !totals.length ? (
        <>
          <span>
            {canEdit
              ? "None yet. Add the words you’re looking for and VERA counts them in every source."
              : "None yet. A Producer can add them in Project settings, and VERA will count them in every source."}
          </span>
          {canEdit && onEdit && (
            <button
              type="button"
              className="source-keyword-clear"
              onClick={onEdit}
            >
              Add keywords
            </button>
          )}
        </>
      ) : (
        <>
          {totals
            .filter(
              (entry) =>
                entry.occurrenceCount ||
                showZero ||
                selected.includes(entry.keywordId),
            )
            .map((entry) => (
              <button
                key={entry.keywordId}
                className="source-keyword-chip"
                data-zero={!entry.occurrenceCount}
                type="button"
                aria-pressed={selected.includes(entry.keywordId)}
                onClick={() => onToggle(entry.keywordId)}
              >
                {entry.label} <span>{entry.occurrenceCount}</span>
              </button>
            ))}
          {zero.length > 0 && (
            <button
              type="button"
              className="source-keyword-more"
              aria-expanded={showZero}
              onClick={() => setShowZero(!showZero)}
            >
              {showZero ? "Hide those with no hits" : `+${zero.length} no hits`}
            </button>
          )}
          {!!page.visiblePendingSourceCount && (
            <span role="status">Counting…</span>
          )}
          {!!page.visibleErrorSourceCount && (
            <span role="status">Some counts unavailable</span>
          )}
          <span className="source-keyword-spacer" />
          {canEdit && onEdit && (
            <button
              type="button"
              className="source-keyword-edit"
              onClick={onEdit}
            >
              Edit keywords
            </button>
          )}
        </>
      )}
      {selected.length > 0 && (
        <button
          ref={clearRef}
          type="button"
          className="source-keyword-clear"
          onClick={onClear}
        >
          Clear
        </button>
      )}
    </div>
  );
}

export function SourceKeywordHeadings({
  sort,
  onSort,
}: {
  sort: SourceKeywordSort;
  onSort(value: SourceKeywordSort["sort"]): void;
}) {
  const heading = (key: SourceKeywordSort["sort"], label: string) => (
    <button
      type="button"
      data-sort={key}
      data-current={sort.sort === key}
      aria-label={`Sort by ${key === "date" ? "date added" : label.toLowerCase()}${sort.sort === key ? `, ${sort.direction === "asc" ? "ascending" : "descending"}` : ""}`}
      onClick={() => onSort(key)}
    >
      {label}
      {sort.sort === key ? (sort.direction === "asc" ? " ↑" : " ↓") : ""}
    </button>
  );
  return (
    <div className="source-keyword-headings source-keyword-grid">
      <span>Type</span>
      {heading("title", "Title")}
      <span>Status</span>
      {heading("hits", "Hits")}
      {heading("date", "Date added")}
      <span>In Library</span>
    </div>
  );
}

export function SourceKeywordCell({
  hits,
  totals,
  onOpen,
}: {
  hits: SourceKeywordHits;
  totals: SourceKeywordHitsPage["totals"];
  onOpen?: (() => void) | undefined;
}) {
  if (!totals.length) return <div className="source-keyword-cell">—</div>;
  if (hits.state !== "complete")
    return (
      <div className="source-keyword-cell">
        {
          (
            {
              pending: "Counting…",
              no_text: "No text",
              no_speech: "No speech",
              error: "Counts unavailable",
            } as const
          )[hits.state]
        }
      </div>
    );
  const parts = rowKeywordParts(hits, totals);
  return (
    <div className="source-keyword-cell">
      {hits.total > 0 && onOpen ? (
        <button
          type="button"
          className="source-keyword-hit-link"
          aria-label={`Open first of ${hits.total} keyword hits`}
          onClick={onOpen}
        >
          {hits.total}
        </button>
      ) : (
        <span className="source-keyword-number">{hits.total}</span>
      )}
      {parts.length > 0 && (
        <span>
          {parts.slice(0, 2).map((part, index) => (
            <span key={part.keywordId} className="source-keyword-part">
              {index > 0 && " · "}
              {part.label} <b>{part.occurrenceCount}</b>
            </span>
          ))}
          {parts.length > 2 && ` +${parts.length - 2}`}
        </span>
      )}
    </div>
  );
}
