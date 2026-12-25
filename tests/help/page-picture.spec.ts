import { expect, test, type Page } from "@playwright/test";

// @ts-expect-error The capture helpers are plain JavaScript.
import * as capture from "../../scripts/visual-fidelity-capture.mjs";
import { expectWorkClear, openHelp, panel, picture, sizes } from "./app.ts";

type App = { origin: string; stop(): Promise<void> };

// A web page saved with its picture needs its own sample records.
test("a saved web page's picture works beside Help at both sizes", async ({
  browser,
}) => {
  process.env.VERA_FIDELITY_WEB_ROOT = "dist/web-help";
  const app = (await capture.startAppHost("grouped")) as App;
  try {
    for (const { width, height, panel: taken } of sizes) {
      const context = await capture.newAppContext(browser, app);
      const page = (await context.newPage()) as Page;
      await page.setViewportSize({ width, height });
      await capture.openPageWorkspace(page, app, "grouped");
      await openHelp(page);
      await expect(panel(page).getByText("On this screen")).toBeVisible();
      await expectWorkClear(page, []);
      const box = (await page
        .locator('.research-page-workspace [data-f="pane"]')
        .boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width - taken);
      expect(box.width).toBeGreaterThan(280);
      await picture(page, "app-page-picture");
      await context.close();
    }
  } finally {
    await app.stop();
  }
});
