// RS-DF-23: real hosted catalog, authenticated browser, no route mocks.
// Build the web application first. This supplemental evidence is not a
// state-book comparison or a Producer-approved pixel exception.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { platform } from "node:os";
import { chromium, expect } from "@playwright/test";
import {
  LAUNCH_ARGS,
  newAppContext,
  openPageWorkspace,
  startAppHost,
} from "./visual-fidelity-capture.mjs";

const evidence = path.resolve(process.argv[2] ?? "out/page-workspace-hosted");
const results = [];
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const digest =
  "e41b010eebc206736adc0726493f1f792415134c0e0a205fc0563e84790b1073";
try {
  for (const [width, height] of [
    [1280, 800],
    [1024, 768],
  ]) {
    for (const mode of ["empty", "grouped", "failed", "newer"]) {
      const app = await startAppHost(mode === "newer" ? "grouped" : mode);
      let context;
      try {
        context = await newAppContext(browser, app);
        const page = await context.newPage();
        await page.setViewportSize({ width, height });
        const fixture = app.pageFixture;
        assert.ok(fixture);
        const base = `${app.origin}/cloud-api/api/projects/${fixture.projectId}`;
        const raster = `${base}/pages/${fixture.pageId}/revisions/${fixture.head.revision}/raster?revisionHash=${encodeURIComponent(fixture.head.revisionHash)}`;
        const requests = [];
        const pageWrites = [];
        const displayPath = `${base}/sources/${fixture.sourceId}/page?includeCaptureMetadata=1`;
        const before = await context.request.get(displayPath);
        assert.ok(before.ok());
        const saved = await before.json();
        assert.equal(
          saved.captureMetadata.captureId,
          saved.revision.capture.captureId,
        );
        const confirmed = new Date(saved.captureMetadata.confirmedAt);
        assert.ok(Number.isFinite(confirmed.getTime()));
        const expectedSubtitle =
          "Page picture · Picture confirmed, " +
          new Intl.DateTimeFormat("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
            timeZone: "UTC",
          }).format(confirmed) +
          ", " +
          new Intl.DateTimeFormat("en-GB", {
            hour: "numeric",
            minute: "2-digit",
            hourCycle: "h12",
            timeZone: "UTC",
          }).format(confirmed) +
          " UTC";
        page.on("request", (request) => {
          if (request.url().includes("/raster?")) requests.push(request.url());
          if (
            request.method() !== "GET" &&
            /\/(?:pages|page-captures|page)(?:\/|\?|$)/.test(request.url())
          )
            pageWrites.push(request.method() + " " + request.url());
        });
        await openPageWorkspace(page, app, mode);
        const panel = page.locator(
          '.research-page-workspace [data-f="picwrap"]',
        );
        const back = panel.locator('[data-f="pback"]');
        const subtitle = panel.locator('[data-f="picline"]');
        const add = panel.locator('[data-f="addpage"]');
        await expect(back).toHaveText(/Sources$/);
        const picture = panel.getByRole("img", { name: "Saved page picture" });
        const spot = panel.locator('[data-f="spot"]');
        const group = panel.getByRole("button", { name: /^Revenue figures,/ });
        const save = async (state) => {
          const directory = path.join(evidence, `${width}x${height}`);
          await mkdir(directory, { recursive: true });
          // Capture the actual viewport before the element screenshot can
          // scroll it. Keep measured geometry separate from pixel fidelity.
          const layout = await panel.evaluate((root) => {
            const measure = (node) => {
              const { x, y, width, height, right, bottom } =
                node.getBoundingClientRect();
              return {
                x,
                y,
                width,
                height,
                right,
                bottom,
                scrollWidth: node.scrollWidth,
                clientWidth: node.clientWidth,
                scrollHeight: node.scrollHeight,
                clientHeight: node.clientHeight,
                scrollTop: node.scrollTop,
              };
            };
            const wrap = measure(root);
            return {
              wrap,
              viewportIntersection:
                (Math.max(
                  0,
                  Math.min(wrap.right, innerWidth) - Math.max(0, wrap.x),
                ) *
                  Math.max(
                    0,
                    Math.min(wrap.bottom, innerHeight) - Math.max(0, wrap.y),
                  )) /
                (wrap.width * wrap.height),
              pane: measure(root.querySelector('[data-f="pane"]')),
              rail: measure(root.querySelector('[data-f="prail"]')),
              hint: root.querySelector('[data-f="toolhint"]').textContent,
            };
          });
          console.log(JSON.stringify({ width, height, mode, state, layout }));
          await writeFile(
            path.join(directory, `${state}-layout.json`),
            JSON.stringify(layout, null, 2) + "\n",
          );
          await page.screenshot({
            path: path.join(directory, `${state}-viewport.png`),
            animations: "disabled",
          });
          await panel.screenshot({
            path: path.join(directory, `${state}.png`),
            animations: "disabled",
          });
        };
        const exact = await context.request.get(raster);
        if (mode === "failed") {
          assert.equal(exact.ok(), false);
          await expect(picture).toHaveCount(0);
          await expect(spot).toBeDisabled();
          await expect(group).toBeVisible();
          await expect(subtitle).toHaveText(
            "Page picture unavailable · revision " + fixture.head.revision,
          );
          await expect(add).toHaveCount(0);
          await expect(
            panel.getByRole("button", { name: "Try picture again" }),
          ).toBeVisible();
          await save("failed");
        } else {
          assert.ok(exact.ok(), `exact raster: ${exact.status()}`);
          assert.equal(exact.headers()["content-type"], "image/png");
          // Browser-auth responses can normalize the route's private,
          // no-store header to no-store. Neither may be cached.
          assert.match(
            exact.headers()["cache-control"] ?? "",
            /(?:^|,\s*)no-store(?:,|$)/,
          );
          assert.equal(
            createHash("sha256")
              .update(await exact.body())
              .digest("hex"),
            digest,
          );
          assert.deepEqual(
            await picture.evaluate((el) => [el.naturalWidth, el.naturalHeight]),
            [1200, 1800],
          );
          await expect(spot).toHaveAttribute("aria-pressed", "false");
          await expect(subtitle).toHaveText(expectedSubtitle);
          await expect(panel.locator('[data-f="idlehead"]')).toHaveText(
            "Add a region",
          );
          if (mode !== "empty") {
            await expect(add).toHaveCount(0);
            await expect(panel.locator('[data-f="saveblock"]')).toBeVisible();
          }
          if (mode === "grouped") {
            await expect(group).toHaveAttribute(
              "aria-label",
              /3 regions · 2 text, 1 box/,
            );
            await group.click();
            await expect(group).toHaveAttribute("aria-expanded", "true");
            await save("grouped");
            await spot.click();
            await expect(
              panel.locator('svg mask rect[fill="black"]'),
            ).toHaveCount(3);
            await expect(panel.locator("svg mask")).toHaveAttribute(
              "maskUnits",
              "userSpaceOnUse",
            );
            await expect(panel.locator("svg")).toHaveAttribute(
              "viewBox",
              "0 0 1200 1800",
            );
            await save("spotlight");
          } else if (mode === "newer") {
            await expect(group).toBeVisible();
            assert.deepEqual([...new Set(requests)], [raster]);
            await save("changed-since-open");
            await panel
              .getByRole("button", { name: "View latest saved revision" })
              .click();
            await expect(
              panel.getByRole("button", { name: /^Updated revenue figures,/ }),
            ).toBeVisible();
            const read = await context.request.get(
              `${base}/sources/${fixture.sourceId}/page`,
            );
            assert.ok(read.ok());
            const latest = await read.json();
            assert.equal(latest.head.revision, fixture.head.revision + 1);
            assert.notEqual(
              latest.head.revisionHash,
              fixture.head.revisionHash,
            );
            assert.ok(
              requests.includes(
                `${base}/pages/${fixture.pageId}/revisions/${latest.head.revision}/raster?revisionHash=${encodeURIComponent(latest.head.revisionHash)}`,
              ),
            );
            await expect(spot).toHaveAttribute("aria-pressed", "false");
            await expect(subtitle).toHaveText(expectedSubtitle);
            await save("latest-saved");
          } else {
            await expect(
              panel.getByText(
                "No highlight groups. This Page stays in the Library.",
              ),
            ).toBeVisible();
            await expect(add).toBeDisabled();
            await expect(add).toHaveAttribute(
              "aria-description",
              "This Page is already in the Library",
            );
            await expect(
              panel.getByText(
                "Logs this picture as one Page, with or without highlights. Confirming a first region also adds it.",
              ),
            ).toBeVisible();
            await expect(panel.locator('[data-f="saveblock"]')).toHaveCount(0);
            await save("empty-saved");
            await add.focus();
            await expect(add).toBeFocused();
            await expect(
              page.locator(".research-page-workspace").getByRole("tooltip"),
            ).toHaveText("This Page is already in the Library");
            await add.press("Enter");
            await add.press("Space");
            await add.click({ force: true });
            assert.deepEqual(pageWrites, []);
            const after = await context.request.get(displayPath);
            assert.ok(after.ok());
            assert.deepEqual(await after.json(), saved);
          }
        }
        await back.click();
        await expect(panel).toHaveCount(0);
        await expect(
          page.getByRole("button", {
            name: /^The block where the shade came back/,
          }),
        ).toBeVisible();
        assert.equal(new URL(page.url()).searchParams.has("sourceId"), false);
        await expect(
          page.getByRole("region", { name: "Research sources" }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: /^The block where the shade came back/ })
          .click();
        assert.equal(
          new URL(page.url()).searchParams.get("projectId"),
          fixture.projectId,
        );
        assert.equal(
          new URL(page.url()).searchParams.get("sourceId"),
          fixture.sourceId,
        );
        await expect(
          page
            .getByRole("navigation", { name: "Article views" })
            .getByRole("button", { name: "Text", exact: true }),
        ).toBeVisible();
        // Verify a real authorization refusal and wrong immutable receipt, not
        // just the browser's UI states. Never print the synthetic sign-in code.
        const guest = await browser.newContext({ ignoreHTTPSErrors: true });
        try {
          const unauthenticated = await guest.request.get(raster);
          assert.equal(unauthenticated.status(), 401);
        } finally {
          await guest.close();
        }
        const wrong = await context.request.get(
          raster.replace(
            encodeURIComponent(fixture.head.revisionHash),
            encodeURIComponent("sha256:" + "0".repeat(64)),
          ),
        );
        assert.ok(!wrong.ok(), "wrong hash must not deliver a raster");
        results.push({
          width,
          height,
          mode,
          pass: true,
          exactStatus: exact.status(),
          wrongHashStatus: wrong.status(),
          guestStatus: 401,
        });
        console.log(`${width}x${height} ${mode}: PASS`);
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
    JSON.stringify({ platform: platform(), results }, null, 2) + "\n",
  );
}
