// Pictures and checks for three saved clip faults (#825, #826, #827) in the
// running app, on the Web and the Desktop page, at 1280x800 and 1024x768.
//   npm run build:web
//   node scripts/capture-saved-clip-faults.mjs [folder] [--pictures-only]
// The data is synthetic, YouTube is a stand-in player and no request leaves
// the machine. --pictures-only takes the pictures of a build that still has
// the faults, without failing on them.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";
import {
  localReady,
  openAppPage,
  openLocal,
  openVideo,
  settle,
  startVideoHost,
  videoReady,
  WAIT,
} from "./video-recheck-app.mjs";
import { LAUNCH_ARGS } from "./visual-fidelity-capture.mjs";

const args = process.argv.slice(2);
const strict = !args.includes("--pictures-only");
const out =
  args.find((arg) => !arg.startsWith("--")) ?? "out/saved-clip-faults";
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
// People read these pictures: take them at twice the size.
const newContext = browser.newContext.bind(browser);
browser.newContext = (options) =>
  newContext({ ...options, deviceScaleFactor: 2 });
const problems = [];

async function run(desktop, width, height) {
  const name = `${desktop ? "desktop" : "web"}-${width}`;
  const app = await startVideoHost(browser);
  const { context, page } = await openAppPage(browser, app, { desktop });
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({ width, height });
  const snap = async (label) => {
    await settle(page);
    await page.screenshot({ path: `${out}/${label}-${name}.png` });
  };
  const check = async (label, act) => {
    try {
      await act();
      console.log("PASS", name, label);
    } catch (error) {
      console.log(strict ? "FAIL" : "FAULT", name, label);
      if (strict) problems.push(`${name} ${label}: ${error.message}`);
    }
  };
  /** All of it is inside the window, and nothing covers its middle. */
  const seen = async (target) => {
    await target.waitFor({ state: "visible", timeout: 5_000 });
    await target.scrollIntoViewIfNeeded();
    assert.ok(
      await target.evaluate((node) => {
        // The explanation can wrap beside the button. Check each rendered
        // line instead of sampling the empty space in their combined bounds.
        const boxes = Array.from(node.getClientRects()).filter(
          ({ width, height }) => width && height,
        );
        return (
          boxes.length > 0 &&
          boxes.every((box) => {
            const hit = document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            );
            return (
              box.left >= 0 &&
              box.top >= 0 &&
              box.right <= innerWidth &&
              box.bottom <= innerHeight &&
              (node.contains(hit) || hit?.contains(node))
            );
          })
        );
      }),
      "it is cut off or covered",
    );
  };
  const rail = page.getByRole("complementary", { name: "Player" });
  const library = page.getByRole("region", { name: "Research library" });
  const detail = page.locator('section[aria-label="Library item detail"]');
  const openLibraryClip = async (words) => {
    await page.locator('[data-restab="library"]').click();
    await library.getByRole("option", { name: words }).first().click();
    await detail.waitFor(WAIT);
  };
  const openSource = () =>
    detail.getByRole("button", { name: /^Open source/ }).click();

  try {
    await openVideo(page, app, desktop);
    const text = page.locator('.video-transcript [data-text="1"]');
    await text.focus();
    for (let word = 0; word < 8; word++)
      await page.keyboard.press("Shift+ArrowRight");
    const time = (bound) =>
      rail.getByRole("textbox", { name: new RegExp(`^${bound} time`) });
    const logged = [
      await time("In").inputValue(),
      await time("Out").inputValue(),
    ];
    const words = (await rail.getByLabel("Selected text").innerText()).replace(
      /[“”]/g,
      "",
    );
    await rail.getByRole("button", { name: /Log clip/ }).click();
    await rail.getByText(/^Logged to /).waitFor(WAIT);
    const view = rail.getByRole("button", { name: "View in Library" });
    await rail.locator('[data-f="list"]').scrollIntoViewIfNeeded();
    await check("#826 View in Library is offered", () => seen(view));
    await snap("826-logged");
    await check("#826 it opens that clip", async () => {
      await view.click({ timeout: 2_000 });
      await detail.getByText(words).first().waitFor(WAIT);
      await library
        .locator('[role="option"][aria-selected="true"]')
        .first()
        // At 1024 the clip's detail fills the frame, over its row.
        .waitFor({ ...WAIT, state: "attached" });
    });
    await snap("826-library");
    if (!(await detail.count()))
      await openLibraryClip(new RegExp(words.slice(0, 24)));

    await openSource();
    await videoReady(page);
    await check("#825 the video opens at the clip's range", async () => {
      await time("In").waitFor({ timeout: 3_000 });
      assert.deepEqual(
        [await time("In").inputValue(), await time("Out").inputValue()],
        logged,
      );
      assert.equal(
        (await rail.getByLabel("Selected text").innerText()).replace(
          /[“”]/g,
          "",
        ),
        words,
      );
    });
    await snap("825-video");

    await openLocal(page, app, desktop);
    const word = (label) =>
      page
        .getByRole("region", { name: "Local video transcript" })
        .getByRole("button", { name: label, exact: true })
        .first();
    await word("Two").click();
    await word("summer").click({ modifiers: ["Shift"] });
    await page.getByLabel("Title", { exact: true }).first().fill("Two summers");
    await page.getByRole("button", { name: "Log clip", exact: true }).click();
    await page.getByText("Clip saved to Library.").waitFor(WAIT);
    await page
      .getByRole("button", { name: /0:20.000–0:26.000/ })
      .first()
      .click();
    const play = page.getByRole("button", { name: "Play saved range" });
    const reason = page.getByText(/^Shared preview · 0:15\. This range/);
    const bySource = async () => {
      assert.equal(await play.isDisabled(), true);
      await seen(reason);
    };
    await play.scrollIntoViewIfNeeded();
    await check("#827 the source says why it cannot play", bySource);
    await snap("827-source");
    await openLibraryClip(/Two/);
    await play.scrollIntoViewIfNeeded();
    await check("#827 Library says why it cannot play", bySource);
    await snap("827-library");

    await openSource();
    await localReady(page);
    await check("#825 the local clip opens with its range", async () => {
      assert.deepEqual(
        [
          await page.getByLabel("In (seconds)").inputValue(),
          await page.getByLabel("Out (seconds)").inputValue(),
        ],
        ["20", "26"],
      );
      await seen(play);
    });
    await page.getByLabel("In (seconds)").scrollIntoViewIfNeeded();
    await snap("825-local");
  } finally {
    await context.close();
    await app.stop();
  }
}

const settled = await Promise.allSettled([
  run(false, 1280, 800),
  run(false, 1024, 768),
  run(true, 1280, 800),
  run(true, 1024, 768),
]);
await browser.close();
for (const { reason } of settled)
  if (reason) problems.push(String(reason.stack));
for (const problem of problems) console.error(problem);
if (problems.length) process.exitCode = 1;
