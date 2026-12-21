import type { SoakCounters } from "./soak-measurement.ts";

declare global {
  interface Window {
    __researchSoak: {
      counters(): SoakCounters;
      visibility(state: DocumentVisibilityState): void;
    };
  }
}

/** Serialized into Chromium before app startup. Track IDs, not DOM or callback
 * references; native CDP counters measure listeners and detached DOM. */
export function installSoakBrowser({ duration }: { duration: number }) {
  const timeouts = new Set<number>();
  const intervals = new Set<number>();
  const urls = new Set<string>();
  let createdUrls = 0,
    revokedUrls = 0,
    players = 0,
    createdPlayers = 0,
    destroyedPlayers = 0,
    playerReads = 0,
    plays = 0,
    pauses = 0;
  // Narrow away Node global timer overloads: this runs only in a browser.
  const browserWindow: Window = window;
  const setTimeoutNative = browserWindow.setTimeout.bind(browserWindow);
  const clearTimeoutNative = browserWindow.clearTimeout.bind(browserWindow);
  const setIntervalNative = browserWindow.setInterval.bind(browserWindow);
  const clearIntervalNative = browserWindow.clearInterval.bind(browserWindow);
  browserWindow.setTimeout = (
    handler: TimerHandler,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof handler !== "function")
      throw new Error("Unexpected string timer in soak");
    const id = setTimeoutNative(
      function (this: Window, ...callbackArgs: unknown[]) {
        timeouts.delete(id);
        Reflect.apply(handler, this, callbackArgs);
      },
      delay,
      ...args,
    );
    timeouts.add(id);
    return id;
  };
  browserWindow.setInterval = (
    handler: TimerHandler,
    delay?: number,
    ...args: unknown[]
  ) => {
    const id = setIntervalNative(handler, delay, ...args);
    intervals.add(id);
    return id;
  };
  function clear(id?: number) {
    if (id !== undefined) {
      timeouts.delete(id);
      intervals.delete(id);
    }
  }
  browserWindow.clearTimeout = (id?: number) => {
    clear(id);
    clearTimeoutNative(id);
  };
  browserWindow.clearInterval = (id?: number) => {
    clear(id);
    clearIntervalNative(id);
  };
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    const url = create(blob);
    urls.add(url);
    createdUrls++;
    return url;
  };
  URL.revokeObjectURL = (url) => {
    if (urls.delete(url)) revokedUrls++;
    revoke(url);
  };
  type Events = {
    onReady(): void;
    onStateChange(event: { data: number }): void;
  };
  class Player {
    private time = 0;
    private disposed = false;
    private playing = false;
    constructor(
      _element: HTMLElement,
      private options: { events: Events },
    ) {
      players++;
      createdPlayers++;
      queueMicrotask(() => {
        if (!this.disposed) this.options.events.onReady();
      });
    }
    cueVideoById() {}
    loadVideoById(options: { startSeconds: number }) {
      this.time = options.startSeconds;
    }
    destroy() {
      if (this.disposed) throw new Error("Player destroyed twice");
      this.disposed = true;
      players--;
      destroyedPlayers++;
    }
    getCurrentTime() {
      playerReads++;
      if (this.disposed) throw new Error("Disposed player polled");
      if (this.playing) this.time += 0.25;
      return this.time;
    }
    getDuration() {
      return duration;
    }
    playVideo() {
      plays++;
      this.playing = true;
      this.options.events.onStateChange({ data: 1 });
    }
    pauseVideo() {
      pauses++;
      this.playing = false;
      this.options.events.onStateChange({ data: 2 });
    }
    seekTo(seconds: number) {
      this.time = seconds;
    }
    setVolume() {}
    mute() {}
    unMute() {}
  }
  let state: DocumentVisibilityState = "visible";
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: () => state },
    hidden: { configurable: true, get: () => state === "hidden" },
  });
  Object.assign(window, {
    YT: { Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 } },
    __researchSoak: {
      counters: () => ({
        timeouts: timeouts.size,
        intervals: intervals.size,
        urls: urls.size,
        createdUrls,
        revokedUrls,
        players,
        createdPlayers,
        destroyedPlayers,
        playerReads,
        plays,
        pauses,
      }),
      visibility: (next: DocumentVisibilityState) => {
        state = next;
        document.dispatchEvent(new Event("visibilitychange"));
      },
    },
  });
}
