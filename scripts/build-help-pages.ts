/**
 * Makes the web copy of VERA's help from the text files in /help (#840):
 *   VITE_RESEARCH_HELP=https://help.example npm run build:help -- [VERA's address]
 * It writes dist/help and nothing else: it does not host or publish anything.
 * With Help off, or no page approved, it writes nothing and removes a copy
 * that an earlier run left there.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { loadHelp } from "../apps/web/help-source.ts";
import type { HelpText } from "../apps/web/src/help/help-text.ts";
import {
  helpWebFiles,
  helpWebIndex,
  publicPages,
} from "../apps/web/src/help/help-web.tsx";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Returns how many pages it wrote. */
export async function buildHelpPages(
  help: HelpText | null,
  folder: string,
  vera = "",
): Promise<number> {
  if (vera && !(URL.canParse(vera) && new URL(vera).protocol === "https:"))
    throw new Error("VERA's address must start with https://");
  await rm(folder, { recursive: true, force: true });
  const pages = help ? publicPages(help).length : 0;
  if (!help || !pages) return 0;
  for (const [path, text] of helpWebFiles(help, vera)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), text);
  }
  await build({
    entryPoints: {
      help: at("../apps/web/src/help/help-web-script.ts"),
    },
    outdir: folder,
    bundle: true,
    minify: true,
    format: "iife",
    target: "es2022",
    define: { __HELP_INDEX__: JSON.stringify(helpWebIndex(help)) },
  });
  await build({
    entryPoints: { help: at("../apps/web/src/help/help-web.css") },
    outdir: folder,
    bundle: true,
    minify: true,
    target: "chrome120",
  });
  return pages;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  const pages = await buildHelpPages(
    loadHelp(process.env.VITE_RESEARCH_HELP),
    at("../dist/help"),
    process.argv[2],
  );
  console.log(
    pages
      ? `Wrote ${pages} help pages to dist/help. Nothing was published.`
      : "Help is off, or no page is approved yet. No web pages were made.",
  );
}
