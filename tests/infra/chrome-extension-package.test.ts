import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { pngDimensions } from "../../apps/chrome-extension/src/highlight-geometry.mjs";

const source = resolve("apps/chrome-extension");
const packager = resolve("scripts/package-chrome-extension.py");
const draft = resolve("docs/chrome-web-store-review.md");

type Manifest = {
  action: { default_popup: string; default_icon: Record<string, string> };
  background: { service_worker: string };
  icons: Record<string, string>;
  options_page: string;
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
};

function manifestAt(directory: string): Manifest {
  return JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
}

async function runtimeFiles(directory: string, manifest: Manifest) {
  const files = new Set([
    "manifest.json",
    manifest.action.default_popup,
    ...Object.values(manifest.action.default_icon),
    manifest.background.service_worker,
    manifest.options_page,
    ...Object.values(manifest.icons),
  ]);

  // A Set iterator also visits entries added while walking these references.
  for (const file of files) {
    if (!/\.(?:html|m?js|css)$/.test(file)) continue;
    const contents = readFileSync(join(directory, file), "utf8");
    if (file.endsWith(".html")) {
      const page = new URL(file, "https://extension.invalid/");
      for (const [, reference] of contents.matchAll(
        /\b(?:src|href)\s*=\s*["']([^"']+)["']/g,
      )) {
        const link = new URL(reference!, page);
        if (link.origin === page.origin) files.add(link.pathname.slice(1));
      }
    } else {
      // Chrome loads these by filename and they aren't module imports.
      for (const [, page] of contents.matchAll(
        /(?:runtime\.getURL|location\.replace)\(["'`]([^"'`?#]+)/g,
      )) {
        files.add(page!);
      }
      for (const [, list] of contents.matchAll(/\bfiles:\s*\[([^\]]*)\]/g)) {
        for (const [, script] of list!.matchAll(/["']([^"']+)["']/g))
          files.add(script!);
      }
      const { metafile } = await build({
        absWorkingDir: directory,
        entryPoints: [file],
        bundle: true,
        format: "esm",
        write: false,
        metafile: true,
        loader: { ".png": "dataurl" },
      });
      for (const dependency of Object.keys(metafile.inputs))
        files.add(dependency);
    }
  }
  return [...files].sort();
}

it("builds a byte-identical ZIP containing exactly the extension's runtime files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "vera-chrome-package-"));
  try {
    const archive = join(temp, "extension.zip");
    const unpacked = join(temp, "unpacked");
    execFileSync("python3", [packager, archive]);
    const first = readFileSync(archive);
    execFileSync("python3", [packager, archive]);
    expect(readFileSync(archive).equals(first)).toBe(true);

    const entries: string[] = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          "import json, sys, zipfile\nwith zipfile.ZipFile(sys.argv[1]) as archive:\n    archive.extractall(sys.argv[2])\n    print(json.dumps(archive.namelist()))",
          archive,
          unpacked,
        ],
        { encoding: "utf8" },
      ),
    );
    const manifest = manifestAt(unpacked);
    const expected = await runtimeFiles(unpacked, manifest);
    expect(entries.sort()).toEqual(expected);
    for (const file of expected) {
      expect(file).not.toMatch(
        /(?:^|\/)(?:tests?\/|readme\b|\.env(?:\.|$))|(?:\.d\.mts|\.map|\.pem|\.key)$/i,
      );
      expect(
        readFileSync(join(unpacked, file)).equals(
          readFileSync(join(source, file)),
        ),
        file,
      ).toBe(true);
    }

    expect(Object.keys(manifest.icons)).toEqual(["16", "32", "48", "128"]);
    for (const [size, file] of Object.entries(manifest.icons)) {
      const pixels = Number(size);
      const png = readFileSync(join(unpacked, file)).toString("base64");
      expect(pngDimensions(png), file).toEqual({
        width: pixels,
        height: pixels,
      });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("documents every manifest permission and host permission with a reason", () => {
  const manifest = manifestAt(source);
  const permissions = [
    ...(manifest.permissions ?? []),
    ...(manifest.optional_permissions ?? []),
    ...(manifest.host_permissions ?? []),
    ...(manifest.optional_host_permissions ?? []),
  ];
  const reasons = readFileSync(draft, "utf8").matchAll(
    /^\| `([^`]+)`\s+\|\s+\S[^|]*\|$/gm,
  );
  expect(Array.from(reasons, ([, permission]) => permission).sort()).toEqual(
    permissions.sort(),
  );
});
