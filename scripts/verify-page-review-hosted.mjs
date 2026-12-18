// RS-615: real isolated catalog, authenticated browser and replacement raster.
// No route mocks, SQL mutation, real data or external network. Build web first.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { platform } from "node:os";
import sharp from "sharp";
import { chromium, expect } from "@playwright/test";
import {
  LAUNCH_ARGS,
  newAppContext,
  openPageWorkspace,
  startAppHost,
} from "./visual-fidelity-capture.mjs";

const evidence = path.resolve(process.argv[2] ?? "out/page-review-hosted");
const results = [];
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const digest = (bytes) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
async function json(response) {
  assert.ok(
    response.ok(),
    `${response.status()} ${response.url()}: ${await response.text()}`,
  );
  return response.json();
}

async function exercise(width, height, mode) {
  const app = await startAppHost(mode);
  let context;
  let peer;
  try {
    context = await newAppContext(browser, app);
    const page = await context.newPage();
    await page.setViewportSize({ width, height });
    const directory = path.join(evidence, `${width}x${height}`, mode);
    await mkdir(directory, { recursive: true });
    const { projectId, pageId, sourceId } = app.pageFixture;
    const base = `${app.origin}/cloud-api/api/projects/${projectId}`;
    const source = `${base}/sources/${sourceId}`;
    const display = source + "/page?includeCaptureMetadata=1";
    const refresh = `${base}/pages/${pageId}/refresh`;
    const reviews = refresh + "/reviews";
    const savedRaster = (head) =>
      `${base}/pages/${pageId}/revisions/${head.revision}/raster?revisionHash=${encodeURIComponent(head.revisionHash)}`;
    const { csrfToken } = await json(
      await context.request.get(app.origin + "/cloud-api/api/session"),
    );
    const headers = { origin: app.origin, "x-vera-csrf": csrfToken };
    const get = async (url) => json(await context.request.get(url));
    const post = async (url, data) =>
      json(await context.request.post(url, { headers, data }));
    const readRaster = async (url) => {
      const response = await context.request.get(url);
      assert.ok(response.ok(), `raster ${response.status()} ${url}`);
      return response.body();
    };
    const initial = await get(display);
    const oldBytes = await readRaster(savedRaster(initial.head));
    const expectedSourceVersion = (await get(source)).version;
    assert.equal(await get(reviews), null);
    // Distinct native size and actual image content; the uploaded bytes are
    // prepared by the same capture endpoint as a real saved page.
    async function prepare(saved, nativeWidth, nativeHeight, color) {
      const bytes = await sharp({
        create: {
          width: nativeWidth,
          height: nativeHeight,
          channels: 3,
          background: color,
        },
      })
        .composite([
          {
            input: Buffer.from(
              '<svg width="200" height="90"><rect width="200" height="90" fill="#19394d"/><text x="8" y="50" fill="white" font-size="20">Replacement</text></svg>',
            ),
            top: 20,
            left: 20,
          },
        ])
        .png()
        .toBuffer();
      const capture = await post(source + "/page-captures", {
        expectedSourceVersion,
        extent: "confirmed_page_picture",
        pngBase64: bytes.toString("base64"),
      });
      assert.equal(capture.width, nativeWidth);
      assert.equal(capture.height, nativeHeight);
      const prepared = await post(reviews, {
        expectedSourceVersion,
        expected: saved.head,
        capture,
      });
      const own = await get(reviews);
      assert.equal(own.reviewId, prepared.reviewId);
      assert.deepEqual(own.review, prepared.review);
      assert.deepEqual(own.review.baseHead, saved.head);
      assert.deepEqual(own.review.capture, capture);
      const exact = await readRaster(reviews + "/" + own.reviewId + "/raster");
      assert.equal(digest(exact), capture.rasterDigest);
      assert.notEqual(digest(exact), saved.revision.capture.rasterDigest);
      return { own, capture, exact };
    }
    const replacement = await prepare(initial, 840, 1060, "#d4e3e8");
    assert.deepEqual((await get(display)).head, initial.head);
    assert.deepEqual(await readRaster(savedRaster(initial.head)), oldBytes);
    if (mode === "review") {
      peer = await newAppContext(browser, app, "shell-researcher");
      const otherSaved = await json(await peer.request.get(display));
      assert.deepEqual(otherSaved.head, initial.head);
      assert.equal(await json(await peer.request.get(reviews)), null);
      assert.equal(
        (
          await peer.request.get(
            reviews + "/" + replacement.own.reviewId + "/raster",
          )
        ).status(),
        404,
      );
    }
    const writes = [];
    page.on("request", (request) => {
      if (
        request.method() !== "GET" &&
        /\/(?:pages|page-captures|page)(?:\/|\?|$)/u.test(request.url())
      )
        writes.push({
          url: request.url(),
          method: request.method(),
          body: request.postDataJSON(),
        });
    });
    const open = () =>
      openPageWorkspace(page, app, mode === "empty" ? "empty" : "grouped");
    await open();
    const panel = page.locator(".research-page-workspace");
    const start = panel.getByRole("button", {
      name: "Review recapture",
      exact: true,
    });
    const savedImage = panel.getByRole("img", { name: "Saved page picture" });
    const replacementImage = panel.getByRole("img", {
      name: "Replacement page picture",
    });
    const rows = panel.locator("[data-rv]");
    const progress = panel.locator('[data-f="reviewlist"] h3');
    const use = panel.getByRole("button", {
      name: `Use as revision ${initial.head.revision + 1}`,
      exact: true,
    });
    const regionIds = initial.revision.groups.flatMap((group) =>
      group.regions.map((region) => region.id),
    );
    const n = regionIds.length;
    await expect(start).toBeEnabled();
    await expect(savedImage).toBeVisible();
    await expect(replacementImage).toHaveCount(0);
    assert.equal(writes.length, 0);
    await page.screenshot({ path: path.join(directory, "pending.png") });
    await start.click();
    await expect(replacementImage).toBeVisible();
    await expect(savedImage).toHaveCount(0);
    assert.deepEqual(
      await replacementImage.evaluate((image) => [
        image.naturalWidth,
        image.naturalHeight,
      ]),
      [840, 1060],
    );
    assert.deepEqual(
      await rows.evaluateAll((elements) => elements.map((el) => el.dataset.rv)),
      regionIds,
    );
    await expect(panel.locator("[data-review-raster] svg rect")).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: "Accept", exact: true }),
    ).toHaveCount(0);
    await expect(progress).toHaveText(`Review recapture · 0 of ${n} decided`);
    const boxes = new Map();
    if (n) {
      await expect(use).toBeDisabled();
      const row = (id) => panel.locator(`[data-rv="${id}"]`);
      await row(regionIds[0])
        .getByRole("button", { name: "Remove", exact: true })
        .click();
      await expect(progress).toHaveText(`Review recapture · 1 of ${n} decided`);
      const redrawId = regionIds[1];
      const redraw = row(redrawId).getByRole("button", {
        name: "Redraw as box",
      });
      const confirm = panel.getByRole("button", { name: "Confirm redraw" });
      const draft = panel.locator("[data-review-draft]");
      const pane = panel.locator('[data-f="pane"]');
      const draw = async () => {
        await pane.evaluate((element) => {
          element.scrollTop = 0;
          element.scrollLeft = 0;
        });
        const bounds = await replacementImage.boundingBox();
        assert.ok(bounds);
        const x1 = Math.round(bounds.x + 30);
        const y1 = Math.round(bounds.y + 35);
        const x2 = Math.round(bounds.x + 130);
        const y2 = Math.round(bounds.y + 115);
        await page.mouse.move(x1, y1);
        await page.mouse.down();
        await page.mouse.move(x2, y2, { steps: 4 });
        await page.mouse.up();
        const x = Math.floor(((x1 - bounds.x) * 840) / bounds.width);
        const y = Math.floor(((y1 - bounds.y) * 1060) / bounds.height);
        const box = {
          x,
          y,
          width: Math.ceil(((x2 - bounds.x) * 840) / bounds.width) - x,
          height: Math.ceil(((y2 - bounds.y) * 1060) / bounds.height) - y,
        };
        for (const [key, value] of Object.entries(box))
          await expect(draft).toHaveAttribute(key, String(value));
        return box;
      };
      await redraw.click();
      await expect(confirm).toBeDisabled();
      await draw();
      await expect(progress).toHaveText(`Review recapture · 1 of ${n} decided`);
      await page.keyboard.press("Escape");
      await expect(draft).toHaveCount(0);
      await expect(progress).toHaveText(`Review recapture · 1 of ${n} decided`);
      await redraw.click();
      await panel.getByRole("button", { name: "100%", exact: true }).click();
      const box = await draw();
      await confirm.click();
      boxes.set(redrawId, box);
      await expect(
        panel.locator(`[data-review-confirmed="${redrawId}"]`),
      ).toHaveAttribute("width", String(box.width));
      await expect(progress).toHaveText(`Review recapture · 2 of ${n} decided`);
      await panel.getByRole("button", { name: "Fit", exact: true }).click();
      for (const id of regionIds.slice(2))
        await row(id)
          .getByRole("button", { name: "Remove", exact: true })
          .click();
      await expect(progress).toHaveText(
        `Review recapture · ${n} of ${n} decided`,
      );
    }
    await expect(use).toBeEnabled();
    assert.equal(writes.length, 0);
    await page.screenshot({ path: path.join(directory, "decided.png") });
    const savedResponse = page.waitForResponse(
      (response) =>
        response.url() === refresh && response.request().method() === "POST",
    );
    await use.click();
    const receipt = await json(await savedResponse);
    assert.equal(receipt.head.revision, initial.head.revision + 1);
    assert.deepEqual(receipt.revision.capture, replacement.capture);
    const expectedGroups = initial.revision.groups.map((group) => ({
      id: group.id,
      name: group.name,
      regions: group.regions.flatMap((region) =>
        boxes.has(region.id)
          ? [
              {
                id: region.id,
                kind: "box",
                shape: "box",
                box: boxes.get(region.id),
              },
            ]
          : [],
      ),
    }));
    assert.deepEqual(receipt.revision.groups, expectedGroups);
    await expect(savedImage).toBeVisible();
    await expect(replacementImage).toHaveCount(0);
    await expect
      .poll(async () =>
        savedImage.evaluate((image) => [
          image.naturalWidth,
          image.naturalHeight,
        ]),
      )
      .toEqual([840, 1060]);
    await expect(start).toHaveCount(0);
    const after = await get(display);
    assert.deepEqual(after.head, receipt.head);
    assert.deepEqual(after.revision.groups, expectedGroups);
    assert.deepEqual(after.pendingCapture, initial.pendingCapture);
    assert.equal(await get(reviews), null);
    assert.equal(
      (
        await context.request.get(
          reviews + "/" + replacement.own.reviewId + "/raster",
        )
      ).status(),
      404,
    );
    assert.deepEqual(await readRaster(savedRaster(initial.head)), oldBytes);
    assert.deepEqual(
      await readRaster(savedRaster(after.head)),
      replacement.exact,
    );
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.action, "save");
    await page.screenshot({ path: path.join(directory, "saved.png") });
    await open(); // a fresh page workspace and server read, not retained state
    await expect(savedImage).toBeVisible();
    await expect(start).toHaveCount(0);
    assert.deepEqual(
      await savedImage.evaluate((image) => [
        image.naturalWidth,
        image.naturalHeight,
      ]),
      [840, 1060],
    );

    // Discard an independently prepared replacement after reopening the Page.
    const discard = await prepare(after, 740, 960, "#dfd7ba");
    await open();
    await expect(start).toBeEnabled();
    await start.click();
    await expect(replacementImage).toBeVisible();
    const cancelResponse = page.waitForResponse(
      (response) =>
        response.url() === refresh && response.request().method() === "POST",
    );
    await panel
      .getByRole("button", { name: "Discard recapture", exact: true })
      .click();
    assert.deepEqual(await json(await cancelResponse), { cancelled: true });
    await expect(savedImage).toBeVisible();
    await expect(start).toHaveCount(0);
    assert.deepEqual(await get(display), after);
    assert.equal(await get(reviews), null);
    assert.equal(
      (
        await context.request.get(
          reviews + "/" + discard.own.reviewId + "/raster",
        )
      ).status(),
      404,
    );
    assert.deepEqual(
      await readRaster(savedRaster(after.head)),
      replacement.exact,
    );
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1].body, {
      action: "cancel",
      reviewId: discard.own.reviewId,
    });
    await open();
    await expect(savedImage).toBeVisible();
    await expect(start).toHaveCount(0);
    assert.deepEqual(
      await savedImage.evaluate((image) => [
        image.naturalWidth,
        image.naturalHeight,
      ]),
      [840, 1060],
    );
    await page.screenshot({ path: path.join(directory, "discarded.png") });
    results.push({
      width,
      height,
      mode,
      pass: true,
      initialHead: initial.head,
      savedHead: after.head,
      decisions: writes[0].body.decisions,
      peerChecked: !!peer,
      writeCount: writes.length,
    });
    console.log(`${width}x${height} ${mode}: PASS`);
  } finally {
    await peer?.close();
    await context?.close();
    await app.stop();
  }
}

try {
  for (const [width, height] of [
    [1280, 800],
    [1024, 768],
  ]) {
    for (const mode of ["review", "empty"]) await exercise(width, height, mode);
  }
} finally {
  await browser.close();
  await mkdir(evidence, { recursive: true });
  await writeFile(
    path.join(evidence, "report.json"),
    JSON.stringify({ platform: platform(), results }, null, 2) + "\n",
  );
}
