import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const execFileAsync = promisify(execFile);
const packageJson = JSON.parse(
  readFileSync(new URL("package.json", root), "utf8"),
) as {
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
};
const forge = readFileSync(new URL("forge.config.cjs", root), "utf8");
const html = readFileSync(new URL("apps/web/index.html", root), "utf8");
const player = readFileSync(
  new URL("apps/web/src/youtube-player.tsx", root),
  "utf8",
);
const main = readFileSync(new URL("apps/desktop/src/main.ts", root), "utf8");
const localAgentReadiness = readFileSync(
  new URL("apps/desktop/src/local-agent-readiness.ts", root),
  "utf8",
);
const playerIdentification = readFileSync(
  new URL("apps/desktop/src/youtube-player-identification.ts", root),
  "utf8",
);
const forgeBundleId = forge.match(/appBundleId: "([^"]+)"/u)?.[1];
const playerAppId = playerIdentification.match(
  /youtubePlayerAppId = "([^"]+)"/u,
)?.[1];

describe("local Intel desktop package boundary", () => {
  it("starts and restarts the bundled local agent with the selected output folder", async () => {
    const packageRoot = await mkdtemp(join(tmpdir(), "vera-84-desktop-smoke-"));
    try {
      await execFileAsync(
        process.execPath,
        ["--import", "tsx", "scripts/build-desktop.ts", packageRoot],
        { cwd: root, env: { PATH: process.env.PATH }, timeout: 20_000 },
      );
      const output = join(await realpath(packageRoot), "output");
      await mkdir(output);
      const launch = async (check: string) => {
        const { stdout } = await execFileAsync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
            let ready;
            process.parentPort = { postMessage: (message) => { ready = message; } };
            await import("./dist/desktop/services/local-agent.mjs");
            if (ready?.type !== "local-agent-ready") {
              throw new Error("No local agent readiness message");
            }
            const origin = "http://127.0.0.1:" + ready.port;
            const response = await fetch(origin + "/health");
            if (!response.ok) throw new Error("Local agent health check failed");
            const health = await response.json();
            const headers = {
              origin: "rvc://app",
              "x-research-video-session": process.env.DESKTOP_SESSION_SECRET,
              "x-research-video-native-action": process.env.DESKTOP_NATIVE_ACTION_SECRET,
            };
            const output = process.argv[1];
            ${check}
            process.stdout.write(JSON.stringify(health) + "\\n",
              () => process.exit(0));
          `,
            output,
          ],
          {
            cwd: packageRoot,
            env: {
              NODE_ENV: "production",
              APP_RUNTIME_ROLE: "desktop-local",
              LOCAL_AGENT_PORT: "0",
              DATA_DIR: join(packageRoot, "data"),
              PUBLIC_API_ORIGIN: "https://invalid.local",
              DESKTOP_SESSION_SECRET: "s".repeat(43),
              DESKTOP_NATIVE_ACTION_SECRET: "n".repeat(43),
            },
            timeout: 10_000,
          },
        );
        expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({
          service: "local-agent",
          status: "ok",
        });
      };
      await launch(`
        const selection = await fetch(origin + "/api/desktop-setup/native-selection", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ target: "output_root", path: output }),
        });
        if (!selection.ok || (await selection.text()).includes(output)) {
          throw new Error("Native output selection failed or exposed a path");
        }
        const quiescence = await fetch(origin + "/api/runtime/quiescence", {
          headers: { ...headers, authorization: "Bearer " + process.env.DESKTOP_SESSION_SECRET },
        });
        if (!(await quiescence.json()).safeToStop) throw new Error("Agent is unsafe to stop");
      `);
      await launch(`
        const config = await fetch(origin + "/api/desktop-setup/runtime-config", { headers });
        if ((await config.json()).outputRoot !== output) {
          throw new Error("Restart did not pick up the selected folder");
        }
      `);
      const managed = join(output, "Research Video Clips Exports");
      await rename(managed, managed + " moved");
      await writeFile(managed, "blocked export directory");
      await launch(`
        const selection = await fetch(origin + "/api/desktop-setup/native-selection", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ target: "output_root", path: output }),
        });
        if (selection.status !== 400 || (await selection.json()).error.code !== "invalid_root") {
          throw new Error("Invalid export folder was not refused after restart");
        }
      `);
      await rm(managed);
      await launch(`
        // Startup must stay available even when the old artifact root's
        // filesystem identity no longer matches the recreated directory.
        const next = output + "-new";
        const { mkdir } = await import("node:fs/promises");
        await mkdir(next);
        const selection = await fetch(origin + "/api/desktop-setup/native-selection", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ target: "output_root", path: next }),
        });
        if (!selection.ok) throw new Error("Could not select a replacement export folder");
      `);
    } finally {
      await rm(packageRoot, { recursive: true, force: true });
    }
  }, 35_000);

  it("pins the approved Electron/Forge toolchain and x64 package path", () => {
    expect(packageJson.devDependencies).toMatchObject({
      electron: "43.4.1",
      "@electron-forge/cli": "7.11.2",
    });
    expect(packageJson.scripts["desktop:package:x64"]).toContain(
      "--platform=darwin --arch=x64",
    );
    expect(forge).toContain("asar: true");
    expect(forge).toContain("osxSign: false");
    expect(forge).toContain('schemes: ["research-video-clips"]');
    expect(forge).toContain("NSAllowsArbitraryLoads: false");
  });

  it("packages only the strict renderer and resolves it without a hosted fallback", () => {
    expect(packageJson.scripts["build:desktop"]).toBe(
      "npm run build:desktop-web && node --import tsx scripts/build-desktop.ts",
    );
    expect(packageJson.scripts["build:desktop-web"]).toBe(
      "vite build --config apps/web/vite.desktop.config.ts",
    );
    expect(packageJson.scripts["build:web"]).toBe(
      "vite build --config apps/web/vite.config.ts",
    );
    expect(main).toContain(
      'const rendererRoot = resolve(desktopRoot, "../desktop-web");',
    );
    expect(main).not.toContain('resolve(desktopRoot, "../web")');
    const { packagerConfig } = createRequire(import.meta.url)(
      "../../forge.config.cjs",
    ) as {
      packagerConfig: { ignore: RegExp[] };
    };
    const ignored = (path: string) =>
      packagerConfig.ignore.some((pattern) => pattern.test(path));
    for (const path of [
      "/dist/web",
      "/dist/web/index.html",
      "/dist/web/assets/a.js",
    ]) {
      expect(ignored(path)).toBe(true);
    }
    for (const path of [
      "/dist",
      "/dist/desktop",
      "/dist/desktop/main.cjs",
      "/dist/desktop-web",
      "/dist/desktop-web/index.html",
      "/dist/desktop-web/assets/a.js",
      "/package.json",
    ]) {
      expect(ignored(path)).toBe(false);
    }
  });

  it("keeps remote code out of the preload-bearing renderer", () => {
    expect(html).toContain("script-src 'self';");
    expect(html).not.toMatch(/script-src[^;]*https:/u);
    expect(player).not.toContain("iframe_api");
    expect(player).not.toContain('createElement("script")');
    expect(player).toContain(
      'sandbox="allow-scripts allow-same-origin allow-presentation"',
    );
    expect(player).toContain(
      'referrerPolicy="strict-origin-when-cross-origin"',
    );
    expect(player).toContain("event.origin !== playerOrigin");
    expect(player).toContain(
      "event.source !== iframeRef.current?.contentWindow",
    );
    expect(player).toContain("target.postMessage(");
    expect(player).toContain("playerOrigin,");
    expect(main).toContain("script-src 'self';");
    expect(main).not.toMatch(/script-src[^;]*https:/u);
    const sharedPolicy = html.match(/content="(default-src[^"]+)"/u)?.[1];
    expect(sharedPolicy).toBeDefined();
    expect(main).toContain(`"${sharedPolicy}"`);
  });

  it("identifies bounded YouTube player requests with the installed app ID", () => {
    expect(playerAppId).toBe(forgeBundleId);
    expect(playerIdentification).toMatch(
      /urls:\s*\[\s*"https:\/\/www\.youtube\.com\/\*",\s*"https:\/\/www\.youtube-nocookie\.com\/\*"\s*\]/u,
    );
    expect(playerIdentification).toContain("Referer = youtubePlayerReferer");
  });

  it("installs identification once on the default session before the first load", () => {
    const hook = "installYouTubePlayerIdentification(session.defaultSession)";
    const ready = main.indexOf("app.whenReady()");
    const install = main.indexOf(hook);
    const firstWindow = main.indexOf("mainWindow = createMainWindow();");
    const initialLoad = main.indexOf(
      'await mainWindow.loadURL("rvc://app/index.html")',
    );
    const activate = main.indexOf('app.on("activate", () => {');

    expect(ready).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(ready);
    expect(firstWindow).toBeGreaterThan(install);
    expect(initialLoad).toBeGreaterThan(firstWindow);
    expect(activate).toBeGreaterThan(initialLoad);
    expect(main.split(hook)).toHaveLength(2);

    const activation = main.slice(activate, main.indexOf("\n  });", activate));
    expect(activation).toContain("mainWindow = createMainWindow();");
    expect(activation).toContain(
      'void mainWindow.loadURL("rvc://app/index.html")',
    );
    expect(activation).not.toContain("installYouTubePlayerIdentification");
    expect(main).toContain(
      'app.on("window-all-closed", () => {\n    mainWindow = undefined;\n    if (process.platform !== "darwin") app.quit();',
    );
    expect(main).not.toMatch(/partition:\s*["']/u);
  });

  it("hardens BrowserWindow and obtains the child-owned port over private IPC", () => {
    expect(main).toContain("contextIsolation: true");
    expect(main).toContain("nodeIntegration: false");
    expect(main).toContain("sandbox: true");
    expect(main).toContain('environment.LOCAL_AGENT_PORT = "0"');
    expect(main).toContain(
      'import { waitForLocalAgentReady } from "./local-agent-readiness.ts";',
    );
    expect(main).toMatch(/waitForLocalAgentReady\(\s*child,/u);
    expect(localAgentReadiness).toContain('child.on("message", onMessage)');
    expect(localAgentReadiness).toContain('"local-agent-ready"');
    expect(localAgentReadiness).toContain("reportPort(port)");
    expect(main).not.toContain("reserveLoopbackPort");
    expect(localAgentReadiness).not.toContain("reserveLoopbackPort");
  });
});
