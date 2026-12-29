// Recheck of every source screen that is not a video (#795), in the running
// app on synthetic records. Run after `npm run build:web`:
//   node --import tsx scripts/capture-other-sources.mjs [--remainder | --documents] [name filter]
// The default run is the Producer, saving, with a Viewer reading it back.
// --remainder and --documents add every role at all five sizes: the first for
// image, typed and unreadable sources, the second for web pages, saved Pages,
// audio and PDFs.
// It takes full-window pictures at each size for a person to look at, and
// walks through saving, reloading and opening the saved item from Library.
// Pictures and report.json go to out/other-sources. A pass here is not visual
// acceptance.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { addPdfSource, pdfBytes, PDF_TITLE } from "./composition-openers.mjs";
import {
  api,
  launch,
  openAppPage,
  openSources,
  startOtherSources,
  WAIT,
} from "./other-sources-app.mjs";
import { movedCropEdge } from "./capture-crop-edges.mjs";
import { profiles } from "./research-composition.mjs";

const out = "out/other-sources";
const remainder = process.argv.includes("--remainder");
const documents = process.argv.includes("--documents");
const everyRole = remainder || documents;
const only = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "";
const TYPED_ARTICLE = "Cooling the corridor: notes from a field season";
const FIRST_QUOTE = {
  typed: "A street tree is the cheapest air conditioner",
  "typed-article": "Shade fell earlier on the west side of the street.",
};
const REMAINDER_KINDS = ["image", "typed", "typed-article", "failed"];
const DOCUMENT_KINDS = ["article", "page", "audio", "audio-words", "pdf"];
const DOCUMENT_SAVES = ["article", "page", "audio", "pdf"];
const TITLES = {
  article: /^The block where the shade came back/,
  failed: /^Council trims the street-tree watering/,
  audio: /^Interview, Dr\. Lena Ortiz/,
  image: /^Thermal map, Fairmount block/,
  typed: /^Shade: A Civic History/,
  "typed-article": TYPED_ARTICLE,
  pdf: PDF_TITLE,
  page: /^The block where the shade came back/,
  "audio-words": /^Interview, Dr\. Lena Ortiz/,
};
const READY = {
  article: (page) => page.locator('[data-text="1"]'),
  failed: (page) => page.locator('[data-f="other-pill"]'),
  audio: (page) => page.getByRole("button", { name: "Play selection" }),
  image: (page) => page.getByRole("button", { name: /^Thermal map/ }).first(),
  typed: (page) => page.locator('[data-f="other-logged"]'),
  "typed-article": (page) => page.locator('[data-f="other-logged"]'),
  pdf: (page) => page.getByRole("group", { name: "PDF page 1" }),
  page: (page) => page.getByRole("img", { name: "Saved page picture" }),
  "audio-words": (page) => page.locator(".transcript-row").first(),
};
// The Mac app writes these words, and it does not run here, so the answer to
// the read is replaced. Everything else on the screen is the real app.
const AUDIO_WORDS = {
  transcript: {
    audioSha256: "a".repeat(64),
    language: "en",
    model: "fixture",
    segments: [
      "The canopy was the first thing people noticed that summer.",
      "By July the bus shelter was twelve degrees cooler than the street.",
      "We asked the council to measure it, and they did.",
      "Nobody on the block needed the number to believe it.",
    ].map((text, index) => ({
      startMs: 2000 + index * 6000,
      endMs: 7000 + index * 6000,
      text,
    })),
  },
};
const SAVED_PDF_PICTURE = (page) =>
  page.getByRole("img", { name: /Saved picture of PDF page/ });
const records = [];
const IMAGE_CREDIT = "City survey";
const CROP_TITLE = "Thermal map, Fairmount block, July.png crop";
const IMAGE_CROP = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
const FULL_IMAGE = { x: 0, y: 0, width: 1, height: 1 };

async function open(page, app, kind, desktop) {
  if (kind === "audio-words")
    await page.route(/\/audio\/[^/]+\/transcript$/u, (route) =>
      route.fulfill({ json: AUDIO_WORDS }),
    );
  await openSources(page, app, desktop);
  await page.getByRole("button", { name: TITLES[kind] }).first().click();
  await page.getByRole("region", { name: "Source workspace" }).waitFor(WAIT);
  if (kind === "page")
    await page.getByRole("button", { name: "Page picture" }).click();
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

/** Save a field through the one-line citation (#805). */
async function saveCitation(page, value, field = "Publisher") {
  const line = page.locator("summary").filter({ hasText: "Citation" });
  await line.click();
  await page.getByLabel(field, { exact: true }).fill(value);
  await page.getByRole("button", { name: "Save citation" }).click();
  await visible(page.getByText("Citation saved."));
}

const visible = (locator) => locator.first().waitFor(WAIT);
const absent = async (locator) => assert.equal(await locator.count(), 0);

async function tabTo(page, target) {
  const focused = target.and(page.locator(":focus"));
  for (let tabs = 0; tabs < 80 && !(await focused.count()); tabs++) {
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

/** Replace a field's text with keys alone. */
async function typeInto(page, field, value) {
  await tabTo(page, field);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(value);
}

async function copied(page, app, press) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: app.origin,
  });
  await press();
  return () => page.evaluate(() => navigator.clipboard.readText());
}

async function openCropWithKeyboard(page) {
  const crop = page.getByRole("button", { name: "Crop this still" });
  await expect(crop).toBeEnabled();
  await tabTo(page, crop);
  await page.keyboard.press("Enter");
  await page.locator(".stills-crop-surface").waitFor(WAIT);
  return crop;
}

async function imagePixelDigest(image, region) {
  return image.evaluate(async (element, { x, y, width, height }) => {
    await element.decode();
    const canvas = document.createElement("canvas");
    canvas.width = element.naturalWidth;
    canvas.height = element.naturalHeight;
    const context = canvas.getContext("2d");
    context.drawImage(element, 0, 0);
    const { data } = context.getImageData(
      x * canvas.width,
      y * canvas.height,
      width * canvas.width,
      height * canvas.height,
    );
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest));
  }, region);
}

async function addTypedArticle(app) {
  const { context } = await openAppPage(browser, app);
  try {
    const request = await api(context, app);
    const project = `/projects/${app.sampleProject}`;
    const { id } = await request("POST", `${project}/sources`, {
      kind: "offline",
      bibliography: { title: { value: TYPED_ARTICLE, state: "confirmed" } },
      details: { subtype: "print_article" },
    });
    await request("POST", `${project}/items`, {
      kind: "quote",
      sourceId: id,
      idempotencyKey: randomUUID(),
      content: { text: FIRST_QUOTE["typed-article"], location: "p. 3" },
    });
  } finally {
    await context.close();
  }
}

/** Check the visual handles separately from the keyboard coordinate fields. */
async function checkCropHandles(page, snap, jobName) {
  const editor = page.locator(".stills-crop-editor");
  const handles = editor.locator("[data-crop-corner]");
  await expect(handles).toHaveCount(4);
  const field = (name) => editor.getByRole("spinbutton", { name, exact: true });
  const left = field("Left (x)");
  const edges = async () => {
    const [x, y, width, height] = await Promise.all(
      [left, field("Top (y)"), field("Width"), field("Height")].map(
        async (control) => Number(await control.inputValue()),
      ),
    );
    return { left: x, top: y, right: x + width, bottom: y + height };
  };
  const reached = new Set();
  const resized = new Set();
  for (let tabs = 0; tabs < 80; tabs++) {
    await page.keyboard.press("Tab");
    const focus = page.locator(":focus");
    if (await left.and(focus).count()) break;
    const current = handles.and(focus);
    if (!(await current.count())) continue;
    const corner = await current.getAttribute("data-crop-corner");
    reached.add(corner);
    const west = corner.endsWith("w");
    const north = corner.startsWith("n");
    const before = await edges();
    await page.keyboard.press(west ? "ArrowRight" : "ArrowLeft");
    const horizontal = await edges();
    await page.keyboard.press(north ? "ArrowDown" : "ArrowUp");
    const vertical = await edges();
    if (
      movedCropEdge(before, horizontal, west ? "left" : "right") &&
      movedCropEdge(horizontal, vertical, north ? "top" : "bottom")
    )
      resized.add(corner);
  }
  await expect(left).toBeFocused();
  await snap("image-crop-handles");
  const passed = resized.size === 4;
  records.push({
    name: `${jobName}/handles`,
    result: passed ? "PASS" : "FAIL",
    owner: passed ? undefined : "#267",
    error: `Tab reached ${reached.size} of 4 handles, and arrow keys moved the correct edges on both axes for ${resized.size} of 4`,
  });
}

/** Each step throws on the first thing that is not as expected. */
const walkthroughs = {
  audio: async ({ page, app, desktop, snap }) => {
    await open(page, app, "audio", desktop);
    const form = page.locator("form.audio-form");
    await page.getByRole("button", { name: "Play selection" }).waitFor(WAIT);
    await absent(form.getByLabel("Selection role"));
    // From here to the saved clip, keys only.
    const field = (name) => form.getByLabel(name, { exact: true });
    await typeInto(page, field("In"), "0:02");
    await typeInto(page, field("Out"), "0:05.6");
    await typeInto(page, field("Name"), "Cooling centre hours");
    await typeInto(page, field("Topics"), "Canopy");
    await tabTo(page, page.getByRole("button", { name: "Fit selection" }));
    await page.keyboard.press("Enter");
    await tabTo(page, page.getByRole("slider", { name: "Out handle" }));
    await page.keyboard.press("ArrowLeft");
    await expect(field("Out")).toHaveValue("0:05.5");
    await tabTo(page, page.getByRole("button", { name: "Play selection" }));
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => document.querySelector("audio")?.currentTime >= 2,
      undefined,
      { timeout: 10_000 },
    );
    await snap("audio-draft");
    await page.waitForFunction(
      () => document.querySelector("audio")?.paused,
      undefined,
      { timeout: 10_000 },
    );
    const stopped = await page.evaluate(
      () => document.querySelector("audio").currentTime,
    );
    assert.ok(Math.abs(stopped - 5.5) < 0.05, `stopped at ${stopped} s`);
    // C logs from anywhere that is not a field.
    await page.keyboard.press("c");
    const saved = page.getByRole("region", { name: "Saved audio selections" });
    await visible(saved.getByRole("button", { name: "Cooling centre hours" }));
    await page.reload();
    await open(page, app, "audio", desktop);
    await visible(saved.getByRole("button", { name: "Cooling centre hours" }));
    await visible(saved.getByText(/0:02.*0:05\.5/));
    const detail = await openLibraryItem(page, /Cooling centre hours/);
    await visible(detail.getByText("Canopy"));
    await snap("audio-library");
    await detail.getByRole("button", { name: "Open source" }).click();
    await expect(field("In")).toHaveValue("0:02.0");
    await expect(field("Out")).toHaveValue("0:05.5");
  },
  pdf: async ({ page, app, desktop, snap }) => {
    await openSources(page, app, desktop);
    await page.getByRole("button", { name: "+ Add source" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    await dialog.getByRole("tab", { name: "PDF", exact: true }).click();
    await page.getByLabel("PDF file").setInputFiles({
      name: PDF_TITLE,
      mimeType: "application/pdf",
      buffer: pdfBytes,
    });
    await snap("pdf-add");
    await dialog
      .getByRole("button", { name: "Add source", exact: true })
      .click();
    await READY.pdf(page).waitFor(WAIT);
    await snap("pdf-added");
    await page.reload();
    await open(page, app, "pdf", desktop);
    const sheet = page.getByRole("group", { name: "PDF page 1" });
    const line = sheet.getByText("The record includes the first finding.");
    const zoom = page.getByRole("combobox", { name: "Zoom", exact: true });
    const drawn = (number) =>
      page.locator(
        `.pdf-page[data-pdf-page="${number}"][data-pdf-ready="true"]`,
      );
    const number = page.getByRole("textbox", { name: /^PDF page number/ });
    // Named here, so a zoom that goes missing fails.
    for (const value of ["0.75", "1", "1.25", "2", "fit", "1.5"]) {
      await zoom.selectOption(value);
      await sheet.waitFor(WAIT);
      await drawn(1).waitFor(WAIT);
      await visible(line);
    }
    // Still at 150%: the next page has to be drawn, not only counted.
    await page.getByRole("button", { name: "Next page" }).click();
    await expect(number).toHaveValue("2");
    await page.getByRole("group", { name: "PDF page 2" }).waitFor(WAIT);
    await drawn(2).waitFor(WAIT);
    const second = drawn(2).getByText("Rotated finding.");
    await second.scrollIntoViewIfNeeded();
    await expect(second).toBeInViewport();
    await snap("pdf-page-2");
    await page.getByRole("button", { name: "Previous page" }).click();
    await expect(number).toHaveValue("1");
    await drawn(1).waitFor(WAIT);
    await visible(line);
    await zoom.selectOption("fit");
    const find = page.getByRole("textbox", { name: "Find in this PDF" });
    await find.fill("rotated");
    await visible(page.getByText("1 of 1", { exact: true }));
    await expect(number).toHaveValue("2");
    await snap("pdf-find");
    await find.fill("");
    // From here to the saved quote, keys only.
    await typeInto(page, number, "1");
    await page.keyboard.press("Enter");
    await expect(number).toHaveValue("1");
    await visible(line);
    await tabTo(page, page.getByLabel("PDF page reader"));
    const form = page.getByRole("form", { name: "Log PDF quote" });
    const chosen = form.locator("blockquote");
    const wanted = "The record includes the first finding.";
    await drawn(1).waitFor(WAIT);
    // Every press must add one word, and the last one the full stop.
    const steps = wanted.slice(0, -1).split(" ");
    for (let words = 1; words <= steps.length; words++) {
      await page.keyboard.press("Shift+ArrowRight");
      await expect(chosen).toHaveText(steps.slice(0, words).join(" "));
    }
    await page.keyboard.press("Shift+ArrowRight");
    await expect(chosen).toContainText(wanted);
    await tabTo(page, page.getByRole("button", { name: "Copy with citation" }));
    const clipboard = await copied(page, app, () =>
      page.keyboard.press("Enter"),
    );
    await expect.poll(clipboard).toContain(wanted);
    await expect.poll(clipboard).toMatch(/Northfield heat report.*p\. 1/s);
    await tabTo(page, page.getByRole("button", { name: "Add topics or note" }));
    await page.keyboard.press("Enter");
    await typeInto(page, form.getByLabel("Note"), "Checked on page one");
    await snap("pdf-log");
    await tabTo(page, form.getByRole("button", { name: "Log quote · Q" }));
    await page.keyboard.press("Enter");
    await visible(SAVED_PDF_PICTURE(page));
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
    // It opens on the saved picture, with the words marked.
    const picture = SAVED_PDF_PICTURE(page);
    await visible(picture);
    assert.ok(
      await picture.evaluate((image) => image.naturalWidth > 0),
      "the saved page picture did not decode",
    );
    await snap("pdf-from-library");
    await page.getByRole("button", { name: "Back to PDF" }).click();
    await sheet.waitFor(WAIT);
    await tabTo(page, page.getByRole("button", { name: "Box a still" }));
    await page.keyboard.press("Enter");
    const drawing = page.getByRole("group", { name: "Draw a PDF still box" });
    await expect(drawing).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawing).toHaveCount(0);
    await tabTo(page, page.getByRole("button", { name: "Box a still" }));
    await page.keyboard.press("Enter");
    await expect(drawing).toBeFocused();
    for (const key of ["Enter", "ArrowRight", "Shift+ArrowDown"])
      await page.keyboard.press(key);
    await typeInto(
      page,
      page.getByLabel("Caption", { exact: true }),
      "First finding, boxed",
    );
    await snap("pdf-box");
    await tabTo(page, page.getByRole("button", { name: "Save still" }));
    await page.keyboard.press("Enter");
    await visible(page.getByText("Still saved."));
    await page.reload();
    await openSources(page, app, desktop);
    const still = await openLibraryItem(page, /First finding, boxed/);
    await expect
      .poll(() =>
        still
          .getByRole("img")
          .first()
          .evaluate((image) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
    await snap("pdf-box-library");
  },
  image: async ({ page, app, desktop, snap, jobName }) => {
    await open(page, app, "image", desktop);
    await visible(page.locator(".stills-panel img, section img"));
    await page.getByRole("button", { name: "Edit metadata" }).click();
    await page
      .locator(".stills-edit-form")
      .getByLabel("Credit", { exact: true })
      .fill(IMAGE_CREDIT);
    await page.getByRole("button", { name: "Save metadata" }).click();
    await visible(page.getByRole("button", { name: "Edit metadata" }));
    await openCropWithKeyboard(page);
    if (remainder) await checkCropHandles(page, snap, jobName);
    const editor = page.locator(".stills-crop-editor");
    const expectedPixels = await imagePixelDigest(
      editor.getByRole("img"),
      IMAGE_CROP,
    );
    for (const [name, value] of [
      ["Left (x)", IMAGE_CROP.x],
      ["Top (y)", IMAGE_CROP.y],
      ["Width", IMAGE_CROP.width],
      ["Height", IMAGE_CROP.height],
    ]) {
      const field = page.getByRole("spinbutton", { name, exact: true });
      await tabTo(page, field);
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(String(value));
      await expect(field).toHaveValue(String(value));
    }
    await snap("image-crop");
    const save = page.getByRole("button", { name: "Save cropped still" });
    await tabTo(page, save);
    await page.keyboard.press("Enter");
    await visible(page.getByText(/Still saved/));
    await saveCitation(page, "City Survey Office");
    await page.reload();
    await open(page, app, "image", desktop);
    await visible(page.getByText("2 saved"));
    await visible(page.locator("summary", { hasText: "City Survey Office" }));
    const credit = page
      .locator(".stills-metadata div")
      .filter({ has: page.getByText("Credit", { exact: true }) })
      .locator("dd");
    await expect(credit).toHaveText(IMAGE_CREDIT);
    const detail = await openLibraryItem(page, CROP_TITLE);
    const image = detail.getByRole("img", { name: CROP_TITLE, exact: true });
    await expect(image).toHaveJSProperty("naturalWidth", 600);
    await expect(image).toHaveJSProperty("naturalHeight", 400);
    assert.deepEqual(
      await imagePixelDigest(image, FULL_IMAGE),
      expectedPixels,
      "Library crop pixels differ from the selected region of the original still",
    );
    const itemId = await page
      .getByRole("region", { name: "Research library" })
      .getByRole("option", { selected: true, includeHidden: true })
      .and(page.locator("[data-row]"))
      .getAttribute("data-row");
    assert.ok(itemId, "the Library crop row has no item ID");
    const request = await api(page.context(), app);
    const manifest = await request(
      "GET",
      `/projects/${app.sampleProject}/stills/${itemId}/assets`,
    );
    assert.equal(manifest.provenance.kind, "still_crop");
    assert.deepEqual(manifest.provenance.crop, IMAGE_CROP);
    await snap("image-library");
    await detail.getByRole("button", { name: "Open source" }).click();
    await expect(
      page
        .getByRole("region", { name: "Stills", exact: true })
        .getByRole("img", { name: CROP_TITLE, exact: true }),
    ).toHaveJSProperty("naturalWidth", 600);

    if (remainder) return;
    const crop = await openCropWithKeyboard(page);
    const width = page.getByRole("spinbutton", { name: "Width", exact: true });
    await tabTo(page, width);
    await page.keyboard.press("ArrowDown");
    await expect(width).toHaveValue("0.99");
    await page.keyboard.press("Escape");
    await snap("image-crop-escape");
    const closed = !(await editor.isVisible());
    const focusReturned =
      (await crop.and(page.locator(":focus")).count()) === 1;
    records.push({
      name: `${jobName}/escape`,
      result: closed && focusReturned ? "PASS" : "FAIL",
      error:
        closed && focusReturned
          ? undefined
          : `Escape closed crop: ${closed}; focus returned to Crop this still: ${focusReturned}`,
    });
  },
  typed: async ({ page, app, desktop, snap, kind = "typed" }) => {
    await open(page, app, kind, desktop);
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
    const places = [
      ["Page", "12", "p. 12"],
      ["Section", "13", "Section: 13"],
      ["Paragraph", "14", "Paragraph: 14"],
      ["Other", "15", "Other: 15"],
    ];
    for (const [place, value] of places) {
      await type.click();
      await panel.locator('[data-f="tq-text"]').fill(`Typed line ${place}`);
      await panel.getByLabel("Location type").selectOption({ label: place });
      await panel.getByLabel("Location", { exact: true }).fill(value);
      if (place === "Page") await snap("typed-quote");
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
    const [citation, field] =
      kind === "typed-article"
        ? ["Fairmount Field Journal", "Publication"]
        : ["Second Edition Press", "Publisher"];
    await saveCitation(page, citation, field);
    await page.reload();
    await open(page, app, kind, desktop);
    for (const [place, , location] of places) {
      const quote = page.locator("[data-lq]").filter({
        has: page.getByText(`Typed line ${place}`, { exact: true }),
      });
      await expect(quote.locator(":scope > span").first()).toHaveText(
        new RegExp(`^${location.replaceAll(".", "\\.")} · You`),
      );
    }
    await visible(card.getByText("— Ana Whitcomb"));
    await visible(page.locator("summary", { hasText: citation }));
    await card.scrollIntoViewIfNeeded();
    await snap("typed-source");
    await card.getByRole("button", { name: "View in Library" }).click();
    const detail = page.locator('section[aria-label="Library item detail"]');
    await visible(detail.getByText("Typed line Page"));
    await visible(detail.getByText("p. 12", { exact: true }));
    await snap("typed-library");
    if (remainder) {
      await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: app.origin,
        });
      await detail
        .getByRole("button", { name: "Copy quote + citation" })
        .click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toMatch(/^Typed line Page\n.*p\. 12/s);
    }
  },
  failed: async ({ page, app, desktop, snap }) => {
    await open(page, app, "failed", desktop);
    const retry = page.getByRole("button", { name: "Try reading it again" });
    await expect(retry).toBeEnabled();
    await snap("failed-tip");
    const why = page.locator('[data-f="why"]');
    await why.click();
    await page.locator('[data-f="whytext"]').fill("The vote behind the cut");
    await page.locator('[data-f="whysave"]').click();
    await visible(page.locator('[data-f="whyedit"]'));
    await snap("failed-why");
    await page.keyboard.press("Escape");
    await page.locator('[data-f="whypop"]').waitFor({ state: "detached" });
    await expect(why).toBeFocused();
    await page.getByRole("button", { name: "Type a quote instead" }).click();
    await page
      .getByLabel("Quote text")
      .fill("The contract was cut by a third.");
    await snap("failed-typing");
    await page.getByRole("button", { name: /^(Save|Save quote)$/ }).click();
    await visible(page.getByText("The contract was cut by a third."));
    await page.reload();
    await open(page, app, "failed", desktop);
    await expect(why).toContainText("The vote behind the cut");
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
    assert.equal(await images.isChecked(), true, "Show images toggles on");
    await images.click();
    assert.equal(await images.isChecked(), false, "Show images toggles off");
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
    await page.getByLabel("Speaker", { exact: true }).fill("Rosa Delgado");
    await snap("article-log");
    await page.getByRole("button", { name: "Log quote" }).click();
    const rail = page.locator('[data-f="list"]');
    await visible(rail.getByRole("button", { name: quote }));
    const details = page.getByRole("button", { name: "Source details" });
    const panel = page.getByRole("dialog", { name: "Source details" });
    await details.click();
    await panel.getByLabel("Publisher").fill("Heat Island Press");
    await page.getByRole("button", { name: "Save citation" }).click();
    await visible(page.getByText("Citation saved."));
    await snap("article-details");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(details).toBeFocused();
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
    await details.click();
    await expect(panel.getByLabel("Publisher")).toHaveValue(
      "Heat Island Press",
    );
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.getByRole("button", { name: /^Comments · 1/ }).click();
    await visible(thread.getByText("Check the 2021 planting date."));
    await page.keyboard.press("Escape");
    await thread.waitFor({ state: "detached" });
    const detail = await openLibraryItem(page, quote);
    await visible(detail.getByText(/Rosa Delgado/));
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
    // The Viewer's read of revision 9 follows in a default run.
    if (!documents) return;
    const draft = page.locator('[data-f="draft"]');
    const tool = page.locator('[data-f="m-box"]');
    const fields = page.getByRole("group", {
      name: "Drawn box in native pixels",
    });
    const type = async (box) => {
      for (const [name, value] of Object.entries(box))
        await typeInto(
          page,
          fields.getByRole("spinbutton", { name, exact: true }),
          String(value),
        );
    };
    const box = { X: 40, Y: 70, Width: 100, Height: 80 };
    await tabTo(page, tool);
    await page.keyboard.press("Enter");
    await type(box);
    await page.keyboard.press("Escape");
    await expect(draft).toHaveCount(0);
    await expect(tool).toBeFocused();
    await page.keyboard.press("Enter");
    await type(box);
    await page.locator('[data-dest="__new"]').check();
    await page
      .getByRole("textbox", { name: "New group name" })
      .fill("Boxed by hand");
    await snap("page-draw-box");
    await page.locator('[data-f="confirm"]').click();
    await saved(10);
    const drawn = page.getByRole("button", {
      name: /^Boxed by hand, 1 region/,
    });
    await drawn.click();
    await page
      .locator("section, div")
      .filter({ has: drawn })
      .last()
      .locator("xpath=..")
      .locator("[data-edit]")
      .first()
      .click();
    await type({ X: 55, Width: 120 });
    await page.locator('[data-f="confirm"]').click();
    await saved(11);
    await page.reload();
    await picture();
    await saved(11);
    const region = page.locator('[data-page-region][x="55"][width="120"]');
    await expect(region).toHaveCount(1);
    await snap("page-box-saved");
    await page.reload();
    await openSources(page, app, desktop);
    const detail = await openLibraryItem(page, /Boxed by hand/);
    await visible(detail.getByText(/^Revision 11 · saved /));
    await snap("page-box-library");
    await detail
      .getByRole("button", { name: "Open source in Page picture" })
      .click();
    await page.getByRole("img", { name: "Saved page picture" }).waitFor(WAIT);
    await saved(11);
    await expect(region).toHaveCount(1);
    await expect(region).toHaveAttribute("y", "70");
    await expect(region).toHaveAttribute("height", "80");
    await snap("page-box-from-library");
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
  image: [CROP_TITLE, "City Survey Office", "City survey"],
  typed: [/Typed line Page/, "Second Edition Press", "p. 12"],
  failed: [
    /The contract was cut/,
    "The contract was cut by a third.",
    "The contract was cut by a third.",
  ],
  article: [/Rosa Delgado/, "Rosa Delgado", "Rosa Delgado"],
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
  await (kind === "pdf" ? SAVED_PDF_PICTURE : READY[kind])(page).waitFor(WAIT);
  await visible(workspace.getByText(onSource));
  if (kind === "image") {
    await expect(
      workspace.getByRole("img", { name: CROP_TITLE, exact: true }),
    ).toHaveJSProperty("naturalWidth", 600);
    await expect(
      workspace.getByRole("button", { name: "Crop this still" }),
    ).toBeDisabled();
    await expect(
      workspace.getByRole("button", { name: "Save cropped still" }),
    ).toHaveCount(0);
  }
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
const shared = await startOtherSources(
  browser,
  "grouped",
  everyRole ? ["viewer", "editor", "researcher"] : ["viewer"],
);
if (remainder) await addTypedArticle(shared);
else await addPdf(shared);
const roles = [
  ["web-producer", {}],
  ["web-viewer", { viewer: true }],
  ["desktop-producer", { desktop: true }],
  ["desktop-viewer", { desktop: true, viewer: true }],
];
const writers = [
  ["web-editor", { role: "editor" }],
  ["web-researcher", { role: "researcher" }],
  ["desktop-editor", { role: "editor", desktop: true }],
  ["desktop-researcher", { role: "researcher", desktop: true }],
];
const defaultKinds = ["article", "failed", "audio", "image", "typed", "pdf"];
for (const [who, options] of everyRole ? [...roles, ...writers] : roles)
  for (const kind of remainder
    ? REMAINDER_KINDS
    : documents
      ? DOCUMENT_KINDS
      : defaultKinds)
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
          if (!everyRole && looks && !["1280x800", "narrow"].includes(profile))
            continue;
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
          if (remainder) {
            const workspace = page.getByRole("region", {
              name: "Source workspace",
            });
            const primary =
              kind === "image"
                ? workspace.locator(".stills-preview-frame img")
                : kind === "failed"
                  ? READY.failed(page)
                  : workspace
                      .locator("[data-lq]")
                      .filter({ hasText: FIRST_QUOTE[kind] });
            await expect(primary.first(), profile).toBeInViewport();
            if (FIRST_QUOTE[kind] && !options.viewer)
              await expect(
                workspace.getByRole("button", { name: "Type a quote" }),
                profile,
              ).toBeInViewport();
          }
        }
      } finally {
        await page.screenshot({ path: `${out}/${kind}-${who}-end.png` });
        await context.close();
      }
    });
// Each walkthrough saves, so it gets its own host.
for (const [who, options] of everyRole ? writers : [roles[0], roles[2]])
  for (const kind of remainder
    ? REMAINDER_KINDS
    : documents
      ? DOCUMENT_SAVES
      : Object.keys(walkthroughs))
    for (const [profile, size] of Object.entries(profiles)) {
      const defaultSize = profile === "1280x800";
      if (!defaultSize && (!remainder || kind !== "image")) continue;
      const jobName = `save/${who}/${kind}${defaultSize ? "" : `/${profile}`}`;
      const suffix = defaultSize ? "" : `-${profile}`;
      job(jobName, async () => {
        const app = await startOtherSources(
          browser,
          "grouped",
          everyRole ? [options.role] : ["viewer"],
        );
        const contexts = [];
        try {
          if (kind === "typed-article") await addTypedArticle(app);
          const walk = walkthroughs[kind === "typed-article" ? "typed" : kind];
          const { context, page } = await openAppPage(browser, app, options);
          contexts.push(context);
          page.setDefaultTimeout(15_000);
          await page.setViewportSize(size);
          if (size.largeText) {
            await page.addInitScript(() => {
              document.addEventListener("DOMContentLoaded", () => {
                document.documentElement.style.zoom = "1.25";
              });
            });
          }
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          const snap = async (name) => {
            await settle(page);
            await page.screenshot({
              path: `${out}/${who}-${kind === "typed-article" ? name.replace(/^typed-/, "typed-article-") : name}${suffix}.png`,
            });
          };
          try {
            await walk({
              page,
              app,
              snap,
              kind,
              ...options,
              jobName,
            });
          } catch (error) {
            await page.screenshot({
              path: `${out}/${who}-${kind}${suffix}-FAILED.png`,
            });
            throw error;
          }
          if (!everyRole && (READS[kind] || kind === "page")) {
            const { context, page: reader } = await openAppPage(browser, app, {
              ...options,
              viewer: true,
            });
            contexts.push(context);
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
          try {
            await Promise.all(contexts.map((context) => context.close()));
          } finally {
            await app.stop();
          }
        }
      });
    }

await Promise.all(
  Array.from({ length: 2 }, async () => {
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
for (const { name, result, error, owner } of records)
  console.log(result, name, owner ?? "", error ? error.slice(0, 700) : "");
if (records.some(({ result }) => result === "FAIL")) process.exitCode = 1;
