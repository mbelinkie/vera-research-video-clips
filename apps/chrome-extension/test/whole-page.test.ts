import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LIMITS,
  LongPageStopped,
  TIMES,
  captureLongPage,
} from "../src/long-page.mjs";
import { PARTS, WORDS, WholePage } from "../src/whole-page.mjs";
import {
  SavedPageMaxPictureBytes,
  SavedPageMaxPixels,
  SavedPageMaxStripBytes,
  SavedPageMaxStripPixels,
  SavedPageMaxStripSide,
  SavedPageMaxStrips,
  SavedPageMaxWords,
  SavedPageMaxWordsBytes,
} from "@research-video/contracts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("chrome", {
    runtime: { onMessage: { addListener: () => {} } },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps to the limits the server checks", () => {
  expect(LIMITS).toEqual({
    stripPixels: SavedPageMaxStripPixels,
    stripSide: SavedPageMaxStripSide,
    strips: SavedPageMaxStrips,
    pixels: SavedPageMaxPixels,
    pictureBytes: SavedPageMaxPictureBytes,
    stripBytes: SavedPageMaxStripBytes,
    words: SavedPageMaxWords,
    wordBytes: SavedPageMaxWordsBytes,
  });
});

it("uses the approved capture and sending states without claiming completion early", () => {
  expect(WORDS.saving[0]).toBe("Saving the whole page…");
  expect(WORDS.sending[0]).toBe("Adding the whole page…");
  expect(WORDS.ready[0]).toBe("✓ Whole page captured");
  expect(WORDS.saved[0]).toBe("✓ Whole page captured");
  expect(PARTS.map(([code]) => code)).toContain("stopped_early");
});

describe("a step that never answers", () => {
  const start = {
    key: "k",
    width: 800,
    height: 600,
    view: 600,
    scale: 1,
    pinch: 1,
    visible: true,
    pageHeight: 3000,
    scrollY: 0,
    panel: false,
    quoteBottom: null,
  };
  const never = () => new Promise<never>(() => {});

  it.each(["start", "wake", "at"])("stops at its limit: %s", async (stuck) => {
    const outcome = captureLongPage({
      page: {
        call: (name) => (name === stuck ? never() : Promise.resolve(start)),
      },
      photograph: never,
    }).catch((error: LongPageStopped) => error.reason);
    await vi.advanceTimersByTimeAsync(TIMES.wake! + TIMES.page!);
    expect(await outcome).toBe("slow");
  });

  it("bounds an in-flight call by the whole-capture time left", async () => {
    const photograph = vi.fn(never);
    const outcome = captureLongPage({
      page: {
        call: async (name) => {
          if (name === "wake") return never();
          vi.setSystemTime(Date.now() + TIMES.whole! - 100);
          return start;
        },
      },
      photograph,
    }).catch((error: LongPageStopped) => error.reason);
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toBe("slow");
    expect(photograph).not.toHaveBeenCalled();
  });

  it("stops when Chrome never returns a photograph", async () => {
    const outcome = captureLongPage({
      page: { call: async () => ({ ...start, words: [], moving: [] }) },
      photograph: never,
    }).catch((error: LongPageStopped) => error.reason);
    await vi.advanceTimersByTimeAsync(TIMES.photo! + 1000);
    expect(await outcome).toBe("slow");
  });

  it("keeps only the quick picture when the whole-capture deadline passes before the first screen", async () => {
    const photograph = vi.fn(never);
    const outcome = captureLongPage({
      page: {
        call: async (name) => {
          if (name === "wake") vi.setSystemTime(Date.now() + TIMES.whole! + 1);
          return start;
        },
      },
      photograph,
    });
    await expect(outcome).rejects.toMatchObject({ reason: "slow" });
    expect(photograph).not.toHaveBeenCalled();
  });
});

describe("the save window", () => {
  function setUp(send: (...input: any[]) => Promise<unknown>) {
    const elements = new Map<string, any>();
    const document = {
      getElementById: (id: string) => {
        if (!elements.has(id))
          elements.set(id, {
            hidden: true,
            textContent: "",
            classList: { toggle: () => {} },
            removeAttribute: () => {},
          });
        return elements.get(id);
      },
    };
    const held = { hold: vi.fn(async () => {}), drop: vi.fn(async () => {}) };
    const whole = new WholePage(
      document,
      { tabId: 1, windowId: 1, navigationKey: "k", quote: false },
      { send, pause: async () => {}, held },
    );
    whole.result = { warnings: [] };
    const save = {
      origin: "https://vera.example",
      key: "k",
      projectId: "p",
      captureId: "c",
    };
    return {
      whole,
      save,
      held,
      says: () => elements.get("whole-page-title").textContent as string,
      again: elements,
    };
  }

  it("says the tab is free once captured, and while uploading", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    let sent!: () => void;
    const send = vi.fn(
      () => new Promise<void>((resolve) => (sent = () => resolve())),
    );
    const { whole, save, again } = setUp(send);
    const detail = () => again.get("whole-page-detail").textContent as string;
    whole.result = { warnings: [] };
    whole.report(WORDS.ready);
    expect(detail()).toBe("Page captured. You can use your tab again.");
    whole.attach(save);
    expect(detail()).toBe(
      "Page captured. You can use your tab again. Keep this window open.",
    );
    await vi.advanceTimersByTimeAsync(100);
    sent();
    await vi.advanceTimersByTimeAsync(100);
    expect(detail()).toBe("");
    expect(log.mock.calls).toEqual([
      ["VERA whole page timings (ms)", { upload: expect.any(Number) }],
    ]);
    log.mockRestore();
  });

  it("logs how long a capture took, as numbers only", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const { whole } = setUp(async () => ({}));
    const start = {
      key: "k",
      address: "https://private.example/page",
      width: 800,
      height: 600,
      view: 600,
      scale: 1,
      pinch: 1,
      visible: true,
      pageHeight: 3000,
      scrollY: 0,
      panel: false,
      quoteBottom: null,
    };
    Object.assign(whole, {
      open: async () => ({
        page: {
          call: async (name: string) => {
            if (name === "at") throw new LongPageStopped("failed");
            return start;
          },
        },
        photograph: async () => {},
        release: async () => {},
        close: () => {},
      }),
    });
    await whole.capture();
    expect(log).toHaveBeenCalledTimes(1);
    const [label, timings] = log.mock.calls[0]!;
    expect(label).toBe("VERA whole page timings (ms)");
    expect(Object.keys(timings)).toContain("scroll");
    for (const value of Object.values(timings))
      expect(typeof value).toBe("number");
    log.mockRestore();
  });

  it("waits while VERA is busy, then closes once it is saved", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { status: 429 }))
      .mockResolvedValue({});
    const { whole, save, says } = setUp(send);
    const close = vi.fn();
    whole.attach(save);
    whole.whenSaved(close);
    await vi.advanceTimersByTimeAsync(2000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(says()).toBe("✓ Whole page captured");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("offers to send again after a lost connection, and never closes on it", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue({});
    const { whole, save, says, again } = setUp(send);
    const close = vi.fn();
    whole.attach(save);
    whole.whenSaved(close);
    await vi.advanceTimersByTimeAsync(2000);
    expect(says()).toBe("Couldn’t send the whole page");
    expect(close).not.toHaveBeenCalled();
    const button = again.get("whole-page-again");
    expect(button.hidden).toBe(false);
    button.onclick();
    await vi.advanceTimersByTimeAsync(2000);
    expect(says()).toBe("✓ Whole page captured");
    // The very same page: a repeat of a save that did arrive is harmless.
    expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  });

  it("stays open to say what was left out", async () => {
    const send = vi.fn(async () => ({}));
    const { whole, save, says, again, held } = setUp(send);
    const part = { warnings: [{ code: "stopped_early", y: 900 }] };
    whole.result = part;
    whole.report(WORDS.ready);
    // Before saving, the reader can try for the rest.
    expect(again.get("whole-page-again").hidden).toBe(false);
    const close = vi.fn();
    whole.attach(save);
    whole.whenSaved(close);
    await vi.advanceTimersByTimeAsync(2000);
    expect(says()).toBe("✓ Part of the page captured");
    // A saved page can't be replaced, so nothing is sent while the rest can
    // still be tried for.
    expect(send).not.toHaveBeenCalled();
    // It is held for the service worker, in case the window just closes.
    expect(held.hold.mock.calls).toEqual([[save, part]]);
    expect(held.drop).not.toHaveBeenCalled();
    expect(again.get("whole-page-again").hidden).toBe(false);
    expect(again.get("whole-page-detail").textContent).toContain(
      "Try again, or choose Close to keep this part.",
    );
    expect(close).not.toHaveBeenCalled();
    // Closing keeps the part.
    expect(await whole.keepPart()).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(held.drop).toHaveBeenCalledWith(save);
    expect(await whole.keepPart()).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("doesn't offer to try again for a picture that never finished", async () => {
    const send = vi.fn(async () => ({}));
    const { whole, save, says, again } = setUp(send);
    whole.result = {
      warnings: [
        { code: "pictures_loading", y: 4942 },
        { code: "page_longer_than_capture", y: 8000 },
      ],
    };
    whole.attach(save);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(1);
    expect(says()).toBe("✓ Top of the page captured");
    expect(again.get("whole-page-again").hidden).toBe(true);
  });

  it("offers to try again once a slow picture has begun to arrive", async () => {
    const send = vi.fn(async () => ({}));
    const { whole, save, again } = setUp(send);
    whole.picturesComing = true;
    whole.result = {
      warnings: [
        { code: "pictures_loading", y: 0 },
        { code: "page_longer_than_capture", y: 8000 },
      ],
    };
    whole.attach(save);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).not.toHaveBeenCalled();
    expect(again.get("whole-page-again").hidden).toBe(false);
  });

  it("says so when VERA can't take the part, and closes the next time", async () => {
    const send = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const { whole, save, says } = setUp(send);
    whole.result = { warnings: [{ code: "page_covered", y: 0 }] };
    whole.attach(save);
    expect(await whole.keepPart()).toBe(false);
    expect(says()).toBe("Couldn’t send the whole page");
    expect(await whole.keepPart()).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never goes back to an older part once a retry's picture is being sent", async () => {
    let sent!: () => void;
    const send = vi.fn(
      (..._input: unknown[]) =>
        new Promise<void>((resolve) => (sent = () => resolve())),
    );
    const { whole, save, says, held } = setUp(send);
    whole.result = { warnings: [{ code: "page_covered", y: 0 }] };
    whole.attach(save);
    // Try again, with the box gone, gets as far as the length limit.
    const longer = {
      warnings: [{ code: "page_longer_than_capture", y: 8000 }],
    };
    whole.result = longer;
    whole.attach(save);
    await vi.advanceTimersByTimeAsync(100);
    // Close, while that is uploading.
    expect(await whole.keepPart()).toBe(true);
    expect(whole.result).toBe(longer);
    expect(held.hold.mock.calls.at(-1)).toEqual([save, longer]);
    sent();
    await vi.advanceTimersByTimeAsync(100);
    expect(says()).toBe("✓ Top of the page captured");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stops on request, keeps the quick picture and closes", async () => {
    const send = vi.fn(async () => ({}));
    const { whole, save, says, held } = setUp(send);
    whole.result = undefined;
    const release = vi.fn(async () => {});
    whole.capturing = true;
    whole.opened = { release };
    const close = vi.fn();
    whole.attach(save);
    whole.whenSaved(close);
    await whole.stopKeepingQuick();
    await vi.advanceTimersByTimeAsync(2000);
    expect(release).toHaveBeenCalledOnce();
    expect(says()).toBe("✓ Quick picture saved");
    expect(send).not.toHaveBeenCalled();
    expect(held.drop).toHaveBeenCalledWith(save);
    expect(close).toHaveBeenCalledOnce();
  });
});
