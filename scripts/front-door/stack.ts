// Synthetic only (#287): the real Research front door and the real Script to
// Timeline service on one throwaway PostgreSQL cluster, with invented people and a
// pretend sign-in page. Never a configured database, tunnel or deployment.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createCloudApi,
  type CloudApiDependencies,
} from "../../apps/cloud-api/src/app.ts";
import type { CloudDatabase } from "@research-video/db-cloud";
import { createAuthoringResearchApi } from "../../apps/cloud-api/src/authoring-research.ts";
import { createBrowserAuth } from "../../apps/cloud-api/src/browser-auth/routes.ts";
import { createOwnerEntry } from "../../apps/cloud-api/src/browser-auth/owner.ts";
import { loginCookieName } from "../../apps/cloud-api/src/browser-auth/sessions.ts";
import { registerWebApp } from "../../apps/cloud-api/src/front-door/web-app.ts";
import type { UsageControl } from "../../apps/cloud-api/src/usage-control.ts";
import {
  authoringCheckout,
  canRehearse,
  startRehearsal,
} from "../pilot-host/shared-rehearsal-fixture.ts";
import type { AuthoringResearchSettings } from "../pilot-host/shared-authoring-research.ts";
import type { SharedSettings } from "../pilot-host/shared-config.ts";
import { authoringCommand } from "../pilot-host/shared-start.ts";
import type { SharedRecord } from "../pilot-host/shared-state.ts";

export const people = ["owner", "editor"] as const;
export type Person = (typeof people)[number];
const subjects = Object.fromEntries(
  people.map((who) => [who, `cognito:synthetic#${randomUUID()}`]),
) as Record<Person, string>;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** Needs a Script to Timeline checkout and what the #1256 rehearsal needs. */
export const canRunStack = canRehearse && authoringCheckout !== undefined;
export type Transport = "local" | "outside";
export type SignedIn = {
  cookie: string;
  csrf: string;
  userId: string;
  transport: Transport;
};

/** A simulated outside request, not an actual tunnel or Cloudflare proof. */
export const transportHeaders = (
  transport: Transport,
): Record<string, string> =>
  transport === "outside" ? { "cf-ray": "synthetic-front-door" } : {};

export const personTransport = (
  namedEditor: boolean,
  who: Person,
): Transport => (namedEditor && who === "editor" ? "outside" : "local");
export type Stack = Awaited<ReturnType<typeof startStack>>;

/** `web` is a built Research app; without one only the services are served.
 * `usage` replaces the ordinary usage limits, to compare with none.
 * `research` switches on Research's private listener for Authoring (#2055), told
 * to Authoring exactly as the host tells it. */
export async function startStack(
  web?: string,
  usage?: UsageControl,
  {
    namedEditor = false,
    research,
    paidServices,
  }: {
    namedEditor?: boolean;
    /** Synthetic adapters only: no live paid providers in this fixture. */
    paidServices?: (
      database: CloudDatabase,
    ) => Promise<
      Pick<
        CloudApiDependencies,
        "languageServices" | "videoMetadataProvider" | "translationProvider"
      >
    >;
    research?: Omit<AuthoringResearchSettings, "port">;
  } = {},
) {
  const checkout = authoringCheckout;
  if (!checkout || !canRehearse)
    throw new Error(
      "Set VERA_AUTHORING_CHECKOUT; PostgreSQL 16 and /dev/shm are needed too.",
    );
  const closers: (() => unknown)[] = [];
  const stop = async () => {
    for (const close of closers.splice(0).reverse())
      await Promise.resolve()
        .then(close)
        .catch((error: unknown) => console.error(error));
  };
  try {
    // The #1256 rehearsal: one database provisioned and opened by the product's own
    // steps, with every removal written to the authority journal first.
    const rehearsal = await startRehearsal();
    closers.push(() => rehearsal.stop());
    const {
      catalog,
      database,
      authoring: scripts,
      release,
    } = rehearsal.running();
    const { postgres, gate } = rehearsal;
    const identity = release.identity.database;
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "vera-front-door-"),
    );
    closers.push(() => rm(root, { recursive: true, force: true }));

    const secret = randomBytes(32).toString("base64url");
    const secretFile = join(root, "front-door.secret");
    await writeFile(secretFile, secret, { mode: 0o600 });
    const load = (path: string) =>
      import(pathToFileURL(join(checkout, "packages", path)).href);
    const { startSharedCatalogServer } = await load(
      "project-service-host/src/serve.ts",
    );
    let privateResearch: ReturnType<typeof createAuthoringResearchApi>;
    const privatePort = research ? await freePort() : 0;
    /** Again, as after a Research restart: every credential from before is gone. */
    const startPrivateResearch = async () => {
      await privateResearch?.close();
      privateResearch = createAuthoringResearchApi({
        database,
        catalog,
        secret,
      });
      await privateResearch.listen({ host: "127.0.0.1", port: privatePort });
    };
    let researchInfrastructure = {};
    if (research) {
      await startPrivateResearch();
      closers.push(() => privateResearch.close());
      const { env } = await authoringCommand(
        {
          secretsDir: root,
          authoringResearch: { ...research, port: privatePort },
        } as SharedSettings,
        {
          roots: { research: process.cwd(), authoring: checkout },
          releases: release.releases,
          identity: release.identity,
        } as SharedRecord,
        1,
      );
      const { sharedResearchSettings } = await load(
        "project-service-host/src/serve-shared.ts",
      );
      researchInfrastructure = sharedResearchSettings(env, checkout);
    }
    const countdownRoot = join(root, "countdowns");
    await mkdir(countdownRoot, { mode: 0o700 });
    const authoringPort = await freePort();
    const authoring = (await startSharedCatalogServer(
      {
        deploymentMode: "shared-catalog",
        bindHost: "127.0.0.1",
        port: authoringPort,
        sourceSha: "a".repeat(40),
        databaseUrl: postgres.url(
          "vera_authoring_runtime",
          identity.databaseName,
        ),
        databaseUser: "vera_authoring_runtime",
        ...identity,
      },
      {
        countdownRoot,
        admission: { root: gate.root, identity: release.identity },
        frontDoorSecretFile: secretFile,
        ...researchInfrastructure,
      },
    )) as { stop(): Promise<void> };
    closers.push(() => authoring.stop());

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    // Whoever is named here is who the pretend sign-in page signs in next.
    const next = { who: "owner" as Person, signIns: 0 };
    const auth = createBrowserAuth({
      publicOrigin: origin,
      trustedProxyPeers: ["127.0.0.1"],
      catalog,
      provider: {
        authorizeUrl: ({ state }) =>
          `${origin}/cloud-api/auth/callback?state=${state}&code=${next.who}`,
        logoutUrl: () => `${origin}/`,
        async exchange(code) {
          next.signIns++;
          return {
            subject: subjects[code as Person],
            verifiedEmail: `${code}@example.com`,
            accessToken: "synthetic",
            refreshToken: "synthetic",
            expiresAtMs: Date.now() + 86_400_000,
          };
        },
        refresh: () => Promise.reject(new Error("not needed")),
        revoke: async () => undefined,
      },
    });
    // Register the synthetic Editor before constructing the listener. The list
    // contains the canonical stored catalog UUID, never the provider subject.
    // The ordinary fixture still registers both people through the HTTP API.
    const authoringPeople = Object.freeze(
      namedEditor
        ? [
            (
              await catalog.registerUser(
                { userId: randomUUID(), externalSubject: subjects.editor },
                "editor",
              )
            ).id,
          ]
        : [],
    );
    const syntheticPaidServices =
      paidServices && (await paidServices(database));
    const app = createCloudApi({
      ...syntheticPaidServices,
      catalog,
      browserAuth: auth,
      authenticate: (request) => auth.authenticate(request),
      authoring: {
        port: authoringPort,
        secret,
        throughTunnel: false,
        ...(namedEditor && { people: authoringPeople }),
        sessions: auth.frontDoor,
      },
      ...(usage && { usage }),
    });
    if (web) await registerWebApp(app, web);
    await app.listen({ host: "127.0.0.1", port });
    closers.push(() => app.close());

    const cookieOf = (response: Response, cookie: string) =>
      response.headers
        .getSetCookie()
        .find((value) => value.startsWith(cookie + "=") && !/=;/u.test(value))
        ?.split(";")[0];
    /** Sign in as a browser would: login, provider, callback. */
    async function signIn(who: Person): Promise<SignedIn> {
      next.who = who;
      const transport = personTransport(namedEditor, who);
      const marker = transportHeaders(transport);
      const begun = await fetch(origin + "/auth/login", {
        redirect: "manual",
        headers: marker,
      });
      const callback = begun.headers.get("location")!;
      const state = new URL(callback).searchParams.get("state")!;
      const done = await fetch(callback, {
        redirect: "manual",
        headers: {
          ...marker,
          cookie: cookieOf(begun, loginCookieName(state))!,
        },
      });
      const cookie = cookieOf(done, "__Host-vera_session")!;
      const session = (await (
        await fetch(origin + "/api/session", { headers: { ...marker, cookie } })
      ).json()) as { csrfToken: string; user: { id: string } | null };
      return {
        cookie,
        csrf: session.csrfToken,
        userId: session.user?.id ?? "",
        transport,
      };
    }
    const call = (
      who: SignedIn,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      fetch(origin + path, {
        method,
        redirect: "manual",
        headers: {
          ...transportHeaders(who.transport),
          cookie: who.cookie,
          "sec-fetch-site": "same-origin",
          "x-vera-authoring": "1",
          "x-vera-csrf": who.csrf,
          ...(method === "GET" ? {} : { origin }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const expectOk = async (response: Response) => {
      if (!response.ok)
        throw new Error(
          `${response.url} ${response.status}: ${await response.text()}`,
        );
      return response.json() as Promise<Record<string, unknown>>;
    };
    for (const who of people)
      await expectOk(
        await call(await signIn(who), "POST", "/api/session/register", {
          displayName: who,
        }),
      );
    const owner = await signIn("owner");
    const editor = await signIn("editor");
    const projectId = String(
      (await expectOk(
        await call(owner, "POST", "/api/projects", { name: "Front door" }),
      ))!.id,
    );
    const actor = (who: Person, { userId }: SignedIn) => ({
      userId,
      externalSubject: subjects[who],
    });
    // First open of a script belongs to #286; this is the fixture's own.
    const createScript = (project: string, who: SignedIn) =>
      scripts.createScript(project, who.userId, {
        researchProjectId: project,
        revisionId: randomUUID(),
        ownerKind: "quote",
        ownerId: randomUUID(),
        original: { sha256: "a".repeat(64), byteCount: 1 },
      });
    await createScript(projectId, owner);

    // Browser sessions cannot authorize worker routes. Use a separate, strictly
    // synthetic loopback listener over the same catalog and provider adapters.
    let workerHttp: { baseUrl: string; authorization: string } | undefined;
    if (syntheticPaidServices) {
      const authorization = "Bearer " + randomBytes(32).toString("base64url");
      const authenticate: CloudApiDependencies["authenticate"] = async (
        request,
      ) => {
        if (
          request.headers.authorization !== authorization ||
          request.method !== "POST" ||
          !request.url.startsWith("/api/transcription-jobs/")
        )
          throw Object.assign(new Error("Synthetic worker only"), {
            statusCode: 401,
          });
        return actor("owner", owner);
      };
      const worker = createCloudApi({
        ...syntheticPaidServices,
        catalog,
        ingressGuard: async (request) => {
          await authenticate(request);
        },
        authenticate,
      });
      closers.push(() => worker.close());
      workerHttp = {
        baseUrl: await worker.listen({ host: "127.0.0.1", port: 0 }),
        authorization,
      };
    }

    const collaboration = await load("project-collaboration/src/index.ts");
    const { WebSocket: Socket } = createRequire(
      join(checkout, "packages/project-collaboration/package.json"),
    )("ws");
    /** The product's own live-editing client, through the front door. */
    async function edit(
      who: SignedIn,
      project = projectId,
      // Allows the negative control: a local ticket cannot open outside.
      upgradeTransport = who.transport,
    ) {
      const base = `/authoring/projects/${project}`;
      const access = await expectOk(await call(who, "GET", base + "/access"));
      const { ticket } = await expectOk(
        await call(who, "POST", base + "/collaboration-ticket", {
          actorId: access.actorId,
          membershipVersion: access.membershipVersion,
          admissionGeneration: access.admissionGeneration,
        }),
      );
      const socket = new Socket(
        origin.replace("http", "ws") + base + "/collaboration",
        ["vera-collaboration-v1", "vera-ticket." + String(ticket)],
        {
          headers: {
            ...transportHeaders(upgradeTransport),
            cookie: who.cookie,
            origin,
          },
        },
      );
      const client = new collaboration.CollaborationClient();
      socket.binaryType = "nodebuffer";
      let code: number | undefined;
      socket.on("message", (data: Buffer) => {
        if (data[0] !== 7) client.receive(new Uint8Array(data));
      });
      const closed = new Promise<number>((done) =>
        socket.on("close", (value: number) => {
          code = value;
          client.detached();
          done(value);
        }),
      );
      await new Promise<void>((resolve, reject) => {
        socket.on("open", resolve);
        socket.on("error", reject);
      });
      client.attach({
        send: (bytes: Uint8Array) => {
          if (socket.readyState === 1) socket.send(bytes);
        },
        close: () => socket.close(),
      });
      await client.whenSynced();
      return {
        closed,
        closedWith: () => code,
        close: () => socket.close(),
        unsynced: () => Boolean(client.hasUnsyncedChanges),
        /** Adds `count` pieces of footage to the end of the script. */
        async addFootage(count: number) {
          const { researchOccurrence } = await load(
            "contracts/test/issue-367-fixture.ts",
          );
          client.change((value: { document: NarrationDocument }) => {
            for (let n = 0; n < count; n++)
              value.document.activeDraft.blocks.push({
                ...researchOccurrence(900_000 + 2 * n),
                orderKey: `z${String(n).padStart(4, "0")}`,
              });
          });
          await client.whenSynced();
        },
        /** Any change a page makes to the script it holds, sent and accepted. */
        async change(work: (document: NarrationDocument) => void) {
          client.change((value: { document: NarrationDocument }) =>
            work(value.document),
          );
          await client.whenSynced();
        },
        type(text: string) {
          client.change((value: { document: NarrationDocument }) => {
            narration(value.document).text += text;
          });
        },
        text: () =>
          narration((client.read() as { document: NarrationDocument }).document)
            .text,
      };
    }
    const invite = (role: "editor" | "viewer", project = projectId) =>
      rehearsal.invite(
        actor("owner", owner),
        project,
        actor("editor", editor),
        role,
      );
    await invite("editor");
    return {
      origin,
      workerHttp,
      researchOrigin: `http://127.0.0.1:${privatePort}`,
      startPrivateResearch,
      database,
      invite,
      actor,
      authoringPort,
      authoringPeople,
      projectId,
      catalog,
      next,
      signIn,
      call,
      edit,
      stop,
      /** Real Producer launcher admission on a separate synthetic loopback listener. */
      async openOwnerEntry() {
        const ownerPort = await freePort();
        const entry = createOwnerEntry({
          catalog,
          issuer: "synthetic",
          subject: subjects.owner,
          port: ownerPort,
          publicPort: port,
          operatorPort: 1,
          authoringAvailable: true,
          sessionAbsoluteMs: 3_600_000,
          sessionIdleMs: 3_600_000,
        });
        const listener = createCloudApi({
          catalog,
          ...entry.auth,
          authoring: {
            port: authoringPort,
            secret,
            throughTunnel: false,
            sessions: entry.frontDoor,
          },
        });
        closers.push(() => listener.close());
        if (web) await registerWebApp(listener, web);
        await listener.listen({ host: "127.0.0.1", port: ownerPort });
        const home = await mkdtemp(join(root, "producer-"));
        await entry.writeLauncher(home);
        return {
          origin: `http://127.0.0.1:${ownerPort}`,
          launcher: pathToFileURL(join(home, "VERA Research.html")).href,
        };
      },
      /** A project of this person's own, with a script, that nobody else is in. */
      async addProject(who: SignedIn) {
        const { id } = await expectOk(
          await call(who, "POST", "/api/projects", {
            name: `Elsewhere ${randomUUID()}`,
          }),
        );
        await createScript(String(id), who);
        return String(id);
      },
      async savedText(who: SignedIn) {
        const saved = await expectOk(
          await call(who, "GET", `/authoring/projects/${projectId}/document`),
        );
        return narration(saved.document as NarrationDocument).text;
      },
      async removeEditor(project = projectId) {
        const { rows: found } = await database.query<{ version: number }>(
          "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
          [project, editor.userId],
        );
        await expectOkOrEmpty(
          await call(
            await signIn("owner"),
            "DELETE",
            `/api/projects/${project}/members/${editor.userId}`,
            {
              expectedVersion: found[0]!.version,
              idempotencyKey: randomUUID(),
            },
          ),
        );
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function expectOkOrEmpty(response: Response) {
  if (!response.ok)
    throw new Error(`${response.status}: ${await response.text()}`);
}
type NarrationDocument = {
  activeDraft: { blocks: { type: string; text: string }[] };
};
const narration = (document: NarrationDocument) =>
  document.activeDraft.blocks.find(({ type }) => type === "narration")!;
