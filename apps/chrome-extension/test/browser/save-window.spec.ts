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
    if (!button || button.hidden || button.disabled) return false;
    button.click();
    return true;
  }, kind);
  const window = await opened;
  if (!ready) await helper.close();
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
      "Part of the page ready",
      { timeout: 15_000 },
    );
    await window.locator("#submit").click();
    await expect(window.locator("#whole-page-title")).toHaveText(
      "✓ Part of the page saved",
    );
    await expect(window.locator("#whole-page-detail")).not.toContainText(
      "The rest is too long.",
    );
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
    "Top of the page ready",
    {
      timeout: 30_000,
    },
  );
  await expect(window.locator("#whole-page-detail")).toContainText(
    "The rest is too long.",
  );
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
    "Part of the page ready",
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
    "Whole page ready",
    { timeout: 30_000 },
  );
  await second.locator("#submit").click();
  await expect(second.locator("#whole-page-title")).toHaveText(
    "✓ Whole page saved",
  );
  const { wrong, missing } = await judge(
    accepted({ page: real.server.sent.at(-1)!.body as never, ms: 0 }),
    await wordsOn(page),
  );
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(await page.evaluate(() => scrollY)).toBe(900);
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
      "Part of the page ready",
      { timeout: 15_000 },
    );
    await window.locator("#submit").click();
    await expect(window.locator("#whole-page-title")).toHaveText(
      "✓ Part of the page saved",
    );
    await expect(window.locator("#whole-page-detail")).toBeEmpty();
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
      "Part of the page ready",
      { timeout: 15_000 },
    );
    await window.locator("#submit").click();
    await expect(window.locator("#whole-page-title")).toHaveText(
      "✓ Part of the page saved",
    );
    const saved = accepted({
      page: real.server.sent.at(-1)!.body as never,
      ms: 0,
    });
    expect(codes(saved)).toContain("quote_below_capture");
    await expect(window.locator("#whole-page-detail")).toContainText(
      "Your quote is further down. It’s in the quick picture.",
    );
  } finally {
    await real.close();
  }
});
