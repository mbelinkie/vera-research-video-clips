#!/usr/bin/env node
/**
 * Design lift for the Research app (RS-DF-03 #251, RS-DF-04 #252). The tool
 * itself is scripts/design-lift/core.mjs; the regions are in design/lift.json.
 *
 *   node scripts/design-lift.mjs           write the generated files
 *   node scripts/design-lift.mjs --check   fail if they are stale
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runLift } from "./design-lift/core.mjs";

export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export async function liftConfig() {
  return JSON.parse(
    await readFile(path.join(ROOT, "design/lift.json"), "utf8"),
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const check = process.argv.includes("--check");
  const stale = await runLift(ROOT, await liftConfig(), { check });
  if (check && stale.length) {
    console.error(
      `design-lift: stale generated files (run npm run design:lift):\n  ${stale.join("\n  ")}`,
    );
    process.exitCode = 1;
  } else for (const file of check ? [] : stale) console.log(`wrote ${file}`);
}
