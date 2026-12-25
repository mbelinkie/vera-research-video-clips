// RS-DF-10: reversible sensitivity checks in a disposable managed checkout.
// Never run against a retained worktree or a real host.
import { execFileSync, spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  realpathSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain")
) {
  throw new Error("Require a clean managed disposable Linux checkout");
}

const access = "apps/web/src/research-project-access.ts";
const hosted = "apps/web/src/hosted-main.tsx";
const name = "apps/web/src/lifted/vera-new-project-values.ts";
const refusal = "apps/web/src/research-no-access-page.tsx";
const settingsPanel = "apps/web/src/research-settings-r7.tsx";
const header = "apps/web/src/research-frame-header.tsx";
const accessSuite = "apps/web/src/research-project-access.test.ts";
const nameSuite = "apps/web/src/lifted/vera-new-project-values.test.ts";
const newDialog = "RS-DF-10 dialog New project keyboard and name at 1280x800";
const settingsDialog =
  "RS-DF-10 dialog Project settings keyboard and delayed members at 1280x800";
const delayed =
  "RS-DF-10 linked workspace waits for delayed allowed membership";
const stale =
  "RS-DF-10 linked late replies cannot replace another member's selected project";

const unit = (suite, title, expected) => ({ suite, title, expected });
const browser = (title, expected) => ({ title, expected });
const cases = [
  [
    "membership identity",
    access,
    [["parsed.data.userId === scope.userId", "true"]],
    unit(
      accessSuite,
      "requires a valid membership",
      /expected 'member' to be 'unknown'/i,
    ),
  ],
  [
    "generic failure as denial",
    access,
    [['return "unknown";\n}', 'return "denied";\n}']],
    unit(
      accessSuite,
      "does not guess from other failures",
      /expected 'denied' to be 'unknown'/i,
    ),
  ],
  [
    "obsolete answer scope",
    access,
    [
      [
        'answer?.scope === scope ? answer.access : "pending"',
        'answer ? answer.access : "pending"',
      ],
    ],
    unit(
      accessSuite,
      "rejects old answers",
      /expected 'member' to be 'pending'/i,
    ),
  ],
  [
    "both responses required",
    access,
    [
      [
        'if (membership === "pending" || list === "pending") return "pending";',
        'if (list === "pending") return "pending";',
      ],
    ],
    unit(
      accessSuite,
      "requires both a membership answer",
      /expected 'unknown' to be 'pending'/i,
    ),
  ],
  [
    "trimmed name limit",
    name,
    [['if (n.length > 160) return "too-long";', "/* length guard disabled */"]],
    unit(
      nameSuite,
      "matches the trimmed contract",
      /expected null to be 'too-long'/i,
    ),
  ],
  [
    "premature workspace",
    hosted,
    [['linkedProjectId && projectAccess !== "member"', "false"]],
    browser(delayed, /Checking project access/),
  ],
  [
    "obsolete membership callback",
    access,
    [
      [
        "const active = () => !controller.signal.aborted && latest.current === scope;",
        "const active = () => true;",
      ],
      ["if (active()) auth.onUnavailable?.();", "auth.onUnavailable?.();"],
    ],
    browser(stale, /Account: bob|signed in as bob|data-toptitle/i),
    [
      [
        hosted,
        "\n      if (latestLinkedScope.current === linkedScope) loseSession();",
        "\n      loseSession();",
      ],
    ],
  ],
  [
    "name error in browser",
    name,
    [['if (n.length > 160) return "too-long";', "/* length guard disabled */"]],
    browser(newDialog, /160 characters or fewer/),
  ],
  [
    "New project reverse wrap",
    refusal,
    [
      [
        "event.preventDefault();\n      last?.focus();",
        "/* reverse wrap disabled */",
      ],
    ],
    browser(newDialog, /toBeFocused/),
  ],
  [
    "New project forward wrap",
    refusal,
    [
      [
        "event.preventDefault();\n      first?.focus();",
        "/* forward wrap disabled */",
      ],
    ],
    browser(newDialog, /toBeFocused/),
  ],
  [
    "New project focus return",
    refusal,
    [
      [
        'requestAnimationFrame(() => focus("[data-newp-btn]"));',
        "/* focus return disabled */",
      ],
    ],
    browser(newDialog, /toBeFocused/),
  ],
  [
    "Settings reverse wrap",
    settingsPanel,
    [
      [
        "event.shiftKey ? nodes.at(-1) : nodes[0]",
        "event.shiftKey ? undefined : nodes[0]",
      ],
    ],
    browser(settingsDialog, /toBeFocused/),
  ],
  [
    "Settings forward wrap",
    settingsPanel,
    [
      [
        "event.shiftKey ? nodes.at(-1) : nodes[0]",
        "event.shiftKey ? nodes.at(-1) : undefined",
      ],
    ],
    browser(settingsDialog, /toBeFocused/),
  ],
  [
    "Settings focus return",
    header,
    [
      [
        'root.current?.querySelector<HTMLElement>("[data-gear]")?.focus();',
        "/* focus return disabled */",
      ],
    ],
    browser(settingsDialog, /toBeFocused/),
  ],
];

const temp = mkdtempSync(join(tmpdir(), "vera253-mutations-"));
const report = join(temp, "report.json");
function run(args, env = {}) {
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
    timeout: 300_000,
  });
  console.log(
    "EXIT",
    result.status,
    "elapsedMs",
    Date.now() - start,
    args.join(" "),
  );
  if (result.error || result.signal || result.status === null)
    throw new Error("Missing terminal result: " + args.join(" "));
  return result.status;
}
function build() {
  if (
    run([
      "node_modules/vite/bin/vite.js",
      "build",
      "--config",
      "apps/web/vite.config.ts",
    ]) !== 0
  )
    throw new Error("Web build failed (not a mutation rejection)");
}
function flatten(suites) {
  return suites.flatMap((suite) => [
    ...(suite.specs ?? []),
    ...flatten(suite.suites ?? []),
  ]);
}
function check(target, mutated) {
  rmSync(report, { force: true });
  let exit;
  let results;
  if (target.suite) {
    exit = run([
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      target.suite,
      "-t",
      target.title,
      "--reporter=json",
      "--outputFile=" + report,
    ]);
    results = JSON.parse(readFileSync(report, "utf8"))
      .testResults.flatMap((file) => file.assertionResults ?? [])
      .filter((test) => test.fullName.includes(target.title))
      .map((test) => ({
        status: test.status,
        errors: test.failureMessages ?? [],
      }));
  } else {
    build();
    exit = run(
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "-c",
        "playwright.auth.config.ts",
        "-g",
        target.title,
        "--workers=1",
        "--reporter=json",
      ],
      { PLAYWRIGHT_JSON_OUTPUT_FILE: report },
    );
    results = flatten(JSON.parse(readFileSync(report, "utf8")).suites)
      .filter((spec) => spec.title.includes(target.title))
      .flatMap((spec) => spec.tests)
      .flatMap((test) => test.results)
      .map((result) => ({
        status: result.status,
        errors: (result.errors ?? []).map((error) => error.message ?? ""),
      }));
  }
  if (!results.length) throw new Error("No selected tests: " + target.title);
  if (!mutated) {
    if (exit !== 0 || results.some((result) => result.status !== "passed"))
      throw new Error("Baseline did not pass: " + target.title);
    return;
  }
  const failures = results.filter((result) => result.status !== "passed");
  if (
    exit !== 1 ||
    !failures.length ||
    failures.some(
      (result) =>
        result.status !== "failed" ||
        !result.errors.some((error) => target.expected.test(error)),
    )
  ) {
    console.error("Unexpected mutation result", results);
    throw new Error("No expected assertion rejected mutation: " + target.title);
  }
  console.log(
    "EXPECTED ASSERTION",
    failures
      .map((result) => result.errors)
      .flat()
      .join("\n"),
  );
}
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  const selected = process.argv.includes("--unit-only")
    ? cases.filter((entry) => entry[3].suite)
    : cases;
  const targets = new Map(selected.map((entry) => [entry[3].title, entry[3]]));
  for (const target of targets.values()) check(target, false);
  for (const [label, file, replacements, target, additional = []] of selected) {
    const originals = new Map([[file, readFileSync(file, "utf8")]]);
    for (const [other] of additional)
      originals.set(other, readFileSync(other, "utf8"));
    const original = originals.get(file);
    try {
      let modified = original;
      for (const [before, after] of replacements) {
        if (modified.split(before).length !== 2)
          throw new Error("Missing or ambiguous mutation anchor: " + label);
        modified = modified.replace(before, after);
      }
      writeFileSync(file, modified);
      for (const [other, before, after] of additional) {
        const source = readFileSync(other, "utf8");
        if (source.split(before).length !== 2)
          throw new Error(
            "Missing or ambiguous additional mutation anchor: " + label,
          );
        writeFileSync(other, source.replace(before, after));
      }
      check(target, true);
      console.log("REJECTED", label);
    } finally {
      for (const [path, contents] of originals) writeFileSync(path, contents);
    }
    if (git("status", "--porcelain"))
      throw new Error("Mutation source was not restored: " + label);
  }
  for (const target of targets.values()) check(target, false);
  console.log("All mutation sources restored; clean baseline tests passed.");
} finally {
  rmSync(temp, { recursive: true, force: true });
  // Restore built app too, even when a mutation did not produce the expected failure.
  if (!process.argv.includes("--unit-only")) build();
}
