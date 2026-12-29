import { expect, test, type Page } from "@playwright/test";
import { performance } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { baselineSchema } from "./budget.ts";
import { ProjectMemberSummarySchema } from "@research-video/contracts";
import { projectId, now } from "./fixtures/large-project.ts";
import { serveFixturePoster } from "./fixtures/poster.ts";
import { createRouteModel } from "./fixtures/routes.ts";
import {
  addRefreshQuote,
  addRefreshSource,
  arrivingQuoteId,
  arrivingSourceId,
  buildRefreshProject,
  collaboratorId,
  collaboratorName,
  REFRESH_FILTER,
  refreshSourceOrder,
  refreshItemOrder,
} from "./fixtures/refresh-project.ts";
import { PERF_ORIGIN, SAMPLE_COUNT, VIEWPORT } from "./measurement.ts";
import {
  REFRESH_VIEWS,
  completeCompactSnapshot,
  refreshReceipt,
  refreshComparison,
  refreshRequest,
  refreshSample,
  type RefreshRequest,
  type RefreshSample,
  type RefreshStage,
  type RefreshView,
} from "./refresh-measurement.ts";

const scope = `/cloud-api/api/projects/${projectId}`;
const collaborator = ProjectMemberSummarySchema.parse({
  projectId,
  userId: collaboratorId,
  role: "researcher",
  version: 1,
  createdAt: now,
  updatedAt: now,
  user: {
    id: collaboratorId,
    displayName: collaboratorName,
    handle: "collaborator",
  },
});

async function twoFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function expectView(
  page: Page,
  view: RefreshView,
  changed: boolean,
  fixture: ReturnType<typeof buildRefreshProject>,
) {
  const sources = view === "sources";
  const region = page.getByRole("region", {
    name: sources ? "Research sources" : "Research library",
  });
  const total = sources ? fixture.sources.length : fixture.quotes.length;
  const narrowed = view === "filtered-library";
  const expected = sources
    ? refreshSourceOrder(fixture.sources, true)
    : refreshItemOrder(fixture.quotes).filter(
        (item) =>
          !narrowed || JSON.stringify(item.content).includes(REFRESH_FILTER),
      );
  const selector = sources ? "data-srow" : "data-row";
  const rows = region.locator(`[${selector}]`);
  await expect(region).toBeVisible();
  await expect(
    region.getByText(
      sources
        ? `${total} sources`
        : narrowed
          ? `Showing ${expected.length} of ${total} items`
          : `All ${total} items`,
      { exact: true },
    ),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        rows.evaluateAll(
          (elements, attribute) =>
            elements.map((element) => element.getAttribute(attribute)),
          selector,
        ),
      { intervals: [10, 20, 50] },
    )
    .toEqual(expected.slice(0, 30).map((row) => row.id));
  if (changed && !sources) {
    await expect(
      region.getByText(`1 new item above · added by ${collaboratorName}`, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(rows.first()).toHaveAttribute(selector, arrivingQuoteId);
  } else if (changed) {
    await expect(rows.first()).toHaveAttribute(selector, arrivingSourceId);
  }
}

test("five fresh contexts per catalog view measure complete baseline, idle and changed refresh", async ({
  browser,
}, testInfo) => {
  const baseline = buildRefreshProject();
  const samples: RefreshSample[] = [];
  for (const view of REFRESH_VIEWS) {
    for (let index = 0; index < SAMPLE_COUNT; index++) {
      await test.step(`${view} ${index + 1}/${SAMPLE_COUNT}`, async () => {
        let fixture = baseline;
        let recentModel = createRouteModel(
          { ...fixture, sources: refreshSourceOrder(fixture.sources, true) },
          PERF_ORIGIN,
        );
        let model = createRouteModel(fixture, PERF_ORIGIN);
        const context = await browser.newContext({
          viewport: VIEWPORT,
          deviceScaleFactor: 1,
          locale: "en-US",
          timezoneId: "UTC",
          serviceWorkers: "block",
        });
        const blocked: string[] = [];
        let opened = 0;
        const pageErrors: string[] = [];
        const requests: RefreshRequest[] = [];
        let pending = 0;
        let visitExpected = view !== "sources";
        try {
          await context.route("**/*", async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            const startedMs = performance.now();
            // Opening Library records one visit before the measured GETs.
            // Repeat writes still go through the read-only fixture and fail.
            if (
              visitExpected &&
              request.method() === "POST" &&
              request.url() === PERF_ORIGIN + scope + "/library/seen"
            ) {
              visitExpected = false;
              return route.fulfill({
                json: { previousSeenAt: null, seenAt: now },
              });
            }
            const decision = (
              url.pathname === scope + "/sources" &&
                url.searchParams.get("sort") === "recent"
                ? recentModel
                : model
            )({
              url: request.url(),
              method: request.method(),
              body: request.postData(),
            });
            if (decision.kind === "asset") return route.continue();
            if (decision.kind === "blocked") {
              blocked.push(
                `${request.method()} ${request.url()}: ${decision.reason}`,
              );
              return route.abort("blockedbyclient");
            }
            const payload =
              url.pathname === scope + "/members" &&
              Array.isArray(decision.json)
                ? [...decision.json, collaborator]
                : decision.json;
            const body = JSON.stringify(payload);
            const scoped = url.pathname.startsWith(scope + "/");
            if (scoped) pending++;
            try {
              await route.fulfill({
                status: decision.status,
                contentType: "application/json",
                body,
              });
              // Opening the project is one write, never part of a refresh (#306).
              if (url.pathname === scope + "/opened") opened++;
              else if (scoped)
                requests.push(
                  refreshRequest({
                    url: request.url(),
                    method: request.method(),
                    status: decision.status,
                    startedMs,
                    settledMs: performance.now(),
                    body,
                    requestBody: request.postData(),
                    rowKind:
                      url.pathname === scope + "/sources/keyword-hits"
                        ? "keyword"
                        : url.pathname.endsWith("/snapshot")
                          ? "compact"
                          : url.searchParams.has("known")
                            ? "delta"
                            : /^\/(sources|items)(\/[^/]+)?$/.test(
                                  url.pathname.slice(scope.length),
                                )
                              ? "full"
                              : "other",
                  }),
                );
            } finally {
              if (scoped) pending--;
            }
          });
          await serveFixturePoster(context);
          await context.routeWebSocket("**/*", async (socket) => {
            blocked.push(`WebSocket ${socket.url()}`);
            await socket.close();
          });
          const page = await context.newPage();
          await page.clock.install();
          page.on("pageerror", (error) => pageErrors.push(error.message));
          page.on("response", (response) => {
            if (response.status() >= 400)
              pageErrors.push(`HTTP ${response.status()} ${response.url()}`);
          });
          await page.goto(PERF_ORIGIN);
          // Sign-in lands on Home; open the measured project from it.
          await page.locator(`[data-popen="${projectId}"]`).click();
          await expectView(page, "sources", false, fixture);
          await expect
            .poll(
              () =>
                pending === 0 &&
                !!completeCompactSnapshot(requests, "/sources", null, 300),
              { timeout: 20_000 },
            )
            .toBe(true);
          if (view !== "sources") {
            await page.locator('[data-restab="library"]').click();
            await expectView(page, "library", false, fixture);
            if (view === "filtered-library") {
              await page
                .getByRole("searchbox", { name: "Search Library" })
                .fill(REFRESH_FILTER);
              await expectView(page, view, false, fixture);
            }
          }
          const resource = view === "sources" ? "/sources" : "/items";
          // Ensure the initial authoritative snapshot is fully read before
          // measuring warm, visible refresh cycles.
          await expect
            .poll(
              () =>
                pending === 0 &&
                !!completeCompactSnapshot(requests, resource, null, 300),
              {
                timeout: 20_000,
              },
            )
            .toBe(true);
          await twoFrames(page);
          // The initial render can schedule secondary reads. Establish a quiet
          // boundary before attributing the next visible polling cycle.
          await expect.poll(() => pending, { timeout: 10_000 }).toBe(0);
          let cursor = requests.length;
          async function record(stage: RefreshStage) {
            const changed = stage === "changed";
            const count = changed ? 301 : 300;
            const filtered = view === "filtered-library";
            const snapshot = () =>
              completeCompactSnapshot(
                requests.slice(cursor),
                resource,
                null,
                count,
              );
            try {
              // Run the readers' four-second timers together. The receipt
              // uses Node's real clock for requests and paint.
              await page.clock.fastForward(4_000);
              await expect
                .poll(
                  () => {
                    const rows = requests.slice(cursor);
                    return (
                      pending === 0 &&
                      !!snapshot() &&
                      (!filtered ||
                        !!completeCompactSnapshot(
                          rows,
                          resource,
                          REFRESH_FILTER,
                          changed ? 151 : 150,
                        )) &&
                      rows.some((row) => {
                        const url = new URL(row.url, PERF_ORIGIN);
                        return (
                          (url.pathname === scope + resource &&
                            url.searchParams.get("limit") === "30" &&
                            url.searchParams.get("q") ===
                              (filtered ? REFRESH_FILTER : null)) ||
                          (view === "sources" &&
                            row.keywordQuery?.limit === 30 &&
                            row.keywordQuery.offset === 0 &&
                            row.keywordQuery.hidden === "exclude" &&
                            row.keywordQuery.sort === "date" &&
                            row.keywordQuery.direction === "desc" &&
                            row.keywordQuery.selectedKeywordIds.length === 0 &&
                            !row.keywordQuery.q)
                        );
                      }) &&
                      (view !== "sources" ||
                        rows.some(
                          (row) => row.url === scope + "/source-counts",
                        ))
                    );
                  },
                  { timeout: 20_000, intervals: [10, 20, 50] },
                )
                .toBe(true);
            } catch (error) {
              // Retain the precise incomplete/duplicate walk and the route
              // diagnostics in the managed focused log, even on timeout.
              console.log(
                "REFRESH INCOMPLETE",
                JSON.stringify({
                  view,
                  stage,
                  index,
                  pending,
                  requests: requests.slice(cursor),
                  blocked,
                  pageErrors,
                }),
              );
              throw error;
            }
            await expectView(page, view, changed, fixture);
            await twoFrames(page);
            let paintedMs = performance.now();
            let end = requests.length;
            // Include trailing requests in the cycle, but not the quiet
            // verification interval in measured active work.
            for (;;) {
              await page.waitForTimeout(100);
              if (pending === 0 && requests.length === end) break;
              await twoFrames(page);
              paintedMs = performance.now();
              end = requests.length;
            }
            const completedSnapshotPath = snapshot();
            if (!completedSnapshotPath)
              throw new Error("Missing completed snapshot");
            expect(
              requests.slice(cursor, end).filter((row) => {
                const url = new URL(row.url, PERF_ORIGIN);
                return (
                  url.pathname === scope + resource &&
                  url.searchParams.get("limit") === "100"
                );
              }),
              "passive snapshot must not fetch full catalog bodies",
            ).toEqual([]);
            const pageReads = requests
              .slice(cursor, end)
              .filter(
                (request) =>
                  new URL(request.url, PERF_ORIGIN).pathname ===
                    scope + resource ||
                  (view === "sources" && request.keywordQuery !== undefined),
              );
            expect(
              pageReads.reduce((total, request) => total + request.fullRows, 0),
              "warm display page reads return only new or changed bodies",
            ).toBe(changed ? 1 : 0);
            const sample = refreshSample({
              view,
              stage,
              requests: requests.slice(cursor, end),
              paintedMs,
              completedSnapshotPath,
              blocked,
              pageErrors,
            });
            samples.push(sample);
            cursor = end;
          }
          await record("baseline");
          await record("idle");
          fixture =
            view === "sources"
              ? addRefreshSource(fixture)
              : addRefreshQuote(fixture);
          model = createRouteModel(fixture, PERF_ORIGIN);
          recentModel = createRouteModel(
            { ...fixture, sources: refreshSourceOrder(fixture.sources, true) },
            PERF_ORIGIN,
          );
          await record("changed");
          expect(opened, "the project is reported opened once").toBe(1);
        } finally {
          await context.close();
        }
      });
    }
  }
  const receipt = refreshReceipt(samples, browser.version());
  await testInfo.attach("refresh-cost", {
    body: JSON.stringify(receipt, null, 2),
    contentType: "application/json",
  });
  console.log("REFRESH COST", JSON.stringify(receipt));
  const reference = baselineSchema.parse(
    JSON.parse(
      await readFile(new URL("./baseline.json", import.meta.url), "utf8"),
    ),
  );
  const comparison = refreshComparison(receipt, reference);
  console.log("REFRESH COMPARISON", JSON.stringify(comparison));
  // A measured regression must route back to implementation, rather than
  // allowing a successful gate to imply the optimization decision was made.
  expect(
    comparison.withinBudget,
    "Refresh exceeds the #481 Sources-filter limit; retain receipt and implement changed-only reads",
  ).toBe(true);
});
