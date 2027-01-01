// The whole path (#287): real Research, real Authoring, one database, and real
// Chromium. Runs where VERA_AUTHORING_CHECKOUT names a Script to Timeline
// checkout; the ordinary suites cover the same rules with a stand-in.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { busyPerson, openPage } from "./busy-person.ts";
import { liveEdit, passed } from "./live-edit.ts";
import { usageLimits } from "../../apps/cloud-api/src/usage-limits.ts";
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

  // #890. The page itself asks for at most 6 footage pictures at once.
  it("opens a script with 60 pieces of footage without meeting the limit on requests at once", async () => {
    const owner = await stack.signIn("owner");
    const project = await stack.addProject(owner);
    const plain = await openPage(browser, stack, "owner", project);
    expect(plain.refused).toBe(0);
    expect(plain.most).toBeLessThanOrEqual(
      usageLimits.writes.inFlight.perPerson,
    );
    const script = await stack.edit(owner, project);
    await script.addFootage(60);
    script.close();
    const opened = await openPage(browser, stack, "owner", project);
    expect(opened).toMatchObject({ pictures: 60, refused: 0 });
    // An Authoring checkout from before that change asks for all 60 together. They
    // wait their turn, and are still not refused.
    expect(opened.most).toBeLessThanOrEqual(
      usageLimits.writes.inFlight.perPerson +
        usageLimits.writes.waiting.perPerson,
    );
  }, 60_000);

  it("saves every edit of a key held down for 20 seconds, on one connection", async () => {
    const owner = await stack.signIn("owner");
    const project = await stack.addProject(owner);
    const writer = await stack.edit(owner, project);
    const before = writer.text();
    // About 30 repeats a second: more than the 20 that pass, so many wait.
    const until = Date.now() + 20_000;
    let typed = "";
    for (let n = 0; Date.now() < until; n++) {
      const text = `${n},`;
      typed += text;
      writer.type(text);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(writer.unsynced()).toBe(true);
    await expect
      .poll(() => writer.unsynced(), { timeout: 40_000, interval: 200 })
      .toBe(false);
    expect(writer.closedWith()).toBeUndefined();
    const reader = await stack.edit(owner, project);
    expect(reader.text()).toBe(before + typed);
    reader.close();
    writer.close();
  }, 80_000);

  it("lets someone in another project open a script and type while one person sends 512 requests at once", async () => {
    const result = await busyPerson(stack, 512, 5);
    const told = JSON.stringify(result);
    // The flood was real: some of it ran, and most was refused.
    expect(result.answers["200"], told).toBeGreaterThan(20);
    expect(result.answers["429"], told).toBeGreaterThan(392);
    expect(result.failed, told).toBe(0);
    expect(result.joinedMs, told).toBeDefined();
    expect(result.closedEarly, told).toEqual([undefined, undefined]);
    // Without the limit these were about 5,600 and 9,300 ms on this machine.
    expect(result.openingMs.middle, told).toBeLessThan(2_000);
    expect(result.joinedMs, told).toBeLessThan(5_000);
    expect(result.typingMs.middle, told).toBeLessThan(1_000);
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

      // Home uses the last mode recorded through the browser's Cloud API URL (#306).
      const [opened] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url() ===
              `${stack.origin}/cloud-api/api/projects/${stack.projectId}/opened` &&
            response.request().method() === "POST",
        ),
        page.goto(research),
      ]);
      expect(opened.status()).toBe(204);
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

  it("RS1232 chooses a countdown in Research and reads the same saved setting in both modes", async () => {
    const owner = await stack.signIn("owner");
    const project = await stack.addProject(owner);
    const folderRoot = await mkdtemp(
      join(tmpdir(), "vera-countdown-research-"),
    );
    const folder = join(folderRoot, "synthetic-countdown");
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    try {
      await mkdir(folder);
      const producer = await stack.openOwnerEntry();
      const page = await context.newPage();
      // A catalog Owner signed in via the ordinary fixture provider is not a
      // Producer launcher session. Exercise the actual owner admission path.
      await page.goto(producer.launcher, { waitUntil: "domcontentloaded" });
      await page.waitForURL(`${producer.origin}/`);
      const admission = await page.evaluate(async () => {
        const response = await fetch("/cloud-api/api/session");
        const session = await response.json();
        return {
          status: response.status,
          entry: response.headers.get("x-vera-session-entry"),
          authoringAvailable: session.authoringAvailable,
          authoringGated: session.authoringGated,
        };
      });
      expect(admission).toEqual({
        status: 200,
        entry: "owner",
        authoringAvailable: true,
        authoringGated: false,
      });
      await page.goto(`${producer.origin}/p/${project}/research`);
      await page.locator(".research-frame-header").waitFor();
      expect(page.url()).toBe(`${producer.origin}/p/${project}/research`);
      const png = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 9;
        canvas.getContext("2d")!.fillRect(0, 0, 1, 1);
        return canvas.toDataURL("image/png").split(",")[1]!;
      });
      for (const n of [1, 2])
        await writeFile(
          join(folder, `frame_${n}.png`),
          Buffer.from(png, "base64"),
        );
      const openResearchCard = async () => {
        await page.locator("[data-gear]").click();
        await page.locator('[data-set-nav="video"]').click();
        return page.locator('[data-sub="wot"]');
      };
      const row = await openResearchCard();
      await row.locator("[data-wot-choose]").waitFor({ state: "visible" });
      await row.locator('input[type="file"]').setInputFiles(folder);
      await expect
        .poll(() => row.locator("[data-wot-folder]").textContent(), {
          timeout: 20_000,
        })
        .toBe("synthetic-countdown");
      await expect
        .poll(() => row.locator('[data-ps-saved="wot"]').textContent())
        .toBe("Saved.");
      await page.reload();
      const reopened = await openResearchCard();
      await expect
        .poll(() => reopened.locator("[data-wot-folder]").textContent())
        .toBe("synthetic-countdown");
      await page.goto(`${producer.origin}/p/${project}/authoring`);
      await page.locator('#next-frame[data-state="ready"]').waitFor();
      await page.locator("[data-gear]").click();
      await page.locator('[data-set-nav="video"]').click();
      await expect
        .poll(() =>
          page.locator('[data-sub="wot"] [data-wot-folder]').textContent(),
        )
        .toBe("synthetic-countdown");
      // An ordinary sign-in is not offered Authoring, so the same project says
      // why there is no chooser. Waiting here for one is what timed out before.
      stack.next.who = "owner";
      const ordinary = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      try {
        const other = await ordinary.newPage();
        await other.goto(`${stack.origin}/auth/login`);
        await other.goto(`${stack.origin}/p/${project}/research`);
        await other.locator("[data-gear]").click();
        await other.locator('[data-set-nav="video"]').click();
        const card = other.locator('[data-sub="wot"]');
        await card.getByText(/^Authoring is unavailable\./u).waitFor();
        expect(await card.locator("[data-wot-choose]").count()).toBe(0);
      } finally {
        await ordinary.close();
      }
    } finally {
      await context.close();
      await rm(folderRoot, { recursive: true, force: true });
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

  // #286, with nothing pretended but the sign-in page.
  it.each([
    {
      name: "archives, restores and deletes from either mode, and tells whoever has it open",
      delayed: false,
    },
    {
      name: "archives, restores and deletes with a delayed opening mode",
      delayed: true,
    },
  ])(
    "$name",
    async ({ delayed }) => {
      const owner = await stack.signIn("owner");
      const editor = await stack.signIn("editor");
      const api = async (
        who: typeof owner,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        const response = await stack.call(who, method, "/api" + path, body);
        expect(response.status, path).toBeLessThan(300);
        return (await response.json()) as Record<string, never>;
      };
      const name = "Both modes";
      const { id } = await api(owner, "POST", "/projects", { name });
      const { handle } = await api(editor, "GET", "/session/profile");
      const invitation = await api(
        owner,
        "POST",
        `/projects/${id}/invitations`,
        {
          handle,
          role: "editor",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
      );
      await api(editor, "PATCH", `/project-invitations/${invitation.id}`, {
        decision: "accept",
        expectedVersion: invitation.version,
        idempotencyKey: randomUUID(),
      });
      const errors: string[] = [];
      const enter = async (who: "owner" | "editor") => {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
        });
        stack.next.who = who;
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(error.message));
        return page;
      };
      const authoring = async (page: Page) => {
        await page.goto(`${stack.origin}/p/${id}/authoring`);
        await page.locator('#next-frame[data-state="ready"]').waitFor();
      };
      const left = async (page: Page, kind: string) => {
        await page
          .locator(`[data-project-left="${kind}"]`)
          .waitFor({ timeout: 20_000 });
        expect(new URL(page.url()).pathname).toBe("/");
        expect(await page.locator("[data-project-left]").innerText()).toContain(
          name,
        );
        expect(await page.locator(`[data-popen="${id}"]`).count()).toBe(0);
      };
      const ownerPage = await enter("owner");
      await authoring(ownerPage);
      const editorPage = await enter("editor");
      await authoring(editorPage);
      let releaseMode!: () => void;
      const modeRelease = new Promise<void>((resolve) => {
        releaseMode = resolve;
      });
      let heldMode: string | undefined;
      const wrongModeRequests: string[] = [];
      ownerPage.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (
          path === `/p/${id}/research` ||
          (path === `/cloud-api/api/projects/${id}/opened` &&
            request.method() === "POST")
        )
          wrongModeRequests.push(path);
      });
      try {
        // Archived in Authoring. The editor was in Authoring too.
        await ownerPage.locator("[data-gear]").click();
        await ownerPage.locator('[data-set-nav="general"]').click();
        await ownerPage.locator('[data-closure-open="archive"]').click();
        await ownerPage.locator("[data-closure-confirm]:enabled").click();
        await left(ownerPage, "archived");
        await left(editorPage, "archived");
        // Restored from the list, and open for work again in both modes.
        await ownerPage.locator("[data-archived-link]").click();
        if (delayed) {
          await ownerPage.route(
            "**/cloud-api/api/home/opening-modes",
            async (route) => {
              const response = await route.fetch();
              const payload = response.ok() ? await response.json() : null;
              const row = payload?.projects?.find(
                (project: { projectId: string }) => project.projectId === id,
              );
              // Only hold a real response that contains the restored member. An
              // older active-only list must not satisfy this synchronization.
              if (row) {
                heldMode = row.opensIn;
                await modeRelease;
              }
              await route.fulfill({ response });
            },
          );
        }
        await ownerPage.locator(`[data-restore="${id}"]`).click();
        const restored = ownerPage.locator(`[data-popen="${id}"]`);
        if (delayed) {
          await expect
            .poll(() => heldMode, { timeout: 20_000 })
            .toBe("authoring");
          // Restore has completed both list refreshes; the new list initiated
          // a real mode read, but its reply has not been delivered.
          await ownerPage
            .getByText(`“${name}” is back in everyone’s project list.`, {
              exact: true,
            })
            .waitFor();
          expect(await restored.count()).toBe(0);
          await ownerPage
            .getByText("Loading project opening modes…", { exact: true })
            .waitFor();
          expect(wrongModeRequests).toEqual([]);
          releaseMode();
        }
        // The first actionable card, without qualifying its href.
        await restored.click();
        await ownerPage.waitForURL(`${stack.origin}/p/${id}/authoring`);
        await ownerPage.locator('#next-frame[data-state="ready"]').waitFor();
        expect(wrongModeRequests).toEqual([]);
        await ownerPage.goto(`${stack.origin}/p/${id}/research`);
        await ownerPage
          .locator(".research-frame-header")
          .getByRole("heading", { name, exact: true })
          .waitFor();
        await authoring(editorPage);
        // Research moved Delete to the project's menu on Home (#980).
        await ownerPage.locator("[data-vera-home]").click();
        await ownerPage.waitForURL(`${stack.origin}/`);
        await ownerPage.locator(`[data-release-menu-trigger="${id}"]`).click();
        await ownerPage.locator('[data-closure-open="delete"]').click();
        await ownerPage.locator("[data-closure-name]").fill(name);
        await ownerPage.locator("[data-closure-confirm]:enabled").click();
        await ownerPage
          .getByText(`${name} was deleted for everyone.`)
          .waitFor();
        await restored.waitFor({ state: "detached" });
        await left(editorPage, "gone");
        for (const who of [owner, editor])
          for (const path of [
            `/api/projects/${id}/my-membership`,
            `/authoring/projects/${id}/document`,
          ])
            expect((await stack.call(who, "GET", path)).status, path).toBe(403);
        expect(errors).toEqual([]);
      } finally {
        releaseMode();
        if (delayed) await ownerPage.unrouteAll({ behavior: "wait" });
        await ownerPage.context().close();
        await editorPage.context().close();
      }
    },
    90_000,
  );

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

// Separate stack: the legacy fixture above stays local/local, with no list.
describe.skipIf(!canRunStack)(
  "named Editor through both real services (#1191)",
  () => {
    let stack: Stack;
    beforeAll(async () => {
      stack = await startStack(undefined, undefined, { namedEditor: true });
    }, 120_000);
    afterAll(async () => {
      await stack?.stop();
    }, 60_000);

    it("admits only the named outside Editor while the local Owner loses no edit", async () => {
      const owner = await stack.signIn("owner");
      const editor = await stack.signIn("editor");
      expect(owner.transport).toBe("local");
      expect(editor.transport).toBe("outside");
      expect(editor.userId).not.toBe(owner.userId);
      expect(stack.authoringPeople).toEqual([editor.userId]);
      expect(Object.isFrozen(stack.authoringPeople)).toBe(true);
      const base = `/authoring/projects/${stack.projectId}`;
      expect((await stack.call(owner, "GET", base + "/access")).status).toBe(
        200,
      );
      expect((await stack.call(editor, "GET", base + "/access")).status).toBe(
        200,
      );
      const outsideOwner = { ...owner, transport: "outside" as const };
      expect(
        (await stack.call(outsideOwner, "GET", base + "/access")).status,
      ).toBe(403);
      expect(
        (
          await stack.call(
            { ...outsideOwner, cookie: "" },
            "GET",
            base + "/access",
          )
        ).status,
      ).toBe(403);
      // Ticket obtained locally, then the identical outside marker on the upgrade.
      await expect(
        stack.edit(owner, stack.projectId, "outside"),
      ).rejects.toThrow(/403/u);
      const result = await liveEdit(stack, 12);
      expect(result, JSON.stringify(result)).toSatisfy(passed);
      expect(result.edits).toBeGreaterThan(50);
    }, 60_000);
  },
);
