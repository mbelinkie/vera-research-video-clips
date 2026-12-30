import { deliverProjectEnrollmentMail } from "../../apps/cloud-api/src/registration-mail.ts";
import { PlannedDowntime } from "../../apps/cloud-api/src/planned-downtime.ts";
/** Local-only fake provider and transient TLS fixture. No live AWS or user data. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createHash, randomUUID } from "node:crypto";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { TranscriptManifest } from "@research-video/contracts";
import {
  asCloudDatabase,
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import { executeProjectKeywordScan } from "../../apps/worker/src/keyword-scan.ts";
import { SharedAdmissionGate } from "../../scripts/pilot-host/shared-admission-fence.ts";
import { SharedProcessAdmission } from "../../scripts/pilot-host/shared-process-admission.ts";
import { requestPersonPlace } from "../../apps/cloud-api/src/usage-control.ts";
import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import { SqlYouTubeSearchBudget } from "../../apps/cloud-api/src/youtube-search-budget.ts";
import { createBrowserAuth } from "../../apps/cloud-api/src/browser-auth/routes.ts";
import { registerWebApp } from "../../apps/cloud-api/src/front-door/web-app.ts";
import {
  createOperatorApi,
  OperatorCounters,
  PilotWriteGate,
} from "../../apps/cloud-api/src/pilot-operations.ts";
import {
  members632Codes,
  peopleFixture,
  role285Codes,
  settings735Codes,
  settings735RosterCodes,
} from "./people-fixture.ts";
import type {
  IdentityProvider,
  CognitoVerifiedTokens,
  DiscordVerifiedTokens,
} from "../../apps/cloud-api/src/browser-auth/provider.ts";
import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import { request as httpRequest } from "node:http";
import multilingualFixture from "../fixtures/transcripts/romanian-multilingual.json" with { type: "json" };
import wordFixture from "../fixtures/transcripts/english-word.json" with { type: "json" };

const publicOrigin = "https://127.0.0.1:43177";
// A fresh managed checkout has no ignored build artifacts. Fail before
// allocating a database or listener rather than polling a 404 until timeout.
const webRoot = resolve("dist/web");
if (!existsSync(join(webRoot, "index.html"))) {
  throw new Error("Browser auth fixture requires npm run build:web first.");
}
const temp = mkdtempSync(join(tmpdir(), "vera-test-tls-"));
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
// For the native integration walkthrough, opt into an empty disposable database.
const pgUrl = process.env.VERA48_TEST_PG_URL;
if (process.env.VERA274_NATIVE === "1" && !pgUrl)
  throw new Error("Research #274 requires disposable native PostgreSQL.");
if (pgUrl) {
  const url = new URL(pgUrl);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !url.pathname.startsWith("/vera48_test_")
  )
    throw new Error("A disposable loopback vera48_test_ database is required.");
}
const nativeDatabase = pgUrl ? createPostgresDatabase(pgUrl) : undefined;
if (nativeDatabase) {
  const existing = await nativeDatabase.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' LIMIT 1",
  );
  if (existing.rows.length) {
    await nativeDatabase.close();
    throw new Error("A fresh, empty browser test database is required.");
  }
}
const database = nativeDatabase ?? new PGlite();
await runCloudMigrations(database);
const objectRoot = join(temp, "objects");
const store = new LocalTranscriptObjectStore(objectRoot);
const issuer = new LocalStagedUploadUrlIssuer(
  `${publicOrigin}/cloud-api/`,
  "synthetic-fixture-signing-key-32-bytes-minimum",
);
const codes = [
  "alice",
  "bob",
  "carol",
  "renew1054owner",
  "live276owner",
  "rights335owner",
  "expiry622owner",
  "expiry622editor",
  "expiry1025wide",
  "expiry1025compact",
  "expiry772owner",
  "expiry772other",
  "shell306owner",
  "shell306editor",
  "onboarding573wide",
  "onboarding573compact",
  "profile538",
  "rs307wideowner",
  "rs307wideproducer",
  "rs307wideguest",
  "rs307compactowner",
  "rs307compactproducer",
  "rs307compactguest",
  "home611ownerwide",
  "home611viewerwide",
  "home611ownercompact",
  "home611viewercompact",
  "reload810owner",
  "reload810member",
  "reload810other",
  "home611old",
  "home611new",
  "faults836owner",
  "signin850",
  "signin850other",
  "faults836viewer",
  "faults836guest",
  "closure286owner",
  "closure286producer",
  "closure286editor",
  "closure286researcher",
  "closure286viewer",
  "closure286newcomer",
  "producer280",
  "guest280",
  "other280",
  "producer1048wide",
  "producer1048compact",
  "invited1048wide",
  "invited1048compact",
  ...role285Codes,
  ...Object.values(settings735Codes),
  ...Object.values(settings735RosterCodes),
  ...members632Codes,
] as const;
const subjects = new Map(
  codes.map(
    (code) =>
      [
        code,
        code in peopleFixture.subjects
          ? peopleFixture.subjects[code as keyof typeof peopleFixture.subjects]
          : randomUUID(),
      ] as const,
  ),
);
const emails = new Map(
  codes.map((code) => [code, `${code}@example.test`] as const),
);
const subjectFor = (code: (typeof codes)[number]) => {
  const subject = subjects.get(code);
  if (!subject) throw new Error("Unknown fake subject");
  return `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${subject}`;
};
// Separately opt in to enrollment. Other browser suites retain their original
// catalog authority and default-off registration configuration.
const fakeEnrollmentEnabled = process.env.VERA1048_BROWSER_ENROLLMENT === "1";
const catalog = new SharedProjectCatalog(
  database,
  store,
  () => new Date(),
  issuer,
  undefined,
  undefined,
  fakeEnrollmentEnabled ? { ownerSubject: subjectFor("alice") } : undefined,
);
const codeForSubject = (subject: string) =>
  codes.find((code) => subject === subjectFor(code));
// Its tokens always need renewing, so a test can take the identity provider
// away at any moment and see what a real renewal does.
const alwaysRenewing = (code: string) => code === "signin850";
let identityProviderDown = false;
const tokenFor = (
  code: (typeof codes)[number],
  includeVerifiedEmail = true,
): CognitoVerifiedTokens => ({
  subject: subjectFor(code),
  accessToken: "fixture-access",
  refreshToken: "fixture-refresh",
  expiresAtMs: Date.now() + (alwaysRenewing(code) ? 10_000 : 3600_000),
  ...(includeVerifiedEmail ? { verifiedEmail: emails.get(code)! } : {}),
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
  logoutUrl: () => `${publicOrigin}/`, // synthetic managed logout returns to same-origin
  async exchange(code) {
    if (!codes.includes(code as (typeof codes)[number]))
      throw Error("Unknown fake code");
    return tokenFor(code as (typeof codes)[number]);
  },
  async refresh(_refresh, subject) {
    const code = codeForSubject(subject);
    if (!code) throw Error("Unknown fake subject");
    if (identityProviderDown && alwaysRenewing(code))
      throw new TypeError("fetch failed");
    return { ...tokenFor(code, false), subject };
  },
  async revoke() {},
};
// Explicitly enabled only in this synthetic TLS fixture. Never read a live
// Discord configuration, use its network, or change the production flag.
const fakeDiscordEnabled =
  process.env.VERA1047_BROWSER_DISCORD === "1" || fakeEnrollmentEnabled;
const fakeDiscordSubjects = {
  approved: "discord:9007199254741001",
  renamed: "discord:9007199254741001",
  linked: "discord:9007199254741002",
  unknown: "discord:9007199254741003",
  invite1048: "discord:9007199254741004",
  request1048: "discord:9007199254741005",
  waiting1048wide: "discord:9007199254741006",
  waiting1048compact: "discord:9007199254741007",
  asking1048wide: "discord:9007199254741008",
  asking1048compact: "discord:9007199254741009",
} as const;
function fakeDiscordToken(
  code: keyof typeof fakeDiscordSubjects,
): DiscordVerifiedTokens {
  return {
    provider: "discord",
    subject: fakeDiscordSubjects[code],
    username: code === "renamed" ? "renamed.discord" : code + ".discord",
    accessToken: "synthetic-discord-access",
    refreshToken: "synthetic-discord-refresh",
    expiresAtMs: Date.now() + 3600_000,
  };
}
const fakeDiscord: IdentityProvider<DiscordVerifiedTokens> = {
  authorizeUrl({ state, challenge }) {
    const url = new URL("https://discord.com/oauth2/authorize");
    url.search = new URLSearchParams({
      state,
      scope: "identify",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: publicOrigin + "/cloud-api/auth/discord/callback",
    }).toString();
    return url.toString();
  },
  logoutUrl: () => publicOrigin + "/",
  async exchange(code) {
    if (!Object.hasOwn(fakeDiscordSubjects, code))
      throw new Error("Unknown synthetic code");
    return fakeDiscordToken(code as keyof typeof fakeDiscordSubjects);
  },
  async refresh(_refresh, expectedSubject) {
    const code = (
      Object.keys(fakeDiscordSubjects) as Array<
        keyof typeof fakeDiscordSubjects
      >
    ).find((key) => fakeDiscordSubjects[key] === expectedSubject);
    if (!code) throw new Error("Unknown synthetic subject");
    return fakeDiscordToken(code);
  },
  async revoke() {},
};
if (fakeDiscordEnabled) {
  const owner = await catalog.registerVerifiedSubject(
    subjectFor("alice"),
    "alice",
    {
      email: "alice@example.test",
      observedAt: new Date(),
    },
  );
  const ownerActor = { userId: owner.id, externalSubject: subjectFor("alice") };
  const inviteeId = randomUUID();
  // Deliberate operator preprovisioning in the disposable test database only.
  const fixtureDatabase = asCloudDatabase(database);
  await fixtureDatabase.query(
    "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES ($1,$2,'First Discord','first.discord','first.discord')",
    [inviteeId, fakeDiscordSubjects.approved],
  );
  await fixtureDatabase.query(
    "INSERT INTO discord_account_identities(discord_id,user_id,username,observed_at) VALUES ($1,$2,'first.discord',$3)",
    [
      fakeDiscordSubjects.approved.slice("discord:".length),
      inviteeId,
      new Date(0).toISOString(),
    ],
  );
  const shared = await catalog.createProject(ownerActor, {
    name: "RS1047 invited",
  });
  await catalog.createProject(ownerActor, { name: "RS1047 private" });
  await inviteAndAcceptFixtureMember(
    catalog,
    ownerActor,
    shared.id,
    inviteeId,
    "viewer",
  );
}
const auth = createBrowserAuth({
  publicOrigin,
  trustedProxyPeers: ["127.0.0.1"],
  catalog,
  provider,
  ...(fakeDiscordEnabled ? { discordProvider: fakeDiscord } : {}),
});
const sharedRoot = join(temp, "shared");
mkdirSync(sharedRoot, { mode: 0o700 });
const gate = new SharedAdmissionGate(sharedRoot);
const identity = {
  deployment: randomUUID(),
  epoch: 1,
  database: {
    systemIdentifier: "12345",
    databaseOid: "17890",
    databaseName: "synthetic",
  },
};
await gate.openVerified(
  await gate.initializeClosed(identity, randomUUID()),
  () => Promise.resolve("a".repeat(64)),
);
const sharedAdmission = await SharedProcessAdmission.start(
  gate,
  identity,
  "research",
);
const app = createCloudApi({
  sharedAdmission,
  catalog,
  authenticate: (request) => auth.authenticate(request),
  browserAuth: auth,
  accountCreatorSubject: subjectFor("alice"),
  ...(fakeEnrollmentEnabled
    ? {
        publicApiOrigin: publicOrigin,
        projectEnrollmentEnabled: true,
        accountRegistrationEnabled: true,
        // Each invited person is their own network, as they would be.
        publicClientKey: (request: { headers: Record<string, unknown> }) =>
          String(request.headers["x-fixture-client"] ?? "fixture"),
        // A stand-in user pool: only the fixture's own invited addresses exist.
        enrollmentAdmission: {
          async provision({ email }: { email: string }) {
            const code = codes.find(
              (entry) =>
                entry.startsWith("invited1048") && emails.get(entry) === email,
            );
            if (!code) throw new Error("Unknown fixture invitation address");
            return { subject: subjectFor(code) };
          },
          async complete() {},
        },
        registrationAdmission: {
          async provision() {
            throw new Error(
              "Email registration is not configured in this fixture",
            );
          },
        },
        registrationPassword: {
          async setPassword() {
            throw new Error(
              "Email registration is not configured in this fixture",
            );
          },
        },
        registrationMail: { async send() {} },
      }
    : {}),
  // Synthetic metadata only; all capture persistence uses the real catalog.
  videoMetadataProvider: {
    resolve: async (videoId) => ({
      videoId,
      title: "Synthetic video",
      ...(videoId === "VERA275fake" && { sourceLanguage: "en" }),
    }),
  },
  // Synthetic release lookup, never a real YouTube call. A missing video and
  // an upstream failure are deliberately distinct from a valid association.
  releaseVideoProvider: {
    async resolveMany(ids) {
      if (ids.includes("VERA980down")) throw new Error("Fixture outage");
      return new Map(
        ids
          .filter((id) => id === "VERA980fake")
          .map((videoId) => [
            videoId,
            {
              videoId,
              title: "Synthetic release video",
              publishedAt: "2020-06-15T00:00:00.000Z",
              metadataFetchedAt: new Date().toISOString(),
            },
          ]),
      );
    },
  },
  youtubeSearchBudget: new SqlYouTubeSearchBudget(
    asCloudDatabase(database),
    "synthetic-browser-release-search",
    100,
  ),
  sourceSearchProviders: {
    youtube: {
      provider: "youtube",
      async search({ query, releaseSearch }) {
        if (!releaseSearch || query !== "synthetic release video")
          return { candidates: [] };
        return {
          candidates: [
            {
              sourceIdentity: {
                schemaVersion: 1,
                provider: "youtube",
                providerMediaId: "VERA980fake",
                canonicalUrl: "https://www.youtube.com/watch?v=VERA980fake",
              },
              title: "Synthetic release video",
              publishedAt: "2020-06-15T00:00:00.000Z",
              availability: "available",
              provenance: { provider: "youtube", resultPosition: 0 },
            },
          ],
        };
      },
    },
  },
  plannedDowntime: new PlannedDowntime(realpathSync(temp), subjectFor("alice")),
  localArtifacts: { store, issuer, objectRoot },
});
app.addHook("onSend", async (request, reply) => {
  if (request.method === "GET" && requestPersonPlace(request))
    reply.header("x-fixture-research-place", "taken");
});
app.post<{ Body: { down: boolean } }>(
  "/__fixture/identity-provider",
  async (request) => {
    identityProviderDown = request.body.down;
    return { down: identityProviderDown };
  },
);
// The stand-in sender: hands the queued enrollment mail to the test.
if (fakeEnrollmentEnabled)
  app.post("/__fixture/enrollment-mail", async () => {
    const messages: { to: string; subject: string; text: string }[] = [];
    const owner = await catalog.findUserByVerifiedSubject(subjectFor("alice"));
    if (!owner) throw new Error("The fixture owner has not signed in");
    await deliverProjectEnrollmentMail(
      catalog,
      { userId: owner.id, externalSubject: subjectFor("alice") },
      "alice@example.test",
      publicOrigin,
      {
        send: async ({ to, subject, text }) => {
          messages.push({ to, subject, text });
        },
      },
      Buffer.alloc(32, 7),
    );
    return messages;
  });
app.post<{
  Params: { projectId: string };
  Body?: {
    mode?: "translated" | "preferred" | "missing-native" | "missing-english";
    version?: number;
  };
}>("/__fixture/projects/:projectId/transcript", async (request) => {
  const actor = await auth.authenticate(request);
  const { projectId } = request.params;
  const mode = request.body?.mode;
  const translated = mode !== undefined;
  const version = request.body?.version ?? 1;
  const youtubeVideoId =
    mode === "missing-english"
      ? "r48NoEng001"
      : mode === "missing-native"
        ? "r48Missing1"
        : translated
          ? "r48Romania1"
          : "r48Fixture1";
  const sourceLanguage = translated ? "ro" : "en";
  const original =
    translated && mode !== "missing-native"
      ? normalizeTranscriptFixture({
          ...multilingualFixture.original,
          track: {
            ...multilingualFixture.original.track,
            videoId: youtubeVideoId,
            version,
          },
        })
      : undefined;
  const video = await catalog.addVideo(actor, projectId, {
    youtubeVideoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
    title: "Synthetic browser transcript",
    durationMs: 600_000,
    sourceLanguage,
  });
  // A foreign-language source with no active English publication is valid
  // catalog state; do not fabricate a partial or malformed published manifest.
  if (mode === "missing-english")
    return { videoId: youtubeVideoId, sourceId: video.id };
  const grant = await catalog.createTranscriptUpload(actor, {
    projectId,
    catalogVideoId: video.id,
    lineageId: randomUUID(),
    version,
    artifactTypes: original
      ? ["original-normalized", "english-normalized"]
      : ["english-normalized"],
  });
  async function storeJson<
    T extends "original-normalized" | "english-normalized" | "manifest",
  >(type: T, value: unknown) {
    const objectKey = grant.targets.find(
      (entry) => entry.type === type,
    )!.objectKey;
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const stored = await store.put({
      key: objectKey,
      bytes,
      contentType: "application/json",
      sha256,
    });
    return {
      type,
      objectKey,
      objectVersionId: stored.versionId,
      byteSize: bytes.length,
      sha256,
    };
  }
  const fixture = translated ? multilingualFixture.english : wordFixture;
  const transcript = normalizeTranscriptFixture({
    ...fixture,
    track: { ...fixture.track, videoId: youtubeVideoId, version },
  });
  const manifest: TranscriptManifest = {
    schemaVersion: 1,
    id: randomUUID(),
    projectId,
    catalogVideoId: video.id,
    videoId: youtubeVideoId,
    lineageId: grant.lineageId,
    version,
    sourceLanguage,
    targetLanguage: "en",
    timingPrecision: transcript.track.timingPrecision,
    normalizationSchemaVersion: transcript.track.schemaVersion,
    provider: "fixture",
    jobId: grant.jobId,
    createdBy: actor.userId,
    createdAt: new Date().toISOString(),
    artifacts: [
      ...(original ? [await storeJson("original-normalized", original)] : []),
      await storeJson("english-normalized", transcript),
    ],
  };
  const published = await catalog.finalizeTranscript(actor, {
    uploadId: grant.uploadId,
    idempotencyKey: manifest.id,
    manifest: await storeJson("manifest", manifest),
  });
  const preferred =
    mode === "preferred" && original
      ? await catalog.publishDerivedTranslation(actor, projectId, {
          identity: {
            projectId,
            catalogVideoId: video.id,
            baseTranscriptVersionId: manifest.id,
            originalTrackId: original.track.id,
            originalContentSha256: original.track.contentSha256,
            targetLanguage: "es-MX",
            provider: multilingualFixture.spanish.track.provider,
            normalizationSchemaVersion: original.track.schemaVersion,
          },
          idempotencyKey: `fixture:preferred:${manifest.id}`,
          transcript: normalizeTranscriptFixture({
            ...multilingualFixture.spanish,
            track: {
              ...multilingualFixture.spanish.track,
              videoId: youtubeVideoId,
            },
          }),
        })
      : undefined;
  return {
    videoId: youtubeVideoId,
    sourceId: video.id,
    transcriptVersionId: manifest.id,
    preferredTranslationVersionId: preferred?.manifest.id,
    transcriptUrl: published.downloads.find(
      (entry) => entry.type === "english-normalized",
    )!.downloadUrl,
  };
});
// Complete a real exact scan in the isolated browser fixture, using the same
// scanner, authorized catalog operations and private local objects as the worker.
app.post<{ Params: { projectId: string } }>(
  "/__fixture/projects/:projectId/keyword-scan",
  async (request) => {
    const actor = await auth.authenticate(request);
    const { projectId } = request.params;
    const claim = () =>
      catalog.claimProjectKeywordScan(actor, projectId, { leaseSeconds: 60 });
    const claimed = await claim();
    if (!claimed) throw new Error("Expected a queued fixture keyword scan.");
    return executeProjectKeywordScan(
      {
        claim,
        getInput: (c) =>
          catalog.getProjectKeywordScanInput(actor, projectId, c.job.id, {
            attempt: c.attempt,
          }),
        heartbeat: (c) =>
          catalog.heartbeatProjectKeywordScan(actor, projectId, c.job.id, {
            attempt: c.attempt,
            leaseSeconds: 60,
          }),
        createUpload: (c) =>
          catalog.createProjectKeywordScanArtifactUpload(
            actor,
            projectId,
            c.job.id,
            { attempt: c.attempt },
          ),
        upload: async (grant, bytes) =>
          (
            await store.put({
              key: grant.objectKey,
              bytes,
              contentType: "application/json",
              sha256: createHash("sha256").update(bytes).digest("hex"),
            })
          ).versionId,
        finalize: (c, input) =>
          catalog.finalizeProjectKeywordScan(actor, projectId, c.job.id, input),
        fail: async () => {
          throw new Error("Fixture keyword scan failed.");
        },
        download: async (target) => {
          const object = await store.getBounded(
            target.objectKey,
            target.objectVersionId,
            target.byteSize,
          );
          if (!object)
            throw new Error("Missing pinned fixture transcript object.");
          return object.bytes;
        },
      },
      claimed,
    );
  },
);
// Dedicated private listener for the synthetic People walkthrough. This
// is the actual operator API, not a public test backdoor or provider service.
const operator = createOperatorApi({
  port: peopleFixture.operatorPort,
  gate: new PilotWriteGate(objectRoot),
  counters: new OperatorCounters(),
  people: {
    issuer: peopleFixture.issuer,
    publicOrigin,
    protocol: peopleFixture.protocol,
    token: peopleFixture.operatorToken,
    producerSubject: subjectFor("producer280"),
    catalog,
    sessions: auth,
  },
});
await operator.listen({ host: "127.0.0.1", port: peopleFixture.operatorPort });
await registerWebApp(app, webRoot);
const upstreamAddress = await app.listen({ host: "127.0.0.1", port: 0 });
const upstreamPort = Number(new URL(upstreamAddress).port);
const proxy = createTlsServer(
  {
    key: readFileSync(join(temp, "key.pem")),
    cert: readFileSync(join(temp, "cert.pem")),
  },
  (request, response) => {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: upstreamPort,
        path: request.url,
        method: request.method,
        headers: request.headers,
      },
      (result) => {
        response.writeHead(result.statusCode ?? 502, result.headers);
        result.pipe(response);
      },
    );
    upstream.on("error", () => {
      response.writeHead(502);
      response.end("Unavailable");
    });
    request.pipe(upstream);
  },
);
proxy.listen(43177, "127.0.0.1", () =>
  process.stdout.write("browser-auth-ready\n"),
);
const shutdown = () => {
  proxy.close();
  void sharedAdmission
    .drain(async () => {
      await Promise.all([app.close(), operator.close()]);
      await database.close();
    })
    .finally(() => {
      rmSync(temp, { recursive: true, force: true });
      process.exit(0);
    });
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
