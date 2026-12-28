// Regression sensitivity checks for #1047. Never run in a retained worktree,
// deployed environment, or against a configured PostgreSQL database.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(".");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !root.startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain") ||
  !existsSync("node_modules/vitest/vitest.mjs")
)
  throw new Error("Require a clean managed disposable Linux checkout");

const cases = [
  [
    "state digest",
    "apps/cloud-api/src/browser-auth/flow.ts",
    "matchesCallback",
    "matchesExactOrigin",
    "constantEqual(pending.stateDigest, digestSecret(state))",
    "true",
    "apps/cloud-api/src/browser-auth/flow.test.ts",
    "creates unguessable S256 PKCE, nonce, state and bound browser cookie",
  ],
  [
    "browser binding",
    "apps/cloud-api/src/browser-auth/flow.ts",
    "matchesCallback",
    "matchesExactOrigin",
    "constantEqual(pending.bindingDigest, digestSecret(binding))",
    "true",
    "apps/cloud-api/src/browser-auth/flow.test.ts",
    "creates unguessable S256 PKCE, nonce, state and bound browser cookie",
  ],
  [
    "expiry",
    "apps/cloud-api/src/browser-auth/flow.ts",
    "matchesCallback",
    "matchesExactOrigin",
    "nowMs < pending.expiresAtMs",
    "true",
    "apps/cloud-api/src/browser-auth/flow.test.ts",
    "creates unguessable S256 PKCE, nonce, state and bound browser cookie",
  ],
  [
    "one-use attempts",
    "apps/cloud-api/src/browser-auth/flow.ts",
    "async take(key: string)",
    "",
    "this.attempts.delete(key);",
    "// deliberately retain attempt",
    "apps/cloud-api/src/browser-auth/flow.test.ts",
    "atomically consumes attempts even on invalid binding",
  ],
  [
    "identify scope",
    "apps/cloud-api/src/browser-auth/discord-provider.ts",
    "",
    "",
    'scope: "identify",',
    'scope: "identify email",',
    "apps/cloud-api/src/browser-auth/discord-provider.test.ts",
    "requests only identify and the existing S256 state, without network calls or nonce",
  ],
  [
    "disabled routes",
    "apps/cloud-api/src/browser-auth/routes.ts",
    "",
    "",
    "const discord = options.discordProvider;",
    "const discord = options.discordProvider ?? options.provider;",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "does not register any Discord route or call its provider when off",
  ],
  [
    "issuer",
    "apps/cloud-api/src/browser-auth/routes.ts",
    "",
    "",
    "(query.data.iss !== undefined && query.data.iss !== DISCORD_ISSUER)",
    "false",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "consumes attempts once, binds browser/provider, checks issuer and separates cancellation, outage and expiry",
  ],
  [
    "exact origin",
    "apps/cloud-api/src/browser-auth/routes.ts",
    "",
    "",
    "!matchesExactOrigin(request.headers.origin, options.publicOrigin)",
    "false",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "requires exact origin, CSRF and the same current session to link; consumes the callback",
  ],
  [
    "CSRF",
    "apps/cloud-api/src/browser-auth/routes.ts",
    "",
    "",
    '!sessions.verifyCsrf(session, request.headers["x-vera-csrf"])',
    "false",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "requires exact origin, CSRF and the same current session to link; consumes the callback",
  ],
  [
    "initiating session",
    "apps/cloud-api/src/browser-auth/routes.ts",
    "",
    "",
    "!link || !id || digestSecret(id) !== link.keyDigest",
    "!link || !id",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "requires exact origin, CSRF and the same current session to link; consumes the callback",
  ],
  [
    "refresh subject",
    "apps/cloud-api/src/browser-auth/sessions.ts",
    "",
    "",
    "updated.subject !== session.tokens.subject ||",
    "false ||",
    "apps/cloud-api/src/browser-auth/sessions.test.ts",
    "uses one canonical account quota across providers and refuses a swapped Discord refresh identity",
  ],
  [
    "provider email isolation",
    "apps/cloud-api/src/browser-auth/sessions.ts",
    "",
    "",
    "!discord &&",
    "true &&",
    "apps/cloud-api/src/browser-auth/sessions.test.ts",
    "uses one canonical account quota across providers and refuses a swapped Discord refresh identity",
  ],
  [
    "disabled vault",
    "apps/cloud-api/src/browser-auth/sessions.ts",
    "private validIdentity",
    "private unsaved",
    "this.discordProvider &&",
    "true &&",
    "apps/cloud-api/src/browser-auth/session-vault.test.ts",
    "restores mixed provider sessions without merging email and discards Discord authority when switched off",
  ],
  [
    "generic registration",
    "packages/catalog/src/index.ts",
    "async registerUser(",
    "async registerVerifiedSubject(",
    'if (actor.externalSubject.startsWith("discord:"))',
    "if (false)",
    "packages/catalog/src/discord-identity.test.ts",
    "refuses unknown, unpaired and malformed identities without granting anything",
  ],
  [
    "link lease rollback",
    "packages/catalog/src/index.ts",
    "async linkDiscordIdentity(",
    "private async hasConflictingDiscordCanonical(",
    "if (!stillHeld()) throw new AuthenticationError",
    "if (false) throw new AuthenticationError",
    "packages/catalog/src/discord-identity.test.ts",
    "links only a current canonical Cognito account, with stable email, role and name",
  ],
  [
    "link ownership",
    "packages/catalog/src/index.ts",
    "async linkDiscordIdentity(",
    "private async hasConflictingDiscordCanonical(",
    "if (!claimed.rows[0])",
    "if (false)",
    "packages/catalog/src/discord-identity.test.ts",
    "links only a current canonical Cognito account, with stable email, role and name",
  ],
  [
    "stale admission clock",
    "packages/catalog/src/index.ts",
    "",
    "",
    "Number(user.admission_generation) > attemptAdmissionClock ||",
    "false ||",
    "packages/catalog/src/discord-identity.test.ts",
    "links only a current canonical Cognito account, with stable email, role and name",
  ],
  [
    "session generation",
    "packages/catalog/src/index.ts",
    "async isDiscordSessionAdmitted(",
    "async revokeBrowserSession(",
    "u.admission_generation = $4",
    "$4::int = $4::int",
    "packages/catalog/src/discord-identity.test.ts",
    "links only a current canonical Cognito account, with stable email, role and name",
  ],
  [
    "immutable ownership",
    "packages/db-cloud/migrations/0118_discord_account_identities.sql",
    "",
    "",
    "IF NEW.discord_id IS DISTINCT FROM OLD.discord_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN",
    "IF false THEN",
    "packages/catalog/src/discord-identity.test.ts",
    "resolves exact adjacent snowflakes, preserves handle ownership, observes names only and leaves no email",
  ],
  [
    "1045 session capability when disabled",
    "apps/cloud-api/src/browser-auth/routes.ts",
    'app.get("/api/session",',
    "if (downtime)",
    "const capability = options.discordProvider",
    "const capability = true",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "preserves the off response and never reads methods when off",
  ],
  [
    "1045 post-read admission check",
    "apps/cloud-api/src/browser-auth/routes.ts",
    'app.get("/api/session",',
    "if (downtime)",
    "ownSignInMethods &&\n          (await admittedSession(request, false)) !== session",
    "false && ownSignInMethods &&\n          (await admittedSession(request, false)) !== session",
    "apps/cloud-api/src/browser-auth/discord-routes.test.ts",
    "does not return a projection read across revocation",
  ],
  [
    "1045 roster feature gate",
    "apps/cloud-api/src/app.ts",
    'app.get("/api/projects/:projectId/members",',
    'app.get("/api/projects/:projectId/governance-events",',
    "browserAuth?.discordSignInEnabled === true &&",
    "true &&",
    "apps/cloud-api/src/app.test.ts",
    "routes strict project governance lifecycle commands",
  ],
  [
    "1045 own canonical subject",
    "packages/catalog/src/index.ts",
    "async readOwnSignInMethods(",
    "async isDiscordSessionAdmitted(",
    "u.id = $1 AND u.external_subject = $2",
    "u.id = $1 AND $2::text = $2::text",
    "packages/catalog/src/discord-identity.test.ts",
    "resolves exact adjacent snowflakes, preserves handle ownership, observes names only and leaves no email",
  ],
  [
    "1045 own admission generation",
    "packages/catalog/src/index.ts",
    "async readOwnSignInMethods(",
    "async isDiscordSessionAdmitted(",
    "u.admission_generation = $3",
    "$3::int = $3::int",
    "packages/catalog/src/discord-identity.test.ts",
    "resolves exact adjacent snowflakes, preserves handle ownership, observes names only and leaves no email",
  ],
  [
    "1045 roster contact shape redaction",
    "packages/catalog/src/index.ts",
    "async listProjectMembers(",
    "",
    'row.requester_role === "administrator"',
    'row.requester_role !== "administrator"',
    "packages/catalog/src/discord-identity.test.ts",
    "resolves exact adjacent snowflakes, preserves handle ownership, observes names only and leaves no email",
  ],
  [
    "1129 own email canonical user binding",
    "packages/catalog/src/index.ts",
    "async readOwnSignInMethods(",
    "async isDiscordSessionAdmitted(",
    "e.user_id = u.id",
    "e.user_id <> u.id",
    "packages/catalog/src/discord-identity.test.ts",
    "projects only the canonical account's verified email even after 24 hours",
  ],
  [
    "1129 own email must survive the member freshness limit",
    "packages/catalog/src/index.ts",
    "async readOwnSignInMethods(",
    "async isDiscordSessionAdmitted(",
    "AND u.external_subject LIKE 'cognito:%'",
    "AND u.external_subject LIKE 'cognito:%' AND e.observed_at > '2026-12-25T12:01:00Z'::timestamptz",
    "packages/catalog/src/discord-identity.test.ts",
    "projects only the canonical account's verified email even after 24 hours",
  ],
  [
    "1129 standalone Discord email exclusion",
    "packages/catalog/src/index.ts",
    "async readOwnSignInMethods(",
    "async isDiscordSessionAdmitted(",
    "AND u.external_subject LIKE 'cognito:%'",
    "AND TRUE",
    "packages/catalog/src/discord-identity.test.ts",
    "projects only the canonical account's verified email even after 24 hours",
  ],
  // Both post-body checks independently reject a retired account scope.
  [
    "1045 retired link response",
    "apps/web/src/browser-api.ts",
    "export async function startDiscordLink(",
    "",
    "requireCurrentResponse(response);\n  requireCurrent(current);",
    "// deliberately omit both post-body scope checks",
    "apps/web/src/browser-api.test.ts",
    "rejects a body that resolves after account scope changes",
  ],
  [
    "1045 provider destination origin",
    "apps/web/src/browser-api.ts",
    "export async function startDiscordLink(",
    "",
    'url.origin !== "https://discord.com" ||',
    "false ||",
    "apps/web/src/browser-api.test.ts",
    "uses a scoped same-origin CSRF POST and validates the provider destination",
  ],
  [
    "1045 forged link success",
    "apps/web/src/account-state.ts",
    "export function discordResultNotice(",
    "export function showDiscordChoice(",
    "if (!connected) return;",
    "if (false) return;",
    "apps/web/src/hosted-sign-in.test.tsx",
    "never promotes a URL to linked state and never keeps a notice for a different admission",
  ],
];

const temp = mkdtempSync(join(tmpdir(), "vera1047-mutations-"));
const report = join(temp, "report.json");
function run(suite, title) {
  rmSync(report, { force: true });
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    suite,
    "-t",
    title,
    "--reporter=json",
    "--outputFile=" + report,
  ];
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    timeout: 180_000,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("VERA49_TEST_PG_"),
      ),
    ),
  });
  if (result.error || result.signal || !existsSync(report))
    throw new Error("Missing terminal regression result: " + title);
  const tests = JSON.parse(readFileSync(report, "utf8"))
    .testResults.flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(title));
  if (tests.length !== 1)
    throw new Error("Expected exactly one test: " + title);
  console.log("EXIT", result.status, "elapsedMs", Date.now() - start, title);
  return { exit: result.status, test: tests[0] };
}
function mutate(original, start, end, before, after) {
  const left = start ? original.indexOf(start) : 0;
  const right = end
    ? original.indexOf(end, left + start.length)
    : original.length;
  if (left < 0 || right < 0) throw new Error("Missing mutation scope");
  const section = original.slice(left, right);
  if (section.split(before).length !== 2)
    throw new Error("Mutation anchor is missing or ambiguous: " + before);
  return (
    original.slice(0, left) +
    section.replace(before, after) +
    original.slice(right)
  );
}
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  const suites = new Map(cases.map((entry) => [entry[7], entry[6]]));
  for (const [title, suite] of suites) {
    const result = run(suite, title);
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Baseline did not pass: " + title);
  }
  for (const [name, file, start, end, before, after, suite, title] of cases) {
    const original = readFileSync(file, "utf8");
    try {
      writeFileSync(file, mutate(original, start, end, before, after));
      const result = run(suite, title);
      if (
        result.exit !== 1 ||
        result.test.status !== "failed" ||
        !result.test.failureMessages.some((message) =>
          /^(AssertionError:|Error: expected [\s\S]*to (match|equal|be)|Error: promise resolved[\s\S]*instead of rejecting|Error: promise rejected[\s\S]*instead of resolving)/.test(
            message,
          ),
        )
      )
        throw new Error("No expected assertion rejected mutation: " + name);
      console.log("REJECTED", name, result.test.failureMessages[0]);
    } finally {
      writeFileSync(file, original);
    }
  }
  for (const [title, suite] of suites) {
    const result = run(suite, title);
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Restored baseline did not pass: " + title);
  }
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout was not restored");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
