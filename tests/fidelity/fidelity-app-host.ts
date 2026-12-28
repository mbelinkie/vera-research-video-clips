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
import { SharedProjectCatalog } from "@research-video/catalog";
import { runCloudMigrations } from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import {
  ClipCandidateSchema,
  ExportStoragePreflightSchema,
  ExportStorageSafetyReserveBytes,
} from "@research-video/contracts";
import { preparePdfPage } from "@research-video/media/pdf-documents";
import { resolveExportSettings } from "@research-video/export-settings";
import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import { createBrowserAuth } from "../../apps/cloud-api/src/browser-auth/routes.ts";
import { registerWebApp } from "../../apps/cloud-api/src/front-door/web-app.ts";
import type {
  IdentityProvider,
  VerifiedTokens,
} from "../../apps/cloud-api/src/browser-auth/provider.ts";
import {
  fixtureIdentity,
  fixtureIdentityForSubject,
  seedShellFixture,
  seedHomeFixture,
  HOME_FIXTURE_MODES,
} from "./shell-fixture.ts";
import { seedSounds } from "./sound-fixture.ts";
import { seedLocalVideo } from "./local-video-fixture.ts";
import { seedSampleProject, seedSampleTranscript } from "./sample-data.ts";
import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import {
  PAGE_FIXTURE_MODES,
  seedPageFixture,
  type PageFixtureMode,
} from "./page-fixture.ts";

const mode = process.argv[2];
const homeMode = HOME_FIXTURE_MODES.find((candidate) => candidate === mode);
if (
  mode !== undefined &&
  !homeMode &&
  mode !== "library-export" &&
  mode !== "library-extra-details" &&
  mode !== "local-video" &&
  mode !== "sound" &&
  mode !== "transcript-pending" &&
  !PAGE_FIXTURE_MODES.includes(mode as PageFixtureMode)
)
  throw new Error("Unknown isolated app fixture mode: " + mode);

// The Help tests (#840) serve their own build: Help is off in dist/web.
const webRoot = resolve(process.env.VERA_FIDELITY_WEB_ROOT || "dist/web");
if (!existsSync(join(webRoot, "index.html")))
  throw new Error(`${webRoot} is missing: run \`npm run build:web\` first.`);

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
    return tokens(fixtureIdentity(received));
  },
  async refresh(_refresh, expectedSubject) {
    if (expectedSubject === subject) return tokens();
    return tokens(fixtureIdentityForSubject(expectedSubject));
  },
  async revoke() {},
};

const user = await catalog.registerVerifiedSubject(subject, "Alex Rivera", {
  email,
  observedAt: new Date(FIXED_TIME),
});
const actor = { userId: user.id, externalSubject: user.externalSubject };
const { project, pageSourceId, creators } = await seedSampleProject(
  catalog,
  actor,
  pinClock,
  database,
  mode === "library-extra-details",
);
const releaseTranscript = await seedSampleTranscript(
  catalog,
  actor,
  project.id,
  store,
  (bytes) => createHash("sha256").update(bytes).digest("hex"),
  mode === "transcript-pending",
);

const transcribePublicAudio =
  mode === "sound"
    ? await seedSounds(catalog, project.id, actor, creators.maya, pinClock)
    : undefined;
if (mode === "local-video") await seedLocalVideo(catalog, actor, project.id);

// Local export is a synthetic bridge receipt, never a real download/render.
// The item and source themselves are read from the actual sample catalog.
const exportFixture =
  mode === "library-export"
    ? await (async () => {
        const exportItem = await catalog.library.getItem(
          actor,
          project.id,
          "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0131",
        );
        if (exportItem.kind !== "clip")
          throw new Error("Expected seeded export clip");
        const exportSource = await catalog.library.getSource(
          actor,
          project.id,
          exportItem.sourceId,
        );
        if (exportSource.kind !== "youtube" || !exportSource.sourceIdentity)
          throw new Error("Expected seeded YouTube source");
        const exportCandidate = ClipCandidateSchema.parse({
          id: exportItem.id,
          projectId: project.id,
          catalogVideoId: exportSource.id,
          video: {
            youtubeVideoId: exportSource.sourceIdentity.providerMediaId,
            canonicalUrl: exportSource.sourceIdentity.canonicalUrl,
            title: "Cooling cities",
            sourceLanguage: "en",
          },
          selection: {
            trackId: "00000000-0000-4000-8000-000000000001",
            transcriptVersion: 1,
            firstSegmentId: "00000000-0000-4000-8000-000000000002",
            lastSegmentId: "00000000-0000-4000-8000-000000000002",
            transcriptStartMs: exportItem.content.startMs,
            transcriptEndMs: exportItem.content.endMs,
            exportStartMs: exportItem.content.startMs,
            exportEndMs: exportItem.content.endMs,
            text: exportItem.content.text,
            timingPrecision: "cue",
          },
          notes: "",
          tags: [],
          researchStatus: "candidate",
          exportStatus: "not_requested",
          createdBy: exportItem.createdBy,
          version: 1,
          createdAt: exportItem.createdAt,
          updatedAt: exportItem.updatedAt,
        });
        const exportPreview = resolveExportSettings({
          context: "logged",
          sourceLanguageClass: "confirmed_english",
          useApplicationDefault: true,
          resolvedAt: new Date(FIXED_TIME).toISOString(),
        });
        const exportRequired = ExportStorageSafetyReserveBytes + 300;
        const exportPreflight = ExportStoragePreflightSchema.parse({
          schemaVersion: 1,
          projectId: project.id,
          preflightFingerprint: "a".repeat(64),
          checkedAt: new Date(FIXED_TIME).toISOString(),
          availableBytes: exportRequired + 100,
          uniqueSourceCount: 1,
          sourceSharingAssurance: "same_worker_profile_only",
          knownSourceBytes: 100,
          unknownSourceCount: 0,
          outputEstimatedBytes: 100,
          promotionReserveBytes: 100,
          activeCheckpointReserveBytes: 0,
          safetyReserveBytes: ExportStorageSafetyReserveBytes,
          knownRequiredBytes: exportRequired,
          decision: "ready",
          items: [
            {
              clipId: exportItem.id,
              sourceLanguageClass: "confirmed_english",
              resolvedSettingsSnapshot: exportPreview.snapshot,
              outputEstimatedBytes: 100,
            },
          ],
        });
        return { exportCandidate, exportPreflight };
      })()
    : {};

const pageFixture =
  mode === undefined ||
  homeMode ||
  mode === "library-export" ||
  mode === "library-extra-details" ||
  mode === "local-video" ||
  mode === "sound" ||
  mode === "transcript-pending"
    ? undefined
    : await seedPageFixture(
        catalog,
        store,
        actor,
        project.id,
        pageSourceId,
        mode as PageFixtureMode,
      );
const shellFixture = homeMode
  ? {}
  : await seedShellFixture(catalog, catalogNow, pinClock, database);
const homeProjects = homeMode
  ? await seedHomeFixture(catalog, catalogNow, homeMode)
  : undefined;
// Only the isolated review verifier needs a second authenticated writer of
// the same Page. Other fidelity fixtures retain their original membership.
if (mode === "review") {
  const peer = fixtureIdentity("shell-researcher");
  const peerUser = await catalog.registerVerifiedSubject(
    peer.subject,
    "Wren Okafor",
    {
      email: peer.email,
      observedAt: catalogNow(),
    },
  );
  await inviteAndAcceptFixtureMember(
    catalog,
    actor,
    project.id,
    peerUser.id,
    "researcher",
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
  // The accepted Members design has Alex, the project's owner, create accounts.
  accountCreatorSubject: fixtureIdentity("shell-owner").subject,
  localArtifacts: { store, issuer, objectRoot },
  ...(transcribePublicAudio ? { transcribePublicAudio } : {}),
});
// The runtime's page preparation pump doesn't run here. Prepare an added PDF
// as soon as it is saved, with the real renderer, so its reader can open.
app.addHook("onResponse", async (request, reply) => {
  if (
    request.method === "POST" &&
    reply.statusCode === 201 &&
    /\/pdfs\/from-(?:file|url)$/u.test(request.url)
  )
    while (await catalog.library.runPdfPreparationOnce(preparePdfPage));
});
if (releaseTranscript)
  app.post("/api/fixture/release-transcript", async (request, reply) => {
    if ((await auth.authenticate(request)).userId !== actor.userId)
      return reply.code(403).send();
    // The fixture clock jumps a minute per catalog read. Concurrent browser
    // polling must not spend the synthetic worker's lease during publication.
    pinClock(catalogNow().toISOString());
    try {
      await releaseTranscript();
    } finally {
      pinClock(null);
    }
    return reply.code(204).send();
  });
// As in production, so a reload of an open project works (#287).
await registerWebApp(app, webRoot);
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
  `FIDELITY_APP_READY ${JSON.stringify({ origin: publicOrigin, code, sampleProject: project.id, ...exportFixture, pageFixture, homeProjects, ...shellFixture })}\n`,
);
