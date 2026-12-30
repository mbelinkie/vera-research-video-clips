import { randomBytes, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { createServer, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { PGlite } from "@electric-sql/pglite";
import { AccountRegistrationRequests } from "@research-video/catalog";
import { loadConfig } from "@research-video/config";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { expect, it, vi } from "vitest";
import { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";
import { loginCookieName, SESSION_COOKIE } from "./browser-auth/sessions.ts";
import { startSharedCloudApi, startStandaloneCloudApi } from "./runtime.ts";
import {
  RegistrationMailFailure,
  type RegistrationMail,
} from "./registration-mail.ts";
import { createCloudApi } from "./app.ts";

vi.mock("./app.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./app.ts")>();
  return { ...actual, createCloudApi: vi.fn(actual.createCloudApi) };
});

const { send, startSharedResearchProcess } = vi.hoisted(() => ({
  send: vi.fn<RegistrationMail["send"]>(async () => {}),
  startSharedResearchProcess: vi.fn(),
}));
vi.mock("../../../scripts/pilot-host/shared-research-runtime.ts", () => ({
  startSharedResearchProcess,
}));
vi.mock("./registration-smtp.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./registration-smtp.ts")>();
  return {
    ...original,
    smtpRegistrationMail: (settings: Record<string, string>) =>
      original.smtpRegistrationMail(settings) ? { send } : undefined,
  };
});
vi.mock("./front-door/web-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./front-door/web-app.ts")>()),
  registerWebApp: async () => {},
}));
vi.mock("./browser-auth/provider.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browser-auth/provider.ts")>()),
  createCognitoProvider: ({ issuer }: { issuer: string }) => ({
    authorizeUrl: ({ state }: { state: string }) =>
      `https://idp.example.test/?state=${state}`,
    exchange: async (code: string) => ({
      subject: `cognito:${issuer}#${code}`,
      accessToken: randomUUID(),
      refreshToken: randomUUID(),
      expiresAtMs: Date.now() + 300_000,
    }),
  }),
}));

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("Missing port");
  return address.port;
}

it.each([false, true])(
  "binds the private Research socket only with opt-in (%s)",
  async (enabled) => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "authoring-research-bind-"),
    );
    const database = asCloudDatabase(new PGlite());
    let running: Awaited<ReturnType<typeof startSharedCloudApi>> | undefined;
    try {
      const privatePort = await availablePort();
      const secretFile = join(root, "front-door.secret");
      await writeFile(secretFile, randomBytes(32).toString("base64url"), {
        mode: 0o600,
      });
      const namedPerson = randomUUID();
      const config = loadConfig({
        VERA_RUNTIME_MODE: "mac-pilot",
        DATABASE_MODE: "postgres",
        PILOT_PG_URL:
          "postgresql://fixture:fixture@127.0.0.1:5432/vera_fixture",
        OBJECT_STORE_MODE: "local",
        PILOT_OBJECT_ROOT: join(root, "objects"),
        LOCAL_UPLOAD_SIGNING_SECRET: "synthetic-local-upload-signing-secret",
        DATA_DIR: join(root, "data"),
        CLOUD_API_HOST: "127.0.0.1",
        CLOUD_API_PORT: "15111",
        OPERATOR_PORT: "15112",
        CLOUD_AUTH_MODE: "browser",
        BROWSER_PUBLIC_ORIGIN: "https://research.example",
        BROWSER_CALLBACK_URL:
          "https://research.example/cloud-api/auth/callback",
        BROWSER_LOGOUT_URL: "https://research.example/",
        COGNITO_ISSUER:
          "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example",
        COGNITO_DOMAIN: "https://vera.auth.us-east-1.amazoncognito.com",
        COGNITO_CLIENT_ID: "synthetic-client",
        COGNITO_CLIENT_SECRET: "synthetic-client-secret",
        AUTHORING_PORT: "15113",
        ...(enabled ? { AUTHORING_PEOPLE: namedPerson } : {}),
        AUTHORING_FRONT_DOOR_SECRET_FILE: secretFile,
        ...(enabled ? { AUTHORING_RESEARCH_PORT: String(privatePort) } : {}),
      });
      const infrastructure = {
        identity: {
          deployment: randomUUID(),
          database: {
            systemIdentifier: "1",
            databaseOid: "1",
            databaseName: "vera_fixture",
          },
          epoch: 1,
        },
        admissionRoot: root,
        brokerSocket: join(root, "broker.sock"),
      };
      // Substitute only the host's broker and database bootstrap. Fastify opens
      // and closes the actual public, operator and optional private sockets.
      await runCloudMigrations(database);
      const lifetime = await SharedProcessAdmission.start(
        { admit: async () => ({ id: randomUUID(), release: async () => {} }) },
        infrastructure.identity,
        "research",
      );
      startSharedResearchProcess.mockResolvedValue({ database, lifetime });
      vi.mocked(createCloudApi).mockClear();
      const listen = vi.spyOn(Server.prototype, "listen");
      try {
        running = await startSharedCloudApi(
          { ...config, cloudApiPort: 0, operatorPort: 0 },
          infrastructure,
        );
        // The opt-in private Research API is constructed first, without
        // Authoring admission options. Only the browser front door gets them.
        const frontDoors = vi
          .mocked(createCloudApi)
          .mock.calls.map(([dependencies]) => dependencies?.authoring)
          .filter((options) => options !== undefined);
        expect(frontDoors).toHaveLength(1);
        const options = frontDoors[0];
        expect(options?.throughTunnel).toBe(false);
        expect(options?.people).toEqual(enabled ? [namedPerson] : []);
        expect(Object.isFrozen(options?.people)).toBe(true);
        const sockets = (listen.mock.contexts as Server[]).map((server) =>
          server.address(),
        );
        expect(sockets).toHaveLength(enabled ? 3 : 2);
        if (enabled) {
          expect(
            sockets.filter(
              (address) =>
                address &&
                typeof address !== "string" &&
                address.port === privatePort,
            ),
          ).toEqual([
            { address: "127.0.0.1", family: "IPv4", port: privatePort },
          ]);
        }
      } finally {
        listen.mockRestore();
      }
    } finally {
      if (running) await running.stop();
      else await database.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it("brings an older database up to date before it answers a clip read (#1180)", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "older-catalog-"));
  let running: Awaited<ReturnType<typeof startStandaloneCloudApi>> | undefined;
  const listen = vi.spyOn(Server.prototype, "listen");
  try {
    // An installed copy from before clips counted their saved ranges.
    const migrations = new URL(
      "../../../packages/db-cloud/migrations/",
      import.meta.url,
    );
    const older = join(root, "migrations");
    await mkdir(older);
    for (const name of await readdir(migrations))
      if (name < "0074_")
        await copyFile(new URL(name, migrations), join(older, name));
    const dataDir = join(root, "data");
    await mkdir(dataDir);
    const installed = new PGlite(join(dataDir, "cloud-catalog"));
    await runCloudMigrations(installed, older);
    await expect(
      installed.query("SELECT range_revision FROM clip_candidates"),
    ).rejects.toMatchObject({ code: "42703" });
    await installed.close();

    running = await startStandaloneCloudApi({
      ...loadConfig({ DATA_DIR: dataDir, CLOUD_API_HOST: "127.0.0.1" }),
      cloudApiPort: 0,
    });
    const address = (listen.mock.contexts as Server[])[0]!.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const call = (path: string, body?: object) =>
      fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${owner}|fixture:older-owner`,
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const owner = randomUUID();
    await call("/api/session/register", { displayName: "Owner" });
    const project = (await (
      await call("/api/projects", { name: "Upgraded" })
    ).json()) as { id: string };
    // The timing read runs before the clip is looked up: 500 on the old schema.
    const read = await call(
      `/api/projects/${project.id}/clips/${randomUUID()}`,
    );
    expect(read.status).toBe(404);
  } finally {
    listen.mockRestore();
    await running?.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it.each([false, true])(
  "checks mail queued after startup only with private SMTP settings (%s) while registration stays off",
  async (configured) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "pilot-mail-"));
    const database = asCloudDatabase(new PGlite());
    const listen = vi.spyOn(Server.prototype, "listen");
    const pendingMail = vi.spyOn(
      AccountRegistrationRequests.prototype,
      "pendingMail",
    );
    let running: Awaited<ReturnType<typeof startSharedCloudApi>> | undefined;
    send.mockImplementation(async ({ subject }) => {
      if (subject === "Your VERA account is ready")
        throw new RegistrationMailFailure(true);
    });
    send.mockClear();
    try {
      const issuer =
        "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";
      const ownerCode = randomUUID();
      const otherCode = randomUUID();
      const subject = `cognito:${issuer}#${ownerCode}`;
      const privateFile = join(root, "pilot.env");
      await writeFile(
        privateFile,
        configured
          ? `VERA_SMTP_ADDRESS=sender@example.test\nVERA_SMTP_APP_PASSWORD=${randomUUID()}\n`
          : "",
        { mode: 0o600 },
      );
      vi.stubEnv("PILOT_ENV_FILE", privateFile);
      vi.stubEnv("PILOT_PEOPLE_PRODUCER_SUBJECT", subject);
      // Process settings alone cannot configure the sender.
      vi.stubEnv("VERA_SMTP_ADDRESS", "shell@example.test");
      vi.stubEnv("VERA_SMTP_APP_PASSWORD", randomUUID());
      const config = loadConfig({
        VERA_RUNTIME_MODE: "mac-pilot",
        DATABASE_MODE: "postgres",
        PILOT_PG_URL: `postgresql://fixture:${randomUUID()}@127.0.0.1:5432/vera_fixture`,
        OBJECT_STORE_MODE: "local",
        PILOT_OBJECT_ROOT: join(root, "objects"),
        LOCAL_UPLOAD_SIGNING_SECRET: randomUUID(),
        DATA_DIR: join(root, "data"),
        CLOUD_AUTH_MODE: "browser",
        CLOUD_API_HOST: "127.0.0.1",
        BROWSER_PUBLIC_ORIGIN: "https://research.example",
        BROWSER_CALLBACK_URL:
          "https://research.example/cloud-api/auth/callback",
        BROWSER_LOGOUT_URL: "https://research.example/",
        COGNITO_ISSUER: issuer,
        COGNITO_DOMAIN: "https://vera.auth.us-east-1.amazoncognito.com",
        COGNITO_CLIENT_ID: "synthetic-client",
        COGNITO_CLIENT_SECRET: randomUUID(),
      });
      const infrastructure = {
        identity: {
          deployment: randomUUID(),
          database: {
            systemIdentifier: "1",
            databaseOid: "1",
            databaseName: "vera_fixture",
          },
          epoch: 1,
        },
        admissionRoot: root,
        brokerSocket: join(root, "broker.sock"),
      };
      await runCloudMigrations(database);
      const ownerId = randomUUID();
      await database.query(
        `INSERT INTO users(id, external_subject, handle, normalized_handle, display_name)
         VALUES ($1,$2,'owner','owner','Owner'), ($3,$4,'other','other','Other')`,
        [ownerId, subject, randomUUID(), `cognito:${issuer}#${otherCode}`],
      );
      await database.query(
        "INSERT INTO verified_member_emails(user_id,email,observed_at) VALUES ($1,$2,now())",
        [ownerId, "owner@example.test"],
      );
      const lifetime = await SharedProcessAdmission.start(
        { admit: async () => ({ id: randomUUID(), release: async () => {} }) },
        infrastructure.identity,
        "research",
      );
      startSharedResearchProcess.mockResolvedValue({ database, lifetime });
      running = await startSharedCloudApi(
        { ...config, cloudApiPort: 0, operatorPort: 0 },
        infrastructure,
      );
      const address = (listen.mock.contexts as Server[])[0]!.address();
      if (!address || typeof address === "string")
        throw new Error("No API port.");
      const read = (path: string, cookie?: string) =>
        new Promise<IncomingMessage>((resolve, reject) =>
          get(
            `http://127.0.0.1:${address.port}${path}`,
            {
              headers: { host: "research.example", ...(cookie && { cookie }) },
            },
            resolve,
          ).once("error", reject),
        );
      const signIn = async (code: string) => {
        const cookieFor = (response: IncomingMessage, name: string) => {
          const cookie = response.headers["set-cookie"]?.find((value) =>
            value.startsWith(`${name}=`),
          );
          if (!cookie)
            throw new Error("Sign-in fixture did not receive a cookie.");
          return cookie.split(";", 1)[0]!;
        };
        const login = await read("/auth/login");
        login.resume();
        expect(login.statusCode).toBe(303);
        const state = new URL(login.headers.location!).searchParams.get(
          "state",
        )!;
        const callback = await read(
          `/auth/callback?${new URLSearchParams({ code, state })}`,
          cookieFor(login, loginCookieName(state)),
        );
        callback.resume();
        expect(callback.statusCode).toBe(303);
        return cookieFor(callback, SESSION_COOKIE);
      };
      const capability = await read("/auth/registration-capability");
      expect(capability.statusCode).toBe(200);
      expect(await json(capability)).toEqual({
        enabled: false,
        ...(configured && { reviewEnabled: true }),
      });
      if (configured) {
        // Let the startup drain read the empty queue before new mail is queued.
        await vi.waitFor(() => expect(pendingMail).toHaveBeenCalled());
        expect(await pendingMail.mock.results[0]!.value).toEqual([]);
      }
      const requests = new AccountRegistrationRequests(
        database,
        subject,
        () => new Date(),
      );
      const submitted = await requests.submit(
        { displayName: "Example Applicant", email: "applicant@example.test" },
        "example-source",
      );
      if (submitted.kind !== "new")
        throw new Error("Fixture request wasn't queued.");
      const owner = { userId: ownerId, externalSubject: subject };
      const intent = await requests.prepareApproval(owner, submitted.id, {
        projects: [],
        canStartProjects: true,
      });
      await requests.finishApproval(
        owner,
        submitted.id,
        intent.revision,
        `cognito:${issuer}#${randomUUID()}`,
        async () => {},
      );
      if (configured) {
        await vi.waitFor(
          async () => {
            const sent = await database.query(
              "SELECT id FROM account_registration_mail WHERE sent_at IS NOT NULL",
            );
            expect(sent.rows).toHaveLength(2);
            const retry = await database.query(
              "SELECT id FROM account_registration_mail WHERE kind = 'approval' AND next_attempt_at IS NOT NULL",
            );
            expect(retry.rows).toHaveLength(1);
          },
          { timeout: 12_000, interval: 100 },
        );
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "applicant@example.test",
            subject: "Your VERA account request",
          }),
        );
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ to: "owner@example.test" }),
        );

        const ownerReview = await read(
          "/api/account-requests",
          await signIn(ownerCode),
        );
        expect(ownerReview.statusCode).toBe(200);
        expect(ownerReview.headers["cache-control"]).toBe("no-store");
        expect(await json(ownerReview)).toEqual({
          requests: [
            expect.objectContaining({
              id: submitted.id,
              state: "approved",
              approvalMailProblem: "retrying",
            }),
          ],
          projects: [],
        });
        const otherReview = await read(
          "/api/account-requests",
          await signIn(otherCode),
        );
        expect(otherReview.statusCode).toBe(403);
        otherReview.resume();
        const signedOut = await read("/api/account-requests");
        expect(signedOut.statusCode).toBe(401);
        signedOut.resume();
      } else {
        const absent = await read("/api/account-requests");
        expect(absent.statusCode).toBe(404);
        absent.resume();
        const attempted = await database.query(
          "SELECT id FROM account_registration_mail WHERE attempted_at IS NOT NULL",
        );
        expect(attempted.rows).toHaveLength(0);
        expect(pendingMail).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
    } finally {
      listen.mockRestore();
      pendingMail.mockRestore();
      vi.unstubAllEnvs();
      if (running) await running.stop();
      else await database.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
