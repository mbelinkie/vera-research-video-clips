import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

import { buildHelpHosting } from "./build-help-hosting.ts";
import { helpStaticHost } from "../tests/help/static-host.ts";

const samples = fileURLToPath(
  new URL("../tests/fixtures/help/", import.meta.url),
);
const address = "https://help.example/";
let parent: string;
let site: string;
let source: string;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "vera-help-hosting-"));
  site = join(parent, "site");
  source = join(parent, "source");
});
afterEach(() => rm(parent, { recursive: true, force: true }));

const build = (setting: string | undefined = address, vera = "") =>
  buildHelpHosting(setting, site, vera, samples);
const files = async () =>
  (await readdir(site, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(site.length + 1));
const assertNoSite = async () =>
  expect((await readdir(parent)).filter((name) => name !== "source")).toEqual(
    [],
  );

it("stages only public approved pages, search, styles and static host metadata", async () => {
  expect(await build(address, "https://vera.example/")).toBe(19);
  const names = await files();
  expect(names).toHaveLength(24);
  expect(names.filter((name) => name.endsWith("/index.html"))).toHaveLength(19);
  expect(names).toEqual(
    expect.arrayContaining([
      "index.html",
      "log-clip/index.html",
      "404.html",
      "_headers",
      "help.js",
      "help.css",
    ]),
  );
  expect(names).not.toContain("unapproved/index.html");
  expect(names).not.toContain("write-scene/index.html");
  for (const name of names) {
    expect(name).toMatch(
      /^(?:[a-z0-9-]+\/index\.html|index\.html|404\.html|_headers|help\.(?:js|css))$/u,
    );
    const text = await readFile(join(site, name), "utf8");
    expect(text).not.toMatch(
      /PLACEHOLDER must never show|Sample Authoring|Test words only Authoring people see|This is test text about a scene|write-scene|unapproved\/index/iu,
    );
    if (name.endsWith(".html"))
      expect(text).toContain(
        'name="robots" content="noindex, nofollow, noarchive"',
      );
  }
  const missing = await readFile(join(site, "404.html"), "utf8");
  expect(missing).toContain("<h1>Not found</h1>");
  expect(missing).toContain('<a href="/">Back to Help home</a>');
  expect(missing).not.toContain("Sample page");
  const headers = await readFile(join(site, "_headers"), "utf8");
  expect(headers).toContain("/*\n  X-Robots-Tag: noindex, nofollow, noarchive");
  expect(headers).toContain("X-Content-Type-Options: nosniff");
  expect(headers).toContain("Referrer-Policy: no-referrer");
  expect(headers).toContain("Content-Security-Policy: default-src 'none'");
  expect(headers).toContain("frame-ancestors 'none'");
  expect(headers).toContain("Cache-Control: no-store");
  expect(await readFile(join(site, "index.html"), "utf8")).toContain(
    'href="https://vera.example/"',
  );
});

it("clears an old successful upload when off, including the unset default", async () => {
  for (const setting of [undefined, "", "off", " "]) {
    await build();
    expect(await buildHelpHosting(setting, site, "", samples)).toBe(0);
    await assertNoSite();
  }
});

it("invalid settings and return URLs cannot leave a stale upload", async () => {
  for (const setting of [
    "on",
    "http://help.example",
    "https://help.example/path",
    "https://a:b@help.example/",
    "https://help.example/?secret",
    "https://help.example/#",
  ]) {
    await build();
    await expect(
      buildHelpHosting(setting, site, "", samples),
    ).rejects.toThrow();
    await assertNoSite();
  }
  for (const vera of [
    "http://vera.example/",
    "javascript:alert(1)",
    "https://a:b@vera.example/",
    "https://vera.example/?token=secret",
    "https://vera.example/#secret",
    "https://vera.example/?",
  ]) {
    await build();
    await expect(build(address, vera)).rejects.toThrow("Open VERA");
    await assertNoSite();
  }
});

it("has no upload for an entirely unapproved corpus or approved Authoring only", async () => {
  await mkdir(join(source, "pages"), { recursive: true });
  await mkdir(join(source, "empty-screens"));
  const page = "title: Private draft\nsummary: Draft summary\n";
  const draft = join(source, "pages", "draft.md");
  await writeFile(
    draft,
    `---\n${page}status: placeholder\n---\n\nDraft text.\n`,
  );
  await build();
  expect(await buildHelpHosting(address, site, "", source)).toBe(0);
  await assertNoSite();
  await writeFile(
    draft,
    `---\n${page}status: approved\narea: authoring\n---\n\nDraft text.\n`,
  );
  await build();
  expect(await buildHelpHosting(address, site, "", source)).toBe(0);
  await assertNoSite();
});

it("validates content while off and clears stale output when a source file is invalid", async () => {
  await cp(samples, source, { recursive: true });
  await writeFile(join(source, "pages", "log-clip.md"), "invalid file");
  for (const setting of [undefined, address]) {
    await build();
    await expect(buildHelpHosting(setting, site, "", source)).rejects.toThrow();
    await assertNoSite();
  }
});

it("rebuilds approved text and removes an article withdrawn to placeholder", async () => {
  await cp(samples, source, { recursive: true });
  const page = join(source, "pages", "log-clip.md");
  const original = await readFile(page, "utf8");
  await writeFile(
    page,
    original.replace("Sample page: save a clip", "New fixture heading"),
  );
  expect(await buildHelpHosting(address, site, "", source)).toBe(19);
  expect(await readFile(join(site, "log-clip/index.html"), "utf8")).toContain(
    "New fixture heading",
  );
  expect(await readFile(join(site, "help.js"), "utf8")).toContain(
    "New fixture heading",
  );
  expect(await readFile(join(site, "index.html"), "utf8")).not.toContain(
    "Open VERA",
  );
  await writeFile(
    page,
    original.replace("status: approved", "status: placeholder"),
  );
  expect(await buildHelpHosting(address, site, "", source)).toBe(18);
  expect(await files()).not.toContain("log-clip/index.html");
  const server = helpStaticHost(site);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const path of [
      "/log-clip",
      "/log-clip/",
      "/log-clip/index.html",
      "/unapproved/",
      "/write-scene/",
      "/_headers",
      "/missing/deeper/article/index.html",
    ]) {
      const response = await fetch(base + path, { redirect: "manual" });
      expect(response.status, path).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe(
        "noindex, nofollow, noarchive",
      );
      const missing = await response.text();
      expect(missing).toContain("<h1>Not found</h1>");
      expect(missing).toContain('<a href="/">Back to Help home</a>');
    }
    for (const path of ["/add-source", "/add-source/index.html"]) {
      const response = await fetch(base + path, { redirect: "manual" });
      expect(response.status, path).toBe(308);
      expect(response.headers.get("location")).toBe("/add-source/");
    }
    const article = await fetch(base + "/add-source/");
    expect(article.status).toBe(200);
    expect(await article.text()).toContain("Sample page: add a source");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  expect(await readFile(join(site, "help.js"), "utf8")).not.toContain(
    "New fixture heading",
  );
  expect(await readFile(join(site, "help.js"), "utf8")).not.toContain(
    "Sample page: save a clip",
  );
});

it("never exposes a partial generation and removes the temporary directory on failure", async () => {
  await build();
  await expect(
    buildHelpHosting(address, site, "", samples, async (_help, folder) => {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "index.html"), "partial");
      expect(await readdir(parent)).not.toContain("site");
      throw new Error("injected build failure");
    }),
  ).rejects.toThrow("injected build failure");
  await assertNoSite();
});
