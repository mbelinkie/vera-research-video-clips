import { vi } from "vitest";

// Node's native AbortSignal.timeout runs outside Vitest's fake timers.
export function fakeOpeningClock() {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("Timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
}
