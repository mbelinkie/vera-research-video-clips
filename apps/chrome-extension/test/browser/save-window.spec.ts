import type { BrowserContext, Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  accepted,
  codes,
  expect,
  judge,
  openLab,
  test as base,
  wordsOn,
} from "./harness.ts";

// The whole path with the extension's own permissions: the toolbar button,
// the native popup, the durable worker, and what reaches VERA. Only the test server is pregranted.
type Lab = Awaited<ReturnType<typeof openLab>>;
type TimingSample = {
  milestones: Record<string, number>;
  wholePage: Record<string, number>;
};
type TimingWorker = typeof globalThis & {
  veraCaptureTimingSink?: (sample: TimingSample) => void;
  captureTimingSample?: TimingSample;
};
const test = base.extend<{ real: Lab }>({
  real: async ({}, use) => {
    const real = await openLab({ engine: false });
    await use(real);
    await real.close();
  },
});

async function connect(lab: Lab, longPage?: boolean) {
  await lab.worker.evaluate(
    async ([origin, on]) => {
      const { chrome } = globalThis as any;
      await chrome.storage.local.set({
        connection: { origin, key: "a".repeat(64) },
        ...(on !== undefined && { longPageCapture: on }),
      });
    },
    [lab.server.origin, longPage] as const,
  );
}

/** An extension page that can reach the toolbar menu. It never stays in front. */
async function openHelper({ context, id }: Lab, page: Page) {
  const helper = await context.newPage();
  await helper.goto(`chrome-extension://${id}/popup.html`);
  await page.bringToFront();
  return helper;
}

/** Drive the actual native popup and check where the action opens. */
async function menu(
  lab: Lab,
  page: Page,
  action:
    | "page"
    | "quote"
    | "retry"
    | "keep"
    | "inspect"
    | "unfinished"
    | "settings"
    | "youtube"
    | "youtube-moment",
  expected?: string,
  note?: string,
) {
  const { context, id } = lab;
  const helper = await openHelper(lab, page);
  const cdp = await context.browser()!.newBrowserCDPSession();
  const existing = new Set(context.pages());
  const video = action === "youtube" || action === "youtube-moment";
  const title = video ? await page.title() : undefined;
  try {
    await helper.waitForFunction(
      () =>
        (window as any).chrome.extension.getViews({ type: "popup" }).length ===
        0,
      undefined,
      { polling: 100, timeout: 10_000 },
    );
    const { targetInfos } = await cdp.send("Target.getTargets", {
      filter: [{ type: "tab" }],
    });
    await cdp.send("Extensions.triggerAction", {
      id,
      targetId: targetInfos.find(({ url }) => url === page.url())!.targetId,
    });
    if (video) {
      await helper.waitForFunction(
        (title) =>
          (window as any).chrome.extension
            .getViews({ type: "popup" })[0]
            ?.document.querySelector("#source-title")?.textContent === title,
        title,
        { polling: 100, timeout: 10_000 },
      );
      const laterTitle = "A later tab title";
      await page.evaluate((title) => (document.title = title), laterTitle);
      await expect
        .poll(() =>
          lab.worker.evaluate(async (url) => {
            const tabs = await (globalThis as any).chrome.tabs.query({});
            return tabs.find((tab: { url?: string }) => tab.url === url)?.title;
          }, page.url()),
        )
        .toBe(laterTitle);
    }
    await helper.waitForFunction(
      ({ action, expected, host, note, title }) => {
        const [popup] = (window as any).chrome.extension.getViews({
          type: "popup",
        }) as Window[];
        if (popup?.document.readyState !== "complete") return false;
        const doc = popup.document;
        if (
          expected &&
          !doc
            .querySelector("#web-save-message")
            ?.textContent?.includes(expected)
        )
          return false;
        if (action === "inspect") {
          const selected = doc.querySelector<HTMLElement>("#selected-words");
          const button = doc.querySelector<HTMLButtonElement>(
            'button[data-kind="quote"]',
          );
          if (
            !selected ||
            selected.hidden ||
            !button ||
            button.hidden ||
            button.disabled
          )
            return false;
          const rect = button.getBoundingClientRect();
          if (rect.bottom > popup.innerHeight || rect.top < 0)
            throw new Error("Quote action is out of view");
          if (doc.querySelector("#speaker, #speaker-title"))
            throw new Error("Speaker fields remain");
          if (
            doc.querySelector("#source-title")?.textContent !==
              "Synthetic page" ||
            doc.querySelector("#source-host")?.textContent !== host
          )
            throw new Error("Missing source title or site");
          popup.close();
          return true;
        }
        if (action === "settings") {
          const link = [...doc.querySelectorAll("a")].find(
            (entry) => entry.textContent === "Settings",
          );
          if (!link || link.closest("[hidden]")) return false;
          link.click();
          popup.close();
          return true;
        }
        if (action === "unfinished") {
          // A save whose own tab is gone, found again in any page's menu.
          const row = [...doc.querySelectorAll("#recoverable-list li")].find(
            (entry) => entry.textContent?.includes(note!),
          );
          const again = row?.querySelector("button");
          if (!again || row!.closest("[hidden]")) return false;
          again.click();
          return true;
        }
        const selector =
          action === "retry"
            ? "#retry-capture"
            : action === "keep"
              ? "#keep-part"
              : `button[data-kind="${action}"]`;
        const button = doc.querySelector<HTMLButtonElement>(selector);
        if (
          !button ||
          button.hidden ||
          button.disabled ||
          button.closest("[hidden]")
        )
          return false;
        if (title && doc.querySelector("#source-title")?.textContent !== title)
          return false;
        if (note !== undefined) {
          const field =
            doc.querySelector<HTMLTextAreaElement>("#toolbar-note")!;
          field.value = note;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        button.click();
        return true;
      },
      { action, expected, host: new URL(page.url()).hostname, note, title },
      { polling: 100, timeout: 20_000 },
    );
    await helper.waitForFunction(
      () =>
        (window as any).chrome.extension.getViews({ type: "popup" }).length ===
        0,
      undefined,
      { polling: 100, timeout: 20_000 },
    );
    if (video) return;
    if (action !== "settings")
      expect(
        context.pages().filter((candidate) => !existing.has(candidate)),
      ).toEqual([]);
    expect(
      context
        .pages()
        .some((candidate) =>
          candidate.url().startsWith(`chrome-extension://${id}/confirm.html`),
        ),
    ).toBe(false);
  } finally {
    await cdp.detach();
    await helper.close();
  }
}

for (const mode of ["moment", "whole video", "ad playing"]) {
  test(`Save video shows the menu title and inline radio buttons with ${mode}`, async ({
    real,
  }) => {
    await connect(real);
    const title = "Synthetic video about the harbor";
    const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
    const page = await real.context.newPage();
    const media = await readFile("tests/fixtures/media/synthetic-4s.mp4");
    await real.context.route("https://www.youtube.com/**", (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><title>${title}</title>
              <div class="html5-video-player${mode === "ad playing" ? " ad-showing" : ""}">
                <video width="320" height="180" src="/fixture.mp4"></video>
              </div>`,
          })
        : route.fulfill({ contentType: "video/mp4", body: media }),
    );
    await page.goto(url);
    await expect
      .poll(() =>
        page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.readyState),
      )
      .toBeGreaterThanOrEqual(2);
    const [save] = await Promise.all([
      real.context.waitForEvent("page", (candidate) =>
        candidate.url().includes("/confirm.html#"),
      ),
      menu(real, page, mode === "moment" ? "youtube-moment" : "youtube"),
    ]);

    const moment = save.getByRole("radio", {
      name:
        mode === "moment"
          ? /^Moment at /
          : mode === "ad playing"
            ? "Moment unavailable while an ad is playing."
            : "Moment",
      exact: true,
    });
    const whole = save.getByRole("radio", { name: "Whole video" });
    await expect(mode === "moment" ? moment : whole).toBeChecked();
    if (mode === "ad playing") await expect(moment).toBeDisabled();
    await expect
      .soft(save.locator("#source"))
      .toHaveText(`${title} · www.youtube.com`);
    for (const radio of [moment, whole]) {
      await expect(radio).toBeVisible();
      const { width, height, gap, verticalOffset } = await radio.evaluate(
        (input) => {
          const dot = input.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(input.nextSibling!);
          const label = range.getBoundingClientRect();
          return {
            width: dot.width,
            height: dot.height,
            gap: label.left - dot.right,
            verticalOffset: Math.abs(
              dot.top + dot.height / 2 - (label.top + label.height / 2),
            ),
          };
        },
      );
      expect.soft(width).toBeGreaterThanOrEqual(10);
      expect.soft(width).toBeLessThanOrEqual(18);
      expect.soft(height).toBeGreaterThanOrEqual(10);
      expect.soft(height).toBeLessThanOrEqual(18);
      expect.soft(gap).toBeGreaterThan(0);
      expect.soft(verticalOffset).toBeLessThanOrEqual(2);
    }
  });
}

const press = (lab: Lab, page: Page, kind: "page" | "quote") =>
  menu(lab, page, kind);

const job = async (lab: Lab) =>
  (await jobs(lab)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
const jobById = async (lab: Lab, id: string) =>
  (await jobs(lab)).find((entry) => entry.id === id);

async function jobs(lab: Lab) {
  return lab.worker.evaluate(
    () =>
      new Promise<any[]>((resolve, reject) => {
        const open = indexedDB.open("vera.toolbar-saves", 1);
        open.onerror = () => reject(open.error);
        open.onupgradeneeded = () =>
          open.result.createObjectStore("saves", { keyPath: "id" });
        open.onsuccess = () => {
          const request = open.result
            .transaction("saves")
            .objectStore("saves")
            .getAll();
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            open.result.close();
            resolve(request.result);
          };
        };
      }),
  );
}

async function state(
  lab: Lab,
  wanted: "saved" | "failed" | "saving" | "queued",
) {
  await expect
    .poll(async () => (await job(lab))?.state, { timeout: 60_000 })
    .toBe(wanted);
  const result = await job(lab);
  await expect
    .poll(
      () =>
        lab.worker.evaluate(
          (tabId) => (globalThis as any).chrome.action.getBadgeText({ tabId }),
          result.tabId,
        ),
      { timeout: 10_000 },
    )
    .toMatch(
      wanted === "saved"
        ? /^✓$/
        : wanted === "failed" || result.queueProblem
          ? /^!$/
          : /^(…|\d+%)$/,
    );
  return result;
}

const captures = (lab: Lab) =>
  lab.server.sent.filter(({ path }) => path.endsWith("/captures"));
const savedPages = (lab: Lab) =>
  lab.server.sent.filter(({ path }) => path.endsWith("/saved-page"));
async function keepPart(lab: Lab, page: Page, reason?: string) {
  const failed = await state(lab, "failed");
  expect(failed.receipt.captureId).toBe(failed.id);
  expect(failed.longResult).toBeTruthy();
  if (reason) expect(failed.message).toContain(reason);
  expect(savedPages(lab)).toHaveLength(0);
  await menu(lab, page, "keep", reason);
  await state(lab, "saved");
  expect(savedPages(lab)).toHaveLength(1);
}
const openPage = async (context: BrowserContext, url: string) => {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(url);
  await page.bringToFront();
  return page;
};

test("off by default: the quick picture only, and no second window", async ({
  real,
}) => {
  await connect(real);
  const page = await openPage(real.context, real.server.url("zoom"));
  await press(real, page, "page");
  await state(real, "saved");
  expect(captures(real)).toHaveLength(1);
  expect(captures(real)[0]!.body).not.toHaveProperty("longPage");
  expect(savedPages(real)).toHaveLength(0);
});

const pendingCount = (worker: Lab["worker"]) =>
  worker.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("vera.pending-saves", 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const count = db.transaction("saves").objectStore("saves").count();
          count.onerror = () => {
            db.close();
            reject(count.error);
          };
          count.onsuccess = () => {
            db.close();
            resolve(count.result);
          };
        };
      }),
  );

test("a direct offline save survives a Chrome restart and sends itself", async ({
  real,
}) => {
  test.setTimeout(120_000);
  await connect(real);
  const page = await openPage(real.context, real.server.url("zoom"));
  real.server.answer.captureUnavailable = true;
  await menu(real, page, "page", undefined, "Remember this source");
  const queued = await state(real, "queued");
  expect(queued.receipt).toBeUndefined();
  expect(queued.message).not.toContain("Saved to");
  expect(captures(real)).toHaveLength(1);
  const original = captures(real)[0]!;
  expect(original.body).toMatchObject({
    notes: "Remember this source",
    requestId: queued.id,
  });
  expect(original.offlineSave).toMatchObject({
    accountId: "44444444-4444-4444-8444-444444444444",
    savedAt: expect.any(String),
  });
  expect(await pendingCount(real.worker)).toBe(1);
  real.server.answer.unavailable = true;
  const restarted = await real.restart();
  expect(await pendingCount(restarted)).toBe(1);
  real.server.answer.captureUnavailable = false;
  real.server.answer.unavailable = false;
  await expect.poll(() => captures(real).length, { timeout: 90_000 }).toBe(2);
  expect(captures(real)[1]).toEqual(original);
  await expect.poll(() => pendingCount(restarted)).toBe(0);
  await expect.poll(async () => (await job(real))?.state).toBe("saved");
  expect(captures(real)).toHaveLength(2);
});

test("the quick picture is accepted before the whole page", async ({
  real,
}) => {
  await connect(real, true);
  await real.worker.evaluate(() => {
    const worker = globalThis as TimingWorker;
    worker.veraCaptureTimingSink = (sample) => {
      worker.captureTimingSample = sample;
    };
  });
  const page = await openPage(real.context, real.server.url("rtl"));
  await press(real, page, "page");
  await expect.poll(() => captures(real).length).toBe(1);
  await state(real, "saved");
  const sample = () =>
    real.worker.evaluate(
      () => (globalThis as TimingWorker).captureTimingSample,
    );
  await expect.poll(sample).toBeDefined();
  const { milestones, wholePage } = (await sample())!;
  const phases = [
    "quickReceipt",
    "longStart",
    "tabRestored",
    "longReady",
    "longSend",
    "longReceipt",
  ];
  const elapsed = phases.map((phase) => {
    const ms = milestones[phase];
    if (ms === undefined) throw new Error(`Missing timing for ${phase}`);
    return ms;
  });
  expect(elapsed).toEqual([...elapsed].sort((a, b) => a - b));
  expect(wholePage.screenCount).toBeGreaterThan(0);
  expect(wholePage.restore).toBeGreaterThanOrEqual(0);
  expect(savedPages(real)).toHaveLength(1);
  const quick = captures(real)[0]!;
  const whole = savedPages(real)[0]!;
  expect(quick.body).toHaveProperty("top.data");
  expect(quick.body).not.toHaveProperty("longPage");
  expect(whole.path).toBe(
    `${quick.path}/${(quick.body as any).requestId}/saved-page`,
  );
  expect(real.server.sent.indexOf(quick)).toBeLessThan(
    real.server.sent.indexOf(whole),
  );
  expect(quick.offlineSave).toMatchObject({
    accountId: "44444444-4444-4444-8444-444444444444",
    savedAt: expect.any(String),
  });
  expect(whole.offlineSave).toMatchObject({
    accountId: quick.offlineSave!.accountId,
  });
  const saved = accepted({ page: whole.body as never, ms: 0 });
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
});

test("the whole-capture deadline keeps the checked picture and reports a partial save", async () => {
  const real = await openLab({
    engine: false,
    faults: [
      ["src/long-page.mjs", "const deadline =", "let deadline ="],
      [
        "src/long-page.mjs",
        "onProgress(Math.min(0.99, screen.end / target));",
        "deadline = 0;",
      ],
    ],
  });
  try {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("long"));
    await press(real, page, "page");
    await keepPart(real, page);
    const saved = accepted({ page: savedPages(real)[0]!.body as never, ms: 0 });
    expect(saved.raster.height).toBe(await page.evaluate(() => innerHeight));
    const { wrong, missing } = await judge(saved, await wordsOn(page));
    expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  } finally {
    await real.close();
  }
});

test("a page that reaches the length cap still says the rest is too long", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("long"));
  await press(real, page, "page");
  const saved = await state(real, "saved");
  expect(saved.message).toContain("The rest is too long.");
  expect(savedPages(real)).toHaveLength(1);
  expect(codes(savedPages(real)[0]!.body as never)).toContain(
    "page_longer_than_capture",
  );
});

test("a quote saves the quick picture and the whole page, restoring selection", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("zoom"));
  await page.evaluate(() =>
    getSelection()!.selectAllChildren(document.querySelectorAll("p")[2]!),
  );
  const selection = await page.evaluate(() => String(getSelection()));
  await press(real, page, "quote");
  await state(real, "saved");
  const paths = real.server.sent.map(({ path }) => path.split("/").at(-1));
  expect([...new Set(paths)].sort()).toEqual([
    "capture-source",
    "capture-topics",
    "captures",
    "connection-info",
    "projects",
    "saved-page",
  ]);
  expect(
    paths.filter((path) => path === "captures" || path === "saved-page"),
  ).toEqual(["captures", "saved-page"]);
  expect(selection.length).toBeGreaterThan(20);
  expect(await page.evaluate(() => String(getSelection()))).toBe(selection);
});

test("switched away: keeps the quick picture and tries again", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("rtl"));
  await press(real, page, "page");
  await expect.poll(async () => Boolean((await job(real))?.receipt)).toBe(true);
  await real.worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const [front] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    await chrome.tabs.create({ url: "about:blank", windowId: front.windowId });
  });
  const failed = await state(real, "failed");
  expect(failed.message).toContain("You switched tabs or covered the window.");
  expect(captures(real)).toHaveLength(1);
  await page.bringToFront();
  await menu(real, page, "retry", "You switched tabs");
  await state(real, "saved");
  expect(captures(real)).toHaveLength(1);
  expect(savedPages(real)).toHaveLength(1);
});

test("closing the popup does not interrupt a background capture and restores the page", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("busy"));
  await page.evaluate(() => scrollTo({ top: 640, behavior: "instant" }));
  const before = await page.evaluate(() => document.documentElement.outerHTML);
  await press(real, page, "page");
  await state(real, "saved");
  expect(savedPages(real)).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(640);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.outerHTML))
    .toBe(before);
});

test("VERA refuses the whole page: the quick picture stays saved and can retry the upload", async ({
  real,
}) => {
  await connect(real, true);
  real.server.answer.savedPage = 422;
  const page = await openPage(real.context, real.server.url("zoom"));
  await press(real, page, "page");
  const failed = await state(real, "failed");
  expect(failed.receipt.captureId).toBe(failed.id);
  expect(failed.longReady).toBe(true);
  expect(failed.message).toContain("Your quick picture is saved.");
  expect(await pendingCount(real.worker)).toBe(0);
  expect(captures(real)).toHaveLength(1);
  expect(savedPages(real)).toHaveLength(1);
  expect(
    codes(accepted({ page: savedPages(real)[0]!.body as never, ms: 0 })),
  ).toEqual([]);
  real.server.answer.savedPage = 201;
  await menu(real, page, "retry");
  await state(real, "saved");
  expect(captures(real)).toHaveLength(1);
  expect(savedPages(real)).toHaveLength(2);
  expect(savedPages(real)[1]!.body).toEqual(savedPages(real)[0]!.body);
});

test("a covered page says what is missing, and Keep this part saves it", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("paywall"));
  await press(real, page, "page");
  await keepPart(real, page, "A box covers the page");
  expect(captures(real)).toHaveLength(1);
  expect(captures(real)[0]!.body).toHaveProperty("top.data");
  expect(codes(savedPages(real)[0]!.body as never)).toContain("page_covered");
});

async function savedPart(lab: Lab) {
  await connect(lab, true);
  const page = await openPage(lab.context, lab.server.url("zoom"));
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.id = "cover";
    box.style.cssText = "position:fixed;inset:0;background:#fff;z-index:9";
    document.body.append(box);
    document.body.style.overflow = "hidden";
  });
  await press(lab, page, "page");
  const failed = await state(lab, "failed");
  expect(failed.message).toContain("A box covers the page");
  expect(failed.receipt.captureId).toBe(failed.id);
  expect(codes(failed.longResult)).toContain("page_covered");
  const uncover = async () => {
    await page.evaluate(() => {
      document.querySelector("#cover")!.remove();
      document.body.style.overflow = "";
    });
    await page.bringToFront();
  };
  return { page, failed, uncover };
}

test("a checked part survives closed toolbar and can be kept exactly once", async ({
  real,
}) => {
  const { page, failed } = await savedPart(real);
  expect(savedPages(real)).toHaveLength(0);
  await page.waitForTimeout(1500);
  expect((await job(real)).longResult).toEqual(failed.longResult);
  await keepPart(real, page, "A box covers the page");
  expect(codes(savedPages(real)[0]!.body as never)).toContain("page_covered");
});

test("a retry that works leaves exactly one whole-page picture", async ({
  real,
}) => {
  const { page, uncover } = await savedPart(real);
  await uncover();
  await menu(real, page, "retry", "A box covers the page");
  await state(real, "saved");
  expect(captures(real)).toHaveLength(1);
  expect(savedPages(real)).toHaveLength(1);
  expect(
    codes(accepted({ page: savedPages(real)[0]!.body as never, ms: 0 })),
  ).toEqual([]);
});

test("another account cannot submit the checked part", async ({ real }) => {
  const { page, failed } = await savedPart(real);
  await real.worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const { connection } = await chrome.storage.local.get("connection");
    await chrome.storage.local.set({
      connection: { ...connection, key: "b".repeat(64) },
    });
  });
  await page.bringToFront();
  // The binding is checked by the real worker even with a known job ID.
  const helper = await openHelper(real, page);
  try {
    const result = await helper.evaluate(
      async (saveId) =>
        (window as any).chrome.runtime.sendMessage({
          type: "vera.capture.retry",
          saveId,
          keepPart: true,
        }),
      failed.id,
    );
    expect(result.ok).toBe(false);
    expect(savedPages(real)).toHaveLength(0);
    expect((await job(real)).longResult).toEqual(failed.longResult);
  } finally {
    await helper.close();
  }
});

test("closing the toolbar during a retry cannot discard the previously checked part", async ({
  real,
}) => {
  const { page, failed } = await savedPart(real);
  await menu(real, page, "retry", "A box covers the page");
  const retried = await state(real, "failed");
  expect(codes(retried.longResult)).toContain("page_covered");
  expect(retried.id).toBe(failed.id);
  expect(savedPages(real)).toHaveLength(0);
  await keepPart(real, page);
  expect(codes(savedPages(real)[0]!.body as never)).toContain("page_covered");
});

test("when the server refuses the kept page, the part is still queued", async ({
  real,
}) => {
  const { page } = await savedPart(real);
  real.server.answer.savedPage = 404;
  await menu(real, page, "keep", "A box covers the page");
  const waiting = await state(real, "queued");
  expect(waiting.longSaved).not.toBe(true);
  // It needs the person, so the icon must not look like progress.
  expect(waiting.queueProblem).toBe("project");
  expect(waiting.message).toContain("choose another project");
  expect(savedPages(real)).toHaveLength(1);
  expect(await pendingCount(real.worker)).toBe(1);
});

test("a refused whole page can move from Settings after its quick parent arrived", async ({
  real,
}) => {
  test.setTimeout(120_000);
  const { page } = await savedPart(real);
  const quick = real.server.sent.find(({ path }) =>
    path.endsWith("/captures"),
  )!;
  real.server.answer.savedPage = 404;
  real.server.answer.alternateProject = true;
  await menu(real, page, "keep", "A box covers the page");
  await state(real, "queued");
  await expect.poll(() => savedPages(real).length).toBe(1);
  const refused = savedPages(real)[0]!;
  const settings = await real.context.newPage();
  await settings.goto(`chrome-extension://${real.id}/options.html`);
  const waiting = settings.locator("#waiting-list li");
  await expect(waiting).toContainText("Choose another project", {
    timeout: 20_000,
  });
  await waiting.locator("select").selectOption({ label: "Other Project" });
  await waiting.getByRole("button", { name: "Save", exact: true }).click();
  const target = "projects/55555555-5555-4555-8555-555555555555/captures";
  await expect
    .poll(() => real.server.sent.filter(({ path }) => path === target).length)
    .toBe(1);
  await expect.poll(() => pendingCount(real.worker)).toBe(1);
  // Let the actual service-worker startup replay the new attachment without
  // requiring another action from the person who already confirmed the save.
  await real.restart();
  await expect.poll(() => savedPages(real).length, { timeout: 65_000 }).toBe(2);
  await expect.poll(() => pendingCount(real.worker)).toBe(0);
  await expect.poll(async () => (await job(real))?.state).toBe("saved");
  expect((await job(real)).projectName).toBe("Other Project");
  const moved = real.server.sent.find(({ path }) => path === target)!;
  const whole = savedPages(real)[1]!;
  expect(moved.body).toEqual(quick.body);
  expect(moved.offlineSave).toEqual(quick.offlineSave);
  expect(whole.path).toBe(
    `${target}/${(quick.body as { requestId: string }).requestId}/saved-page`,
  );
  expect(whole.body).toEqual(refused.body);
  expect(whole.offlineSave).toEqual(refused.offlineSave);
  const reopened = await real.context.newPage();
  await reopened.goto(`chrome-extension://${real.id}/options.html`);
  await expect(reopened.locator("#waiting-saves")).toBeHidden();
  expect(
    real.server.sent.filter(({ path }) => path.endsWith("/captures")),
  ).toHaveLength(2);
  expect(savedPages(real)).toHaveLength(2);
});

for (const wait of [0, 500, 1000])
  test(`toolbar closed at save, reader's place restored after ${wait} ms observation`, async ({
    real,
  }) => {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("long"));
    await page.evaluate(() => scrollTo(0, 640));
    await press(real, page, "page");
    await page.waitForTimeout(wait);
    await state(real, "saved");
    expect(await page.evaluate(() => scrollY)).toBe(640);
  });

test("a second save goes through and never discards a pending checked part", async ({
  real,
}) => {
  const { page, failed, uncover } = await savedPart(real);
  await uncover();
  const helper = await openHelper(real, page);
  try {
    const result = await helper.evaluate(async () => {
      const api = (window as any).chrome;
      const { id: windowId } = await api.windows.getCurrent();
      const tab = await api.runtime.sendMessage({
        type: "vera.capture.toolbar-state",
        windowId,
      });
      return api.runtime.sendMessage({
        type: "vera.capture.start",
        kind: "page",
        windowId,
        tabId: tab.tabId,
        urlDigest: tab.urlDigest,
        projectId: "11111111-1111-4111-8111-111111111111",
      });
    });
    // One failed save must not lock the page (#1175).
    expect(result.ok).toBe(true);
    await expect
      .poll(async () => (await jobById(real, result.requestId))?.state, {
        timeout: 60_000,
      })
      .toBe("saved");
    expect(captures(real)).toHaveLength(2);
    expect(savedPages(real)).toHaveLength(1);
    const kept = await jobById(real, failed.id);
    expect(kept.state).toBe("failed");
    expect(kept.longResult).toEqual(failed.longResult);
    // The first save is still listed, and its part can still be kept.
    const retried = await helper.evaluate(async (saveId) => {
      const { runtime } = (window as any).chrome;
      const { saves } = await runtime.sendMessage({
        type: "vera.capture.recoverable",
      });
      if (!saves.some((entry: any) => entry.id === saveId && entry.canKeepPart))
        throw new Error("The first save is not listed");
      return runtime.sendMessage({
        type: "vera.capture.retry",
        saveId,
        detached: true,
        keepPart: true,
      });
    }, failed.id);
    expect(retried.ok).toBe(true);
    await expect
      .poll(async () => (await jobById(real, failed.id))?.state, {
        timeout: 60_000,
      })
      .toBe("saved");
    expect(codes(savedPages(real)[1]!.body as never)).toContain("page_covered");
  } finally {
    await helper.close();
  }
});

test("closing the tab mid-save warns on every tab, and the note is sent from the reopened page", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("zoom"));
  const other = await real.context.newPage();
  await other.goto(real.server.url("a-news"));
  await page.bringToFront();
  await menu(real, page, "page", undefined, "Why I need this");
  await page.close();
  await expect.poll(async () => (await job(real))?.state).toBe("failed");
  const lost = await job(real);
  const badge = () =>
    real.worker.evaluate(() =>
      (globalThis as any).chrome.action.getBadgeText({}),
    );
  await expect.poll(badge).toBe("!");
  const reopened = await real.context.newPage();
  await reopened.goto(real.server.url("zoom"));
  await reopened.bringToFront();
  await menu(real, reopened, "unfinished", undefined, "Why I need this");
  await expect
    .poll(async () => (await jobById(real, lost.id))?.state, {
      timeout: 60_000,
    })
    .toBe("saved");
  expect(captures(real)).toHaveLength(1);
  expect(captures(real)[0]!.body).toMatchObject({ notes: "Why I need this" });
});

test("quote action stays in view in the native toolbar", async ({ real }) => {
  await connect(real, false);
  const page = await openPage(real.context, real.server.url("a-news"));
  await page.evaluate(() =>
    getSelection()!.selectAllChildren(document.querySelectorAll("p")[1]!),
  );
  await menu(real, page, "inspect");
  expect(captures(real)).toHaveLength(0);
});

test("Settings shows the account, when it ends, the real shortcuts and Disconnect", async ({
  real,
}) => {
  await connect(real);
  const settings = await real.context.newPage();
  await settings.goto(`chrome-extension://${real.id}/options.html`);
  await expect(settings.locator("#heading")).toHaveText("Settings");
  await expect(settings.locator("#origin")).toHaveCSS("min-height", "34px");
  await expect(settings.locator("#origin")).toHaveCSS("padding-inline", "10px");
  await expect(settings.locator("#account")).toHaveText("Synthetic account");
  await expect(settings.locator("#expires")).toContainText("20");
  const shortcuts = await real.worker.evaluate(async () =>
    (await (globalThis as any).chrome.commands.getAll())
      .filter(({ name }: { name: string }) =>
        ["log-quote", "save-page"].includes(name),
      )
      .map(({ shortcut }: { shortcut: string }) => shortcut || "Not set"),
  );
  await expect(settings.locator("#command-list dd")).toHaveText(shortcuts);
  await expect(
    settings.getByRole("button", { name: "Disconnect…" }),
  ).toBeVisible();
});

/** Keeps saves waiting, as a window does while VERA can't be reached. */
async function waitOffline(
  { server, id, context }: Lab,
  saves: { kind: string; requestId: string; url: string; problem?: string }[],
) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  await page.evaluate(
    async ([origin, waiting]) => {
      const { saves: queue } = await import(
        (window as any).chrome.runtime.getURL("src/offline-saves.mjs")
      );
      const paired = {
        origin,
        key: "a".repeat(64),
        accountId: "44444444-4444-4444-8444-444444444444",
        offline: true,
      };
      for (const { kind, ...body } of waiting)
        await queue.submit(
          paired,
          "11111111-1111-4111-8111-111111111111",
          "Harbor Lights",
          kind === "pdf" ? body : { kind, ...body },
          kind,
        );
    },
    [server.origin, saves] as const,
  );
  await page.close();
}

const pdfsSent = (lab: Lab) =>
  lab.server.sent.filter(({ path }) => path.endsWith("/pdf")).length;

test("a waiting PDF whose website is too slow stops, says why, and can be tried again or removed", async ({
  real,
}) => {
  await connect(real);
  real.server.answer.pdf = 504;
  const url = "https://files.example.org/slow.pdf";
  await waitOffline(real, [
    { kind: "pdf", requestId: "77777777-7777-4777-8777-777777777777", url },
    { kind: "pdf", requestId: "88888888-8888-4888-8888-888888888888", url },
  ]);
  const settings = await real.context.newPage();
  await settings.goto(`chrome-extension://${real.id}/options.html`);
  const waiting = settings.locator("#waiting-list li");
  const reason =
    "The website was too slow to send this PDF. Try again, or download it and add the file in Research.";
  await expect(waiting).toHaveCount(2);
  await expect(waiting.nth(0)).toContainText(reason);
  await expect(waiting.nth(1)).toContainText(reason);
  await expect(waiting.nth(0).getByRole("link")).toHaveAttribute("href", url);
  // Each was sent once. Neither the alarm nor Settings sends it again.
  expect(pdfsSent(real)).toBe(2);
  await settings.evaluate(async () => {
    const { retryPendingSaves } = await import(
      (window as any).chrome.runtime.getURL("src/offline-saves.mjs")
    );
    await retryPendingSaves();
  });
  expect(pdfsSent(real)).toBe(2);

  const status = settings.locator("#status");
  const again = () =>
    waiting.nth(0).getByRole("button", { name: "Try again" }).click();
  await again();
  await expect(status).toHaveText("The website is still too slow.");
  expect(pdfsSent(real)).toBe(3);
  await expect(waiting).toHaveCount(2);
  real.server.answer.pdf = 201;
  await again();
  await expect(status).toHaveText("Saved.");
  await expect(waiting).toHaveCount(1);

  settings.once("dialog", (dialog) => void dialog.dismiss());
  await waiting.getByRole("button", { name: "Remove" }).click();
  await expect(waiting).toHaveCount(1);
  settings.once("dialog", (dialog) => void dialog.accept());
  await waiting.getByRole("button", { name: "Remove" }).click();
  await expect(settings.locator("#waiting-saves")).toBeHidden();
  expect(await pendingCount(real.worker)).toBe(0);
  expect(pdfsSent(real)).toBe(4);
});

test("refreshing Settings leaves an open project menu alone and never doubles a row", async ({
  real,
}) => {
  await connect(real);
  await waitOffline(real, [
    {
      kind: "page",
      requestId: "77777777-7777-4777-8777-777777777777",
      url: "https://files.example.org/page",
    },
  ]);
  await real.worker.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("vera.pending-saves", 1);
        open.onsuccess = () => {
          const tx = open.result.transaction("saves", "readwrite");
          const store = tx.objectStore("saves");
          const all = store.getAll();
          all.onsuccess = () => {
            for (const entry of all.result)
              store.put({ ...entry, problem: "project" });
          };
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  real.server.answer.alternateProject = true;
  const settings = await real.context.newPage();
  await settings.clock.install();
  await settings.goto(`chrome-extension://${real.id}/options.html`);
  const waiting = settings.locator("#waiting-list li");
  const menu = waiting.locator("select");
  await expect(waiting).toHaveCount(1);
  await menu.selectOption({ label: "Other Project" });
  await menu.focus();
  const before = await menu.elementHandle();
  await settings.evaluate(() => {
    const list = document.querySelector("#waiting-list")!;
    (window as any).most = list.children.length;
    new MutationObserver(() => {
      (window as any).most = Math.max(
        (window as any).most,
        list.children.length,
      );
    }).observe(list, { childList: true });
  });

  // Three refreshes fall due while VERA is still answering the first.
  real.server.answer.connectionMs = 400;
  const asked = () =>
    real.server.sent.filter(({ path }) => path === "connection-info").length;
  const start = asked();
  await settings.clock.runFor(46_000);
  await expect.poll(() => asked() - start).toBeGreaterThanOrEqual(2);
  await settings.waitForTimeout(1_500);
  await expect(waiting).toHaveCount(1);
  expect(await settings.evaluate(() => (window as any).most)).toBe(1);
  await expect(menu.locator("option:checked")).toHaveText("Other Project");
  await expect(menu).toBeFocused();
  expect(
    await menu.evaluate((now, then) => now === then, before),
    "the same menu, still open",
  ).toBe(true);
});

test("once connected, the welcome page lists what can be saved and opens the project", async ({
  real,
}) => {
  const welcome = await real.context.newPage();
  await welcome.goto(`chrome-extension://${real.id}/welcome.html`);
  await expect(
    welcome.getByRole("link", { name: "I have an account" }),
  ).toBeVisible();
  await expect(welcome.getByText("Ask for an account")).toBeHidden();
  await connect(real);
  await welcome.goto(`chrome-extension://${real.id}/welcome.html?connected`);
  await expect(welcome.locator("#ready li")).toHaveText([
    "Quotes",
    "Whole pages",
    "Moments in a video",
    "Whole videos",
    "PDFs",
    "Images",
    "Audio",
    "Topics on pages, quotes, images and audio; notes on pages and quotes",
  ]);
  await expect(
    welcome.getByRole("link", { name: "Open VERA" }),
  ).toHaveAttribute(
    "href",
    `${real.server.origin}/?projectId=11111111-1111-4111-8111-111111111111`,
  );
});

test("deadline expires with a page call in flight", async () => {
  const real = await openLab({
    engine: false,
    faults: [
      ["src/long-page.mjs", "const deadline =", "let deadline ="],
      ["src/long-page.mjs", "page: 15_000,", "page: 1_500,"],
      [
        "page-agent.js",
        "async function at({ y, first, wait }) {",
        "async function at({ y, first, wait }) { if (!first) await new Promise(() => {});",
      ],
      [
        "src/long-page.mjs",
        "onProgress(Math.min(0.99, screen.end / target));",
        "deadline = Date.now() + 100;",
      ],
    ],
  });
  try {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("long"));
    await press(real, page, "page");
    await keepPart(real, page);
    const saved = accepted({
      page: real.server.sent.at(-1)!.body as never,
      ms: 0,
    });
    expect(codes(saved)).toEqual(["page_longer_than_capture"]);
    expect(saved.raster.height).toBe(await page.evaluate(() => innerHeight));
    const { wrong, missing } = await judge(saved, await wordsOn(page));
    expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  } finally {
    await real.close();
  }
});

test("deadline still reports the quote below the saved picture", async () => {
  const real = await openLab({
    engine: false,
    faults: [
      ["src/long-page.mjs", "const deadline =", "let deadline ="],
      [
        "src/long-page.mjs",
        "onProgress(Math.min(0.99, screen.end / target));",
        "deadline = 0;",
      ],
    ],
  });
  try {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("zoom"));
    await page.evaluate(() => {
      const last = [...document.querySelectorAll("[data-w]")].at(-1)!;
      last.scrollIntoView({ block: "center" });
      const range = document.createRange();
      range.selectNodeContents(last);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await press(real, page, "quote");
    const reason = "Your quote is further down. It’s in the quick picture.";
    await keepPart(real, page, reason);
    const saved = accepted({
      page: real.server.sent.at(-1)!.body as never,
      ms: 0,
    });
    expect(codes(saved)).toContain("quote_below_capture");
  } finally {
    await real.close();
  }
});

test("a quote pushed below the saved part can be tried again", async ({
  real,
}) => {
  // Two captures of the whole long article.
  test.slow();
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("long"));
  await page.evaluate(() => {
    const quote = document.querySelectorAll("p")[20]!;
    quote.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(quote);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    // As late pictures would: much more arrives above the quote, once the
    // whole-page read has measured it. The quick picture scrolls the page too,
    // so wait for the style only the whole-page read sets.
    const root = document.documentElement;
    new MutationObserver((_changes, observer) => {
      if (!root.style.getPropertyValue("scrollbar-color")) return;
      observer.disconnect();
      while (quote.nextElementSibling?.tagName === "P")
        quote.before(quote.nextElementSibling);
    }).observe(root, { attributeFilter: ["style"] });
  });
  await press(real, page, "quote");
  const failed = await state(real, "failed");
  expect(failed.message).toContain(
    "Your quote is further down. It’s in the quick picture.",
  );
  expect(savedPages(real)).toHaveLength(0);
  await page.bringToFront();
  await menu(real, page, "retry", "Your quote is further down");
  await state(real, "saved");
  expect(savedPages(real)).toHaveLength(1);
  expect(
    codes(accepted({ page: savedPages(real)[0]!.body as never, ms: 0 })),
  ).not.toContain("quote_below_capture");
});

test("saved again from the same page while it is being captured: the first save finishes, once", async () => {
  // Hold the capture at its first screen until the test lets it go on.
  const real = await openLab({
    engine: false,
    faults: [
      [
        "page-agent.js",
        "const began = performance.now();",
        `const root = document.documentElement;
        root.dataset.capture ??= "waiting";
        while (root.dataset.capture !== "go")
          await new Promise((done) => setTimeout(done, 20));
        const began = performance.now();`,
      ],
    ],
  });
  try {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("a-news"));
    await page.evaluate(() => scrollTo(0, 900));
    // Opened first: a tab opened during a capture would stop it.
    const helper = await openHelper(real, page);
    await press(real, page, "page");
    await expect(page.locator("html")).toHaveAttribute(
      "data-capture",
      "waiting",
    );
    const first = await job(real);
    expect(first.state).toBe("saving");
    const second = await helper.evaluate(async () => {
      const api = (window as any).chrome;
      const { id: windowId } = await api.windows.getCurrent();
      const tab = await api.runtime.sendMessage({
        type: "vera.capture.toolbar-state",
        windowId,
      });
      return api.runtime.sendMessage({
        type: "vera.capture.start",
        kind: "page",
        windowId,
        tabId: tab.tabId,
        urlDigest: tab.urlDigest,
        projectId: "11111111-1111-4111-8111-111111111111",
      });
    });
    expect(second).toEqual({
      ok: false,
      error: "Finish or retry the previous save first.",
    });
    await page.evaluate(() => {
      document.documentElement.dataset.capture = "go";
    });
    expect((await state(real, "saved")).id).toBe(first.id);
    await helper.close();
    expect(await jobs(real)).toHaveLength(1);
    expect(captures(real)).toHaveLength(1);
    expect(savedPages(real)).toHaveLength(1);
    const { wrong, missing } = await judge(
      accepted({ page: savedPages(real)[0]!.body as never, ms: 0 }),
      await wordsOn(page),
    );
    expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
    expect(await page.evaluate(() => scrollY)).toBe(900);
  } finally {
    await real.close();
  }
});

test("Settings in the toolbar menu opens the connection page", async ({
  real,
}) => {
  await connect(real);
  const page = await openPage(real.context, real.server.url("zoom"));
  const opened = real.context.waitForEvent("page", {
    predicate: (candidate) => candidate.url().includes("options.html"),
    timeout: 30_000,
  });
  await Promise.all([opened, menu(real, page, "settings")]);
  const settings = await opened;
  await expect(settings.locator("#heading")).toHaveText("Settings");
  await expect(settings.locator("#account")).toHaveText("Synthetic account");
});
