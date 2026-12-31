import {
  FrozenProject,
  retainProjectPresentation,
  type RetainedPresentation,
} from "./project-expiry-notice.tsx";

export type RetainedOutagePresentation = {
  boxes: RetainedPresentation;
  headerBottom: number;
};

export function retainOutagePresentation(
  root: HTMLElement | null,
): RetainedOutagePresentation | undefined {
  if (!root) return;
  const boxes = retainProjectPresentation(root, false);
  if (!boxes) return;
  const header = root.querySelector(
    ":scope > .research-frame-header, :scope > header.topbar",
  );
  // The sync dot must not stay green while nothing can be saved. r2 turns it
  // the same red as Sync failed.
  const dot = root
    .querySelector("[data-sync]")
    ?.previousElementSibling?.getBoundingClientRect();
  // Unsaved edits hide the success indicator. Its layout still gives us
  // the position of the failed-sync dot, even when no green box was drawn.
  const frame = boxes.filter(
    (box) => !dot || box.x !== dot.x || box.y !== dot.y || box.w !== dot.width,
  );
  if (dot?.width && dot.height)
    frame.push({
      x: dot.x,
      y: dot.y,
      w: dot.width,
      h: dot.height,
      borderRadius: "50%",
      backgroundColor: "#e07a7a",
    });
  return {
    boxes: frame,
    headerBottom: Math.max(0, header?.getBoundingClientRect().bottom ?? 0),
  };
}

// The live project is unmounted. The inert backdrop deliberately contains
// no text, media, controls or credentials; admission must be renewed first.
export function ProjectUnavailableStrip({
  presentation,
  hasClipDraft,
  status,
  onRetry,
}: {
  presentation: RetainedOutagePresentation | undefined;
  hasClipDraft: boolean;
  status: string;
  onRetry(): void;
}) {
  return (
    <main
      className="research-frame-page"
      style={{ position: "fixed", inset: 0, overflow: "auto" }}
    >
      {presentation && (
        <FrozenProject presentation={presentation.boxes} outage />
      )}
      <div
        data-unavail="1"
        style={{
          position: "relative",
          zIndex: 1,
          // TL1104 r2 puts the strip immediately below the shell header.
          // Preserve that position without keeping the live header mounted.
          marginTop: presentation?.headerBottom ?? 0,
          flex: "0 0 auto",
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
            font: "600 12.5px/1 Inter,sans-serif",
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
