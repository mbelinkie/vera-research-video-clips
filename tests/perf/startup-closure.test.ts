import { describe, expect, it } from "vitest";
import { BOOT_KEYS, startupJsFiles } from "./startup-closure.ts";

const [host, desktop] = BOOT_KEYS;

function fixture() {
  return {
    "index.html": {
      file: "assets/index.js",
      isEntry: true,
      imports: ["dispatcher-shared"],
      dynamicImports: [host, desktop, "other-lazy"],
    },
    "dispatcher-shared": { file: "assets/dispatcher-shared.js" },
    [host]: {
      file: "assets/host.js",
      isDynamicEntry: true,
      imports: ["shared", "host-extra"],
      dynamicImports: ["pdf"],
    },
    [desktop]: {
      file: "assets/desktop.js",
      isDynamicEntry: true,
      imports: ["shared-alias"],
    },
    "host-extra": { file: "assets/extra.js", imports: ["shared"] },
    shared: { file: "assets/shared.js", imports: ["cycle"] },
    cycle: { file: "assets/cycle.js", imports: ["shared"] },
    "shared-alias": { file: "assets/shared.js", imports: ["alias-child"] },
    "alias-child": { file: "assets/alias-child.js" },
    "second.html": {
      file: "assets/second.js",
      isEntry: true,
      imports: ["shared"],
    },
    pdf: {
      file: "assets/main-looking.js",
      imports: ["pdf-static"],
      dynamicImports: ["cmap"],
    },
    "pdf-static": { file: "assets/pdf-static.js" },
    cmap: { file: "assets/cmap.js" },
    "other-lazy": { file: "assets/other.js" },
  };
}

const expected = [
  "assets/alias-child.js",
  "assets/cycle.js",
  "assets/desktop.js",
  "assets/dispatcher-shared.js",
  "assets/extra.js",
  "assets/host.js",
  "assets/index.js",
  "assets/second.js",
  "assets/shared.js",
];
const inventory = (manifest: Record<string, { file: string }>) =>
  new Set([
    ...Object.values(manifest).map((chunk) => chunk.file),
    "assets/orphan.js",
  ]);

describe("startup JS closure", () => {
  it("counts the dispatcher, both boot alternatives, every JS entry and static imports once by physical file", () => {
    const manifest = fixture();
    expect([...startupJsFiles(manifest, inventory(manifest))].sort()).toEqual(
      expected,
    );
  });

  it("charges a previously deferred chunk and its static dependencies if they become static", () => {
    const manifest = fixture();
    manifest[host].imports.push("pdf");
    expect([...startupJsFiles(manifest, inventory(manifest))].sort()).toEqual(
      [...expected, "assets/main-looking.js", "assets/pdf-static.js"].sort(),
    );
  });

  it("accepts a boot root statically reachable from the dispatcher", () => {
    const manifest = fixture();
    manifest["index.html"].dynamicImports = [host, "other-lazy"];
    manifest["index.html"].imports.push(desktop);
    expect([...startupJsFiles(manifest, inventory(manifest))].sort()).toEqual(
      expected,
    );
  });

  it("accepts boot edges from a static dependency of the dispatcher", () => {
    const manifest = {
      ...fixture(),
      "dispatcher-shared": {
        file: "assets/dispatcher-shared.js",
        dynamicImports: [host, desktop],
      },
    };
    manifest["index.html"].dynamicImports = ["other-lazy"];
    expect([...startupJsFiles(manifest, inventory(manifest))].sort()).toEqual(
      expected,
    );
  });

  it("ignores non-JS entries and extra manifest metadata", () => {
    const manifest = {
      ...fixture(),
      "theme.css": { file: "assets/theme.css", isEntry: true },
      shared: { ...fixture().shared, css: ["assets/theme.css"], ignored: 42 },
    };
    expect([...startupJsFiles(manifest, inventory(manifest))].sort()).toEqual(
      expected,
    );
  });

  it.each([null, [], {}, 42, "manifest"])(
    "refuses an invalid or empty manifest (%j)",
    (raw) => {
      expect(() => startupJsFiles(raw, inventory(fixture()))).toThrow();
    },
  );

  it("refuses a missing or non-JS dispatcher, even with another entry", () => {
    const manifest = fixture();
    const { "index.html": _dispatcher, ...withoutDispatcher } = manifest;
    expect(() =>
      startupJsFiles(withoutDispatcher, inventory(manifest)),
    ).toThrow(/dispatcher/i);
    expect(() =>
      startupJsFiles(
        {
          ...manifest,
          "index.html": { ...manifest["index.html"], file: "assets/index.css" },
        },
        inventory(manifest),
      ),
    ).toThrow(/dispatcher/i);
    expect(() =>
      startupJsFiles(
        {
          ...manifest,
          "index.html": { ...manifest["index.html"], isEntry: false },
        },
        inventory(manifest),
      ),
    ).toThrow(/dispatcher/i);
  });

  it("refuses a missing declared boot record", () => {
    const manifest = fixture();
    const { [desktop]: _desktop, ...withoutDesktop } = manifest;
    expect(() => startupJsFiles(withoutDesktop, inventory(manifest))).toThrow(
      /desktop-main/,
    );
  });

  it("refuses a boot root disconnected from the dispatcher even if another entry links it", () => {
    const manifest = {
      ...fixture(),
      "second.html": { ...fixture()["second.html"], dynamicImports: [desktop] },
    };
    manifest["index.html"].dynamicImports = [host, "other-lazy"];
    expect(() => startupJsFiles(manifest, inventory(manifest))).toThrow(
      /desktop-main/,
    );
  });

  it("refuses a boot root linked only by a deferred descendant", () => {
    const manifest = fixture();
    manifest["index.html"].dynamicImports = [host, "other-lazy"];
    manifest[host].dynamicImports.push(desktop);
    expect(() => startupJsFiles(manifest, inventory(manifest))).toThrow(
      /desktop-main/,
    );
  });

  it("refuses unknown reachable static imports", () => {
    const manifest = fixture();
    manifest.cycle.imports.push("missing");
    expect(() => startupJsFiles(manifest, inventory(manifest))).toThrow(
      /missing/,
    );
  });

  it("refuses missing startup output, including a non-entry dependency", () => {
    const manifest = fixture();
    const files = inventory(manifest);
    files.delete("assets/alias-child.js");
    expect(() => startupJsFiles(manifest, files)).toThrow(/alias-child/);
  });

  it.each([
    "",
    "/assets/shared.js",
    "../shared.js",
    "assets/../shared.js",
    "assets/./shared.js",
    "assets//shared.js",
    "assets\\shared.js",
    "C:/shared.js",
    "assets/\0shared.js",
    "assets/shared.css",
    "assets/shared.mjs",
  ])(
    "refuses invalid startup output %j even if present in the supplied inventory",
    (file) => {
      const manifest = { ...fixture(), shared: { file } };
      expect(() => startupJsFiles(manifest, inventory(manifest))).toThrow();
    },
  );

  it.each([
    { imports: null },
    { imports: "shared" },
    { imports: [""] },
    { dynamicImports: [1] },
    { isEntry: "true" },
    { isDynamicEntry: null },
    { file: 12 },
  ])("refuses malformed used manifest fields (%j)", (fields) => {
    const manifest = fixture();
    expect(() =>
      startupJsFiles(
        {
          ...manifest,
          shared: { ...manifest.shared, ...fields },
        },
        inventory(manifest),
      ),
    ).toThrow();
  });
});
