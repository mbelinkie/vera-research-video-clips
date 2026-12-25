import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

import {
  expectWorkClear,
  helpButton,
  openHelp,
  panel,
  picture,
  sizes,
  test,
} from "./app.ts";

async function newProject(page: Page, origin: string) {
  await page.goto(origin);
  await page.locator("[data-newp-btn]").click();
  const dialog = page.getByRole("dialog", { name: /New project/ });
  const name = `Empty ${randomUUID().slice(0, 8)}`;
  await dialog.getByRole("textbox").first().fill(name);
  await dialog.getByRole("button", { name: /Create/ }).click();
  await page.locator('[data-restab="library"]').waitFor();
  return name;
}

for (const { width } of sizes)
  test(`empty screens link to their help at ${width}`, async ({
    app,
    open,
  }) => {
    const page = await open({ width });
    await newProject(page, app.origin);
    await expect(
      page.getByRole("heading", { name: "Sample empty Sources title" }),
    ).toBeVisible();
    await expect(page.getByText("0 sources", { exact: true })).toBeVisible();
    await expect(page.getByText("No sources match this view.")).toHaveCount(0);
    await picture(page, "app-empty-sources");
    await page
      .getByRole("button", { name: "Sample link to a help page" })
      .click();
    await expect(
      panel(page).getByRole("heading", { name: "Sample quick start: a clip" }),
    ).toBeFocused();
    await expectWorkClear(page, ["+ Add source", "Sample link to a help page"]);
    await panel(page).getByRole("button", { name: "‹ All help" }).click();
    await expect(
      panel(page).getByText("On this screen: An empty project"),
    ).toBeVisible();
    // Its button is the ordinary Add source.
    await page.getByRole("button", { name: "+ Add source" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "+ Add source" }),
    ).toBeFocused();
    await panel(page).getByRole("button", { name: "Close help" }).click();

    await page.locator('[data-restab="library"]').click();
    await expect(
      page.getByRole("heading", { name: "Sample empty Library title" }),
    ).toBeVisible();
    await picture(page, "app-empty-library");
    await openHelp(page);
    await expect(
      panel(page).getByText("On this screen: An empty Library"),
    ).toBeVisible();
    await expectWorkClear(page, [
      "Go to Sources",
      "Sample link to a help page",
    ]);
    await page.getByRole("button", { name: "Go to Sources" }).click();
    await expect(page.locator('[data-restab="sources"]')).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

test("a list that only has no matches keeps its own message", async ({
  app,
  open,
}) => {
  const page = await open();
  await page.goto(app.origin);
  await page.getByRole("link", { name: /^Open Urban Heat/ }).click();
  await page.locator("[data-srow]").first().waitFor();
  await page.getByRole("searchbox", { name: "Search sources" }).fill("zebra");
  await expect(page.getByText("No sources match this view.")).toBeVisible();
  await expect(page.getByText("Sample empty Sources title")).toHaveCount(0);
  await expect(helpButton(page)).toBeVisible();
});
