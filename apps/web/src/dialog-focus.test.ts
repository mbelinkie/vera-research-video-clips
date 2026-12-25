import { describe, expect, it, vi } from "vitest";
import {
  dialogTabStops,
  moveMenuFocus,
  wrapDialogTab,
} from "./dialog-focus.ts";

type Options = {
  tabIndex?: number;
  disabled?: boolean;
  hidden?: boolean;
  rendered?: boolean;
  visibility?: string;
  menu?: boolean;
};

function fixture(options: Options[]) {
  const doc = {
    activeElement: null as HTMLElement | null,
    defaultView: {
      getComputedStyle: (el: HTMLElement): { visibility: string } => ({
        visibility: options[elements.indexOf(el)]?.visibility ?? "visible",
      }),
    },
  };
  const elements: HTMLElement[] = options.map((o) => {
    const el = {
      tabIndex: o.tabIndex ?? 0,
      ownerDocument: doc,
      matches: (selector: string) => selector === ":disabled" && !!o.disabled,
      closest: () => (o.hidden ? {} : null),
      getClientRects: () => (o.rendered === false ? [] : [{}]),
      focus: vi.fn(() => {
        doc.activeElement = el as unknown as HTMLElement;
      }),
    };
    return el as unknown as HTMLElement;
  });
  const root = {
    ownerDocument: doc,
    querySelectorAll: (selector: string) =>
      selector.includes("menuitem")
        ? elements.filter((_, i) => options[i]?.menu && !options[i]?.disabled)
        : elements,
  } as unknown as HTMLElement;
  function key(key: string, shiftKey = false, defaultPrevented = false) {
    return {
      key,
      shiftKey,
      defaultPrevented,
      preventDefault: vi.fn(),
      target: doc.activeElement,
    };
  }
  return { root, doc, elements, key };
}

describe("shared dialog and menu focus", () => {
  it("excludes nonsequential, disabled, hidden, inert and unrendered controls", () => {
    const { root, elements } = fixture([
      {},
      { tabIndex: -1 },
      { disabled: true },
      { hidden: true },
      { rendered: false },
      { visibility: "hidden" },
      { tabIndex: 2 },
      { tabIndex: 1 },
      {},
    ]);
    expect(dialogTabStops(root)).toEqual([
      elements[7],
      elements[6],
      elements[0],
      elements[8],
    ]);
  });

  it("wraps both edges, skips unavailable controls, and recovers lost focus", () => {
    const { root, doc, elements, key } = fixture([
      {},
      { disabled: true },
      {},
      {},
    ]);
    elements[0]!.focus();
    const backwards = key("Tab", true);
    wrapDialogTab(root, backwards);
    expect(backwards.preventDefault).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(elements[3]);
    wrapDialogTab(root, key("Tab"));
    expect(doc.activeElement).toBe(elements[0]);
    const middle = key("Tab");
    wrapDialogTab(root, middle);
    expect(middle.preventDefault).not.toHaveBeenCalled();
    doc.activeElement = null;
    wrapDialogTab(root, key("Tab"));
    expect(doc.activeElement).toBe(elements[0]);
    doc.activeElement = null;
    wrapDialogTab(root, key("Tab", true));
    expect(doc.activeElement).toBe(elements[3]);
  });

  it("leaves Escape and a nested handler's consumed Tab alone", () => {
    const { root, doc, elements, key } = fixture([{}, {}]);
    elements[1]!.focus();
    for (const event of [key("Escape"), key("Tab", false, true)]) {
      wrapDialogTab(root, event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(doc.activeElement).toBe(elements[1]);
    }
  });

  it("keeps Tab inside a dialog with no available stops", () => {
    const { root, key } = fixture([{ disabled: true }]);
    const event = key("Tab");
    wrapDialogTab(root, event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("moves between menu items with arrows and Home/End, excluding native-disabled items", () => {
    const { root, doc, elements, key } = fixture([
      { menu: true },
      { menu: true, disabled: true },
      {},
      { menu: true, tabIndex: -1 },
      { menu: true },
    ]);
    elements[0]!.focus();
    moveMenuFocus(root, key("ArrowDown"));
    expect(doc.activeElement).toBe(elements[3]);
    moveMenuFocus(root, key("End"));
    expect(doc.activeElement).toBe(elements[4]);
    moveMenuFocus(root, key("ArrowDown"));
    expect(doc.activeElement).toBe(elements[0]);
    moveMenuFocus(root, key("ArrowUp"));
    expect(doc.activeElement).toBe(elements[4]);
    moveMenuFocus(root, key("Home"));
    expect(doc.activeElement).toBe(elements[0]);
    const tab = key("Tab");
    moveMenuFocus(root, tab);
    expect(tab.preventDefault).not.toHaveBeenCalled();
  });
});
