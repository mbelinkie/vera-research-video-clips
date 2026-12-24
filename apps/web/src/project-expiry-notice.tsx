import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { LiftedVeraSessionExpiredNotice } from "./lifted/vera-session-expired-notice.generated.tsx";

type Box = {
  x: number;
  y: number;
  w: number;
  h: number;
  backgroundColor?: string;
  color?: string;
  fontSize?: string;
  fontWeight?: string;
  lineHeight?: string;
  text?: string;
};
export type RetainedPresentation = readonly Box[];

// Capture only passive geometry, colors and already-rendered text. Never
// clone HTML, retain a DOM node, copy URL/style resources, inputs or media.
// This intentionally approximates the backdrop (not the notice itself).
export function retainProjectPresentation(
  root: HTMLElement | null,
): RetainedPresentation | undefined {
  if (!root) return;
  const boxes: Box[] = [];
  let chars = 0;
  const visible = (rect: DOMRect) =>
    rect.width > 0 &&
    rect.height > 0 &&
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < window.innerWidth &&
    rect.top < window.innerHeight;
  const geometry = (rect: DOMRect) => ({
    x: rect.x,
    y: rect.y,
    w: rect.width,
    h: rect.height,
  });
  const walk = (element: Element) => {
    if (boxes.length >= 1600 || chars >= 48_000) return;
    if (
      element.matches(
        "script,style,template,iframe,object,embed,img,svg,canvas,video,audio,input,textarea,select",
      )
    )
      return;
    const style = window.getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility !== "visible" ||
      style.opacity === "0"
    )
      return;
    const rect = element.getBoundingClientRect();
    if (!visible(rect) && style.display !== "contents") return;
    if (
      visible(rect) &&
      style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      style.backgroundColor !== "transparent"
    ) {
      boxes.push({ ...geometry(rect), backgroundColor: style.backgroundColor });
    }
    for (const node of element.childNodes) {
      if (boxes.length >= 1600 || chars >= 48_000) break;
      if (node instanceof Element) walk(node);
      else if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const bounds = range.getBoundingClientRect();
        if (!visible(bounds)) continue;
        const text = node.textContent.slice(0, Math.min(1500, 48_000 - chars));
        chars += text.length;
        boxes.push({
          ...geometry(bounds),
          text,
          color: style.color,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          lineHeight: style.lineHeight,
        });
      }
    }
  };
  walk(root);
  return boxes;
}

export function FrozenProject({
  presentation,
}: {
  presentation: RetainedPresentation;
}) {
  return (
    <div
      aria-hidden="true"
      inert
      data-expired-project-presentation="1"
      style={{
        position: "fixed",
        inset: 0,
        overflow: "hidden",
        pointerEvents: "none",
        userSelect: "none",
      }}
    >
      {presentation.map(({ x, y, w, h, text, ...paint }, index) => {
        const style: CSSProperties = {
          position: "absolute",
          left: x,
          top: y,
          width: w,
          height: h,
          ...paint,
          overflow: "hidden",
          whiteSpace: "pre-wrap",
          fontFamily: "Inter, sans-serif",
        };
        return (
          <div key={index} style={style}>
            {text}
          </div>
        );
      })}
    </div>
  );
}

export function ProjectExpiryNotice({
  presentation,
  displayName,
  drafts,
  started,
  onSignIn,
}: {
  presentation: RetainedPresentation | undefined;
  displayName: string;
  drafts: readonly string[];
  started: boolean;
  onSignIn(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    root.current
      ?.querySelector<HTMLButtonElement>('[data-notice-btn="signin"]')
      ?.focus();
  }, []);
  return (
    <div
      ref={root}
      style={{
        position: "fixed",
        inset: 0,
        overflow: "auto",
        background: "#0f1116",
        fontFamily: "Inter, sans-serif",
      }}
    >
      {presentation && !started && (
        <FrozenProject presentation={presentation} />
      )}
      <LiftedVeraSessionExpiredNotice
        nRole="alertdialog"
        nKind="expired"
        nSuccess={false}
        nBox="display:grid;gap:10px;padding:14px 16px;border:1px solid #7a6334;border-radius:8px;background:#262117;color:#f2efe8;box-shadow:0 18px 44px rgb(0 0 0 / 55%);overflow-wrap:anywhere"
        nTitleStyle="margin:0;font:600 14px/1.35 Inter,sans-serif;color:#f0d39b"
        nTitle="Your session has ended"
        nLead={
          // The approved words, except that these edits live in this tab only.
          "VERA signed you out after a long time away." +
          (drafts.length === 1
            ? " This unsaved edit is kept in this tab and hasn’t been sent:"
            : drafts.length
              ? ` These ${drafts.length} unsaved edits are kept in this tab and haven’t been sent:`
              : "")
        }
        nHasRows={drafts.length > 0}
        nRows={drafts}
        nHasExtra
        nExtra={
          drafts.length
            ? `Sign in again as ${displayName}. VERA brings ${drafts.length === 1 ? "it" : "them"} back only after it confirms that account can still edit this project.`
            : "Sign in again to continue."
        }
        nStatusOn={started}
        nStatus="Return here after signing in. If a new tab did not open, allow pop-ups and try again."
        nBtns={[
          {
            k: "signin",
            label: "Sign in again",
            go: onSignIn,
            style:
              "height:30px;padding:0 14px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
          },
        ]}
        noticeKey={(event) => {
          if (event.key === "Tab" || event.key === "Escape") {
            event.preventDefault();
            root.current
              ?.querySelector<HTMLButtonElement>('[data-notice-btn="signin"]')
              ?.focus();
          }
        }}
      />
    </div>
  );
}
