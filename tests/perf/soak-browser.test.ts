import { afterEach, expect, test, vi } from "vitest";
import { installSoakBrowser } from "./soak-browser.ts";

afterEach(() => vi.unstubAllGlobals());

test("instrumentation counts live IDs without retaining completed timers or URLs", async () => {
  let nextId = 0;
  const tasks = new Map<number, () => void>();
  const events: string[] = [];
  const set = (callback: () => void) => {
    const id = ++nextId;
    tasks.set(id, callback);
    return id;
  };
  const clear = (id: number) => {
    tasks.delete(id);
  };
  const fakeWindow = {
    setTimeout: set,
    clearTimeout: clear,
    setInterval: set,
    clearInterval: clear,
  };
  const fakeDocument = {
    dispatchEvent: (event: Event) => events.push(event.type),
  };
  const revoke = vi.fn();
  const fakeURL = {
    createObjectURL: () => "blob:fixture",
    revokeObjectURL: revoke,
  };
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("URL", fakeURL);
  installSoakBrowser({ duration: 100 });
  const counters = () => window.__researchSoak.counters();
  const callback = vi.fn();
  const timeout = window.setTimeout(callback, 1);
  const interval = window.setInterval(callback, 2);
  expect(counters()).toMatchObject({ timeouts: 1, intervals: 1 });
  tasks.get(timeout)!();
  expect(callback).toHaveBeenCalledOnce();
  expect(counters().timeouts).toBe(0);
  window.clearTimeout(interval);
  expect(counters().intervals).toBe(0);

  const url = URL.createObjectURL(new Blob(["fixture"]));
  expect(counters()).toMatchObject({ urls: 1, createdUrls: 1, revokedUrls: 0 });
  URL.revokeObjectURL(url);
  URL.revokeObjectURL(url);
  expect(counters()).toMatchObject({ urls: 0, createdUrls: 1, revokedUrls: 1 });
  expect(revoke).toHaveBeenCalledTimes(2);

  window.__researchSoak.visibility("hidden");
  expect(document.hidden).toBe(true);
  window.__researchSoak.visibility("visible");
  expect(document.visibilityState).toBe("visible");
  expect(events).toEqual(["visibilitychange", "visibilitychange"]);
});
