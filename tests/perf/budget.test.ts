import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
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
const bundle = { jsGzipBytes: 100, cssGzipBytes: 200 };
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
  it("compares all seven unrounded metrics, passing exact equality only", () => {
    const reference = baseline();
    const boundary = { ...metrics(), sourcesColdMs: 37.5, jsGzipBytes: 125 };
    expect(compareBudget(reference, boundary)).toHaveLength(7);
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

  it("recursively sums per-file gzip bytes, excluding maps and non-JS/CSS assets", () => {
    const dir = scratch();
    mkdirSync(join(dir, "assets/lazy"), { recursive: true });
    const js = ["function abc() {}".repeat(100), "export const v = 1"];
    const css = "body{color:purple}";
    writeFileSync(join(dir, "assets/main.js"), js[0]!);
    writeFileSync(join(dir, "assets/lazy/chunk.js"), js[1]!);
    writeFileSync(join(dir, "assets/lazy/style.css"), css);
    writeFileSync(
      join(dir, "assets/lazy/chunk.js.map"),
      "ignored".repeat(1000),
    );
    writeFileSync(join(dir, "index.html"), "ignored");
    expect(measureBundle(dir)).toEqual({
      jsGzipBytes: js.reduce(
        (sum, text) => sum + gzipSync(text, { level: 9 }).length,
        0,
      ),
      cssGzipBytes: gzipSync(css, { level: 9 }).length,
    });
    rmSync(join(dir, "assets/lazy/style.css"));
    expect(() => measureBundle(dir)).toThrow();
    expect(() => measureBundle(join(dir, "missing"))).toThrow();
  });
});

function fakeRun() {
  const root = scratch();
  const path = join(root, "tests/perf/baseline.json");
  mkdirSync(dirname(path), { recursive: true });
  const writeReference = () => writeFileSync(path, JSON.stringify(baseline()));
  const execute = vi.fn<NonNullable<Parameters<typeof runPerf>[0]["execute"]>>(
    (_, argv, { env }) => {
      if (argv.includes("build:web")) {
        const dist = join(root, "dist/web");
        mkdirSync(dist, { recursive: true });
        writeFileSync(join(dist, "index.js"), "x");
        writeFileSync(join(dist, "index.css"), "y");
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

  it("creates the baseline explicitly and preserves existing tolerance on update", () => {
    const f = fakeRun();
    expect(f.run(["--update-baseline"]).passed).toBe(true);
    const initial = baselineSchema.parse(
      JSON.parse(readFileSync(f.path, "utf8")),
    );
    expect(initial.tolerance).toBe(0.25);
    expect(initial.metrics.sourcesColdMs).toBe(30);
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
