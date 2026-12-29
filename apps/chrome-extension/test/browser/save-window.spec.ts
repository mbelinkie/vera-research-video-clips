import type { BrowserContext, Page } from "@playwright/test";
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

/** Drive the actual native popup, then assert it closes without a second window. */
async function menu(
  lab: Lab,
  page: Page,
  action: "page" | "quote" | "retry" | "keep" | "inspect",
  expected?: string,
) {
  const { context, id } = lab;
  const helper = await openHelper(lab, page);
  const cdp = await context.browser()!.newBrowserCDPSession();
  const existing = new Set(context.pages());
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
    await helper.waitForFunction(
      ({ action, expected, host }) => {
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
        button.click();
        return true;
      },
      { action, expected, host: new URL(page.url()).hostname },
      { polling: 100, timeout: 20_000 },
    );
    await helper.waitForFunction(
      () =>
        (window as any).chrome.extension.getViews({ type: "popup" }).length ===
        0,
      undefined,
      { polling: 100, timeout: 20_000 },
    );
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

const press = (lab: Lab, page: Page, kind: "page" | "quote") =>
  menu(lab, page, kind);

async function job(lab: Lab) {
  return lab.worker.evaluate(
    () =>
      new Promise<any>((resolve, reject) => {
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
            resolve(
              request.result.sort((a, b) => b.createdAt - a.createdAt)[0] ??
                null,
            );
          };
        };
      }),
  );
}

async function state(lab: Lab, wanted: "saved" | "failed" | "saving") {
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
      wanted === "saved" ? /^✓$/ : wanted === "failed" ? /^!$/ : /^(…|\d+%)$/,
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

test("the quick picture is accepted before the whole page", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("rtl"));
  await press(real, page, "page");
  await expect.poll(() => captures(real).length).toBe(1);
  await state(real, "saved");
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

test("a second start cannot discard a pending checked part", async ({
  real,
}) => {
  const { page, failed, uncover } = await savedPart(real);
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
    expect(result.ok).toBe(false);
    expect((await job(real)).id).toBe(failed.id);
    expect((await job(real)).longResult).toEqual(failed.longResult);
    expect(captures(real)).toHaveLength(1);
  } finally {
    await helper.close();
  }
  await uncover();
  await menu(real, page, "retry", "A box covers the page");
  await state(real, "saved");
  expect(savedPages(real)).toHaveLength(1);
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
