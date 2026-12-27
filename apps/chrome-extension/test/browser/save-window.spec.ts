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

/** Record the active source before the extension helper can steal focus. */
async function openHelper({ context, id, worker }: Lab, page: Page) {
  await page.bringToFront();
  const source = await worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const tabs = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    if (tabs.length !== 1) throw new Error("Expected one active source tab");
    const [tab] = tabs;
    if (!Number.isInteger(tab.id) || !Number.isInteger(tab.windowId))
      throw new Error("Missing source tab or window ID");
    return { tabId: tab.id as number, windowId: tab.windowId as number };
  });
  const helper = await context.newPage();
  await helper.goto(`chrome-extension://${id}/popup.html`);
  await page.bringToFront();
  return { helper, source };
}

/** Presses the toolbar button on `page`, then one button in its menu. */
async function press(
  lab: Lab,
  page: Page,
  kind: "page" | "quote",
  ready?: Awaited<ReturnType<typeof openHelper>>,
) {
  const { context, id } = lab;
  const { helper, source } = ready ?? (await openHelper(lab, page));
  await page.bringToFront();
  // A previous confirmation is a separate Chrome window. Activating the
  // page's CDP target alone need not update Chrome's last-focused window.
  // The source URL is private until the real toolbar gesture grants activeTab.
  await lab.worker.evaluate(async ({ tabId, windowId }) => {
    const { chrome } = globalThis as any;
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId !== windowId) throw new Error("Source window changed");
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(windowId, { focused: true });
  }, source);
  // Window focus events may settle after windows.update resolves.
  await expect
    .poll(
      () =>
        lab.worker.evaluate(async () => {
          const { chrome } = globalThis as any;
          const tabs = await chrome.tabs.query({
            active: true,
            lastFocusedWindow: true,
          });
          if (tabs.length !== 1) return null;
          return { tabId: tabs[0].id, windowId: tabs[0].windowId };
        }),
      { timeout: 5_000, message: "Source tab is not active" },
    )
    .toEqual(source);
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
  expect(quick!.body).toHaveProperty("top.data");
  expect(quick!.body).not.toHaveProperty("longPage");
  expect(whole!.path).toMatch(
    /captures\/22222222-2222-4222-8222-222222222222\/saved-page$/u,
  );
  const saved = accepted({ page: whole!.body as never, ms: 0 });
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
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

test("a covered page keeps the quick picture and offers a retry without publishing a partial page", async ({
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
  await window.locator("#submit").click();
  await expect(window.locator("#status")).toContainText("Saved to");
  await expect(window.locator("#whole-page-again")).toBeVisible();
  const captures = real.server.sent.filter(({ path }) =>
    path.includes("/captures"),
  );
  expect(captures).toHaveLength(1);
  expect(captures[0]!.body).toHaveProperty("top.data");
  expect(captures[0]!.body).not.toHaveProperty("longPage");
  expect(window.isClosed()).toBe(false);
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

test("saved again from the same page: the newer save wins, and both say so", async ({
  real,
}) => {
  await connect(real, true);
  const page = await openPage(real.context, real.server.url("a-news"));
  await page.evaluate(() => scrollTo(0, 900));
  const helper = await openHelper(real, page);
  const first = await press(real, page, "page", helper);
  await page.waitForTimeout(2000);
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
});
