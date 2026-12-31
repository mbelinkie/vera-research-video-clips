import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import { SharedProjectCatalog } from "@research-video/catalog";
import { confirmedClipExportSourceRights } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { describe, expect, it } from "vitest";

import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import { rendererContentSecurityPolicy } from "../../apps/desktop/src/renderer-csp.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import { confirmRightsBasis } from "../fixtures/rights-basis.ts";

const root = new URL("../../", import.meta.url);
const execFileAsync = promisify(execFile);
const packageJson = JSON.parse(
  readFileSync(new URL("package.json", root), "utf8"),
) as {
  productName: string;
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
  it("renders a Library export into the newly selected folder after restarting the bundled agent", async () => {
    const packageRoot = await realpath(
      await mkdtemp(join(tmpdir(), "vera-84-desktop-smoke-")),
    );
    const database = await createMigratedCloudTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:desktop-export",
    };
    const cloud = createCloudApi({ catalog, authenticate: async () => actor });
    try {
      const cloudOrigin = await cloud.listen({ host: "127.0.0.1", port: 0 });
      await catalog.registerUser(actor, "Fixture exporter");
      const project = await catalog.createProject(actor, {
        name: "Desktop fixture",
      });
      await confirmRightsBasis(catalog, actor, project.id);
      const trackId = randomUUID();
      const video = {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "Synthetic color and tone fixture",
        durationMs: 4_000,
      };
      const evidence = {
        language: "en",
        text: "Fixture",
        trackId,
        trackVersion: 1,
        timingPrecision: "word" as const,
      };
      const clip = await catalog.createClipCandidate(actor, project.id, {
        idempotencyKey: "fixture-clip",
        video,
        selection: {
          trackId,
          transcriptVersion: 1,
          firstSegmentId: randomUUID(),
          lastSegmentId: randomUUID(),
          firstTokenId: randomUUID(),
          lastTokenId: randomUUID(),
          transcriptStartMs: 500,
          transcriptEndMs: 1_500,
          exportStartMs: 0,
          exportEndMs: 2_000,
          text: evidence.text,
          timingPrecision: "word",
        },
        languageEvidence: {
          schemaVersion: 2,
          native: { ...evidence, role: "native" },
          english: { ...evidence, role: "english" },
        },
        notes: "",
        tags: [],
      });

      await execFileAsync(
        process.execPath,
        ["--import", "tsx", "scripts/build-desktop.ts", packageRoot],
        { cwd: root, env: { PATH: process.env.PATH }, timeout: 20_000 },
      );
      const output = join(packageRoot, "output");
      const previous = join(packageRoot, "previous");
      await Promise.all([mkdir(output), mkdir(previous)]);
      const ytDlp = join(packageRoot, "fixture-yt-dlp");
      await writeFile(
        ytDlp,
        `#!${process.execPath}
const { copyFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[1] === "--version") console.log("2026.01.01");
else if (args[1] === "--help") console.log("--simulate --dump-single-json");
else {
  const output = args[args.indexOf("--output") + 1];
  if (!output || args.at(-1) !== "https://www.youtube.com/watch?v=M7lc1UVf-VE") process.exit(1);
  copyFileSync(new URL(${JSON.stringify(new URL("tests/fixtures/media/synthetic-4s.mp4", root).href)}), output.replace("%(ext)s", "mp4"));
}
`,
        { mode: 0o700 },
      );
      const ffmpeg = await realpath(
        (await execFileAsync("which", ["ffmpeg"])).stdout.trim(),
      );
      const ffprobe = await realpath(
        (await execFileAsync("which", ["ffprobe"])).stdout.trim(),
      );
      const fixture = {
        projectId: project.id,
        clipId: clip.id,
        sourceRights: confirmedClipExportSourceRights(video),
        output,
        previous,
        tools: { yt_dlp: ytDlp, ffmpeg, ffprobe },
      };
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
              authorization: "Bearer " + process.env.DESKTOP_SESSION_SECRET,
              "x-research-video-session": process.env.DESKTOP_SESSION_SECRET,
              "x-research-video-native-action": process.env.DESKTOP_NATIVE_ACTION_SECRET,
            };
            const { output, previous, tools, projectId, clipId, sourceRights } = JSON.parse(process.argv[1]);
            const post = async (path, body) => {
              const response = await fetch(origin + path, {
                method: "POST",
                headers: { ...headers, "content-type": "application/json" },
                body: JSON.stringify(body),
              });
              const data = await response.text();
              if (!response.ok) throw new Error(path + ": " + response.status + " " + data);
              return JSON.parse(data);
            };
            const select = (target, path, selectionId) =>
              post("/api/desktop-setup/native-selection", { target, path, selectionId });
            const confirmSafeToStop = async () => {
              const response = await fetch(origin + "/api/runtime/quiescence", { headers });
              if (!response.ok || !(await response.json()).safeToStop) {
                throw new Error("Agent is unsafe to stop");
              }
            };
            let requestId;
            ${check}
            process.stdout.write(JSON.stringify({ health, requestId }) + "\\n",
              () => process.exit(0));
          `,
            JSON.stringify(fixture),
          ],
          {
            cwd: packageRoot,
            env: {
              NODE_ENV: "production",
              APP_RUNTIME_ROLE: "desktop-local",
              LOCAL_AGENT_PORT: "0",
              DATA_DIR: join(packageRoot, "data"),
              PUBLIC_API_ORIGIN: cloudOrigin,
              PATH: [process.env.PATH, "/usr/bin", "/bin"]
                .filter(Boolean)
                .join(delimiter),
              DESKTOP_SESSION_SECRET: "s".repeat(43),
              DESKTOP_NATIVE_ACTION_SECRET: "n".repeat(43),
            },
            timeout: 20_000,
          },
        );
        const result = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
          health: unknown;
          requestId?: string;
        };
        expect(result.health).toMatchObject({
          service: "local-agent",
          status: "ok",
        });
        return result.requestId;
      };
      await launch(`
        for (const [target, path] of Object.entries(tools)) await select(target, path);
        for (const disclosure of ["rights", "privacy"]) {
          await post("/api/desktop-setup/actions", {
            action: "set_" + disclosure + "_acknowledgement", acknowledged: true,
          });
        }
        await post("/api/desktop-setup/actions", { action: "set_worker_enabled", enabled: true });
        await post("/api/desktop-setup/actions", {
          action: "set_export_source_provider", provider: "yt_dlp",
        });
        await select("output_root", previous);
        await confirmSafeToStop();
      `);
      await launch(`
        const { randomUUID } = await import("node:crypto");
        const selectionId = randomUUID();
        await select("output_root", output, selectionId);
        // Replay the operation as if the first reply had been lost.
        const selection = await select("output_root", output, selectionId);
        if (JSON.stringify(selection).includes(output)) {
          throw new Error("Native output selection failed or exposed a path");
        }
        await confirmSafeToStop();
      `);
      const requestId = await launch(`
        await post("/api/export-workers/register", {});
        const route = "/api/projects/" + projectId + "/clip-library";
        const command = {
          clipIds: [clipId],
          settingsSelection: {
            base: "application_default",
            overrides: { omitSubtitleFilesForConfirmedEnglish: true },
          },
        };
        const preflight = await post(route + "/export-preflight", command);
        const submitted = await post(route + "/exports", {
          ...command,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: true,
          sourceRights: [{ clipId, sourceRights }],
        });
        requestId = submitted.request.id;
        const claimed = await post("/api/export-deliveries/claim", {});
        if (claimed.delivery?.request.id !== requestId) {
          throw new Error("The export worker did not claim the submitted fixture");
        }
        const result = await post("/api/export-deliveries/process", {
          requestId, authorizationConfirmed: true,
        });
        if (result.execution !== "complete") {
          throw new Error("Fixture export did not complete: " + JSON.stringify(result));
        }
        await post("/api/runtime/drain", {});
        await confirmSafeToStop();
      `);
      expect(requestId).toMatch(/^[a-f0-9-]{36}$/u);
      const request = await database.query<{ target_worker_id: string }>(
        "SELECT target_worker_id FROM export_requests WHERE id = $1",
        [requestId],
      );
      expect(request.rows[0]?.target_worker_id).toMatch(/^[a-f0-9-]{36}$/u);
      const managed = join(output, "Research Video Clips Exports");
      const packageName = `clip-${requestId}`;
      expect((await readdir(join(managed, packageName))).sort()).toEqual(
        [
          `${packageName}.jpg`,
          `${packageName}.json`,
          `${packageName}.mp4`,
          "manifest.json",
        ].sort(),
      );
      expect(
        await readdir(join(previous, "Research Video Clips Exports")),
      ).toEqual([]);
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
      await mkdir(managed);
      await launch(`
        // Startup must stay available even when the old artifact root's
        // filesystem identity no longer matches the recreated directory.
        const next = output + "-new";
        const { mkdir } = await import("node:fs/promises");
        try {
          await select("output_root", output);
          throw new Error("Recreated export folder was accepted");
        } catch (error) {
          if (!error.message.includes('"code":"invalid_root"')) throw error;
        }
        await mkdir(next);
        await select("output_root", next);
        await confirmSafeToStop();
      `);
    } finally {
      await cloud.close();
      await database.close();
      await rm(packageRoot, { recursive: true, force: true });
    }
  }, 60_000);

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

  it("uses one VERA package name and the approved icon without renaming native identity", () => {
    expect(packageJson.productName).toBe("VERA");
    expect(forge).toContain('name: "VERA"');
    expect(forge).toContain('CFBundleDisplayName: "VERA"');
    expect(forge).toContain('executableName: "research-video-clips"');
    expect(forgeBundleId).toBe("com.researchvideoclips.desktop");
    expect(forge).toContain('icon: "dist/desktop/vera.icns"');
    const build = readFileSync(
      new URL("scripts/build-desktop.ts", root),
      "utf8",
    );
    expect(build).toContain('resolve(repositoryRoot, "design/logo/vera.icns")');
    expect(build).toContain('resolve(outputRoot, "vera.icns")');
    expect(build).not.toContain("VERA_DESKTOP_OWNER_");
    const icon = readFileSync(new URL("design/logo/vera.icns", root));
    expect(icon.toString("ascii", 0, 4)).toBe("icns");
    expect(icon.readUInt32BE(4)).toBe(icon.length);
    const sizes = [];
    for (let offset = 8; offset < icon.length;) {
      const length = icon.readUInt32BE(offset + 4);
      expect(length).toBeGreaterThan(32);
      expect(offset + length).toBeLessThanOrEqual(icon.length);
      expect(icon.subarray(offset + 8, offset + 16)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
      const width = icon.readUInt32BE(offset + 24);
      expect(icon.readUInt32BE(offset + 28)).toBe(width);
      sizes.push(width);
      offset += length;
    }
    expect(sizes).toEqual([16, 32, 64, 128, 256, 512, 1024]);
    const lock = main.indexOf("app.requestSingleInstanceLock()");
    expect(main.indexOf('app.setPath("userData", profilePath)')).toBeLessThan(
      lock,
    );
    expect(
      main.indexOf('app.setPath("sessionData", profilePath)'),
    ).toBeLessThan(lock);
    expect(main).toContain('app.setPath("userData", profilePath)');
    expect(main).toContain('app.setPath("sessionData", profilePath)');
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
    const sharedPolicy = html.match(/content="(default-src[^"]+)"/u)?.[1];
    expect(sharedPolicy).toBeDefined();
    expect(main).toContain(
      '"content-security-policy": rendererContentSecurityPolicy(url.pathname)',
    );
    for (const path of ["/", "/index.html", "/assets/main.js"]) {
      const policy = rendererContentSecurityPolicy(path);
      expect(policy).toContain("script-src 'self';");
      expect(policy).not.toMatch(/script-src[^;]*https:/u);
      expect(policy).toBe(sharedPolicy);
    }
    const workerPolicy = rendererContentSecurityPolicy(
      "/assets/pdf-ocr-worker-test.js",
    );
    expect(workerPolicy).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect(workerPolicy).not.toMatch(/script-src[^;]*https:/u);
    expect(workerPolicy).not.toContain("'unsafe-eval'");
  });

  it("serves packaged PDF module workers with a JavaScript MIME type", () => {
    expect(main).toContain('"content-type": contentType(extname(filePath))');
    expect(main).toContain('"x-content-type-options": "nosniff"');
    const mimeSwitch = main.slice(main.indexOf("function contentType("));
    expect(mimeSwitch).toMatch(
      /case "\.js":\s*case "\.mjs":\s*return "text\/javascript; charset=utf-8";/u,
    );
    expect(mimeSwitch).toContain('return "application/octet-stream";');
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
    const activate = main.indexOf('app.on("activate", () => {', initialLoad);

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

  it("selects the owner profile before any native authority and never gives it a preload", () => {
    const profile = main.indexOf("await loadDesktopLaunchProfile()");
    const owner = main.indexOf('if (launchProfile.kind === "owner")', profile);
    const native = main.indexOf(
      'const userData = app.getPath("userData")',
      owner,
    );
    const ownerBranch = main.slice(owner, native);
    expect(profile).toBeGreaterThan(-1);
    expect(owner).toBeGreaterThan(profile);
    expect(native).toBeGreaterThan(owner);
    expect(ownerBranch).toContain('mainWindow = createMainWindow("owner")');
    expect(ownerBranch).toContain("await ownerWindow.open(mainWindow)");
    expect(ownerBranch).toContain("reopenOwnerWindow = openOwnerWindow");
    expect(ownerBranch).toContain("(url) => shell.openExternal(url)");
    expect(ownerBranch).toMatch(
      /new OwnerFrontDoorWindow\(\s*launchProfile,\s*startupFailed,/u,
    );
    expect(ownerBranch).toContain("pendingCallbacks.splice(0)");
    expect(ownerBranch).toContain(
      "await openOwnerWindow().catch(startupFailed);",
    );
    expect(ownerBranch).toMatch(/return;\s*\}\s*$/u);
    for (const authority of [
      "new DesktopAuthenticationBroker",
      "startLoopbackCloudCredentialProxy(",
      'await protocol.handle("rvc"',
      "installIpcHandlers({",
      "new LocalServiceSupervisor",
    ])
      expect(main.indexOf(authority)).toBeGreaterThan(native);
    expect(main).toMatch(
      /kind === "native"\s*\?\s*\{ preload: join\(desktopRoot, "preload.cjs"\) \}\s*:\s*\{\}/u,
    );
    expect(main).toContain("if (ownerWindow) return;");
    expect(main).toContain("contextIsolation: true");
    expect(main).toContain("nodeIntegration: false");
    expect(main).toContain("sandbox: true");
    expect(main).toContain("webSecurity: true");
    expect(main).toContain("allowRunningInsecureContent: false");
    expect(main).toContain('setWindowOpenHandler(() => ({ action: "deny" }))');
    expect(main).toContain('on("will-attach-webview"');
    expect(main).toContain("setPermissionCheckHandler(() => false)");
    expect(main).toContain("callback(false)");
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
