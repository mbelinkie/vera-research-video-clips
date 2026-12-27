import { expect, test, type Page, type Request } from "@playwright/test";
import { performance } from "node:perf_hooks";
import { serveFixturePoster } from "./fixtures/poster.ts";
import { PERF_ORIGIN, SAMPLE_COUNT, VIEWPORT } from "./measurement.ts";
import {
  createSwitchRoutes,
  switchProjects,
  type SwitchProject,
} from "./fixtures/switch-projects.ts";
import {
  summarizeSwitches,
  summarizeRefusals,
  type RefusalSample,
  type SwitchRequest,
  type SwitchSample,
} from "./switch-measurement.ts";

const base = "/cloud-api/api/projects";
const projects = switchProjects();
const [alpha, beta] = projects as [SwitchProject, SwitchProject];
const decide = createSwitchRoutes(projects, PERF_ORIGIN);
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function paint(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}
async function expectProject(
  page: Page,
  project: SwitchProject,
  view: "sources" | "library",
) {
  await expect(page.locator('[data-toptitle="1"]')).toHaveText(project.name);
  await expect(page.getByLabel("Target project")).toHaveValue(project.id);
  await expect(
    page.locator(
      `[aria-label="Your role: ${project.role === "owner" ? "Producer" : "Viewer, read only"}"]`,
    ),
  ).toBeVisible();
  const sources = view === "sources";
  const region = page.getByRole("region", {
    name: sources ? "Research sources" : "Research library",
  });
  const attribute = sources ? "data-srow" : "data-row";
  const expected = (sources ? project.fixture.sources : project.fixture.quotes)
    .slice(0, 30)
    .map((row) => row.id);
  const rows = region.locator(`[${attribute}]`);
  await expect(region).toBeVisible();
  await expect(
    region.getByText(sources ? "2000 sources" : "All 300 items", {
      exact: true,
    }),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        rows.evaluateAll(
          (els, attr) => els.map((el) => el.getAttribute(attr)),
          attribute,
        ),
      { intervals: [10, 20, 50] },
    )
    .toEqual(expected);
  await expect(rows.first()).toBeVisible();
  const search = region.getByRole("searchbox", {
    name: sources ? /^Search sources$/i : /^Search Library$/i,
  });
  await expect(search).toBeEnabled();
  await expect(search).toHaveValue("");
  await paint(page);
  // Recheck exact scope after paint; absence of only one sentinel is insufficient.
  await expect(page.locator('[data-toptitle="1"]')).toHaveText(project.name);
  await expect
    .poll(() =>
      rows.evaluateAll(
        (els, attr) => els.map((el) => el.getAttribute(attr)),
        attribute,
      ),
    )
    .toEqual(expected);
}

test("project switches measure cold, warm, Home reopen and refusal; held reads cannot overwrite a back-switch", async ({
  browser,
}, testInfo) => {
  const samples: SwitchSample[] = [];
  const refusals: RefusalSample[] = [];
  for (const delayMs of [0, 150]) {
    for (let index = 0; index < SAMPLE_COUNT; index++) {
      await test.step(`delay ${delayMs}, sample ${index + 1}`, async () => {
        const context = await browser.newContext({
          viewport: VIEWPORT,
          deviceScaleFactor: 1,
          locale: "en-US",
          timezoneId: "UTC",
          serviceWorkers: "block",
        });
        const revoked = new Set<string>();
        const blocked: string[] = [];
        const errors: string[] = [];
        const records: SwitchRequest[] = [];
        const active = new Map<Request, SwitchRequest>();
        let hold: ReturnType<typeof deferred> | undefined;
        let held = false;
        let raceStart = 0;
        const lateFinished = deferred();
        let closing = false;
        try {
          await context.route("**/*", async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            const decision = decide(
              {
                url: request.url(),
                method: request.method(),
                body: request.postData(),
              },
              revoked,
            );
            if (decision.kind === "asset") return route.continue();
            if (decision.kind === "blocked") {
              blocked.push(
                `${request.method()} ${request.url()}: ${decision.reason}`,
              );
              return route.abort("blockedbyclient");
            }
            const body = JSON.stringify(decision.json);
            const start = performance.now();
            const record: SwitchRequest = {
              path: url.pathname + url.search,
              method: request.method(),
              status: decision.status,
              bytes: Buffer.byteLength(body),
              startedMs: start,
              settledMs: start,
              outcome: "canceled",
            };
            records.push(record);
            active.set(request, record);
            const isHeld =
              hold &&
              !held &&
              (url.pathname === `${base}/${alpha.id}/sources` ||
                url.pathname === `${base}/${alpha.id}/sources/keyword-hits`);
            if (isHeld && hold) {
              held = true;
              raceStart = performance.now();
              await hold.promise;
            }
            if (
              delayMs &&
              url.pathname.startsWith(base + "/") &&
              /\/(sources|items)(\/(snapshot|keyword-hits))?$/.test(
                url.pathname,
              )
            )
              await delay(delayMs);
            try {
              await route.fulfill({
                status: decision.status,
                contentType: "application/json",
                body,
              });
            } catch (error) {
              // Aborted old-project fetches can disappear while a route is held.
              // The browser's requestfailed event, not this exception, proves cancellation.
              if (active.has(request) && !closing) errors.push(String(error));
            } finally {
              if (isHeld) lateFinished.release();
            }
          });
          await serveFixturePoster(context);
          await context.routeWebSocket("**/*", async (socket) => {
            blocked.push(`WebSocket ${socket.url()}`);
            await socket.close();
          });
          const page = await context.newPage();
          page.on("pageerror", (error) => errors.push(error.message));
          function settled(
            request: Request,
            outcome: SwitchRequest["outcome"],
          ) {
            const record = active.get(request);
            if (!record) return;
            record.outcome = outcome;
            record.settledMs = performance.now();
            active.delete(request);
          }
          page.on("requestfinished", (request) =>
            settled(request, "fulfilled"),
          );
          page.on("requestfailed", (request) => settled(request, "canceled"));
          await page.goto(PERF_ORIGIN);
          const home = page.getByRole("main", { name: "Your projects" });
          const homeOpen = (project: SwitchProject) =>
            home.locator(`[data-popen="${project.id}"]`);
          const switcher = page.getByLabel("Target project");
          const tab = (view: string) => page.locator(`[data-restab="${view}"]`);
          async function quiet() {
            await expect.poll(() => active.size, { timeout: 30_000 }).toBe(0);
          }
          await expect(homeOpen(alpha)).toBeVisible();
          await quiet();
          async function measure(
            scenario: string,
            action: () => Promise<unknown>,
            project: SwitchProject,
          ) {
            const cursor = records.length;
            const start = performance.now();
            await action();
            await expectProject(page, project, "sources");
            const firstPageMs = performance.now() - start;
            // A real tab click, correct Library rows and enabled search prove
            // usable actions rather than counting the header as readiness.
            await tab("library").click();
            await expectProject(page, project, "library");
            const usableMs = performance.now() - start;
            await quiet();
            samples.push({
              scenario,
              delayMs,
              firstPageMs,
              usableMs,
              requests: records.slice(cursor),
            });
            await tab("sources").click();
            await expectProject(page, project, "sources");
            await quiet();
          }
          await measure(
            "cold-home-alpha",
            () => homeOpen(alpha).click(),
            alpha,
          );
          await measure(
            "cold-switch-beta",
            () => switcher.selectOption(beta.id),
            beta,
          );
          await measure(
            "warm-switch-alpha",
            () => switcher.selectOption(alpha.id),
            alpha,
          );
          await measure(
            "warm-switch-beta",
            () => switcher.selectOption(beta.id),
            beta,
          );
          // Hold one actual old-project page response until the correct back
          // target is usable. An aborted request is a valid cancellation;
          // if the transport delivers the late reply, it must not repaint Alpha.
          const cursor = records.length;
          hold = deferred();
          await switcher.selectOption(alpha.id);
          await expect.poll(() => held).toBe(true);
          const start = performance.now();
          await switcher.selectOption(beta.id);
          await expectProject(page, beta, "sources");
          const firstPageMs = performance.now() - start;
          hold.release();
          hold = undefined;
          await lateFinished.promise;
          await quiet();
          await expectProject(page, beta, "sources");
          await tab("library").click();
          await expectProject(page, beta, "library");
          const usableMs = performance.now() - start;
          await quiet();
          samples.push({
            scenario: "rapid-back-switch-held",
            delayMs,
            firstPageMs,
            usableMs,
            requests: records.slice(cursor),
          });
          expect(raceStart).toBeGreaterThan(0);
          await page.locator("[data-vera-home]").click();
          await expect(homeOpen(alpha)).toBeVisible();
          await quiet();
          await measure(
            "home-reopen-alpha",
            () => homeOpen(alpha).click(),
            alpha,
          );
          await page.locator("[data-vera-home]").click();
          await expect(homeOpen(beta)).toBeVisible();
          await quiet();
          revoked.add(beta.id);
          const refusalCursor = records.length;
          const refusalStart = performance.now();
          const refused = page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === `${base}/${beta.id}/my-membership`,
          );
          await homeOpen(beta).click();
          expect((await refused).status()).toBe(403);
          await expect(homeOpen(beta)).toHaveCount(0);
          await expect(home).toBeVisible();
          await expect(switcher).toHaveCount(0);
          await expect(page.locator("[data-srow], [data-row]")).toHaveCount(0);
          await paint(page);
          const refusedMs = performance.now() - refusalStart;
          await quiet();
          refusals.push({
            delayMs,
            refusedMs,
            requests: records.slice(refusalCursor),
          });
          expect(
            records
              .slice(refusalCursor)
              .filter((r) => r.path.startsWith(`${base}/${beta.id}/`))
              .map((r) => r.path),
          ).toEqual([`${base}/${beta.id}/my-membership`]);
          expect(blocked).toEqual([]);
          expect(errors).toEqual([]);
        } finally {
          closing = true;
          hold?.release();
          await context.close();
        }
      });
    }
  }
  const receipt = {
    schemaVersion: 1,
    browserVersion: browser.version(),
    nodeVersion: process.version,
    viewport: VIEWPORT,
    samples,
    refusals,
    summary: summarizeSwitches(samples),
    refusalSummary: summarizeRefusals(refusals),
  };
  await testInfo.attach("project-switch-receipt", {
    body: JSON.stringify(receipt, null, 2),
    contentType: "application/json",
  });
  console.log("PROJECT SWITCH RECEIPT", JSON.stringify(receipt));
});
