/**
 * The work beside Help (#840). Research already lays itself out for narrower
 * windows. While the panel has part of the window, the work must do so for
 * the room that is left, so its width rules count that room instead.
 */
import { useCallback, useSyncExternalStore } from "react";

import { useHelpWidth } from "./help-state.ts";

/** Both ways to write a width rule: the build turns the first into the second. */
const WIDTH = /((?:min|max)-width:\s*|\bwidth\s*[<>]=?\s*)(\d+(?:\.\d+)?)px/gu;

/** "(max-width: 1024px)" as the work means it, with `taken` px gone. */
export const forWork = (query: string, taken: number) =>
  query.replace(
    WIDTH,
    (_, rule: string, width: string) => `${rule}${Number(width) + taken}px`,
  );

/** Whether the room for the work matches a width query. */
export function useWorkMedia(query: string, unknown: boolean) {
  return useMedia(forWork(query, useHelpWidth()), unknown);
}

/** Whether the whole window does, for what Help does not make narrower. */
export function useMedia(own: string, unknown: boolean) {
  return useSyncExternalStore(
    useCallback(
      (changed: () => void) => {
        if (typeof window.matchMedia !== "function") return () => {};
        const media = window.matchMedia(own);
        media.addEventListener("change", changed);
        return () => media.removeEventListener("change", changed);
      },
      [own],
    ),
    () =>
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(own).matches
        : unknown,
    () => unknown,
  );
}

const written = new WeakMap<CSSMediaRule, string>();

/** The header keeps the whole window, so its own rules stay as written. */
const headerOnly = (rule: CSSMediaRule) =>
  [...rule.cssRules].every(
    (inner) =>
      inner instanceof CSSStyleRule &&
      inner.selectorText.startsWith(".research-frame-header"),
  );

function fitRules(rules: CSSRuleList, taken: number) {
  for (const rule of rules) {
    if (rule instanceof CSSMediaRule && !headerOnly(rule)) {
      const original = written.get(rule) ?? rule.media.mediaText;
      if (forWork(original, 1) !== original) {
        written.set(rule, original);
        const next = forWork(original, taken);
        if (rule.media.mediaText !== next) rule.media.mediaText = next;
      }
    }
    if (rule instanceof CSSGroupingRule) fitRules(rule.cssRules, taken);
  }
}

/**
 * Makes the style sheets' width rules count the room the panel leaves, and
 * returns what puts them back. Sheets that load later (PDF) are included.
 */
export function fitStylesToWork(taken: number): () => void {
  const fit = (width: number) => {
    for (const sheet of document.styleSheets) {
      try {
        fitRules(sheet.cssRules, width);
      } catch {
        // Another site's sheet cannot be read, and has none of our rules.
      }
    }
  };
  fit(taken);
  const again = () => fit(taken);
  const observer = new MutationObserver(again);
  observer.observe(document.head, { childList: true });
  document.head.addEventListener("load", again, true);
  return () => {
    observer.disconnect();
    document.head.removeEventListener("load", again, true);
    fit(0);
  };
}
