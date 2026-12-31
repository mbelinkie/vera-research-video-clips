import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("unpacked extension permissions", () => {
  it("keeps default access narrow and receives no web-page content script", () => {
    const manifest = JSON.parse(
      readFileSync(
        resolve(process.cwd(), "apps/chrome-extension/manifest.json"),
        "utf8",
      ),
    ) as {
      name: string;
      icons: Record<string, string>;
      action: { default_icon: Record<string, string> };
      permissions: string[];
      host_permissions?: string[];
      optional_host_permissions?: string[];
      content_scripts?: unknown[];
      externally_connectable?: unknown;
    };
    expect(manifest.name).toBe("VERA");
    expect(manifest.action.default_icon).toEqual(manifest.icons);
    expect(Object.keys(manifest.icons)).toEqual(["16", "32", "48", "128"]);
    for (const icon of Object.values(manifest.icons))
      expect(existsSync(resolve("apps/chrome-extension", icon))).toBe(true);
    expect(manifest.permissions).toEqual([
      "activeTab",
      "alarms",
      "contextMenus",
      "scripting",
      "storage",
    ]);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual([
      "https://*/*",
      "http://localhost/*",
      "http://127.0.0.1/*",
    ]);
    expect(manifest.content_scripts).toBeUndefined();
    expect(manifest.externally_connectable).toBeUndefined();
  });
});
