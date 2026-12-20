import { readFileSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, createServer, resolveConfig } from "vite";
import { describe, expect, it, vi } from "vitest";
import { withHostedYouTubeCsp } from "../../apps/web/hosted-csp.ts";

const source = readFileSync(
  new URL("../../apps/web/index.html", import.meta.url),
  "utf8",
);
const strict = "script-src 'self';";
const allowed = "script-src 'self' https://www.youtube.com;";

describe("hosted-only YouTube CSP", () => {
  it("changes precisely the script directive in the real strict HTML", () => {
    expect(source.match(/script-src 'self';/gu)).toHaveLength(1);
    expect(withHostedYouTubeCsp(source)).toBe(source.replace(strict, allowed));
  });

  it("leaves matching text outside the CSP meta untouched", () => {
    const extra = "<!-- script-src 'self'; -->";
    expect(withHostedYouTubeCsp(extra + source)).toBe(
      extra + source.replace(strict, allowed),
    );
  });

  it.each([
    source.replace("Content-Security-Policy", "other"),
    source + source,
    source +
      "<META content='script-src https:' HTTP-EQUIV='content-security-policy'>",
    source +
      "<meta http-equiv=Content-Security-Policy content='script-src https:'>",
    source.replace(
      'http-equiv="Content-Security-Policy"',
      "http-equiv='Content-Security-Policy'",
    ),
    source.replace(strict, allowed),
    source.replace(strict, "script-src 'self' https:;"),
    source.replace(strict, strict + " script-src https:;"),
    source.replace(strict, strict + " SCRIPT-SRC https:;"),
    source.replace(strict, strict + " script-src-elem https:;"),
    source.replace(strict, strict + " script-src-attr 'unsafe-inline';"),
    source.replace("connect-src 'self';", "connect-src https:;"),
  ])("fails closed on changed or ambiguous shared CSP %#", (html) => {
    expect(() => withHostedYouTubeCsp(html)).toThrow();
  });
});

const repo = fileURLToPath(new URL("../../", import.meta.url));
const strictPolicy = source.match(/content="(default-src[^"]+)"/u)![1]!;
const hostedPolicy = strictPolicy.replace(strict, allowed);

function policy(html: string) {
  const tags = html.match(
    /<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*>/gu,
  );
  expect(tags).toHaveLength(1);
  return tags![0]!.match(/content="([^"]+)"/u)?.[1];
}

function managedEnv() {
  vi.stubEnv("VERA_RUNTIME_MODE", "managed-local");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("CLOUD_AUTH_MODE", "development");
  vi.stubEnv("LOCAL_AGENT_HOST", "127.0.0.1");
  vi.stubEnv("CLOUD_API_HOST", "127.0.0.1");
  vi.stubEnv("VITE_MANAGED_RESEARCH", "true");
  // Synthetic format-valid launcher credentials; never read a real secret.
  vi.stubEnv(
    "MANAGED_RESEARCH_AUTHORIZATION",
    `Bearer ${"a".repeat(36)}|managed:${"b".repeat(36)}`,
  );
  vi.stubEnv("MANAGED_RESEARCH_CSRF", "c".repeat(64));
}

it("emits distinct renderer HTML and denies both existing outputs in managed dev", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "vera-489-csp-"));
  vi.stubEnv("VERA_RUNTIME_MODE", "");
  try {
    const fixture = join(scratch, "apps/web");
    await mkdir(join(fixture, "src"), { recursive: true });
    await writeFile(
      join(scratch, "package.json"),
      JSON.stringify({ private: true, workspaces: ["apps/*"] }),
    );
    await writeFile(join(fixture, "package.json"), '{"name":"fixture"}');
    await writeFile(join(fixture, "index.html"), source);
    await writeFile(
      join(fixture, "src/main.tsx"),
      'document.body.dataset.test = "fixture";',
    );
    const targets = [
      { config: "vite.config.ts", out: "web", expected: hostedPolicy },
      {
        config: "vite.desktop.config.ts",
        out: "desktop-web",
        expected: strictPolicy,
      },
    ];
    for (const target of targets) {
      const configFile = join(repo, "apps/web", target.config);
      const config = await resolveConfig({ configFile }, "build", "production");
      expect(resolve(config.root, config.build.outDir)).toBe(
        join(repo, "dist", target.out),
      );
      expect(config.build.emptyOutDir).toBe(true);
      expect(config.build.manifest).toBe(false);
      // Use the actual config on a tiny HTML fixture, not the full app bundle.
      // The relative outDir is unchanged, so both outputs coexist in scratch.
      const fixtureConfig = await resolveConfig(
        { configFile, root: fixture },
        "build",
        "production",
      );
      expect(resolve(fixtureConfig.root, fixtureConfig.build.outDir)).toBe(
        join(scratch, "dist", target.out),
      );
      await build({ configFile, root: fixture, logLevel: "silent" });
      expect(
        policy(
          await readFile(
            join(scratch, "dist", target.out, "index.html"),
            "utf8",
          ),
        ),
      ).toBe(target.expected);
    }
    // Building the strict target must not overwrite the hosted output.
    for (const target of targets) {
      expect(
        policy(
          await readFile(
            join(scratch, "dist", target.out, "index.html"),
            "utf8",
          ),
        ),
      ).toBe(target.expected);
    }

    // A managed dev server must not serve either existing renderer output via
    // Vite's workspace-wide /@fs/ file serving. Keep normal source HTML strict.
    managedEnv();
    const vite = await createServer({
      configFile: join(repo, "apps/web/vite.config.ts"),
      root: fixture,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const http = createHttpServer(vite.middlewares);
    try {
      await new Promise<void>((resolve, reject) => {
        http.once("error", reject);
        http.listen(0, "127.0.0.1", resolve);
      });
      const address = http.address();
      if (!address || typeof address === "string") throw new Error("No port");
      const origin = `http://127.0.0.1:${address.port}`;
      const index = await fetch(`${origin}/`);
      expect(index.status).toBe(200);
      expect(policy(await index.text())).toBe(strictPolicy);
      for (const target of targets) {
        const output = join(scratch, "dist", target.out);
        const html = `${origin}/@fs${encodeURI(join(output, "index.html"))}`;
        for (const url of [html, `${html}?v=existing`]) {
          const response = await fetch(url);
          expect(response.status, url).toBe(403);
          expect(await response.text()).not.toContain(target.expected);
        }
        const asset = (await readdir(join(output, "assets"))).find((name) =>
          name.endsWith(".js"),
        );
        expect(asset).toBeDefined();
        const response = await fetch(
          `${origin}/@fs${encodeURI(join(output, "assets", asset!))}`,
        );
        expect(response.status, target.out).toBe(403);
      }
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await vite.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  }
}, 20_000);

it("keeps the managed-local dev config strict and the ordinary hosted dev config transformed", async () => {
  const configFile = join(repo, "apps/web/vite.config.ts");
  try {
    vi.stubEnv("VERA_RUNTIME_MODE", "");
    const hosted = await resolveConfig({ configFile }, "serve");
    expect(hosted.plugins.map(({ name }) => name)).toContain(
      "vera-hosted-youtube-csp",
    );
    managedEnv();
    const managed = await resolveConfig({ configFile }, "serve");
    expect(managed.plugins.map(({ name }) => name)).not.toContain(
      "vera-hosted-youtube-csp",
    );
    expect(managed.server.proxy).toHaveProperty("/extension/v1/");
    expect(managed.server.fs.strict).toBe(true);
    expect(managed.server.fs.deny).toEqual(
      expect.arrayContaining(hosted.server.fs.deny),
    );
    await expect(
      resolveConfig({ configFile }, "build", "development"),
    ).rejects.toThrow(
      "Managed Research Vite cannot build or preview a renderer.",
    );
    for (const entry of [
      configFile,
      join(repo, "apps/web/vite.desktop.config.ts"),
    ]) {
      await expect(
        resolveConfig(
          { configFile: entry },
          "serve",
          "development",
          "development",
          true,
        ),
      ).rejects.toThrow(
        "Managed Research Vite cannot build or preview a renderer.",
      );
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
