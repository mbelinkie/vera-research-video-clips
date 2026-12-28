import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  buildKeywordProject,
  keywordLabels,
  keywordSearch,
} from "./fixtures/keyword-project.ts";
import { createRouteModel } from "./fixtures/routes.ts";
import { serveFixturePoster } from "./fixtures/poster.ts";
import { PERF_ORIGIN, VIEWPORT } from "./measurement.ts";

const mode = process.env.VERA_KEYWORD_PERF_MODE;
const receipt = process.env.VERA_KEYWORD_PERF_RECEIPT;
const sha = process.env.VERA_KEYWORD_PERF_SHA;
if (
  (mode !== "baseline" && mode !== "candidate") ||
  !receipt ||
  !sha ||
  !/^[a-f0-9]{40}$/u.test(sha)
)
  throw new Error("Specify mode, exact build SHA and receipt file.");

test("RS-1046 paired 500-source/50-keyword production-preview browser benchmark", async ({
  browser,
}) => {
  const fixture = buildKeywordProject();
  const model = createRouteModel(fixture, PERF_ORIGIN, { keywordLabels });
  const projectId = fixture.sources[0]!.projectId;
  const scope = `/cloud-api/api/projects/${projectId}`;
  const title = (source: (typeof fixture.sources)[number]) =>
    source.bibliography.title!.value;
  const first = fixture.sources.slice(0, 30).map(title);
  const second = fixture.sources.slice(30, 60).map(title);
  const filtered = fixture.sources
    .filter((source) => title(source).includes(keywordSearch))
    .map(title);
  const samples: Record<
    string,
    { elapsedMs: number; requests: number; bytes: number; pageReads: number }
  >[] = [];
  for (let i = 0; i < 3; i++) {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    const blocked: string[] = [];
    const errors: string[] = [];
    const calls: { path: string; method: string; bytes: number }[] = [];
    try {
      await context.route("**/*", async (route) => {
        const request = route.request();
        const result = model({
          url: request.url(),
          method: request.method(),
          body: request.postData(),
        });
        if (result.kind === "asset") return route.continue();
        if (result.kind === "blocked") {
          blocked.push(
            `${request.method()} ${request.url()}: ${result.reason}`,
          );
          return route.abort("blockedbyclient");
        }
        const body = JSON.stringify(result.json);
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/cloud-api/"))
          calls.push({
            path,
            method: request.method(),
            bytes: Buffer.byteLength(body),
          });
        return route.fulfill({
          status: result.status,
          contentType: "application/json",
          body,
        });
      });
      await serveFixturePoster(context);
      await context.routeWebSocket("**/*", async (socket) => {
        blocked.push(socket.url());
        await socket.close();
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      const catalog = page.getByRole("region", { name: "Research sources" });
      const rows = catalog.locator('[data-f="stitle"]');
      const checkRows = async (expected: string[]) => {
        await expect(rows).toHaveText(expected);
        await expect(rows.first()).toBeInViewport();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
      };
      const measure = async (
        action: () => Promise<unknown>,
        endpoint: () => Promise<void>,
      ) => {
        const start = calls.length,
          time = performance.now();
        await action();
        await endpoint();
        const captured = calls.slice(start);
        return {
          elapsedMs: performance.now() - time,
          requests: captured.length,
          bytes: captured.reduce((sum, call) => sum + call.bytes, 0),
          pageReads: captured.filter(
            (call) =>
              call.path === scope + "/sources" ||
              call.path === scope + "/sources/keyword-hits",
          ).length,
        };
      };
      const sample: (typeof samples)[number] = {};
      sample.cold = await measure(
        async () => {
          await page.goto(PERF_ORIGIN, { waitUntil: "commit" });
          await page.locator(`[data-popen="${projectId}"]`).click();
        },
        () => checkRows(first),
      );
      if (mode === "candidate")
        await expect(catalog.locator(".source-keyword-chip")).toHaveCount(50);
      expect(sample.cold.pageReads).toBeGreaterThan(0);
      sample.page = await measure(
        () =>
          catalog.getByRole("button", { name: "Next", exact: true }).click(),
        () => checkRows(second),
      );
      const search = catalog.getByRole("searchbox", { name: "Search sources" });
      sample.search = await measure(
        () => search.fill(keywordSearch),
        () => checkRows(filtered),
      );
      sample.clear = await measure(
        () => search.fill(""),
        () => checkRows(first),
      );
      if (mode === "candidate") {
        const chip = catalog
          .locator(".source-keyword-chip")
          .filter({ hasText: keywordLabels[0]! });
        const decision = model({
          url: PERF_ORIGIN + scope + "/sources/keyword-hits",
          method: "POST",
          body: JSON.stringify({ limit: 30 }),
        });
        if (decision.kind !== "json")
          throw new Error("Fixture projection unavailable");
        const { totals } = decision.json as {
          totals: { keywordId: string; label: string }[];
        };
        const selected = totals.find(
          (total) => total.label === keywordLabels[0],
        )!;
        const expected = (direction: "asc" | "desc") => {
          const result = model({
            url: PERF_ORIGIN + scope + "/sources/keyword-hits",
            method: "POST",
            body: JSON.stringify({
              selectedKeywordIds: [selected.keywordId],
              sort: "hits",
              direction,
              limit: 30,
            }),
          });
          if (result.kind !== "json")
            throw new Error("Fixture selected projection unavailable");
          return (
            result.json as {
              rows: { source: (typeof fixture.sources)[number] }[];
            }
          ).rows.map((row) => title(row.source));
        };
        sample.keyword = await measure(
          () => chip.click(),
          () => checkRows(expected("desc")),
        );
        await expect(chip).toHaveAttribute("aria-pressed", "true");
        sample.sort = await measure(
          () => catalog.getByRole("button", { name: /Sort by hits/ }).click(),
          () => checkRows(expected("asc")),
        );
        sample.keywordClear = await measure(
          () =>
            catalog.getByRole("button", { name: "Clear", exact: true }).click(),
          () => checkRows(first),
        );
      }
      expect(blocked).toEqual([]);
      expect(errors).toEqual([]);
      samples.push(sample);
    } finally {
      await context.close();
    }
  }
  await writeFile(
    receipt!,
    JSON.stringify(
      {
        sha,
        mode,
        sourceCount: fixture.sources.length,
        keywordCount: keywordLabels.length,
        browser: browser.version(),
        viewport: VIEWPORT,
        scope: "offline read-only synthetic browser; no database timing",
        samples,
      },
      null,
      2,
    ) + "\n",
  );
});
