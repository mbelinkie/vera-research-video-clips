/** Prepare the standalone static Help upload directory locally. Never deploy. */
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { helpSetting, loadHelp } from "../apps/web/help-source.ts";
import { HELP_WEB_POLICY } from "../apps/web/src/help/help-web.tsx";
import { buildHelpPages } from "./build-help-pages.ts";

const hostingFolder = fileURLToPath(
  new URL("../dist/help-hosting", import.meta.url),
);
const notFound = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow, noarchive"><meta name="referrer" content="no-referrer"><title>Not found</title></head><body><main><h1>Not found</h1><p><a href="/">Back to Help home</a></p></main></body></html>
`;

function httpsAddress(value: string, message: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  )
    throw new Error(message);
  return url;
}

/**
 * Only call with a dedicated, caller-owned generated directory. The source
 * folder and builder overrides are for isolated local tests, not the CLI.
 */
export async function buildHelpHosting(
  setting: string | undefined,
  folder: string,
  vera = "",
  sourceFolder?: string,
  build = buildHelpPages,
): Promise<number> {
  // Invalidate any old upload before configuration or content can fail.
  await rm(folder, { recursive: true, force: true });
  const configured = helpSetting(setting);
  const help = loadHelp(setting, sourceFolder);
  if (!configured.on) return 0;
  const message =
    "Help hosting requires its root HTTPS address in VITE_RESEARCH_HELP";
  if (!configured.address || httpsAddress(setting!, message).pathname !== "/")
    throw new Error(message);
  const returnAddress = vera
    ? httpsAddress(
        vera,
        "Open VERA must be an HTTPS address without credentials, query or fragment",
      ).href
    : "";
  if (!help) return 0;

  await mkdir(dirname(folder), { recursive: true });
  const temporary = await mkdtemp(join(dirname(folder), ".help-hosting-"));
  try {
    const site = join(temporary, "site");
    const count = await build(help, site, returnAddress);
    if (!count) return 0;
    const headers = await readFile(join(site, "_headers"), "utf8");
    await writeFile(
      join(site, "_headers"),
      headers.trimEnd() +
        "\n  Content-Security-Policy: " +
        HELP_WEB_POLICY +
        "; frame-ancestors 'none'\n  Cache-Control: no-store\n",
    );
    await writeFile(join(site, "404.html"), notFound);
    await rename(site, folder);
    return count;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  const count = await buildHelpHosting(
    process.env.VITE_RESEARCH_HELP,
    hostingFolder,
    process.argv[2],
  );
  console.log(
    count
      ? `Prepared ${count} public articles in dist/help-hosting. Local only; nothing was published.`
      : "Help is off, or there are no approved public pages. No upload directory.",
  );
}
