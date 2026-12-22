import { defineConfig } from "vite";
import { webConfig } from "./vite.config.ts";

export default defineConfig(({ command, isPreview }) =>
  webConfig("desktop", command, isPreview),
);
