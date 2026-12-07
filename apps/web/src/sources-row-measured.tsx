/**
 * Arm R (RS-DF-03, #251): the Sources row written by hand, with values
 * measured from the r14 design render. The fidelity gate compares element
 * trees as well as pixels, so the tree follows the design's, including the
 * text wrappers its runtime adds (`.sc-interp`).
 */
import type { MouseEvent } from "react";

import type { SourceRowData } from "./source-row-data.ts";
import "./sources-row-measured.css";

function Text({ children }: { children: string }) {
  return <span className="sc-interp">{children}</span>;
}

function Thumb({ row }: { row: SourceRowData }) {
  return (
    <div className="measured-row__thumb" aria-hidden="true">
      <div className={`measured-row__box measured-row__box--${row.family}`}>
        {row.family === "foot" && (
          <>
            <span className="measured-row__film measured-row__film--top" />
            <span className="measured-row__film measured-row__film--bottom" />
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              className="measured-row__play"
            >
              <path d="M4 2.5v9l7-4.5z" />
            </svg>
          </>
        )}
        {row.family === "img" && (
          <svg
            width="22"
            height="18"
            viewBox="0 0 22 18"
            className="measured-row__icon measured-row__icon--img"
          >
            <rect x="1" y="1" width="20" height="16" rx="2" />
            <circle cx="7" cy="6.5" r="1.8" />
            <path d="M2 15l6-6 4 4 3-3 5 5" />
          </svg>
        )}
        {row.family === "audio" && (
          <svg
            width="30"
            height="18"
            viewBox="0 0 30 18"
            className="measured-row__icon measured-row__icon--wave"
          >
            <path d="M2 7v4M6 4v10M10 8v2M14 2v14M18 6v6M22 3v12M26 7v4" />
          </svg>
        )}
        {row.family === "page" && (
          <svg
            width="16"
            height="20"
            viewBox="0 0 16 20"
            className="measured-row__icon"
          >
            <path d="M2 1h8l4 4v14H2z" />
            <path d="M10 1v4h4M5 10h6M5 13h6M5 16h4" />
          </svg>
        )}
        {row.family === "book" && (
          <svg
            width="24"
            height="18"
            viewBox="0 0 24 18"
            className="measured-row__icon"
          >
            <path d="M12 3C9 1 5 1 2 2v14c3-1 7-1 10 1 3-2 7-2 10-1V2c-3-1-7-1-10 1z" />
            <path d="M12 3v14" />
          </svg>
        )}
      </div>
      <span className={`measured-row__kind measured-row__kind--${row.family}`}>
        <Text>{row.kindLabel}</Text>
      </span>
    </div>
  );
}

export function MeasuredSourceRow({
  row,
  wide,
  fresh,
  hidden,
  onOpen,
  onToggleHidden,
}: {
  row: SourceRowData;
  wide: boolean;
  fresh: boolean;
  hidden: boolean;
  onOpen: () => void;
  onToggleHidden: () => void;
}) {
  const date = fresh ? "today" : row.date;
  const status = (
    <span
      className={`measured-row__status measured-row__status--${row.status.tone}`}
    >
      <Text>{row.status.text}</Text>
    </span>
  );
  return (
    <div
      role="listitem"
      data-srow={row.id}
      className={`measured-row${wide ? " measured-row--wide" : ""}${fresh ? " measured-row--fresh" : ""}`}
      onClick={(event: MouseEvent<HTMLElement>) => {
        if (!(event.target as HTMLElement).closest("button, a")) onOpen();
      }}
    >
      <Thumb row={row} />
      <div className="measured-row__main">
        <div className="measured-row__head">
          <button
            type="button"
            data-f="stitle"
            className="measured-row__title"
            title={row.title}
            onClick={onOpen}
          >
            <Text>{row.title}</Text>
          </button>
          <span className="measured-row__length">
            <Text>{row.length}</Text>
          </span>
          <button
            type="button"
            data-f="hide"
            className="measured-row__hide"
            aria-label={`${hidden ? "Show in Sources: " : "Hide source: "}${row.title}`}
            onClick={onToggleHidden}
          >
            <Text>{hidden ? "Show in Sources" : "Hide"}</Text>
          </button>
        </div>
        <span className="measured-row__sub">
          <Text>{row.sub}</Text>
        </span>
        {!wide && (
          <span className="measured-row__facts">
            {status}
            <span className="measured-row__nowrap">
              {"Added "}
              <Text>{date}</Text>
            </span>
            <span className="measured-row__dot">{"·"}</span>
            <span className="measured-row__nowrap">
              <Text>{row.logged}</Text>
            </span>
          </span>
        )}
      </div>
      {wide && (
        <>
          {status}
          <span className="measured-row__cell">
            <Text>{date}</Text>
          </span>
          <span className="measured-row__cell">
            <Text>{row.logged}</Text>
          </span>
        </>
      )}
    </div>
  );
}
