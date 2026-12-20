import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, release } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  baselineSchema,
  compareBudget,
  comparisonTable,
  DEFAULT_TOLERANCE,
  measureBundle,
  measuredMetrics,
  receiptSchema,
  type Baseline,
} from "../tests/perf/budget.ts";
import { RECEIPT_ENV, TIMING_KEYS } from "../tests/perf/measurement.ts";

type Execute = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
  },
) => { status: number | null; signal?: string | null; error?: Error };

export function parseMode(args: readonly string[], env: NodeJS.ProcessEnv) {
  if (args.length === 0) return "check";
  if (args.length !== 1 || args[0] !== "--update-baseline")
    throw new Error("Usage: npm run test:perf -- [--update-baseline]");
  if (env.CI || env.GITHUB_ACTIONS)
    throw new Error("Baseline updates are forbidden in CI");
  return "update";
}

export function atomicBaseline(
  path: string,
  baseline: Baseline,
  rename = renameSync,
) {
  const validated = baselineSchema.parse(baseline);
  const temporary = mkdtempSync(join(dirname(path), ".baseline-"));
  try {
    const staged = join(temporary, "baseline.json");
    writeFileSync(staged, JSON.stringify(validated, null, 2) + "\n", {
      flag: "wx",
    });
    rename(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(path, "utf8"));

export function runPerf({
  root,
  args,
  env = process.env,
  platform = process.platform,
  execute = (command, argv, options) =>
    spawnSync(command, argv, { ...options, stdio: "inherit" }),
  log = console.log,
}: {
  root: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execute?: Execute;
  log?: (message: string) => void;
}): { passed: boolean; evidence: string } {
  const mode = parseMode(args, env);
  if (platform !== "linux")
    throw new Error("Research perf requires Linux Chromium");
  const output = join(root, "out/perf");
  mkdirSync(output, { recursive: true });
  const evidence = mkdtempSync(join(output, "run-"));
  const summary = join(evidence, "summary.md");
  const rawPath = join(evidence, "raw-timings.json");
  const baselinePath = join(root, "tests/perf/baseline.json");
  const childEnv = {
    ...env,
    TZ: "UTC",
    NODE_ENV: "production",
    VERA_RUNTIME_MODE: "",
    VITE_BROWSER_AUTH: "false",
    VITE_MANAGED_RESEARCH: "false",
    [RECEIPT_ENV]: rawPath,
  };
  const runner = [
    env.ImageOS,
    env.ImageVersion,
    release(),
    arch(),
    cpus()[0]?.model,
  ]
    .filter(Boolean)
    .join(" / ");
  log(`Research perf evidence: ${evidence}`);
  const steps: string[] = [];
  function step(name: string, command: string, argv: string[]) {
    const result = execute(command, argv, { cwd: root, env: childEnv });
    steps.push(
      `${name}: status=${result.status}, signal=${result.signal ?? "none"}`,
    );
    writeFileSync(
      join(evidence, "steps.json"),
      JSON.stringify(steps, null, 2) + "\n",
    );
    if (result.error || result.status !== 0 || result.signal)
      throw new Error(
        `${name} failed: ${result.error?.message ?? steps.at(-1)}`,
      );
  }
  try {
    let previous: Baseline | undefined;
    try {
      previous = baselineSchema.parse(readJson(baselinePath));
    } catch (error) {
      if (
        mode !== "update" ||
        (error as NodeJS.ErrnoException).code !== "ENOENT"
      )
        throw error;
    }
    // npm's installed CLI only; no npx/package downloads.
    step("Production build", env.npm_execpath ? process.execPath : "npm", [
      ...(env.npm_execpath ? [env.npm_execpath] : []),
      "run",
      "build:web",
      "--",
      "--manifest",
    ]);
    const bundle = measureBundle(join(root, "dist/web"));
    step("Browser measurement", process.execPath, [
      "node_modules/playwright/cli.js",
      "test",
      "--config=playwright.perf.config.ts",
      "--output",
      join(evidence, "playwright"),
    ]);
    const raw = receiptSchema.parse(readJson(rawPath));
    const metrics = measuredMetrics(raw, bundle);
    const candidate = baselineSchema.parse({
      schemaVersion: raw.schemaVersion,
      fixtureSeed: raw.fixtureSeed,
      fixtureVersion: raw.fixtureVersion,
      environment: raw.environment,
      runner,
      tolerance: previous?.tolerance ?? DEFAULT_TOLERANCE,
      metrics,
    });
    const rows = compareBudget(previous ?? candidate, metrics);
    const table = comparisonTable(rows);
    const passed = mode === "update" || rows.every((row) => row.pass);
    const deferredJsGzipBytes = {
      reference:
        (previous ?? candidate).metrics.jsGzipBytes -
        (previous ?? candidate).metrics.startupJsGzipBytes,
      current: metrics.jsGzipBytes - metrics.startupJsGzipBytes,
    };
    const report = {
      mode,
      budgetPassed: rows.every((row) => row.pass),
      runner,
      baseline: previous ?? candidate,
      candidate,
      rows,
      deferredJsGzipBytes,
      raw,
    };
    writeFileSync(
      join(evidence, "comparison.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    const details = [
      "# Research performance",
      "",
      `Mode: ${mode}`,
      "",
      `Runner: ${runner}`,
      "",
      `Current environment: ${JSON.stringify(raw.environment)}`,
      "",
      `Reference runner: ${(previous ?? candidate).runner}`,
      "",
      `Reference environment: ${JSON.stringify((previous ?? candidate).environment)}`,
      "",
      table,
      "",
      `Deferred JS (overall minus startup; informational gzip bytes): baseline ${deferredJsGzipBytes.reference}, now ${deferredJsGzipBytes.current}.`,
      "",
      "Raw samples (ms; chronological):",
      "",
      ...TIMING_KEYS.map((key) => `- ${key}: ${raw.samples[key].join(", ")}`),
      "",
      mode === "update"
        ? "Explicit baseline update requested."
        : passed
          ? "Budget passed."
          : "Budget exceeded.",
    ].join("\n");
    // Finish evidence before changing the reference. Failed runs never rewrite it.
    writeFileSync(summary, details + "\n");
    log(details);
    if (mode === "update") atomicBaseline(baselinePath, candidate);
    return { passed, evidence };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeFileSync(summary, `# Research performance failed\n\n${message}\n`, {
      flag: "a",
    });
    throw error;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const result = runPerf({
      root: fileURLToPath(new URL("../", import.meta.url)),
      args: process.argv.slice(2),
    });
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
