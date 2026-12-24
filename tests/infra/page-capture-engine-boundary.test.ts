import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));
const forbidden = /apple|webkit/iu;

it("keeps engine-specific names in engine implementation folders", () => {
  const findings: string[] = [];
  function scan(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const name = relative(root, path).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        if (["node_modules", "dist"].includes(entry.name)) continue;
        // Engine implementations live in their own named subdirectories.
        if (
          /^packages\/providers\/src\/(?:page-capture\/)?engines\/[^/]+$/u.test(
            name,
          )
        )
          continue;
        if (forbidden.test(name)) findings.push(name);
        scan(path);
      } else if (entry.isFile()) {
        if (forbidden.test(name) || forbidden.test(readFileSync(path, "utf8")))
          findings.push(name);
      }
    }
  }
  scan(join(root, "packages/contracts"));
  scan(join(root, "packages/providers"));
  expect(findings).toEqual([]);
});
