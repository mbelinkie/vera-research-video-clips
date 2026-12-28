import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { LiftedVeraSessionExpiredNotice } from "./lifted/vera-session-expired-notice.generated.tsx";

type Box = {
  x: number;
  y: number;
  w: number;
  h: number;
  backgroundColor?: string;
  border?: string;
  borderRadius?: string;
  clipPath?: string;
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
  includeText = true,
): RetainedPresentation | undefined {
  if (!root) return;
  const boxes: Box[] = [];
  let chars = 0;
  type Edges = { left: number; top: number; right: number; bottom: number };
  const screen: Edges = {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  };
  const within = (rect: Edges, clip: Edges): Edges => ({
    left: Math.max(rect.left, clip.left),
    top: Math.max(rect.top, clip.top),
    right: Math.min(rect.right, clip.right),
    bottom: Math.min(rect.bottom, clip.bottom),
  });
  // Text kept for screen readers only sits in a clipped box one pixel wide.
  const seen = ({ left, top, right, bottom }: Edges) =>
    right - left > 1 && bottom - top > 1;
  const geometry = (rect: DOMRect, clip: Edges) => {
    const shown = within(rect, clip);
    const cut = [
      shown.top - rect.top,
      rect.right - shown.right,
      rect.bottom - shown.bottom,
      shown.left - rect.left,
    ];
    return {
      x: rect.x,
      y: rect.y,
      w: rect.width,
      h: rect.height,
      ...(cut.some((edge) => edge > 0)
        ? { clipPath: `inset(${cut.map((edge) => edge + "px").join(" ")})` }
        : {}),
    };
  };
  const clear = (color: string) =>
    color === "rgba(0, 0, 0, 0)" || color === "transparent";
  const walk = (element: Element, outer: Edges) => {
    if (boxes.length >= 1600 || chars >= 48_000) return;
    if (
      element.matches(
        "script,style,template,iframe,object,embed,img,svg,canvas,video,audio",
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
    const box = style.display !== "contents";
    let clip = style.position === "fixed" ? screen : outer;
    if (box && !seen(within(rect, clip))) return;
    if (box) {
      const border =
        parseFloat(style.borderTopWidth) > 0 &&
        // One-sided rules are left out rather than drawn as a box.
        style.borderLeftWidth === style.borderTopWidth &&
        style.borderBottomWidth === style.borderTopWidth &&
        style.borderTopStyle !== "none" &&
        !clear(style.borderTopColor)
          ? `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`
          : undefined;
      if (border || !clear(style.backgroundColor))
        boxes.push({
          ...geometry(rect, clip),
          backgroundColor: style.backgroundColor,
          borderRadius: style.borderTopLeftRadius,
          ...(border ? { border } : {}),
        });
      if (style.overflowX !== "visible" || style.overflowY !== "visible")
        clip = within(rect, clip);
    }
    // A field keeps its outline here; what was typed is held apart, unshown.
    if (element.matches("input,textarea,select")) return;
    for (const node of element.childNodes) {
      if (boxes.length >= 1600 || chars >= 48_000) break;
      if (node instanceof Element) walk(node, clip);
      else if (
        includeText &&
        node.nodeType === Node.TEXT_NODE &&
        node.textContent?.trim()
      ) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const bounds = range.getBoundingClientRect();
        if (!seen(within(bounds, clip))) continue;
        const text = node.textContent.slice(0, Math.min(1500, 48_000 - chars));
        chars += text.length;
        boxes.push({
          ...geometry(bounds, clip),
          text,
          color: style.color,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          lineHeight: style.lineHeight,
        });
      }
    }
  };
  walk(root, screen);
  return boxes;
}

export function FrozenProject({
  presentation,
  outage = false,
}: {
  presentation: RetainedPresentation;
  outage?: boolean;
}) {
  return (
    <div
      aria-hidden="true"
      inert
      data-expired-project-presentation={outage ? undefined : "1"}
      data-unavailable-project-presentation={outage ? "1" : undefined}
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
          boxSizing: "border-box",
          overflow: "hidden",
          whiteSpace: "pre-wrap",
          fontFamily: "Inter, sans-serif",
        };
        return (
          <div key={index} style={style}>
            {outage ? undefined : text}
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
  onDiscordSignIn,
}: {
  presentation: RetainedPresentation | undefined;
  displayName: string;
  drafts: readonly string[];
  started: boolean;
  onSignIn(): void;
  onDiscordSignIn?: (() => void) | undefined;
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
            label: onDiscordSignIn ? "Use email and password" : "Sign in again",
            go: onSignIn,
            style:
              "height:30px;padding:0 14px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
          },
          ...(onDiscordSignIn
            ? [
                {
                  k: "discord",
                  label: "Continue with Discord",
                  go: onDiscordSignIn,
                  style:
                    "height:30px;padding:0 14px;border:1px solid #6f7af5;border-radius:6px;background:#4752c4;color:#fff;font:700 12.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
                },
              ]
            : []),
        ]}
        noticeKey={(event) => {
          if (event.key === "Tab" || event.key === "Escape") {
            event.preventDefault();
            const buttons = Array.from(
              root.current?.querySelectorAll<HTMLButtonElement>(
                "[data-notice-btn]",
              ) ?? [],
            );
            const current = buttons.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const next =
              event.key === "Escape" || current < 0
                ? 0
                : (current + (event.shiftKey ? -1 : 1) + buttons.length) %
                  buttons.length;
            buttons[next]?.focus();
          }
        }}
      />
    </div>
  );
}
