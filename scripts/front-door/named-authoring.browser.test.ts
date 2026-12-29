import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canRunStack, startStack, type Stack } from "./stack.ts";

describe.skipIf(!canRunStack)(
  "named outside Authoring links in Chromium (#1191)",
  () => {
    let browser: Browser;
    let stack: Stack;
    let web: string;
    beforeAll(async () => {
      web = await mkdtemp(join(await realpath(tmpdir()), "vera-1191-web-"));
      execFileSync(
        process.execPath,
        [
          "node_modules/vite/bin/vite.js",
          "build",
          "--config",
          "apps/web/vite.config.ts",
          "--outDir",
          web,
          "--logLevel",
          "error",
        ],
        {
          stdio: "inherit",
          env: { PATH: process.env.PATH, NODE_ENV: "production" },
        },
      );
      stack = await startStack(web, undefined, { namedEditor: true });
      const executablePath = process.env.VERA_CHROMIUM_PATH;
      browser = await chromium.launch(executablePath ? { executablePath } : {});
    }, 120_000);
    afterAll(async () => {
      await browser?.close();
      await stack?.stop();
      if (web) await rm(web, { recursive: true, force: true });
    }, 60_000);
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
    ]) {
      it(
        "named editor and unlisted owner outside at " +
          viewport.width +
          "x" +
          viewport.height,
        async () => {
          const research = stack.origin + "/p/" + stack.projectId + "/research";
          const authoring =
            stack.origin + "/p/" + stack.projectId + "/authoring";
          for (const who of ["editor", "owner"] as const) {
            const context = await browser.newContext({
              viewport,
              extraHTTPHeaders: { "cf-ray": "synthetic-front-door" },
            });
            try {
              await context.route("**/*", (route) =>
                route
                  .request()
                  .url()
                  .startsWith(stack.origin + "/")
                  ? route.continue()
                  : route.abort(),
              );
              stack.next.who = who;
              const page = await context.newPage();
              const errors: string[] = [];
              const assetFailures: string[] = [];
              let markedAssets = 0;
              const modeEvents: string[] = [];
              let researchOpenedStatus: number | undefined;
              page.on("request", (request) => {
                const path = new URL(request.url()).pathname;
                if (
                  path.endsWith("/opened") ||
                  path === new URL(authoring).pathname
                )
                  modeEvents.push("request " + path);
              });
              page.on("pageerror", (error) => errors.push(error.message));
              page.on("response", (response) => {
                const path = new URL(response.url()).pathname;
                if (path.endsWith("/opened")) {
                  researchOpenedStatus = response.status();
                  modeEvents.push("response " + path + " " + response.status());
                } else if (path === new URL(authoring).pathname) {
                  modeEvents.push("response " + path + " " + response.status());
                }
                if (/^\/next\/|\.(?:css|js|ttf)$/u.test(path)) {
                  if (response.status() >= 400)
                    assetFailures.push(path + " " + response.status());
                  if (
                    response.request().headers()["cf-ray"] ===
                    "synthetic-front-door"
                  )
                    markedAssets++;
                }
              });
              await page.goto(
                stack.origin +
                  "/auth/login?returnTo=" +
                  encodeURIComponent(new URL(research).pathname),
              );
              await page.waitForURL(research, { timeout: 20_000 });
              const session = await page.evaluate(async () =>
                (await fetch("/api/session")).json(),
              );
              console.log(
                JSON.stringify({
                  viewport,
                  who,
                  authenticated: session.authenticated,
                  registered: session.registered,
                  authoringGated: session.authoringGated,
                  path: new URL(page.url()).pathname,
                }),
              );
              try {
                await page
                  .getByText("Front door")
                  .filter({ visible: true })
                  .first()
                  .waitFor({ timeout: 20_000 });
              } catch (err) {
                console.log(
                  "synthetic page state",
                  (await page.locator("body").innerText()).slice(0, 1000),
                  errors,
                );
                throw err;
              }
              expect(session.authenticated).toBe(true);
              expect(stack.authoringPeople.includes(session.user.id)).toBe(
                who === "editor",
              );
              expect(session.authoringGated).toBe(who !== "editor");
              expect(session.namedAuthoringAccess).toBe(
                who === "editor" ? true : undefined,
              );
              const control = page
                .locator('[data-mode="authoring"]')
                .filter({ visible: true })
                .first();
              await control.waitFor();
              if (who === "editor") {
                await expect
                  .poll(() => control.getAttribute("aria-disabled"), {
                    timeout: 20_000,
                  })
                  .not.toBe("true");
                // The home check is for a completed Research open followed by a
                // completed Authoring open, not competing background mode writes.
                await expect
                  .poll(() => researchOpenedStatus, { timeout: 20_000 })
                  .toBe(204);
                await control.click();
                await page.waitForURL(authoring, { timeout: 20_000 });
                await page
                  .locator('#next-frame[data-state="ready"]')
                  .waitFor({ timeout: 20_000 });
                expect(markedAssets).toBeGreaterThan(0);
                expect(assetFailures).toEqual([]);
                const remembered = await page.evaluate(async (projectId) => {
                  const response = await fetch("/api/home");
                  const home = await response.json();
                  return {
                    status: response.status,
                    gated: home.authoringGated,
                    project: home.projects?.find(
                      (row: { projectId: string }) =>
                        row.projectId === projectId,
                    ),
                  };
                }, stack.projectId);
                console.log(
                  JSON.stringify({ viewport, who, modeEvents, remembered }),
                );
                expect(remembered.status).toBe(200);
                expect(remembered.gated).toBe(false);
                expect(remembered.project).toMatchObject({
                  lastMode: "authoring",
                  opensIn: "authoring",
                });
                await page.goto(stack.origin + "/");
                await page
                  .getByRole("link", { name: /^Open Front door in Authoring/u })
                  .waitFor({ timeout: 20_000 });
                await page
                  .getByRole("link", { name: /^Open Front door in Authoring/u })
                  .click();
                await page.waitForURL(authoring, { timeout: 20_000 });
                await page
                  .locator('#next-frame[data-state="ready"]')
                  .waitFor({ timeout: 20_000 });
              } else {
                await expect
                  .poll(() => control.getAttribute("aria-disabled"), {
                    timeout: 20_000,
                  })
                  .toBe("true");
                await page.goto(authoring);
                await page.waitForURL(research, { timeout: 20_000 });
                expect(
                  await page.locator('#next-frame[data-state="ready"]').count(),
                ).toBe(0);
                await page.goto(stack.origin + "/");
                await page
                  .getByRole("link", { name: /^Open Front door in Research/u })
                  .waitFor({ timeout: 20_000 });
              }
              expect(errors).toEqual([]);
              console.log(
                JSON.stringify({
                  viewport,
                  who,
                  gate: session.authoringGated,
                  markedAssets,
                  assetFailures,
                  errors,
                  url: new URL(page.url()).pathname,
                }),
              );
            } catch (error) {
              console.log(JSON.stringify({ viewport, who, modeEvents }));
              throw error;
            } finally {
              await context.close();
            }
          }
        },
        90_000,
      );
    }
  },
);
