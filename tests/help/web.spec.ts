import { execFileSync } from "node:child_process";
import type { Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

import { picture, sizes } from "./app.ts";
import { helpStaticHost } from "./static-host.ts";

let folder: string;
let server: Server;
let address: string;
test.beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "vera-help-pages-"));
  const site = join(folder, "help");
  // In a process of its own: Playwright compiles JSX its own way.
  execFileSync(process.execPath, [
    "--import",
    "tsx",
    "tests/help/build-web.ts",
    site,
  ]);
  // Simulated static host: no VERA or provider connection.
  server = helpStaticHost(site);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  if (server) await new Promise<void>((done) => server.close(() => done()));
  await rm(folder, { recursive: true, force: true });
});

for (const { width, height } of sizes)
  test(`the web pages read, search and copy at ${width}`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width, height },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    const elsewhere: string[] = [];
    page.on("request", (request) => {
      if (!request.url().startsWith(address)) elsewhere.push(request.url());
    });
    page.on("pageerror", (error) => elsewhere.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && !message.text().includes("404"))
        elsewhere.push(message.text());
    });
    await page.goto(`${address}/`);
    await expect(
      page.getByRole("heading", { name: "How can we help?" }),
    ).toBeVisible();
    await picture(page, "web-home");
    await page
      .getByRole("navigation")
      .getByRole("link", { name: "Sample page: save a clip" })
      .click();
    await expect(page).toHaveURL(`${address}/log-clip/`);
    await expect(
      page.getByRole("heading", { name: "Sample page: save a clip" }),
    ).toBeVisible();
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
      "content",
      /noindex/u,
    );
    await expect(page.getByRole("link", { name: "Open VERA" })).toHaveAttribute(
      "href",
      "https://vera.example/",
    );
    await picture(page, "web-page");
    await page.getByRole("button", { name: "Copy link" }).click();
    await expect(page.getByText("Link copied")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${address}/log-clip/`,
    );

    const search = page.getByRole("searchbox", { name: "Search help" });
    await search.focus();
    await page.keyboard.type("zebra");
    await expect(
      page.getByRole("status").filter({ hasText: "Nothing found" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("heading", { name: "Sample page: save a clip" }),
    ).toBeVisible();
    for (const word of ["authoring", "placeholder"]) {
      await search.fill(word);
      await expect(page.getByText(`Nothing found for “${word}”`)).toBeVisible();
    }
    // Punctuation is literal, not a pattern or an ignored separator.
    // The fixture contains "feature:" but not "keywords,".
    await search.fill("feature:");
    await expect(
      page.getByRole("link", { name: /^Sample feature: keywords/ }),
    ).toBeVisible();
    await expect(
      page.locator("mark").filter({ hasText: "feature:" }).first(),
    ).toBeVisible();
    await search.fill("keywords,");
    await expect(page.getByRole("status")).toHaveText(
      "Nothing found for “keywords,”",
    );
    await search.fill("keywords");
    await page.getByRole("link", { name: /^Sample feature: keywords/ }).click();
    await expect(page).toHaveURL(
      /handy-research\/#help-sample-feature-keywords$/u,
    );
    await expect(
      page.locator("#help-sample-feature-keywords"),
    ).toBeInViewport();
    await page.reload();
    await expect(
      page.locator("#help-sample-feature-keywords"),
    ).toBeInViewport();
    expect(elsewhere).toEqual([]);
    await context.close();
  });

test("a web page reads without its script, and on a phone", async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 390, height: 780 },
  });
  const page = await context.newPage();
  await page.goto(`${address}/add-source/`);
  await expect(
    page.getByRole("heading", { name: "Sample page: add a source" }),
  ).toBeInViewport();
  await expect(page.getByRole("button", { name: "Copy link" })).toBeHidden();
  await expect(page.getByRole("searchbox")).toBeHidden();
  await context.close();
});

test("standalone static host redirects directories and serves headers and real 404s", async ({
  request,
  browser,
}) => {
  for (const [path, location] of [
    ["/index.html", "/"],
    ["/log-clip", "/log-clip/"],
    ["/log-clip/index.html?from=test", "/log-clip/?from=test"],
  ] as const) {
    const response = await request.get(address + path, { maxRedirects: 0 });
    expect(response.status()).toBe(308);
    expect(response.headers().location).toBe(location);
  }
  for (const [path, type] of [
    ["/", "text/html"],
    ["/log-clip/", "text/html"],
    ["/help.js", "text/javascript"],
    ["/help.css", "text/css"],
  ] as const) {
    const response = await request.get(address + path);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toBe(type);
    expect(response.headers()["x-robots-tag"]).toBe(
      "noindex, nofollow, noarchive",
    );
    expect(response.headers()["x-content-type-options"]).toBe("nosniff");
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    expect(response.headers()["cache-control"]).toBe("no-store");
    expect(response.headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers()["set-cookie"]).toBeUndefined();
    expect(await response.text()).not.toMatch(
      /PLACEHOLDER must never show|Sample Authoring|Test words only Authoring people see|This is test text about a scene/u,
    );
  }
  for (const path of [
    "/not-a-page/",
    "/unapproved/",
    "/unapproved/index.html",
    "/write-scene/",
    "/write-scene/index.html",
    "/_headers",
    "/pages/log-clip.md",
  ]) {
    const response = await request.get(address + path, { maxRedirects: 0 });
    expect(response.status()).toBe(404);
    expect(response.headers()["x-robots-tag"]).toBe(
      "noindex, nofollow, noarchive",
    );
    const body = await response.text();
    expect(body).toContain("<h1>Not found</h1>");
    expect(body).toContain(
      'name="robots" content="noindex, nofollow, noarchive"',
    );
    expect(body).not.toMatch(
      /Sample page|PLACEHOLDER must never show|Sample Authoring/u,
    );
  }
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${address}/log-clip/index.html`);
    await expect(page).toHaveURL(`${address}/log-clip/`);
    await expect(
      page.getByRole("heading", { name: "Sample page: save a clip" }),
    ).toBeVisible();
    await expect(page.getByRole("searchbox")).toBeVisible();
    expect(await context.cookies()).toEqual([]);
  } finally {
    await context.close();
  }
});

test("missing Help pages link to the same site's home without script", async ({
  browser,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const elsewhere: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).origin !== address)
        elsewhere.push(request.url());
    });
    for (const path of [
      "/not-a-page/",
      "/unapproved/index.html",
      "/missing/deep/path/index.html?from=old-link",
    ]) {
      const response = await page.goto(address + path);
      expect(response?.status()).toBe(404);
      expect(response?.headers()["x-robots-tag"]).toBe(
        "noindex, nofollow, noarchive",
      );
      await expect(
        page.getByRole("heading", { name: "Not found" }),
      ).toBeVisible();
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex, nofollow, noarchive",
      );
      const link = page.getByRole("link", { name: "Back to Help home" });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href", "/");
      await page.keyboard.press("Tab");
      await expect(link).toBeFocused();
      const [home] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url() === `${address}/` &&
            response.request().isNavigationRequest(),
        ),
        page.keyboard.press("Enter"),
      ]);
      expect(home.status()).toBe(200);
      await expect(page).toHaveURL(`${address}/`);
      await expect(
        page.getByRole("heading", { name: "How can we help?" }),
      ).toBeVisible();
    }
    expect(elsewhere).toEqual([]);
    expect(await context.cookies()).toEqual([]);
  } finally {
    await context.close();
  }
});
