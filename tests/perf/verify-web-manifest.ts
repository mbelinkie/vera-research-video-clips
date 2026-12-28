// Manual full-production acceptance; not part of the ordinary unit suite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { measureBundle } from "./budget.ts";
import { BOOT_KEYS, startupJsFiles } from "./startup-closure.ts";

const dist = "dist/web";
const metadata = ".vite/manifest.json";
const env = {
  ...process.env,
  TZ: "UTC",
  NODE_ENV: "production",
  VERA_RUNTIME_MODE: "",
  VITE_BROWSER_AUTH: "false",
  VITE_MANAGED_RESEARCH: "false",
};
function build(...args: string[]) {
  const result = spawnSync("npm", ["run", "build:web", ...args], {
    env,
    stdio: "inherit",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
}
function inventory() {
  const files = new Map<string, string>();
  function walk(relative = "") {
    for (const entry of readdirSync(join(dist, relative), {
      withFileTypes: true,
    })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else {
        assert.ok(entry.isFile(), `Nonregular asset: ${path}`);
        files.set(
          path,
          createHash("sha256")
            .update(readFileSync(join(dist, path)))
            .digest("hex"),
        );
      }
    }
  }
  walk();
  return files;
}

type Chunk = {
  file: string;
  imports?: string[];
  dynamicImports?: string[];
  isEntry?: boolean;
};
console.log(`Node ${process.version}; zlib ${process.versions.zlib}`);
build();
const normal = inventory();
assert.ok(!normal.has(metadata));
build("--", "--manifest");
const measured = inventory();
assert.ok(measured.delete(metadata), "Missing opt-in manifest");
assert.deepEqual(measured, normal);
console.log(
  `Identical nonmanifest relative paths and SHA-256 hashes: ${normal.size}`,
);
const manifest = JSON.parse(
  readFileSync(join(dist, metadata), "utf8"),
) as Record<string, Chunk>;
const js = new Set([...measured.keys()].filter((file) => file.endsWith(".js")));
const startup = startupJsFiles(manifest, js);
for (const key of ["index.html", ...BOOT_KEYS]) {
  assert.ok(startup.has(manifest[key]!.file));
  console.log("Startup root", key, manifest[key]);
}
// Independent static walks illustrate the overlap of both boot paths.
function closure(root: string) {
  const seen = new Set<string>();
  const files = new Set<string>();
  function visit(key: string) {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    assert.ok(chunk, `Missing chunk ${key}`);
    files.add(chunk.file);
    for (const imported of chunk.imports ?? []) visit(imported);
  }
  visit(root);
  return files;
}
const host = closure(BOOT_KEYS[0]);
const desktop = closure(BOOT_KEYS[1]);
const shared = [...host].filter((file) => desktop.has(file));
assert.ok(shared.length > 0, "Expected shared startup files");
const independent = new Set([...closure("index.html"), ...host, ...desktop]);
for (const [key, chunk] of Object.entries(manifest)) {
  if (chunk.isEntry && chunk.file.endsWith(".js")) {
    for (const file of closure(key)) independent.add(file);
  }
}
assert.deepEqual(startup, independent);
const bundle = measureBundle(dist);
const uniqueBytes = [...startup].reduce(
  (sum, file) =>
    sum + gzipSync(readFileSync(join(dist, file)), { level: 9 }).length,
  0,
);
assert.equal(bundle.startupJsGzipBytes, uniqueBytes);
const pdf = Object.entries(manifest).filter(([key]) =>
  /pdf-workspace|pdfjs-dist/i.test(key),
);
assert.ok(
  pdf.some(([key]) => key.includes("pdf-workspace")),
  "Missing PDF workspace",
);
for (const [key, chunk] of pdf) {
  assert.ok(!startup.has(chunk.file), `Unexpected startup PDF output ${key}`);
}
const webPage = manifest["src/web-page-workspace.tsx"];
assert.ok(webPage, "Missing on-demand Web page workspace");
assert.ok(
  !startup.has(webPage.file),
  "Web page workspace is loaded at startup",
);
for (const key of [
  "src/discord-sign-in-screen.tsx",
  "src/discord-settings.tsx",
]) {
  assert.ok(manifest[key], `Missing deferred Discord screen ${key}`);
  assert.ok(
    !startup.has(manifest[key]!.file),
    `Unexpected startup Discord screen ${key}`,
  );
}
console.log("Shared startup files:", shared.sort());
console.log("Startup files:", [...startup].sort());
console.log(
  "Deferred PDF manifest records:",
  pdf.length,
  "total JS outputs:",
  js.size,
);
console.log(
  "Bundle metrics:",
  JSON.stringify(bundle),
  "deferred JS bytes:",
  bundle.jsGzipBytes - bundle.startupJsGzipBytes,
);
build();
assert.ok(!existsSync(join(dist, metadata)), "Ordinary rebuild left metadata");
assert.deepEqual(inventory(), normal);
console.log("Ordinary rebuild removed manifest and retained identical assets");
