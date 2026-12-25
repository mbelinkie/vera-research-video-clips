import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { expect, test } from "@playwright/test";

import { picture, sizes } from "./app.ts";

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
  const types: Record<string, string> = {
    html: "text/html",
    js: "text/javascript",
    css: "text/css",
  };
  // Any plain file host will do: no VERA is running here.
  server = createServer((request, response) => {
    let path = new URL(request.url!, "http://x").pathname;
    if (path.endsWith("/")) path += "index.html";
    try {
      const body = readFileSync(join(site, normalize(path)));
      response.setHeader("content-type", types[path.split(".").pop()!] ?? "");
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  server.close();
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
    await expect(page).toHaveURL(`${address}/log-clip/index.html`);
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
    await search.fill("keywords");
    await page.getByRole("link", { name: /^Sample feature: keywords/ }).click();
    await expect(page).toHaveURL(
      /handy-research\/index\.html#help-sample-feature-keywords$/u,
    );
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
