import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBase, runComparison } from "../../scripts/run-research-perf.ts";
import { baselineSchema, type Receipt } from "./budget.ts";
import {
  CEILING_FACTOR,
  compareRuns,
  FRAME_ALLOWANCE_MS,
  medianOf,
  RELATIVE_MARGIN,
  timingTable,
} from "./compare.ts";
import { FIXTURE_SEED, FIXTURE_VERSION } from "./fixtures/large-project.ts";
import { RECEIPT_ENV, TIMING_KEYS, VIEWPORT } from "./measurement.ts";

const identity = {
  schemaVersion: 1 as const,
  fixtureSeed: FIXTURE_SEED,
  fixtureVersion: FIXTURE_VERSION,
  environment: {
    platform: "linux" as const,
    arch: "x64",
    nodeVersion: "v22.23.2",
    browserVersion: "123.0.0.0",
    viewport: VIEWPORT,
    locale: "en-US" as const,
    timezone: "UTC" as const,
  },
};
const bundle = { jsGzipBytes: 100, cssGzipBytes: 200, startupJsGzipBytes: 40 };
const baseline = baselineSchema.parse({
  ...identity,
  runner: "test Linux runner",
  tolerance: 0.25,
  metrics: {
    ...bundle,
    ...Object.fromEntries(TIMING_KEYS.map((key) => [key, 600])),
  },
});
const receipt = (open: number | number[], other = 600) =>
  ({
    ...identity,
    samples: Object.fromEntries(
      TIMING_KEYS.map((key) => [
        key,
        key !== "transcriptOpenMs"
          ? Array(5).fill(other)
          : Array.isArray(open)
            ? open
            : Array(5).fill(open),
      ]),
    ),
  }) as Receipt;
const compare = (head: Receipt[], base: Receipt[] | undefined) =>
  compareRuns(baseline, bundle, head, base, head.length);
const failing = (result: ReturnType<typeof compare>) =>
  result.rows
    .filter((row) => row.slower || row.overCeiling)
    .map((row) => row.key);
const repeat = (value: Receipt, count = 3) => Array<Receipt>(count).fill(value);

describe("base and head comparison", () => {
  it("passes equal and faster heads, however slow the runner is", () => {
    for (const speed of [300, 600, 1100])
      expect(compare(repeat(receipt(speed)), repeat(receipt(speed)))).toEqual(
        expect.objectContaining({ status: "pass" }),
      );
    expect(compare(repeat(receipt(500)), repeat(receipt(900))).status).toBe(
      "pass",
    );
  });

  it("fails only beyond the relative margin", () => {
    const limit = 600 + 600 * RELATIVE_MARGIN;
    const base = repeat(receipt(600));
    expect(compare(repeat(receipt(limit)), base).status).toBe("pass");
    const slow = compare(repeat(receipt(limit + 0.1)), base);
    expect(slow.status).toBe("fail");
    expect(failing(slow)).toEqual(["transcriptOpenMs"]);
    expect(timingTable(slow.rows)).toContain("FAIL: slower than base");
  });

  it("does not call one extra paint frame on a short timing a regression", () => {
    const base = repeat(receipt(33));
    expect(compare(repeat(receipt(50)), base).status).toBe("pass");
    expect(
      compare(repeat(receipt(33 + FRAME_ALLOWANCE_MS + 1)), base).status,
    ).toBe("fail");
  });

  it("ignores outliers and drift that hits both sides, but not a real shift under them", () => {
    const base = [
      receipt([1280, 610, 590, 600, 605]),
      receipt([700, 690, 710, 705, 695]),
      receipt([800, 790, 810, 805, 795]),
    ];
    const noisy = [
      receipt([612, 2400, 588, 603, 598]),
      receipt([702, 688, 3000, 707, 697]),
      receipt([798, 793, 812, 801, 1900]),
    ];
    expect(compare(noisy, base).status).toBe("pass");
    const shifted = base.map((run) =>
      receipt(
        run.samples.transcriptOpenMs.map((v) => v * (1.05 + RELATIVE_MARGIN)),
      ),
    );
    expect(failing(compare(shifted, base))).toEqual(["transcriptOpenMs"]);
  });

  it("enforces the absolute ceiling even when head matches base", () => {
    const over = receipt(600 * CEILING_FACTOR + 1);
    const result = compare(repeat(over), repeat(over));
    expect(result.status).toBe("fail");
    expect(result.rows.some((row) => row.slower)).toBe(false);
    expect(timingTable(result.rows)).toContain("FAIL: over ceiling");
  });

  it("keeps the committed bundle budget", () => {
    const runs = repeat(receipt(600));
    const result = compareRuns(
      baseline,
      { ...bundle, jsGzipBytes: 126 },
      runs,
      runs,
      3,
    );
    expect(result.status).toBe("fail");
    expect(result.bundle.map((row) => row.pass)).toEqual([false, true, true]);
  });

  it("never passes without a base, and still applies the ceiling", () => {
    const result = compare(repeat(receipt(600)), undefined);
    expect(result.status).toBe("incomplete");
    expect(timingTable(result.rows)).toContain("NOT COMPARED");
    expect(
      compare(repeat(receipt(600 * CEILING_FACTOR + 1)), undefined).status,
    ).toBe("fail");
  });

  it("rejects missing runs and missing or invalid samples", () => {
    const runs = repeat(receipt(600));
    expect(() => compareRuns(baseline, bundle, runs, [], 3)).toThrow(/3 runs/);
    expect(() => compareRuns(baseline, bundle, [], runs, 3)).toThrow(/3 runs/);
    for (const bad of [
      [600, 600],
      [600, 600, 600, 600, NaN],
      [0, 1, 2, 3, 4],
    ])
      expect(() => compare([receipt(bad)], [receipt(600)])).toThrow();
    expect(() => medianOf([])).toThrow();
    expect(medianOf([4, 1, 3, 2])).toBe(2.5);
  });
});

const scratch: string[] = [];
afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function fakeComparison() {
  const root = mkdtempSync(join(tmpdir(), "research-compare-test-"));
  scratch.push(root);
  mkdirSync(join(root, "tests/perf"), { recursive: true });
  writeFileSync(
    join(root, "tests/perf/baseline.json"),
    JSON.stringify(baseline),
  );
  const order: string[] = [];
  const logs: string[] = [];
  const speeds: Record<string, number> = { base: 600, head: 600 };
  const fail = { on: "" };
  const execute = vi.fn<
    NonNullable<Parameters<typeof runComparison>[0]["execute"]>
  >((_, argv, { cwd, env }) => {
    const side = cwd === root ? "head" : "base";
    const name = argv.includes("ci")
      ? "install"
      : argv.includes("build:web")
        ? `build ${side}`
        : `measure ${readFileSync(join(root, "dist/web/index.js"), "utf8")}`;
    order.push(name);
    if (name === fail.on) return { status: 1 };
    if (name.startsWith("build")) {
      const dist = join(cwd, "dist/web");
      mkdirSync(join(dist, ".vite"), { recursive: true });
      writeFileSync(join(dist, "index.js"), side);
      writeFileSync(join(dist, "index.css"), "y");
      writeFileSync(
        join(dist, ".vite/manifest.json"),
        JSON.stringify({
          "index.html": {
            file: "index.js",
            isEntry: true,
            dynamicImports: ["src/hosted-main.tsx", "src/desktop-main.tsx"],
          },
          "src/hosted-main.tsx": { file: "index.js" },
          "src/desktop-main.tsx": { file: "index.js" },
        }),
      );
    } else if (name.startsWith("measure"))
      writeFileSync(
        env[RECEIPT_ENV]!,
        JSON.stringify(receipt(speeds[name.split(" ")[1]!]!)),
        { flag: "wx" },
      );
    return { status: 0 };
  });
  const git = vi.fn((...args: string[]) => {
    if (args[0] === "worktree" && args[1] === "add")
      mkdirSync(args[3]!, { recursive: true });
    if (args[0] === "merge-base") return "base-sha";
    return args[0] === "rev-parse" ? "head-sha" : "";
  });
  const run = () =>
    runComparison({
      root,
      baseRef: "origin/main",
      env: { GITHUB_ACTIONS: "true" },
      platform: "linux",
      pairs: 2,
      execute,
      git,
      log: (message) => logs.push(message),
    });
  return { root, order, logs, speeds, fail, git, run };
}

describe("comparison runner", () => {
  it("alternates both builds under the head's harness and restores the head build", () => {
    const f = fakeComparison();
    const result = f.run();
    expect(result.status).toBe("pass");
    expect(f.order).toEqual([
      "build head",
      "install",
      "build base",
      "measure base",
      "measure head",
      "measure base",
      "measure head",
    ]);
    const dist = join(f.root, "dist/web");
    expect(lstatSync(dist).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dist, "index.js"), "utf8")).toBe("head");
    expect(f.git).toHaveBeenCalledWith(
      "worktree",
      "remove",
      "--force",
      expect.any(String),
    );
    expect(f.logs.join("\n")).not.toContain("::error");
  });

  it("fails a slower head", () => {
    const f = fakeComparison();
    f.speeds.head = 900;
    expect(f.run().status).toBe("fail");
    expect(f.logs.join("\n")).toContain("::error");
  });

  it.each(["install", "build base", "measure base"])(
    "reports an unusable base (%s) and still measures the head",
    (on) => {
      const f = fakeComparison();
      f.fail.on = on;
      const result = f.run();
      expect(result.status).toBe("incomplete");
      expect(f.order.filter((name) => name === "measure head")).toHaveLength(2);
      const summary = readFileSync(join(result.evidence, "summary.md"), "utf8");
      expect(summary).toContain("Not compared");
      expect(summary).toContain("Base problem:");
      expect(f.logs.join("\n")).toContain("::error");
    },
  );

  it("reports a base that cannot be found", () => {
    const f = fakeComparison();
    const git = f.git.getMockImplementation()!;
    f.git.mockImplementation((...args) => {
      if (args[0] === "merge-base") throw new Error("unknown revision");
      return git(...args);
    });
    const result = f.run();
    expect(result.status).toBe("incomplete");
    expect(f.order).not.toContain("install");
  });

  it("throws when the head cannot be built or measured", () => {
    for (const on of ["build head", "measure head"]) {
      const f = fakeComparison();
      f.fail.on = on;
      expect(() => f.run()).toThrow(/failed/);
      expect(existsSync(join(f.root, "dist/web/index.js"))).toBe(
        on === "measure head",
      );
    }
  });

  it("uses the parent commit when the head is already on the base branch", () => {
    const git = (...args: string[]) =>
      args.at(-1) === "HEAD^1" ? "parent" : "same";
    expect(resolveBase("origin/main", git)).toBe("parent");
    expect(
      resolveBase("origin/main", (...args) =>
        args[0] === "merge-base" ? "fork-point" : "head",
      ),
    ).toBe("fork-point");
  });
});
