import {
  FrozenProject,
  type RetainedPresentation,
} from "./project-expiry-notice.tsx";

// The live project is unmounted. The inert backdrop deliberately contains
// no text, media, controls or credentials; admission must be renewed first.
export function ProjectUnavailableStrip({
  presentation,
  hasClipDraft,
  status,
  onRetry,
}: {
  presentation: RetainedPresentation | undefined;
  hasClipDraft: boolean;
  status: string;
  onRetry(): void;
}) {
  return (
    <main
      className="research-frame-page"
      style={{ position: "fixed", inset: 0, overflow: "auto" }}
    >
      {presentation && <FrozenProject presentation={presentation} outage />}
      <div
        data-unavail="1"
        style={{
          position: "relative",
          zIndex: 1,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 10,
          padding: "7px 14px",
          background: "#2a1a1c",
          borderBottom: "1px solid #c98a8a",
          color: "#f6d4d4",
          font: "500 12.5px/1.4 Inter,sans-serif",
        }}
      >
        <div role="alert" style={{ flex: "1 1 auto", minWidth: 0 }}>
          <h1
            style={{
              display: "inline",
              margin: 0,
              font: "600 12.5px/1.4 Inter,sans-serif",
              letterSpacing: "normal",
              color: "inherit",
            }}
          >
            VERA is unavailable
          </h1>
          {". "}
          {hasClipDraft && "Your unsaved clip edits are kept in this tab. "}
          VERA reconnects by itself. It checks that you’re still signed in and
          can access this project before reopening it or restoring unsent edits.
        </div>
        <span role="status" style={{ font: "400 11.5px/1.4 var(--font-mono)" }}>
          {status}
        </span>
        <button
          type="button"
          style={{
            padding: "3px 9px",
            border: "1px solid #c98a8a",
            borderRadius: 6,
            background: "#2a1a1c",
            color: "#f6d4d4",
            cursor: "pointer",
          }}
          onClick={onRetry}
        >
          Try now
        </button>
      </div>
    </main>
  );
}
