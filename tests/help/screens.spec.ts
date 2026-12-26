import { expect, type Page } from "@playwright/test";

// @ts-expect-error The recheck helpers are plain JavaScript.
import { addPdfSource } from "../../scripts/composition-openers.mjs";
import {
  expectWorkClear,
  helpButton,
  openHelp,
  openLocal,
  openSources,
  openVideo,
  panel,
  picture,
  sizes,
  test,
} from "./app.ts";

const source = (page: Page, title: RegExp) =>
  page.getByRole("button", { name: title }).first();

/** Drag from one phrase of the transcript or article to its end. */
async function selectWords(page: Page, phrase: string) {
  const box = await page
    .locator('[role="document"]')
    .evaluate((paper, phrase) => {
      const walk = document.createTreeWalker(paper, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const at = node.textContent!.indexOf(phrase);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + phrase.length);
        const lines = [...range.getClientRects()];
        const [from, to] = [lines[0]!, lines.at(-1)!];
        return {
          from: [from.left + 4, from.top + from.height / 2] as const,
          to: [to.right - 4, to.top + to.height / 2] as const,
        };
      }
      throw new Error(`"${phrase}" is not on this page`);
    }, phrase);
  await page.mouse.move(...box.from);
  await page.mouse.down();
  await page.mouse.move(...box.to, { steps: 8 });
  await page.mouse.up();
}

for (const { width, height, panel: taken } of sizes) {
  test.describe(`${width} × ${height}`, () => {
    test("Projects", async ({ app, open }) => {
      const page = await open({ width });
      await page.goto(app.origin);
      const project = page.getByRole("link", { name: /^Open Urban Heat/ });
      await project.waitFor();
      await openHelp(page);
      await expect(
        panel(page).getByText("On this screen: Projects"),
      ).toBeVisible();
      // ? is left of New project.
      const [help, add] = await Promise.all([
        helpButton(page).boundingBox(),
        page.locator("[data-newp-btn]").boundingBox(),
      ]);
      expect(help!.x + help!.width).toBeLessThan(add!.x);
      await expectWorkClear(page, [/^Open Urban Heat/]);
      await picture(page, "app-projects");
    });

    test("Sources, and adding one", async ({ app, open }) => {
      const page = await open({ width });
      await openSources(page, app);
      await openHelp(page);
      // The panel is the mockup's width, from the header to the bottom.
      const [side, header] = await Promise.all([
        panel(page).boundingBox(),
        page.locator(".research-frame-header").boundingBox(),
      ]);
      expect(side!.width).toBe(taken);
      expect(side!.x).toBe(width - taken);
      expect(Math.abs(side!.y - (header!.y + header!.height))).toBeLessThan(1);
      expect(Math.round(side!.y + side!.height)).toBe(height);
      expect(header!.width).toBe(width);
      await expectWorkClear(page, ["+ Add source", /^Hide/, "Kind"]);
      await picture(page, "app-sources");
      // The dialog has the whole window, as in the mockup.
      await page.getByRole("button", { name: "+ Add source" }).click();
      const dialog = page.getByRole("dialog", { name: "Add a source" });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(panel(page)).toBeVisible();
    });

    test("A video, and a new clip", async ({ app, open }) => {
      const page = await open({ width });
      await openVideo(page, app);
      await openHelp(page);
      await panel(page).locator(".help-links button").first().click();
      await selectWords(page, "hottest week of the year");
      await expectWorkClear(page, [
        "Search transcript",
        /^Transcript/u,
        /^Mark In\b/u,
        /^Mark Out\b/u,
        /Log clip/u,
        /Preview/u,
      ]);
      const player = await page.locator(".video-rail-embed").boundingBox();
      expect(player!.x + player!.width).toBeLessThanOrEqual(width - taken);
      expect(player!.width).toBeGreaterThan(230);
      expect(
        await page.locator(".video-rail-embed").evaluate((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          const top = document.elementFromPoint(x + width / 2, y + height / 2);
          return Boolean(top?.closest(".video-rail"));
        }),
        "the player is on top at its middle",
      ).toBe(true);
      await picture(page, "app-video");
    });

    test("A web page, and a new quote", async ({ app, open }) => {
      const page = await open({ width });
      await openSources(page, app);
      await source(page, /^The block where the shade came back/).click();
      await page.locator('[data-text="1"]').waitFor();
      await openHelp(page);
      await selectWords(page, "the afternoon used to start");
      await page.getByRole("button", { name: "Log quote" }).waitFor();
      await expectWorkClear(page, [/^Speaker/u, /Log quote/u]);
      await picture(page, "app-web-page");
    });

    test("The Library, and one item", async ({ app, open }) => {
      const page = await open({ width });
      await openSources(page, app);
      await page.locator('[data-restab="library"]').click();
      const row = page.locator("[data-row]").first();
      await row.waitFor();
      await openHelp(page);
      await expectWorkClear(page, ["All", "New", "Mine", "Search Library"]);
      await picture(page, "app-library");
      await row.click();
      await page.getByRole("button", { name: "Open source" }).waitFor();
      await expectWorkClear(page, ["Open source"]);
      await picture(page, "app-library-item");
      // The list scrolls inside itself (#746), so the header stays and the
      // panel fills the window below it.
      const below = (await panel(page).boundingBox())!;
      expect(below.y).toBeGreaterThan(1);
      expect(Math.abs(below.y + below.height - height)).toBeLessThan(1);
      // In a short window the page scrolls, and its header scrolls away with
      // it; the panel then has it all.
      await page.setViewportSize({ width, height: 420 });
      await page.evaluate(() => window.scrollTo(0, 10_000));
      await expect
        .poll(async () => (await panel(page).boundingBox())!.y)
        .toBeLessThan(1);
    });

    test("Project settings", async ({ app, open }) => {
      const page = await open({ width });
      await openSources(page, app);
      await openHelp(page);
      await page.locator("[data-gear]").click();
      const settings = page.locator("#tl-settings");
      await settings.locator("[data-mem-row]").first().waitFor();
      const box = (await settings.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width - taken + 1);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      await settings
        .getByRole("button", { name: "Close" })
        .click({ trial: true });
      await picture(page, "app-settings");
    });

    test("Other sources", async ({ app, open }) => {
      const page = await open({ width });
      await openSources(page, app);
      await openHelp(page);
      const back = page.locator('[data-restab="sources"]');
      const kinds: [string, RegExp, string | RegExp][] = [
        ["image", /^Thermal map, Fairmount block/, /^Thermal map/],
        ["audio", /^Interview, Dr\. Lena Ortiz/, "Play selection"],
        ["typed", /^Shade: A Civic History/, "Type a quote"],
        [
          "failed-page",
          /^Council trims the street-tree/,
          "Type a quote instead",
        ],
      ];
      for (const [name, title, control] of kinds) {
        await source(page, title).click();
        await page.getByRole("button", { name: control }).first().waitFor();
        await expectWorkClear(page, [control]);
        await picture(page, `app-${name}`);
        if (name === "typed") {
          await page.getByRole("button", { name: "Type a quote" }).click();
          // Its own window, over the work it belongs to but not over Help.
          await expectWorkClear(
            page,
            [/Cancel|Close/u],
            '[role="dialog"][aria-labelledby="tq-h"]',
          );
          await picture(page, "app-typed-quote");
        }
        await back.click();
      }
    });

    test("A video file", async ({ app, open }) => {
      const page = await open({ width });
      await openLocal(page, app);
      await openHelp(page);
      await expectWorkClear(page, ["Shared video preview"]);
      await picture(page, "app-video-file");
    });

    test("A PDF", async ({ app, open }) => {
      const page = await open({ width });
      await (addPdfSource as (page: Page, app: unknown) => Promise<void>)(
        page,
        app,
      );
      await openSources(page, app);
      await page
        .getByRole("button", {
          name: "Northfield heat report.pdf",
          exact: true,
        })
        .click();
      await page.getByRole("group", { name: "PDF page 1" }).waitFor();
      await openHelp(page);
      await expectWorkClear(page, ["Zoom"]);
      await picture(page, "app-pdf");
    });

    test("The Mac app's own frame", async ({ app, open }) => {
      const page = await open({ width, desktop: true });
      await openVideo(page, app, true);
      await openHelp(page);
      await expectWorkClear(page, [/^Mark In\b/u, /^Mark Out\b/u]);
      await picture(page, "app-desktop-video");
      // The Mac app opens no other windows, so it doesn't offer to.
      await panel(page).locator(".help-links button").first().click();
      await expect(
        panel(page).getByRole("button", { name: "Copy link" }),
      ).toBeVisible();
      await expect(panel(page).getByRole("link")).toHaveCount(0);
      await panel(page).getByRole("button", { name: "‹ All help" }).click();
      await page.locator('[data-restab="library"]').click();
      await page.locator("[data-row]").first().waitFor();
      await expectWorkClear(page, ["All", "New", "Mine"]);
      await page.locator('[data-restab="sources"]').click();
      await page.locator("[data-srow]").first().waitFor();
      await expectWorkClear(page, ["+ Add source"]);
    });
  });
}

test("a Viewer's screens work beside it too", async ({ app, open }) => {
  const page = await open({ role: "viewer", width: 1024 });
  await openSources(page, app);
  await openHelp(page);
  await expectWorkClear(page, ["Kind"]);
  await source(page, /^Cooling cities/).click();
  await page.locator('.video-transcript [data-text="1"]').waitFor();
  await expectWorkClear(page, [/transcript/iu]);
});

test("closing Help gives every screen its own layout back", async ({
  app,
  open,
}) => {
  const page = await open();
  await openVideo(page, app);
  const layout = () =>
    page.evaluate(() => ({
      rail: document.querySelector(".video-rail")?.getBoundingClientRect()
        .width,
      head: document
        .querySelector(".video-source-frame")
        ?.getBoundingClientRect().width,
      rules: [...document.styleSheets]
        .flatMap((sheet) =>
          [...sheet.cssRules].flatMap((rule) =>
            rule instanceof CSSMediaRule ? [rule.media.mediaText] : [],
          ),
        )
        .filter((rule) => rule.includes("width"))
        .slice(0, 12),
      root: document.documentElement.getAttribute("style") ?? "",
    }));
  const before = await layout();
  await openHelp(page);
  await expect.poll(async () => (await layout()).head).toBe(before.head! - 340);
  await panel(page).getByRole("button", { name: "Close help" }).click();
  await expect.poll(async () => (await layout()).head).toBe(before.head);
  expect(await layout()).toEqual(before);
});
