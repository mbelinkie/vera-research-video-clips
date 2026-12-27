// Whole-window pictures of every Sound screen state (#1006), from the running
// app on synthetic records, for a person to hold beside the approved design.
//   npm run build:web && node --import tsx scripts/capture-sound-screen.mjs
// Pictures go to out/sound-screen. A pass here is not visual acceptance.
import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import {
  launch,
  openAppPage,
  openSources,
  startOtherSources,
  WAIT,
} from "./other-sources-app.mjs";
import { SOUND_TITLES } from "../tests/fidelity/sound-fixture.ts";

const out = "out/sound-screen";
const sizes = [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
];
const NAMES = {
  ready: "sound-1-transcript",
  pending: "sound-2-pending",
  silent: "sound-2b-no-speech",
  failed: "sound-2c-failed",
  missing: "sound-3-file-moved",
};

await mkdir(out, { recursive: true });
const browser = await launch();
const app = await startOtherSources(browser, "sound");
try {
  for (const viewport of sizes) {
    const size = `${viewport.width}x${viewport.height}`;
    for (const state of [...Object.keys(NAMES), "viewer"]) {
      const viewer = state === "viewer";
      const { context, page } = await openAppPage(browser, app, { viewer });
      await page.setViewportSize(viewport);
      await openSources(page, app);
      await page
        .getByRole("button", {
          name: SOUND_TITLES[viewer ? "ready" : state],
          exact: true,
        })
        .click();
      const sound = page.getByRole("region", { name: "Audio workspace" });
      const says = {
        pending: "Transcript pending",
        silent: "No speech",
        failed: "Transcript unavailable",
      }[state];
      if (says) await sound.getByText(says, { exact: true }).waitFor(WAIT);
      else
        await sound
          .getByRole("region", { name: "Speech transcript" })
          .waitFor(WAIT);
      await expect(
        sound.getByRole("button", { name: "Play audio" }),
      ).toBeEnabled({ timeout: 30_000 });
      if (state === "ready" || viewer)
        await sound
          .getByRole("button", { name: "eleven", exact: true })
          .click();
      const form = sound.locator("form.audio-form");
      if (state === "missing" || viewer) await expect(form).toHaveCount(0);
      else {
        if (state !== "ready") {
          await form.getByLabel("In", { exact: true }).fill("1:10.4");
          await form.getByLabel("Out", { exact: true }).fill("1:17.2");
        }
        await form
          .getByLabel("Name", { exact: true })
          .fill(
            state === "silent"
              ? "Bus passes, then birds"
              : "Eleven degrees cooler",
          );
        if (state !== "silent")
          await form.getByLabel("Speaker").fill("Dr. Lena Ortiz");
        await form
          .getByLabel("Topics")
          .fill(state === "silent" ? "street" : "canopy, measurements");
        await expect(
          form.getByRole("button", { name: "Play selection" }),
        ).toBeEnabled();
      }
      // Stand the playhead at In, as marking In while listening leaves it.
      if (says)
        await page
          .locator("audio")
          .evaluate((audio) => (audio.currentTime = 70.4));
      await page.mouse.move(2, 2);
      await page.evaluate(async () => {
        document.activeElement?.blur();
        await document.fonts.ready;
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      const name = viewer ? "sound-viewer" : NAMES[state];
      await page.screenshot({ path: `${out}/${name}-${size}.png` });
      if (state === "ready" && viewport.width === 1024) {
        await sound
          .getByRole("region", { name: "Saved audio selections" })
          .evaluate((element) => element.scrollIntoView({ block: "end" }));
        await page.screenshot({
          path: `${out}/sound-4-logged-clips-${size}.png`,
        });
      }
      console.log(`${name}-${size}`);
      await context.close();
    }
  }
} finally {
  await app.stop?.();
  await browser.close();
}
