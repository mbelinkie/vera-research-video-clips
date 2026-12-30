import { holder, isRefused, sendPage } from "./held-page.mjs";
import { LongPageStopped, captureLongPage, within } from "./long-page.mjs";

/** Every new word this puts on screen. docs/prototypes/issue-905 shows them. */
export const WORDS = {
  saving: [
    "Saving the whole page…",
    "Keep the page in front. You can fill in the rest and save now.",
  ],
  sending: ["Adding the whole page…", "Keep this window open."],
  /** The page is back with the reader. */
  free: "Page captured. You can use your tab again.",
  uploading: [
    "Adding the whole page…",
    "Page captured. You can use your tab again. Keep this window open.",
  ],
  ready: ["✓ Whole page captured", ""],
  saved: ["✓ Whole page captured", ""],
  /** After saving, while part of the page can still be tried again. */
  keep: "Try again, or choose Close to keep this part.",
  switched: [
    "The whole page wasn’t saved",
    "You switched tabs or covered the window. Your quick picture is kept.",
  ],
  changed: [
    "The whole page wasn’t saved",
    "The page or window changed. Your quick picture is kept.",
  ],
  again: [
    "The whole page wasn’t saved",
    "You saved from this page again. Your quick picture is kept.",
  ],
  zoomed: [
    "The whole page wasn’t saved",
    "Pinch back to normal size, then try again. Your quick picture is kept.",
  ],
  mismatch: [
    "The whole page wasn’t saved",
    "Chrome’s picture didn’t match the words. Your quick picture is kept.",
  ],
  failed: [
    "The whole page wasn’t saved",
    "The page didn’t answer in time. Your quick picture is kept.",
  ],
  unsent: ["Couldn’t send the whole page", "Your quick picture is saved."],
  refused: [
    "VERA couldn’t keep the whole page",
    "Your quick picture is saved.",
  ],
};
/** What was left out, worst first. Only the first that applies is shown. */
export const PARTS = [
  [
    "page_covered",
    "Part of the page",
    "A box covers the page, so VERA stopped there.",
  ],
  ["inner_scroll", "First screen", "This page scrolls inside a panel."],
  [
    "stopped_early",
    "Part of the page",
    "Further down, Chrome’s picture didn’t match the words.",
  ],
  [
    "quote_below_capture",
    "Top of the page",
    "Your quote is further down. It’s in the quick picture.",
  ],
  ["page_longer_than_capture", "Top of the page", "The rest is too long."],
];

/**
 * Trying again can't change these: the length of the page, and a picture that
 * never began to arrive, which has been waited for already.
 */
const LASTING = new Set([
  "page_longer_than_capture",
  "quote_below_capture",
  "pictures_loading",
]);

/** Connects the page being saved to `captureLongPage`. */
export async function openPage(target) {
  const { tabId, windowId, navigationKey } = target;
  const [injected] = await within(
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ["page-agent.js"],
    }),
    10_000,
  );
  const port = chrome.tabs.connect(tabId, {
    name: "vera.long-page",
    ...(injected?.documentId
      ? { documentId: injected.documentId }
      : { frameId: 0 }),
  });
  const waiting = new Map();
  let nextId = 0;
  let closed = false;
  let switched = false;
  const onActivated = (active) => {
    if (active.windowId === windowId && active.tabId !== tabId) switched = true;
  };
  chrome.tabs.onActivated.addListener(onActivated);
  port.onMessage.addListener(({ id, ok, value }) => {
    const { resolve, reject } = waiting.get(id) ?? {};
    waiting.delete(id);
    if (ok) resolve?.(value);
    else reject?.(new LongPageStopped("failed"));
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    closed = true;
    for (const { reject } of waiting.values())
      reject(new LongPageStopped("changed"));
    waiting.clear();
  });

  async function inFront() {
    const [tab, frame] = await Promise.all([
      chrome.tabs.get(tabId).catch(() => null),
      chrome.windows.get(windowId).catch(() => null),
    ]);
    if (!tab) throw new LongPageStopped("changed");
    if (
      switched ||
      !tab.active ||
      tab.windowId !== windowId ||
      !frame ||
      frame.state === "minimized"
    )
      throw new LongPageStopped("switched");
  }

  return {
    page: {
      async call(name, input) {
        if (closed) throw new LongPageStopped("changed");
        const id = ++nextId;
        const answer = new Promise((resolve, reject) =>
          waiting.set(id, { resolve, reject }),
        );
        port.postMessage({ id, name, input });
        const value = await answer;
        // The page the quick picture is of. Its #part may have moved on.
        if (
          name === "start" &&
          !navigationKey
            .replace(/#[^|]*/u, "")
            .startsWith(`${value.address}|${value.key}|`)
        )
          throw new LongPageStopped("changed");
        return value;
      },
    },
    /** `taken` is called once Chrome has the picture, before it is decoded. */
    async photograph(taken = () => {}) {
      for (let attempt = 0; ; attempt++) {
        await inFront();
        let url;
        try {
          url = await chrome.tabs.captureVisibleTab(windowId, {
            format: "png",
          });
        } catch {
          await inFront();
          // Chrome allows two pictures a second across the whole extension.
          if (attempt >= 3) throw new LongPageStopped("failed");
          await new Promise((resolve) => setTimeout(resolve, 700));
          continue;
        }
        // The tab in front could have changed while Chrome took the picture.
        await inFront();
        taken();
        return createImageBitmap(await (await fetch(url)).blob());
      }
    },
    /** Puts the page back now, and lets go of it. */
    async release() {
      const id = ++nextId;
      const answer = new Promise((resolve, reject) =>
        waiting.set(id, { resolve, reject }),
      );
      if (!closed) port.postMessage({ id, name: "restore" });
      await within(answer, 1_000).catch(() => {});
      for (const { reject } of waiting.values())
        reject(new LongPageStopped("changed"));
      this.close();
    },
    /** The page puts itself back when this closes. */
    close() {
      chrome.tabs.onActivated.removeListener(onActivated);
      if (!closed) port.disconnect();
      closed = true;
    },
  };
}

/** The part of the save window that saves the whole page and says how it goes. */
export class WholePage {
  constructor(document, target, tools = {}) {
    this.target = target;
    this.open = tools.open ?? openPage;
    this.sending = { send: tools.send, pause: tools.pause };
    this.held = tools.held ?? holder();
    const byId = (id) => document.getElementById(id);
    this.section = byId("whole-page");
    this.title = byId("whole-page-title");
    this.progress = byId("whole-page-progress");
    this.detail = byId("whole-page-detail");
    this.again = byId("whole-page-again");
    this.stop = byId("whole-page-stop");
    this.stop.onclick = () => void this.stopKeepingQuick();
    this.section.hidden = false;
    this.closers = [];
    // A new save of the same page needs it back as the reader left it.
    chrome.runtime.onMessage.addListener((message, _sender, reply) => {
      if (
        message?.type !== "vera.long-page.release" ||
        message.tabId !== target.tabId ||
        !this.opened
      )
        return undefined;
      this.released = true;
      this.opened.release().then(() => reply(true));
      return true;
    });
  }

  say([title, detail], { progress, again, careful = false } = {}) {
    // Screen readers hear a new line, not every percent.
    if (this.title.textContent !== title) this.title.textContent = title;
    this.detail.textContent = detail;
    this.progress.hidden = progress === undefined;
    if (progress === null) this.progress.removeAttribute("value");
    else if (progress !== undefined)
      this.progress.value = Math.round(progress * 100);
    this.again.hidden = !again;
    this.again.onclick = again ?? null;
    this.section.classList.toggle("careful", careful);
  }

  async capture() {
    if (this.capturing || this.uploading || this.stopped) return;
    this.capturing = true;
    this.result = undefined;
    this.timeLimited = false;
    this.quoteMoved = false;
    this.picturesComing = false;
    this.freed = false;
    const timings = {};
    this.stop.hidden = !this.save;
    this.say(this.save ? WORDS.sending : WORDS.saving, { progress: 0 });
    let opened;
    this.released = false;
    try {
      opened = await this.open(this.target);
      this.opened = opened;
      if (this.stopped || this.closing) {
        await opened.release();
        return;
      }
      const result = await captureLongPage({
        page: opened.page,
        photograph: (taken) => opened.photograph(taken),
        quote: this.target.quote,
        onProgress: (progress) => {
          if (!this.stopped && !this.closing)
            this.say(this.save ? WORDS.sending : WORDS.saving, { progress });
        },
        onTimeLimit: () => {
          this.timeLimited = true;
        },
        onQuoteMoved: () => {
          this.quoteMoved = true;
        },
        onPicturesComing: () => {
          this.picturesComing = true;
        },
        onRestored: () => {
          if (this.stopped || this.closing) return;
          this.freed = true;
          this.say(
            this.save ? WORDS.uploading : [WORDS.saving[0], WORDS.free],
            { progress: null },
          );
        },
        timings,
      });
      if (this.stopped || this.closing) return;
      this.result = result;
      if (this.worthRetrying()) this.part = result;
    } catch (error) {
      if (this.stopped || this.closing) return;
      const reason = this.released
        ? "again"
        : error instanceof LongPageStopped
          ? error.reason
          : "failed";
      this.say(WORDS[reason] ?? WORDS.failed, {
        careful: true,
        again: () => void this.capture(),
      });
      return;
    } finally {
      // Numbers only: never the page's words or address.
      if (opened) console.info("VERA whole page timings (ms)", timings);
      this.capturing = false;
      this.opened = undefined;
      this.stop.hidden = true;
      opened?.close();
    }
    if (!this.result || this.stopped || this.closing) return;
    if (this.report(WORDS.ready)) {
      if (this.save) await this.upload();
    } else if (this.save) void this.held.hold(this.save, this.part);
  }

  /** The quick picture is saved: the whole page can be added to it. */
  attach(save) {
    if (!save.captureId) return;
    this.save = save;
    this.stop.hidden = !this.capturing;
    if (this.capturing)
      this.say(this.freed ? WORDS.uploading : WORDS.sending, {
        progress: null,
      });
    if (!this.result) return;
    if (this.report(WORDS.ready)) void this.upload();
    else {
      this.part = this.result;
      void this.held.hold(save, this.part);
    }
  }

  /**
   * A saved whole page can't be replaced. So part of one waits here, with Try
   * again beside it, and is saved when the person chooses Close. If the window
   * closes any other way, the service worker saves it. Answers whether the
   * window can close.
   */
  async keepPart() {
    if (this.closing) return false;
    const whole = this.result && !this.result.warnings.length;
    if (!this.save || !this.part || whole || this.finished || this.gaveUp)
      return true;
    this.closing = true;
    this.result = this.part;
    await this.opened?.release();
    await this.upload();
    this.closing = false;
    // If VERA couldn't take it, say so once. Closing again then closes.
    this.gaveUp = !this.finished;
    return this.finished === true;
  }

  async stopKeepingQuick() {
    if (!this.save || this.uploading || this.stopped) return;
    this.stopped = true;
    this.result = undefined;
    this.stop.hidden = true;
    this.say(["✓ Quick picture saved", ""]);
    void this.held.drop(this.save);
    if (this.opened) await this.opened.release();
    this.finished = true;
    if (this.closers.length) this.closeSoon();
  }

  /** Runs `close` once the whole page is safely saved with nothing to add. */
  whenSaved(close) {
    this.closers.push(close);
    if (this.finished) this.closeSoon();
  }

  closeSoon() {
    setTimeout(() => this.closers.forEach((close) => close()), 900);
  }

  /** Whether another try could save more than this one did. */
  worthRetrying() {
    return (
      this.timeLimited ||
      this.quoteMoved ||
      this.picturesComing ||
      this.result.warnings.some(({ code }) => !LASTING.has(code))
    );
  }

  /** Says what was left out, if anything was. */
  report([title, detail]) {
    const codes = new Set(this.result.warnings.map(({ code }) => code));
    if (this.timeLimited) codes.delete("page_longer_than_capture");
    const retry = this.worthRetrying();
    const held = retry && this.save && !this.finished;
    const notice = PARTS.find(([code]) => codes.has(code));
    const part = this.timeLimited
      ? [null, "Part of the page", notice?.[2] ?? ""]
      : notice;
    // Not saved yet, and nothing to try again for: say the tab is free.
    const after = this.save || retry ? detail : WORDS.free;
    this.say(
      part
        ? [
            title.replace("Whole page", part[1]),
            [part[2], held ? WORDS.keep : after].join(" ").trim(),
          ]
        : [title, after],
      {
        careful: part !== undefined,
        again:
          part && retry && !this.finished
            ? () => void this.capture()
            : undefined,
      },
    );
    // Nothing to try again for, so it is saved like a whole page.
    return part === undefined || !retry;
  }

  async upload() {
    if (this.uploading || this.stopped) return;
    this.uploading = true;
    this.say(WORDS.uploading, { progress: null });
    const from = Date.now();
    // Replaces any part held before, in case the window closes meanwhile.
    void this.held.hold(this.save, this.result);
    // So Close can't go back to an older part while this one is on its way.
    this.part = undefined;
    try {
      const receipt = await sendPage(this.save, this.result, this.sending);
      void this.held.drop(this.save);
      if (receipt?.problem === "picture") {
        this.finished = true;
        this.say(
          [
            "The whole picture could not be kept",
            "Its words are kept in Settings.",
          ],
          { careful: true },
        );
        return;
      }
    } catch (error) {
      const refused = isRefused(error);
      if (refused) void this.held.drop(this.save);
      this.say(refused ? WORDS.refused : WORDS.unsent, {
        careful: true,
        again: refused ? undefined : () => void this.upload(),
      });
      return;
    } finally {
      this.uploading = false;
      console.info("VERA whole page timings (ms)", {
        upload: Date.now() - from,
      });
    }
    this.finished = true;
    if (this.closing) return;
    this.report(WORDS.saved);
    if (this.closers.length) this.closeSoon();
  }
}
