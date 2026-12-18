import { defineConfig } from "vite";
import { webConfig } from "./vite.config.ts";

export default defineConfig(({ command }) => webConfig("desktop", command));
