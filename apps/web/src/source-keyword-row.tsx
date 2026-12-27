// Authored row for RS#1046; retains the lifted thumbnail and row actions.
import { type ReactNode } from "react";

import type { LiftedSourceRowValues } from "./lifted/sources-row-values.ts";
import { css, fill } from "./lifted/lift-runtime.generated.tsx";
import "./lifted/sources-row.generated.css";

export type KeywordSourceRowProps = {
  r: LiftedSourceRowValues;
  hits: ReactNode;
  sWide: boolean;
  sNarrow: boolean;
};

export function KeywordSourceRow({
  r,
  hits,
  sWide,
  sNarrow,
}: KeywordSourceRowProps) {
  return (
    <div
      role="listitem"
      data-srow={r.id}
      onClick={r.rowClick}
      style={css(r.style)}
      className={`lift-sources-row-4${sWide ? " source-keyword-grid" : ""}`}
    >
      <div
        aria-hidden="true"
        style={css(
          "display:grid;gap:4px;justify-items:start;width:76px;padding-top:2px",
        )}
      >
        <div style={css(r.t.box)}>
          {r.t.isImg ? (
            <>
              <img
                src={r.t.img}
                alt=""
                style={css(
                  "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:block",
                )}
              />
            </>
          ) : null}
          {r.t.isFilm ? (
            <>
              <span
                style={css(
                  "position:absolute;left:0;right:0;top:3px;height:5px;background:repeating-linear-gradient(90deg,#6b98b5 0 4px,transparent 4px 9px);opacity:.6",
                )}
              ></span>
              <span
                style={css(
                  "position:absolute;left:0;right:0;bottom:3px;height:5px;background:repeating-linear-gradient(90deg,#6b98b5 0 4px,transparent 4px 9px);opacity:.6",
                )}
              ></span>
              <svg
                width="14"
                height="14"
                viewBox="0 0 14 14"
                style={css("fill:#8fb8d6")}
              >
                <path d="M4 2.5v9l7-4.5z"></path>
              </svg>
            </>
          ) : null}
          {r.t.isImgIcon ? (
            <>
              <svg
                width="22"
                height="18"
                viewBox="0 0 22 18"
                style={css("fill:none;stroke:#7cc3ca;stroke-width:1.5")}
              >
                <rect x="1" y="1" width="20" height="16" rx="2"></rect>
                <circle cx="7" cy="6.5" r="1.8"></circle>
                <path d="M2 15l6-6 4 4 3-3 5 5"></path>
              </svg>
            </>
          ) : null}
          {r.t.isQuote ? (
            <>
              <span
                style={css(
                  "font:700 30px/1 Georgia,serif;color:#c3c8d0;margin-top:12px",
                )}
              >
                {"“"}
              </span>
            </>
          ) : null}
          {r.t.isWave ? (
            <>
              <svg
                width="30"
                height="18"
                viewBox="0 0 30 18"
                style={css(
                  "fill:none;stroke:#c3c8d0;stroke-width:2;stroke-linecap:round",
                )}
              >
                <path d="M2 7v4M6 4v10M10 8v2M14 2v14M18 6v6M22 3v12M26 7v4"></path>
              </svg>
            </>
          ) : null}
          {r.t.isDoc ? (
            <>
              <svg
                width="16"
                height="20"
                viewBox="0 0 16 20"
                style={css("fill:none;stroke:#c3c8d0;stroke-width:1.5")}
              >
                <path d="M2 1h8l4 4v14H2z"></path>
                <path d="M10 1v4h4M5 10h6M5 13h6M5 16h4"></path>
              </svg>
            </>
          ) : null}
          {r.t.isBook ? (
            <>
              <svg
                width="24"
                height="18"
                viewBox="0 0 24 18"
                style={css("fill:none;stroke:#c3c8d0;stroke-width:1.5")}
              >
                <path d="M12 3C9 1 5 1 2 2v14c3-1 7-1 10 1 3-2 7-2 10-1V2c-3-1-7-1-10 1z"></path>
                <path d="M12 3v14"></path>
              </svg>
            </>
          ) : null}
        </div>
        <span style={css(r.t.labelStyle)}>{fill(r.t.label)}</span>
      </div>
      <div style={css("display:grid;gap:4px;min-width:0")}>
        <div
          style={css("display:flex;align-items:baseline;gap:9px;min-width:0")}
        >
          <button
            type="button"
            data-f="stitle"
            onClick={r.open}
            title={r.title}
            style={css(
              "min-width:0;padding:0;border:0;background:transparent;text-align:left;font:600 13px/1.3 Inter,sans-serif;color:#f2efe8;cursor:pointer;text-wrap:pretty;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden",
            )}
            className="lift-sources-row-0 lift-sources-row-1"
          >
            {fill(r.title)}
          </button>
          <span
            style={css(
              "flex:0 0 auto;font:400 12px/1 ui-monospace,Menlo,monospace;color:#c3c8d0",
            )}
          >
            {fill(r.len)}
          </span>
          <button
            type="button"
            data-f="hide"
            onClick={r.hideAct}
            aria-label={r.hideAria}
            style={css(
              "margin-left:auto;flex:0 0 auto;align-self:start;height:24px;padding:0 8px;border:1px solid #2f3540;border-radius:5px;background:transparent;color:#c3c8d0;font:600 11.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
            )}
            className="lift-sources-row-2 lift-sources-row-3"
          >
            {fill(r.hideLabel)}
          </button>
        </div>
        <span
          style={css(
            "font:400 12px/1.35 Inter,sans-serif;color:#c3c8d0;text-wrap:pretty",
          )}
        >
          {fill(r.sub)}
        </span>
        {r.hasWhy ? (
          <>
            <span
              style={css(
                "display:flex;align-items:baseline;gap:7px;min-width:0",
              )}
            >
              <span
                style={css(
                  "flex:0 0 auto;padding:3px 6px;border-radius:999px;background:#262117;color:#e0c58e;font:700 9.5px/1 Inter,sans-serif;letter-spacing:.06em;text-transform:uppercase",
                )}
              >
                {"Why added"}
              </span>
              <span
                style={css(
                  "min-width:0;font:400 12px/1.4 Inter,sans-serif;color:#d9dce2;text-wrap:pretty;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden",
                )}
              >
                {fill(r.why)}
              </span>
            </span>
          </>
        ) : null}
        {r.hasMoments ? (
          <>
            <span
              data-f="momcount"
              style={css(
                "display:flex;align-items:center;gap:6px;font:500 12px/1.3 Inter,sans-serif;color:#d9dce2",
              )}
            >
              <span
                aria-hidden="true"
                style={css(
                  "width:7px;height:7px;transform:rotate(45deg);background:#8fb8d6",
                )}
              ></span>
              {fill(r.momLabel)}
            </span>
          </>
        ) : null}
        {sNarrow ? (
          <>
            <span
              style={css(
                "display:flex;align-items:center;gap:8px;flex-wrap:wrap;font:400 12px/1.35 Inter,sans-serif;color:#d9dce2",
              )}
            >
              <span style={css(r.statusStyle)}>{fill(r.status)}</span>
              {r.hasDate ? (
                <>
                  <span style={css("white-space:nowrap")}>
                    {"Added "}
                    {fill(r.date)}
                  </span>
                  <span style={css("color:#8b929e")}>{"·"}</span>
                </>
              ) : null}
              <span style={css("white-space:nowrap")}>{fill(r.logged)}</span>
            </span>
            {hits}
          </>
        ) : null}
      </div>
      {sWide ? (
        <>
          <span style={css(r.statusStyle)}>{fill(r.status)}</span>
          {hits}
          <span
            style={css("font:400 12px/1.35 Inter,sans-serif;color:#d9dce2")}
          >
            {fill(r.date)}
          </span>
          <span
            style={css("font:400 12px/1.35 Inter,sans-serif;color:#d9dce2")}
          >
            {fill(r.logged)}
          </span>
        </>
      ) : null}
    </div>
  );
}
