// Recheck of every source screen that is not a video (#795), in the running
// app on synthetic records. Run after `npm run build:web`:
//   node --import tsx scripts/capture-other-sources.mjs [name filter]
// It takes full-window pictures at each size for a person to look at, and
// walks through saving, reloading and opening the saved item from Library.
// Pictures and report.json go to out/other-sources. A pass here is not visual
// acceptance.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { addPdfSource, pdfBytes, PDF_TITLE } from "./composition-openers.mjs";
import {
  launch,
  openAppPage,
  openSources,
  startOtherSources,
  WAIT,
} from "./other-sources-app.mjs";
import { profiles } from "./research-composition.mjs";

const out = "out/other-sources";
const only = process.argv[2] ?? "";
const TITLES = {
  article: /^The block where the shade came back/,
  failed: /^Council trims the street-tree watering/,
  audio: /^Interview, Dr\. Lena Ortiz/,
  image: /^Thermal map, Fairmount block/,
  typed: /^Shade: A Civic History/,
  pdf: PDF_TITLE,
};
const READY = {
  article: (page) => page.locator('[data-text="1"]'),
  failed: (page) => page.locator('[data-f="other-pill"]'),
  audio: (page) => page.getByRole("button", { name: "Play selection" }),
  image: (page) => page.getByRole("button", { name: /^Thermal map/ }).first(),
  typed: (page) => page.locator('[data-f="other-logged"]'),
  pdf: (page) => page.getByRole("group", { name: "PDF page 1" }),
};
const records = [];

async function open(page, app, kind, desktop) {
  await openSources(page, app, desktop);
  await page.getByRole("button", { name: TITLES[kind] }).first().click();
  await page.getByRole("region", { name: "Source workspace" }).waitFor(WAIT);
  await READY[kind](page).waitFor(WAIT);
}

const settle = (page) =>
  page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 400));
  });

async function openLibraryItem(page, name) {
  await page
    .getByRole("navigation", { name: "Research" })
    .locator('[data-restab="library"]')
    .click();
  const library = page.getByRole("region", { name: "Research library" });
  // A row's label holds the item's words; its text also names the speaker.
  const rows = library.getByRole("option");
  await rows
    .and(library.getByRole("option", { name }))
    .or(rows.filter({ hasText: name }))
    .first()
    .click();
  const detail = library.locator('section[aria-label="Library item detail"]');
  await detail.waitFor(WAIT);
  return detail;
}

/** Save the publisher through the one-line citation (#805). */
async function saveCitation(page, publisher) {
  const line = page.locator("summary").filter({ hasText: "Citation" });
  await line.click();
  await page.getByLabel("Publisher").fill(publisher);
  await page.getByRole("button", { name: "Save citation" }).click();
  await visible(page.getByText("Citation saved."));
}

const visible = (locator) => locator.first().waitFor(WAIT);
const absent = async (locator) => assert.equal(await locator.count(), 0);

/** Each step throws on the first thing that is not as expected. */
const walkthroughs = {
  audio: async ({ page, app, desktop, snap }) => {
    await open(page, app, "audio", desktop);
    const form = page.locator("form.audio-form");
    await page.getByRole("button", { name: "Play selection" }).waitFor(WAIT);
    await form.getByLabel("Selection name").fill("Cooling centre hours");
    await form.getByLabel("In (seconds)").fill("2");
    await form.getByLabel("Out (seconds)").fill("5.5");
    await form.getByLabel("Selection role").selectOption("speech");
    await form.getByLabel("Topics (comma-separated)").fill("Canopy");
    await page.getByRole("button", { name: "Play selection" }).click();
    await page.waitForFunction(
      () => document.querySelector("audio")?.currentTime >= 2,
      undefined,
      { timeout: 10_000 },
    );
    await snap("audio-draft");
    await form.getByRole("button", { name: "Save selection" }).click();
    const saved = page.getByRole("region", { name: "Saved audio selections" });
    await visible(saved.getByRole("button", { name: "Cooling centre hours" }));
    await page.reload();
    await open(page, app, "audio", desktop);
    await visible(saved.getByRole("button", { name: "Cooling centre hours" }));
    await visible(saved.getByText(/0:02.*0:05\.5.*Speech/));
    const detail = await openLibraryItem(page, /Cooling centre hours/);
    await visible(detail.getByText("Canopy"));
    await snap("audio-library");
  },
  pdf: async ({ page, app, desktop, snap }) => {
    await openSources(page, app, desktop);
    await page.getByRole("button", { name: "+ Add source" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    await dialog.getByRole("tab", { name: "PDF", exact: true }).click();
    await dialog.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByLabel("PDF file").setInputFiles({
      name: PDF_TITLE,
      mimeType: "application/pdf",
      buffer: pdfBytes,
    });
    await snap("pdf-add");
    await page.getByRole("button", { name: "Add PDF", exact: true }).click();
    await READY.pdf(page).waitFor(WAIT);
    await snap("pdf-added");
    await page.reload();
    await open(page, app, "pdf", desktop);
    const sheet = page.getByRole("group", { name: "PDF page 1" });
    for (const zoom of ["0.75", "1.5", "2", "1"]) {
      await page.getByLabel("Zoom").selectOption(zoom);
      await sheet.waitFor(WAIT);
      await visible(sheet.getByText("The record includes the first finding."));
    }
    await page.getByRole("button", { name: "Next page" }).click();
    await page.getByRole("group", { name: "PDF page 2" }).waitFor(WAIT);
    await page.getByRole("button", { name: "Previous page" }).click();
    await visible(sheet.getByText("The record includes the first finding."));
    await sheet.evaluate((element) => {
      const spans = [...element.querySelectorAll(".pdf-text-layer span")];
      getSelection().setBaseAndExtent(
        spans[0].firstChild,
        0,
        spans[0].firstChild,
        spans[0].textContent.length,
      );
    });
    await page.getByRole("button", { name: "Log selected text" }).click();
    const form = page.getByRole("form", { name: "Log PDF quote" });
    await form.getByLabel("Note").fill("Checked on page one");
    await snap("pdf-log");
    await form.getByRole("button", { name: "Save quote" }).click();
    await visible(page.getByRole("img", { name: /Saved picture of PDF page/ }));
    await snap("pdf-saved");
    await page.reload();
    await open(page, app, "pdf", desktop);
    await visible(
      page
        .getByRole("region", { name: "Saved PDF quotes" })
        .getByText("The record includes the first finding."),
    );
    const detail = await openLibraryItem(page, /The record includes/);
    await visible(detail.getByText("Checked on page one"));
    await snap("pdf-library");
    await detail.getByRole("button", { name: "Open source" }).click();
    await sheet.waitFor(WAIT);
    await page
      .getByRole("region", { name: "Saved PDF quotes" })
      .getByRole("button", { name: /The record includes/ })
      .click();
    const picture = page.getByRole("img", {
      name: /Saved picture of PDF page/,
    });
    await visible(picture);
    assert.ok(
      await picture.evaluate((image) => image.naturalWidth > 0),
      "the saved page picture did not decode",
    );
    await snap("pdf-from-library");
  },
  image: async ({ page, app, desktop, snap }) => {
    await open(page, app, "image", desktop);
    await visible(page.locator(".stills-panel img, section img"));
    await page.getByRole("button", { name: "Edit metadata" }).click();
    await page.getByLabel("Credit", { exact: true }).last().fill("City survey");
    await page.getByRole("button", { name: "Save metadata" }).click();
    await visible(page.getByRole("button", { name: "Edit metadata" }));
    await page.getByRole("button", { name: "Crop this still" }).click();
    await page.locator(".stills-crop-surface").waitFor(WAIT);
    for (const [name, value] of [
      ["Width", "0.5"],
      ["Height", "0.5"],
    ])
      await page
        .getByRole("spinbutton", { name: new RegExp(name, "i") })
        .last()
        .fill(value);
    await page.locator(".stills-crop-surface").scrollIntoViewIfNeeded();
    await snap("image-crop");
    await page.getByRole("button", { name: "Save cropped still" }).click();
    await visible(page.getByText(/Still saved/));
    await saveCitation(page, "City Survey Office");
    await page.reload();
    await open(page, app, "image", desktop);
    await visible(page.getByText("2 saved"));
    await visible(page.locator("summary", { hasText: "City Survey Office" }));
    await visible(page.getByText("City survey"));
    const detail = await openLibraryItem(page, /Thermal map/);
    await visible(detail.getByRole("img"));
    await snap("image-library");
  },
  typed: async ({ page, app, desktop, snap }) => {
    await open(page, app, "typed", desktop);
    const type = page.getByRole("button", { name: "Type a quote" });
    await type.click();
    const panel = page.getByRole("dialog", { name: "Type a quote" });
    await panel.waitFor(WAIT);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.ok(
      await type.evaluate((node) => node === document.activeElement),
      "focus did not return to Type a quote",
    );
    const places = ["Page", "Section", "Paragraph", "Other"];
    for (const [index, place] of places.entries()) {
      await type.click();
      await panel.locator('[data-f="tq-text"]').fill(`Typed line ${place}`);
      await panel.getByLabel("Location type").selectOption({ label: place });
      await panel.getByLabel("Location", { exact: true }).fill(`${index + 12}`);
      if (!index) await snap("typed-quote");
      await panel.getByRole("button", { name: "Save", exact: true }).click();
      await panel.waitFor({ state: "hidden" });
      await visible(page.getByText(`Typed line ${place}`));
    }
    const card = page.locator("[data-lq]").filter({ hasText: "line Page" });
    await card.getByRole("button", { name: "Add quoted person" }).click();
    await page.getByLabel("Speaker name").fill("Ana Whitcomb");
    await snap("typed-person");
    await page.getByRole("button", { name: "Save changes" }).click();
    await visible(card.getByText("— Ana Whitcomb"));
    await saveCitation(page, "Second Edition Press");
    await page.reload();
    await open(page, app, "typed", desktop);
    for (const place of places)
      await visible(page.getByText(`Typed line ${place}`));
    await visible(card.getByText("— Ana Whitcomb"));
    await visible(card.getByText(/^p\. 12 · You/));
    await visible(page.locator("summary", { hasText: "Second Edition Press" }));
    await card.scrollIntoViewIfNeeded();
    await snap("typed-source");
    await card.getByRole("button", { name: "View in Library" }).click();
    const detail = page.locator('section[aria-label="Library item detail"]');
    await visible(detail.getByText("Typed line Page"));
    await visible(detail.getByText("p. 12", { exact: true }));
    await snap("typed-library");
  },
  failed: async ({ page, app, desktop, snap }) => {
    await open(page, app, "failed", desktop);
    const tip = page.getByRole("tooltip");
    await page.getByRole("button", { name: "Try reading it again" }).hover();
    await visible(tip);
    await snap("failed-tip");
    await page.getByRole("button", { name: /Why this/i }).click();
    await page.locator('[data-f="whytext"]').fill("The vote behind the cut");
    await page.locator('[data-f="whysave"]').click();
    await visible(page.locator('[data-f="whyedit"]'));
    await snap("failed-why");
    await page.keyboard.press("Escape");
    await page.locator('[data-f="whypop"]').waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Type a quote instead" }).click();
    await page
      .getByLabel("Quote text")
      .fill("The contract was cut by a third.");
    await snap("failed-typing");
    await page.getByRole("button", { name: /^(Save|Save quote)$/ }).click();
    await visible(page.getByText("The contract was cut by a third."));
    await page.reload();
    await open(page, app, "failed", desktop);
    await visible(page.getByText("The vote behind the cut"));
    await visible(page.getByText("The contract was cut by a third."));
    const detail = await openLibraryItem(page, /The contract was cut/);
    await visible(detail.getByText("The contract was cut by a third."));
    await snap("failed-library");
  },
  article: async ({ page, app, desktop, snap }) => {
    await open(page, app, "article", desktop);
    const search = page.getByPlaceholder("Search this page");
    await search.fill("council");
    await snap("article-search");
    await search.press("Escape");
    assert.equal(await search.inputValue(), "", "Escape clears the search");
    const images = page.locator('[data-f="showimgs"]');
    await images.click({ force: true });
    assert.equal(await images.isChecked(), false, "Show images stays off");
    const text = page.locator('[data-text="1"]');
    await text.focus();
    for (let n = 0; n < 4; n++) await page.keyboard.press("Shift+ArrowRight");
    await visible(page.getByRole("button", { name: "Log quote" }));
    await page.keyboard.press("Escape");
    await absent(page.getByRole("button", { name: "Log quote" }));
    await text.focus();
    for (let n = 0; n < 4; n++) await page.keyboard.press("Shift+ArrowRight");
    const quote = await page
      .locator(".research-quote-form blockquote")
      .innerText();
    await page.getByLabel("Speaker", { exact: true }).fill("Priya Natarajan");
    await snap("article-log");
    await page.getByRole("button", { name: "Log quote" }).click();
    const rail = page.locator('[data-f="list"]');
    await visible(rail.getByRole("button", { name: quote }));
    await page.getByRole("button", { name: "Details & citation" }).click();
    await page.getByLabel("Publisher").fill("Heat Island Press");
    await page.getByRole("button", { name: "Save citation" }).click();
    await visible(page.getByText("Citation saved."));
    await snap("article-details");
    await page.getByRole("button", { name: "Text", exact: true }).click();
    const comments = page.getByRole("button", { name: /comment/i }).first();
    await comments.click();
    const thread = page.getByRole("dialog", { name: "Source comments" });
    await thread.getByLabel("Reply").fill("Check the 2021 planting date.");
    await thread.getByRole("button", { name: "Post reply" }).click();
    await visible(thread.getByText("Check the 2021 planting date."));
    await snap("article-comments");
    await page.keyboard.press("Escape");
    await thread.waitFor({ state: "detached" });
    assert.ok(
      await comments.evaluate((node) => node === document.activeElement),
      "focus did not return to Comments",
    );
    await page.reload();
    await open(page, app, "article", desktop);
    await visible(rail.getByRole("button", { name: quote }));
    await page.getByRole("button", { name: "Details & citation" }).click();
    assert.equal(
      await page.getByLabel("Publisher").inputValue(),
      "Heat Island Press",
    );
    await page.getByRole("button", { name: "Text", exact: true }).click();
    await page.getByRole("button", { name: /^Comments · 1/ }).click();
    await visible(thread.getByText("Check the 2021 planting date."));
    await page.keyboard.press("Escape");
    await thread.waitFor({ state: "detached" });
    const detail = await openLibraryItem(page, quote);
    await visible(detail.getByText(/Priya Natarajan/));
    await snap("article-library");
  },
  page: async ({ page, app, desktop, snap }) => {
    page.on("dialog", (dialog) => void dialog.accept("Side column"));
    const picture = async () => {
      await open(page, app, "article", desktop);
      await page.getByRole("button", { name: "Page picture" }).click();
      await page.getByRole("img", { name: "Saved page picture" }).waitFor(WAIT);
    };
    await picture();
    await page.getByRole("button", { name: "100%" }).click();
    await snap("page-100");
    await page.getByRole("button", { name: "Fit", exact: true }).click();
    const group = page.getByRole("button", { name: /^Revenue figures,/ });
    await group.click();
    await page.locator('[data-f="spot"]').click();
    await page.locator("svg mask").waitFor({ state: "attached" });
    await snap("page-spotlight");
    await page.keyboard.press("Escape");
    await absent(page.locator("svg mask"));
    await page.getByRole("button", { name: "Draw box" }).hover();
    await snap("page-tools-off");
    await page
      .getByRole("button", { name: "Rename group Revenue figures" })
      .click();
    await page.locator('[data-f="renameinput"]').fill("July revenue");
    await page.keyboard.press("Enter");
    const saved = (revision) =>
      visible(page.getByText(`all changes saved · revision ${revision}`));
    await saved(6);
    await page
      .getByLabel(/^Move region to another group: Drawn box/)
      .selectOption("__new");
    await saved(7);
    await visible(page.getByRole("button", { name: /^Side column,/ }));
    await page
      .getByRole("button", { name: /^Remove region: Text region 2/ })
      .click();
    await saved(8);
    await page.getByRole("button", { name: /^Top comment,/ }).click();
    await page
      .getByRole("button", { name: "Remove group Top comment" })
      .click();
    await saved(9);
    await snap("page-edited");
    await page.reload();
    await picture();
    await saved(9);
    await visible(
      page.getByRole("button", { name: /^July revenue, 1 region/ }),
    );
    await visible(page.getByRole("button", { name: /^Side column, 1 region/ }));
    await absent(page.getByRole("button", { name: /^Top comment,/ }));
    await page.reload();
    await openSources(page, app, desktop);
    await pageFromLibrary({ page, snap }, "page");
  },
};

/** The saved Page's row, count and detail in Library, then its picture (#808). */
async function pageFromLibrary({ page, snap }, name) {
  const detail = await openLibraryItem(page, /July revenue/);
  const library = page.getByRole("region", { name: "Research library" });
  await visible(
    detail.getByText("2 highlight groups: July revenue, Side column", {
      exact: false,
    }),
  );
  await visible(detail.getByText(/^Revision 9 · saved /));
  const [, total] = (
    await library.getByText(/^All \d+ items$/).innerText()
  ).match(/(\d+)/);
  await visible(
    page.locator('[data-restab="library"]').getByText(total, { exact: true }),
  );
  await snap(`${name}-library`);
  await library.getByRole("combobox", { name: "Kind" }).selectOption("page");
  await visible(library.getByText(`Showing 1 of ${total} items`));
  await snap(`${name}-library-kind`);
  await library.locator('[role="option"][data-row]').first().click();
  await detail
    .getByRole("button", { name: "Open source in Page picture" })
    .click();
  await page.getByRole("img", { name: "Saved page picture" }).waitFor(WAIT);
  // A Viewer's copy has no save status, which is what names the revision.
  if (name === "page") await visible(page.getByText(/· revision 9/));
  await visible(page.getByRole("button", { name: /^July revenue, 1 region/ }));
  await visible(page.getByRole("button", { name: /^Side column, 1 region/ }));
  await snap(`${name}-from-library`);
}

// What a Viewer must find after the Producer saved it: on the source after a
// reload, and by opening the saved item from Library. [row in Library, on the
// source, in Library's detail]
const READS = {
  audio: [/Cooling centre hours/, "Cooling centre hours", "Canopy"],
  pdf: [
    /The record includes/,
    "The record includes the first finding.",
    "Checked on page one",
  ],
  image: [/Thermal map/, "City Survey Office", "City survey"],
  typed: [/Typed line Page/, "Second Edition Press", "p. 12"],
  failed: [
    /The contract was cut/,
    "The contract was cut by a third.",
    "The contract was cut by a third.",
  ],
  article: [/Priya Natarajan/, "Priya Natarajan", "Priya Natarajan"],
};
async function viewerReads(kind, { page, app, desktop, snap }) {
  if (kind === "page") {
    await openSources(page, app, desktop);
    return pageFromLibrary({ page, snap }, "page-viewer");
  }
  const [row, onSource, inDetail] = READS[kind];
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await open(page, app, kind, desktop);
  await visible(workspace.getByText(onSource));
  await page.reload();
  await open(page, app, kind, desktop);
  await visible(workspace.getByText(onSource));
  const detail = await openLibraryItem(page, row);
  await visible(detail.getByText(inDetail));
  await detail.getByRole("button", { name: "Open source" }).click();
  await READY[kind](page).waitFor(WAIT);
  await visible(workspace.getByText(onSource));
  await snap(`${kind}-viewer-from-library`);
}

await mkdir(out, { recursive: true });
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
const dirty = execFileSync("git", ["status", "--porcelain"], {
  encoding: "utf8",
}).trim();
const browser = await launch();
const jobs = [];
const job = (name, run) => {
  if (name.includes(only)) jobs.push({ name, run });
};

const addPdf = async (app) => {
  const { context, page } = await openAppPage(browser, app);
  await addPdfSource(page, app);
  await context.close();
};

// Reading only, so these share one host.
const shared = await startOtherSources(browser, "grouped");
await addPdf(shared);
const roles = [
  ["web-producer", {}],
  ["web-viewer", { viewer: true }],
  ["desktop-producer", { desktop: true }],
  ["desktop-viewer", { desktop: true, viewer: true }],
];
for (const [who, options] of roles)
  for (const kind of Object.keys(TITLES))
    job(`look/${who}/${kind}`, async () => {
      const { context, page } = await openAppPage(browser, shared, options);
      try {
        await open(page, shared, kind, options.desktop);
        const looks = options.desktop || options.viewer;
        if (options.viewer)
          for (const name of [
            /^(Save|Log|Type a quote|Add quoted|Edit)/,
            /^(Crop this|New quote|Set in|Set out)/,
          ]) {
            const enabled = page
              .getByRole("region", { name: "Source workspace" })
              .getByRole("button", { name, disabled: false });
            assert.deepEqual(await enabled.allInnerTexts(), []);
          }
        for (const [profile, size] of Object.entries(profiles)) {
          if (looks && !["1280x800", "narrow"].includes(profile)) continue;
          await page.setViewportSize(size);
          await page.evaluate((large) => {
            document.documentElement.style.zoom = large ? "1.25" : "";
            scrollTo(0, 0);
          }, size.largeText);
          await settle(page);
          await page.screenshot({
            path: `${out}/${kind}-${who}-${profile}.png`,
          });
          const wide = await page.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          );
          assert.ok(wide <= 2, `${profile}: page ${wide}px wider than window`);
        }
      } finally {
        await page.screenshot({ path: `${out}/${kind}-${who}-end.png` });
        await context.close();
      }
    });
// Each walkthrough saves, so it gets its own host.
for (const [who, options] of [roles[0], roles[2]])
  for (const [kind, walk] of Object.entries(walkthroughs))
    job(`save/${who}/${kind}`, async () => {
      const app = await startOtherSources(browser, "grouped");
      try {
        const { page } = await openAppPage(browser, app, options);
        page.setDefaultTimeout(15_000);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const snap = async (name) => {
          await settle(page);
          await page.screenshot({ path: `${out}/${who}-${name}.png` });
        };
        try {
          await walk({ page, app, snap, ...options });
        } catch (error) {
          await page.screenshot({ path: `${out}/${who}-${kind}-FAILED.png` });
          throw error;
        }
        if (READS[kind] || kind === "page") {
          const { page: reader } = await openAppPage(browser, app, {
            ...options,
            viewer: true,
          });
          reader.setDefaultTimeout(15_000);
          reader.on("pageerror", (error) => errors.push(error.message));
          await viewerReads(kind, {
            page: reader,
            app,
            ...options,
            snap: async (name) => {
              await settle(reader);
              await reader.screenshot({ path: `${out}/${who}-${name}.png` });
            },
          }).catch(async (error) => {
            await reader.screenshot({
              path: `${out}/${who}-${kind}-viewer-FAILED.png`,
            });
            throw new Error(`as Viewer: ${error}`);
          });
        }
        assert.deepEqual(errors, []);
      } finally {
        await app.stop();
      }
    });

await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let next = jobs.shift(); next; next = jobs.shift()) {
      const { name, run } = next;
      try {
        await run();
        records.push({ name, result: "PASS" });
      } catch (error) {
        records.push({ name, result: "FAIL", error: String(error) });
      }
    }
  }),
);
await shared.stop();
await browser.close();
records.sort((a, b) => a.name.localeCompare(b.name));
await writeFile(
  `${out}/report.json`,
  `${JSON.stringify({ sha: sha.trim(), uncommitted: dirty, records }, null, 2)}\n`,
);
for (const { name, result, error } of records)
  console.log(result, name, error ? error.slice(0, 700) : "");
if (records.some(({ result }) => result === "FAIL")) process.exitCode = 1;
