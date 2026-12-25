/** Reads the help text files and the one setting that switches Help on. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readHelp, type HelpText } from "./src/help/help-text.ts";

export const helpFolder = fileURLToPath(
  new URL("../../help/", import.meta.url),
);

/** VITE_RESEARCH_HELP: empty is off, "on", or the web pages' https address. */
export function helpSetting(value: string | undefined): {
  on: boolean;
  address: string;
} {
  const text = (value ?? "").trim();
  if (!text || text === "off") return { on: false, address: "" };
  if (text === "on") return { on: true, address: "" };
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      "VITE_RESEARCH_HELP must be off, on, or the https address of the help pages.",
    );
  return { on: true, address: url.href.replace(/\/+$/u, "") };
}

const readFolder = (folder: string, name: string) =>
  readdirSync(join(folder, name))
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => ({
      name: `${name}/${file}`,
      text: readFileSync(join(folder, name, file), "utf8"),
    }));

/** The approved help, or null when it is off or nothing is approved yet. */
export function loadHelp(
  setting: string | undefined,
  folder = helpFolder,
): HelpText | null {
  const { on, address } = helpSetting(setting);
  // Read even when off, so a mistake in a file is found before the switch.
  const help = readHelp({
    pages: readFolder(folder, "pages"),
    emptyScreens: readFolder(folder, "empty-screens"),
  });
  return on && help.pages.length ? { address, ...help } : null;
}
