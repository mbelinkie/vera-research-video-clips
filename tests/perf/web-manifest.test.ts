import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

it("emits the manifest only on explicit opt-in and clears it on ordinary rebuild", () => {
  const fixture = mkdtempSync(join(tmpdir(), "research-web-manifest-"));
  try {
    const dist = join(fixture, "output");
    const manifestPath = join(dist, ".vite", "manifest.json");
    writeFileSync(
      join(fixture, "index.html"),
      readFileSync(join(root, "apps/web/index.html"), "utf8").replace(
        'src="/src/main.tsx"',
        'src="/main.js"',
      ),
    );
    writeFileSync(join(fixture, "main.js"), 'console.log("fixture");');
    const build = (...flags: string[]) => {
      const result = spawnSync(
        process.execPath,
        [
          join(root, "node_modules/vite/bin/vite.js"),
          "build",
          fixture,
          "--config",
          join(root, "apps/web/vite.config.ts"),
          "--outDir",
          dist,
          ...flags,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_ENV: "production",
            VERA_RUNTIME_MODE: "",
            VITE_BROWSER_AUTH: "false",
            VITE_MANAGED_RESEARCH: "false",
            TZ: "UTC",
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      if (result.error || result.signal || result.status !== 0)
        throw new Error(
          `Fixture build failed: ${result.error ?? result.signal ?? result.status}\n${result.stdout}\n${result.stderr}`,
        );
      expect(existsSync(join(dist, "index.html"))).toBe(true);
    };
    build();
    expect(existsSync(manifestPath)).toBe(false);
    build("--manifest");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest["index.html"]).toMatchObject({ isEntry: true });
    expect(typeof manifest["index.html"].file).toBe("string");
    expect(existsSync(join(dist, manifest["index.html"].file))).toBe(true);
    build();
    expect(existsSync(manifestPath)).toBe(false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);
