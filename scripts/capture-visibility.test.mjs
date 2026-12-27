import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "@playwright/test";
import { fullyVisible } from "./capture-visibility.mjs";
import { LAUNCH_ARGS } from "./visual-fidelity-capture.mjs";

test("checks every wrapped line for clipping and occlusion", async () => {
  const browser = await chromium.launch({
    args: LAUNCH_ARGS,
    executablePath: process.env.VERA_VIDEO_RECHECK_CHROMIUM,
  });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>#box { width: 240px; line-height: 24px; }</style>
      <div id="box"><span id="reason">Shared preview is too short.<br>
      This saved range runs past it.<br>Relink the original to play it.</span></div>
    `);
    const reason = page.locator("#reason");
    const box = page.locator("#box");
    const visible = () => reason.evaluate(fullyVisible);
    assert.equal(await visible(), true);
    await box.evaluate((el) => {
      el.style.cssText = "height: 25px; overflow: hidden";
    });
    assert.equal(await visible(), false, "two wrapped lines are clipped");
    await box.evaluate((el) => {
      el.style.height = "66px";
    });
    assert.equal(
      await visible(),
      false,
      "the bottom of the last line is clipped",
    );
    await box.evaluate((el) => el.removeAttribute("style"));
    await page.locator("body").evaluate((el) => {
      const overlay = document.createElement("div");
      overlay.style.cssText =
        "position: fixed; top: 36px; left: 8px; width: 48px; height: 20px";
      el.append(overlay);
    });
    assert.equal(await visible(), false, "the start of a line is covered");
  } finally {
    await browser.close();
  }
});
