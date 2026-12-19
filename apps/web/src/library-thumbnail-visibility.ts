import { useEffect, useMemo, useState } from "react";

/**
 * Observe the existing Library row elements, not a new wrapper around them.
 * The viewport observer also accounts for clipping by a nested scroll pane.
 * Offscreen rows retain their ordinary fixed-size design placeholders.
 */
export function observeLibraryThumbnailRows(
  list: HTMLElement,
  publish: (ids: ReadonlySet<string>) => void,
) {
  const rows = new Map<Element, string>();
  const visible = new Set<string>();
  let active = true;
  const observer = new IntersectionObserver(
    (entries) => {
      if (!active) return;
      let changed = false;
      for (const entry of entries) {
        const id = rows.get(entry.target);
        if (id === undefined || entry.target.parentElement !== list) continue;
        if (entry.isIntersecting && !visible.has(id)) {
          visible.add(id);
          changed = true;
        } else if (!entry.isIntersecting && visible.delete(id)) changed = true;
      }
      if (changed) publish(new Set(visible));
    },
    { rootMargin: "160px 0px" },
  );
  function reconcile() {
    if (!active) return;
    let changed = false;
    for (const [row, id] of rows) {
      if (row.parentElement === list && row.getAttribute("data-row") === id)
        continue;
      observer.unobserve(row);
      rows.delete(row);
      if (visible.delete(id)) changed = true;
    }
    for (const row of list.children) {
      const id = row.getAttribute("data-row");
      if (id === null || rows.has(row)) continue;
      rows.set(row, id);
      observer.observe(row);
    }
    if (changed) publish(new Set(visible));
  }
  const mutations = new MutationObserver(reconcile);
  // Rows have stable React keys. Ignore subtree changes from image paints,
  // hover previews and metadata; only membership of the list matters.
  mutations.observe(list, { childList: true });
  reconcile();
  return () => {
    active = false;
    mutations.disconnect();
    observer.disconnect();
  };
}

export function useLibraryThumbnailVisibility(
  list: HTMLElement | null,
  enabled: boolean,
) {
  const scope = useMemo(() => ({}), [list, enabled]);
  const [seen, setSeen] = useState<{
    scope: object;
    ids: ReadonlySet<string>;
  }>();
  const supported =
    typeof IntersectionObserver !== "undefined" &&
    typeof MutationObserver !== "undefined";
  useEffect(() => {
    if (!list || !enabled || !supported) return;
    return observeLibraryThumbnailRows(list, (ids) => setSeen({ scope, ids }));
  }, [list, enabled, scope, supported]);
  return (id: string) =>
    enabled && (!supported || (seen?.scope === scope && seen.ids.has(id)));
}
