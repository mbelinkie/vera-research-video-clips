import { act, type ReactNode } from "react";
import { parseHTML } from "linkedom";
import { vi } from "vitest";

export function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Real React root, with only the DOM features linkedom does not implement. */
export async function renderPanel(element: ReactNode) {
  const { window, document } = parseHTML("<html><body></body></html>");
  // React detects native input events at module initialization.
  Object.defineProperty(document, "oninput", { value: null });
  // Research reads only run while the page is visible; linkedom leaves this unset.
  Object.defineProperty(document, "visibilityState", { value: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("getComputedStyle", () => ({ overflowY: "visible" }));
  const elementPrototype = window.HTMLElement.prototype;
  const rect = Object.getOwnPropertyDescriptor(
    elementPrototype,
    "getBoundingClientRect",
  );
  if (!elementPrototype.getBoundingClientRect)
    Object.defineProperty(elementPrototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
      }),
    });
  const prototype = Object.getPrototypeOf(document.createElement("dialog"));
  const textarea = Object.getPrototypeOf(document.createElement("textarea"));
  const textareaValue = Object.getOwnPropertyDescriptor(textarea, "value")!;
  const liveValues = new WeakMap<HTMLTextAreaElement, string>();
  // React initializes a textarea through defaultValue. Linkedom only models
  // the text content, so give it the browser's separate live value.
  Object.defineProperties(textarea, {
    defaultValue: {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return this.textContent;
      },
      set(this: HTMLTextAreaElement, value: string) {
        this.textContent = value;
      },
    },
    value: {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return liveValues.get(this) ?? this.defaultValue;
      },
      set(this: HTMLTextAreaElement, value: string) {
        liveValues.set(this, value);
      },
    },
  });
  Object.defineProperties(prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value(this: HTMLElement) {
        this.removeAttribute("open");
      },
    },
  });
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  async function unmount() {
    try {
      await act(async () => root.unmount());
    } finally {
      host.remove();
      delete prototype.showModal;
      delete prototype.close;
      delete textarea.defaultValue;
      Object.defineProperty(textarea, "value", textareaValue);
      if (rect)
        Object.defineProperty(elementPrototype, "getBoundingClientRect", rect);
      else
        delete (elementPrototype as Partial<HTMLElement>).getBoundingClientRect;
      vi.unstubAllGlobals();
    }
  }

  function find<T extends HTMLElement>(selector: string): T {
    const node = host.querySelector<T>(selector);
    if (!node) throw new Error(`Missing panel element: ${selector}`);
    return node;
  }

  function button(label: string) {
    const node = Array.from(host.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!node) throw new Error(`Missing button: ${label}`);
    return node;
  }

  function click(node: HTMLElement) {
    node.dispatchEvent(new window.Event("click", { bubbles: true }));
  }

  function type(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
    // Linkedom reports null rather than the HTML default input type "text".
    if (node.tagName === "INPUT" && !node.getAttribute("type"))
      node.setAttribute("type", "text");
    // Bypass React's value tracker as a native user edit would.
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(node),
      "value",
    )?.set;
    if (!setter) throw new Error("Missing native value setter");
    setter.call(node, value);
    node.dispatchEvent(new window.Event("input", { bubbles: true }));
  }

  try {
    await act(async () => root.render(element));
  } catch (error) {
    await unmount();
    throw error;
  }
  return {
    host,
    find,
    button,
    click,
    type,
    unmount,
    rerender: async (next: ReactNode) => {
      await act(async () => root.render(next));
    },
  };
}
