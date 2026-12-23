/** The running app for the Help tests: the sample host, on a chosen build. */
import { expect, test as base, type Page } from "@playwright/test";

// @ts-expect-error The recheck helpers are plain JavaScript.
import * as recheck from "../../scripts/video-recheck-app.mjs";

type Role = "producer" | "editor" | "viewer";
type App = { origin: string; sampleProject: string; stop(): Promise<void> };
type Open = (options?: {
  role?: Role;
  desktop?: boolean;
  width?: number;
}) => Promise<Page>;

export const sizes = [
  { width: 1280, height: 800, panel: 340 },
  { width: 1024, height: 768, panel: 320 },
] as const;

export const { openSources, openVideo, openLocal } = recheck as {
  openSources(page: Page, app: App, desktop?: boolean): Promise<void>;
  openVideo(page: Page, app: App, desktop?: boolean): Promise<void>;
  openLocal(page: Page, app: App, desktop?: boolean): Promise<void>;
};

export const test = base.extend<
  { open: Open },
  { build: "web" | "web-help"; app: App }
>({
  build: ["web-help", { option: true, scope: "worker" }],
  app: [
    async ({ browser, build }, use) => {
      process.env.VERA_FIDELITY_WEB_ROOT = `dist/${build}`;
      const app = (await recheck.startVideoHost(browser)) as App;
      await use(app);
      await app.stop();
    },
    { scope: "worker", timeout: 120_000 },
  ],
  open: async ({ browser, app }, use) => {
    const contexts: { close(): Promise<void> }[] = [];
    const errors: string[] = [];
    await use(
      async ({ role = "producer", desktop = false, width = 1280 } = {}) => {
        const { context, page } = (await recheck.openAppPage(browser, app, {
          role,
          desktop,
        })) as { context: { close(): Promise<void> }; page: Page };
        contexts.push(context);
        page.setDefaultTimeout(15_000);
        page.on("pageerror", (error) => errors.push(error.message));
        const size = sizes.find((candidate) => candidate.width === width)!;
        await page.setViewportSize({ width, height: size.height });
        return page;
      },
    );
    for (const context of contexts) await context.close();
    expect(errors).toEqual([]);
  },
});

export const panel = (page: Page) =>
  page.getByRole("complementary", { name: "Help" });
export const helpButton = (page: Page) =>
  page.getByRole("button", { name: "Help", exact: true });
export async function openHelp(page: Page) {
  await helpButton(page).click();
  await expect(panel(page)).toBeVisible();
}

/**
 * Every control in the work, and the video, by what is really on top at its
 * middle. Returns how many are in view, and each one that is covered or
 * reaches under the panel.
 */
export const workControls = (page: Page, within = "body") =>
  page.evaluate((within) => {
    const panel = document.querySelector("[data-help-panel]");
    const edge = panel?.getBoundingClientRect().left ?? innerWidth;
    const problems: string[] = [];
    const seen: string[] = [];
    for (const element of document
      .querySelector(within)!
      .querySelectorAll(
        'button, a[href], input, select, textarea, video, audio, iframe, [role="document"], [role="option"]',
      )) {
      if (
        element.closest("[data-help-panel], .research-frame-header") ||
        !element.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        })
      )
        continue;
      const box = element.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue;
      if (box.bottom < 0 || box.top > innerHeight) continue;
      // What a person calls it: its label, then what is written on it.
      const label = (element as HTMLInputElement).labels?.[0];
      const name = [
        element.getAttribute("aria-label"),
        label?.firstChild?.textContent,
        element.matches("select") ? "" : element.textContent,
      ]
        .filter(Boolean)
        .concat(element.tagName.toLowerCase())
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, 70);
      if (box.right > edge + 1) problems.push(`${name}: under the panel`);
      // The middle of the part in view, less what a scrolling list hides.
      const view = {
        left: Math.max(0, box.left),
        right: Math.min(innerWidth, box.right),
        top: Math.max(0, box.top),
        bottom: Math.min(innerHeight, box.bottom),
      };
      for (
        let clip = element.parentElement;
        clip && clip !== document.body;
        clip = clip.parentElement
      ) {
        const { overflowX, overflowY } = getComputedStyle(clip);
        const port = clip.getBoundingClientRect();
        if (overflowX !== "visible") {
          view.left = Math.max(view.left, port.left);
          view.right = Math.min(view.right, port.right);
        }
        if (overflowY !== "visible") {
          view.top = Math.max(view.top, port.top);
          view.bottom = Math.min(view.bottom, port.bottom);
        }
      }
      // A sliver at a list's edge is scrolled away, not covered.
      if (view.bottom - view.top < Math.min(8, box.height / 2)) continue;
      const x = (view.left + view.right) / 2;
      const y = (view.top + view.bottom) / 2;
      const top = document.elementFromPoint(x, y);
      const own =
        top &&
        (element.contains(top) ||
          top.contains(element) ||
          top.closest("label")?.contains(element));
      if (own) seen.push(name);
      else problems.push(`${name}: covered by ${top?.tagName ?? "nothing"}`);
    }
    return {
      seen,
      problems,
      sideways: document.documentElement.scrollWidth > innerWidth,
    };
  }, within);

/** Nothing is covered or cut off, and each named control is in view. */
export async function expectWorkClear(
  page: Page,
  named: (string | RegExp)[],
  within?: string,
) {
  await expect
    .poll(async () => (await workControls(page, within)).problems, {
      timeout: 5_000,
    })
    .toEqual([]);
  const { seen, sideways } = await workControls(page, within);
  expect(sideways).toBe(false);
  for (const name of named)
    expect(
      seen.some((text) =>
        typeof name === "string" ? text.startsWith(name) : name.test(text),
      ),
      `${String(name)} is on top at its middle; in view: ${seen.join(", ")}`,
    ).toBe(true);
}

/** Pictures are taken only when asked for: VERA_HELP_PICTURES=folder. */
export async function picture(page: Page, name: string) {
  const folder = process.env.VERA_HELP_PICTURES;
  if (!folder) return;
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await page.screenshot({
    path: `${folder}/${name}-${page.viewportSize()!.width}.png`,
  });
}
