// #497: fail-first and guard evidence in the disposable managed Linux checkout.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(".");
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !root.startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION
)
  throw new Error("Use the unprivileged managed Linux validation checkout.");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const clean = () => {
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout is not clean.");
};
clean();
const sha = git("rev-parse", "HEAD").trim();
const base = git("merge-base", "HEAD", "origin/main").trim();
console.log({ sha, base });
const owner = "apps/cloud-api/src/browser-auth/owner.ts";
const routes = "apps/cloud-api/src/browser-auth/routes.test.ts";
const panel = "apps/web/src/signed-out-panel.tsx";
const panelTest = "apps/web/src/signed-out-panel.test.tsx";
const app = "apps/cloud-api/src/app.ts";
const matrix = "isolates the Mac launcher";
const idle = "owner session status becomes signed out at the idle deadline";
const absolute = "owner session status preserves absolute expiry";
const replaced = "owner session status signs out replaced cookies";
const faults = "owner session status retains admission denial";
const race = "owner session status rejects a relaunch during admission lookup";
const clip = "owner session logs a published English clip";
const ui = "renders launcher instructions without public sign-in";
const tmp = mkdtempSync(join(tmpdir(), "vera-owner-mutation-"));
let sequence = 0;
function replaceOnce(source, from, to) {
  if (source.split(from).length !== 2)
    throw new Error("Mutation target is absent or ambiguous: " + from);
  return source.replace(from, to);
}
function run(file, name, expectedFailure) {
  const reportPath = join(tmp, String(++sequence) + ".json");
  const args = [
    "run",
    "--maxWorkers=1",
    file,
    "-t",
    name,
    "--reporter=json",
    "--outputFile=" + reportPath,
  ];
  console.log("COMMAND", JSON.stringify(["vitest", ...args]));
  const started = Date.now();
  const result = spawnSync(join(root, "node_modules/.bin/vitest"), args, {
    stdio: "inherit",
    env: { ...process.env, CI: "1" },
  });
  console.log("EXIT", result.status, "elapsedMs", Date.now() - started);
  if (result.error || result.signal)
    throw new Error("Test process did not exit normally.");
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const tests = report.testResults
    .flatMap((suite) => suite.assertionResults)
    .filter((test) => test.status === "passed" || test.status === "failed");
  if (tests.length !== 1)
    throw new Error("Expected exactly one executed regression: " + name);
  const test = tests[0];
  if (!test.fullName.includes(name)) throw new Error("Wrong test executed.");
  if (expectedFailure) {
    const failure = test.failureMessages.join("\n");
    console.log(failure);
    if (
      result.status !== 1 ||
      test.status !== "failed" ||
      !expectedFailure.test(failure)
    )
      throw new Error(
        "Mutation did not fail at the intended assertion: " + name,
      );
  } else if (result.status !== 0 || test.status !== "passed") {
    console.log(test.failureMessages);
    throw new Error("Expected passing original: " + name);
  }
}
function withFiles(replacements, fn) {
  const originals = replacements.map(([file]) => [
    file,
    readFileSync(file, "utf8"),
  ]);
  try {
    for (const [file, change] of replacements)
      writeFileSync(file, change(readFileSync(file, "utf8")));
    fn();
  } finally {
    for (const [file, source] of originals) writeFileSync(file, source);
    clean();
  }
}
const deep = /to deeply equal|toEqual/;
const cases = [
  [
    "cookie matching",
    owner,
    replaced,
    deep,
    [
      [
        "!matches(current.id, readCookie(request.headers.cookie, cookie))",
        "false",
      ],
    ],
  ],
  [
    "idle expiry",
    owner,
    idle,
    deep,
    [["now - current.lastSeen >= options.sessionIdleMs", "false"]],
  ],
  [
    "absolute expiry",
    owner,
    absolute,
    deep,
    [["now - current.created >= options.sessionAbsoluteMs", "false"]],
  ],
  [
    "status does not extend idle",
    owner,
    idle,
    deep,
    [
      [
        'if (request.routeOptions.url !== "/api/session") current.lastSeen = now;',
        "current.lastSeen = now;",
      ],
    ],
  ],
  [
    "admission generation",
    owner,
    faults,
    deep,
    [["generation !== current.generation", "false"]],
  ],
  [
    "relaunch during lookup",
    owner,
    race,
    deep,
    [["current !== session ||", "false ||"]],
  ],
  [
    "error classification",
    owner,
    faults,
    /expected 200 to be 403/,
    [
      [
        "if (!(error instanceof AuthenticationError)) throw error;",
        "// swallow all errors (mutation)",
      ],
    ],
  ],
  [
    "origin",
    owner,
    matrix,
    /expected 201 to be 403/,
    [
      [
        "request.headers.origin !== undefined &&\n            request.headers.origin !== origin",
        "false",
      ],
      [
        "if (request.headers.origin !== origin) throw denied();",
        "// no origin check (mutation)",
      ],
    ],
  ],
  [
    "CSRF",
    owner,
    matrix,
    /expected 201 to be 403/,
    [
      [
        'if (!matches(csrf, request.headers["x-vera-csrf"])) throw denied();',
        "// no CSRF check (mutation)",
      ],
    ],
  ],
  [
    "proxy header refusal",
    owner,
    matrix,
    /expected 303 to be 403/,
    [
      [
        "Object.keys(request.headers).some((name) =>\n          proxyHeaderPattern.test(name),\n        )",
        "false",
      ],
    ],
  ],
  [
    "launcher message",
    panel,
    ui,
    /expected .* to be /s,
    [["if (ownerEntry)", "if (false)"]],
  ],
  [
    "missing Library readback",
    app,
    clip,
    /to have a length of 1 but got \+?0/,
    [
      [
        "return catalog.library.listItems(\n      await authenticate(request),\n      projectId,\n      ItemListQuerySchema.parse(request.query),\n    );",
        "await authenticate(request); return [];",
      ],
    ],
  ],
];
try {
  // Verify the existing main regression on pristine baseline source first.
  const baseSource = (file) => () => git("show", base + ":" + file);
  withFiles(
    [
      [owner, baseSource(owner)],
      [routes, baseSource(routes)],
    ],
    () => run(routes, matrix),
  );
  // Run the new expiry regression against the unchanged old handler. Its
  // setup must not assert the new response marker before reaching expiry.
  withFiles(
    [
      [owner, baseSource(owner)],
      [
        routes,
        (source) =>
          replaceOnce(
            source,
            '    expect(state.headers["x-vera-session-entry"]).toBe("owner");\n',
            "",
          ),
      ],
    ],
    () => run(routes, idle, /expected 401 to be 200/),
  );
  for (const [label, file, name, failure, changes] of cases) {
    console.log("MUTATION", label);
    const testFile = file === panel ? panelTest : routes;
    // Prove the original passes before interpreting a mutant failure.
    run(testFile, name);
    withFiles(
      [
        [
          file,
          (source) =>
            changes.reduce(
              (value, [from, to]) => replaceOnce(value, from, to),
              source,
            ),
        ],
      ],
      () => run(testFile, name, failure),
    );
    console.log("RESTORED", label);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  clean();
}
console.log(
  "All owner mutation and baseline assertions verified; checkout restored",
  sha,
);
