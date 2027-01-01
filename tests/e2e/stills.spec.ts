import {
  sourceSnapshotRows,
  itemSnapshotRows,
} from "../fixtures/catalog-snapshot.ts";
import { expect, test, type Page, type Route } from "@playwright/test";
import sharp from "sharp";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const ownerId = "019fbb95-cd76-7920-93fa-e23ba755ee36";
const parentId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const childId = "019fbb95-cd76-7920-93fa-e23ba755ee45";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const secondSourceId = "019fbb95-cd76-7920-93fa-e23ba755ee46";
const noUrlSourceId = "019fbb95-cd76-7920-93fa-e23ba755ee47";
const referenceSourceId = "019fbb95-cd76-7920-93fa-e23ba755ee48";
const pageA = "https://example.org/page-a";
const pageB = "https://example.org/page-b";
const now = "2026-11-20T12:00:00.000Z";

type Crop = { x: number; y: number; width: number; height: number };

function item(id: string, title: string, itemSourceId = sourceId) {
  return {
    id,
    kind: "still",
    projectId,
    sourceId: itemSourceId,
    createdBy: ownerId,
    notes: "",
    topics: ["Research", "Synthetic"],
    content: {
      title,
      credit: "Fixture photographer",
      licence: "CC BY 4.0",
      usageNote: "Generated test image",
    },
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

async function savedImage() {
  // A tall, already-kept image produces substantial horizontal letterboxing
  // under object-fit: contain. No external image URLs or real account data.
  const pixels = Buffer.alloc(100 * 300 * 4);
  for (let y = 0; y < 300; y++) {
    for (let x = 0; x < 100; x++) {
      const index = (y * 100 + x) * 4;
      pixels[index] = x < 50 ? 235 : 25;
      pixels[index + 1] = y < 150 ? 90 : 200;
      pixels[index + 2] = 40;
      pixels[index + 3] = 255;
    }
  }
  return sharp(pixels, { raw: { width: 100, height: 300, channels: 4 } })
    .png()
    .toBuffer();
}

async function connectSavedStill(
  page: Page,
  options: {
    failFirstSave?: boolean;
    pagePictures?: boolean;
    byReference?: boolean;
    readManifest?: (route: Route) => Promise<void>;
  } = {},
) {
  const bytes = await savedImage();
  const writes: Array<{
    idempotencyKey: string;
    crop: Crop;
    [key: string]: unknown;
  }> = [];
  const pictureWrites: Array<Record<string, unknown>> = [];
  let cropSaved = false;
  const sources = [
    { id: sourceId, title: "Page A", url: pageA },
    { id: secondSourceId, title: "Page B", url: pageB },
    { id: noUrlSourceId, title: "Page without URL" },
  ].map(({ id, title, url }) => ({
    id,
    projectId,
    kind: "web_page",
    bibliography: {
      title: { value: title, state: "confirmed" },
      ...(url ? { url: { value: url, state: "confirmed" } } : {}),
    },
    details: {},
    version: 1,
  }));
  await page.route("**/cloud-api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/cloud-api", "");
    if (path === "/api/projects")
      return route.fulfill({
        json: [
          {
            id: projectId,
            name: "Fixture project",
            description: "",
            kind: "shared",
            visibility: "invitation_only",
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
    if (path === `/api/projects/${projectId}/items/snapshot`)
      return route.fulfill({
        json: itemSnapshotRows([
          ...(cropSaved ? [item(childId, "Synthetic saved still crop")] : []),
          item(
            parentId,
            "Synthetic saved still",
            options.byReference ? referenceSourceId : sourceId,
          ),
        ]),
      });
    if (path === `/api/projects/${projectId}/sources/snapshot`)
      return route.fulfill({
        json: sourceSnapshotRows(options.pagePictures ? sources : []),
      });
    if (path === `/api/projects/${projectId}/items`)
      return route.fulfill({
        json: [
          // Newest first, as the API lists a saved crop once it exists.
          ...(cropSaved ? [item(childId, "Synthetic saved still crop")] : []),
          item(
            parentId,
            "Synthetic saved still",
            options.byReference ? referenceSourceId : sourceId,
          ),
        ],
      });
    if (path === `/api/projects/${projectId}/items/${childId}` && cropSaved)
      return route.fulfill({
        json: item(childId, "Synthetic saved still crop"),
      });
    if (path === `/api/projects/${projectId}/items/${parentId}`)
      return route.fulfill({
        json: item(
          parentId,
          "Synthetic saved still",
          options.byReference ? referenceSourceId : sourceId,
        ),
      });
    if (
      options.readManifest &&
      path === `/api/projects/${projectId}/stills/${parentId}/assets` &&
      request.method() === "GET"
    )
      return options.readManifest(route);
    if (options.byReference && path.includes("/stills/"))
      // By-reference images have no retained still assets.
      return route.fulfill({
        status: 404,
        json: {
          error: { code: "missing", message: "No asset", retryable: false },
        },
      });
    if (
      options.byReference &&
      path ===
        `/api/projects/${projectId}/local-files/${referenceSourceId}/thumbnail`
    )
      return route.fulfill({ body: bytes, contentType: "image/png" });
    if (
      options.byReference &&
      path === `/api/projects/${projectId}/sources/${referenceSourceId}`
    )
      return route.fulfill({
        json: {
          id: referenceSourceId,
          projectId,
          kind: "image",
          bibliography: {
            title: { value: "Image from this Mac", state: "confirmed" },
          },
          details: {
            localFile: {
              sha256: "a".repeat(64),
              byteSize: 1000,
              format: "png",
            },
            width: 100,
            height: 300,
          },
          version: 1,
        },
      });
    if (path === `/api/projects/${projectId}/item-count`)
      return route.fulfill({ json: { total: 1 } });
    if (path === `/api/projects/${projectId}/source-counts`)
      return route.fulfill({
        json: { visible: options.pagePictures ? sources.length : 0, hidden: 0 },
      });
    if (path === `/api/projects/${projectId}/sources`)
      return route.fulfill({
        json: options.pagePictures
          ? sources.map((source) =>
              new URL(request.url()).searchParams.get("includeLoggedCounts") ===
              "true"
                ? {
                    ...source,
                    loggedCounts:
                      source.id ===
                      (options.byReference ? referenceSourceId : sourceId)
                        ? [{ kind: "still", count: 1 }]
                        : [],
                  }
                : source,
            )
          : [],
      });
    if (
      path === `/api/projects/${projectId}/stills/from-page-picture` &&
      request.method() === "POST" &&
      options.pagePictures
    ) {
      const body = await new Response(
        new Uint8Array(request.postDataBuffer()!),
        {
          headers: { "content-type": request.headers()["content-type"]! },
        },
      ).formData();
      const metadata = JSON.parse(String(body.get("metadata")));
      pictureWrites.push(metadata);
      return route.fulfill({
        status: 201,
        json: {
          ...item(childId, metadata.title),
          sourceId: metadata.sourceId,
        },
      });
    }
    if (path === `/api/projects/${projectId}/sources/${sourceId}`)
      return route.fulfill({
        status: 404,
        json: {
          error: { code: "missing", message: "Not present", retryable: false },
        },
      });
    if (
      path === `/api/projects/${projectId}/stills/${parentId}/crop` &&
      request.method() === "POST"
    ) {
      writes.push(request.postDataJSON());
      if (options.failFirstSave && writes.length === 1)
        return route.fulfill({
          status: 503,
          json: {
            error: {
              code: "retry",
              message: "Temporary storage failure",
              retryable: true,
            },
          },
        });
      cropSaved = true;
      return route.fulfill({
        status: 201,
        json: item(childId, "Synthetic saved still crop"),
      });
    }
    if (
      path.startsWith(`/api/projects/${projectId}/stills/`) &&
      path.endsWith("/assets/display")
    ) {
      return route.fulfill({ body: bytes, contentType: "image/png" });
    }
    if (
      path.startsWith(`/api/projects/${projectId}/stills/`) &&
      path.endsWith("/assets/thumbnail")
    )
      return route.fulfill({ body: bytes, contentType: "image/png" });
    return route.fulfill({
      status: 404,
      json: {
        error: {
          code: "not_found",
          message: "Fixture route unavailable",
          retryable: false,
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByLabel("Development session credential")
    .fill(`Bearer ${ownerId}|fixture:web`);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByLabel("Target project")).toHaveValue(projectId);
  await page.getByRole("button", { name: "Open stills" }).click();
  await page
    .getByRole("button", { name: /Synthetic saved still/ })
    .first()
    .click();
  return { writes, pictureWrites };
}

for (const outcome of ["failure", "success"] as const) {
  test(`Page picture keeps its citation while the manifest is pending, then ${outcome === "failure" ? "keeps it after failure" : "uses the captured URL on success"}`, async ({
    page,
  }) => {
    let manifestRequested = false;
    let releaseManifest!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    });
    const capturedUrl = "https://example.org/captured-page";
    const asset = {
      versionId: "fixture-v1",
      sha256: "a".repeat(64),
      byteCount: 1,
      mimeType: "image/png",
      width: 100,
      height: 300,
    };
    try {
      await connectSavedStill(page, {
        pagePictures: true,
        readManifest: async (route) => {
          manifestRequested = true;
          await deferred;
          if (outcome === "failure")
            return route.fulfill({
              status: 503,
              json: {
                error: {
                  code: "retry",
                  message: "Temporary storage failure",
                  retryable: true,
                },
              },
            });
          return route.fulfill({
            json: {
              assets: { original: asset, display: asset, thumbnail: asset },
              provenance: {
                kind: "page_picture",
                inputSha256: asset.sha256,
                pageUrl: capturedUrl,
              },
            },
          });
        },
      });
      await expect.poll(() => manifestRequested).toBe(true);
      const link = page.getByRole("link", {
        name: "Open source link",
        exact: true,
      });
      const warning = page.getByText("Saved picture provenance unavailable.");
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href", pageA);
      await expect(warning).toHaveCount(0);
      releaseManifest();
      if (outcome === "failure") {
        await expect(warning).toBeVisible();
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute("href", pageA);
      } else {
        await expect(link).toHaveAttribute("href", capturedUrl);
        await expect(warning).toHaveCount(0);
      }
    } finally {
      releaseManifest();
    }
  });
}

test("Page picture replaces automatic provenance but preserves manual URL and resets drafts", async ({
  page,
}) => {
  test.setTimeout(120_000); // Three generated image saves and draft resets on slower CI hosts.
  const { pictureWrites } = await connectSavedStill(page, {
    pagePictures: true,
  });
  const form = page.locator(".stills-import-panel");
  const source = form.getByLabel("Existing web-page source");
  const url = form.getByLabel("Page URL (optional)");
  async function startPicture() {
    await form.getByRole("tab", { name: "Page picture" }).click();
    await source.selectOption(sourceId);
    await expect(url).toHaveValue(pageA);
  }
  async function savePicture(title: string) {
    await form.getByLabel("Title", { exact: true }).fill(title);
    await form.getByLabel("Image file").setInputFiles({
      name: "generated.png",
      mimeType: "image/png",
      buffer: await savedImage(),
    });
    await form.getByRole("button", { name: "Save new still" }).click();
    await expect(form.getByRole("status")).toHaveText(/Still saved/);
  }

  await startPicture();
  await source.selectOption(secondSourceId);
  await savePicture("Switched picture");
  expect(pictureWrites[0]).toMatchObject({
    sourceId: secondSourceId,
    pageUrl: pageB,
  });

  await startPicture();
  await source.selectOption(noUrlSourceId);
  await expect(url).toHaveValue("");
  await savePicture("No URL picture");
  expect(pictureWrites[1]).toMatchObject({ sourceId: noUrlSourceId });
  expect(pictureWrites[1]).not.toHaveProperty("pageUrl");

  await startPicture();
  const manual = "https://example.org/manual";
  await url.fill(manual);
  await source.selectOption(secondSourceId);
  await expect(url).toHaveValue(manual);
  await savePicture("Manual picture");
  expect(pictureWrites[2]).toMatchObject({
    sourceId: secondSourceId,
    pageUrl: manual,
  });

  await startPicture();
  await url.fill(manual);
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await startPicture();
  await source.selectOption(secondSourceId);
  await expect(url).toHaveValue(pageB);
});

function coordinates(page: Page) {
  const editor = page.locator(".stills-import-panel");
  return {
    left: editor.getByRole("spinbutton", { name: "Left (x)" }),
    top: editor.getByRole("spinbutton", { name: "Top (y)" }),
    width: editor.getByRole("spinbutton", { name: "Width" }),
    height: editor.getByRole("spinbutton", { name: "Height" }),
  };
}

async function expectCrop(page: Page, expected: Crop, tolerance = 0.015) {
  const wanted = [expected.x, expected.y, expected.width, expected.height];
  await expect
    .poll(async () => {
      const { numeric, css } = await page
        .locator(".stills-crop-editor")
        .evaluate((editor) => {
          const numeric = Array.from(
            editor.querySelectorAll<HTMLInputElement>(
              ".stills-crop-coordinates input",
            ),
          ).map((input) => Number(input.value));
          const box = editor.querySelector<HTMLElement>(".stills-crop-box");
          const css = box
            ? [
                box.style.left,
                box.style.top,
                box.style.width,
                box.style.height,
              ].map((value) => parseFloat(value) / 100)
            : [];
          return { numeric, css };
        });
      return (
        numeric.length === 4 &&
        css.length === 4 &&
        numeric.every((value, i) => Math.abs(value - wanted[i]!) < tolerance) &&
        css.every((value, i) => Math.abs(value - numeric[i]!) < 0.00001)
      );
    })
    .toBe(true);
}

test("Tab reaches all four crop handles and arrows resize around the opposite corner", async ({
  page,
}) => {
  await connectSavedStill(page);
  await page.getByRole("button", { name: "Crop this still" }).click();
  await expect(page.locator(".stills-crop-surface")).toBeVisible();
  await expectCrop(page, { x: 0, y: 0, width: 1, height: 1 });
  await page.getByLabel("Usage note (optional)").focus();
  const cases = [
    {
      name: "top left",
      xKey: "ArrowRight",
      yKey: "ArrowDown",
      horizontal: { x: 0.01, y: 0, width: 0.99, height: 1 },
      vertical: { x: 0.01, y: 0.01, width: 0.99, height: 0.99 },
    },
    {
      name: "top right",
      xKey: "ArrowLeft",
      yKey: "ArrowDown",
      horizontal: { x: 0.01, y: 0.01, width: 0.98, height: 0.99 },
      vertical: { x: 0.01, y: 0.02, width: 0.98, height: 0.98 },
    },
    {
      name: "bottom left",
      xKey: "ArrowRight",
      yKey: "ArrowUp",
      horizontal: { x: 0.02, y: 0.02, width: 0.97, height: 0.98 },
      vertical: { x: 0.02, y: 0.02, width: 0.97, height: 0.97 },
    },
    {
      name: "bottom right",
      xKey: "ArrowLeft",
      yKey: "ArrowUp",
      horizontal: { x: 0.02, y: 0.02, width: 0.96, height: 0.97 },
      vertical: { x: 0.02, y: 0.02, width: 0.96, height: 0.96 },
    },
  ];
  for (const { name, xKey, yKey, horizontal, vertical } of cases) {
    await page.keyboard.press("Tab");
    const handle = page.getByRole("group", {
      name: `Resize ${name} crop corner with arrow keys`,
    });
    await expect(handle).toBeFocused();
    await page.keyboard.press(xKey);
    await expectCrop(page, horizontal, 0.000001);
    await page.keyboard.press(yKey);
    await expectCrop(page, vertical, 0.000001);
  }
  await page.keyboard.press("Tab");
  await expect(coordinates(page).left).toBeFocused();
});

async function drag(
  page: Page,
  a: [number, number],
  b: [number, number],
  surface: { x: number; y: number; width: number; height: number },
) {
  await page.mouse.move(
    surface.x + a[0] * surface.width,
    surface.y + a[1] * surface.height,
  );
  await page.mouse.down();
  await page.mouse.move(
    surface.x + b[0] * surface.width,
    surface.y + b[1] * surface.height,
    { steps: 6 },
  );
  await page.mouse.up();
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`draw, move and corner-resize a contained saved still; keyboard and failed-save retry use one crop at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    test.setTimeout(90_000); // Real browser image decode and gestures on slower CI hosts.
    const { writes } = await connectSavedStill(page, { failFirstSave: true });
    await page.getByRole("button", { name: "Crop this still" }).click();
    const surface = page.locator(".stills-crop-surface");
    await expect(surface).toBeVisible();
    await surface.scrollIntoViewIfNeeded();
    const image = page.locator(".stills-crop-preview img");
    const imageBox = (await image.boundingBox())!;
    const bounds = (await surface.boundingBox())!;
    expect(bounds.width).toBeLessThan(imageBox.width / 2);
    expect(bounds.x - imageBox.x).toBeGreaterThan(60);
    expect(
      Math.abs(bounds.x + bounds.width / 2 - (imageBox.x + imageBox.width / 2)),
    ).toBeLessThan(2);
    await expectCrop(page, { x: 0, y: 0, width: 1, height: 1 });

    await drag(page, [0.1, 0.2], [0.6, 0.65], bounds);
    await expectCrop(page, { x: 0.1, y: 0.2, width: 0.5, height: 0.45 });
    await drag(page, [0.3, 0.4], [0.4, 0.45], bounds);
    await expectCrop(page, { x: 0.2, y: 0.25, width: 0.5, height: 0.45 });
    await drag(page, [0.7, 0.7], [0.8, 0.78], bounds);
    await expectCrop(page, { x: 0.2, y: 0.25, width: 0.6, height: 0.53 });

    // Browser number-input arrow editing and the rectangle share React state.
    const width = coordinates(page).width;
    await width.focus();
    await width.press("ArrowDown");
    await expectCrop(page, { x: 0.2, y: 0.25, width: 0.59, height: 0.53 });
    expect(
      await page
        .locator(".stills-import-panel")
        .evaluate((form) => (form as HTMLFormElement).checkValidity()),
    ).toBe(true);
    await page.getByRole("button", { name: "Save cropped still" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Temporary storage failure" }),
    ).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      title: "Synthetic saved still crop",
      topics: ["Research", "Synthetic"],
      credit: "Fixture photographer",
      licence: "CC BY 4.0",
      usageNote: "Generated test image",
    });
    expect(writes[0]).not.toHaveProperty("pageUrl");
    await expectCrop(page, { x: 0.2, y: 0.25, width: 0.59, height: 0.53 });
    await page.getByRole("button", { name: "Save cropped still" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Still saved" }),
    ).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes[0]).toEqual(writes[1]);
    expect(writes[1]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/u);
    for (const key of ["x", "y", "width", "height"] as const)
      expect(writes[1]!.crop[key]).toBeCloseTo(
        { x: 0.2, y: 0.25, width: 0.59, height: 0.53 }[key],
        2,
      );
    await expect(
      page.getByRole("button", { name: /Synthetic saved still crop/ }).first(),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("button", { name: /Synthetic saved still/ }).first(),
    ).toBeVisible();
  });
}

test("off-center resize handle grab preserves crop and saves only the pointer displacement", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { writes } = await connectSavedStill(page, { failFirstSave: true });
  await page.getByRole("button", { name: "Crop this still" }).click();
  const surface = page.locator(".stills-crop-surface");
  await expect(surface).toBeVisible();
  await surface.scrollIntoViewIfNeeded();
  const fields = coordinates(page);
  await fields.width.fill("0.5");
  await fields.height.fill("0.5");
  await fields.left.fill("0.25");
  await fields.top.fill("0.25");
  const original = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
  await expectCrop(page, original, 0.000001);

  const grab = async () => {
    const handle = surface.locator('[data-crop-corner="nw"]');
    await handle.scrollIntoViewIfNeeded();
    const box = (await handle.boundingBox())!;
    const x = Math.round(box.x + box.width - 3);
    const y = Math.round(box.y + box.height - 3);
    expect(
      await handle.evaluate(
        (element, point) =>
          element.contains(document.elementFromPoint(point.x, point.y)),
        { x, y },
      ),
    ).toBe(true);
    await page.mouse.move(x, y);
    await page.mouse.down();
    return { x, y };
  };

  await grab();
  await page.mouse.up();
  await expectCrop(page, original, 0.000001);

  // Scrolling changes the raster's client position, not the held pointer.
  await grab();
  const beforeScroll = (await surface.boundingBox())!;
  await surface.evaluate((element) => {
    for (
      let parent = element.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (parent.scrollHeight <= parent.clientHeight) continue;
      const before = parent.scrollTop;
      parent.scrollTop += 20;
      if (parent.scrollTop === before) parent.scrollTop -= 20;
      if (parent.scrollTop !== before) return;
    }
    window.scrollBy(0, window.scrollY > 20 ? -20 : 20);
  });
  await expect
    .poll(async () =>
      Math.abs((await surface.boundingBox())!.y - beforeScroll.y),
    )
    .toBeGreaterThan(10);
  await page.mouse.up();
  await expectCrop(page, original, 0.000001);

  await page.getByRole("button", { name: "Save cropped still" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Temporary storage failure" }),
  ).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]!.crop).toEqual(original);

  const start = await grab();
  const bounds = await surface.evaluate((element) => ({
    width: parseFloat(element.style.width),
    height: parseFloat(element.style.height),
  }));
  const dx = 4 / bounds.width;
  const dy = 5 / bounds.height;
  await page.mouse.move(start.x + 4, start.y + 5, { steps: 2 });
  await page.mouse.up();
  const expected = {
    x: original.x + dx,
    y: original.y + dy,
    width: original.width - dx,
    height: original.height - dy,
  };
  await expectCrop(page, expected, 0.000001);
  await page.getByRole("button", { name: "Save cropped still" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Still saved" }),
  ).toBeVisible();
  expect(writes).toHaveLength(2);
  for (const key of ["x", "y", "width", "height"] as const)
    expect(writes[1]!.crop[key]).toBeCloseTo(expected[key], 6);
  await expect(
    page.locator(".stills-list-item").filter({
      has: page.getByText("Synthetic saved still", { exact: true }),
    }),
  ).toBeVisible();
});

test("outward-offset northwest grab can save a crop at both raster edges", async ({
  page,
}) => {
  const { writes } = await connectSavedStill(page);
  await page.getByRole("button", { name: "Crop this still" }).click();
  const surface = page.locator(".stills-crop-surface");
  await expect(surface).toBeVisible();
  const fields = coordinates(page);
  await fields.width.fill("0.5");
  await fields.height.fill("0.5");
  await fields.left.fill("0.25");
  await fields.top.fill("0.25");
  const handle = surface.locator('[data-crop-corner="nw"]');
  await handle.scrollIntoViewIfNeeded();
  const bounds = (await surface.boundingBox())!;
  const x = Math.ceil(bounds.x + bounds.width * 0.25 - 4);
  const y = Math.ceil(bounds.y + bounds.height * 0.25 - 4);
  expect(
    await handle.evaluate(
      (element, point) =>
        element.contains(document.elementFromPoint(point.x, point.y)),
      { x, y },
    ),
  ).toBe(true);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(
    Math.floor(x - bounds.width * 0.25),
    Math.floor(y - bounds.height * 0.25),
    { steps: 4 },
  );
  await page.mouse.up();
  await expectCrop(page, { x: 0, y: 0, width: 0.75, height: 0.75 }, 0.000001);
  await page.getByRole("button", { name: "Save cropped still" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Still saved" }),
  ).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]!.crop).toEqual({ x: 0, y: 0, width: 0.75, height: 0.75 });
});

test("tiny drag, cancel and unavailable kept image cannot submit a crop", async ({
  page,
}) => {
  const { writes } = await connectSavedStill(page);
  await page.getByRole("button", { name: "Crop this still" }).click();
  const surface = page.locator(".stills-crop-surface");
  await surface.scrollIntoViewIfNeeded();
  const bounds = (await surface.boundingBox())!;
  await drag(page, [0.3, 0.4], [0.301, 0.401], bounds);
  await expectCrop(page, { x: 0, y: 0, width: 1, height: 1 });
  await drag(page, [0.2, 0.25], [0.6, 0.8], bounds);
  await expectCrop(page, { x: 0.2, y: 0.25, width: 0.4, height: 0.55 });
  await page.getByRole("button", { name: "Cancel crop" }).click();
  await expect(
    page.getByRole("heading", { name: "Save a new still" }),
  ).toBeVisible();
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Crop this still" }).click();
  await expectCrop(page, { x: 0, y: 0, width: 1, height: 1 });

  // A failed authenticated display load never falls back to an external image.
  const bad = page.locator(".stills-crop-preview");
  await page.route(
    `**/cloud-api/api/projects/${projectId}/stills/${parentId}/assets/display`,
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: "gone", message: "Gone", retryable: false } },
      }),
  );
  await page.getByRole("button", { name: "Close stills" }).click();
  await page.getByRole("button", { name: "Open stills" }).click();
  await page
    .getByRole("button", { name: /Synthetic saved still/ })
    .first()
    .click();
  await expect(page.getByText("Saved preview unavailable")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Crop this still" }),
  ).toBeDisabled();
  await expect(bad.locator(".stills-crop-surface")).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test("shows a by-reference image from its local-file thumbnail and offers no crop", async ({
  page,
}) => {
  await connectSavedStill(page, { byReference: true });
  await expect(page.getByLabel("Thumbnail unavailable")).toHaveCount(0);
  await expect(page.locator(".stills-thumbnail-image").first()).toBeVisible();
  await expect(page.getByAltText("Synthetic saved still")).toBeVisible();
  await expect(page.getByText("Saved preview unavailable")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Crop this still" }),
  ).toHaveCount(0);
});
