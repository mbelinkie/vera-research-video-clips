import react from "@vitejs/plugin-react";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import { helpFolder, loadHelp } from "./help-source.ts";
import { hostedYouTubeCspPlugin } from "./hosted-csp.ts";
import { hostedOcrAssetsPlugin } from "./hosted-ocr-assets.ts";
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

// Keep Vite's regular imports and preloads for the first attempt. A retry
// needs the same built chunk at a fresh module URL in older browsers.
const retryableScreens = {
  __VERA_WEB_PAGE_CHUNK__: "web-page-workspace.tsx",
  __VERA_ADD_SOURCE_CHUNK__: "add-source-dialog.tsx",
};

function deferredScreenUrls(): Plugin {
  return {
    name: "vera-deferred-screen-urls",
    apply: "build",
    renderChunk(code, chunk, _options, { chunks }) {
      let output = code;
      for (const [marker, screen] of Object.entries(retryableScreens)) {
        if (!output.includes(marker)) continue;
        const fileName = chunk.dynamicImports.find((file) =>
          chunks[file]?.facadeModuleId?.endsWith(`/src/${screen}`),
        );
        if (!fileName)
          this.error(`Missing deferred screen chunk for ${screen}`);
        const path = posix.relative(posix.dirname(chunk.fileName), fileName);
        output = output.replaceAll(marker, path);
      }
      return output === code ? null : { code: output, map: null };
    },
  };
}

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
    resolve: {
      alias:
        target === "desktop"
          ? [
              {
                find: /^\.\/pdf-ocr-assets\.ts$/,
                replacement: fileURLToPath(
                  new URL("./src/pdf-ocr-assets.desktop.ts", import.meta.url),
                ),
              },
            ]
          : [],
    },
    plugins: [
      react(),
      deferredScreenUrls(),
      ...(target === "hosted" ? [hostedOcrAssetsPlugin()] : []),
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
      // A single hosted stylesheet lets gzip compress across feature styles.
      cssCodeSplit: target === "desktop",
      // The performance runner opts in with --manifest; release builds omit it.
      manifest: false,
      rolldownOptions: {
        output: {
          assetFileNames: (asset) =>
            asset.originalFileNames.some((name) =>
              /(?:^|\/)tesseract\.js\/dist\/worker\.min\.js$/.test(name),
            )
              ? "assets/pdf-ocr-worker-[hash][extname]"
              : "assets/[name]-[hash][extname]",
          codeSplitting: {
            groups: [
              {
                // The screen entry itself can be fetched again by URL. Its
                // small shared dependencies must already be in the app graph.
                name: "source-screen-shared",
                test: /\/src\/(?:dialog-focus|audio-original|saved-page-reveal|lifted\/web-page-body-values)\.ts$/,
                includeDependenciesRecursively: false,
              },
            ],
          },
        },
      },
    },
  };
}

export default defineConfig(({ command, isPreview }) =>
  webConfig("hosted", command, isPreview),
);
