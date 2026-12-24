// The whole path (#287): real Research, real Authoring, one database, and real
// Chromium. Runs where VERA_AUTHORING_CHECKOUT names a Script to Timeline
// checkout; the ordinary suites cover the same rules with a stand-in.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveEdit, passed } from "./live-edit.ts";
import { canRunStack, startStack, type Stack } from "./stack.ts";

describe.skipIf(!canRunStack)("one front door over both real services", () => {
  let stack: Stack;
  let browser: Browser;
  let web: string;
  beforeAll(async () => {
    web = await mkdtemp(join(await realpath(tmpdir()), "vera-web-"));
    // As a release is built: a test's own environment turns sign-in off.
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
    const executablePath = process.env.VERA_CHROMIUM_PATH;
    [stack, browser] = await Promise.all([
      startStack(web),
      chromium.launch(executablePath ? { executablePath } : {}),
    ]);
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await stack?.stop();
    if (web) await rm(web, { recursive: true, force: true });
  }, 60_000);

  it("loses no edit when two people write at once", async () => {
    const result = await liveEdit(stack, 12);
    expect(result, JSON.stringify(result)).toSatisfy(passed);
    expect(result.edits).toBeGreaterThan(50);
  }, 60_000);

  it("opens both modes in one tab after one sign-in, and signing out in one tab closes the other", async () => {
    const authoring = `${stack.origin}/p/${stack.projectId}/authoring`;
    const research = `${stack.origin}/p/${stack.projectId}/research`;
    stack.next.who = "owner";
    const before = stack.next.signIns;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const sockets: { url: string; closed: Promise<unknown> }[] = [];
      page.on("websocket", (socket) =>
        sockets.push({
          url: socket.url(),
          closed: new Promise((done) => socket.on("close", done)),
        }),
      );
      // A bookmark, signed out: sign-in, then the same address.
      await page.goto(authoring);
      await page.locator('#next-frame[data-state="ready"]').waitFor();
      expect(page.url()).toBe(authoring);
      await expect
        .poll(() => sockets.length, { timeout: 10_000 })
        .toBeGreaterThan(0);
      expect(sockets[0]!.url).toContain(
        `/authoring/projects/${stack.projectId}/collaboration`,
      );

      await page.goto(research);
      await page
        .getByText("Front door")
        .filter({ visible: true })
        .first()
        .waitFor();
      expect(page.url()).toBe(research);
      // The old address still works, and lands on the new one.
      await page.goto(`${stack.origin}/?projectId=${stack.projectId}`);
      await page
        .getByText("Front door")
        .filter({ visible: true })
        .first()
        .waitFor();
      expect(page.url()).toBe(research);
      // Home is still home, and opening a project gives it its address.
      await page.goto(stack.origin + "/");
      await page
        .getByRole("link", { name: /^Open Front door in Research/u })
        .click();
      await page.waitForURL(research);

      await page.goto(authoring);
      await page.locator('#next-frame[data-state="ready"]').waitFor();
      expect(stack.next.signIns - before).toBe(1);
      await expect
        .poll(() => sockets.length, { timeout: 10_000 })
        .toBeGreaterThan(1);
      const live = sockets.at(-1)!;

      // Another tab of the same browser signs out from inside Authoring.
      const other = await context.newPage();
      await other.goto(authoring);
      await other.locator('#next-frame[data-state="ready"]').waitFor();
      await other.locator("[data-acct-btn]").click();
      await other.locator("[data-acct-signout]").click();
      await other.waitForURL(stack.origin + "/");
      await live.closed;
      for (const path of [
        "/authoring/account",
        `/api/projects/${stack.projectId}/my-membership`,
      ])
        expect(
          await page.evaluate(
            async (url) =>
              (await fetch(url, { headers: { "x-vera-authoring": "1" } }))
                .status,
            path,
          ),
          path,
        ).toBe(401);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("refuses Authoring's own port and gives a stranger's project away to nobody", async () => {
    const owner = await stack.signIn("owner");
    for (const path of [
      "/",
      "/next/",
      "/authoring/account",
      `/authoring/projects/${stack.projectId}/document`,
    ])
      expect(
        (
          await fetch(`http://127.0.0.1:${stack.authoringPort}${path}`, {
            headers: { cookie: owner.cookie, "x-vera-front-door": "v1.e30.x" },
          })
        ).status,
        path,
      ).toBe(403);
    const elsewhere = randomUUID();
    expect(
      (
        await stack.call(
          owner,
          "GET",
          `/authoring/projects/${elsewhere}/document`,
        )
      ).status,
    ).toBe(403);
  });

  it("ends a removed member's access in both modes at once", async () => {
    const editor = await stack.signIn("editor");
    const open = await stack.edit(editor);
    const both = async () => [
      (
        await stack.call(
          editor,
          "GET",
          `/authoring/projects/${stack.projectId}/document`,
        )
      ).status,
      (
        await stack.call(
          editor,
          "GET",
          `/api/projects/${stack.projectId}/my-membership`,
        )
      ).status,
    ];
    expect(await both()).toEqual([200, 200]);
    await stack.removeEditor();
    expect(await both()).toEqual([403, 403]);
    expect(await open.closed).toBe(4403);
    const page = await stack.call(
      editor,
      "GET",
      `/p/${stack.projectId}/authoring`,
    );
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe(`/p/${stack.projectId}/research`);
  }, 30_000);
});
