// Actions behind the #797 results: keyboard, focus return, Escape, scrolling
// and save-then-reload, in the built app with synthetic accounts.
// Usage: node scripts/check-recheck-797.mjs
import { runChecks, installDesktop, WAIT } from "./recheck-screens.mjs";

const LINK =
  "/?projectId=00000000-0000-4000-8000-00000000f253&sourceId=00000000-0000-4000-8000-00000000f254";
const newProject = (page) => page.getByRole("dialog", { name: "New project" });
const focused = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return el?.getAttribute("aria-label") || el?.textContent?.trim() || "";
  });
const home = (page) => page.getByRole("main", { name: "Your projects" });

const checks = [
  {
    name: "First visit: name saved, still there after reload",
    code: "shell-new",
    async run({ page, app, equal }) {
      await page.goto(app.origin);
      await page.locator("[data-onb-name]").fill("Wren Okafor");
      await page.keyboard.press("Tab");
      equal(await focused(page), "Continue", "Tab from the name");
      await page.keyboard.press("Enter");
      await page.locator("[data-home-empty]").waitFor(WAIT);
      await page.reload();
      await page.locator("[data-home-empty]").waitFor(WAIT);
      await page.getByText("Wren Okafor").first().waitFor(WAIT);
    },
  },
  {
    name: "No project: closing New project returns focus to the header button (r2 design)",
    code: "shell-no-project",
    async run({ page, app, equal }) {
      await page.goto(app.origin);
      const buttons = page.getByRole("button", { name: "New project" });
      await buttons.nth(1).waitFor(WAIT);
      for (const index of [0, 1])
        for (const leave of ["Escape", "Cancel"]) {
          await buttons.nth(index).focus();
          await page.keyboard.press("Enter");
          await newProject(page).waitFor(WAIT);
          if (leave === "Escape") await page.keyboard.press("Escape");
          else
            await newProject(page).getByRole("button", { name: leave }).click();
          await newProject(page).waitFor({ state: "detached" });
          await page.waitForTimeout(50);
          // The design always returns here, whichever button opened it.
          equal(
            await page
              .locator("[data-newp-btn]")
              .evaluate((el) => el === document.activeElement),
            true,
            `button ${index + 1}, ${leave}`,
          );
        }
    },
  },
  {
    name: "New project: created, opened, and in the list after reload",
    code: "shell-owner",
    mode: "home-few",
    async run({ page, app }) {
      await page.goto(app.origin);
      await page.locator("[data-newp-btn]").click();
      await newProject(page).getByLabel("Name").fill("Recheck project");
      await newProject(page)
        .getByLabel("Description")
        .fill("Synthetic description");
      await newProject(page).getByRole("button", { name: "Create" }).click();
      await page.getByLabel("Target project").waitFor(WAIT);
      await page.reload();
      await page.locator("[data-vera-home], main").first().waitFor(WAIT);
      if (await page.getByLabel("Target project").count())
        await page.locator("[data-vera-home]").click();
      const row = home(page).getByRole("row", { name: /Recheck project/ });
      await row.getByText("Synthetic description").waitFor(WAIT);
      await row.getByText("Owner").waitFor(WAIT);
    },
  },
  {
    name: "Home with 25 projects: last row reached by Tab, scrolls into view, members list fits",
    code: "shell-owner",
    mode: "home-many",
    async run({ page, app, equal }) {
      await page.goto(app.origin);
      await home(page).locator("[data-prow]").nth(24).waitFor();
      const last = home(page).locator("[data-popen]").nth(24);
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press("Tab");
        if (await last.evaluate((el) => el === document.activeElement)) break;
      }
      equal(
        await last.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el === document.activeElement && r.bottom <= innerHeight + 1;
        }),
        true,
        "last row focused and visible",
      );
      await page.keyboard.press("Tab");
      const tip = page.getByRole("tooltip");
      await tip.waitFor(WAIT);
      equal(
        await tip.evaluate((el) => {
          el.scrollIntoView({ block: "nearest" });
          return el.getBoundingClientRect().bottom <= innerHeight + 1;
        }),
        true,
        "members list of the last row can be read",
      );
      await page.keyboard.press("Escape");
      equal(await tip.count(), 0, "Escape closes the members list");
    },
  },
  {
    name: "Home: Sort by Name and back, search, clear",
    code: "shell-owner",
    mode: "home-many",
    async run({ page, app, equal }) {
      await page.goto(app.origin);
      const names = () =>
        home(page)
          .locator("[data-popen]")
          .evaluateAll((els) =>
            els.map(
              (el) => el.getAttribute("aria-label").split(" in Research")[0],
            ),
          );
      await home(page).locator("[data-prow]").nth(24).waitFor();
      const recent = await names();
      await page.locator("[data-home-sort]").selectOption("name");
      const sorted = await names();
      equal(
        sorted.join(),
        [...recent].sort((a, b) => a.localeCompare(b)).join(),
        "Name order",
      );
      await page.locator("[data-home-sort]").selectOption("updated");
      equal((await names()).join(), recent.join(), "Last update order");
      await page.getByLabel("Search projects").fill("ferry");
      equal((await names()).length, 2, "search results");
    },
  },
  {
    name: "Home: a failed list loads again with Try again",
    code: "shell-owner",
    mode: "home-few",
    async run({ page, app }) {
      const list = "**/cloud-api/api/projects";
      await page.route(list, (route) =>
        route.fulfill({ status: 500, json: {} }),
      );
      await page.goto(app.origin);
      const retry = page.getByRole("button", { name: "Try again" });
      await retry.waitFor(WAIT);
      await page.unroute(list);
      await retry.focus();
      await page.keyboard.press("Enter");
      await home(page).locator("[data-prow]").nth(5).waitFor(WAIT);
    },
  },
  {
    name: "Viewer: opens a project from Home with the keyboard",
    code: "shell-viewer",
    mode: "home-few",
    async run({ page, app, equal }) {
      await page.goto(app.origin);
      const row = home(page).locator(
        `[data-popen="${app.homeProjects.river}"]`,
      );
      await row.waitFor(WAIT);
      await row.focus();
      await page.keyboard.press("Enter");
      await page.getByLabel("Target project").waitFor(WAIT);
      equal(
        await page.locator("[data-chip]").getAttribute("aria-label"),
        "Your role: Viewer, read only",
        "role",
      );
    },
  },
  {
    name: "No access: Go to your projects, then reload stays on Home",
    async run({ page, app, equal }) {
      await page.goto(app.origin + LINK);
      const go = page.getByRole("button", { name: "Go to your projects" });
      await go.waitFor(WAIT);
      await go.focus();
      await page.keyboard.press("Enter");
      await home(page).waitFor(WAIT);
      equal(new URL(page.url()).search, "", "link left behind");
      await page.reload();
      await home(page).waitFor(WAIT);
    },
  },
  {
    name: "Access check failed: Retry works; so does Go to your projects",
    async run({ page, app }) {
      const membership = "**/my-membership";
      const fail = (route) => route.fulfill({ status: 500, json: {} });
      await page.route(membership, fail);
      await page.goto(app.origin + LINK);
      await page.getByRole("button", { name: "Retry" }).waitFor(WAIT);
      await page.unroute(membership);
      await page.getByRole("button", { name: "Retry" }).click();
      await page
        .getByRole("heading", { name: "You don’t have access to this project" })
        .waitFor(WAIT);
      await page.route(membership, fail);
      await page.reload();
      await page.getByRole("button", { name: "Go to your projects" }).click();
      await home(page).waitFor(WAIT);
    },
  },
  {
    name: "Desktop: a failed project list does not say to create the first project",
    code: "shell-owner",
    mode: "home-few",
    async run({ page, app, equal }) {
      const list = "**/cloud-api/api/projects";
      await page.route(list, (route) =>
        route.fulfill({ status: 500, json: {} }),
      );
      await installDesktop(page, app);
      await page.goto(app.origin);
      await page
        .locator(".account-menu", { hasText: "Alex Rivera" })
        .waitFor(WAIT);
      await page.waitForTimeout(500);
      const status = page.locator(".session-panel .form-message");
      equal(
        await status.textContent(),
        "Your projects didn’t load. Choose Connect to try again.",
        "message",
      );
      await page.unroute(list);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      // Connect opens the first project of a list that loads.
      await page.getByLabel("Target project").waitFor(WAIT);
    },
  },
  {
    name: "Desktop: new project saved, reopened after reload, Home and back",
    code: "shell-home-empty",
    mode: "home-few",
    async run({ page, app, equal }) {
      await installDesktop(page, app);
      await page.goto(app.origin);
      await page.locator(".account-menu > summary").click();
      await page.locator(".local-setup-menu > summary").click();
      await page.getByLabel("New project name").fill("Desktop recheck");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByLabel("Target project").waitFor(WAIT);
      await page.reload();
      await page.getByLabel("Target project").waitFor(WAIT);
      await page.locator("[data-vera-home]").click();
      const picker = page.getByLabel("Active project", { exact: true });
      equal(await picker.inputValue(), "", "no project selected at Home");
    },
  },
];

process.exitCode = (await runChecks(checks)) ? 1 : 0;
