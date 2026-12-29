// Authored Sources composition: RS#1046 adds keyword controls and sortable headings.
import { type ComponentProps, type ReactNode } from "react";

import { css, fill } from "./lifted/lift-runtime.generated.tsx";
import "./lifted/sources-list-hide-status.generated.css";
import "./source-keyword-controls.css";

export type KeywordSourcesListProps = {
  keywords: ReactNode;
  headings: ReactNode;
  hasPdf: unknown;
  sk: ComponentProps<"select">["value"];
  setSKind: ComponentProps<"select">["onChange"];
  sShownLabel: ReactNode;
  hasHidden: unknown;
  showHiddenLabel: ReactNode;
  showHiddenAttr: ComponentProps<"button">["aria-pressed"];
  toggleHidden: ComponentProps<"button">["onClick"];
  showHiddenStyle: string;
  openAdd: ComponentProps<"button">["onClick"];
  sWide: unknown;
  sHeadStyle: string;
  sListRef: ComponentProps<"div">["ref"];
  sourceRows: ReactNode;
  hideStatus: ReactNode;
};

export function KeywordSourcesList({
  keywords,
  headings,
  hasPdf,
  sk,
  setSKind,
  sShownLabel,
  hasHidden,
  showHiddenLabel,
  showHiddenAttr,
  toggleHidden,
  showHiddenStyle,
  openAdd,
  sListRef,
  sourceRows,
  hideStatus,
}: KeywordSourcesListProps) {
  return (
    <div
      style={css(
        "height:100%;min-height:0;display:grid;grid-template-rows:auto auto auto minmax(0,1fr) auto",
      )}
    >
      <div
        style={css(
          "display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;background:#131519;border-bottom:1px solid #1e2229",
        )}
      >
        <label
          style={css(
            "display:flex;align-items:center;gap:6px;font:600 12px/1 Inter,sans-serif;color:#c3c8d0",
          )}
        >
          {"Kind"}
          <select
            data-f="skind"
            value={sk ?? ""}
            onChange={setSKind}
            style={css(
              "height:28px;padding:0 6px;border:1px solid #2f3540;border-radius:6px;background:#0c0e12;color:#e7e4dd;font:500 12px/1 Inter,sans-serif",
            )}
          >
            <option value="any">{"Any"}</option>
            <option value="YouTube">{"YouTube"}</option>
            <option value="Web page">{"Web page"}</option>
            <option value="Image">{"Image"}</option>
            <option value="Audio">{"Audio"}</option>
            {hasPdf ? (
              <>
                <option value="PDF">{"PDF"}</option>
              </>
            ) : null}
            <option value="Article">{"Article"}</option>
            <option value="Book">{"Book"}</option>
          </select>
        </label>
        <span
          style={css(
            "font:600 12px/1 Inter,sans-serif;color:#e7e4dd;white-space:nowrap",
          )}
        >
          {fill(sShownLabel)}
        </span>
        {hasHidden ? (
          <>
            <button
              type="button"
              data-f="showhidden"
              aria-pressed={showHiddenAttr}
              onClick={toggleHidden}
              style={css(showHiddenStyle)}
              className="lift-sources-list-hide-status-0"
            >
              {fill(showHiddenLabel)}
            </button>
          </>
        ) : null}
        <div style={css("flex:1")}></div>
        <button
          type="button"
          data-f="addsrc"
          onClick={openAdd}
          aria-haspopup="dialog"
          style={css(
            "height:30px;padding:0 13px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
          )}
          className="lift-sources-list-hide-status-1"
        >
          {"+ Add source"}
        </button>
      </div>
      {keywords}
      {headings}
      <div
        ref={sListRef}
        role="list"
        aria-label="Sources"
        style={css("min-height:0;overflow:auto")}
      >
        {sourceRows}
      </div>
      {hideStatus}
    </div>
  );
}
