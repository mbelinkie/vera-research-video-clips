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
  changesAppRecords,
} from "../../scripts/visual-fidelity-capture.mjs";

const states = ["members-20", "members-long", "members-owner-long"];
const sizes = [
  [1280, 800],
  [1024, 768],
];

// r7's panel is 920px wide, where every line fits. The same roster is also
// checked in a 600px panel, the older design's width, where long text wraps.
const runs = sizes.flatMap((size) => [
  [...size, false],
  [...size, true],
]);

async function checkHorizontal(pane, label) {
  const geometry = await pane.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const contentRight =
      bounds.left +
      el.clientLeft +
      el.clientWidth -
      parseFloat(style.paddingRight);
    const rect = (node) => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    const fragments = (node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].map(
        ({ left, right, top, bottom }) => ({ left, right, top, bottom }),
      );
    };
    // Do not include email fragments: their deliberate ellipsis is not a
    // wrapping failure. The name, description, badge and plain role must fit.
    const descriptions = [...el.querySelectorAll("ul[aria-label]")].map(
      (list) => list.previousElementSibling.lastElementChild,
    );
    const textNodes = [
      ...descriptions,
      ...el.querySelectorAll("[data-mem-name], [data-mem-right]"),
      ...[...el.querySelectorAll("[data-mem-withdraw]")].map(
        (button) =>
          button.closest("[data-mem-row]").querySelector("[data-mem-name]")
            .nextElementSibling,
      ),
    ];
    const rows = [...el.querySelectorAll("[data-mem-row]")].map((row) => {
      const name = row.querySelector("[data-mem-name]");
      const text = rect(name.parentElement);
      const controls = rect(row.lastElementChild);
      const badge = row.querySelector("[data-mem-withdraw]")
        ? rect(name.nextElementSibling)
        : null;
      const withdraw = row.querySelector("[data-mem-withdraw]");
      return {
        id: row.dataset.memRow,
        text,
        controls,
        name: rect(name),
        badge,
        pendingControls: withdraw
          ? {
              role: rect(row.querySelector("[data-mem-right]")),
              withdraw: rect(withdraw),
            }
          : null,
      };
    });
    return {
      width: el.clientWidth,
      scrollWidth: el.scrollWidth,
      scrollLeft: el.scrollLeft,
      left: bounds.left + el.clientLeft,
      right: bounds.left + el.clientLeft + el.clientWidth,
      gridTracks: style.gridTemplateColumns,
      contentRight,
      overflowingBoxes: [...el.querySelectorAll("*")]
        .filter((node) => node.getBoundingClientRect().right > contentRight + 1)
        .slice(0, 20)
        .map((node) => {
          const computed = getComputedStyle(node);
          return {
            tag: node.tagName,
            hooks: Object.keys(node.dataset),
            parentHooks: Object.keys(node.parentElement.dataset),
            bounds: rect(node),
            width: node.clientWidth,
            scrollWidth: node.scrollWidth,
            display: computed.display,
            gridTracks: computed.gridTemplateColumns,
          };
        }),
      rows,
      texts: textNodes.map((node) => ({
        text: node.textContent,
        bounds: rect(node),
        fragments: fragments(node),
      })),
    };
  });
  assert.ok(
    geometry.scrollWidth <= geometry.width + 1 &&
      Math.abs(geometry.scrollLeft) <= 1,
    label +
      " horizontal overflow " +
      JSON.stringify({
        width: geometry.width,
        scrollWidth: geometry.scrollWidth,
        scrollLeft: geometry.scrollLeft,
        gridTracks: geometry.gridTracks,
        contentRight: geometry.contentRight,
        overflowingBoxes: geometry.overflowingBoxes,
      }),
  );
  for (const row of geometry.rows) {
    assert.ok(
      row.text.right <= row.controls.left + 1 &&
        row.controls.right <= geometry.right + 1,
      label + " row overlap/clipping " + JSON.stringify(row),
    );
    if (row.badge) {
      assert.ok(
        row.badge.right <= row.text.right + 1 &&
          (row.name.right <= row.badge.left + 1 ||
            row.name.bottom <= row.badge.top + 1),
        label + " pending handle/badge overlap " + JSON.stringify(row),
      );
    }
    if (row.pendingControls) {
      const { role, withdraw } = row.pendingControls;
      assert.ok(
        (role.right <= withdraw.left + 1 || role.bottom <= withdraw.top + 1) &&
          withdraw.right <= row.controls.right + 1 &&
          withdraw.bottom <= row.controls.bottom + 1,
        label + " pending role/Withdraw overlap " + JSON.stringify(row),
      );
    }
  }
  for (const text of geometry.texts) {
    assert.ok(
      text.fragments.length > 0,
      label + " no rendered text " + text.text,
    );
    for (const part of text.fragments) {
      assert.ok(
        part.left >= Math.max(text.bounds.left, geometry.left) - 1 &&
          part.right <= Math.min(text.bounds.right, geometry.right) + 1 &&
          part.top >= text.bounds.top - 2 &&
          part.bottom <= text.bounds.bottom + 2,
        label + " clipped text " + JSON.stringify({ text, part }),
      );
    }
  }
  return {
    width: geometry.width,
    scrollWidth: geometry.scrollWidth,
    scrollLeft: geometry.scrollLeft,
    rows: geometry.rows.length,
  };
}

async function checkReachable(control, pane, label, scroll = true) {
  if (scroll) await control.scrollIntoViewIfNeeded();
  const rect = await control.boundingBox();
  const viewport = await pane.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    return {
      x: bounds.x + el.clientLeft,
      y: bounds.y + el.clientTop,
      width: el.clientWidth,
      height: el.clientHeight,
      screenWidth: window.innerWidth,
      screenHeight: window.innerHeight,
    };
  });
  assert.ok(rect && viewport, label + " missing bounds");
  assert.ok(
    rect.x >= viewport.x - 1 &&
      rect.x + rect.width <= viewport.x + viewport.width + 1 &&
      rect.y >= viewport.y - 1 &&
      rect.y + rect.height <= viewport.y + viewport.height + 1 &&
      rect.x >= 0 &&
      rect.y >= 0 &&
      rect.x + rect.width <= viewport.screenWidth + 1 &&
      rect.y + rect.height <= viewport.screenHeight + 1,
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

async function checkWrapped(text, label) {
  const lines = await text.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return [
      ...new Set([...range.getClientRects()].map((r) => Math.round(r.top))),
    ];
  });
  assert.ok(lines.length > 1, label + " expected more than one rendered line");
  return lines.length;
}

test("639 synthetic long-roster geometry and reachability at both sizes", async (t) => {
  const app = await startAppHost();
  let browser;
  try {
    browser = await chromium.launch();
    for (const state of states) {
      for (const [width, height, narrow] of runs) {
        const name = `${state} ${width}x${height}${narrow ? " narrow" : ""}`;
        await t.test(name, async () => {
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
            if (narrow)
              await page.addStyleTag({
                content: '[data-pop="settings"] { width: 600px !important; }',
              });
            const panel = page.locator('[data-pop="settings"]');
            await panel
              .locator("[data-mem-row]")
              .first()
              .waitFor({ state: "visible" });
            const pending = state === "members-long";
            const group = panel.getByRole("list", {
              name: "Researchers · 11" + (pending ? " + 1 invited" : ""),
              exact: true,
            });
            await expect(group.locator("[data-mem-row]")).toHaveCount(6);
            // Only a panel narrower than r7's 920px lets role and Withdraw wrap.
            if (pending)
              await expect(
                panel
                  .locator("div:has(> [data-mem-withdraw])")
                  .filter({ visible: true })
                  .first(),
              ).toHaveCSS("flex-wrap", narrow ? "wrap" : "nowrap");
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
            const nav = panel.getByRole("navigation", { name: "Settings" });
            const navBefore = await nav.boundingBox();
            const docBefore = await page.evaluate(() => [scrollX, scrollY]);
            const assertFixed = async () => {
              assert.deepEqual(await header.boundingBox(), headerBefore);
              assert.deepEqual(await nav.boundingBox(), navBefore);
              assert.deepEqual(
                await page.evaluate(() => [scrollX, scrollY]),
                docBefore,
              );
            };
            // Permit read-only API traffic only after fixture login and
            // project/roster loading. Fail even an attempted mutation.
            const writes = [];
            await context.route(
              (url) =>
                url.origin === app.origin &&
                url.pathname.startsWith("/cloud-api/"),
              async (route) => {
                const request = route.request();
                if (
                  changesAppRecords(request.method(), request.url(), app.origin)
                ) {
                  writes.push(request.method() + " " + request.url());
                  await route.abort();
                } else {
                  await route.continue();
                }
              },
            );
            await expect(header).toBeFocused();
            await expect(
              panel.locator("[data-mem-row]").getByText("Invitation pending", {
                exact: true,
              }),
            ).toHaveCount(pending ? 1 : 0);
            if (pending) {
              await expect(
                group
                  .locator("[data-mem-row]")
                  .first()
                  .getByText("Invitation pending", { exact: true }),
              ).toHaveCount(1);
            }
            const initialGeometry = await checkHorizontal(
              pane,
              state + " initially collapsed",
            );
            const description = panel.getByText(
              "Manage Research, settings and members; only the Owner can delete or transfer ownership.",
              { exact: true },
            );
            await expect(description).toHaveCount(1);
            const descriptionLines = narrow
              ? await checkWrapped(description, "Producer description")
              : null;
            let ownerLines = null;
            if (narrow && state !== "members-20") {
              ownerLines = await checkWrapped(
                panel.getByText(
                  "Alexandra Rivera-Montgomery Castellanos (you)",
                  {
                    exact: true,
                  },
                ),
                "Long owner name",
              );
            }
            // In a disposable synthetic browser document, invert the wrap
            // and pane width constraints independently. Require the same
            // positive assertions to reject each inverse, then restore.
            if (narrow && pending && width === 1024) {
              const noWrap = await page.addStyleTag({
                content:
                  '[data-pop="settings"] [data-scroll="1"] div:has(+ ul > [data-mem-row]) > span { white-space: nowrap !important; }',
              });
              try {
                await assert.rejects(
                  () => checkWrapped(description, "Producer description"),
                  /expected more than one rendered line/,
                );
                t.diagnostic("layout mutant nowrap: rejected");
              } finally {
                await noWrap.evaluate((el) => el.remove());
              }
              await checkWrapped(description, "Producer description restored");
              await checkHorizontal(pane, "wrap restored");
              const wideTrack = await page.addStyleTag({
                content:
                  '[data-pop="settings"] [data-scroll="1"] { grid-template-columns: max-content !important; }',
              });
              try {
                await assert.rejects(
                  () => checkHorizontal(pane, "intrinsic-width mutant"),
                  /horizontal overflow|row overlap\/clipping|clipped text/,
                );
                t.diagnostic("layout mutant intrinsic width: rejected");
              } finally {
                await wideTrack.evaluate((el) => el.remove());
              }
              await checkHorizontal(pane, "intrinsic width restored");
            }
            await page.mouse.move(
              clip.x + clip.width / 2,
              clip.y + clip.height / 2,
            );
            await page.mouse.wheel(0, 400);
            await expect
              .poll(() => pane.evaluate((el) => el.scrollTop))
              .toBeGreaterThan(before.top);
            await assertFixed();
            // Reverse Tab from Close is the real dialog's keyboard wrap to
            // the footer. Do not auto-scroll before verifying keyboard reach.
            const wheelTop = await pane.evaluate((el) => el.scrollTop);
            await page.keyboard.press("Shift+Tab");
            const checkbox = footer.locator("input");
            await expect(checkbox).toBeFocused();
            await expect
              .poll(() => pane.evaluate((el) => el.scrollTop))
              .toBeGreaterThan(wheelTop);
            const keyboardTop = await pane.evaluate((el) => el.scrollTop);
            await checkReachable(checkbox, pane, "Keyboard footer", false);
            await assertFixed();
            await page.keyboard.press("Tab");
            await expect(header).toBeFocused();
            await checkHorizontal(pane, state);
            const more = panel.locator("[data-mem-more=R]");
            await checkReachable(more, pane, "Show all Researchers");
            await more.click();
            await expect(group.locator("[data-mem-row]")).toHaveCount(
              pending ? 12 : 11,
            );
            const names = group.locator("[data-mem-name]");
            const expandedNames = await names.allTextContents();
            const expandedGeometry = await checkHorizontal(
              pane,
              state + " expanded",
            );
            t.diagnostic(
              JSON.stringify({
                state,
                viewport: [width, height],
                initialGeometry,
                expandedGeometry,
                descriptionLines,
                ownerLines,
                paneHeight: before.height,
                paneScrollHeight: before.scrollHeight,
                initialTop: before.top,
                wheelTop,
                keyboardTop,
              }),
            );
            if (pending) {
              const pendingRow = group.locator("[data-mem-row]").first();
              await expect(
                pendingRow.getByText("Invitation pending", { exact: true }),
              ).toHaveCount(1);
              await expect(pendingRow.locator("[data-mem-name]")).toHaveText(
                "theo.osei@harbormuseum.org",
              );
              await expect(
                pendingRow.locator("[data-mem-role],[data-mem-menu-btn]"),
              ).toHaveCount(0);
              await expect(pendingRow.locator("[data-mem-right]")).toHaveText(
                "Researcher",
              );
              await expect(pendingRow.locator("[data-mem-email]")).toHaveText(
                "Invited by Mira Chen · 3 Dec",
              );
              await checkReachable(
                pendingRow.locator("[data-mem-withdraw]"),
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
            const find = panel.locator("[data-mem-find]");
            const query =
              state === "members-20"
                ? "Femi Adeyemi"
                : "Wilhelmina Adebayo-Rosenthal-Okafor";
            await find.fill(query);
            await expect(panel.locator("[data-mem-name]")).toHaveText([query]);
            await checkHorizontal(pane, state + " filtered name");
            if (state !== "members-20") {
              await find.fill(
                "alexandra.rivera-montgomery.castellanos@harbor-lights-community-archive.org",
              );
              await expect(panel.locator("[data-mem-name]")).toHaveText([
                "Alexandra Rivera-Montgomery Castellanos (you)",
              ]);
              await expect(panel.locator("[data-mem-email]")).toHaveAttribute(
                "title",
                "alexandra.rivera-montgomery.castellanos@harbor-lights-community-archive.org",
              );
            }
            if (pending) {
              await find.fill("theo.osei@harbormuseum.org");
              await expect(panel.locator("[data-mem-name]")).toHaveText([
                "theo.osei@harbormuseum.org",
              ]);
              await checkReachable(
                panel.locator("[data-mem-withdraw]"),
                pane,
                "Filtered Withdraw",
              );
              await checkHorizontal(pane, state + " filtered pending");
            }
            await find.fill("");
            await expect(names).toHaveText(expandedNames);
            await checkHorizontal(pane, state + " cleared Find");

            const lastViewer = panel
              .getByRole("list", {
                name: "Viewers · 4",
                exact: true,
              })
              .locator("[data-mem-row]")
              .last();
            const role = lastViewer.locator("[data-mem-role]");
            const menu = lastViewer.locator("[data-mem-menu-btn]");
            await checkReachable(role, pane, "Last Viewer role");
            await role.focus();
            await page.keyboard.press("Tab");
            await expect(menu).toBeFocused();
            await checkReachable(menu, pane, "Last Viewer menu", false);
            await page.keyboard.press("Enter");
            const menuItem = lastViewer.getByRole("menuitem", {
              name: /Remove from project/,
            });
            await checkReachable(menuItem, pane, "Offscreen menu item");
            await menu.click();
            await expect(menuItem).toHaveCount(0);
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
            await checkReachable(checkbox, pane, "Open-to-join checkbox");
            await checkbox.focus();
            await expect(checkbox).toBeFocused();
            await checkHorizontal(pane, state + " footer");
            await assertFixed();
            await page.keyboard.press("Escape");
            await expect(panel).toHaveCount(0);
            await expect(page.locator("[data-gear]")).toBeFocused();
            assert.deepEqual(
              writes,
              [],
              "Unexpected API write during roster navigation",
            );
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
