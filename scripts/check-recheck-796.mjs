// Actions behind the #796 results: every way to add a source, through to the
// saved result, in the built app with synthetic data.
// Usage: node scripts/check-recheck-796.mjs [name-pattern]
import { APP_STATE_OPENERS } from "./visual-fidelity-capture.mjs";
import { installDesktop, runChecks, WAIT } from "./recheck-screens.mjs";
import {
  dialogOf,
  fillArticle,
  LONG_TITLE,
  tab,
} from "./capture-recheck-796.mjs";

const failing = (route) =>
  route.fulfill({
    status: 500,
    json: {
      error: {
        code: "internal_error",
        message: "Synthetic failure",
        retryable: true,
      },
    },
  });
const button = (page, name) =>
  dialogOf(page).getByRole("button", { name, exact: true });
const addButton = (page) => page.getByRole("button", { name: "+ Add source" });
/** One second of a quiet 440 Hz tone. */
function toneWav() {
  const rate = 8000;
  const wav = Buffer.alloc(44 + rate * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + rate * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++)
    wav.writeInt16LE(
      Math.round(4000 * Math.sin((i * 2 * Math.PI * 440) / rate)),
      44 + i * 2,
    );
  return wav;
}
const isFocused = (locator) =>
  locator.evaluate((el) => el === document.activeElement);
const linkField = (page) => dialogOf(page).getByLabel("Link", { exact: true });
async function reopened(page, app, title) {
  await page.goto(app.origin);
  if (await page.locator("[data-popen]").first().isVisible())
    await page.locator("[data-popen]").first().click();
  await APP_STATE_OPENERS.sources(page, app);
  await page.getByRole("button", { name: title }).first().click();
  await page.getByRole("region", { name: "Source workspace" }).waitFor(WAIT);
}

const checks = [
  {
    name: "Tabs, Tab key stays inside, Escape and Cancel return to + Add source",
    async run({ page, app, equal }) {
      await APP_STATE_OPENERS.add(page, app);
      for (const name of ["Link", "File", "Typed", "PDF"]) {
        await tab(page, name);
        for (let i = 0; i < 30; i++) {
          await page.keyboard.press("Tab");
          equal(
            await dialogOf(page).evaluate((el) =>
              el.contains(document.activeElement),
            ),
            true,
            `Tab stays in ${name}`,
          );
        }
        await page.keyboard.press("Escape");
        await dialogOf(page).waitFor({ state: "detached" });
        equal(await isFocused(addButton(page)), true, `Escape from ${name}`);
        await page.keyboard.press("Enter");
        await tab(page, name);
        await button(page, "Cancel").click();
        equal(await isFocused(addButton(page)), true, `Cancel from ${name}`);
        await page.keyboard.press("Enter");
      }
    },
  },
  {
    name: "Typed at 1280x700: title and Save can both be reached",
    async run({ page, app, equal }) {
      await page.setViewportSize({ width: 1280, height: 700 });
      await APP_STATE_OPENERS.add(page, app);
      await tab(page, "Typed");
      const box = await dialogOf(page).boundingBox();
      equal(
        box.y >= 0 && box.y + box.height <= 700,
        true,
        `dialog ${box.y} to ${box.y + box.height} fits`,
      );
    },
  },
  {
    name: "Web page: failed add keeps the link and Why; retry saves both",
    async run({ page, app, equal }) {
      await APP_STATE_OPENERS.add(page, app);
      await linkField(page).fill("https://example.org/news/cooling-centers");
      await dialogOf(page)
        .getByLabel(/^Why this\?/)
        .fill("Closing hours");
      const url = "**/cloud-api/api/projects/*/sources";
      await page.route(url, (route) =>
        route.request().method() === "POST" ? failing(route) : route.fallback(),
      );
      await button(page, "Add source").click();
      await dialogOf(page).getByRole("alert").waitFor(WAIT);
      equal(
        await linkField(page).inputValue(),
        "https://example.org/news/cooling-centers",
        "link kept",
      );
      equal(
        await dialogOf(page)
          .getByLabel(/^Why this\?/)
          .inputValue(),
        "Closing hours",
        "Why kept",
      );
      await page.unroute(url);
      await button(page, "Add source").click();
      await page
        .getByRole("region", { name: "Source workspace" })
        .waitFor(WAIT);
      await page.getByText("Closing hours").first().waitFor(WAIT);
      await reopened(page, app, /example\.org/);
      await page.getByText("Closing hours").first().waitFor(WAIT);
    },
  },
  {
    name: "Link already in the project opens it and adds nothing",
    async run({ page, app, equal }) {
      const posts = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && /batches|\/sources$/.test(r.url()))
          posts.push(r.url());
      });
      await APP_STATE_OPENERS.add(page, app);
      await linkField(page).fill("https://youtu.be/M7lc1UVf-VE");
      await page.keyboard.press("Enter");
      await page
        .locator('[data-f="srctitle"][title^="City council budget hearing"]')
        .waitFor(WAIT);
      equal(posts.length, 0, "writes");
    },
  },
  {
    // Opening a new video needs the YouTube service this host does not have;
    // browser-auth.spec.ts "R715" proves that part.
    name: "New YouTube link: a failed add keeps the link and says so",
    async run({ page, app, equal }) {
      const url = "https://www.youtube.com/watch?v=abcdefghijk";
      await APP_STATE_OPENERS.add(page, app);
      await page.route("**/youtube-lookup?**", failing);
      await linkField(page).fill(url);
      await button(page, "Add source").click();
      await dialogOf(page).getByRole("alert").waitFor(WAIT);
      equal(await linkField(page).inputValue(), url, "link kept");
      equal(await button(page, "Add source").isEnabled(), true, "can retry");
    },
  },
  {
    name: "Web page already in the project opens it and adds nothing",
    async run({ page, app }) {
      for (let time = 0; time < 2; time++) {
        await APP_STATE_OPENERS.add(page, app);
        await linkField(page).fill("https://example.org/news/cooling-centers");
        await button(page, "Add source").click();
        await page
          .getByRole("region", { name: "Source workspace" })
          .waitFor(WAIT);
        await APP_STATE_OPENERS.sources(page, app);
        await page.getByText("11 sources").waitFor(WAIT);
      }
    },
  },
  {
    name: "Typed article: failed Save keeps every field; retry saves; there after reload",
    async run({ page, app, equal }) {
      await APP_STATE_OPENERS.add(page, app);
      await fillArticle(page);
      const items = "**/cloud-api/api/projects/*/items";
      await page.route(items, (route) =>
        route.request().method() === "POST" ? failing(route) : route.fallback(),
      );
      await button(page, "Save").click();
      await dialogOf(page).getByRole("alert").waitFor(WAIT);
      equal(
        await dialogOf(page)
          .getByLabel("Article title · required")
          .inputValue(),
        LONG_TITLE,
        "title kept",
      );
      await page.unroute(items);
      await button(page, "Save").click();
      await page
        .getByRole("region", { name: "Source workspace" })
        .waitFor(WAIT);
      await reopened(page, app, /Why the cooling centers close/);
      await page
        .getByText(/The heat does not clock out at nine/)
        .first()
        .waitFor(WAIT);
      await APP_STATE_OPENERS.sources(page, app);
      await page.getByText("11 sources").waitFor(WAIT);
    },
  },
  {
    name: "Typed book: Page, Section, Paragraph and Other each saved with the quote",
    async run({ page, app }) {
      await APP_STATE_OPENERS.add(page, app);
      await tab(page, "Typed");
      const dialog = dialogOf(page);
      await dialog.getByRole("radio", { name: "Book" }).click();
      await dialog.getByLabel("Book title · required").fill("Recheck book");
      await dialog.getByLabel("Author", { exact: true }).fill("Ana Whitcomb");
      await dialog.getByLabel("Publisher").fill("Northfield Press");
      await dialog.getByLabel("Year").fill("2023");
      const places = [
        ["Page", "41", /^p\. 41 · You/],
        ["Section", "Shade law", /Section: Shade law/],
        ["Paragraph", "7", /Paragraph: 7/],
        ["Other", "Back cover", /Other: Back cover/],
      ];
      const fill = async (scope, [kind, value], index) => {
        await scope.locator("textarea").first().fill(`Recheck quote ${index}`);
        await scope.locator("select").first().selectOption(kind);
        await scope
          .locator("select + input, select ~ input")
          .first()
          .fill(value);
      };
      await fill(dialog, places[0], 0);
      await button(page, "Save and add another").click();
      const panel = page.locator('[data-f="tq"]');
      await panel.waitFor(WAIT);
      for (const index of [1, 2, 3]) {
        await fill(panel, places[index], index);
        await panel
          .locator(index < 3 ? '[data-f="tq-save-more"]' : '[data-f="tq-save"]')
          .click();
        await page
          .getByText(`Recheck quote ${index}`)
          .filter({ visible: true })
          .first()
          .waitFor(WAIT);
      }
      await reopened(page, app, /Recheck book/);
      for (const [, , shown] of places)
        await page
          .getByRole("region", { name: "Source workspace" })
          .getByText(shown)
          .first()
          .waitFor(WAIT);
    },
  },
  {
    name: "PDF: a wrong file and a failed URL keep what was entered; Cancel returns focus",
    async run({ page, app, equal }) {
      await APP_STATE_OPENERS.add(page, app);
      await tab(page, "PDF");
      const dialog = dialogOf(page);
      await dialog.getByLabel("PDF file").setInputFiles({
        name: "notes.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("not a pdf"),
      });
      await button(page, "Add source").click();
      await dialog.getByRole("alert").waitFor(WAIT);
      await dialog.getByRole("radio", { name: "Public URL" }).click();
      await dialog.getByLabel("PDF URL").fill("https://example.org/report.pdf");
      await page.route("**/pdfs/from-url", failing);
      await button(page, "Add source").click();
      await dialog.getByText("Synthetic failure").waitFor(WAIT);
      equal(
        await dialog.getByLabel("PDF URL").inputValue(),
        "https://example.org/report.pdf",
        "URL kept",
      );
      await button(page, "Cancel").click();
      equal(await isFocused(addButton(page)), true, "focus");
    },
  },
  {
    name: "PDF after a Why note on Link: Add source says why it will not go on",
    async run({ page, app }) {
      await APP_STATE_OPENERS.add(page, app);
      await dialogOf(page)
        .getByLabel(/^Why this\?/)
        .fill("A note");
      await tab(page, "PDF");
      await dialogOf(page).getByRole("radio", { name: "Public URL" }).click();
      await dialogOf(page)
        .getByLabel("PDF URL")
        .fill("https://example.org/report.pdf");
      await button(page, "Add source").click();
      await dialogOf(page)
        .getByText(/^Clear the Why draft/)
        .waitFor(WAIT);
    },
  },
  {
    name: "Image link: Enter goes to the title it still needs",
    async run({ page, app, equal }) {
      await APP_STATE_OPENERS.add(page, app);
      await linkField(page).fill("https://example.org/map.png");
      await page.keyboard.press("Enter");
      equal(
        await isFocused(dialogOf(page).getByLabel("Title · required")),
        true,
        "focus",
      );
    },
  },
  {
    name: "File copy: an image file is saved, opens, and is listed after reload",
    async run({ page, app }) {
      await APP_STATE_OPENERS.add(page, app);
      await tab(page, "File");
      await button(page, "File copy or preview").click();
      await dialogOf(page)
        .getByLabel("Image or audio file")
        .setInputFiles("tests/fidelity/page-fixture.png");
      await dialogOf(page).getByLabel("Title · required").fill("Recheck image");
      await button(page, "Add file").click();
      await page
        .getByText("Recheck image")
        .filter({ visible: true })
        .first()
        .waitFor(WAIT);
      await APP_STATE_OPENERS.sources(page, app);
      await page.getByText("11 sources").waitFor(WAIT);
    },
  },
  {
    name: "File copy: an audio file is saved, opens, and is listed after reload",
    async run({ page, app }) {
      await APP_STATE_OPENERS.add(page, app);
      await tab(page, "File");
      await button(page, "File copy or preview").click();
      await dialogOf(page).getByLabel("Image or audio file").setInputFiles({
        name: "Recheck sound.wav",
        mimeType: "audio/wav",
        buffer: toneWav(),
      });
      await button(page, "Add file").click();
      await page
        .getByRole("region", { name: "Source workspace" })
        .getByText("Recheck sound")
        .first()
        .waitFor(WAIT);
      await reopened(page, app, /Recheck sound/);
    },
  },
  {
    name: "Bulk add: Escape keeps the draft for next time and creates nothing",
    async run({ page, app, equal }) {
      await APP_STATE_OPENERS.add(page, app);
      await button(page, "Bulk add").click();
      const links = page.getByLabel("YouTube URLs or video IDs, one per line");
      await links.fill("abcdefghijk\nlmnopqrstuv");
      await page.keyboard.press("Escape");
      equal(await isFocused(addButton(page)), true, "focus");
      await page.keyboard.press("Enter");
      await button(page, "Bulk add").click();
      equal(await links.inputValue(), "abcdefghijk\nlmnopqrstuv", "draft");
    },
  },
  {
    name: "Viewer: + Add source is off, says why, and the server refuses too",
    code: "shell-viewer",
    mode: "home-few",
    async run({ page, app, equal }) {
      await page.goto(app.origin);
      await page.locator(`[data-popen="${app.homeProjects.river}"]`).click();
      await addButton(page).hover();
      await page
        .getByRole("tooltip")
        .getByText(
          "Adding a source needs a Researcher, Editor or Producer role.",
        )
        .waitFor(WAIT);
      await addButton(page).click({ force: true });
      equal(await dialogOf(page).count(), 0, "window");
      const statuses = await page.evaluate(async (project) => {
        const session = await fetch("/cloud-api/api/session").then((r) =>
          r.json(),
        );
        const url = "https://example.org/news/viewer";
        const idempotencyKey = "recheck-viewer";
        const bodies = {
          sources: {
            kind: "web_page",
            idempotencyKey,
            bibliography: { url: { value: url, state: "confirmed" } },
            details: { submittedUrl: url },
          },
          "stills/from-url": { idempotencyKey, title: "Viewer", url },
          "audio/from-url": { idempotencyKey, title: "Viewer", url },
          "pdfs/from-url": { idempotencyKey, url },
        };
        return Promise.all(
          Object.entries(bodies).map(([path, body]) =>
            fetch(`/cloud-api/api/projects/${project}/${path}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-vera-csrf": session.csrfToken,
              },
              body: JSON.stringify(body),
            }).then((r) => r.status),
          ),
        );
      }, app.homeProjects.river);
      equal(statuses.join(), "403,403,403,403", "server");
    },
  },
  {
    name: "Desktop: a failed file add keeps the file; Cancel returns focus",
    async run({ page, app, equal }) {
      await installDesktop(page, app, { pick: "Fairmount walk.mov" });
      await page.goto(app.origin);
      await addButton(page).click();
      await tab(page, "File");
      equal(
        await button(page, "Add by reference").isDisabled(),
        true,
        "before a file",
      );
      await button(page, "File from this Mac").click();
      await button(page, "Add by reference").click();
      await dialogOf(page).getByRole("alert").waitFor(WAIT);
      await page.getByText("Selected: Fairmount walk.mov").waitFor(WAIT);
      await button(page, "Cancel").click();
      equal(await isFocused(addButton(page)), true, "focus");
    },
  },
];

process.exitCode = (await runChecks(checks)) ? 1 : 0;
