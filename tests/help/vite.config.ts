/**
 * Builds Research with Help on and the made-up test pages, into its own
 * folder. The real builds have no way to reach those pages.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

import { loadHelp } from "../../apps/web/help-source.ts";
import { webConfig } from "../../apps/web/vite.config.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig(({ command, isPreview }) => {
  const config = webConfig(
    "hosted",
    command,
    isPreview,
    loadHelp("https://help.example", at("../fixtures/help/")),
  );
  return {
    ...config,
    build: { ...config.build, outDir: at("../../dist/web-help") },
  };
});
