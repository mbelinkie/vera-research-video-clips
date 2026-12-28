import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

import { loadHelp } from "../apps/web/help-source.ts";
import { buildHelpPages } from "./build-help-pages.ts";

const samples = fileURLToPath(
  new URL("../tests/fixtures/help/", import.meta.url),
);
let parent: string;
let folder: string;
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "vera-help-web-"));
  folder = join(parent, "help");
});
afterEach(() => rm(parent, { recursive: true, force: true }));
const files = async () =>
  (await readdir(folder, { recursive: true })).filter((name) =>
    /\./u.test(name),
  );

it("makes no web page while Help is off, and removes an earlier copy", async () => {
  expect(await buildHelpPages(loadHelp("on", samples), folder)).toBe(19);
  expect(await buildHelpPages(loadHelp(undefined, samples), folder)).toBe(0);
  expect(await readdir(parent)).toEqual([]);
});

it("asks search engines not to list any page, and leaves out what is not public", async () => {
  await buildHelpPages(loadHelp("on", samples), folder);
  const names = await files();
  const pages = names.filter((name) => name.endsWith(".html"));
  expect(pages).toHaveLength(20);
  for (const name of names) {
    const text = await readFile(join(folder, name), "utf8");
    if (name.endsWith(".html"))
      expect(text).toContain(
        '<meta name="robots" content="noindex, nofollow, noarchive"/>',
      );
    // Neither a placeholder nor Authoring's help, in a page or in search.
    expect(text).not.toMatch(/PLACEHOLDER|Sample Authoring/u);
  }
  expect(await readFile(join(folder, "_headers"), "utf8")).toContain(
    "X-Robots-Tag: noindex",
  );
  expect(names).not.toContain("robots.txt");
});

it("links back to VERA only when told where it is", async () => {
  const help = loadHelp("on", samples);
  const home = () => readFile(join(folder, "index.html"), "utf8");
  await buildHelpPages(help, folder);
  expect(await home()).not.toContain("Open VERA");
  await buildHelpPages(help, folder, "https://vera.example/");
  expect(await home()).toContain('href="https://vera.example/"');
  await expect(
    buildHelpPages(help, folder, "javascript:alert(1)"),
  ).rejects.toThrow("https://");
});
