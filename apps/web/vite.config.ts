import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type UserConfig } from "vite";
import { helpFolder, loadHelp } from "./help-source.ts";
import { hostedYouTubeCspPlugin } from "./hosted-csp.ts";
import {
  managedResearchPlugin,
  managedResearchProxyOptions,
} from "./managed-proxy.ts";

const managed = process.env.VERA_RUNTIME_MODE === "managed-local";
if (
  managed &&
  (process.env.NODE_ENV === "production" ||
    process.env.CLOUD_AUTH_MODE !== "development" ||
    process.env.LOCAL_AGENT_HOST !== "127.0.0.1" ||
    process.env.CLOUD_API_HOST !== "127.0.0.1" ||
    process.env.VITE_MANAGED_RESEARCH !== "true")
)
  throw new Error(
    "Managed Research Vite is restricted to development loopback.",
  );
const webPort = Number(process.env.WEB_PORT ?? 43_112);
const proxySettings = {
  authorization: process.env.MANAGED_RESEARCH_AUTHORIZATION ?? "",
  csrf: process.env.MANAGED_RESEARCH_CSRF ?? "",
  webPort,
};

export function webConfig(
  target: "hosted" | "desktop",
  command: "build" | "serve",
  isPreview = false,
  help = loadHelp(process.env.VITE_RESEARCH_HELP),
): UserConfig {
  // Preview serves already-built HTML and inherits the dev proxy: never
  // expose hosted script permissions alongside managed proxy credentials.
  if (managed && (command === "build" || isPreview))
    throw new Error(
      "Managed Research Vite cannot build or preview a renderer.",
    );
  return {
    root: fileURLToPath(new URL(".", import.meta.url)),
    // Hosted pages live below `/p/<project>/`, so their files need the root.
    base: target === "hosted" ? "/" : "./",
    // The approved help text, or null: the app never holds a placeholder.
    define: {
      __VERA_HELP__: JSON.stringify(help),
      // Let the build discard the panel import and its styles when Help is off.
      "import.meta.env.VERA_HELP_ENABLED": JSON.stringify(help !== null),
    },
    plugins: [
      react(),
      {
        // Changed help text shows without restarting by hand.
        name: "vera-help-text",
        configureServer(server) {
          server.watcher.add(helpFolder);
          server.watcher.on("change", (file) => {
            if (file.startsWith(helpFolder)) void server.restart();
          });
        },
      },
      ...(target === "hosted" && !managed ? [hostedYouTubeCspPlugin()] : []),
      ...(managed ? [managedResearchPlugin(proxySettings)] : []),
    ],
    server: {
      host: "127.0.0.1",
      port: webPort,
      strictPort: true,
      cors: { origin: `http://127.0.0.1:${webPort}` },
      ...(managed
        ? {
            fs: {
              // Vite otherwise serves the entire workspace through /@fs/,
              // including pre-existing hosted HTML with a permissive CSP.
              // Its deny list replaces (not extends) the pinned Vite defaults.
              deny: [
                ".env",
                ".env.*",
                "*.{crt,pem,key,p12,pfx,cer,der}",
                ".npmrc",
                ".yarnrc.yml",
                "**/.git/**",
                "**/dist/web/**",
                "**/dist/desktop-web/**",
              ],
            },
          }
        : {}),
      proxy: {
        ...(managed
          ? {
              "/extension/v1/": {
                target: `http://127.0.0.1:${process.env.CLOUD_API_PORT ?? 43111}`,
                changeOrigin: false,
              },
            }
          : {}),
        "/local-agent": managed
          ? managedResearchProxyOptions(
              `http://127.0.0.1:${process.env.LOCAL_AGENT_PORT ?? 43110}`,
              proxySettings,
            )
          : {
              target: "http://127.0.0.1:43110",
              changeOrigin: false,
              rewrite: (path) => path.replace(/^\/local-agent/, ""),
            },
        "/cloud-api": managed
          ? managedResearchProxyOptions(
              `http://127.0.0.1:${process.env.CLOUD_API_PORT ?? 43111}`,
              proxySettings,
            )
          : {
              target: "http://127.0.0.1:43111",
              changeOrigin: false,
              rewrite: (path) => path.replace(/^\/cloud-api/, ""),
            },
      },
    },
    build: {
      outDir: target === "hosted" ? "../../dist/web" : "../../dist/desktop-web",
      emptyOutDir: true,
      // The performance runner opts in with --manifest; release builds omit it.
      manifest: false,
    },
  };
}

export default defineConfig(({ command, isPreview }) =>
  webConfig("hosted", command, isPreview),
);
