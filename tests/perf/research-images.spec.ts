import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  LibraryItemSchema,
  OwnHomeOpeningModesSchema,
  type LibraryItem,
} from "@research-video/contracts";
import { buildLargeProject, now, projectId } from "./fixtures/large-project.ts";
import { generatedRaster } from "./fixtures/image-raster.ts";
import { createRouteModel } from "./fixtures/routes.ts";
import { PERF_ORIGIN, VIEWPORT } from "./measurement.ts";

const otherProjectId = "019fbd01-1c70-72ea-8dbc-000000069901";
const rowCount = 30;
const alt = "Generated textured still";
const samples = 5;
const latencyMs = 120;

function fixture() {
  const large = buildLargeProject(699);
  const sources = large.sources.filter((s) => s.kind === "offline").slice(0, 2);
  const quotes = large.quotes.slice(0, rowCount).map((quote, i) =>
    LibraryItemSchema.parse({
      ...quote,
      kind: "still",
      sourceId: sources[i % 2]!.id,
      content: { title: `Generated still ${i + 1}` },
    }),
  );
  return { ...large, sources, quotes, quoteCounts: new Map<string, number>() };
}

function twoFrames(page: Page) {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function geometry(page: Page) {
  return page.locator("[data-row]").evaluateAll((rows) =>
    rows.map((row) => {
      const box = row.getBoundingClientRect();
      return {
        id: row.getAttribute("data-row"),
        width: box.width,
        height: box.height,
      };
    }),
  );
}

type RequestRecord = {
  path: string;
  revision: number;
  bytes: number;
  delivered: boolean;
};

function summarize(records: RequestRecord[]) {
  const identities = new Set(
    records.map((record) => `${record.path}@${record.revision}`),
  );
  return {
    requests: records.length,
    duplicateRequests: records.length - identities.size,
    bytes: records
      .filter((r) => r.delivered)
      .reduce((sum, r) => sum + r.bytes, 0),
  };
}

type StageReport = ReturnType<typeof summarize> & {
  decodeCalls: number;
  visiblePaintMs: number;
};
type SampleReport = Record<
  | "initial"
  | "scroll"
  | "openDetail"
  | "reopenDetail"
  | "switchSource"
  | "reopenList"
  | "revision"
  | "switchProject",
  StageReport
> & { total: ReturnType<typeof summarize> };

function percentile(values: number[], p: number) {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.ceil(p * ordered.length) - 1]!;
}

test("generated Library pictures: requests, decode calls, visible paint and geometry", async ({
  browser,
}, testInfo) => {
  const mode = process.env.VERA_IMAGE_VARIANT;
  expect(["baseline", "candidate"]).toContain(mode);
  const thumbnail = generatedRaster(320, 180);
  const updatedThumbnail = generatedRaster(320, 180, 700);
  const display = generatedRaster(1280, 720);
  const asset = (bytes: Buffer, width: number, height: number) => ({
    versionId: "fixture-v1",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteCount: bytes.length,
    mimeType: "image/png",
    width,
    height,
  });
  const manifest = {
    assets: {
      original: asset(display, 1280, 720),
      display: asset(display, 1280, 720),
      thumbnail: asset(thumbnail, 320, 180),
    },
    provenance: {
      kind: "file",
      altText: alt,
      inputSha256: createHash("sha256").update(display).digest("hex"),
    },
  };
  const base = fixture();
  const reports: SampleReport[] = [];
  for (let sample = 0; sample < samples; sample++) {
    let items: LibraryItem[] = base.quotes;
    const otherItems = base.quotes.map((item) => ({
      ...item,
      content: {
        title: `Other project ${item.kind === "still" ? item.content.title : ""}`,
      },
    })) as LibraryItem[];
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      serviceWorkers: "block",
    });
    const records: RequestRecord[] = [];
    const blocked: string[] = [];
    const errors: string[] = [];
    let pending = 0;
    try {
      await context.addInitScript(() => {
        let decodes = 0;
        const original = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = function () {
          if (this.src.startsWith("blob:")) decodes++;
          return original.call(this);
        };
        Object.defineProperty(window, "__fixtureImageDecodes", {
          get: () => decodes,
        });
      });
      await context.routeWebSocket("**/*", async (socket) => {
        blocked.push(`WebSocket ${socket.url()}`);
        await socket.close();
      });
      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const method = request.method();
        const other = url.pathname.startsWith(
          `/cloud-api/api/projects/${otherProjectId}/`,
        );
        const project = other ? otherProjectId : projectId;
        const scope = `/cloud-api/api/projects/${project}/`;
        const resource = url.pathname.startsWith(scope)
          ? url.pathname.slice(scope.length)
          : "";
        const modelItems = other ? otherItems : items;
        const scoped = createRouteModel(
          { ...base, quotes: modelItems },
          PERF_ORIGIN,
        );
        const scopedUrl = new URL(url);
        if (other)
          scopedUrl.pathname = scopedUrl.pathname.replace(
            otherProjectId,
            projectId,
          );
        const remap = (value: unknown) =>
          other
            ? (JSON.parse(
                JSON.stringify(value).replaceAll(projectId, otherProjectId),
              ) as unknown)
            : value;
        if (url.origin !== PERF_ORIGIN || url.username || url.password) {
          blocked.push(`${method} ${url.href}`);
          return route.abort("blockedbyclient");
        }
        if (resource === "library/seen" && method === "POST" && !url.search)
          return route.fulfill({ json: { previousSeenAt: null, seenAt: now } });
        const image =
          /^stills\/([^/]+)\/assets(?:\/(thumbnail|display))?$/.exec(resource);
        if (method === "GET" && !url.search && image) {
          const item = modelItems.find((row) => row.id === image[1]);
          if (item) {
            if (!image[2]) return route.fulfill({ json: manifest });
            const bytes =
              image[2] === "display"
                ? display
                : item.version > 1
                  ? updatedThumbnail
                  : thumbnail;
            const record = {
              path: url.pathname,
              revision: item.version,
              bytes: bytes.length,
              delivered: false,
            };
            records.push(record);
            pending++;
            try {
              await new Promise((resolve) => setTimeout(resolve, latencyMs));
              await route.fulfill({
                contentType: "image/png",
                body: bytes,
                headers: { "cache-control": "no-store" },
              });
              record.delivered = true;
            } catch {
              // Leaving a viewport is allowed to cancel a scheduled image.
            } finally {
              pending--;
            }
            return;
          }
        }
        const detail = /^items\/([^/]+)$/.exec(resource);
        if (method === "GET" && detail) {
          const item = modelItems.find((row) => row.id === detail[1]);
          if (item) return route.fulfill({ json: remap(item) });
        }
        const decision = scoped({
          url: scopedUrl.href,
          method,
          body: request.postData(),
        });
        if (decision.kind === "asset") return route.continue();
        if (decision.kind === "blocked") {
          blocked.push(`${method} ${url.href}: ${decision.reason}`);
          return route.abort("blockedbyclient");
        }
        if (
          url.pathname === "/cloud-api/api/projects" &&
          Array.isArray(decision.json)
        ) {
          const first = decision.json[0];
          return route.fulfill({
            json: [
              first,
              { ...first, id: otherProjectId, name: "Other image project" },
            ],
          });
        }
        if (
          url.pathname === "/cloud-api/api/home/opening-modes" &&
          method === "GET" &&
          !url.search
        ) {
          const modes = OwnHomeOpeningModesSchema.parse(decision.json);
          return route.fulfill({
            status: decision.status,
            json: OwnHomeOpeningModesSchema.parse({
              ...modes,
              projects: [
                ...modes.projects,
                ...modes.projects.map((row) => ({
                  ...row,
                  projectId: otherProjectId,
                })),
              ],
            }),
          });
        }
        return route.fulfill({
          status: decision.status,
          json: remap(decision.json),
        });
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(PERF_ORIGIN);
      await page.locator(`[data-popen="${projectId}"]`).click();
      const libraryTab = page.locator('[data-restab="library"]');
      const sourcesTab = page.locator('[data-restab="sources"]');
      const rows = page
        .getByRole("listbox", { name: "Library items, 30 shown" })
        .getByRole("option");
      const first = rows.first();
      const last = rows.last();
      const detail = page.getByRole("region", { name: "Library item detail" });
      const decodes = () =>
        page.evaluate(
          () =>
            (window as unknown as { __fixtureImageDecodes: number })
              .__fixtureImageDecodes,
        );
      async function settled() {
        await twoFrames(page);
        await expect.poll(() => pending).toBe(0);
        await twoFrames(page);
      }
      async function stage(
        action: () => Promise<unknown>,
        painted: () => Promise<unknown>,
      ) {
        const cursor = records.length;
        const beforeDecode = await decodes();
        const start = performance.now();
        await action();
        await painted();
        await twoFrames(page);
        const visiblePaintMs = performance.now() - start;
        await settled();
        return {
          ...summarize(records.slice(cursor)),
          decodeCalls: (await decodes()) - beforeDecode,
          visiblePaintMs,
        };
      }
      const initial = await stage(
        () => libraryTab.click(),
        async () => {
          await expect(rows).toHaveCount(rowCount);
          await expect
            .poll(() =>
              rows.evaluateAll((elements) =>
                elements.every((row) =>
                  /From .+\./.test(row.getAttribute("aria-label") ?? ""),
                ),
              ),
            )
            .toBe(true);
          await expect(first.locator("img").first()).toBeVisible();
        },
      );
      expect(initial.requests).toBeGreaterThan(0);
      if (mode === "baseline") expect(initial.requests).toBe(rowCount);
      else expect(initial.requests).toBeLessThan(rowCount);
      const initialGeometry = await geometry(page);
      const scroll = await stage(
        () => last.scrollIntoViewIfNeeded(),
        async () => {
          await expect(last.locator("img").first()).toBeVisible();
        },
      );
      expect(await geometry(page)).toEqual(initialGeometry);
      await first.scrollIntoViewIfNeeded();
      await expect(first.locator("img").first()).toBeVisible();
      await settled();
      const openDetail = await stage(
        () => first.click(),
        () => expect(detail.getByRole("img", { name: alt })).toBeVisible(),
      );
      await detail.getByRole("button", { name: "Close detail" }).click();
      await expect(first).toBeFocused();
      const reopenDetail = await stage(
        () => first.click(),
        () => expect(detail.getByRole("img", { name: alt })).toBeVisible(),
      );
      await detail.getByRole("button", { name: "Close detail" }).click();
      const switchSource = await stage(
        () => rows.nth(1).click(),
        () => expect(detail.getByRole("img", { name: alt })).toBeVisible(),
      );
      await detail.getByRole("button", { name: "Close detail" }).click();
      await sourcesTab.click();
      const reopenList = await stage(
        () => libraryTab.click(),
        () => expect(first.locator("img").first()).toBeVisible(),
      );
      const previousThumbnail = await first
        .locator("img")
        .first()
        .getAttribute("src");
      items = items.map((item, i) =>
        i === 0
          ? LibraryItemSchema.parse({
              ...item,
              version: item.version + 1,
              updatedAt: "2026-11-25T12:00:05.000Z",
              content: { title: "Generated revised still" },
            })
          : item,
      );
      const revision = await stage(
        async () => {},
        async () => {
          await expect(first).toContainText("Generated revised still", {
            timeout: 15_000,
          });
          if (mode === "candidate") {
            await expect
              .poll(() =>
                records.some(
                  (record) =>
                    record.path.endsWith(`/${items[0]!.id}/assets/thumbnail`) &&
                    record.revision === 2 &&
                    record.delivered,
                ),
              )
              .toBe(true);
          }
          await expect(first.locator("img").first()).toBeVisible();
          if (mode === "candidate")
            await expect(first.locator("img").first()).not.toHaveAttribute(
              "src",
              previousThumbnail!,
            );
        },
      );
      await page.locator('[data-vera-home="1"]').click();
      await page.locator(`[data-popen="${otherProjectId}"]`).click();
      const switchProject = await stage(
        () => libraryTab.click(),
        async () => {
          await expect(first).toContainText("Other project Generated still 1");
          await expect(first.locator("img").first()).toBeVisible();
        },
      );
      expect(
        records.some(
          (record) => record.path.includes(otherProjectId) && record.delivered,
        ),
      ).toBe(true);
      expect(blocked).toEqual([]);
      expect(errors).toEqual([]);
      reports.push({
        initial,
        scroll,
        openDetail,
        reopenDetail,
        switchSource,
        reopenList,
        revision,
        switchProject,
        total: summarize(records),
      });
    } finally {
      await context.close();
    }
  }
  const timing = Object.fromEntries(
    (
      [
        "initial",
        "scroll",
        "openDetail",
        "reopenDetail",
        "switchSource",
        "reopenList",
        "revision",
        "switchProject",
      ] as const
    ).map((stage) => {
      const values = reports.map((report) => report[stage].visiblePaintMs);
      return [
        stage,
        { p50: percentile(values, 0.5), p95: percentile(values, 0.95) },
      ];
    }),
  );
  const result = {
    fixture: {
      seed: 699,
      rowCount,
      latencyMs,
      thumbnailBytes: thumbnail.length,
      displayBytes: display.length,
    },
    mode,
    revisionTimingNote:
      mode === "baseline"
        ? "Catalog update with existing thumbnail; baseline does not require a fresh revision raster."
        : "Catalog update and fresh revision raster visible.",
    browserVersion: browser.version(),
    platform: process.platform,
    nodeVersion: process.version,
    viewport: VIEWPORT,
    reports,
    timing,
  };
  const json = JSON.stringify(result, null, 2);
  // The managed checkout is disposable; stdout is retained in the durable
  // focused-check log, including both variants' raw samples.
  console.info(`IMAGE_PERFORMANCE_RECEIPT ${JSON.stringify(result)}`);
  await writeFile(testInfo.outputPath("image-performance.json"), json);
  await testInfo.attach("image-performance", {
    body: json,
    contentType: "application/json",
  });
});
