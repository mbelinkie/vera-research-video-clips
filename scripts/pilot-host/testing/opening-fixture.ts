// Tests only (#1256): a provisioned, closed catalog with invented people on a
// throwaway PostgreSQL that checks passwords, and everything `shared-activate`
// needs around it except the services. Runs without a second repository.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { Client } from "pg";
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
} from "../../../packages/db-cloud/src/index.ts";
import { SharedProjectCatalog } from "../../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../../packages/storage/src/index.ts";
import {
  serverBinaryFolder,
  startDisposablePostgres,
} from "../disposable-postgres.ts";
import {
  authoringPicturesRoot,
  sharedReleaseDigests,
  sharedPrincipalNames,
} from "../shared-backup-inventory.ts";
import type { SharedSettings } from "../shared-config.ts";
import type { DatabaseFenceConnection } from "../shared-database-fence.ts";
import { readClosedInventory } from "../shared-promotion.ts";
import {
  provisionSharedCatalog,
  provisionSharedRoles,
} from "../shared-provisioning.ts";
import { fencedRoles } from "../shared-maintenance.ts";
import type { ReleaseDigests } from "../shared-release.ts";

import { hostFor, type OpeningConfig } from "./opening-host.ts";

const run = promisify(execFile);
const child = fileURLToPath(new URL("./opening-child.ts", import.meta.url));

export { hostFor, type OpeningConfig };
export type Opening = Awaited<ReturnType<typeof startOpening>>;

export async function startOpening() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "vera-opening-"));
  const second = await mkdtemp("/dev/shm/vera-opening-");
  const password = () => randomBytes(24).toString("hex");
  const secrets = {
    research: password(),
    authoring: password(),
    broker: password(),
    maintenance: password(),
    operator: password(),
  };
  const postgres = await startDisposablePostgres("operator", {
    password: secrets.operator,
  });
  const stop = async () => {
    postgres.stop();
    await rm(root, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  };
  try {
    const at = (...names: string[]) => join(root, ...names);
    for (const path of [
      "pilot",
      "pilot/state",
      "pilot/shared",
      "pilot/shared/gate",
      "pilot/shared/run",
      "secrets",
      "journal",
      "assets",
      "countdowns",
      "objects",
      "backups",
      "releases",
    ])
      await mkdir(at(path), { mode: 0o700 });
    for (const [name, value] of Object.entries(secrets))
      await writeFile(at("secrets", name + ".password"), value + "\n", {
        mode: 0o600,
      });
    await writeFile(
      at("secrets/front-door.secret"),
      randomBytes(32).toString("base64url"),
      { mode: 0o600 },
    );
    // Saved as stopped, so nothing waits for services this fixture has not got.
    await writeFile(
      at("pilot/state/access-intent.json"),
      JSON.stringify({ version: 1, api: false, tunnel: false }),
      { mode: 0o600 },
    );
    const release = async (
      name: string,
      commit: string,
      contract: string,
    ): Promise<{ root: string; commit: string }> => {
      const folder = at("releases", name);
      await mkdir(join(folder, contract), { recursive: true, mode: 0o700 });
      await writeFile(
        join(folder, contract, "shared-host.json"),
        JSON.stringify({ contract: 1 }),
      );
      await writeFile(
        join(folder, ".pilot-release.json"),
        JSON.stringify({ commit }),
        { mode: 0o600 },
      );
      return { root: folder, commit };
    };
    const staged = {
      research: await release("research", "1".repeat(40), "scripts/pilot-host"),
      authoring: await release(
        "authoring",
        "2".repeat(40),
        "packages/project-service-host",
      ),
    };
    const pending = join(staged.research.root, ".pilot-pending");
    await writeFile(pending, "", { mode: 0o600 });

    const database = "vera_catalog_live";
    const url = (user: string, word: string, name: string) =>
      `postgresql://${user}:${word}@127.0.0.1:${postgres.port}/${name}`;
    const connect = async (name: string) => {
      const client = new Client({
        connectionString: url("operator", secrets.operator, name),
      });
      await client.connect();
      return client;
    };
    const query = async <T extends Record<string, unknown>>(
      sql: string,
      values?: unknown[],
      name = database,
    ) => {
      const client = await connect(name);
      try {
        return (await client.query<T>(sql, values)).rows;
      } finally {
        await client.end();
      }
    };
    await query("CREATE ROLE old_owner LOGIN", [], "postgres");
    await query(`CREATE DATABASE ${database} OWNER old_owner`, [], "postgres");
    const standalone = createPostgresCloudDatabase({
      connectionString: url("operator", secrets.operator, database),
    });
    const person = (name: string) => ({
      userId: randomUUID(),
      externalSubject: "cognito:" + name,
    });
    const owner = person("owner");
    const removed = person("removed");
    try {
      await runCloudMigrations(standalone);
      const catalog = new SharedProjectCatalog(
        standalone,
        new LocalTranscriptObjectStore(at("objects")),
      );
      await catalog.registerUser(owner, "Synthetic Owner");
      await catalog.registerUser(removed, "Removed Person");
      await catalog.createProject(owner, { name: "Bridges" });
      await catalog.createProject(removed, { name: "Tunnels" });
    } finally {
      await standalone.close();
    }
    const db = await connect(database);
    let approved: ReleaseDigests;
    try {
      const fence = {
        query: db.query.bind(db),
        release: () => undefined,
      } as unknown as DatabaseFenceConnection;
      await provisionSharedRoles(fence);
      await provisionSharedCatalog(fence);
      for (const [role, word] of [
        ["vera_catalog_runtime", secrets.research],
        ["vera_authoring_runtime", secrets.authoring],
        ["vera_authority_journal_broker", secrets.broker],
        ["vera_authority_maintenance", secrets.maintenance],
      ])
        await db.query(`ALTER ROLE ${role} PASSWORD '${word}'`);
      await db.query(`SET ROLE vera_authoring_owner`);
      await db.query(
        `CREATE TABLE stt_authoring.scripts(id bigserial PRIMARY KEY,title text NOT NULL)`,
      );
      await db.query(
        `INSERT INTO stt_authoring.scripts(title) VALUES('First draft'),('Second draft')`,
      );
      await db.query("RESET ROLE");
      approved = sharedReleaseDigests(await readClosedInventory(fence));
    } finally {
      await db.end();
    }

    const home = at("pilot");
    const shared: SharedSettings = {
      home,
      pgPort: postgres.port,
      operatorLogin: "operator",
      secretsDir: at("secrets"),
      journalPrimary: at("journal"),
      journalSecond: second,
      assetsRoot: at("assets"),
      countdownRoot: at("countdowns"),
      authoringPort: 1,
      authoringRepo: at("releases"),
      gateRoot: at("pilot/shared/gate"),
      brokerSocket: at("pilot/shared/run/broker.sock"),
    };
    const pictures = authoringPicturesRoot(root);
    await mkdir(pictures, { recursive: true, mode: 0o700 });
    const config: OpeningConfig = {
      authoringHome: root,
      settings: {
        home,
        pgUrl: "unused",
        objectRoot: at("objects"),
        destination: at("backups"),
        keyFile: at("backup.key"),
        operatorPort: 1,
        publicPort: 2,
        metricsPort: 3,
      },
      shared,
      database,
      pictures,
      staged,
      approved,
    };
    const [{ ceiling }] = (await query<{ ceiling: number }>(
      "SELECT ceiling FROM authoring_membership_clock",
    )) as [{ ceiling: number }];
    const file = at("config.json");
    await writeFile(file, JSON.stringify(config));

    // One plain file, built once: it is started well over a hundred times.
    const bundle = at("opening-child.mjs");
    await build({
      entryPoints: [child],
      outfile: bundle,
      bundle: true,
      platform: "node",
      format: "esm",
      external: ["pg-native"],
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      logLevel: "error",
    });
    const prepare = () =>
      spawn(process.execPath, [bundle, file], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NODE_COMPILE_CACHE: at("compiled") },
      });
    let ready: ReturnType<typeof prepare> | undefined;
    const stopAll = async () => {
      ready?.kill("SIGKILL");
      await stop();
    };

    /** What recovery put aside is kept on purpose, a write that was cut off may
     * leave a nameless temporary file, and a refused start says why. */
    const files = async (folder: string) =>
      (await readdir(folder))
        .filter(
          (name) =>
            !/^(?:gate\.)?abandoned-|^\.[0-9a-f-]+\.tmp$|^shared-refusal-/u.test(
              name,
            ),
        )
        .sort();
    return {
      config,
      owner,
      removed,
      secrets,
      pending,
      query,
      stop: stopAll,
      /** Run it in a process of its own, killed just before its step `at`, or not
       * at all. Returns what it did, with the step it was killed at last. */
      async cutOff(what: "open" | "recover", step = 0): Promise<string[]> {
        const trace = at("trace");
        await rm(trace, { force: true });
        const started = ready ?? prepare();
        // The next one loads while recovery waits for the dead one's lock.
        ready = step ? prepare() : undefined;
        let output = "";
        started.stdout.on("data", (chunk) => (output += chunk));
        started.stderr.on("data", (chunk) => (output += chunk));
        started.stdin.end(JSON.stringify([what, step, trace]));
        const [code, signal] = (await once(started, "close")) as [
          number | null,
          string | null,
        ];
        if (step ? signal !== "SIGKILL" : code !== 0)
          throw new Error(
            `step ${step} ended with ${signal ?? code}: ${output}`,
          );
        return (await readFile(trace, "utf8")).trim().split("\n");
      },
      /** Can this login still reach the catalog, with its real password? */
      async reaches(user: string, word: string) {
        const client = new Client({
          connectionString: url(user, word, database),
        });
        return client.connect().then(
          () => client.end().then(() => true),
          () => false,
        );
      },
      /** After an opening that succeeded: back to the start, for the next round. */
      async startOver() {
        await query(
          "UPDATE authority_enforcement_state SET enabled=false,deployment=NULL,epoch=0",
        );
        await query("UPDATE authoring_membership_clock SET ceiling=$1", [
          ceiling,
        ]);
        for (const role of fencedRoles) {
          await query(`ALTER ROLE ${role} NOLOGIN`);
          await query(`REVOKE CONNECT ON DATABASE ${database} FROM ${role}`);
        }
        for (const folder of [shared.gateRoot, shared.journalPrimary, second])
          for (const name of await readdir(folder))
            await rm(join(folder, name), { recursive: true });
        await rm(join(home, "state/shared-release.json"));
        await writeFile(pending, "", { mode: 0o600 });
      },
      /** Every row, structure, privilege and login, and every file around them. */
      async everything() {
        const { stdout } = await run(
          join(serverBinaryFolder()!, "pg_dump"),
          ["--no-password", url("operator", secrets.operator, database)],
          { maxBuffer: 64 * 1024 * 1024 },
        );
        return {
          // Each dump carries a random word of its own.
          dump: stdout.replace(/^\\(?:un)?restrict .*$/gmu, ""),
          logins: await query(
            "SELECT rolname::text AS name,rolcanlogin AS login FROM pg_roles WHERE rolname=ANY($1::text[]) ORDER BY 1",
            [sharedPrincipalNames],
          ),
          access: await query(
            "SELECT datacl::text AS acl FROM pg_database WHERE datname=current_database()",
          ),
          gate: await files(shared.gateRoot),
          shared: await files(join(home, "shared")),
          state: await files(join(home, "state")),
          journals: [
            await files(shared.journalPrimary),
            await files(shared.journalSecond),
          ],
          release: await files(staged.research.root),
        };
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
