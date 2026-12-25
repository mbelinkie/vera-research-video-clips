// Isolated signed-in functional regression for #712, not a pixel comparison.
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

const sizes = [
  [1280, 800],
  [1024, 768],
];
const ids = (roster) => roster.map((member) => member.userId).sort();

for (const [width, height] of sizes) {
  test(`712 Members Find clears after real removal at ${width}x${height}`, async (t) => {
    const app = await startAppHost();
    let browser;
    let context;
    try {
      assert.equal(new URL(app.origin).hostname, "127.0.0.1");
      browser = await chromium.launch();
      context = await newAppContext(browser, app, shellCode("members-20"));
      const project = shellProjectId(app, "members-20");
      const rosterUrl = `${app.origin}/cloud-api/api/projects/${encodeURIComponent(project)}/members`;
      const sessionResponse = await context.request.get(
        app.origin + "/cloud-api/api/session",
        { headers: { accept: "application/json" } },
      );
      assert.ok(sessionResponse.ok());
      const session = await sessionResponse.json();
      assert.equal(session.authenticated, true);
      assert.equal(session.registered, true);
      assert.ok(session.csrfToken);
      const readRoster = async () => {
        const response = await context.request.get(rosterUrl, {
          headers: { accept: "application/json" },
        });
        assert.ok(response.ok(), `roster GET: ${response.status()}`);
        return response.json();
      };
      const initial = await readRoster();
      assert.equal(initial.length, 20);
      const owner = initial.find((m) => m.role === "owner");
      assert.equal(owner.userId, session.user.id);
      assert.ok(initial.every((m) => m.projectId === project));
      // Keep the researcher group large enough to exercise Show all after
      // clearing. Setup writes affect only this fresh synthetic fixture.
      const setup = initial
        .filter((m) => m.role !== "owner" && m.role !== "researcher")
        .slice(0, 7);
      assert.equal(setup.length, 7);
      for (const member of setup) {
        const response = await context.request.delete(
          rosterUrl + "/" + encodeURIComponent(member.userId),
          {
            headers: {
              origin: app.origin,
              "x-vera-csrf": session.csrfToken,
              accept: "application/json",
              "content-type": "application/json",
            },
            data: { expectedVersion: member.version },
          },
        );
        assert.ok(response.ok(), `setup DELETE: ${response.status()}`);
      }
      const before = await readRoster();
      assert.equal(before.length, 13);
      assert.deepEqual(
        ids(before),
        ids(initial.filter((m) => !setup.some((s) => s.userId === m.userId))),
      );
      const researchers = before.filter((m) => m.role === "researcher");
      assert.ok(researchers.length > 7);
      const target = researchers.at(-1);
      const query = target.verifiedEmail;
      assert.ok(query);
      assert.equal(before.filter((m) => m.verifiedEmail === query).length, 1);
      const expected = before.filter((m) => m.userId !== target.userId);
      const deleteUrl = rosterUrl + "/" + encodeURIComponent(target.userId);
      const page = await context.newPage();
      await page.setViewportSize({ width, height });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const writes = [];
      await context.route(
        (url) =>
          url.origin === app.origin && url.pathname.startsWith("/cloud-api/"),
        async (route) => {
          const req = route.request();
          if (changesAppRecords(req.method(), req.url(), app.origin)) {
            writes.push([req.method(), req.url(), req.postDataJSON()]);
            if (
              req.method() !== "DELETE" ||
              req.url() !== deleteUrl ||
              writes.length !== 1
            ) {
              await route.abort();
              return;
            }
          }
          await route.continue();
        },
      );
      await page.goto(app.origin);
      await page.locator(`[data-popen="${project}"]`).click();
      await page.getByLabel("Target project").waitFor({ state: "visible" });
      await page.locator("[data-gear]").click();
      const panel = page.locator('[data-pop="settings"]');
      const originalPanel = await panel.elementHandle();
      const find = panel.locator("[data-mem-find]");
      const rows = panel.locator("[data-mem-row]");
      const row = panel.locator(`[data-mem-row="${target.userId}"]`);
      await expect(panel.getByText(/^13 members ·/)).toBeVisible();
      await expect(find).toBeVisible();
      await find.fill(query);
      await expect(rows).toHaveCount(1);
      await expect(row).toBeVisible();
      await row.locator("[data-mem-menu-btn]").click();
      await row.locator('[data-mem-act="remove"]').click();
      const confirm = row.locator("[data-mem-confirm]");
      await expect(confirm).toContainText(
        `Remove ${target.displayName} from this project? They lose access at once. Their work in the project stays.`,
      );
      const deleted = page.waitForResponse(
        (response) =>
          response.url() === deleteUrl &&
          response.request().method() === "DELETE",
      );
      const refreshed = page.waitForResponse(
        (response) =>
          response.url() === rosterUrl &&
          response.request().method() === "GET" &&
          response.request().headers().accept === "application/json",
      );
      const [receipt, fresh] = await Promise.all([
        deleted,
        refreshed,
        confirm.locator("[data-mem-confirm-ok]").click(),
      ]);
      assert.ok(receipt.ok(), `UI DELETE: ${receipt.status()}`);
      assert.deepEqual(receipt.request().postDataJSON(), {
        expectedVersion: target.version,
      });
      assert.ok(fresh.ok(), `refresh GET: ${fresh.status()}`);
      const after = await fresh.json();
      assert.equal(after.length, 12);
      assert.deepEqual(ids(after), ids(expected));
      await expect(
        panel.getByText("Membership updated.", { exact: true }),
      ).toBeVisible();
      await expect(panel.getByText(/^12 members ·/)).toBeVisible();
      const noMatch = panel.getByText(`No member matches “${query}”.`, {
        exact: true,
      });
      await expect(noMatch).toBeVisible();
      await expect(rows).toHaveCount(0);
      await expect(find).toBeVisible();
      await expect(find).toHaveValue(query);
      await find.fill("");
      await expect(find).toHaveCount(0);
      await expect(noMatch).toHaveCount(0);
      await expect(
        panel.locator(`[data-mem-row="${owner.userId}"]`),
      ).toBeVisible();
      const more = panel.locator('[data-mem-more="R"]');
      await expect(more).toBeVisible();
      await more.click();
      await expect(rows).toHaveCount(12);
      assert.deepEqual(
        (
          await rows.evaluateAll((elements) =>
            elements.map((el) => el.dataset.memRow),
          )
        ).sort(),
        ids(expected),
      );
      assert.equal(
        await originalPanel.evaluate(
          (el) =>
            el.isConnected &&
            el === document.querySelector('[data-pop="settings"]'),
        ),
        true,
      );
      assert.deepEqual(ids(await readRoster()), ids(expected));
      assert.deepEqual(writes, [
        ["DELETE", deleteUrl, { expectedVersion: target.version }],
      ]);
      assert.deepEqual(errors, []);
      t.diagnostic(
        "authenticated DELETE and refreshed GET: 13 → 12; retained query cleared and all remaining rows reachable in same panel",
      );
    } finally {
      await context?.close();
      await browser?.close();
      await app.stop();
    }
  });
}
