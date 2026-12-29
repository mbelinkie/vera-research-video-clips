// #875: exact regression assertions, with each mutation confined to the
// disposable Linux validation checkout. No provider or deployment is touched.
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
) {
  throw new Error("Use the unprivileged managed Linux validation checkout.");
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
function clean() {
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout is dirty.");
}
clean();
console.log("Candidate", git("rev-parse", "HEAD"));
const tmp = mkdtempSync(join(tmpdir(), "vera-875-mutants-"));
const routes = "apps/cloud-api/src/account-registration-routes.ts";
const provider = "apps/cloud-api/src/registration-admission.ts";
const catalog = "packages/catalog/src/account-registration.ts";
const routeTest = [
  "apps/cloud-api/src/account-registration-routes.test.ts",
  "keeps public responses indistinguishable",
];
const networkTest = [routeTest[0], "counts repeated requests by network"];
const offTest = [routeTest[0], "keeps every registration mutation"];
const provisionTest = [
  "apps/cloud-api/src/registration-admission.test.ts",
  "reconciles a crash after create",
];
const passwordTest = [provisionTest[0], "retries after process loss"];
const catalogTest = [
  "packages/catalog/src/account-registration.test.ts",
  "persists requests without account writes",
];
const flowFile = "apps/cloud-api/src/account-registration-flow.test.ts";
const accessTest = [flowFile, "takes a person from the form to one account"];
const shutOutTest = [flowFile, "never lets someone who was shut out back in"];
const schemaTest = [catalogTest[0], "normalizes addresses and rejects"];
const cases = [
  [
    "feature flag",
    routes,
    "deps.accountRegistrationEnabled === true &&",
    "true &&",
    offTest,
    /enabled/,
  ],
  [
    "required mail port",
    routes,
    "deps.registrationMail &&",
    "true &&",
    offTest,
    /enabled/,
  ],
  [
    "request network",
    routes,
    "deps.publicClientKey?.(request) ??",
    "",
    networkTest,
    /deeply equal/,
  ],
  [
    "request origin",
    routes,
    'if (request.headers.origin !== origin)\n      throw new AuthorizationError("Request origin is not allowed.");\n    await requests.submit',
    'if (false) throw new AuthorizationError("Request origin is not allowed.");\n    await requests.submit',
    routeTest,
    /403/,
  ],
  [
    "password origin",
    routes,
    'if (request.headers.origin !== origin)\n      throw new AuthorizationError("Request origin is not allowed.");\n    const body',
    'if (false) throw new AuthorizationError("Request origin is not allowed.");\n    const body',
    routeTest,
    /403/,
  ],
  [
    "public response privacy",
    routes,
    "await requests.submit(request.body, source);\n    return reply.code(202).send(registrationThanks);",
    "const disposition = await requests.submit(request.body, source);\n    return reply.code(202).send(disposition);",
    routeTest,
    /message|kind/,
  ],
  [
    "admission enabled",
    provider,
    "account?.Enabled !== true ||",
    "false ||",
    provisionTest,
    /409|resolved/,
    0,
  ],
  [
    "admission uninitialized",
    provider,
    'account.UserStatus !== "FORCE_CHANGE_PASSWORD" ||',
    "false ||",
    provisionTest,
    /409|resolved/,
    0,
  ],
  [
    "admission exact request",
    provider,
    'attribute("nickname") !== requestId ||',
    "false ||",
    provisionTest,
    /409|resolved/,
    0,
  ],
  [
    "admission exact email",
    provider,
    'attribute("email") !== email ||',
    "false ||",
    provisionTest,
    /409|resolved/,
    0,
  ],
  [
    "admission provider subject",
    provider,
    "!z.uuid().safeParse(subject).success",
    "false",
    provisionTest,
    /409|resolved/,
  ],
  [
    "password enabled",
    provider,
    "account?.Enabled !== true ||",
    "false ||",
    passwordTest,
    /410|resolved/,
    1,
  ],
  [
    "password uninitialized",
    provider,
    'account.UserStatus !== "FORCE_CHANGE_PASSWORD" ||',
    "false ||",
    passwordTest,
    /410|resolved/,
    1,
  ],
  [
    "password exact request",
    provider,
    'attribute("nickname") !== requestId ||',
    "false ||",
    passwordTest,
    /410|resolved/,
    1,
  ],
  [
    "password exact email",
    provider,
    'attribute("email") !== email ||',
    "false ||",
    passwordTest,
    /410|resolved/,
    1,
  ],
  [
    "password exact subject",
    provider,
    'subject !== `cognito:${issuer}#${attribute("sub")}`',
    "false",
    passwordTest,
    /410|resolved/,
  ],
  [
    "owner subject",
    catalog,
    "actor.externalSubject !== this.ownerSubject",
    "false",
    catalogTest,
    /403|resolved/,
  ],
  [
    "owner row binding",
    catalog,
    "external_subject = $2 AND NOT admission_disabled",
    "$2::text IS NOT NULL AND NOT admission_disabled",
    catalogTest,
    /403|resolved/,
  ],
  [
    "project ownership",
    catalog,
    "m.user_id = $2 AND m.role = 'owner'",
    "$2::uuid IS NOT NULL AND m.role = 'owner'",
    catalogTest,
    /403|resolved/,
  ],
  [
    "frozen approval",
    catalog,
    "JSON.stringify(RegistrationApprovalSchema.parse(row.approval)) !==\n          JSON.stringify(approval)",
    "false",
    catalogTest,
    /409|resolved/,
  ],
  [
    "email limit",
    catalog,
    "Number(counts.email_count) >= 1 ||",
    "false ||",
    catalogTest,
    /limited|waiting/,
  ],
  [
    "source limit",
    catalog,
    "Number(counts.source_count) >= 5 ||",
    "false ||",
    catalogTest,
    /limited|new/,
  ],
  [
    "global limit",
    catalog,
    "Number(counts.total) >= 60",
    "false",
    catalogTest,
    /limited|new/,
  ],
  [
    "password disabled catalog identity",
    catalog,
    "WHERE l.token_hash=$1 AND r.state='approved' AND NOT u.admission_disabled",
    "WHERE l.token_hash=$1 AND r.state='approved'",
    catalogTest,
    /410|resolved/,
  ],
  [
    "password token binding",
    catalog,
    "WHERE l.token_hash=$1 AND r.state='approved'",
    "WHERE $1::text IS NOT NULL AND r.state='approved'",
    catalogTest,
    /410|resolved/,
  ],
  [
    "password expiration",
    catalog,
    "new Date(row.expires_at).getTime() <= this.now().getTime()",
    "false",
    catalogTest,
    /410|resolved/,
  ],
  [
    "password consumption",
    catalog,
    "row.used_at ||",
    "false ||",
    catalogTest,
    /410|resolved/,
  ],
  [
    "a working link is never replaced",
    catalog,
    "AND l.used_at IS NULL AND l.expires_at <= $2 FOR UPDATE",
    "AND l.used_at IS NULL AND $2::text IS NOT NULL FOR UPDATE",
    accessTest,
    /Your VERA account is ready/,
  ],
  [
    "no new link for a disabled account",
    catalog,
    "WHERE r.email=$1 AND r.state='approved' AND NOT u.admission_disabled",
    "WHERE r.email=$1 AND r.state='approved'",
    shutOutTest,
    /to be undefined/,
  ],
  [
    "a refused approval can be declined",
    routes,
    "if (status === 403 || status === 409) await requests.reopen(actor, id);",
    "",
    shutOutTest,
    /409|200/,
  ],
  [
    "no empty approval",
    catalog,
    "({ projects, canStartProjects }) => projects.length > 0 || canStartProjects",
    "() => true",
    schemaTest,
    /false|true/,
  ],
  [
    "no duplicate project",
    catalog,
    "new Set(projects.map((p) => p.projectId)).size === projects.length",
    "true",
    schemaTest,
    /false|true/,
  ],
  [
    "no owner grant",
    catalog,
    'z.enum(["administrator", "editor", "researcher", "viewer"])',
    'z.enum(["administrator", "editor", "researcher", "viewer", "owner"])',
    schemaTest,
    /false|true/,
  ],
];
let sequence = 0;
function run([file, name], expectedFailure) {
  const path = join(tmp, String(++sequence) + ".json");
  const args = [
    "run",
    "--maxWorkers=1",
    file,
    "-t",
    name,
    "--reporter=json",
    "--outputFile=" + path,
  ];
  console.log("COMMAND", JSON.stringify(["vitest", ...args]));
  const began = Date.now();
  const result = spawnSync(join(root, "node_modules/.bin/vitest"), args, {
    stdio: "inherit",
    env: { ...process.env, CI: "1" },
  });
  console.log("EXIT", result.status, "elapsedMs", Date.now() - began);
  if (result.error || result.signal)
    throw new Error("Test process did not exit normally");
  const report = JSON.parse(readFileSync(path, "utf8"));
  const executed = report.testResults
    .flatMap((suite) => suite.assertionResults)
    .filter((test) => test.status === "passed" || test.status === "failed");
  if (executed.length !== 1 || !executed[0].fullName.includes(name))
    throw new Error("Wrong test executed: " + name);
  const test = executed[0];
  if (expectedFailure) {
    const failure = test.failureMessages.join("\n");
    console.log(failure);
    if (
      result.status !== 1 ||
      test.status !== "failed" ||
      !/AssertionError|Error: promise resolved [\s\S]* instead of rejecting/.test(
        failure,
      ) ||
      !expectedFailure.test(failure)
    )
      throw new Error(
        "Mutation did not fail at the intended assertion: " + name,
      );
  } else if (result.status !== 0 || test.status !== "passed") {
    console.log(test.failureMessages);
    throw new Error("Original regression did not pass: " + name);
  }
}
function replace(source, from, to, occurrence) {
  const pieces = source.split(from);
  if (occurrence === undefined) {
    if (pieces.length !== 2)
      throw new Error("Mutation target absent or ambiguous: " + from);
    return pieces.join(to);
  }
  if (pieces.length !== 3) throw new Error("Expected two occurrences: " + from);
  return (
    pieces[0] +
    (occurrence === 0 ? to : from) +
    pieces[1] +
    (occurrence === 1 ? to : from) +
    pieces[2]
  );
}
try {
  const group = process.argv[2] ?? "all";
  if (!["all", "provider", "routes", "catalog"].includes(group))
    throw new Error("Unknown mutation group");
  const selected = cases.filter(
    ([, file]) =>
      group === "all" || file === { provider, routes, catalog }[group],
  );
  const tests = [...new Set(selected.map((entry) => entry[4]))];
  for (const test of tests) run(test);
  for (const [
    label,
    file,
    from,
    to,
    test,
    expectedFailure,
    occurrence,
  ] of selected) {
    console.log("MUTATION", label);
    const original = readFileSync(file, "utf8");
    try {
      writeFileSync(file, replace(original, from, to, occurrence));
      run(test, expectedFailure);
    } finally {
      writeFileSync(file, original);
      clean();
    }
  }
  for (const test of tests) run(test);
  console.log(
    "Killed",
    selected.length,
    "mutants; all originals restored and passing.",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
  clean();
}
