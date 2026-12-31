/** Focus order shared by the lifted dialog controllers. Keep the design's DOM
 * order, excluding controls that cannot actually take sequential focus. */
const FOCUSABLE =
  'button,input,textarea,select,a[href],summary,[tabindex],[contenteditable="true"]';

export function dialogTabStops(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter(
      (element) =>
        element.tabIndex >= 0 &&
        !element.matches(":disabled") &&
        !element.closest("[inert], [hidden]") &&
        (element.getClientRects?.().length ?? 0) > 0 &&
        element.ownerDocument.defaultView?.getComputedStyle?.(element)
          .visibility !== "hidden",
    )
    .sort((a, b) => {
      // Positive tabindex, if present, follows the browser's ordering.
      const order = (el: HTMLElement) => el.tabIndex || Number.MAX_SAFE_INTEGER;
      return order(a) - order(b);
    });
}

/** Wrap only at an edge (or when focus was lost to a disabled control). Native
 * Tab handles movement in the middle; non-modal popovers must not use this. */
export function wrapDialogTab(
  root: HTMLElement,
  event: Pick<
    KeyboardEvent,
    "key" | "shiftKey" | "preventDefault" | "defaultPrevented"
  >,
): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const stops = dialogTabStops(root);
  const active = root.ownerDocument.activeElement;
  const index = stops.indexOf(active as HTMLElement);
  if (index < 0 && active && root.contains(active)) {
    // A heading focused by script still has a place in sequential navigation.
    const direction = event.shiftKey
      ? Node.DOCUMENT_POSITION_PRECEDING
      : Node.DOCUMENT_POSITION_FOLLOWING;
    if (stops.some((stop) => active.compareDocumentPosition(stop) & direction))
      return;
  }
  const destination = event.shiftKey
    ? index <= 0
      ? stops.at(-1)
      : undefined
    : index < 0 || index === stops.length - 1
      ? stops[0]
      : undefined;
  if (destination) {
    event.preventDefault();
    destination.focus();
  } else if (!stops.length) {
    event.preventDefault();
  }
}

/** Common menu keyboard navigation. aria-disabled items stay discoverable;
 * native disabled items cannot take focus. Escape belongs to the owner. */
export function moveMenuFocus(
  root: HTMLElement,
  event: Pick<
    KeyboardEvent,
    "key" | "target" | "preventDefault" | "defaultPrevented"
  >,
): void {
  if (event.defaultPrevented) return;
  // Menu items may leave the Tab order (roving tabindex), so not dialogTabStops.
  const items = Array.from(
    root.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
  );
  const current = items.indexOf(event.target as HTMLElement);
  if (current < 0) return;
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : event.key === "ArrowDown"
          ? (current + 1) % items.length
          : event.key === "ArrowUp"
            ? (current - 1 + items.length) % items.length
            : undefined;
  if (next === undefined) return;
  event.preventDefault();
  items[next]?.focus();
}
