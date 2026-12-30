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
  icons: Record<string, string>;
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
};

function manifestAt(directory: string): Manifest {
  return JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
}

type ManifestRule =
  null | "file" | "icons" | [ManifestRule] | { [field: string]: ManifestRule };

// Null marks metadata with no extension file references. New fields must be
// classified before the packaging check can pass.
const manifestRules: ManifestRule = {
  manifest_version: null,
  name: null,
  version: null,
  description: null,
  permissions: null,
  optional_permissions: null,
  host_permissions: null,
  optional_host_permissions: null,
  commands: null,
  action: { default_title: null, default_popup: "file", default_icon: "icons" },
  background: { type: null, service_worker: "file" },
  icons: "icons",
  options_page: "file",
  options_ui: { page: "file", open_in_tab: null },
  content_scripts: [
    {
      js: ["file"],
      css: ["file"],
      matches: null,
      exclude_matches: null,
      include_globs: null,
      exclude_globs: null,
      run_at: null,
      all_frames: null,
      match_about_blank: null,
      match_origin_as_fallback: null,
      world: null,
    },
  ],
  chrome_url_overrides: { bookmarks: "file", history: "file", newtab: "file" },
  side_panel: { default_path: "file" },
  devtools_page: "file",
  sandbox: { pages: ["file"] },
  declarative_net_request: {
    rule_resources: [{ id: null, enabled: null, path: "file" }],
  },
  web_accessible_resources: [
    {
      resources: ["file"],
      matches: null,
      extension_ids: null,
      use_dynamic_url: null,
    },
  ],
};

function manifestFiles(
  value: unknown,
  rule: ManifestRule,
  field: string,
  files: Set<string>,
) {
  if (rule === null) return;
  if (rule === "file" || (rule === "icons" && typeof value === "string")) {
    if (typeof value !== "string" || !value || value.includes("*")) {
      throw new Error(`Cannot check manifest file path at ${field}`);
    }
    files.add(value.replace(/^\//, ""));
    return;
  }
  if (Array.isArray(rule)) {
    if (!Array.isArray(value)) throw new Error(`Expected an array at ${field}`);
    value.forEach((item, index) =>
      manifestFiles(item, rule[0], `${field}[${index}]`, files),
    );
    return;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected an object at ${field}`);
  }
  for (const [key, item] of Object.entries(value)) {
    const path = `${field}.${key}`;
    if (rule !== "icons" && !Object.hasOwn(rule, key)) {
      throw new Error(`Cannot check manifest field ${path}`);
    }
    manifestFiles(item, rule === "icons" ? "file" : rule[key]!, path, files);
  }
}

const extensionOrigin = "https://extension.invalid/";

function htmlReferences(html: string): string[] {
  // The packager already needs Python. Use its parser for HTML attribute syntax.
  return JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        `import json, sys
from html.parser import HTMLParser

references = []

class AssetParser(HTMLParser):
    def handle_starttag(self, tag, attrs):
        references.extend(value for name, value in attrs if name in ("src", "href") and value)

AssetParser().feed(sys.stdin.read())
print(json.dumps(references))`,
      ],
      { input: html, encoding: "utf8" },
    ),
  );
}

async function runtimeFiles(entries: string[], read: (file: string) => string) {
  const zipEntries = new Set(entries);
  const files = new Set(["manifest.json"]);
  manifestFiles(
    JSON.parse(read("manifest.json")),
    manifestRules,
    "manifest",
    files,
  );

  // A Set iterator also visits entries added while walking these references.
  for (const file of files) {
    if (!zipEntries.has(file)) throw new Error(`ZIP is missing ${file}`);
    if (!/\.(?:html|m?js|css)$/.test(file)) continue;
    const contents = read(file);
    const page = new URL(file, extensionOrigin);
    if (file.endsWith(".html")) {
      for (const reference of htmlReferences(contents)) {
        const link = new URL(reference, page);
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
      await build({
        stdin: {
          contents,
          sourcefile: file,
          loader: file.endsWith(".css") ? "css" : "js",
        },
        bundle: true,
        format: "esm",
        write: false,
        logLevel: "silent",
        plugins: [
          {
            name: "check-extension-imports",
            setup(plugin) {
              plugin.onResolve({ filter: /.*/ }, ({ path, kind }) => {
                const css = kind === "import-rule" || kind === "url-token";
                const link = new URL(path, page);
                if (
                  !css &&
                  (link.origin !== page.origin || !/^(?:\.\.?\/|\/)/.test(path))
                ) {
                  return {
                    errors: [{ text: `Unsupported import ${path} in ${file}` }],
                  };
                }
                if (link.origin === page.origin)
                  files.add(link.pathname.slice(1));
                // Walk the exact URL ourselves. esbuild is only the parser.
                return { path, external: true };
              });
            },
          },
        ],
      });
    }
  }
  return [...files].sort();
}

const storeOrigin = "https://vera.matthewbelinkie.com";

/** Builds the ZIP twice and unpacks it. Returns the names in the archive. */
function unpackStoreCopy(temp: string, unpacked: string): string[] {
  const archive = join(temp, "extension.zip");
  execFileSync("python3", [packager, archive]);
  const first = readFileSync(archive);
  execFileSync("python3", [packager, archive]);
  expect(readFileSync(archive).equals(first)).toBe(true);
  return JSON.parse(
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
}

it("builds a byte-identical ZIP containing exactly the extension's runtime files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "vera-chrome-package-"));
  try {
    const unpacked = join(temp, "unpacked");
    const entries = unpackStoreCopy(temp, unpacked);
    const manifest = manifestAt(unpacked);
    const expected = await runtimeFiles(entries, (file) =>
      readFileSync(join(unpacked, file), "utf8"),
    );
    expect(entries.sort()).toEqual(expected);
    for (const file of expected) {
      expect(file).not.toMatch(
        /(?:^|\/)(?:tests?\/|readme\b|\.env(?:\.|$))|(?:\.d\.mts|\.map|\.pem|\.key)$/i,
      );
      // The next test covers the two files the Store copy changes.
      if (file === "manifest.json" || file === "connect.js") continue;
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

function fixtureFiles(manifest: object, files: Record<string, string> = {}) {
  return runtimeFiles(["manifest.json", ...Object.keys(files)], (file) =>
    file === "manifest.json" ? JSON.stringify(manifest) : files[file]!,
  );
}

it("requires unquoted HTML asset paths in the ZIP", async () => {
  const manifest = { action: { default_popup: "popup.html" } };
  const files = {
    "popup.html": "<img src=fixture-proof.png>",
  };
  await expect(fixtureFiles(manifest, files)).rejects.toThrow(
    "ZIP is missing fixture-proof.png",
  );
  await expect(
    fixtureFiles(manifest, { ...files, "fixture-proof.png": "" }),
  ).resolves.toEqual(["fixture-proof.png", "manifest.json", "popup.html"]);
});

it.each([
  [
    "content script",
    {
      content_scripts: [
        {
          matches: ["https://example.invalid/*"],
          js: ["fixture-content.js"],
        },
      ],
    },
    "fixture-content.js",
  ],
  [
    "content stylesheet",
    { content_scripts: [{ css: ["fixture.css"] }] },
    "fixture.css",
  ],
  ["action icon", { action: { default_icon: "fixture.png" } }, "fixture.png"],
  ["options UI", { options_ui: { page: "fixture.html" } }, "fixture.html"],
  [
    "override page",
    { chrome_url_overrides: { newtab: "fixture.html" } },
    "fixture.html",
  ],
  [
    "side panel",
    { side_panel: { default_path: "fixture.html" } },
    "fixture.html",
  ],
  ["sandbox page", { sandbox: { pages: ["fixture.html"] } }, "fixture.html"],
  [
    "ruleset",
    { declarative_net_request: { rule_resources: [{ path: "fixture.json" }] } },
    "fixture.json",
  ],
  [
    "web-accessible resource",
    { web_accessible_resources: [{ resources: ["fixture.png"] }] },
    "fixture.png",
  ],
])("requires the manifest's %s in the ZIP", async (_, manifest, file) => {
  await expect(fixtureFiles(manifest)).rejects.toThrow(
    `ZIP is missing ${file}`,
  );
  await expect(fixtureFiles(manifest, { [file]: "" })).resolves.toEqual([
    file,
    "manifest.json",
  ]);
});

it.each([
  [{ storage: { managed_schema: "schema.json" } }, "manifest.storage"],
  [{ future_page: "fixture.html" }, "manifest.future_page"],
  [{ action: { future_page: "fixture.html" } }, "manifest.action.future_page"],
  [
    { content_scripts: [{ future_scripts: ["fixture.js"] }] },
    "manifest.content_scripts[0].future_scripts",
  ],
  [{ side_panel: [] }, "manifest.side_panel"],
  [
    { web_accessible_resources: [{ resources: ["images/*"] }] },
    "manifest.web_accessible_resources[0].resources[0]",
  ],
])(
  "rejects manifest references it cannot check (%j)",
  async (manifest, field) => {
    await expect(fixtureFiles(manifest)).rejects.toThrow(field);
  },
);

it.each([
  'import "./connect";',
  'export { connect } from "./connect";',
  'void import("./connect");',
])("requires exact ZIP paths for %s", async (script) => {
  const manifest = { options_page: "welcome.html" };
  const files = {
    "welcome.html": '<script type="module" src="welcome.js"></script>',
    "welcome.js": script,
    "connect.js": "export const connect = true;",
    "connect/index.js": "export const connect = true;",
  };
  await expect(fixtureFiles(manifest, files)).rejects.toThrow(
    "ZIP is missing connect",
  );
  files["welcome.js"] = script.replace(
    "./connect",
    "./connect.js?test#connect",
  );
  await expect(fixtureFiles(manifest, files)).resolves.toEqual([
    "connect.js",
    "manifest.json",
    "welcome.html",
    "welcome.js",
  ]);
});

it("connects the Store copy to VERA's own address and nowhere else", () => {
  const temp = mkdtempSync(join(tmpdir(), "vera-chrome-package-"));
  try {
    const unpacked = join(temp, "unpacked");
    unpackStoreCopy(temp, unpacked);
    expect(manifestAt(unpacked)).toEqual({
      ...manifestAt(source),
      optional_host_permissions: [`${storeOrigin}/*`],
    });

    const unpackedLines = readFileSync(
      join(unpacked, "connect.js"),
      "utf8",
    ).split("\n");
    const sourceLines = readFileSync(join(source, "connect.js"), "utf8").split(
      "\n",
    );
    expect(unpackedLines).toHaveLength(sourceLines.length);
    expect(
      unpackedLines.filter((line, index) => line !== sourceLines[index]),
    ).toEqual([
      `export const DEFAULT_VERA_ORIGIN = "${storeOrigin}";`,
      "export const OTHER_SERVERS_ALLOWED = false;",
    ]);
    // The settings page offers another address only where one is allowed.
    expect(readFileSync(join(unpacked, "options.js"), "utf8")).toContain(
      'byId("different-address").hidden = !OTHER_SERVERS_ALLOWED;',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("documents every permission in the Store copy with a reason", () => {
  const temp = mkdtempSync(join(tmpdir(), "vera-chrome-package-"));
  try {
    const unpacked = join(temp, "unpacked");
    unpackStoreCopy(temp, unpacked);
    const manifest = manifestAt(unpacked);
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
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("discloses the account ID and timestamp sent for regular saves and retries", () => {
  expect(readFileSync(draft, "utf8")).toContain(
    "Regular saves and retries both send the original account ID and the time the save was recorded to the paired Research server.",
  );
});
