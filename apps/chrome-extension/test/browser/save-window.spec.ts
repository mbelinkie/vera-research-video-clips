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
// the save window, and what reaches VERA. Only the test server is pregranted.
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

/** Presses the toolbar button on `page`, then one button in its menu. */
async function press(
  lab: Lab,
  page: Page,
  kind: "page" | "quote",
  ready?: Page,
) {
  const { context, id } = lab;
  const helper = ready ?? (await openHelper(lab, page));
  await page.bringToFront();
  // The first popup closes asynchronously after opening its confirmation.
  // Never click a leftover view when starting a second capture.
  await helper.waitForFunction(
    () =>
      (window as any).chrome.extension.getViews({ type: "popup" }).length === 0,
    undefined,
    { polling: 100, timeout: 10_000 },
  );
  const cdp = await context.browser()!.newBrowserCDPSession();
  const { targetInfos } = await cdp.send("Target.getTargets", {
    filter: [{ type: "tab" }],
  });
  const existing = new Set(context.pages());
  await cdp.send("Extensions.triggerAction", {
    id,
    targetId: targetInfos.find(({ url }) => url === page.url())!.targetId,
  });
  await helper.waitForFunction(
    (wanted) => {
      const [popup] = (window as any).chrome.extension.getViews({
        type: "popup",
      }) as Window[];
      const button =
        popup?.document.readyState === "complete" &&
        popup.document.querySelector<HTMLButtonElement>(
          `button[data-kind="${wanted}"]`,
        );
      if (!button || button.hidden || button.disabled) return false;
      button.click();
      return true;
    },
    kind,
    // The helper is a background tab; requestAnimationFrame may be paused.
    { polling: 100, timeout: 20_000 },
  );
  const newConfirmation = () =>
    context
      .pages()
      .find(
        (candidate) =>
          !existing.has(candidate) &&
          candidate.url().startsWith(`chrome-extension://${id}/confirm.html#`),
      );
  // A page event can arrive before its initial URL has committed.
  await expect
    .poll(() => Boolean(newConfirmation()), { timeout: 20_000 })
    .toBe(true);
  const window = newConfirmation()!;
  if (!ready) await helper.close();
  await cdp.detach();
  return window;
}

const openPage = async (context: BrowserContext, url: string) => {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(url);
  await page.bringToFront();
  return page;
};

test("off by default: the quick picture only, and no new words", async ({
  real,
}) => {
  await connect(real);
  const page = await openPage(real.context, real.server.url("zoom"));
  const window = await press(real, page, "page");
  await expect(window.locator("#fields")).toBeEnabled();
  await expect(window.locator("#whole-page")).toBeHidden();
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  const captures = real.server.sent.filter(({ path }) =>
    path.includes("/captures"),
  );
  expect(captures).toHaveLength(1);
  expect(captures[0]!.body).not.toHaveProperty("longPage");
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

test("a confirmed offline save survives a Chrome restart and sends itself", async ({
  real,
}) => {
  test.setTimeout(120_000);
  await connect(real);
  const page = await openPage(real.context, real.server.url("zoom"));
  const window = await press(real, page, "page");
  await expect(window.locator("#submit")).toBeEnabled();
  real.server.answer.unavailable = true;
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText(
    "Saved to Harbor Lights",
  );
  const captures = () =>
    real.server.sent.filter(({ path }) => path.endsWith("/captures"));
  expect(captures()).toHaveLength(1);
  const original = captures()[0];
  expect(original?.offlineSave).toMatchObject({
    accountId: "44444444-4444-4444-8444-444444444444",
    savedAt: expect.any(String),
  });
  expect(await pendingCount(real.worker)).toBe(1);
  const restarted = await real.restart();
  expect(await pendingCount(restarted)).toBe(1);
  real.server.answer.unavailable = false;
  await expect.poll(() => captures().length, { timeout: 90_000 }).toBe(2);
  expect(captures()[1]).toEqual(original);
  await expect.poll(() => pendingCount(restarted)).toBe(0);
});

test("saved while the whole page is still on its way", async ({ real }) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("rtl"));
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "Saving the whole page…",
  );
  // The quick picture is safe before the long one is finished.
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Whole page captured",
    { timeout: 30_000 },
  );
  await expect
    .poll(
      () =>
        real.server.sent.filter(({ path }) => path.includes("/captures"))
          .length,
    )
    .toBe(2);
  const [quick, whole] = real.server.sent.filter(({ path }) =>
    path.includes("/captures"),
  );
  expect(quick!.offlineSave).toMatchObject({
    accountId: "44444444-4444-4444-8444-444444444444",
    savedAt: expect.any(String),
  });
  expect(whole!.offlineSave).toMatchObject({
    accountId: quick!.offlineSave!.accountId,
  });
  expect(quick!.body).toHaveProperty("top.data");
  expect(quick!.body).not.toHaveProperty("longPage");
  expect(whole!.path).toMatch(
    /captures\/22222222-2222-4222-8222-222222222222\/saved-page$/u,
  );
  const saved = accepted({ page: whole!.body as never, ms: 0 });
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
    const window = await press(real, page, "page");
    await expect(window.locator("#whole-page-title")).toHaveText(
      "✓ Part of the page captured",
      { timeout: 15_000 },
    );
    await expect(window.locator("#whole-page-detail")).not.toContainText(
      "The rest is too long.",
    );
    await keepPart(real, window);
    const saved = accepted({
      page: real.server.sent.at(-1)!.body as never,
      ms: 0,
    });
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
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Top of the page captured",
    {
      timeout: 30_000,
    },
  );
  await expect(window.locator("#whole-page-detail")).toContainText(
    "The rest is too long.",
  );
  // Trying again can't make the page shorter, and Save sends what there is.
  await expect(window.locator("#whole-page-again")).toBeHidden();
  await window.locator("#submit").click();
  await expect
    .poll(() => real.server.sent.at(-1)!.path)
    .toMatch(/\/saved-page$/u);
});

test("a quote's window waits for the whole page, then closes", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("zoom"));
  await page.evaluate(() =>
    getSelection()!.selectAllChildren(document.querySelectorAll("p")[2]!),
  );
  const window = await press(real, page, "quote");
  const closed = window.waitForEvent("close", { timeout: 30_000 });
  await window.locator("#submit").click();
  await closed;
  const paths = real.server.sent.map(({ path }) => path.split("/").at(-1));
  expect(paths).toContain("projects");
  expect(paths).toContain("connection-info");
  expect(paths).toContain("capture-source");
  expect(paths).toContain("capture-topics");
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
  expect(
    await page.evaluate(() => String(getSelection()).length),
  ).toBeGreaterThan(20);
});

test("switched away: it says so, keeps the quick picture, and tries again", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("rtl"));
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "Saving the whole page…",
  );
  await real.worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const [front] = (await chrome.tabs.query({ active: true })).filter(
      ({ url }: { url?: string }) => !url?.includes("confirm.html"),
    );
    await chrome.tabs.create({ url: "about:blank", windowId: front.windowId });
  });
  await expect(window.locator("#whole-page-title")).toHaveText(
    "The whole page wasn’t saved",
  );
  await expect(window.locator("#whole-page-detail")).toContainText(
    "You switched tabs or covered the window.",
  );
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await page.bringToFront();
  await window.locator("#whole-page-again").click();
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Whole page captured",
    { timeout: 30_000 },
  );
  await expect
    .poll(
      () =>
        real.server.sent.filter(({ path }) => path.endsWith("/saved-page"))
          .length,
    )
    .toBe(1);
});

test("closing the save window part way puts the page back", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("busy"));
  await page.evaluate(() => scrollTo({ top: 640, behavior: "instant" }));
  const before = await page.evaluate(() => document.documentElement.outerHTML);
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-progress")).toHaveJSProperty(
    "max",
    100,
  );
  await window.waitForTimeout(1500);
  await window.close();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(640);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.outerHTML))
    .toBe(before);
});

test("VERA refuses the whole page: the quick picture stays saved", async ({
  real,
}) => {
  await connect(real, true);
  real.server.answer.savedPage = 422;
  const page = await openPage(real.context, real.server.url("zoom"));
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Whole page captured",
    { timeout: 30_000 },
  );
  await window.locator("#submit").click();
  await expect(window.locator("#whole-page-title")).toHaveText(
    "VERA couldn’t keep the whole page",
  );
  await expect(window.locator("#status")).toContainText("Saved to");
  const captures = real.server.sent.filter(({ path }) =>
    path.includes("/captures"),
  );
  expect(captures).toHaveLength(2);
  expect(captures[0]!.body).toHaveProperty("top.data");
  expect(captures[1]!.path).toMatch(/\/saved-page$/u);
  expect(codes(accepted({ page: captures[1]!.body as never, ms: 0 }))).toEqual(
    [],
  );
  expect(window.isClosed()).toBe(false);
});

/** After a save, part of a page waits for Try again. Close keeps it. */
async function keepPart(lab: Lab, window: Page, reason = "") {
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Part of the page captured",
  );
  await expect(window.locator("#whole-page-detail")).toContainText(
    [reason, "Try again, or choose Close to keep this part."].join(" ").trim(),
  );
  expect(lab.server.sent.at(-1)!.path).toMatch(/\/captures$/u);
  const closed = window.waitForEvent("close");
  await window.getByRole("button", { name: "Close" }).click();
  await closed;
  expect(lab.server.sent.at(-1)!.path).toMatch(/\/saved-page$/u);
}

test("a covered page says what is missing, and Close keeps that part", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("paywall"));
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Part of the page captured",
  );
  await expect(window.locator("#whole-page-detail")).toContainText(
    "A box covers the page",
  );
  await expect(window.locator("#whole-page-again")).toBeVisible();
  await keepPart(real, window);
  const captures = real.server.sent.filter(({ path }) =>
    path.includes("/captures"),
  );
  expect(captures).toHaveLength(2);
  expect(captures[0]!.body).toHaveProperty("top.data");
  expect(captures[0]!.body).not.toHaveProperty("longPage");
  expect(codes(captures[1]!.body as never)).toContain("page_covered");
});

test("a covered page can be tried again after saving, once the box is gone", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("zoom"));
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.id = "cover";
    box.style.cssText = "position:fixed;inset:0;background:#fff;z-index:9";
    document.body.append(box);
    document.body.style.overflow = "hidden";
  });
  const window = await press(real, page, "page");
  const again = window.locator("#whole-page-again");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Part of the page captured",
  );
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await page.evaluate(() => {
    document.querySelector("#cover")!.remove();
    document.body.style.overflow = "";
  });
  await page.bringToFront();
  const closed = window.waitForEvent("close", { timeout: 30_000 });
  await again.click();
  await closed;
  const pages = real.server.sent.filter(({ path }) =>
    path.endsWith("/saved-page"),
  );
  expect(pages).toHaveLength(1);
  expect(codes(accepted({ page: pages[0]!.body as never, ms: 0 }))).toEqual([]);
});

/** Saves a page a box covers, and stops at "Saved to" with Try again showing. */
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
  const window = await press(lab, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Part of the page captured",
  );
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await expect(window.locator("#whole-page-again")).toBeVisible();
  const uncover = async () => {
    await page.evaluate(() => {
      document.querySelector("#cover")!.remove();
      document.body.style.overflow = "";
    });
    await page.bringToFront();
  };
  return { page, window, uncover };
}

const savedPages = (lab: Lab) =>
  lab.server.sent.filter(({ path }) => path.endsWith("/saved-page"));

test("closing with Chrome's own button after Saved to keeps the part, once", async ({
  real,
}) => {
  const { page, window } = await savedPart(real);
  expect(savedPages(real)).toHaveLength(0);
  // Closes the tab as Chrome does. No button in the window is pressed.
  await window.close();
  await expect.poll(() => savedPages(real).length).toBe(1);
  await page.waitForTimeout(1500);
  expect(savedPages(real)).toHaveLength(1);
  expect(
    codes(accepted({ page: savedPages(real)[0]!.body as never, ms: 0 })),
  ).toContain("page_covered");
});

test("a retry that works leaves exactly one picture, the whole page", async ({
  real,
}) => {
  const { page, window, uncover } = await savedPart(real);
  await uncover();
  const closed = window.waitForEvent("close", { timeout: 30_000 });
  await window.locator("#whole-page-again").click();
  await closed;
  // Long enough for a part still held to follow the closed window.
  await page.waitForTimeout(1500);
  expect(savedPages(real)).toHaveLength(1);
  expect(
    codes(accepted({ page: savedPages(real)[0]!.body as never, ms: 0 })),
  ).toEqual([]);
});

test("closing with Chrome's own button during a retry still keeps the part", async ({
  real,
}) => {
  const { window, uncover } = await savedPart(real);
  await uncover();
  await window.locator("#whole-page-again").click();
  await expect(window.locator("#whole-page-stop")).toBeVisible();
  await window.close();
  await expect.poll(() => savedPages(real).length).toBe(1);
  expect(codes(savedPages(real)[0]!.body as never)).toContain("page_covered");
});

test("closed when the server refuses the saved page: the part is still held", async ({
  real,
}) => {
  const { page, window } = await savedPart(real);
  // A lost project or capture must leave its confirmed whole page waiting.
  real.server.answer.savedPage = 404;
  await window.close();
  await expect.poll(() => savedPages(real).length).toBe(1);
  // Long enough for the worker to act on the answer.
  await page.waitForTimeout(1500);
  const held = await real.worker.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("vera.pending-saves", 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const count = open.result
            .transaction("saves")
            .objectStore("saves")
            .count();
          count.onerror = () => reject(count.error);
          count.onsuccess = () => {
            open.result.close();
            resolve(count.result);
          };
        };
      }),
  );
  expect(held).toBe(1);
});

test("a refused whole page can move from Settings after its quick parent arrived", async ({
  real,
}) => {
  test.setTimeout(120_000);
  const { window } = await savedPart(real);
  const quick = real.server.sent.find(({ path }) =>
    path.endsWith("/captures"),
  )!;
  real.server.answer.savedPage = 404;
  real.server.answer.alternateProject = true;
  await window.close();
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
  test(`closed ${wait} ms after opening: the reader keeps their place`, async ({
    real,
  }) => {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("long"));
    await page.evaluate(() => scrollTo(0, 640));
    const window = await press(real, page, "page");
    await window.waitForTimeout(wait);
    await window.close();
    // Longer than the walk down the page would have taken.
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => scrollY)).toBe(640);
  });

test("saved again from the same page: the newer save wins, and both say so", async () => {
  const real = await openLab({
    engine: false,
    faults: [
      [
        "page-agent.js",
        "const began = performance.now();",
        `const root = document.documentElement;
        if (root.dataset.firstCapture !== "waiting") {
          root.dataset.firstCapture = "waiting";
          await new Promise(() => {});
        }
        const began = performance.now();`,
      ],
    ],
  });
  try {
    await connect(real, true);
    const page = await openPage(real.context, real.server.url("a-news"));
    await page.evaluate(() => scrollTo(0, 900));
    const helper = await openHelper(real, page);
    const first = await press(real, page, "page", helper);
    // Start the second save while the first still owns the page.
    await expect(page.locator("html")).toHaveAttribute(
      "data-first-capture",
      "waiting",
    );
    const second = await press(real, page, "page", helper);
    await expect(first.locator("#whole-page-detail")).toContainText(
      "You saved from this page again.",
    );
    await expect(second.locator("#whole-page-title")).toHaveText(
      "✓ Whole page captured",
      { timeout: 30_000 },
    );
    const closed = second.waitForEvent("close", { timeout: 30_000 });
    await second.locator("#submit").click();
    await closed;
    expect(real.server.sent.at(-1)!.path).toMatch(/\/saved-page$/u);
    const { wrong, missing } = await judge(
      accepted({ page: real.server.sent.at(-1)!.body as never, ms: 0 }),
      await wordsOn(page),
    );
    expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
    expect(await page.evaluate(() => scrollY)).toBe(900);
  } finally {
    await real.close();
  }
});

test("Save stays in view in a quote's window, and so does the source line", async ({
  real,
}) => {
  await connect(real, false);
  const page = await openPage(real.context, real.server.url("a-news"));
  await page.evaluate(() =>
    getSelection()!.selectAllChildren(document.querySelectorAll("p")[1]!),
  );
  const window = await press(real, page, "quote");
  await expect(window.locator("#status")).toHaveText("Connected");
  await expect(window.locator("#capture-warning")).toHaveText(
    "✓ Page pictures captured",
  );
  await expect(window.locator("#source")).toHaveText(
    "Synthetic page · localhost",
  );
  await expect(window.locator("#submit")).toBeInViewport({ ratio: 1 });
  await expect(window.locator("#images")).toBeHidden();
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
    "Topics on quotes, images and audio; notes on quotes",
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
    const window = await press(real, page, "page");
    await expect(window.locator("#whole-page-title")).toHaveText(
      "✓ Part of the page captured",
      { timeout: 15_000 },
    );
    await expect(window.locator("#whole-page-detail")).toBeEmpty();
    await keepPart(real, window);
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
    const window = await press(real, page, "quote");
    await expect(window.locator("#whole-page-title")).toHaveText(
      "✓ Part of the page captured",
      { timeout: 15_000 },
    );
    const reason = "Your quote is further down. It’s in the quick picture.";
    await expect(window.locator("#whole-page-detail")).toContainText(reason);
    // Still there after "Saved to", while Try again or Close is waited for.
    await keepPart(real, window, reason);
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
  const window = await press(real, page, "quote");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "✓ Top of the page captured",
    { timeout: 60_000 },
  );
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await expect(window.locator("#whole-page-detail")).toContainText(
    "Your quote is further down. It’s in the quick picture. Try again, or choose Close to keep this part.",
  );
  expect(savedPages(real)).toHaveLength(0);
  await page.bringToFront();
  const closed = window.waitForEvent("close", { timeout: 60_000 });
  await window.locator("#whole-page-again").click();
  await closed;
  expect(savedPages(real)).toHaveLength(1);
  expect(
    codes(accepted({ page: savedPages(real)[0]!.body as never, ms: 0 })),
  ).not.toContain("quote_below_capture");
});

// #1048 Discord-4: someone waiting for approval hears it from VERA in Chrome.
test("1048 the extension says You’re in, with Open VERA, only once approved", async ({
  real,
}) => {
  const origin = "https://vera.example";
  const welcomeUrl = `chrome-extension://${real.id}/welcome.html`;
  let state = "waiting";
  await real.context.route(`${origin}/**`, (route) =>
    route.fulfill({ json: { state } }),
  );
  const page = await real.context.newPage();
  await page.goto(welcomeUrl);
  await page.evaluate(async (origin) => {
    const { chrome } = globalThis as unknown as {
      chrome: {
        storage: {
          local: { clear(): Promise<void>; set(value: object): Promise<void> };
        };
      };
    };
    await chrome.storage.local.clear();
    await chrome.storage.local.set({
      enrollment: { origin, key: "K".repeat(43), tabId: 1 },
    });
  }, origin);
  await page.reload();
  const open = page.getByRole("link", { name: "Open VERA" });
  await expect(page.getByText(/Matthew still needs to approve/u)).toBeVisible();
  await expect(open).toHaveCount(0);
  state = "ready";
  await page.reload();
  await expect(page.getByRole("heading", { name: "You’re in" })).toBeVisible();
  await expect(open).toHaveAttribute("href", `${origin}/`);
  // Nobody without an invitation sees any of this, or a box to paste one into.
  await page.evaluate(async () => {
    const { chrome } = globalThis as unknown as {
      chrome: { storage: { local: { clear(): Promise<void> } } };
    };
    await chrome.storage.local.clear();
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: /^Welcome!/u })).toBeVisible();
  await expect(page.getByText(/invitation/iu)).toHaveCount(0);
});
