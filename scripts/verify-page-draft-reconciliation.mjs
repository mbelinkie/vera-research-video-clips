// Synthetic authenticated hosted fixture: only the renderer's edit response
// is dropped. Successful writes go through the real API and catalog.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  LAUNCH_ARGS,
  newAppContext,
  openPageWorkspace,
  startAppHost,
} from "./visual-fidelity-capture.mjs";

const evidence = path.resolve(
  process.argv[2] ?? "out/page-draft-reconciliation",
);
const results = [];
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
try {
  for (const [width, height] of [
    [1280, 800],
    [1024, 768],
  ]) {
    for (const mode of ["add_region", "add_group", "not_committed"]) {
      const app = await startAppHost("grouped");
      let context;
      try {
        context = await newAppContext(browser, app);
        const page = await context.newPage();
        await page.setViewportSize({ width, height });
        const fixture = app.pageFixture;
        const base =
          app.origin + "/cloud-api/api/projects/" + fixture.projectId;
        const edits = base + "/pages/" + fixture.pageId + "/edits";
        const source =
          base +
          "/sources/" +
          fixture.sourceId +
          "/page?includeCaptureMetadata=1";
        const read = async () => {
          const response = await context.request.get(source);
          assert.ok(response.ok(), "authoritative Page read failed");
          return response.json();
        };
        const before = await read();
        const writes = [];
        let committed;
        await page.route(edits, async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          writes.push(route.request().postDataJSON());
          if (mode !== "not_committed") {
            const response = await route.fetch({ maxRetries: 0 });
            assert.ok(
              response.ok(),
              "fixture edit failed: " + response.status(),
            );
            committed = await response.json();
          }
          await route.abort("failed");
        });
        await openPageWorkspace(page, app, "grouped");
        const panel = page.locator(".research-page-workspace");
        const draft = panel.locator("[data-page-draft]");
        const confirm = panel.locator('[data-f="confirm"]');
        const tool = panel.getByRole("button", {
          name: "Draw box",
          exact: true,
        });
        await tool.click();
        const fields = panel.getByRole("group", {
          name: "Drawn box in native pixels",
        });
        const box = { x: 40, y: 70, width: 100, height: 80 };
        for (const [name, value] of Object.entries({
          X: box.x,
          Y: box.y,
          Width: box.width,
          Height: box.height,
        }))
          await fields
            .getByRole("spinbutton", { name, exact: true })
            .fill(String(value));
        const newGroup = mode !== "add_region";
        await panel
          .locator(
            '[data-dest="' + (newGroup ? "__new" : fixture.groupId) + '"]',
          )
          .check();
        const name = panel.getByRole("textbox", { name: "New group name" });
        if (newGroup) await name.fill("Synthetic unsent highlight");
        await expect(draft).toHaveCount(1);
        await confirm.click();
        await expect.poll(() => writes.length).toBe(1);
        await expect(panel.getByRole("alert")).toBeVisible();
        const edit = writes[0].edit;
        assert.equal(edit.kind, newGroup ? "add_group" : "add_region");
        assert.deepEqual(edit.region.box, box);
        const id = edit.region.id;
        const saved = panel.locator('[data-page-region="' + id + '"]');
        await expect(saved).toHaveCount(0);
        await expect(draft).toHaveCount(1);
        const after = await read();
        const regions = (receipt) =>
          receipt.revision.groups.flatMap((group) => group.regions);
        if (mode === "not_committed") {
          assert.deepEqual(after.head, before.head);
          assert.equal(
            regions(after).filter((region) => region.id === id).length,
            0,
          );
          // Independently advance the real saved head without committing the draft.
          const session = await context.request.get(
            app.origin + "/cloud-api/api/session",
          );
          assert.ok(session.ok());
          const { csrfToken } = await session.json();
          const advance = await context.request.post(edits, {
            headers: { origin: app.origin, "x-vera-csrf": csrfToken },
            data: {
              expected: before.head,
              edit: {
                kind: "rename_group",
                groupId: fixture.groupId,
                name: "Updated revenue figures",
              },
              idempotencyKey: randomUUID(),
            },
          });
          assert.ok(advance.ok(), "independent fixture edit failed");
        } else {
          assert.deepEqual(after.head, committed.head);
          assert.equal(after.head.revision, before.head.revision + 1);
          assert.equal(
            regions(after).filter((region) => region.id === id).length,
            1,
          );
        }
        const latest = panel.getByRole("button", {
          name: "View latest saved revision",
        });
        await expect(latest).toBeVisible({ timeout: 30000 });
        const directory = path.join(evidence, width + "x" + height, mode);
        await mkdir(directory, { recursive: true });
        await page.screenshot({
          path: path.join(directory, "before-adoption.png"),
          animations: "disabled",
        });
        await latest.click();
        await expect(latest).toHaveCount(0);
        await expect(
          panel.getByRole("img", { name: "Saved page picture" }),
        ).toBeVisible();
        if (mode === "not_committed") {
          await expect(confirm).toBeEnabled();
          await expect(name).toHaveValue("Synthetic unsent highlight");
          await expect(draft).toHaveCount(1);
          for (const [axis, value] of Object.entries(box))
            await expect(draft).toHaveAttribute(axis, String(value));
          await expect(saved).toHaveCount(0);
        } else {
          await expect(saved).toHaveCount(1);
          await expect(draft).toHaveCount(0);
          await expect(confirm).toHaveCount(0);
          await expect(panel.locator('[data-f="cancel"]')).toHaveCount(0);
          await expect(tool).toBeEnabled();
        }
        assert.equal(writes.length, 1, "unexpected duplicate renderer POST");
        const final = await read();
        assert.equal(final.head.revision, before.head.revision + 1);
        assert.equal(
          regions(final).filter((region) => region.id === id).length,
          mode === "not_committed" ? 0 : 1,
        );
        await page.screenshot({
          path: path.join(directory, "after-adoption.png"),
          animations: "disabled",
        });
        results.push({
          width,
          height,
          mode,
          id,
          rendererWrites: writes.length,
          before: before.head,
          after: final.head,
          pass: true,
        });
        console.log(width + "x" + height + " " + mode + ": PASS");
      } finally {
        await context?.close();
        await app.stop();
      }
    }
  }
} finally {
  await browser.close();
  await mkdir(evidence, { recursive: true });
  await writeFile(
    path.join(evidence, "report.json"),
    JSON.stringify(results, null, 2) + "\n",
  );
}
