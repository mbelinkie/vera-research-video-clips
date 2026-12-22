import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, release, tmpdir } from "node:os";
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
  type Receipt,
} from "../tests/perf/budget.ts";
import {
  CEILING_FACTOR,
  compareRuns,
  FRAME_ALLOWANCE_MS,
  PAIR_COUNT,
  RELATIVE_MARGIN,
  timingTable,
} from "../tests/perf/compare.ts";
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
    throw new Error(
      "Usage: npm run test:perf -- [--update-baseline | --against <ref>]",
    );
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

const perfEnv = (env: NodeJS.ProcessEnv, receipt: string) => ({
  ...env,
  TZ: "UTC",
  NODE_ENV: "production",
  VERA_RUNTIME_MODE: "",
  VITE_BROWSER_AUTH: "false",
  VITE_MANAGED_RESEARCH: "false",
  [RECEIPT_ENV]: receipt,
});

const describeRunner = (env: NodeJS.ProcessEnv) =>
  [env.ImageOS, env.ImageVersion, release(), arch(), cpus()[0]?.model]
    .filter(Boolean)
    .join(" / ");

// npm's installed CLI only; no npx/package downloads.
const npm = (env: NodeJS.ProcessEnv, ...args: string[]): [string, string[]] => [
  env.npm_execpath ? process.execPath : "npm",
  [...(env.npm_execpath ? [env.npm_execpath] : []), ...args],
];

const browserArgs = (output: string) => [
  "node_modules/playwright/cli.js",
  "test",
  "--config=playwright.perf.config.ts",
  "--output",
  output,
];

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
  const childEnv = perfEnv(env, rawPath);
  const runner = describeRunner(env);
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
    step(
      "Production build",
      ...npm(env, "run", "build:web", "--", "--manifest"),
    );
    const bundle = measureBundle(join(root, "dist/web"));
    step(
      "Browser measurement",
      process.execPath,
      browserArgs(join(evidence, "playwright")),
    );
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

const gitOutput = (root: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.error || result.status !== 0)
    throw new Error(
      `git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  return result.stdout.trim();
};

/**
 * The commit the head started from, so work that landed on the base branch
 * later is not blamed on the head. On the base branch itself, its parent.
 */
export function resolveBase(
  ref: string,
  git: (...args: string[]) => string,
): string {
  const head = git("rev-parse", "HEAD");
  const base = git("merge-base", "--end-of-options", ref, "HEAD");
  return base === head ? git("rev-parse", "HEAD^1") : base;
}

/**
 * Builds base and head, then alternates browser runs between them on this one
 * machine. Both are driven by the head's harness; only dist/web is swapped.
 */
export function runComparison({
  root,
  baseRef,
  env = process.env,
  platform = process.platform,
  pairs = PAIR_COUNT,
  execute = (command, argv, options) =>
    spawnSync(command, argv, { ...options, stdio: "inherit" }),
  git = (...args) => gitOutput(root, ...args),
  log = console.log,
}: {
  root: string;
  baseRef: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  pairs?: number;
  execute?: Execute;
  git?: (...args: string[]) => string;
  log?: (message: string) => void;
}) {
  if (platform !== "linux")
    throw new Error("Research perf requires Linux Chromium");
  const output = join(root, "out/perf");
  mkdirSync(output, { recursive: true });
  const evidence = mkdtempSync(join(output, "run-"));
  const summary = join(evidence, "summary.md");
  const scratch = mkdtempSync(join(tmpdir(), "research-perf-"));
  const baseRoot = join(scratch, "base");
  const dist = join(root, "dist/web");
  const builds = {
    base: join(scratch, "base-web"),
    head: join(scratch, "head-web"),
  };
  const receipts = { base: [] as Receipt[], head: [] as Receipt[] };
  const steps: string[] = [];
  let worktree = false;
  function step(
    name: string,
    [command, argv]: readonly [string, string[]],
    cwd: string,
    childEnv: NodeJS.ProcessEnv,
  ) {
    const result = execute(command, argv, { cwd, env: childEnv });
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
  const buildEnv = perfEnv(env, "");
  const build = (side: "base" | "head", cwd: string) => {
    step(
      `Build ${side}`,
      npm(env, "run", "build:web", "--", "--manifest"),
      cwd,
      buildEnv,
    );
    const bundle = measureBundle(join(cwd, "dist/web"));
    cpSync(join(cwd, "dist/web"), builds[side], { recursive: true });
    return bundle;
  };
  const measure = (side: "base" | "head", round: number) => {
    const name = `${side}-${round}`;
    const receipt = join(evidence, `raw-${name}.json`);
    rmSync(dist, { recursive: true, force: true });
    symlinkSync(builds[side], dist);
    step(
      `Measure ${name}`,
      [process.execPath, browserArgs(join(evidence, `playwright-${name}`))],
      root,
      perfEnv(env, receipt),
    );
    receipts[side].push(receiptSchema.parse(readJson(receipt)));
  };
  try {
    const baseline = baselineSchema.parse(
      readJson(join(root, "tests/perf/baseline.json")),
    );
    const headBundle = build("head", root);
    const headSha = git("rev-parse", "HEAD");
    let baseSha: string | undefined;
    let baseBundle: ReturnType<typeof measureBundle> | undefined;
    let baseProblem: string | undefined;
    let harnessDiffers: boolean | undefined;
    const attemptBase = (work: () => void) => {
      if (baseProblem) return;
      try {
        work();
      } catch (error) {
        baseProblem = error instanceof Error ? error.message : String(error);
        log(`Base unusable: ${baseProblem}`);
      }
    };
    attemptBase(() => {
      baseSha = resolveBase(baseRef, git);
      harnessDiffers =
        git(
          "diff",
          "--name-only",
          baseSha,
          "HEAD",
          "--",
          "tests/perf",
          "playwright.perf.config.ts",
        ) !== "";
      git("worktree", "add", "--detach", baseRoot, baseSha);
      worktree = true;
      // Its own install: workspace links must point at the base's packages.
      // NODE_ENV=production would omit the build tools.
      step("Install base", npm(env, "ci"), baseRoot, env);
      baseBundle = build("base", baseRoot);
    });
    for (let round = 1; round <= pairs; round++) {
      attemptBase(() => measure("base", round));
      measure("head", round);
    }
    const comparison = compareRuns(
      baseline,
      headBundle,
      receipts.head,
      baseProblem ? undefined : receipts.base,
      pairs,
    );
    const runner = describeRunner(env);
    const verdict = {
      pass: "Passed: head is not slower than base beyond the margin.",
      fail: "Failed: see the FAIL rows.",
      incomplete:
        "Not compared: the base could not be measured. This is not evidence of a slowdown, and not a pass.",
    }[comparison.status];
    const details = [
      "# Research performance: head against base",
      "",
      `**${verdict}**`,
      "",
      ...(baseProblem ? [`Base problem: ${baseProblem}`, ""] : []),
      `Base: ${baseSha ?? `unresolved (${baseRef})`}`,
      "",
      `Head: ${headSha}`,
      "",
      `Runner: ${runner}`,
      "",
      `Perf harness: ${harnessDiffers === undefined ? "not compared with the base's" : harnessDiffers ? "differs from the base's; the head's was used for both" : "same in both"}.`,
      "",
      `${pairs} alternating runs per side, ${receipts.head[0]!.samples.transcriptOpenMs.length} samples each. Limit: base plus ${RELATIVE_MARGIN * 100}% or ${FRAME_ALLOWANCE_MS} ms, whichever is larger. Ceiling: ${CEILING_FACTOR} times the committed baseline.`,
      "",
      timingTable(comparison.rows),
      "",
      "Bundle size against the committed baseline:",
      "",
      comparisonTable(comparison.bundle),
      "",
      `Base bundle: ${baseBundle ? JSON.stringify(baseBundle) : "not measured"}`,
      "",
      "Raw samples (ms; one bracket per run, in order):",
      "",
      ...(["base", "head"] as const).flatMap((side) =>
        TIMING_KEYS.map(
          (key) =>
            `- ${side} ${key}: ${receipts[side]
              .map(
                ({ samples }) =>
                  `[${samples[key].map((v) => v.toFixed(1)).join(", ")}]`,
              )
              .join(" ")}`,
        ),
      ),
    ].join("\n");
    writeFileSync(
      join(evidence, "comparison.json"),
      JSON.stringify(
        {
          ...comparison,
          baseProblem,
          baseSha,
          headSha,
          runner,
          harnessDiffers,
          baseBundle,
          headBundle,
          receipts,
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(summary, details + "\n");
    log(details);
    if (env.GITHUB_ACTIONS && comparison.status !== "pass")
      log(
        `::error title=Research performance budget::${`${verdict} ${baseProblem ?? ""}`.trim().replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`,
      );
    return { status: comparison.status, evidence };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeFileSync(summary, `# Research performance failed\n\n${message}\n`, {
      flag: "a",
    });
    throw error;
  } finally {
    // Leave the head's real build behind, not a link into deleted scratch.
    rmSync(dist, { recursive: true, force: true });
    try {
      cpSync(builds.head, dist, { recursive: true });
    } catch {
      // The head never built; there is nothing to restore.
    }
    if (worktree) git("worktree", "remove", "--force", baseRoot);
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const args = process.argv.slice(2);
    const passed =
      args[0] === "--against" && args[1] && args.length === 2
        ? runComparison({ root, baseRef: args[1] }).status === "pass"
        : runPerf({ root, args }).passed;
    if (!passed) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
