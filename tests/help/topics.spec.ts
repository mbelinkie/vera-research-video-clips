import { expect, type Page } from "@playwright/test";

// @ts-expect-error The recheck helper is plain JavaScript.
import { addPdfSource } from "../../scripts/composition-openers.mjs";
import { helpButton, openLocal, openSources, panel, test } from "./app.ts";

async function checkTopic(page: Page, screen: string, topic: string) {
  const button = helpButton(page);
  const help = panel(page);
  const search = help.getByRole("searchbox");
  const title = `Sample page: ${topic}`;
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await expect(
    help.getByRole("heading", {
      name: `On this screen: ${screen}`,
      exact: true,
    }),
  ).toBeVisible();
  const recommended = help.locator(".help-links button").first();
  await expect(recommended).toContainText(title);
  await expect(
    help.locator(".help-all").getByRole("button", { name: title, exact: true }),
  ).toBeVisible();

  await page.keyboard.type(topic);
  await expect(
    help.getByRole("button", { name: new RegExp(title) }).first(),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await page.keyboard.type(topic);
  await help
    .getByRole("button", { name: new RegExp(title) })
    .first()
    .click();
  await expect(
    help.getByRole("heading", { name: title, exact: true }),
  ).toBeFocused();
  await help.getByRole("button", { name: "‹ All help" }).click();
  await expect(search).toBeFocused();
  await recommended.focus();
  await page.keyboard.press("Enter");
  await expect(
    help.getByRole("heading", { name: title, exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  await expect(button).toBeFocused();
}

test("Projects, Sources, Add a source, Library and a Library item have contextual Help", async ({
  app,
  open,
}) => {
  const page = await open();
  await page.goto(app.origin);
  const project = page.getByRole("link", { name: /^Open Urban Heat/ });
  await project.waitFor();
  await checkTopic(page, "Projects", "projects");
  await project.click();
  await checkTopic(page, "Sources", "source catalog");

  await page.getByRole("button", { name: "+ Add source" }).click();
  const add = page.getByRole("dialog", { name: "Add a source", exact: true });
  const addHelp = add.getByRole("button", { name: "Help", exact: true });
  await expect(addHelp).toBeVisible();
  await addHelp.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(
    add.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(addHelp).toBeFocused();
  await checkTopic(page, "Add a source", "add a source");
  await expect(add).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(add).toHaveCount(0);
  await checkTopic(page, "Sources", "source catalog");

  await page.locator('[data-restab="library"]').click();
  const row = page.locator("[data-row]").first();
  await row.waitFor();
  await checkTopic(page, "Library", "the Library");
  await row.click();
  await page.getByRole("button", { name: "Open source" }).waitFor();
  await checkTopic(page, "Library item", "selected item");
});

test("Projects has contextual Help for a member without project creation permission", async ({
  app,
  open,
}) => {
  const page = await open({ role: "viewer" });
  await page.route("**/cloud-api/api/session", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), canStartProjects: false },
    });
  });
  await page.goto(app.origin);
  await expect(
    page.getByRole("link", { name: /^Open Urban Heat/ }),
  ).toBeVisible();
  await expect(page.locator("[data-newp-btn]")).toHaveCount(0);
  await checkTopic(page, "Projects", "projects");
});

test("each source kind has contextual Help", async ({ app, open }) => {
  const page = await open();
  await (addPdfSource as (page: Page, app: unknown) => Promise<void>)(
    page,
    app,
  );
  await openSources(page, app);
  for (const [source, screen, topic] of [
    [/^Cooling cities/, "Watching a video", "video viewer"],
    [
      /^The block where the shade came back/,
      "Reading a page",
      "saved web page",
    ],
    [/^Shade: A Civic History/, "Book", "book workspace"],
    [/^Northfield heat report\.pdf$/, "PDF", "pdf reader"],
    [/^Thermal map, Fairmount block/, "Picture", "picture viewer"],
    [/^Interview, Dr\. Lena Ortiz/, "Sound", "sound player"],
  ] as const) {
    await page.getByRole("button", { name: source }).first().click();
    await checkTopic(page, screen, topic);
    await page.locator('[data-restab="sources"]').click();
  }
  await openLocal(page, app);
  await checkTopic(page, "Watching a video", "video viewer");
});

test("Members and Keywords have contextual Help", async ({ app, open }) => {
  const page = await open({ width: 1024 });
  await openSources(page, app);
  await page.locator("[data-gear]").click();
  const settings = page.locator("#tl-settings");
  await expect(settings.locator("[data-set-close]")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(helpButton(page)).toBeFocused();
  await checkTopic(page, "Project settings · Members", "project roster");
  await settings.locator('[data-set-sub="keywords"]').click();
  await expect(settings.locator('[data-sub="keywords"]')).toBeFocused();
  await checkTopic(page, "Project settings · Keywords", "project terms");
});

test("the desktop account dialog has Your settings Help", async ({
  app,
  open,
}) => {
  const page = await open({ desktop: true });
  await openSources(page, app, true);
  await page.locator("[data-acct-btn]").click();
  await page.getByRole("menuitem", { name: /Account and local setup/ }).click();
  const account = page.getByRole("dialog", { name: "Account and local setup" });
  await expect(
    account.getByRole("button", { name: "Help", exact: true }),
  ).toBeVisible();
  await checkTopic(page, "Your settings", "personal preferences");
  await expect(account).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(account).toHaveCount(0);
  await checkTopic(page, "Sources", "source catalog");
});

test("sign-in and invitation entry have no Help button", async ({
  app,
  open,
}) => {
  const page = await open();
  await page.goto(`${app.origin}/?projectId=${crypto.randomUUID()}`);
  await expect(
    page.getByRole("heading", {
      name: "You don’t have access to this project",
    }),
  ).toBeVisible();
  await expect(helpButton(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);

  await page.context().clearCookies();
  let releaseSession!: () => void;
  const heldSession = new Promise<void>((resolve) => {
    releaseSession = resolve;
  });
  await page.route("**/cloud-api/api/session", async (route) => {
    await heldSession;
    await route.continue();
  });
  try {
    await page.goto(app.origin);
    await expect(page.getByText("Checking your invitation…")).toBeVisible();
    await expect(helpButton(page)).toHaveCount(0);
  } finally {
    releaseSession();
  }
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await expect(helpButton(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
});
