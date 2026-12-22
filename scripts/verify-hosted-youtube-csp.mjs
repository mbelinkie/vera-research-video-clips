// #489: run only in Conductor's disposable, locked-dependency checkout.
// The original config is restored before the candidate build; no source or
// artifact mutation is ever made in the retained worktree.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

assert.equal(process.platform, "linux");
assert.ok(process.cwd().startsWith("/tmp/"), "Disposable Linux checkout only");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(git("status", "--porcelain"), "");
const sha = git("rev-parse", "HEAD");
const base = git("merge-base", "HEAD", "refs/remotes/origin/main");
console.log({ sha, base });
// App source is unchanged: the original hosted config + current regression
// harness builds the strict baseline application, using the same locked deps.
assert.equal(
  git(
    "diff",
    "--name-only",
    base,
    "HEAD",
    "--",
    "apps/web/src",
    "apps/web/index.html",
    "package-lock.json",
  ),
  "",
  "Baseline app or dependencies changed; an isolated baseline replay is required",
);
const env = {
  ...process.env,
  CI: "true",
  FORCE_COLOR: "0",
  VERA_RUNTIME_MODE: "",
  VITE_BROWSER_AUTH: "false",
  VITE_MANAGED_RESEARCH: "false",
};
// Use the unconfigured desktop bundle, never the operator's cloud settings.
for (const key of [
  "PUBLIC_API_ORIGIN",
  "COGNITO_DOMAIN",
  "COGNITO_CLIENT_ID",
  "LOCAL_MODEL_CATALOG_TRUST_ROOTS_JSON",
  "ARGOS_SIDECAR_PATH",
])
  delete env[key];
function run(command, args, expected = 0) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  console.log(output);
  console.log({
    command,
    args,
    exit: result.status,
    elapsedMs: Date.now() - started,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, `${command} ${args.join(" ")}`);
  return output;
}
if (process.argv[2] === "--extension") {
  // Same disposable managed-local fixture and no-skip receipt as CI. The
  // fixture itself checks all three ports are free before starting services.
  Object.assign(env, {
    VERA_EXTENSION_REAL_CHROME: "1",
    VERA_EXTENSION_DESTINATION_URL: "http://127.0.0.1:43112",
    VERA_EXTENSION_PROJECT_NAME: "Synthetic capture CI",
    VERA_EXTENSION_PAIR: "1",
    VERA_EXTENSION_CREATE_PROJECT: "1",
    VERA_EXTENSION_HEADLESS: "0",
    PLAYWRIGHT_JSON_OUTPUT_NAME: "test-results/extension.json",
  });
  run("bash", [
    "-c",
    `
set -euo pipefail
mkdir -p test-results e2e-logs
node --import tsx tests/e2e/extension-managed-fixture.ts > e2e-logs/fixture.log 2>&1 &
fixture=$!
trap 'kill "$fixture" 2>/dev/null || true; wait "$fixture" 2>/dev/null || true; cat e2e-logs/fixture.log' EXIT
for _ in $(seq 1 90); do
  grep -q 'Disposable #275 extension fixture ready' e2e-logs/fixture.log && break
  kill -0 "$fixture" || exit 1
  sleep 2
done
grep -q 'Disposable #275 extension fixture ready' e2e-logs/fixture.log
export VERA_EXTENSION_CHROME_PATH="$(node --input-type=module -e 'import { chromium } from "@playwright/test"; console.log(chromium.executablePath())')"
xvfb-run -a node node_modules/@playwright/test/cli.js test -c playwright.extension.config.ts --reporter=line,json
jq -e '.stats.expected >= 7 and .stats.skipped == 0 and .stats.unexpected == 0 and .stats.flaky == 0' test-results/extension.json
`,
  ]);
  assert.equal(git("status", "--porcelain"), "");
  process.exit(0);
}
assert.equal(process.argv.length, 2, "Unknown verification mode");
const strict =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
const hosted = strict.replace(
  "script-src 'self';",
  "script-src 'self' https://www.youtube.com;",
);
const broad = hosted.replace("https://www.youtube.com;", "https:;");
const config = "apps/web/vite.config.ts";
const html = "dist/web/index.html";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function artifact(target, expected) {
  const dir = `dist/${target}`;
  const index = readFileSync(`${dir}/index.html`, "utf8");
  const tags = index.match(
    /<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*>/gu,
  );
  assert.equal(tags?.length, 1);
  assert.equal(tags[0].match(/content="([^"]+)"/u)?.[1], expected);
  // Normal release builds deliberately omit the opt-in performance manifest.
  // Verify the actual relative, local module entry referenced by emitted HTML.
  assert.ok(
    !existsSync(`${dir}/.vite/manifest.json`),
    "Unexpected release manifest",
  );
  const entries = [
    ...index.matchAll(
      /<script\b[^>]*type="module"[^>]*src="([^"\s]+)"[^>]*>/gu,
    ),
  ];
  assert.equal(
    entries.length,
    1,
    `${target} must have exactly one module entry`,
  );
  const entry = entries[0][1];
  assert.match(
    entry,
    /^\.\/assets\/[\w.-]+\.js$/u,
    `${target} entry must be a local build asset`,
  );
  const entryPath = resolve(dir, entry);
  assert.ok(existsSync(entryPath), `${target} entry asset missing`);
  const digest = [hash(index), hash(readFileSync(entryPath))];
  console.log({ target, policy: expected, digest });
  return digest;
}
function browser(expected, policy) {
  const output = run(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "-c",
      "playwright.hosted-youtube.config.ts",
      "--workers=1",
      "--reporter=line",
    ],
    expected,
  );
  const matches = [
    ...output.matchAll(/Research #489 CSP evidence: (\{[^\r\n]*\})/gu),
  ];
  assert.ok(
    matches.length > 0 && matches.every((match) => match[1] === matches[0][1]),
    "Need exact enforced browser evidence, not just a test exit",
  );
  const evidence = JSON.parse(matches[0][1]);
  assert.equal(evidence.meta, policy);
  assert.equal(evidence.documentCsp, null);
  assert.ok(
    Array.isArray(evidence.violations),
    "Missing CSP violation observer evidence",
  );
  return evidence;
}
const blocked = (evidence, origin) =>
  evidence.violations.some(
    ({ directive, disposition, blocked }) =>
      directive.startsWith("script-src") &&
      disposition === "enforce" &&
      (blocked === origin || blocked.startsWith(origin + "/")),
  );
const youtube = "https://www.youtube.com";
const unrelated = "https://not-allowed.invalid";
const original = readFileSync(config);
try {
  writeFileSync(config, execFileSync("git", ["show", `${base}:${config}`]));
  run("npm", ["run", "build:web"]);
  artifact("web", strict);
  const red = browser(1, strict);
  assert.equal(red.bootstrapHits, 0);
  assert.equal(red.widgetHits, 0);
  assert.ok(
    blocked(red, youtube),
    "Baseline must fail for enforced YouTube script CSP",
  );
} finally {
  writeFileSync(config, original);
}
assert.equal(git("status", "--porcelain"), "");

// Hosted -> native, then native -> hosted. Check the other output's bytes
// after each build, plus the actual compiled native root/header.
run("npm", ["run", "build:web"]);
const hostedBefore = artifact("web", hosted);
run("npm", ["run", "build:desktop"]);
assert.deepEqual(artifact("web", hosted), hostedBefore);
const desktopBefore = artifact("desktop-web", strict);
const nativeMain = readFileSync("dist/desktop/main.cjs", "utf8");
assert.ok(nativeMain.includes('"../desktop-web"'));
assert.ok(nativeMain.includes(strict));
assert.ok(!nativeMain.includes(hosted));
run("npm", ["run", "build:web"]);
assert.deepEqual(artifact("desktop-web", strict), desktopBefore);
artifact("web", hosted);
function green() {
  const evidence = browser(0, hosted);
  assert.equal(evidence.bootstrapHits, 1);
  assert.equal(evidence.widgetHits, 1);
  assert.equal(evidence.deniedHits, 0);
  assert.ok(!blocked(evidence, youtube));
  assert.ok(blocked(evidence, unrelated));
}
green();
const built = readFileSync(html, "utf8");
try {
  assert.ok(built.includes(hosted));
  writeFileSync(html, built.replace(hosted, broad));
  const red = browser(1, broad);
  assert.equal(red.bootstrapHits, 1);
  assert.equal(red.widgetHits, 1);
  assert.equal(red.deniedHits, 1);
  assert.ok(
    !blocked(red, unrelated),
    "Broadened CSP must let the forbidden script through",
  );
} finally {
  writeFileSync(html, built);
}
assert.equal(readFileSync(html, "utf8"), built);
green();
assert.equal(git("status", "--porcelain"), "");
console.log(
  "#489 strict baseline red; build orders isolated; candidate green, broad CSP red, restored green.",
);
