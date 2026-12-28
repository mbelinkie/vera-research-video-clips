import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  baselineSchema,
  compareBudget,
  comparisonTable,
  DEFAULT_TOLERANCE,
  measureBundle,
  measuredMetrics,
  receiptSchema,
  type Baseline,
  type Metrics,
} from "./budget.ts";
import { FIXTURE_SEED, FIXTURE_VERSION } from "./fixtures/large-project.ts";
import { RECEIPT_ENV, TIMING_KEYS, VIEWPORT } from "./measurement.ts";
import {
  atomicBaseline,
  parseMode,
  runPerf,
} from "../../scripts/run-research-perf.ts";

const identity = {
  schemaVersion: 1,
  fixtureSeed: FIXTURE_SEED,
  fixtureVersion: FIXTURE_VERSION,
};
const environment = {
  platform: "linux" as const,
  arch: "x64",
  nodeVersion: "v22.23.2",
  browserVersion: "123.0.0.0",
  viewport: VIEWPORT,
  locale: "en-US" as const,
  timezone: "UTC" as const,
};
const bundle = { jsGzipBytes: 100, cssGzipBytes: 200, startupJsGzipBytes: 40 };
const raw = () => ({
  ...identity,
  environment,
  samples: Object.fromEntries(
    TIMING_KEYS.map((key) => [key, [10, 20, 30, 40, 50]]),
  ),
});
const metrics = (): Metrics => measuredMetrics(raw(), bundle);
const baseline = (): Baseline =>
  baselineSchema.parse({
    ...identity,
    environment,
    runner: "test Linux runner",
    tolerance: DEFAULT_TOLERANCE,
    metrics: metrics(),
  });

const directories: string[] = [];
function scratch() {
  const path = mkdtempSync(join(tmpdir(), "research-budget-test-"));
  directories.push(path);
  return path;
}
afterEach(() => {
  for (const path of directories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

describe("strict budget contract", () => {
  it("compares all eight unrounded metrics, passing exact equality only", () => {
    const reference = baseline();
    const boundary = {
      ...metrics(),
      sourcesColdMs: 37.5,
      jsGzipBytes: 125,
      startupJsGzipBytes: 50,
    };
    expect(compareBudget(reference, boundary)).toHaveLength(8);
    expect(compareBudget(reference, boundary).every((row) => row.pass)).toBe(
      true,
    );
    const rows = compareBudget(reference, {
      ...boundary,
      sourcesColdMs: 37.50001,
      jsGzipBytes: 126,
    });
    expect(rows.filter((row) => !row.pass).map((row) => row.key)).toEqual([
      "jsGzipBytes",
      "sourcesColdMs",
    ]);
    expect(comparisonTable(rows)).toContain("FAIL");
    expect(metrics().transcriptOpenMs).toBe(30);
  });

  it("enforces startup and overall independently at exact byte boundaries", () => {
    const base = baseline();
    for (const [override, failed] of [
      [{ startupJsGzipBytes: 51 }, "startupJsGzipBytes"],
      [{ jsGzipBytes: 126 }, "jsGzipBytes"],
    ] as const) {
      const rows = compareBudget(base, { ...metrics(), ...override });
      expect(rows.filter((row) => !row.pass).map((row) => row.key)).toEqual([
        failed,
      ]);
    }
    expect(comparisonTable(compareBudget(base, metrics()))).toContain(
      "startupJsGzipBytes",
    );
  });

  it("accepts the measured #1131 CSS bundle but still enforces its ceiling", () => {
    const reference = baselineSchema.parse(
      JSON.parse(
        readFileSync(new URL("./baseline.json", import.meta.url), "utf8"),
      ),
    );
    const measuredCssBytes = 27543;
    const cssRow = (cssGzipBytes: number) =>
      compareBudget(reference, { ...reference.metrics, cssGzipBytes }).find(
        (row) => row.key === "cssGzipBytes",
      )!;
    expect(reference.metrics.cssGzipBytes).toBe(measuredCssBytes);
    expect(reference.tolerance).toBe(0.25);
    expect(cssRow(measuredCssBytes).pass).toBe(true);
    expect(cssRow(measuredCssBytes).limit).toBe(34428.75);
    const limit = Math.floor(cssRow(measuredCssBytes).limit);
    expect(cssRow(limit).pass).toBe(true);
    expect(cssRow(limit + 1).pass).toBe(false);
  });

  it("rejects invalid startup metrics in references and measurements", () => {
    for (const value of [undefined, 0, -1, 1.5, NaN, Infinity, "40", 101]) {
      const invalid = { ...metrics(), startupJsGzipBytes: value };
      expect(() =>
        compareBudget({ ...baseline(), metrics: invalid }, metrics()),
      ).toThrow();
      expect(() => compareBudget(baseline(), invalid)).toThrow();
      expect(() =>
        measuredMetrics(raw(), { ...bundle, startupJsGzipBytes: value }),
      ).toThrow();
    }
  });

  it("rejects wrong identities, extra and missing keys, nonfinite/invalid metrics", () => {
    const base = baseline();
    for (const invalid of [
      { ...base, fixtureVersion: FIXTURE_VERSION + 1 },
      { ...base, fixtureSeed: FIXTURE_SEED + 1 },
      { ...base, schemaVersion: 2 },
      { ...base, extra: 1 },
      { ...base, tolerance: -1 },
      { ...base, tolerance: Infinity },
      { ...base, environment: { ...environment, platform: "darwin" } },
      {
        ...base,
        environment: { ...environment, viewport: { width: 1024, height: 800 } },
      },
      { ...base, metrics: { ...base.metrics, jsGzipBytes: 1.5 } },
      { ...base, metrics: { ...base.metrics, cssGzipBytes: 0 } },
      { ...base, metrics: { ...base.metrics, sourcesColdMs: NaN } },
      { ...base, metrics: { ...base.metrics, sourcesColdMs: undefined } },
      { ...base, metrics: { ...base.metrics, extra: 1 } },
    ])
      expect(() => compareBudget(invalid, metrics())).toThrow();
    expect(() =>
      compareBudget(base, { ...metrics(), transcriptOpenMs: -1 }),
    ).toThrow();
  });

  it("rejects missing, extra, malformed or nonpositive raw samples rather than dropping outliers", () => {
    const receipt = raw();
    for (const values of [
      undefined,
      [],
      [1, 2, 3, 4],
      [1, 2, 3, 4, 5, 6],
      [1, 2, 3, 4, 0],
      [1, 2, 3, 4, -1],
      [1, 2, 3, 4, NaN],
      [1, 2, 3, 4, Infinity],
      [1, 2, 3, 4, "5"],
      [1, 2, 3, 4, null],
    ])
      expect(() =>
        measuredMetrics(
          {
            ...receipt,
            samples: { ...receipt.samples, sourcesColdMs: values },
          },
          bundle,
        ),
      ).toThrow();
    expect(() =>
      receiptSchema.parse({
        ...receipt,
        samples: { ...receipt.samples, extra: [1, 2, 3, 4, 5] },
      }),
    ).toThrow();
    expect(() =>
      receiptSchema.parse({
        ...receipt,
        environment: { ...environment, browserVersion: "" },
      }),
    ).toThrow();
  });

  it("recursively sums per-file gzip bytes, including deferred and orphan JS only overall", () => {
    const dir = scratch();
    const files = {
      "assets/main.js": "function abc() {}".repeat(100),
      "assets/host.js": "export const hosted = true",
      "assets/desktop.js": "export const desktop = true",
      "assets/shared.js": "export const shared = true",
      "assets/lazy/chunk.js": "export const pdf = 1",
      "assets/orphan.js": "export const orphan = 2",
      "assets/lazy/style.css": "body{color:purple}",
      "assets/lazy/chunk.js.map": "ignored".repeat(1000),
      "assets/worker.mjs": "ignored",
      "index.html": "ignored",
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    const manifest = {
      "index.html": {
        file: "assets/main.js",
        isEntry: true,
        dynamicImports: ["src/hosted-main.tsx", "src/desktop-main.tsx"],
      },
      "src/hosted-main.tsx": {
        file: "assets/host.js",
        imports: ["shared"],
        dynamicImports: ["pdf"],
      },
      "src/desktop-main.tsx": { file: "assets/desktop.js", imports: ["alias"] },
      shared: { file: "assets/shared.js" },
      alias: { file: "assets/shared.js" },
      pdf: { file: "assets/lazy/chunk.js", isDynamicEntry: true },
    };
    writeManifest(dir, manifest);
    const size = (file: keyof typeof files) =>
      gzipSync(files[file], { level: 9 }).length;
    expect(measureBundle(dir)).toEqual({
      jsGzipBytes:
        size("assets/main.js") +
        size("assets/host.js") +
        size("assets/desktop.js") +
        size("assets/shared.js") +
        size("assets/lazy/chunk.js") +
        size("assets/orphan.js"),
      startupJsGzipBytes:
        size("assets/main.js") +
        size("assets/host.js") +
        size("assets/desktop.js") +
        size("assets/shared.js"),
      cssGzipBytes: size("assets/lazy/style.css"),
    });
    symlinkSync(join(dir, "assets/main.js"), join(dir, "link.js"));
    expect(() => measureBundle(dir)).toThrow(/symlink/);
    rmSync(join(dir, "link.js"));
    rmSync(join(dir, "assets/shared.js"));
    expect(() => measureBundle(dir)).toThrow(/missing startup JS output/);
    writeFileSync(join(dir, "assets/shared.js"), files["assets/shared.js"]);
    rmSync(join(dir, ".vite/manifest.json"));
    expect(() => measureBundle(dir)).toThrow();
    writeFileSync(join(dir, ".vite/manifest.json"), "{bad json");
    expect(() => measureBundle(dir)).toThrow();
    writeManifest(dir, manifest);
    rmSync(join(dir, "assets/lazy/style.css"));
    expect(() => measureBundle(dir)).toThrow();
    expect(() => measureBundle(join(dir, "missing"))).toThrow();
  });
});

function writeManifest(dir: string, manifest: unknown) {
  mkdirSync(join(dir, ".vite"), { recursive: true });
  writeFileSync(join(dir, ".vite/manifest.json"), JSON.stringify(manifest));
}

function fakeRun() {
  const root = scratch();
  const path = join(root, "tests/perf/baseline.json");
  mkdirSync(dirname(path), { recursive: true });
  const writeReference = () => writeFileSync(path, JSON.stringify(baseline()));
  const execute = vi.fn<NonNullable<Parameters<typeof runPerf>[0]["execute"]>>(
    (_, argv, { env }) => {
      if (argv.includes("build:web")) {
        const dist = join(root, "dist/web");
        rmSync(dist, { recursive: true, force: true });
        mkdirSync(dist, { recursive: true });
        writeFileSync(join(dist, "index.js"), "x");
        writeFileSync(join(dist, "index.css"), "y");
        const separator = argv.indexOf("--");
        if (
          separator !== -1 &&
          argv.slice(separator + 1).includes("--manifest")
        ) {
          writeManifest(dist, {
            "index.html": {
              file: "index.js",
              isEntry: true,
              dynamicImports: ["src/hosted-main.tsx", "src/desktop-main.tsx"],
            },
            "src/hosted-main.tsx": { file: "index.js" },
            "src/desktop-main.tsx": { file: "index.js" },
          });
        }
      } else {
        writeFileSync(env[RECEIPT_ENV]!, JSON.stringify(raw()), { flag: "wx" });
      }
      return { status: 0 };
    },
  );
  const run = (args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
    runPerf({ root, args, env, platform: "linux", execute, log: () => {} });
  return { root, path, writeReference, execute, run };
}

describe("runner and explicit updates", () => {
  it("rejects unknown args, CI updates and non-Linux runs before invoking a subprocess", () => {
    expect(parseMode([], {})).toBe("check");
    expect(() => parseMode(["--update-baseline", "--other"], {})).toThrow();
    expect(() => parseMode(["--update-baseline"], { CI: "true" })).toThrow();
    expect(() =>
      parseMode(["--update-baseline"], { GITHUB_ACTIONS: "true" }),
    ).toThrow();
    const f = fakeRun();
    expect(() =>
      runPerf({
        root: f.root,
        args: [],
        platform: "darwin",
        execute: f.execute,
      }),
    ).toThrow(/Linux/);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("never writes or creates a baseline in check mode, even on failure", () => {
    const f = fakeRun();
    expect(() => f.run()).toThrow(/ENOENT/);
    expect(existsSync(f.path)).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    f.writeReference();
    const original = readFileSync(f.path, "utf8");
    const before = statSync(f.path);
    const result = f.run();
    expect(result.passed).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(readFileSync(f.path, "utf8")).toBe(original);
    expect(statSync(f.path).mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(join(result.evidence, "summary.md"), "utf8")).toContain(
      "Budget passed",
    );
    const report = JSON.parse(
      readFileSync(join(result.evidence, "comparison.json"), "utf8"),
    );
    expect(report.rows).toHaveLength(8);
    expect(report.deferredJsGzipBytes).toEqual({ reference: 60, current: 0 });
    expect(readFileSync(join(result.evidence, "summary.md"), "utf8")).toContain(
      "Deferred JS",
    );
    const smaller = {
      ...baseline(),
      metrics: { ...metrics(), sourcesColdMs: 1 },
    };
    writeFileSync(f.path, JSON.stringify(smaller));
    const red = f.run();
    expect(red.passed).toBe(false);
    expect(readFileSync(join(red.evidence, "summary.md"), "utf8")).toContain(
      "FAIL",
    );
    expect(readFileSync(f.path, "utf8")).toBe(JSON.stringify(smaller));
    expect(red.evidence).not.toBe(result.evidence);
  });

  it.each([undefined, "/fake/npm-cli.js"])(
    "requests the manifest through the installed npm path (%s) only for the build",
    (npmExecpath) => {
      const f = fakeRun();
      f.writeReference();
      const original = readFileSync(f.path, "utf8");
      const env = npmExecpath ? { npm_execpath: npmExecpath } : {};
      const result = f.run([], env);
      expect(result.passed).toBe(true);
      expect(f.execute.mock.calls).toEqual([
        [
          npmExecpath ? process.execPath : "npm",
          [
            ...(npmExecpath ? [npmExecpath] : []),
            "run",
            "build:web",
            "--",
            "--manifest",
          ],
          {
            cwd: f.root,
            env: {
              ...env,
              TZ: "UTC",
              NODE_ENV: "production",
              VERA_RUNTIME_MODE: "",
              VITE_BROWSER_AUTH: "false",
              VITE_MANAGED_RESEARCH: "false",
              [RECEIPT_ENV]: join(result.evidence, "raw-timings.json"),
            },
          },
        ],
        [
          process.execPath,
          [
            "node_modules/playwright/cli.js",
            "test",
            "--config=playwright.perf.config.ts",
            "--output",
            join(result.evidence, "playwright"),
          ],
          f.execute.mock.calls[0]![2],
        ],
      ]);
      expect(readFileSync(f.path, "utf8")).toBe(original);
    },
  );

  it("fails before the browser without npm manifest passthrough, even after a perf build", () => {
    const f = fakeRun();
    f.writeReference();
    const original = readFileSync(f.path, "utf8");
    const implementation = f.execute.getMockImplementation()!;
    for (const args of [[], ["--update-baseline"]]) {
      expect(f.run()).toMatchObject({ passed: true });
      expect(existsSync(join(f.root, "dist/web/.vite/manifest.json"))).toBe(
        true,
      );
      f.execute.mockImplementationOnce((command, argv, options) =>
        implementation(command, argv.slice(0, argv.indexOf("--")), options),
      );
      const count = f.execute.mock.calls.length;
      expect(() => f.run(args)).toThrow(/ENOENT/);
      expect(f.execute.mock.calls.length).toBe(count + 1);
      expect(existsSync(join(f.root, "dist/web/.vite/manifest.json"))).toBe(
        false,
      );
      expect(readFileSync(f.path, "utf8")).toBe(original);
    }
  });

  it("creates the baseline explicitly and preserves existing tolerance on update", () => {
    const f = fakeRun();
    expect(f.run(["--update-baseline"]).passed).toBe(true);
    const initial = baselineSchema.parse(
      JSON.parse(readFileSync(f.path, "utf8")),
    );
    expect(initial.tolerance).toBe(0.25);
    expect(initial.metrics.sourcesColdMs).toBe(30);
    expect(initial.metrics.startupJsGzipBytes).toBe(
      gzipSync("x", { level: 9 }).length,
    );
    writeFileSync(f.path, JSON.stringify({ ...initial, tolerance: 0.1 }));
    f.run(["--update-baseline"]);
    expect(JSON.parse(readFileSync(f.path, "utf8")).tolerance).toBe(0.1);
  });

  it("fails closed for build failure, browser failure/signal, missing receipt and malformed JSON", () => {
    const f = fakeRun();
    f.writeReference();
    const original = readFileSync(f.path, "utf8");
    const assertUnchanged = () =>
      expect(readFileSync(f.path, "utf8")).toBe(original);
    f.execute.mockReturnValueOnce({ status: 1 });
    expect(() => f.run(["--update-baseline"])).toThrow(
      /Production build failed/,
    );
    expect(f.execute).toHaveBeenCalledTimes(1);
    assertUnchanged();
    for (const failure of [
      { status: 2 },
      { status: null, signal: "SIGTERM" },
      { status: null, error: new Error("spawn") },
    ]) {
      const implementation = f.execute.getMockImplementation()!;
      f.execute
        .mockImplementationOnce(implementation)
        .mockReturnValueOnce(failure);
      expect(() => f.run(["--update-baseline"])).toThrow(
        /Browser measurement failed/,
      );
      assertUnchanged();
    }
    f.execute
      .mockImplementationOnce(f.execute.getMockImplementation()!)
      .mockReturnValueOnce({ status: 0 });
    expect(() => f.run(["--update-baseline"])).toThrow(/ENOENT/);
    assertUnchanged();
    f.execute
      .mockImplementationOnce(f.execute.getMockImplementation()!)
      .mockImplementationOnce((_, __, { env }) => {
        writeFileSync(env[RECEIPT_ENV]!, "{bad json");
        return { status: 0 };
      });
    expect(() => f.run(["--update-baseline"])).toThrow();
    assertUnchanged();
    writeFileSync(f.path, "{bad baseline");
    const count = f.execute.mock.calls.length;
    expect(() => f.run(["--update-baseline"])).toThrow();
    expect(f.execute.mock.calls.length).toBe(count);
    expect(readFileSync(f.path, "utf8")).toBe("{bad baseline");
  });

  it("fails before the browser and never writes the reference on invalid manifest in either mode", () => {
    const f = fakeRun();
    f.writeReference();
    const original = readFileSync(f.path, "utf8");
    const implementation = f.execute.getMockImplementation()!;
    for (const args of [[], ["--update-baseline"]]) {
      f.execute.mockImplementationOnce((...params) => {
        const result = implementation(...params);
        rmSync(join(f.root, "dist/web/.vite/manifest.json"));
        return result;
      });
      const count = f.execute.mock.calls.length;
      expect(() => f.run(args)).toThrow();
      expect(f.execute.mock.calls.length).toBe(count + 1);
      expect(readFileSync(f.path, "utf8")).toBe(original);
    }
    const { startupJsGzipBytes: _, ...oldMetrics } = metrics();
    writeFileSync(
      f.path,
      JSON.stringify({ ...baseline(), metrics: oldMetrics }),
    );
    const count = f.execute.mock.calls.length;
    expect(() => f.run()).toThrow();
    expect(() => f.run(["--update-baseline"])).toThrow();
    expect(f.execute.mock.calls.length).toBe(count);
  });

  it("preserves the existing file and removes owned temporary files when rename fails", () => {
    const f = fakeRun();
    f.writeReference();
    const original = readFileSync(f.path, "utf8");
    const rename = vi.fn(() => {
      throw new Error("rename denied");
    });
    expect(() =>
      atomicBaseline(f.path, { ...baseline(), tolerance: 0.1 }, rename),
    ).toThrow("rename denied");
    expect(readFileSync(f.path, "utf8")).toBe(original);
    expect(readdirSync(dirname(f.path))).toEqual(["baseline.json"]);
  });
});
