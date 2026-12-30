import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { expect, type Browser, type Page } from "@playwright/test";
import { SESSION_COOKIE } from "../../apps/cloud-api/src/browser-auth/sessions.ts";
import { serveFixturePoster } from "../perf/fixtures/poster.ts";
import { mediaIds } from "./fixture.ts";
import {
  ACTION_TIMEOUT_MS,
  TABS_PER_PERSON,
  type PageSample,
  type Report,
} from "./report.ts";
import type { Ready } from "./services.ts";

const expectPage = expect.configure({ timeout: ACTION_TIMEOUT_MS });
const isLocal = (url: string, origin: string) => new URL(url).origin === origin;
const projectUrl = (origin: string, project: string, source?: string) =>
  `${origin}/p/${project}/research${source ? `?sourceId=${source}` : ""}`;
export const operations = [
  "open source",
  "scroll transcript",
  "log clip",
  "search Library",
  "edit clip",
  "switch project",
  "reload",
] as const;

function recordPage(page: Page, actor: string, report: Report, origin: string) {
  function error(reason: string) {
    report.browserErrors.push({
      at: Date.now(),
      actor,
      url: page.url(),
      error: reason,
    });
  }
  page.on("pageerror", (failure) => error(failure.message));
  page.on("crash", () => error("Chromium page crashed"));
  page.on("response", (response) => {
    if (isLocal(response.url(), origin) && response.status() >= 400)
      error(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
  });
  return async <T>(
    operation: string,
    action: () => Promise<T>,
    probe?: PageSample["probe"],
  ): Promise<T | undefined> => {
    const started = performance.now();
    const at = Date.now();
    let failure: string | undefined;
    try {
      const value = await action();
      const alerts = await page
        .locator('[role="alert"]:visible')
        .allTextContents();
      const unavailable = await page
        .getByText("Transcript unavailable", { exact: true })
        .first()
        .isVisible();
      failure =
        alerts.filter(Boolean).join(" · ") ||
        (unavailable ? "Transcript unavailable" : undefined);
      return value;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      return undefined;
    } finally {
      report.pages.push({
        at,
        actor,
        operation,
        url: page.url(),
        ms: performance.now() - started,
        ...(failure ? { error: failure } : {}),
        ...(probe ? { probe } : {}),
      });
    }
  };
}

export async function openTabs(browser: Browser, fixture: Ready) {
  const { origin } = fixture;
  const tabs = [];
  for (const [person, cookie] of fixture.cookies.entries()) {
    const context = await browser.newContext({
      serviceWorkers: "block",
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      timezoneId: "UTC",
    });
    await context.addCookies([
      { name: SESSION_COOKIE, value: cookie, url: origin, httpOnly: true },
    ]);
    await context.route("**/*", (route) =>
      isLocal(route.request().url(), origin)
        ? route.continue()
        : route.abort("blockedbyclient"),
    );
    await context.routeWebSocket("**/*", (route) =>
      isLocal(route.url().replace(/^ws/u, "http"), origin)
        ? void route.connectToServer()
        : route.close(),
    );
    for (const id of mediaIds) await serveFixturePoster(context, id);
    for (let tab = 0; tab < TABS_PER_PERSON; tab++) {
      const page = await context.newPage();
      page.setDefaultTimeout(ACTION_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(ACTION_TIMEOUT_MS);
      tabs.push({
        page,
        actor: `person ${person + 1}, tab ${tab + 1}`,
        tab,
        person,
      });
    }
  }
  return tabs;
}

export async function useTab(
  { page, actor, tab, person }: Awaited<ReturnType<typeof openTabs>>[number],
  fixture: Ready,
  report: Report,
  deadline: number,
) {
  const { origin } = fixture;
  const [primary, secondary] = fixture.projects;
  const run = recordPage(page, actor, report, origin);
  const target = page.getByLabel("Target project", { exact: true });
  const transcript = page
    .getByRole("region", { name: "Transcript" })
    .getByRole("document");
  const library = page.getByRole("region", { name: "Research library" });
  const writePath = `/cloud-api/api/projects/${primary!.id}/items`;
  const writes = (method: string, path: string) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === method &&
        new URL(response.url()).pathname === path,
    );
  let cycle = 0;
  await setTimeout((person * TABS_PER_PERSON + tab) * 350);
  while (performance.now() < deadline) {
    const source =
      primary!.sources[(tab + person + cycle++) % primary!.sources.length]!;
    const opened = await run("open source", async () => {
      await page.goto(projectUrl(origin, primary!.id, source.id), {
        waitUntil: "domcontentloaded",
      });
      await expectPage(transcript).toBeVisible();
      return true;
    });
    if (opened && performance.now() < deadline) {
      await run("scroll transcript", async () => {
        const scrolled = await transcript.evaluate((document) => {
          const scroller = document.parentElement!;
          scroller.scrollTop = scroller.scrollHeight / 2;
          return scroller.scrollTop;
        });
        if (scrolled <= 0) throw new Error("Transcript did not scroll");
        await transcript.evaluate((document) => {
          document.parentElement!.scrollTop = 0;
        });
      });
    }
    const clip =
      opened && performance.now() < deadline
        ? await run("log clip", async () => {
            await transcript.focus();
            for (let i = 0; i < 2; i++)
              await transcript.press("Shift+ArrowRight");
            const tools = page.locator('[data-f="tools"]');
            await page
              .getByLabel("Context (optional)")
              .fill("Heavy-use clip " + randomUUID());
            const [response] = await Promise.all([
              writes("POST", writePath),
              tools.getByRole("button", { name: /Log clip/u }).click(),
            ]);
            if (response.status() !== 201)
              throw new Error(`Clip log HTTP ${response.status()}`);
            return ((await response.json()) as { id: string }).id;
          })
        : undefined;
    if (performance.now() < deadline) {
      await run("search Library", async () => {
        const back = page.locator('button[data-f="back"]');
        if (await back.isVisible()) await back.click();
        await page.locator('[data-restab="library"]').click();
        const search = library.getByRole("searchbox", {
          name: /Search library/iu,
        });
        const rows = library.getByRole("listbox").getByRole("option");
        await search.fill("Synthetic quote 1");
        await expectPage(rows.first()).toContainText("Synthetic quote 1");
        await search.fill("");
      });
    }
    if (clip && performance.now() < deadline) {
      await run("edit clip", async () => {
        await library.locator(`[data-row="${clip}"]`).click();
        const form = library.getByRole("region", { name: "Clip metadata" });
        await form
          .getByRole("button", { name: "Edit notes and Topics" })
          .click();
        const note = "Edited heavy-use clip " + randomUUID();
        await form.getByLabel("Notes").fill(note);
        const [response] = await Promise.all([
          writes("PATCH", `${writePath}/${clip}`),
          form.getByRole("button", { name: "Save clip metadata" }).click(),
        ]);
        if (!response.ok())
          throw new Error(`Clip edit HTTP ${response.status()}`);
        if (((await response.json()) as { notes: string }).notes !== note)
          throw new Error("Clip edit was not persisted in the API response");
      });
    }
    if (performance.now() < deadline) {
      await run("switch project", async () => {
        await target.selectOption(secondary!.id);
        await expectPage(target).toHaveValue(secondary!.id);
        await page.locator('[data-restab="sources"]').click();
        await expectPage(
          page.locator(`[data-srow="${secondary!.sources[0]!.id}"]`),
        ).toBeVisible();
      });
    }
    if (performance.now() < deadline) {
      await run("reload", async () => {
        await page.reload({ waitUntil: "domcontentloaded" });
        await expectPage(target).toHaveValue(secondary!.id);
        const sources = page.getByRole("region", { name: "Research sources" });
        if (!(await sources.isVisible()))
          await page.locator('[data-restab="sources"]').click();
        await expectPage(
          page.locator(`[data-srow="${secondary!.sources[0]!.id}"]`),
        ).toBeVisible();
      });
    }
    await setTimeout(750);
  }
}

export async function injectProbes(
  browser: Browser,
  origin: string,
  report: Report,
) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  const run = recordPage(page, "diagnostic probe", report, origin);
  try {
    for (const probe of ["failure", "slow"] as const) {
      await run(
        `injected ${probe}`,
        async () => {
          const result = await page.goto(`${origin}/__heavy-use/${probe}`);
          if (!result?.ok())
            throw new Error(`Injected page HTTP ${result?.status()}`);
        },
        probe,
      );
    }
  } finally {
    await page.context().close();
  }
}
