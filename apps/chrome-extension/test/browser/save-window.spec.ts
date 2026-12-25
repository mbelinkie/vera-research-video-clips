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

/** Presses the toolbar button on `page`, then one button in its menu. */
async function press(lab: Lab, page: Page, kind: "page" | "quote") {
  const { context, id } = lab;
  const helper = await context.newPage();
  await helper.goto(`chrome-extension://${id}/popup.html`);
  await page.bringToFront();
  const cdp = await context.browser()!.newBrowserCDPSession();
  const { targetInfos } = await cdp.send("Target.getTargets", {
    filter: [{ type: "tab" }],
  });
  const opened = context.waitForEvent("page", {
    predicate: (candidate) => candidate.url().includes("confirm.html"),
    timeout: 20_000,
  });
  await cdp.send("Extensions.triggerAction", {
    id,
    targetId: targetInfos.find(({ url }) => url === page.url())!.targetId,
  });
  await helper.waitForFunction((wanted) => {
    const [popup] = (window as any).chrome.extension.getViews({
      type: "popup",
    }) as Window[];
    const button =
      popup?.document.readyState === "complete" &&
      popup.document.querySelector<HTMLButtonElement>(
        `button[data-kind="${wanted}"]`,
      );
    if (!button) return false;
    button.click();
    return true;
  }, kind);
  const window = await opened;
  await helper.close();
  await cdp.detach();
  return window;
}

const openPage = async (context: BrowserContext, url: string) => {
  const page = context.pages()[0]!;
  await page.goto(url);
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
    "✓ Whole page saved",
    { timeout: 30_000 },
  );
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
  expect(paths).toEqual(["projects", "captures", "saved-page"]);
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
    "✓ Whole page saved",
    { timeout: 30_000 },
  );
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
  const page = await openPage(real.context, real.server.url("paywall"));
  const window = await press(real, page, "page");
  await expect(window.locator("#whole-page-title")).toHaveText(
    "Whole page ready: only part of the page",
  );
  await window.locator("#submit").click();
  await expect(window.locator("#whole-page-title")).toHaveText(
    "VERA couldn’t keep the whole page",
  );
  await expect(window.locator("#status")).toContainText("Saved to");
  expect(codes(real.server.sent.at(-1)!.body as never)).toContain(
    "page_covered",
  );
});
