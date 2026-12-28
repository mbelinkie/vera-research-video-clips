import { expect } from "@playwright/test";

import {
  helpButton,
  openHelp,
  openSources,
  openVideo,
  panel,
  picture,
  test,
} from "./app.ts";

test("opens, reads, searches and closes Help by mouse", async ({
  app,
  open,
}) => {
  const page = await open();
  await openSources(page, app);
  const button = helpButton(page);
  await button.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Help");
  // Left of the gear, where the bug button will come between them.
  const [help, gear] = await Promise.all([
    button.boundingBox(),
    page.locator("[data-gear]").boundingBox(),
  ]);
  expect(help!.x + help!.width).toBeLessThan(gear!.x);
  expect(Math.abs(help!.y - gear!.y)).toBeLessThan(1);

  await openHelp(page);
  await expect(button).toHaveAttribute("aria-expanded", "true");
  const side = panel(page);
  await expect(side.getByText("On this screen: Sources")).toBeVisible();
  // This screen's pages come first, in the order their files give.
  await expect(side.locator(".help-links b").first()).toHaveText(
    "Sample page: source catalog",
  );
  await side.locator(".help-links button").nth(1).click();
  await expect(
    side.getByRole("heading", { name: "Sample page: add a source" }),
  ).toBeFocused();
  await expect(
    side.getByRole("img", { name: "Test drawing of a note" }),
  ).toBeVisible();

  // On to a related page, and back to the list.
  await side
    .locator(".help-next")
    .getByRole("button", { name: /^Sample page: save a clip/ })
    .click();
  await expect(
    side.getByRole("heading", { name: "Sample page: save a clip" }),
  ).toBeFocused();
  await side.getByRole("button", { name: "‹ All help" }).click();
  await expect(side.getByText("All Research help")).toBeVisible();

  const search = side.getByRole("searchbox", { name: "Search help" });
  await search.fill("keyword");
  await expect(side.getByRole("status")).toHaveText("1 result");
  await expect(side.locator("mark").first()).toHaveText("keyword");
  // A single feature opens its page at that feature.
  await side.getByRole("button", { name: /^Sample feature: keywords/ }).click();
  await expect(side.locator("#help-sample-feature-keywords")).toBeFocused();
  await expect(side.locator("#help-sample-feature-keywords")).toBeInViewport();

  // Ordinary punctuation finds nothing here, and breaks nothing.
  for (const typed of ["what's", "sign-in", "clip,"]) {
    await search.fill(typed);
    await expect(search).toHaveValue(typed);
    await expect(page.locator("[data-gear]")).toBeVisible();
  }
  await search.fill("zebra");
  await expect(side.getByRole("status")).toHaveText(
    "Nothing found for “zebra”",
  );
  await side.getByRole("button", { name: "Clear search" }).last().click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();

  await side.getByRole("button", { name: "Close help" }).click();
  await expect(side).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute("aria-expanded", "false");
});

test("opens, reads, searches and closes Help by keyboard", async ({
  app,
  open,
}) => {
  const page = await open();
  await openSources(page, app);
  const side = panel(page);
  const search = side.getByRole("searchbox", { name: "Search help" });
  const button = helpButton(page);
  // Reached with Tab, just before the gear.
  await page.locator("[data-gear]").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(button).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveText("Help");
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await page.keyboard.type("clip");
  await expect(side.getByRole("status")).toContainText("results");
  // Escape clears the search first, then closes Help.
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await page.keyboard.type("invite");
  await page.keyboard.press("Tab"); // Clear search
  await page.keyboard.press("Tab"); // The results' own scroll area
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(
    side.getByRole("heading", { name: "Sample page: invite someone" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(side).toHaveCount(0);
  await expect(button).toBeFocused();
  // Escape on the ? button closes it too.
  await page.keyboard.press("Space");
  await expect(search).toBeFocused();
  await button.focus();
  await page.keyboard.press("Escape");
  await expect(side).toHaveCount(0);
  await expect(button).toBeFocused();
});

test("keeps the same Help page between Projects and a project", async ({
  app,
  open,
}) => {
  const page = await open();
  await page.goto(app.origin);
  const project = page.getByRole("link", { name: /^Open Urban Heat/ });
  await expect(project).toBeVisible();
  await openHelp(page);
  const side = panel(page);
  await side
    .getByRole("button", { name: /^Sample page: projects/ })
    .first()
    .click();
  const article = side.getByRole("heading", { name: "Sample page: projects" });
  await expect(article).toBeVisible();

  await project.click();
  await expect(
    page.getByRole("region", { name: "Research sources" }),
  ).toBeVisible();
  await expect(article).toBeVisible();
  await page.locator("[data-vera-home]").click();
  await expect(project).toBeVisible();
  await expect(article).toBeVisible();
});

test("signing out closes Help for the next sign-in", async ({ app, open }) => {
  const page = await open();
  await openSources(page, app);
  await openHelp(page);
  await panel(page).locator(".help-links button").first().click();
  // Keep this document alive to check the in-memory state after signing in
  // again. The fixture API still revokes the session and clears its cookie.
  await page.route("**/cloud-api/auth/logout", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.fulfill({
      response,
      json: { logoutUrl: "#signed-out" },
    });
  });
  await page.locator("[data-acct-btn]").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/#signed-out$/);
  await expect(helpButton(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);

  const signedIn = await open();
  await page.context().addCookies(await signedIn.context().cookies(app.origin));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(helpButton(page)).toHaveAttribute("aria-expanded", "false");
  await expect(panel(page)).toHaveCount(0);
});

test("keeps the page while the screen changes, and offers the new one's help", async ({
  app,
  open,
}) => {
  const page = await open();
  await openSources(page, app);
  await openHelp(page);
  const side = panel(page);
  await side
    .locator(".help-links")
    .getByRole("button", { name: /^Sample page: add a source/ })
    .click();
  await page.locator('[data-restab="library"]').click();
  await expect(side.getByText("You’re now in Library")).toBeVisible();
  await expect(
    side.getByRole("heading", { name: "Sample page: add a source" }),
  ).toBeVisible();
  await side.getByRole("button", { name: "Show its help" }).click();
  await expect(side.getByText("On this screen: Library")).toBeVisible();

  // Project settings stays open while Help beside it is used.
  await page.locator("[data-gear]").click();
  await expect(
    side.getByText("On this screen: Project settings · Members"),
  ).toBeVisible();
  // It takes the focus once its members have loaded, so wait for them.
  const settings = page.locator("#tl-settings");
  await expect(settings.locator("[data-set-close]")).toBeFocused();
  await side
    .getByRole("button", { name: /^Sample page: invite/ })
    .first()
    .click();
  await expect(settings).toBeVisible();
  const [left, right] = await Promise.all([
    settings.boundingBox(),
    side.boundingBox(),
  ]);
  expect(left!.x).toBeGreaterThanOrEqual(0);
  expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x + 1);
  // Tab goes through both, and round again.
  const where = () =>
    page.evaluate(() =>
      document.activeElement?.closest("[data-help-panel]")
        ? "help"
        : document.activeElement?.closest("#tl-settings")
          ? "settings"
          : "elsewhere",
    );
  await settings.locator("[data-set-close]").focus();
  await page.keyboard.press("Shift+Tab");
  expect(await where()).toBe("help");
  await page.keyboard.press("Tab");
  await expect(settings.locator("[data-set-close]")).toBeFocused();
  await side.getByRole("button", { name: "Close help" }).focus();
  // Escape in Help closes Help alone. Then it closes the settings.
  await page.keyboard.press("Escape");
  await expect(side).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(settings).toHaveAttribute("aria-modal", "true");
});

test("keys pressed in Help do nothing to the work", async ({ app, open }) => {
  const page = await open();
  await openVideo(page, app);
  const words = page.locator('.video-transcript [role="document"]');
  const box = (await words.boundingBox())!;
  await page.mouse.move(box.x + 90, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 100, { steps: 8 });
  await page.mouse.up();
  const log = page.getByRole("button", { name: /^Log clip/ });
  await expect(log).toBeVisible();
  const clips = page.locator(".video-rail [data-open]");
  const before = await clips.count();
  await openHelp(page);
  // A page, so that focus is not in a text field, where C is only a letter.
  await panel(page).locator(".help-links button").first().click();
  await page.keyboard.press("c");
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(log).toBeVisible();
  expect(await clips.count()).toBe(before);
});

test("has a link to each web page, and never leaves VERA for it", async ({
  app,
  open,
}) => {
  const page = await open();
  await openSources(page, app);
  await openHelp(page);
  const side = panel(page);
  await side
    .getByRole("button", { name: /^Sample page: add/ })
    .first()
    .click();
  const link = side.getByRole("link", { name: "Open in its own tab ↗" });
  await expect(link).toHaveAttribute(
    "href",
    "https://help.example/add-source/",
  );
  await expect(link).toHaveAttribute("target", "_blank");
  await side.getByRole("button", { name: "Copy link" }).click();
  await expect(page.locator(".help-toast")).toContainText("Link copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "https://help.example/add-source/",
  );
  await picture(page, "app-copy-link");
});

test("shows no Authoring help and no placeholder", async ({ app, open }) => {
  const page = await open();
  await openSources(page, app);
  await openHelp(page);
  const side = panel(page);
  await expect(side.getByText("All Research help")).toBeVisible();
  await expect(side).not.toContainText(/Authoring|PLACEHOLDER/u);
  const search = side.getByRole("searchbox");
  for (const word of ["scene", "authoring", "placeholder"]) {
    await search.fill(word);
    await expect(side.getByRole("status")).toHaveText(
      `Nothing found for “${word}”`,
    );
  }
});
