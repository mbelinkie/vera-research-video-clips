import { readdirSync, readFileSync } from "node:fs";
import { expect } from "@playwright/test";

import { helpButton, openSources, panel, test } from "./app.ts";

// The ordinary build: Help is off unless someone sets it.
test.use({ build: "web" });

const assets = (build: string, ext: ".js" | ".css") =>
  readdirSync(`dist/${build}/assets`)
    .filter((file) => file.endsWith(ext))
    .map((file) => readFileSync(`dist/${build}/assets/${file}`, "utf8"))
    .join("\n");

test("a build with Help on holds no placeholder, and one with it off no help text", () => {
  const on = assets("web-help", ".js");
  expect(on).toContain("Sample page: save a clip");
  expect(on).not.toContain("PLACEHOLDER");
  const off = assets("web", ".js");
  expect(off).not.toContain("PLACEHOLDER");
  expect(off).not.toContain("Sample page: save a clip");
});

test("the Help panel ships its styles only when Help is enabled", () => {
  const panelRule = /\.help-panel\s*\{/u;
  expect(assets("web-help", ".css")).toMatch(panelRule);
  expect(assets("web", ".css")).not.toMatch(panelRule);
});

test("with the setting off, as it is by default, nothing of Help is on any screen", async ({
  app,
  open,
}) => {
  const page = await open();
  const nothing = async () => {
    await expect(helpButton(page)).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
    expect(
      await page.evaluate(() => ({
        parts: document.querySelectorAll(
          '[class^="help-"], [class*=" help-"], [data-help-btn], [data-help-panel]',
        ).length,
        root: [
          document.documentElement.dataset.help,
          document.documentElement.getAttribute("style"),
        ],
      })),
    ).toEqual({ parts: 0, root: [undefined, null] });
  };
  await page.goto(app.origin);
  await page.getByRole("link", { name: /^Open Urban Heat/ }).waitFor();
  await nothing();
  await openSources(page, app);
  await nothing();
  await page.locator('[data-restab="library"]').click();
  await page.locator("[data-row]").first().waitFor();
  await nothing();
  // An empty project still says what it says today.
  await page.locator("[data-vera-home]").click();
  await page.locator("[data-newp-btn]").click();
  const dialog = page.getByRole("dialog", { name: /New project/ });
  await dialog.getByRole("textbox").first().fill("Nothing in it");
  await dialog.getByRole("button", { name: /Create/ }).click();
  await expect(page.getByText("No sources match this view.")).toBeVisible();
  await nothing();
});
