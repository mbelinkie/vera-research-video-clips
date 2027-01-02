// Whole-window pictures of sign-in, first visit, Home and no access (#797).
// Usage: node scripts/capture-recheck-797.mjs [state-pattern]
import {
  APP_STATE_OPENERS,
  appFixtureModeForState,
  shellCode,
} from "./visual-fidelity-capture.mjs";
import {
  captureStates,
  installDesktop,
  reportCapture,
  separateAreas,
  WAIT,
} from "./recheck-screens.mjs";

const PAGE = ".research-frame-page";
const web = (id, options = {}) => ({
  id,
  mode: appFixtureModeForState(id),
  code: shellCode(id),
  selector: id.startsWith("new-") ? '[data-pop="newp"]' : PAGE,
  cover: "[data-popen]",
  open: APP_STATE_OPENERS[id],
  ...options,
});
const json = (status, value) => (route) =>
  route.fulfill({ status, json: value });
const NOWHERE = "00000000-0000-4000-8000-00000000f253";
const LINK = `/?projectId=${NOWHERE}&sourceId=00000000-0000-4000-8000-00000000f254`;
const linked = (id, membership, wait, selector = PAGE) => ({
  id,
  selector,
  async open(page, app) {
    await page.route("**/my-membership", membership);
    await page.goto(app.origin + LINK);
    await page.getByText(wait).waitFor(WAIT);
  },
});
const SHELL = "main.vera-shell";
const PANEL = ".account-menu-panel";
const desktop = (
  id,
  { code = "shell-owner", auth, mode, route, unregistered, wait },
) => ({
  id,
  code,
  mode,
  selector: wait === openAccount ? PANEL : SHELL,
  async open(page, app) {
    await installDesktop(page, app, { auth, unregistered });
    if (route) await page.route("**/cloud-api/api/projects", route);
    await page.goto(app.origin);
    await wait(page);
  },
});
const header = (page) => page.locator(".vera-header").waitFor(WAIT);
const openAccount = async (page) => {
  await header(page);
  await page.locator(".account-menu > summary").click();
  await page.locator(".local-setup-menu > summary").click();
  await page
    .getByRole("heading", { name: "Prepare this workstation" })
    .waitFor(WAIT);
};

export const states = [
  web("signin-welcome"),
  web("signin-returning"),
  web("signin-failed"),
  web("signin-unavailable"),
  // A small notice over the open project since #772, not a page of its own.
  web("signin-session-expired", {
    clock: true,
    selector: '[data-notice="expired"]',
    cover: '[data-notice="expired"]',
    opensOver: true,
  }),
  web("onb-new-account"),
  web("onb-empty-name"),
  web("onb-no-project"),
  web("home-few"),
  web("home-many"),
  web("home-long-name"),
  web("home-members-popup", { opensOver: true }),
  web("home-load-failed"),
  {
    ...web("home-few"),
    id: "home-loading",
    async open(page, app) {
      await page.route("**/cloud-api/api/projects", () => {});
      await page.goto(app.origin);
      await page.getByText("Loading your projects").waitFor(WAIT);
    },
  },
  {
    ...web("home-many"),
    id: "home-no-match",
    async open(page, app) {
      await APP_STATE_OPENERS["home-many"](page, app);
      await page.getByLabel("Search projects").fill("no such project");
      await page.getByRole("button", { name: "Clear search" }).waitFor(WAIT);
    },
  },
  web("new-blank"),
  web("new-empty-name"),
  web("new-name-taken"),
  web("new-create-failed"),
  web("not-member", { code: undefined }),
  linked(
    "linked-checking",
    () => {},
    "Loading project…",
    "main.shell:has(> .project-loading)",
  ),
  linked(
    "linked-failed",
    json(500, { error: { code: "internal_error", message: "Synthetic" } }),
    "Unable to check project access.",
  ),
  desktop("desktop-signed-out", {
    code: null,
    auth: { state: "signed_out" },
    wait: openAccount,
  }),
  desktop("desktop-signin-failed", {
    code: null,
    auth: { state: "signed_out", issue: "authentication_failed" },
    wait: openAccount,
  }),
  desktop("desktop-first-visit", {
    code: "shell-new",
    unregistered: true,
    wait: openAccount,
  }),
  desktop("desktop-no-project", {
    code: "shell-home-empty",
    mode: "home-few",
    wait: header,
  }),
  desktop("desktop-list-failed", {
    mode: "home-few",
    route: json(500, {
      error: { code: "internal_error", message: "Synthetic" },
    }),
    wait: (page) => page.getByText("Your projects didn’t load.").waitFor(WAIT),
  }),
  {
    ...desktop("desktop-home", { mode: "home-few", wait: async () => {} }),
    async open(page, app) {
      await installDesktop(page, app);
      await page.goto(app.origin);
      await page.locator("[data-vera-home]").click();
      await header(page);
    },
  },
];

if (import.meta.main ?? process.argv[1]?.endsWith("capture-recheck-797.mjs")) {
  const only = process.argv[2] ? new RegExp(process.argv[2], "u") : undefined;
  const records = await captureStates({
    states,
    out: "out/recheck-797",
    only,
  });
  if (reportCapture(separateAreas(797), records)) process.exitCode = 1;
}
