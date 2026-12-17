/**
 * Design-fidelity app host (RS-DF-01, #249). Serves the built Research web app
 * (dist/web) through the real cloud API on an in-memory PGlite catalog, with a
 * fake identity provider and fixed sample data, so every capture starts from
 * the same records. Loopback only; no live AWS, YouTube or user data.
 *
 * Prints one line, `FIDELITY_APP_READY {"origin": "...", "code": "..."}`, once
 * it is ready. Closing stdin (or SIGTERM) stops it and removes its temp files.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import fastifyStatic from "@fastify/static";
import { SharedProjectCatalog } from "@research-video/catalog";
import { runCloudMigrations } from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import { createBrowserAuth } from "../../apps/cloud-api/src/browser-auth/routes.ts";
import type {
  IdentityProvider,
  VerifiedTokens,
} from "../../apps/cloud-api/src/browser-auth/provider.ts";
import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import type { AssignableProjectRole } from "@research-video/contracts";
import { seedSampleProject, seedSampleTranscript } from "./sample-data.ts";
import {
  PAGE_FIXTURE_MODES,
  seedPageFixture,
  type PageFixtureMode,
} from "./page-fixture.ts";

const mode = process.argv[2];
if (mode !== undefined && !PAGE_FIXTURE_MODES.includes(mode as PageFixtureMode))
  throw new Error("Unknown isolated Page fixture mode: " + mode);

const webRoot = resolve("dist/web");
if (!existsSync(join(webRoot, "index.html")))
  throw new Error("dist/web is missing: run `npm run build:web` first.");

// Records get times from a clock that starts at the gate's fixed time and moves
// one minute per read, so seeded rows always sort the same way. The seed pins
// it to each sample source's design time while it adds that source.
const FIXED_TIME = Date.parse("2026-12-04T15:00:00.000Z");
let tick = 0;
let pinned: number | null = null;
const catalogNow = () => new Date(pinned ?? FIXED_TIME + 60_000 * tick++);
const pinClock = (time: string | null) => {
  pinned = time === null ? null : Date.parse(time);
};

const temp = mkdtempSync(join(tmpdir(), "vera-fidelity-host-"));
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(temp, "key.pem"),
    "-out",
    join(temp, "cert.pem"),
    "-subj",
    "/CN=127.0.0.1",
    "-days",
    "1",
  ],
  { stdio: "ignore" },
);

// The TLS front door is bound first: browser auth must know its public origin.
const proxy = createTlsServer({
  key: readFileSync(join(temp, "key.pem")),
  cert: readFileSync(join(temp, "cert.pem")),
});
await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
const publicOrigin = `https://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

const database = new PGlite();
await runCloudMigrations(database);
const objectRoot = join(temp, "objects");
const store = new LocalTranscriptObjectStore(objectRoot);
const issuer = new LocalStagedUploadUrlIssuer(
  `${publicOrigin}/cloud-api/`,
  "synthetic-fixture-signing-key-32-bytes-minimum",
);
const catalog = new SharedProjectCatalog(database, store, catalogNow, issuer);

const code = "researcher";
const subject =
  "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#fidelity-researcher";
const email = "alex.rivera@example.test";
const fixtureIdentity = (code: string) => ({
  subject: subject.replace(/fidelity-researcher$/, "fidelity-" + code),
  email: code + "@example.test",
});
const tokens = (identity = { subject, email }): VerifiedTokens => ({
  subject: identity.subject,
  accessToken: "synthetic-fidelity-access",
  refreshToken: "synthetic-fidelity-refresh",
  expiresAtMs: Date.now() + 3600_000,
  verifiedEmail: identity.email,
});
const provider: IdentityProvider = {
  authorizeUrl({ state, nonce, challenge }) {
    const url = new URL("https://idp.example/oauth2/authorize");
    url.search = new URLSearchParams({
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
      response_type: "code",
      redirect_uri: `${publicOrigin}/cloud-api/auth/callback`,
    }).toString();
    return url.toString();
  },
  logoutUrl: () => `${publicOrigin}/`,
  async exchange(received) {
    if (received === code) return tokens();
    if (
      ![
        "shell-owner",
        "shell-long-owner",
        "shell-producer",
        "shell-editor",
        "shell-researcher",
        "shell-viewer",
        "shell-new",
        "shell-no-project",
        "shell-invitee",
      ].includes(received)
    )
      throw Error("Unknown fake code");
    return tokens(fixtureIdentity(received));
  },
  async refresh(_refresh, expectedSubject) {
    if (expectedSubject === subject) return tokens();
    const code = expectedSubject.split("#fidelity-")[1];
    if (!code) throw Error("Unknown fake subject");
    return tokens(fixtureIdentity(code));
  },
  async revoke() {},
};

const user = await catalog.registerVerifiedSubject(subject, "Alex Rivera", {
  email,
  observedAt: new Date(FIXED_TIME),
});
const actor = { userId: user.id, externalSubject: user.externalSubject };
const { project, pageSourceId } = await seedSampleProject(
  catalog,
  actor,
  pinClock,
  database,
);
await seedSampleTranscript(catalog, actor, project.id, store, (bytes) =>
  createHash("sha256").update(bytes).digest("hex"),
);

const pageFixture =
  mode === undefined
    ? undefined
    : await seedPageFixture(
        catalog,
        store,
        actor,
        project.id,
        pageSourceId,
        mode as PageFixtureMode,
      );
// Separate TL1104 membership fixture: no changes to the existing sample project.
async function registerShell(code: string, name: string) {
  const identity = fixtureIdentity(code);
  const account = await catalog.registerVerifiedSubject(
    identity.subject,
    name,
    {
      email: identity.email,
      observedAt: catalogNow(),
    },
  );
  return { userId: account.id, externalSubject: account.externalSubject };
}
const shellOwner = await registerShell("shell-owner", "Alex Rivera");
const shellProject = await catalog.createProject(shellOwner, {
  name: "Harbor Lights Explainer",
  kind: "shared",
});
for (const [code, name, role] of [
  ["shell-producer", "Mira Chen", "administrator"],
  ["shell-editor", "Jonah Lee", "editor"],
  ["shell-researcher", "Wren Ortiz", "researcher"],
  ["shell-viewer", "Dana Reyes", "viewer"],
] as const satisfies readonly (readonly [
  string,
  string,
  AssignableProjectRole,
])[]) {
  const member = await registerShell(code, name);
  await inviteAndAcceptFixtureMember(
    catalog,
    shellOwner,
    shellProject.id,
    member.userId,
    role,
  );
}
await registerShell("shell-no-project", "Wren Okafor");
await registerShell("shell-invitee", "Noor Haddad");
const firstProject = await catalog.createProject(shellOwner, {
  name: "Salt & Light",
  kind: "shared",
});
const longOwner = await registerShell(
  "shell-long-owner",
  "Alexandria Catherine Montgomery-Wellington",
);
const largeProject = await catalog.createProject(longOwner, {
  name: "Harbor Lights Explainer · expanded",
  kind: "shared",
});
for (let index = 0; index < 19; index++) {
  const member = await registerShell(
    "shell-large-" + index,
    index === 0
      ? "Alexandria Catherine Montgomery-Wellington"
      : "Member " + String(index).padStart(2, "0"),
  );
  await inviteAndAcceptFixtureMember(
    catalog,
    longOwner,
    largeProject.id,
    member.userId,
    index < 2
      ? "administrator"
      : index < 4
        ? "editor"
        : index < 13
          ? "researcher"
          : "viewer",
  );
}

const auth = createBrowserAuth({
  publicOrigin,
  trustedProxyPeers: ["127.0.0.1"],
  catalog,
  provider,
});
const app = createCloudApi({
  catalog,
  authenticate: (request) => auth.authenticate(request),
  browserAuth: auth,
  localArtifacts: { store, issuer, objectRoot },
});
await app.register(fastifyStatic, { root: webRoot, prefix: "/" });
const upstream = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));

proxy.on("request", (request, response) => {
  const forward = httpRequest(
    {
      host: "127.0.0.1",
      port: Number(upstream.port),
      path: request.url,
      method: request.method,
      headers: request.headers,
    },
    (result) => {
      response.writeHead(result.statusCode ?? 502, result.headers);
      result.pipe(response);
    },
  );
  forward.on("error", () => {
    response.writeHead(502);
    response.end("Unavailable");
  });
  request.pipe(forward);
});

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  proxy.close();
  void app
    .close()
    .then(() => database.close())
    .finally(() => {
      rmSync(temp, { recursive: true, force: true });
      process.exit(0);
    });
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.on("end", shutdown);
process.stdin.resume();
process.stdout.write(
  `FIDELITY_APP_READY ${JSON.stringify({ origin: publicOrigin, code, pageFixture, shellProject: shellProject.id, firstProject: firstProject.id, largeProject: largeProject.id })}\n`,
);
