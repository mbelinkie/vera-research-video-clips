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
import { createServer, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { loadConfig } from "@research-video/config";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { expect, it, vi } from "vitest";
import { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";
import { startSharedCloudApi, startStandaloneCloudApi } from "./runtime.ts";
import { createCloudApi } from "./app.ts";

vi.mock("./app.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./app.ts")>();
  return { ...actual, createCloudApi: vi.fn(actual.createCloudApi) };
});

const { startSharedResearchProcess } = vi.hoisted(() => ({
  startSharedResearchProcess: vi.fn(),
}));
vi.mock("../../../scripts/pilot-host/shared-research-runtime.ts", () => ({
  startSharedResearchProcess,
}));
vi.mock("./front-door/web-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./front-door/web-app.ts")>()),
  registerWebApp: async () => {},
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
