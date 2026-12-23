// Whole-window pictures of every way to add a source (#796).
// Usage: node scripts/capture-recheck-796.mjs [state-pattern]
import { APP_STATE_OPENERS } from "./visual-fidelity-capture.mjs";
import {
  captureStates,
  installDesktop,
  reportCapture,
  separateAreas,
  WAIT,
} from "./recheck-screens.mjs";

export const dialogOf = (page) =>
  page.getByRole("dialog", { name: "Add a source" });
const DIALOG = '[role="dialog"][aria-modal="true"]';
const FAILED = {
  status: 500,
  json: {
    error: {
      code: "internal_error",
      message: "Synthetic failure",
      retryable: true,
    },
  },
};
export const LONG_TITLE =
  "Why the cooling centers close at nine, and what a city of eight hundred thousand would have to change to keep them open through the night";
export const tab = (page, name) =>
  dialogOf(page).getByRole("tab", { name, exact: true }).click();
const press = (page, name) =>
  dialogOf(page).getByRole("button", { name, exact: true }).click();
export async function fillArticle(page) {
  const dialog = dialogOf(page);
  await tab(page, "Typed");
  await dialog.getByLabel("Article title · required").fill(LONG_TITLE);
  await dialog.getByLabel("Publication or site").fill("Northfield Ledger");
  await dialog.getByLabel("Byline").fill("Sam Okafor");
  await dialog.getByLabel("Publication date").fill("14 Nov 2026");
  await dialog
    .getByLabel("Quote · required")
    .fill("The heat does not clock out at nine, so why do the doors?");
}
const linkField = (page) => dialogOf(page).getByLabel("Link", { exact: true });
async function link(page, url) {
  await linkField(page).fill(url);
  await press(page, "Add source");
}
const add = (id, act, options = {}) => ({
  id,
  selector: DIALOG,
  async open(page, app) {
    await APP_STATE_OPENERS.add(page, app);
    await act(page, app);
  },
  ...options,
});
async function openDesktopAdd(page, app, pick) {
  await installDesktop(page, app, { pick });
  await page.goto(app.origin);
  await page.getByRole("button", { name: "+ Add source" }).click();
  await tab(page, "File");
}

export const states = [
  add("add-link", async () => {}),
  add("add-link-why", async (page) => {
    const dialog = dialogOf(page);
    await dialog
      .getByLabel("Link", { exact: true })
      .fill("https://example.org/news/cooling-centers");
    await dialog.getByLabel(/^Why this\?/).fill("Heat ".repeat(50));
  }),
  add("add-link-failed", async (page) => {
    await page.route("**/youtube-lookup?**", (route) => route.fulfill(FAILED));
    await link(page, "https://www.youtube.com/watch?v=abcdefghijk");
    await dialogOf(page).getByRole("alert").waitFor(WAIT);
  }),
  add("add-link-why-refused", async (page) => {
    await dialogOf(page)
      .getByLabel(/^Why this\?/)
      .fill("A note");
    await link(page, "https://example.org/map.png");
    await dialogOf(page).getByRole("alert").waitFor(WAIT);
  }),
  add("add-bulk", async (page) => {
    await press(page, "Bulk add");
    await page
      .getByLabel("YouTube URLs or video IDs, one per line")
      .fill("abcdefghijk\nlmnopqrstuv\nM7lc1UVf-VE");
  }),
  add("add-link-web-failed", async (page, app) => {
    await page.route(
      `${app.origin}/cloud-api/api/projects/*/sources`,
      (route) =>
        route.request().method() === "POST"
          ? route.fulfill(FAILED)
          : route.fallback(),
    );
    await dialogOf(page)
      .getByLabel(/^Why this\?/)
      .fill("Closing hours for the comparison");
    await link(page, "https://example.org/news/cooling-centers");
    await dialogOf(page).getByRole("alert").waitFor(WAIT);
  }),
  add("add-link-image", async (page) => {
    await linkField(page).fill("https://example.org/map.png");
    await dialogOf(page).getByLabel("Title · required").waitFor(WAIT);
  }),
  add("add-link-image-failed", async (page) => {
    await page.route("**/stills/from-url", (route) => route.fulfill(FAILED));
    await linkField(page).fill("https://example.org/map.png");
    await dialogOf(page).getByLabel("Title · required").fill("Canopy map");
    await dialogOf(page).getByLabel("Credit").fill("Northfield Parks");
    await press(page, "Add source");
    await dialogOf(page).getByRole("alert").waitFor(WAIT);
  }),
  add("add-link-audio", async (page) => {
    await linkField(page).fill("https://example.org/interview.m4a");
    await dialogOf(page).getByLabel("Source name · required").waitFor(WAIT);
  }),
  add("add-file-web", (page) => tab(page, "File")),
  add("add-file-copy", async (page) => {
    await tab(page, "File");
    await press(page, "File copy or preview");
    await dialogOf(page).getByLabel("Image or audio file").waitFor(WAIT);
  }),
  add("add-file-copy-image", async (page) => {
    await tab(page, "File");
    await press(page, "File copy or preview");
    await dialogOf(page)
      .getByLabel("Image or audio file")
      .setInputFiles("tests/fidelity/page-fixture.png");
    await dialogOf(page).getByLabel("Title · required").fill("Canopy map");
  }),
  {
    id: "add-file-desktop",
    selector: DIALOG,
    open: (page, app) => openDesktopAdd(page, app),
  },
  {
    id: "add-file-desktop-chosen",
    selector: DIALOG,
    async open(page, app) {
      await openDesktopAdd(page, app, "Fairmount walk.mov");
      await press(page, "File from this Mac");
      await page.getByText("Selected: Fairmount walk.mov").waitFor(WAIT);
    },
  },
  {
    id: "add-file-desktop-failed",
    selector: DIALOG,
    async open(page, app) {
      await openDesktopAdd(page, app, "Fairmount walk.mov");
      await press(page, "File from this Mac");
      await press(page, "Add by reference");
      await dialogOf(page).getByRole("alert").waitFor(WAIT);
    },
  },
  add("add-typed-article", (page) => tab(page, "Typed")),
  add("add-typed-filled", fillArticle),
  add("add-typed-book", async (page) => {
    await tab(page, "Typed");
    await dialogOf(page).getByRole("radio", { name: "Book" }).click();
  }),
  add("add-typed-failed", async (page, app) => {
    await page.route(
      `${app.origin}/cloud-api/api/projects/*/sources`,
      (route) =>
        route.request().method() === "POST"
          ? route.fulfill(FAILED)
          : route.fallback(),
    );
    await fillArticle(page);
    await press(page, "Save");
    await dialogOf(page).getByRole("alert").waitFor(WAIT);
  }),
  {
    ...add("add-viewer", async () => {}),
    mode: "home-few",
    code: "shell-viewer",
    async open(page, app) {
      await page.goto(app.origin);
      await page.locator(`[data-popen="${app.homeProjects.river}"]`).click();
      await page.getByRole("button", { name: "+ Add source" }).click();
      await linkField(page).fill("https://example.org/news/cooling-centers");
    },
  },
  add("add-pdf", (page) => tab(page, "PDF")),
  add("add-pdf-url-failed", async (page) => {
    await page.route("**/pdfs/from-url", (route) => route.fulfill(FAILED));
    await tab(page, "PDF");
    await dialogOf(page).getByRole("radio", { name: "Public URL" }).click();
    await dialogOf(page)
      .getByLabel("PDF URL")
      .fill("https://example.org/report.pdf");
    await press(page, "Add source");
    await dialogOf(page).getByRole("alert").waitFor(WAIT);
  }),
];

if (import.meta.main ?? process.argv[1]?.endsWith("capture-recheck-796.mjs")) {
  const only = process.argv[2] ? new RegExp(process.argv[2], "u") : undefined;
  const records = await captureStates({ states, out: "out/recheck-796", only });
  if (reportCapture(separateAreas(796), records)) process.exitCode = 1;
}
