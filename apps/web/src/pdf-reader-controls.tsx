import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { pdfViewerScale } from "@research-video/contracts/pdf-picture-sizing";
import type { PdfIndex, PdfMatch } from "./pdf-search-index.ts";

export type PdfZoom = number | "fit";
export const pdfZoomChoices = [0.75, 1, 1.25, 1.5, 2] as const;
export const pdfReaderScale = (
  width: number,
  height: number,
  zoom: PdfZoom,
  availableWidth: number,
) =>
  zoom === "fit"
    ? availableWidth / width
    : pdfViewerScale(width, height, zoom, availableWidth);

/** Numeric zoom keeps the existing ordinary-page/tall-page scale contract;
 * describe Fit width relative to that same 100% basis. */
export function pdfFitZoom(
  width: number,
  height: number,
  availableWidth: number,
) {
  return (
    pdfReaderScale(width, height, "fit", availableWidth) /
    pdfReaderScale(width, height, 1, availableWidth)
  );
}

export function nextPdfZoom(
  current: PdfZoom,
  fit: number | undefined,
  step: -1 | 1,
) {
  const value = current === "fit" ? fit : current;
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return step < 0
    ? pdfZoomChoices.findLast((choice) => choice < value - 0.00001)
    : pdfZoomChoices.find((choice) => choice > value + 0.00001);
}

export function commitPdfPage(text: string, total: number, current: number) {
  if (!/^\d+$/.test(text) || Number(text) === 0) return current;
  return Math.min(total, Number(text));
}

export function wrapPdfMatch(current: number, step: number, count: number) {
  return count ? (((current + step) % count) + count) % count : -1;
}

/** Reserve the label and trailing notes, and the More button if necessary.
 * Try every prefix in order, then promote the active chip if it is hidden. */
export function visiblePdfKeywords(
  width: number,
  chips: readonly number[],
  label: number,
  trailing: readonly number[],
  more: number,
  gap: number,
  active: number,
) {
  const fits = (indices: number[], overflow: boolean) => {
    let lines = 1;
    let used = 0;
    for (const size of [
      label,
      ...indices.map((i) => chips[i]!),
      ...(overflow ? [more] : []),
      ...trailing,
    ]) {
      if (size > width) return false;
      if (used && used + gap + size > width) {
        lines++;
        used = size;
      } else used += (used ? gap : 0) + size;
    }
    return lines <= 2;
  };
  const all = chips.map((_, i) => i);
  if (fits(all, false)) return all;
  const visible: number[] = [];
  for (const i of all) {
    const next = [...visible, i];
    if (!fits(next, true)) break;
    visible.push(i);
  }
  if (active >= 0 && !visible.includes(active)) {
    while (visible.length && !fits([...visible, active], true)) visible.pop();
    if (fits([...visible, active], true)) visible.push(active);
  }
  return visible;
}

const pendingReason = "Finish logging the current quote first.";

export function PdfReaderControls({
  page,
  total,
  printed,
  zoom,
  fitZoom,
  blocked,
  query,
  findCount,
  findPosition,
  findStatus,
  onPage,
  onZoom,
  onQuery,
  onFind,
  tools,
}: {
  tools?: React.ReactNode;
  page: number;
  total: number;
  printed: string | undefined;
  zoom: PdfZoom;
  fitZoom: number | undefined;
  blocked: boolean;
  query: string;
  findCount: number | undefined;
  findPosition: number;
  findStatus: string;
  onPage(page: number): void;
  onZoom(zoom: PdfZoom): void;
  onQuery(query: string): void;
  onFind(step: number): void;
}) {
  const [draft, setDraft] = useState<string>();
  useEffect(() => setDraft(undefined), [page]);
  const commit = () => {
    if (draft !== undefined && !blocked) {
      const next = commitPdfPage(draft, total, page);
      if (next !== page) onPage(next);
    }
    setDraft(undefined);
  };
  const reason = blocked ? pendingReason : undefined;
  const smaller = nextPdfZoom(zoom, fitZoom, -1);
  const larger = nextPdfZoom(zoom, fitZoom, 1);
  return (
    <div
      className="pdf-reader-controls"
      role="group"
      aria-label="PDF page controls"
    >
      {tools}
      <div className="pdf-reader-control-group pdf-find-controls">
        <div className="pdf-find-box">
          <input
            aria-label="Find in this PDF"
            placeholder="Find"
            value={query}
            disabled={blocked}
            aria-description={reason}
            onChange={(event) => onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (findCount && !blocked) onFind(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="pdf-find-count" role="status">
            {findStatus ||
              (query.trim() && findCount !== undefined
                ? findCount
                  ? findPosition
                    ? `${findPosition} of ${findCount}`
                    : `${findCount} matches`
                  : "None"
                : "")}
          </span>
        </div>
        <button
          type="button"
          aria-label="Previous match"
          disabled={blocked || !findCount}
          aria-description={reason}
          onClick={() => onFind(-1)}
        >
          ‹
        </button>
        <button
          type="button"
          aria-label="Next match"
          disabled={blocked || !findCount}
          aria-description={reason}
          onClick={() => onFind(1)}
        >
          ›
        </button>
      </div>
      <div className="pdf-reader-control-group">
        <button
          type="button"
          aria-label="Previous page"
          disabled={blocked || page <= 1}
          aria-description={reason}
          onClick={() => onPage(page - 1)}
        >
          ‹
        </button>
        <label className="pdf-page-box">
          <span>Page</span>
          <input
            aria-label={`PDF page number, 1 to ${total}`}
            inputMode="numeric"
            value={draft ?? String(page)}
            disabled={blocked}
            aria-description={reason}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setDraft(undefined);
              }
            }}
          />
        </label>
        <span className="pdf-page-total">of {total}</span>
        <button
          type="button"
          aria-label="Next page"
          disabled={blocked || page >= total}
          aria-description={reason}
          onClick={() => onPage(page + 1)}
        >
          ›
        </button>
        {printed && printed !== String(page) && (
          <span className="pdf-printed-page" title={`Printed page ${printed}`}>
            p. {printed}
          </span>
        )}
      </div>
      <div className="pdf-reader-control-group pdf-zoom-controls">
        <button
          type="button"
          className="pdf-zoom-step"
          aria-label="Zoom out"
          disabled={blocked || smaller === undefined}
          aria-description={reason}
          onClick={() => {
            if (smaller !== undefined) onZoom(smaller);
          }}
        >
          −
        </button>
        <select
          aria-label="Zoom"
          value={zoom}
          disabled={blocked}
          aria-description={reason}
          onChange={(event) =>
            onZoom(
              event.target.value === "fit" ? "fit" : Number(event.target.value),
            )
          }
        >
          <option value="fit">
            Fit width
            {fitZoom !== undefined ? ` · ${Math.round(fitZoom * 100)}%` : ""}
          </option>
          {pdfZoomChoices.map((value) => (
            <option key={value} value={value}>
              {value * 100}%
            </option>
          ))}
        </select>
        <button
          type="button"
          className="pdf-zoom-step"
          aria-label="Zoom in"
          disabled={blocked || larger === undefined}
          aria-description={reason}
          onClick={() => {
            if (larger !== undefined) onZoom(larger);
          }}
        >
          +
        </button>
      </div>
    </div>
  );
}

function KeywordNote({
  label,
  detail,
  warning = false,
}: {
  label: string;
  detail: string;
  warning?: boolean;
}) {
  const id = useId();
  return (
    <span
      className={`pdf-keyword-note${warning ? " pdf-keyword-warning" : ""}`}
      tabIndex={0}
      aria-describedby={id}
    >
      {label}
      <span id={id} role="tooltip" className="pdf-keyword-tip">
        {detail}
      </span>
    </span>
  );
}

export function pdfPageRanges(pages: readonly number[]) {
  const ranges: [number, number][] = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last && last[1] + 1 === page) last[1] = page;
    else ranges.push([page, page]);
  }
  return ranges
    .map(([start, end]) => (start === end ? String(start) : `${start}–${end}`))
    .join(", ");
}

export function pdfSkippedNote(index: PdfIndex | undefined) {
  if (!index) return undefined;
  const count = index.noTextPages.length + index.unavailablePages.length;
  if (!count) return undefined;
  return {
    label: `${count} ${count === 1 ? "page" : "pages"} not searched`,
    detail: [
      index.noTextPages.length &&
        `${index.noTextPages.length} image-only ${index.noTextPages.length === 1 ? "page" : "pages"} not searched: ${pdfPageRanges(index.noTextPages)}`,
      index.unavailablePages.length &&
        `${index.unavailablePages.length} unavailable ${index.unavailablePages.length === 1 ? "page" : "pages"} not searched: ${pdfPageRanges(index.unavailablePages)}`,
    ]
      .filter(Boolean)
      .join("; "),
  };
}

export function PdfKeywordRow({
  matches,
  index,
  status,
  active,
  position,
  blocked,
  onKeyword,
}: {
  matches: Map<string, PdfMatch[]> | undefined;
  index: PdfIndex | undefined;
  status: string;
  active: string | undefined;
  position: number;
  blocked: boolean;
  onKeyword(label: string): void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const measurement = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const focusLabel = useRef<string | undefined>(undefined);
  const chipButtons = useRef(new Map<string, HTMLButtonElement>());
  const menuId = useId();
  const [visible, setVisible] = useState<number[]>([]);
  const [open, setOpen] = useState(false);
  const hits = Array.from(matches ?? []).filter(([, values]) => values.length);
  const none = Array.from(matches ?? [])
    .filter(([, values]) => !values.length)
    .map(([label]) => label);
  const skip = pdfSkippedNote(index);
  const counts = hits.map(
    ([label, values]) =>
      `${label === active && position ? `${position}/` : ""}${values.length}`,
  );
  const labels = hits.map(([label], i) => `${label}  ${counts[i]}`);
  const restLabel = none.length ? `+${none.length} no hits` : "";
  const signature = JSON.stringify([labels, restLabel, skip?.label, status]);
  useLayoutEffect(() => {
    const target = row.current;
    const sample = measurement.current;
    if (!target || !sample) return;
    let disposed = false;
    const measure = () => {
      if (disposed || !target.clientWidth) return;
      const sizes = Array.from(
        sample.children,
        (element) => element.getBoundingClientRect().width,
      );
      const next = visiblePdfKeywords(
        target.clientWidth,
        sizes
          .slice(1, 1 + hits.length)
          .map((size) => Math.min(size, target.clientWidth)),
        sizes[0] ?? 0,
        sizes.slice(2 + hits.length),
        sizes[1 + hits.length] ?? 0,
        6,
        hits.findIndex(([label]) => label === active),
      );
      setVisible((old) => (old.join() === next.join() ? old : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    void document.fonts?.ready.then(measure);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [signature, active]); // measurements depend on rendered labels, not match identities
  const hidden = hits.map((_, i) => i).filter((i) => !visible.includes(i));
  useLayoutEffect(() => {
    if (focusLabel.current && !open) {
      const button = chipButtons.current.get(focusLabel.current);
      if (button) {
        button.focus();
        focusLabel.current = undefined;
      }
    }
  }, [visible, open]);
  useLayoutEffect(() => {
    const popover = menu.current;
    const parent = row.current;
    if (!open || !popover || !parent) return;
    popover.style.transform = "";
    const bounds = parent.getBoundingClientRect();
    const box = popover.getBoundingClientRect();
    const shift =
      Math.min(0, bounds.right - box.right) +
      Math.max(0, bounds.left - box.left);
    popover.style.transform = `translateX(${shift}px)`;
  }, [open, visible]);
  useEffect(() => {
    if (open) menu.current?.querySelector("button")?.focus();
  }, [open]);
  useEffect(() => {
    if (!hidden.length || blocked) setOpen(false);
  }, [hidden.length, blocked]);
  const chip = (i: number, inMenu: boolean) => {
    const label = hits[i]![0];
    return (
      <button
        key={label}
        type="button"
        className="pdf-keyword-chip"
        ref={
          inMenu
            ? undefined
            : (node) => {
                if (node) chipButtons.current.set(label, node);
                else chipButtons.current.delete(label);
              }
        }
        aria-label={`${label}, ${label === active && position ? `mention ${position} of ` : ""}${hits[i]![1].length} mentions. Jump to next`}
        title={labels[i]}
        aria-pressed={label === active}
        disabled={blocked}
        aria-description={blocked ? pendingReason : undefined}
        onClick={() => {
          if (inMenu) {
            focusLabel.current = label;
            setOpen(false);
          }
          onKeyword(label);
        }}
      >
        <span className="pdf-keyword-text">{label}</span>
        <span className="pdf-keyword-count">{counts[i]}</span>
      </button>
    );
  };
  return (
    <div className="pdf-keyword-row" ref={row}>
      <span className="pdf-keyword-label">KEYWORDS</span>
      {visible.filter((i) => i < hits.length).map((i) => chip(i, false))}
      {hidden.length > 0 && (
        <div className="pdf-keyword-more">
          <button
            type="button"
            className="pdf-keyword-chip"
            ref={moreButton}
            aria-expanded={open}
            aria-controls={menuId}
            disabled={blocked}
            onClick={() => setOpen(!open)}
            onKeyDown={(event) => {
              if (open && event.key === "Escape") {
                event.preventDefault();
                setOpen(false);
              }
            }}
          >
            More ({hidden.length}) ▾
          </button>
          {open && (
            <div
              className="pdf-keyword-menu"
              id={menuId}
              ref={menu}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setOpen(false);
                  moreButton.current?.focus();
                }
              }}
              onBlur={(event) => {
                if (
                  !event.currentTarget.contains(event.relatedTarget) &&
                  event.relatedTarget !== moreButton.current
                )
                  setOpen(false);
              }}
            >
              {hidden.map((i) => chip(i, true))}
            </div>
          )}
        </div>
      )}
      {restLabel && (
        <KeywordNote
          label={restLabel}
          detail={`No hits here: ${none.join(", ")}`}
        />
      )}
      {skip && <KeywordNote {...skip} warning />}
      {status && (
        <span className="pdf-keyword-status" role="status">
          {status}
        </span>
      )}
      <div className="pdf-keyword-measure" aria-hidden="true" ref={measurement}>
        <span className="pdf-keyword-label">KEYWORDS</span>
        {hits.map(([label], i) => (
          <span className="pdf-keyword-chip" key={i}>
            <span className="pdf-keyword-text">{label}</span>
            <span className="pdf-keyword-count">{counts[i]}</span>
          </span>
        ))}
        <span className="pdf-keyword-chip">More ({hits.length}) ▾</span>
        {restLabel && <span className="pdf-keyword-note">{restLabel}</span>}
        {skip && <span className="pdf-keyword-note">{skip.label}</span>}
        {status && <span className="pdf-keyword-status">{status}</span>}
      </div>
    </div>
  );
}

export function pdfStripPage(fraction: number, total: number) {
  return Math.min(total, Math.max(1, Math.floor(fraction * total) + 1));
}

export function pdfStripMarks({
  total,
  quotes,
  matches,
  unavailable,
  imageOnly,
  visible,
}: {
  total: number;
  quotes: readonly number[];
  matches: readonly PdfMatch[];
  unavailable: readonly number[];
  imageOnly: readonly number[];
  visible: readonly number[];
}) {
  const quoteSet = new Set(quotes);
  const matchSet = new Set(matches.map((match) => match.page));
  const unavailableSet = new Set(unavailable);
  const imageSet = new Set(imageOnly);
  const visibleSet = new Set(visible);
  return Array.from({ length: total }, (_, offset) => {
    const page = offset + 1;
    return {
      page,
      quote: quoteSet.has(page),
      match: matchSet.has(page),
      unavailable: unavailableSet.has(page),
      imageOnly: imageSet.has(page),
      visible: visibleSet.has(page),
    };
  });
}

/** A compact document map, not a second list of 1000 focusable buttons.
 * The page number control and arrow keys offer equivalent precise navigation. */
export function PdfPageStrip({
  total,
  page,
  quotes,
  ownQuotes,
  matches,
  unavailable,
  imageOnly,
  visible,
  activePage,
  blocked,
  onPage,
}: {
  total: number;
  page: number;
  quotes: readonly number[];
  /** Pages with a quote this person logged: gold, where others' are grey. */
  ownQuotes: readonly number[];
  matches: readonly PdfMatch[];
  unavailable: readonly number[];
  imageOnly: readonly number[];
  visible: readonly number[];
  activePage: number | undefined;
  blocked: boolean;
  onPage(page: number): void;
}) {
  const marks = pdfStripMarks({
    total,
    quotes,
    matches,
    unavailable,
    imageOnly,
    visible,
  });
  return (
    <div
      className="pdf-page-strip"
      role="slider"
      aria-label="PDF page strip"
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={total}
      aria-valuenow={page}
      aria-valuetext={`Page ${page} of ${total}`}
      aria-disabled={blocked}
      tabIndex={0}
      onPointerDown={(event) => {
        if (blocked || event.button !== 0) return;
        const box = event.currentTarget.getBoundingClientRect();
        onPage(pdfStripPage((event.clientY - box.top) / box.height, total));
      }}
      onKeyDown={(event) => {
        const next =
          event.key === "Home"
            ? 1
            : event.key === "End"
              ? total
              : event.key === "ArrowDown" || event.key === "ArrowRight"
                ? page + 1
                : event.key === "ArrowUp" || event.key === "ArrowLeft"
                  ? page - 1
                  : undefined;
        if (next === undefined) return;
        event.preventDefault();
        if (!blocked) onPage(Math.max(1, Math.min(total, next)));
      }}
    >
      {marks.map((mark) => (
        <span
          key={mark.page}
          aria-hidden="true"
          className={`pdf-strip-segment${mark.unavailable ? " unavailable" : mark.imageOnly ? " image-only" : ""}${mark.visible ? " in-view" : ""}`}
          style={{
            top: ((mark.page - 1) / total) * 100 + "%",
            height: 100 / total + "%",
          }}
          title={`Page ${mark.page}${mark.quote ? " · quotes" : ""}${mark.match ? " · matches" : ""}${mark.unavailable ? " · unavailable" : mark.imageOnly ? " · image-only" : ""}`}
        >
          {mark.quote && (
            <i
              className={`pdf-strip-quote${ownQuotes.includes(mark.page) ? " own" : ""}`}
            />
          )}
          {mark.match && (
            <i
              className={`pdf-strip-match${activePage === mark.page ? " active" : ""}`}
            />
          )}
        </span>
      ))}
    </div>
  );
}

/** What dragging on a page does: select words, or box a still. */
export function PdfPageTool({
  boxing,
  noText,
  canBox,
  buttonRef,
  onText,
  onBox,
}: {
  boxing: boolean;
  noText: boolean;
  canBox: boolean;
  buttonRef: React.Ref<HTMLButtonElement>;
  onText(): void;
  onBox(): void;
}) {
  return (
    <div className="pdf-page-tool" role="group" aria-label="Page tool">
      <button
        type="button"
        aria-pressed={!boxing && !noText}
        disabled={noText}
        title={noText ? "This PDF has no text layer" : undefined}
        onClick={() => boxing && onText()}
      >
        Select text
      </button>
      <button
        ref={buttonRef}
        type="button"
        aria-pressed={boxing}
        disabled={!boxing && !canBox}
        onClick={() => !boxing && onBox()}
      >
        Box a still
      </button>
    </div>
  );
}

/** A PDF with no text at all says so once, and what still works. */
export function PdfScanBanner({
  canWrite,
  canCapture,
  onBox,
  onType,
}: {
  canWrite: boolean;
  canCapture: boolean;
  onBox(): void;
  onType(): void;
}) {
  return (
    <div className="pdf-scan-banner" role="note" aria-label="Scanned PDF">
      <span>
        <b>Scanned PDF.</b> These pages are pictures with no text layer, so text
        can’t be selected or found.
      </span>
      {canWrite && (
        <>
          <button type="button" disabled={!canCapture} onClick={onBox}>
            Box a still
          </button>
          <button type="button" disabled={!canCapture} onClick={onType}>
            Type a quote
          </button>
        </>
      )}
      <button
        type="button"
        aria-disabled="true"
        title="Not available yet"
        aria-description="Not available yet"
      >
        Recognize text
      </button>
    </div>
  );
}
