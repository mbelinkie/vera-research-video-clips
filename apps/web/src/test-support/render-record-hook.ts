import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { vi } from "vitest";

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** One real React root per test. Await updates and always unmount before restoring globals. */
export async function renderRecordHook<P, T>(
  useValue: (props: P) => T,
  initial: P,
  wrap: (probe: ReactElement) => ReactElement = (probe) => probe,
) {
  const { window, document } = parseHTML("<html><body></body></html>");
  // Research reads only start while the page is visible; linkedom has no state.
  Object.defineProperty(document, "visibilityState", { value: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let current!: T;
  let mounted = true;

  function Probe({ props }: { props: P }) {
    current = useValue(props);
    return null;
  }

  async function rerender(props: P) {
    await act(async () => {
      root.render(wrap(createElement(Probe, { props })));
    });
  }

  async function unmount() {
    if (!mounted) return;
    mounted = false;
    try {
      await act(async () => root.unmount());
    } finally {
      host.remove();
    }
  }

  try {
    await rerender(initial);
  } catch (error) {
    await unmount();
    throw error;
  }
  return {
    get current() {
      return current;
    },
    rerender,
    unmount,
  };
}
