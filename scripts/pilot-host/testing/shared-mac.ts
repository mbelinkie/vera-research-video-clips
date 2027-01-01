// Tests only (#287): a synthetic Mac. Real built release folders, the real pilot
// commands started from their own generated LaunchAgents, a real PostgreSQL that
// checks passwords, and invented people. Nothing here reaches a configured host.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  stat,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "pg";
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { SharedProjectCatalog } from "../../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../../packages/storage/src/index.ts";
import { createKeyFile } from "../backup-crypto.ts";
import {
  serverBinaryFolder,
  startDisposablePostgres,
} from "../disposable-postgres.ts";
import { labelFor, type PilotJob } from "../launchd.ts";
import { migrateSharedCatalog } from "../shared-migrate.ts";
import {
  provisionSharedCatalog,
  provisionSharedRoles,
} from "../shared-provisioning.ts";
import { authoringPicturesRoot } from "../shared-backup-inventory.ts";
import { authoringCheckout } from "../shared-rehearsal-fixture.ts";
import {
  checkPortsList,
  scopedLaunchctl,
  within,
  type CheckScratch,
} from "./mac-check-safety.ts";
import {
  copyCheckRelease,
  requireRehearsalResearch,
  writeReleaseReceipt,
} from "./mac-check-release.ts";
import type { DatabaseFenceConnection } from "../shared-database-fence.ts";

const run = promisify(execFile);
/** One Node runs both services on the Mac, and Authoring needs 24.19. */
export const hostNodeIsNewEnough =
  Number(process.versions.node.split(".")[0]) >= 24;
export const researchCheckout = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const repo = researchCheckout;
const fake = join(repo, "scripts/pilot-host/testing/fake-launchd.mjs");

export async function writeSyntheticLaunchctl(
  bin: string,
  root: string,
  guarded: boolean,
) {
  const shellQuote = (value: string) =>
    "'" + value.replaceAll("'", "'\"'\"'") + "'";
  // The caller can run from a staged release or scratch with a clean environment.
  const args = guarded
    ? [
        "--import",
        import.meta.resolve("tsx"),
        join(repo, "scripts/pilot-host/testing/mac-check-launchctl.ts"),
      ]
    : [fake, join(root, "launchd")];
  await writeFile(
    join(bin, "launchctl"),
    `#!/bin/sh\nexec ${[process.execPath, ...args].map(shellQuote).join(" ")} "$@"\n`,
    { flag: "wx", mode: 0o755 },
  );
}

const issuer =
  "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_synthetic";
export const producerSubject = `cognito:${issuer}#5b0f6a52-7f0e-4c57-9d5c-3f0e7a1c2b4d`;

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, async () => {
      const server = createServer().listen(0, "127.0.0.1");
      await once(server, "listening");
      return server;
    }),
  );
  const ports = servers.map((s) => (s.address() as AddressInfo).port);
  await Promise.all(servers.map((s) => new Promise((d) => s.close(d))));
  return ports;
}

type NarrationDocument = {
  activeDraft: { blocks: { type: string; text: string }[] };
};
const narration = (document: NarrationDocument) =>
  document.activeDraft.blocks.find(({ type }) => type === "narration")!;

export type SyntheticMac = Awaited<ReturnType<typeof startSyntheticMac>>;

export async function startSyntheticMac(
  options: {
    prepareAuthoring?: (releaseRoot: string, scratch: string) => Promise<void>;
    secondRoot?: string;
    researchWeb?: string;
    check?: {
      scratch: CheckScratch;
      checkout: string;
      second: string;
      resume: boolean;
      snapshotDestination?: string;
      initialReleases?: Record<
        "research" | "authoring",
        { root: string; commit: string }
      >;
    };
  } = {},
) {
  const check = options.check;
  const checkout = check?.checkout ?? authoringCheckout;
  const resume = check?.resume ?? false;
  if (!checkout) throw new Error("Set VERA_AUTHORING_CHECKOUT");
  const cleanup: (() => unknown)[] = [];
  const stop = async () => {
    for (const step of cleanup.splice(0).reverse())
      await Promise.resolve()
        .then(step)
        .catch((error: unknown) => console.error(error));
  };
  try {
    const root =
      check?.scratch.root ??
      (await mkdtemp(
        join(
          await realpath(process.platform === "darwin" ? "/tmp" : tmpdir()),
          "vera-mac-",
        ),
      ));
    if (!check) cleanup.push(() => rm(root, { recursive: true, force: true }));
    const secondRoot = await realpath(
      check?.second ?? options.secondRoot ?? "/dev/shm",
    );
    if (
      !check?.snapshotDestination &&
      (await stat(root)).dev === (await stat(secondRoot)).dev
    )
      throw new Error("Synthetic journal requires a separate scratch device.");
    const second = check
      ? secondRoot
      : await mkdtemp(join(secondRoot, "vera-mac-"));
    if (!check)
      cleanup.push(() => rm(second, { recursive: true, force: true }));
    // PostgreSQL's own user must be able to reach these programs.
    const bin = check
      ? join(root, "bin")
      : await mkdtemp(join(await realpath(tmpdir()), "vera-bin-"));
    if (check) {
      if (!resume) await mkdir(bin, { mode: 0o700 });
    } else {
      cleanup.push(() => rm(bin, { recursive: true, force: true }));
      await chmod(bin, 0o755);
    }
    const at = (...names: string[]) => join(root, ...names);
    const home = at("pilot");
    const pictures = authoringPicturesRoot(root);
    if (!resume) await mkdir(pictures, { recursive: true, mode: 0o700 });
    if (!resume)
      for (const path of [
        home,
        join(home, "releases"),
        join(home, "shared"),
        join(home, "shared", "gate"),
        join(home, "shared", "run"),
        at("secrets"),
        at("journal"),
        at("assets"),
        at("countdowns"),
        at("objects"),
        at("backups"),
        at("launchd"),
        at("Library"),
      ])
        await mkdir(path, { mode: 0o700 });

    const savedSecret = async (name: string) =>
      (await readFile(at("secrets", name), "utf8")).trim();
    const operatorPassword = resume
      ? await savedSecret("operator.password")
      : randomBytes(24).toString("hex");
    const bins = serverBinaryFolder();
    if (!bins) throw new Error("PostgreSQL server binaries are required");
    let postgres = await startDisposablePostgres("operator", {
      password: operatorPassword,
      ...(check && {
        persistent: { root: at("pg"), port: checkPortsList[5], resume },
      }),
    });
    if (!check) cleanup.push(() => postgres.stop());
    if (!resume)
      for (const tool of [
        "initdb",
        "pg_ctl",
        "pg_dump",
        "pg_restore",
        "psql",
        "postgres",
      ])
        if (check && tool === "pg_dump") {
          const quote = (path: string) =>
            "'" + path.replaceAll("'", "'\"'\"'") + "'";
          await writeFile(
            join(bin, tool),
            `#!/bin/sh\nif [ -f ${quote(at("pause-dump"))} ]; then exec ${quote(process.execPath)} ${quote(at("pause-dump.mjs"))}; fi\nexec ${quote(join(bins, tool))} "$@"\n`,
            { mode: 0o700 },
          );
        } else await symlink(join(bins, tool), join(bin, tool));
    const useFake = !check || process.platform !== "darwin";
    let launchd: ReturnType<typeof spawn> | undefined;
    if (!resume) await writeSyntheticLaunchctl(bin, root, Boolean(check));
    if (useFake) {
      const daemon = spawn(process.execPath, [fake, at("launchd"), "serve"], {
        env: { HOME: root },
        stdio: ["ignore", "pipe", "inherit"],
      });
      launchd = daemon;
      const ready = once(daemon.stdout, "data");
      await Promise.race([
        ready,
        once(daemon, "exit").then(() => {
          throw new Error("Stand-in launchd did not start");
        }),
      ]);
      if (!check)
        cleanup.push(async () => {
          if (daemon.exitCode !== null || daemon.signalCode !== null) return;
          daemon.kill("SIGUSR2");
          await new Promise((done) => setTimeout(done, 300));
          if (daemon.exitCode === null && daemon.signalCode === null)
            daemon.kill("SIGKILL");
        });
    }

    const passwords = Object.fromEntries(
      await Promise.all(
        ["research", "authoring", "broker", "maintenance"].map(async (who) => [
          who,
          resume
            ? await savedSecret(who + ".password")
            : randomBytes(24).toString("hex"),
        ]),
      ),
    ) as Record<"research" | "authoring" | "broker" | "maintenance", string>;
    const loginPasswords: Record<string, string> = {
      operator: operatorPassword,
      vera_catalog_runtime: passwords.research,
      vera_authoring_runtime: passwords.authoring,
      vera_authority_journal_broker: passwords.broker,
      vera_authority_maintenance: passwords.maintenance,
    };
    const frontDoor = resume
      ? await savedSecret("front-door.secret")
      : randomBytes(32).toString("base64url");
    // Only the report fixture installs a fake GitHub for Authoring's readiness probe.
    const intakeToken = options.prepareAuthoring
      ? "synthetic_" + randomBytes(24).toString("hex")
      : undefined;
    if (!resume)
      for (const [name, value] of [
        ...Object.entries(passwords).map(([k, v]) => [k + ".password", v]),
        ["operator.password", operatorPassword],
        ["front-door.secret", frontDoor],
        ...(intakeToken ? [["intake.token", intakeToken]] : []),
      ])
        await writeFile(at("secrets", name!), value + "\n", { mode: 0o600 });
    const [api, operatorPort, metrics, owner, authoringPort] = check
      ? checkPortsList
      : await freePorts(5);
    if (!resume) await createKeyFile(join(home, "backup.key"));
    const origin = "https://research.example.test";
    const pilotEnv: Record<string, string> = {
      PILOT_HOME: home,
      PILOT_SHARED_CATALOG: "on",
      NODE_ENV: "production",
      APP_RUNTIME_ROLE: "cloud-api",
      VERA_RUNTIME_MODE: "mac-pilot",
      CLOUD_AUTH_MODE: "browser",
      DATABASE_MODE: "postgres",
      OBJECT_STORE_MODE: "local",
      // The database that was left behind. Reaching it is always a failure.
      PILOT_PG_URL: `postgresql://old:old@127.0.0.1:${check ? postgres.port : 1}/old_catalog`,
      PILOT_OBJECT_ROOT: at("objects"),
      LOCAL_UPLOAD_SIGNING_SECRET: randomBytes(32).toString("hex"),
      BROWSER_PUBLIC_ORIGIN: origin,
      BROWSER_CALLBACK_URL: origin + "/cloud-api/auth/callback",
      BROWSER_LOGOUT_URL: origin + "/",
      COGNITO_ISSUER: issuer,
      COGNITO_DOMAIN: "https://signin.example.test",
      COGNITO_CLIENT_ID: "synthetic",
      COGNITO_CLIENT_SECRET: "synthetic",
      PILOT_PUBLIC_AUTH_MODE: "vera",
      CLOUD_API_PORT: String(api),
      OPERATOR_PORT: String(operatorPort),
      PILOT_TUNNEL_METRICS_PORT: String(metrics),
      PILOT_OWNER_PORT: String(owner),
      PILOT_PEOPLE_PRODUCER_SUBJECT: producerSubject,
      PILOT_BACKUP_DESTINATION: check?.snapshotDestination ?? at("backups"),
      PILOT_BACKUP_KEY_FILE: join(home, "backup.key"),
      PILOT_PG_BIN: bin,
      PILOT_CLOUDFLARED: "/bin/false",
      PILOT_TRANSCRIPTION_ENABLED: "true",
      CAPTION_PROVIDER: "yt-dlp",
      YT_DLP_PATH: "/bin/true",
      WORKER_EXECUTION_LOCATION: "local",
      DATA_DIR: at("data"),
      PILOT_DISK_PAUSE_BELOW_MB: "256",
    };
    const sharedEnv: Record<string, string> = {
      SHARED_PG_PORT: String(postgres.port),
      SHARED_OPERATOR_LOGIN: "operator",
      SHARED_SECRETS_DIR: at("secrets"),
      SHARED_JOURNAL_PRIMARY: at("journal"),
      SHARED_JOURNAL_SECOND: second,
      ...(check?.snapshotDestination && { SHARED_JOURNAL_SAME_DISK: "on" }),
      SHARED_ASSETS_ROOT: at("assets"),
      SHARED_COUNTDOWN_ROOT: at("countdowns"),
      SHARED_AUTHORING_PORT: String(authoringPort),
      SHARED_AUTHORING_REPO: at("Library"),
    };
    const writeEnv = async (
      pilot: Record<string, string | undefined> = {},
      shared: Record<string, string | undefined> = {},
    ) => {
      const text = (values: Record<string, string | undefined>) =>
        Object.entries(values)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key}=${value}\n`)
          .join("");
      await writeFile(
        join(home, "pilot.env"),
        text({ ...pilotEnv, ...pilot }),
        { mode: 0o600 },
      );
      await writeFile(
        join(home, "shared.env"),
        text({ ...sharedEnv, ...shared }),
        { mode: 0o600 },
      );
    };

    /** A release as the updater leaves it: its own folder, a manifest, no Git. */
    const release = async (
      product: "research" | "authoring",
      commit: string,
      change?: (root: string) => Promise<void>,
      supplied?: string,
    ) => {
      const source = supplied ?? (product === "research" ? repo : checkout);
      const folder = join(
        home,
        "releases",
        `${commit.slice(0, 12)}-${product}`,
      );
      if (check) {
        await copyCheckRelease(source, folder);
        if (product === "research") await requireRehearsalResearch(folder);
      } else {
        await run("cp", [
          process.platform === "darwin" ? "-R" : "-al",
          source,
          folder,
        ]);
        await rm(join(folder, ".git"), { recursive: true, force: true });
      }
      if (product === "research") {
        if (!check || !supplied)
          await rm(join(folder, "dist"), { recursive: true, force: true });
        if (options.researchWeb) {
          await mkdir(join(folder, "dist"), { recursive: true });
          await cp(options.researchWeb, join(folder, "dist/web"), {
            recursive: true,
          });
        } else if (!check || !supplied) {
          await mkdir(join(folder, "dist/web"), { recursive: true });
          await writeFile(join(folder, "dist/web/index.html"), "Research page");
        }
        await writeReleaseReceipt(join(folder, ".pilot-pending"), "");
      }
      if (product === "authoring")
        await options.prepareAuthoring?.(folder, root);
      await change?.(folder);
      await writeReleaseReceipt(
        join(folder, ".pilot-release.json"),
        JSON.stringify({ commit }),
      );
      return { root: folder, commit };
    };
    const initial = (product: "research" | "authoring", digit: string) => {
      const prepared = check?.initialReleases?.[product];
      const commit = prepared?.commit ?? digit.repeat(40);
      return resume
        ? {
            root: join(home, "releases", `${commit.slice(0, 12)}-${product}`),
            commit,
          }
        : release(product, commit, undefined, prepared?.root);
    };
    const first = {
      research: await initial("research", "1"),
      authoring: await initial("authoring", "2"),
    };
    pilotEnv.PILOT_AUTHORING_RELEASE = first.authoring.root;
    if (!resume) {
      await writeEnv();
      await mkdir(join(home, "state"), { mode: 0o700 });
      await writeFile(
        join(home, "state/release.json"),
        JSON.stringify(first.research),
        { mode: 0o600 },
      );
      await writeFile(
        join(home, "state/access-intent.json"),
        JSON.stringify({ version: 1, api: true, tunnel: false }),
        { mode: 0o600 },
      );
    }

    // The catalog as the cutover (#288) will leave it: migrated, provisioned,
    // passwords set, and closed.
    const live = check ? "vera_mac_check_catalog" : "vera_catalog_live";
    const operator = async (database: string) => {
      const client = new Client({
        connectionString: `postgresql://operator:${operatorPassword}@127.0.0.1:${postgres.port}/${database}`,
      });
      await client.connect();
      return client;
    };
    const query = async <T extends Record<string, unknown>>(
      database: string,
      sql: string,
      values?: unknown[],
    ) => {
      const client = await operator(database);
      try {
        return (await client.query<T>(sql, values)).rows;
      } finally {
        await client.end();
      }
    };
    const producer = { userId: randomUUID(), externalSubject: producerSubject };
    let projectId: string;
    if (resume) {
      ({ projectId } = JSON.parse(
        await readFile(at("project.json"), "utf8"),
      ) as { projectId: string });
    } else {
      await query("postgres", "CREATE ROLE old_owner LOGIN");
      await query("postgres", `CREATE DATABASE ${live} OWNER old_owner`);
      const standalone = createPostgresCloudDatabase({
        connectionString: `postgresql://operator:${operatorPassword}@127.0.0.1:${postgres.port}/${live}`,
      });
      try {
        await runCloudMigrations(standalone);
        const catalog = new SharedProjectCatalog(
          standalone,
          new LocalTranscriptObjectStore(at("objects")),
        );
        await catalog.registerUser(producer, "Synthetic Producer");
        projectId = (await catalog.createProject(producer, { name: "Bridges" }))
          .id;
      } finally {
        await standalone.close();
      }
      const db = await operator(live);
      try {
        const fence = {
          query: db.query.bind(db),
          release: () => undefined,
        } as unknown as DatabaseFenceConnection;
        await provisionSharedRoles(fence);
        await provisionSharedCatalog(fence);
        for (const [role, who] of [
          ["vera_catalog_runtime", "research"],
          ["vera_authoring_runtime", "authoring"],
          ["vera_authority_journal_broker", "broker"],
          ["vera_authority_maintenance", "maintenance"],
        ] as const)
          await db.query(`ALTER ROLE ${role} PASSWORD '${passwords[who]}'`);
        const { rows } = await db.query<{
          databaseName: string;
          databaseOid: string;
        }>(
          `SELECT datname::text AS "databaseName",oid::text AS "databaseOid" FROM pg_database WHERE datname=current_database()`,
        );
        const maintenance = `postgresql://vera_authority_maintenance:${passwords.maintenance}@127.0.0.1:${postgres.port}/${live}`;
        await migrateSharedCatalog(maintenance, rows[0]!);
        const load = (path: string) =>
          import(pathToFileURL(join(checkout, "packages", path)).href);
        await (
          await load("project-service-host/src/migrate-shared.ts")
        ).migrateSharedAuthoring(maintenance, rows[0]!);
        // First open of a script belongs to #286; these rows are what it leaves.
        const { checkedDocument } = await load(
          "project-documents/src/model.ts",
        );
        const { extrasDocumentFor } = await load(
          "project-documents/test/helpers.ts",
        );
        const checked = checkedDocument(
          { ...extrasDocumentFor(projectId).document, title: "First draft" },
          projectId,
        );
        const create = randomUUID();
        const { rows: people } = await db.query<{ id: string }>(
          "SELECT user_id AS id FROM public.project_members WHERE project_id=$1",
          [projectId],
        );
        const by = people[0]!.id;
        await db.query(
          "INSERT INTO stt_authoring.vera_identity_actors(id,issuer,subject) VALUES($1,'vera-catalog',$1::uuid::text)",
          [by],
        );
        await db.query(
          "INSERT INTO stt_authoring.stt_projects(id,title,created_by,client_create_request_id,create_request_digest) VALUES($1,'Synthetic',$2,$3,$4)",
          [projectId, by, create, checked.digest],
        );
        await db.query(
          "INSERT INTO stt_authoring.stt_document_heads(project_id,document_id,revision,document_json,content_digest,updated_by) VALUES($1,$2,0,$3,$4,$5)",
          [
            projectId,
            checked.document.id,
            checked.documentJson,
            checked.digest,
            by,
          ],
        );
        await db.query(
          "INSERT INTO stt_authoring.stt_document_revisions(project_id,revision,document_id,actor_id,client_mutation_id,request_digest,content_digest,document_json) VALUES($1,0,$2,$3,$4,$5,$5,$6)",
          [
            projectId,
            checked.document.id,
            by,
            create,
            checked.digest,
            checked.documentJson,
          ],
        );
      } finally {
        await db.end();
      }

      if (check)
        await writeFile(at("project.json"), JSON.stringify({ projectId }), {
          mode: 0o600,
        });
    }

    const state = async <T>(name: string) =>
      JSON.parse(
        await readFile(join(home, "state", name + ".json"), "utf8"),
      ) as T;
    const researchRoot = async () => {
      const release =
        (
          await state<{ roots: { research: string } }>("shared-release").catch(
            () => undefined,
          )
        )?.roots.research ?? first.research.root;
      if (check) {
        check.scratch.verify();
        if (
          !within(join(home, "releases"), release) ||
          (await realpath(release)) !== release
        )
          throw new Error(
            "Mac check refused: active Research release is outside scratch",
          );
        await requireRehearsalResearch(release);
      }
      return release;
    };
    const environment = {
      HOME: root,
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      PILOT_ENV_FILE: join(home, "pilot.env"),
      ...(check && { VERA_MAC_CHECK_TOKEN: check.scratch.token, TMPDIR: root }),
    };
    /** `npm run pilot -- …`, from the release that is open. */
    const pilot = async (...args: string[]) => {
      const cwd = await researchRoot();
      const child = spawn(
        process.execPath,
        ["--import", "tsx", join(cwd, "scripts/pilot-host/cli.ts"), ...args],
        { cwd, env: environment, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const [code] = (await once(child, "close")) as [number | null];
      return { code, output };
    };
    /** Host code that has no command of its own, in the same environment. */
    const script = async (source: string) => {
      const cwd = await researchRoot();
      return run(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", source],
        { cwd, env: environment, maxBuffer: 8 * 1024 * 1024 },
      );
    };
    const rawLaunchctl = (args: string[]) =>
      useFake
        ? run(process.execPath, [fake, at("launchd"), ...args])
        : run("/bin/launchctl", args);
    const exactLaunchctl = check
      ? scopedLaunchctl(check.scratch, process.getuid!(), rawLaunchctl)
      : rawLaunchctl;
    const launchctl = (...args: string[]) =>
      exactLaunchctl(args).then(
        ({ stdout }) => stdout,
        (error: { stderr?: string }) => {
          if (check) throw error;
          return error.stderr ?? String(error);
        },
      );
    const label = (job: PilotJob) => check?.scratch.label(job) ?? labelFor(job);
    const target = (job: PilotJob) => `gui/${process.getuid!()}/${label(job)}`;
    const pid = async (job: PilotJob) =>
      Number(
        /pid = (\d+)/u.exec(await launchctl("print", target(job)))?.[1] ?? 0,
      );

    const ask = (
      port: number,
      method: string,
      path: string,
      headers: Record<string, string> = {},
      body?: string,
    ) =>
      new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        text: string;
      }>((done, fail) => {
        const outgoing = request(
          { host: "127.0.0.1", port, method, path, headers, agent: false },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => (text += chunk));
            response.on("end", () =>
              done({
                status: response.statusCode!,
                headers: response.headers,
                text,
              }),
            );
          },
        );
        outgoing.on("error", fail);
        outgoing.setTimeout(5_000, () =>
          outgoing.destroy(new Error("Synthetic listener did not answer")),
        );
        outgoing.end(body);
      });
    type Call = (
      method: string,
      path: string,
      body?: unknown,
    ) => Promise<{ status: number; text: string }>;
    const { CollaborationClient } = await import(
      pathToFileURL(
        join(checkout, "packages/project-collaboration/src/index.ts"),
      ).href
    );
    const { WebSocket: Socket } = createRequire(
      join(checkout, "packages/project-collaboration/package.json"),
    )("ws");
    /** The product's own live-editing client, through the front door. */
    async function edit(cookie: string, call: Call) {
      const base = `/authoring/projects/${projectId}`;
      const access = JSON.parse(
        (await call("GET", base + "/access")).text,
      ) as Record<string, unknown>;
      const issued = await call("POST", base + "/collaboration-ticket", {
        actorId: access.actorId,
        membershipVersion: access.membershipVersion,
        admissionGeneration: access.admissionGeneration,
      });
      if (issued.status !== 200) throw new Error(issued.text);
      const { ticket } = JSON.parse(issued.text) as { ticket: string };
      const socket = new Socket(
        `ws://127.0.0.1:${owner}${base}/collaboration`,
        ["vera-collaboration-v1", "vera-ticket." + ticket],
        { headers: { cookie, origin: `http://127.0.0.1:${owner}` } },
      );
      const client = new CollaborationClient();
      socket.binaryType = "nodebuffer";
      socket.on("message", (data: Buffer) => {
        if (data[0] !== 7) client.receive(new Uint8Array(data));
      });
      const closed = new Promise<number>((done) =>
        socket.on("close", (code: number) => {
          // A detached client retains its Yjs presence timer for reconnects.
          // This editor uses one socket for its entire lifetime.
          client.destroy();
          done(code);
        }),
      );
      try {
        await new Promise<void>((done, fail) => {
          socket.on("open", done);
          socket.on("error", fail);
        });
        client.attach({
          send: (bytes: Uint8Array) => {
            if (socket.readyState === 1) socket.send(bytes);
          },
          close: () => socket.close(),
        });
        await Promise.race([
          client.whenSynced(),
          closed.then((code) => {
            throw new Error(`Synthetic editor closed before syncing (${code})`);
          }),
        ]);
      } catch (error) {
        socket.terminate();
        await closed;
        throw error;
      }
      return {
        closed,
        close: () => socket.close(),
        /** False once everything typed has been accepted by the service. */
        unsynced: () => Boolean(client.hasUnsyncedChanges),
        type(text: string) {
          client.change((value: { document: NarrationDocument }) => {
            narration(value.document).text += text;
          });
        },
      };
    }
    /** Open the private launcher once: the one sign-in for both modes. */
    async function signIn() {
      const page = await readFile(join(home, "VERA Research.html"), "utf8");
      const launch = /value="([^"]+)"/u.exec(page)![1]!;
      const entered = await ask(
        owner!,
        "POST",
        "/auth/owner",
        { origin: "null", "content-type": "text/plain" },
        `launch=${launch}\r\n`,
      );
      const cookie = String(entered.headers["set-cookie"]).split(";")[0]!;
      const session = JSON.parse(
        (await ask(owner!, "GET", "/api/session", { cookie })).text,
      ) as { csrfToken: string };
      const call = async (
        method: string,
        path: string,
        body?: unknown,
        headers = {},
      ) =>
        ask(
          owner!,
          method,
          path,
          {
            cookie,
            "sec-fetch-site": "same-origin",
            "x-vera-authoring": "1",
            "x-vera-csrf": session.csrfToken,
            ...(method === "GET"
              ? {}
              : { origin: `http://127.0.0.1:${owner}` }),
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": String(
                    Buffer.byteLength(JSON.stringify(body)),
                  ),
                }),
            ...headers,
          },
          body === undefined ? undefined : JSON.stringify(body),
        );
      const document = async (id = projectId) => {
        const answer = await call("GET", `/authoring/projects/${id}/document`);
        if (answer.status !== 200)
          throw new Error(`${answer.status} ${answer.text}`);
        return JSON.parse(answer.text) as {
          revision: number;
          document: NarrationDocument;
        };
      };
      return {
        call,
        document,
        edit: () => edit(cookie, call),
        /** The narration of every saved version, oldest first, each read back. */
        async history(id = projectId) {
          const historyProject = `/authoring/projects/${id}`;
          const { revision } = await document(id);
          const texts: string[] = [];
          for (let n = 0; n <= revision; n++) {
            const answer = await call("GET", `${historyProject}/history/${n}`);
            if (answer.status !== 200)
              throw new Error(`${answer.status} ${answer.text}`);
            texts.push(
              narration(
                (JSON.parse(answer.text) as { document: NarrationDocument })
                  .document,
              ).text,
            );
          }
          return texts;
        },
      };
    }

    return {
      root,
      home,
      pictures,
      bin,
      at,
      second,
      live,
      projectId,
      producer,
      ports: {
        api: api!,
        operator: operatorPort!,
        owner: owner!,
        authoring: authoringPort!,
      },
      secrets: [
        ...Object.values(passwords),
        operatorPassword,
        frontDoor,
        ...(intakeToken ? [intakeToken] : []),
      ],
      first,
      release,
      pilot,
      script,
      launchctl,
      pid,
      target,
      state,
      query,
      ask,
      signIn,
      writeEnv,
      stop,
      /** One login of the running server, with its real password. */
      url: (user: string, database: string) =>
        `postgresql://${user}:${loginPasswords[user]}@127.0.0.1:${postgres.port}/${database}`,
      /** The disk with PostgreSQL on it dies. A new, empty server takes over. */
      async loseServer(encoding?: "SQL_ASCII") {
        if (check)
          throw new Error("The Mac check keeps its own PostgreSQL cluster");
        postgres.stop();
        postgres = await startDisposablePostgres("operator", {
          password: operatorPassword,
          ...(encoding && { encoding }),
        });
        sharedEnv.SHARED_PG_PORT = String(postgres.port);
        await writeEnv();
      },
      /** What the runbook does with \\password in psql. */
      async setPasswords() {
        for (const [role, password] of Object.entries(loginPasswords))
          if (role !== "operator")
            await query(
              "postgres",
              `ALTER ROLE ${role} PASSWORD '${password}'`,
            );
      },
      /** Two new, empty journal folders, as the runbook asks. */
      async newJournalFolders() {
        if (check)
          throw new Error("The Mac check keeps its own journal folders");
        const old = {
          primary: sharedEnv.SHARED_JOURNAL_PRIMARY!,
          second: sharedEnv.SHARED_JOURNAL_SECOND!,
        };
        const fresh = await mkdtemp(join(secondRoot, "vera-mac-"));
        cleanup.push(() => rm(fresh, { recursive: true, force: true }));
        sharedEnv.SHARED_JOURNAL_PRIMARY = await mkdtemp(at("journal-"));
        sharedEnv.SHARED_JOURNAL_SECOND = fresh;
        await writeEnv();
        return old;
      },
      plistPath: (job: PilotJob) =>
        at("Library/LaunchAgents", label(job) + ".plist"),
      /** Healthy starts take seconds here; do not wait the real five minutes. */
      async writeStartTimeout(ms: number) {
        pilotEnv.PILOT_START_TIMEOUT_MS = String(ms);
        await writeEnv();
      },
      plist: (job: PilotJob) =>
        readFile(at("Library/LaunchAgents", label(job) + ".plist"), "utf8"),
      log: (name: string) =>
        readFile(join(home, "logs", name), "utf8").catch(() => ""),
      /** The host's own process, to be killed while it works. */
      pilotProcess: async (...args: string[]) => {
        const cwd = await researchRoot();
        return spawn(
          process.execPath,
          ["--import", "tsx", join(cwd, "scripts/pilot-host/cli.ts"), ...args],
          { cwd, env: environment, stdio: "ignore", detached: true },
        );
      },
      /** What a login does: load every entry again, whatever state it finds. */
      async login() {
        for (const job of ["api", "worker", "authoring", "broker"] as const)
          await launchctl(
            "bootstrap",
            `gui/${process.getuid!()}`,
            at("Library/LaunchAgents", label(job) + ".plist"),
          );
      },
      /** Everything dies at once. launchd comes back with nothing loaded. */
      async powerCut() {
        if (
          !launchd ||
          launchd.exitCode !== null ||
          launchd.signalCode !== null
        )
          throw new Error("Stand-in launchd is not running");
        launchd.kill("SIGUSR2");
        await new Promise((done) => setTimeout(done, 500));
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
