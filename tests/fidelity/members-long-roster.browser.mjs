// Standalone synthetic functional test, not a pixel comparison or fidelity gate.
import assert from "node:assert/strict";
import test from "node:test";
import { expect } from "@playwright/test";
import { chromium } from "playwright";
import {
  startAppHost,
  newAppContext,
  shellCode,
  shellProjectId,
} from "../../scripts/visual-fidelity-capture.mjs";

const states = ["members-20", "members-long", "members-owner-long"];
const sizes = [
  [1280, 800],
  [1024, 768],
];

async function checkHorizontal(pane, label) {
  const geometry = await pane.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll("[data-mem-row]")].map((row) => {
      const text = row.querySelector("[data-mem-name]").getBoundingClientRect();
      const controls = row.lastElementChild.getBoundingClientRect();
      return {
        id: row.dataset.memRow,
        textRight: text.right,
        controlLeft: controls.left,
        controlRight: controls.right,
      };
    });
    return {
      width: el.clientWidth,
      scrollWidth: el.scrollWidth,
      right: bounds.left + el.clientWidth,
      rows,
    };
  });
  assert.ok(
    geometry.scrollWidth <= geometry.width + 1,
    label + " horizontal overflow " + JSON.stringify(geometry),
  );
  for (const row of geometry.rows) {
    assert.ok(
      row.textRight <= row.controlLeft + 1 &&
        row.controlRight <= geometry.right + 1,
      label + " row overlap/clipping " + JSON.stringify(row),
    );
  }
}

async function checkReachable(control, pane, label) {
  await control.scrollIntoViewIfNeeded();
  const rect = await control.boundingBox();
  const viewport = await pane.boundingBox();
  assert.ok(rect && viewport, label + " missing bounds");
  assert.ok(
    rect.x >= viewport.x - 1 &&
      rect.x + rect.width <= viewport.x + viewport.width + 1 &&
      rect.y >= viewport.y - 1 &&
      rect.y + rect.height <= viewport.y + viewport.height + 1,
    label + " outside pane " + JSON.stringify({ rect, viewport }),
  );
  assert.ok(
    await control.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
      );
    }),
    label + " not a real hit target",
  );
}

test("639 synthetic long-roster geometry and reachability at both sizes", async (t) => {
  const app = await startAppHost();
  let browser;
  try {
    browser = await chromium.launch();
    for (const state of states) {
      for (const [width, height] of sizes) {
        await t.test(state + " " + width + "x" + height, async () => {
          const context = await newAppContext(browser, app, shellCode(state));
          try {
            const page = await context.newPage();
            await page.setViewportSize({ width, height });
            await page.goto(app.origin);
            await page
              .locator('[data-popen="' + shellProjectId(app, state) + '"]')
              .click();
            await page
              .getByLabel("Target project")
              .waitFor({ state: "visible" });
            await page.locator("[data-gear]").click();
            const panel = page.locator('[data-pop="settings"]');
            await panel
              .locator("[data-mem-row]")
              .first()
              .waitFor({ state: "visible" });
            const pending = state === "members-long";
            const group = panel.getByRole("list", {
              name: "Researchers · 11" + (pending ? " · 1 pending" : ""),
              exact: true,
            });
            await expect(group.locator("[data-mem-row]")).toHaveCount(6);
            const pane = panel.locator('[data-scroll="1"]');
            const footer = panel.locator("[data-otj]");
            const before = await pane.evaluate((el) => ({
              height: el.clientHeight,
              scrollHeight: el.scrollHeight,
              top: el.scrollTop,
            }));
            assert.ok(before.scrollHeight > before.height);
            const clip = await pane.boundingBox();
            const bottom = await footer.boundingBox();
            assert.ok(
              bottom.y >= clip.y + clip.height,
              "footer must begin below the fold",
            );
            const header = panel.getByRole("button", {
              name: "Close",
              exact: true,
            });
            const headerBefore = await header.boundingBox();
            const docBefore = await page.evaluate(() => [scrollX, scrollY]);
            await page.mouse.move(
              clip.x + clip.width / 2,
              clip.y + clip.height / 2,
            );
            await page.mouse.wheel(0, 400);
            await expect
              .poll(() => pane.evaluate((el) => el.scrollTop))
              .toBeGreaterThan(before.top);
            assert.deepEqual(await header.boundingBox(), headerBefore);
            assert.deepEqual(
              await page.evaluate(() => [scrollX, scrollY]),
              docBefore,
            );
            await checkHorizontal(pane, state);
            await panel.locator("[data-mem-more=R]").click();
            await expect(group.locator("[data-mem-row]")).toHaveCount(
              pending ? 12 : 11,
            );
            await checkHorizontal(pane, state + " expanded");
            if (pending) {
              const last = group.locator("[data-mem-row]").last();
              await expect(
                last.getByText("Invitation pending", { exact: true }),
              ).toHaveCount(1);
              await expect(last.locator("[data-mem-name]")).toHaveText(
                "@theo_osei",
              );
              await expect(
                last.locator("[data-mem-role],[data-mem-menu-btn]"),
              ).toHaveCount(0);
              await checkReachable(
                last.locator("[data-mem-withdraw]"),
                pane,
                "Withdraw",
              );
            } else {
              await expect(
                panel
                  .locator("[data-mem-row]")
                  .getByText("Invitation pending", { exact: true }),
              ).toHaveCount(0);
            }
            await checkReachable(
              panel.locator("[data-own-pick]"),
              pane,
              "Ownership select",
            );
            await checkReachable(
              panel.locator("[data-own-go]"),
              pane,
              "Ownership button",
            );
            await checkReachable(
              footer.locator("input"),
              pane,
              "Open-to-join checkbox",
            );
            await page.keyboard.press("Escape");
            await expect(panel).toHaveCount(0);
          } finally {
            await context.close();
          }
        });
      }
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      await app.stop();
    }
  }
});
