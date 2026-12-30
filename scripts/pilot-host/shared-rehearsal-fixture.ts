// Synthetic only: a throwaway cluster, fake people and scripts, and small child
// processes that hold the same durable startup leases the real services hold.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, Pool } from "pg";
import type { AuthenticatedActor } from "@research-video/contracts";
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
  type PostgresCloudDatabase,
} from "@research-video/db-cloud";
import { SharedProjectCatalog } from "../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../packages/storage/src/index.ts";
import {
  AuthorityBroker,
  openAuthorityPermitDatabase,
} from "./authority-broker.ts";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
} from "./authority-journal.ts";
import { createKeyFile } from "./backup-crypto.ts";
import {
  hasPostgres,
  startDisposablePostgres,
  type DisposablePostgres,
} from "./disposable-postgres.ts";
import type { HostSettings } from "./operations.ts";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
  type SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import {
  authoringPicturesRoot,
  sharedReleaseDigests,
} from "./shared-backup-inventory.ts";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import { sharedJobs, type OwnedJob } from "./shared-maintenance-coordinator.ts";
import { readClosedInventory } from "./shared-promotion.ts";
import {
  provisionSharedCatalog,
  provisionSharedRoles,
} from "./shared-provisioning.ts";
import {
  activateSharedCatalog,
  type OpenedRelease,
  type ReleaseDigests,
  type SharedHost,
} from "./shared-release.ts";
import {
  createSharedResearchDatabase,
  verifySharedResearchStartup,
} from "./shared-research-database.ts";

/** The journal needs two devices; /dev/shm is the second one in CI. */
export const canRehearse =
  hasPostgres &&
  (() => {
    try {
      return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
    } catch {
      return false;
    }
  })();
/** Set to a Script to Timeline checkout to rehearse with the real service. */
export const authoringCheckout = process.env.VERA_AUTHORING_CHECKOUT;

export const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

export interface AuthoringSide {
  migrate(database: SharedDatabaseIdentity): Promise<void>;
  /** The product's first open of a script in an existing catalog project. */
  createScript(project: string, owner: string, picture: Pin): Promise<void>;
  openSession(project: string, user: string): Promise<string>;
  save(
    project: string,
    user: string,
    session: string,
    title: string,
  ): Promise<void>;
  /** Every saved title, oldest first. */
  history(project: string, user: string): Promise<string[]>;
  /** The name Authoring shows, read through its own restricted login (#286). */
  projectName(
    project: string,
    user: string,
  ): Promise<{ name: string; version: number }>;
  /** Only the real services have a first open; the stand-in has no scripts to make. */
  firstOpen?(project: string, user: string): Promise<{ documentId: string }>;
  pairAgent(project: string, producer: string): Promise<unknown>;
  agentWorks(credential: unknown): Promise<boolean>;
  close(): Promise<void>;
}
export type Pin = {
  researchProjectId: string;
  revisionId: string;
  ownerKind: "quote";
  ownerId: string;
  original: { sha256: string; byteCount: number };
};

/** Stand-in with the same rules as the real one: every use re-locks the
 * catalog member and compares the numbers the credential was issued under. */
function syntheticAuthoring(
  postgres: DisposablePostgres,
  database: SharedDatabaseIdentity,
): AuthoringSide {
  const pool = new Pool({
    connectionString: postgres.url(
      "vera_authoring_runtime",
      database.databaseName,
    ),
    max: 2,
  });
  pool.on("error", () => undefined);
  const guarded = async <T>(
    project: string,
    user: string,
    roles: string[],
    work: (
      query: Client["query"],
      stamp: { generation: number; admission: string },
    ) => Promise<T>,
  ) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{
        role: string;
        generation: number;
        admission: string;
      }>(
        `SELECT stored_role AS role,generation,admission_generation::text AS admission
         FROM public.lock_authoring_membership($1,$2)`,
        [project, user],
      );
      if (!rows[0] || !roles.includes(rows[0].role)) throw new Error("denied");
      // Everyone may look at an archived project and nobody may change it (#286).
      const { rows: state } = await client.query<{ state: string }>(
        "SELECT state FROM public.projects WHERE id=$1",
        [project],
      );
      if (state[0]?.state !== "active" && !roles.includes("viewer"))
        throw new Error("archived");
      const result = await work(client.query.bind(client), rows[0]);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };
  const producers = ["owner", "administrator"];
  const editors = [...producers, "editor"];
  const issue = (project: string, user: string, roles: string[]) =>
    guarded(project, user, roles, async (query, stamp) => {
      const id = randomUUID();
      await query(
        "INSERT INTO stt_authoring.credentials VALUES($1,$2,$3,$4,$5)",
        [id, project, user, stamp.generation, stamp.admission],
      );
      return id;
    });
  const use = <T>(
    id: string,
    roles: string[],
    work: (query: Client["query"], c: { project: string; user: string }) => T,
  ) =>
    (async () => {
      const { rows } = await pool.query<{
        project: string;
        user: string;
        generation: number;
        admission: string;
      }>(
        `SELECT project,person AS "user",generation,admission::text FROM stt_authoring.credentials WHERE id=$1`,
        [id],
      );
      const c = rows[0];
      if (!c) throw new Error("denied");
      return guarded(c.project, c.user, roles, async (query, stamp) => {
        if (
          stamp.generation !== c.generation ||
          stamp.admission !== c.admission
        )
          throw new Error("stale credential");
        return work(query, c);
      });
    })();
  return {
    async migrate(target) {
      const client = new Client({
        connectionString: postgres.url(
          "vera_authority_maintenance",
          target.databaseName,
        ),
      });
      await client.connect();
      try {
        await client.query(`SET ROLE vera_authoring_owner;
          CREATE TABLE IF NOT EXISTS stt_authoring.scripts(sequence bigserial PRIMARY KEY,project uuid NOT NULL,
            person uuid NOT NULL,title text NOT NULL,document_json text NOT NULL);
          CREATE TABLE IF NOT EXISTS stt_authoring.credentials(id uuid PRIMARY KEY,project uuid NOT NULL,person uuid NOT NULL,
            generation integer NOT NULL,admission bigint NOT NULL);
          GRANT USAGE ON SCHEMA stt_authoring TO vera_authoring_runtime;
          GRANT SELECT,INSERT ON stt_authoring.scripts,stt_authoring.credentials TO vera_authoring_runtime;
          GRANT USAGE ON SEQUENCE stt_authoring.scripts_sequence_seq TO vera_authoring_runtime;`);
      } finally {
        await client.end();
      }
    },
    async createScript(project, owner, picture) {
      await guarded(project, owner, producers, async (query) => {
        await query(
          "INSERT INTO stt_authoring.scripts(project,person,title,document_json) VALUES($1,$2,'First draft',$3)",
          [
            project,
            owner,
            JSON.stringify({ payload: { researchQuotePicture: picture } }),
          ],
        );
      });
    },
    openSession: (project, user) => issue(project, user, editors),
    async save(project, user, session, title) {
      await use(session, editors, async (query) => {
        await query(
          "INSERT INTO stt_authoring.scripts(project,person,title,document_json) VALUES($1,$2,$3,'{}')",
          [project, user, title],
        );
      });
    },
    history: (project, user) =>
      guarded(
        project,
        user,
        [...editors, "researcher", "viewer"],
        async (query) =>
          (
            await query<{ title: string }>(
              "SELECT title FROM stt_authoring.scripts WHERE project=$1 ORDER BY sequence",
              [project],
            )
          ).rows.map((r) => r.title),
      ),
    projectName: (project, user) =>
      guarded(
        project,
        user,
        [...editors, "researcher", "viewer"],
        async (query) =>
          (
            await query<{ name: string; version: number }>(
              "SELECT name,version FROM public.projects WHERE id=$1",
              [project],
            )
          ).rows[0]!,
      ),
    pairAgent: (project, producer) => issue(project, producer, producers),
    agentWorks: (credential) =>
      use(credential as string, producers, () => true).then(
        () => true,
        () => false,
      ),
    close: () => pool.end(),
  };
}

/** The real Script to Timeline services and migrations from a checkout. */
export async function realAuthoring(
  checkout: string,
  postgres: Pick<DisposablePostgres, "url">,
  database: SharedDatabaseIdentity,
  started: boolean,
): Promise<AuthoringSide> {
  const load = (path: string) =>
    import(pathToFileURL(join(checkout, "packages", path)).href);
  const [
    { migrateSharedAuthoring },
    { createSharedCatalogPgPool },
    { verifySharedCatalogStartup },
    { ProjectAuthorizationService },
    { ProjectDocumentService },
    {
      ProjectAgentPairingService,
      ProjectAgentAuthenticationService,
      AGENT_PROTOCOL_VERSION,
    },
    { checkedDocument },
    { extrasDocumentFor },
  ] = await Promise.all([
    load("project-service-host/src/migrate-shared.ts"),
    load("project-service-host/src/pg-pool.ts"),
    load("project-service-host/src/migrate.ts"),
    load("project-authorization/src/index.ts"),
    load("project-documents/src/index.ts"),
    load("project-builds/src/index.ts"),
    load("project-documents/src/model.ts"),
    load("project-documents/test/helpers.ts"),
  ]);
  const config = {
    deploymentMode: "shared-catalog",
    databaseUser: "vera_authoring_runtime",
    databaseUrl: postgres.url("vera_authoring_runtime", database.databaseName),
    ...database,
  };
  const pool = createSharedCatalogPgPool(config, () => undefined);
  // The service's own refusal to start on any wrong role, grant or migration.
  if (started) await verifySharedCatalogStartup(pool, config);
  const auth = new ProjectAuthorizationService(
    pool,
    undefined,
    "shared-catalog",
  );
  const documents = new ProjectDocumentService(pool, auth);
  const pairing = new ProjectAgentPairingService(pool, auth);
  const agents = new ProjectAgentAuthenticationService(pool, auth);
  const person = (user: string) =>
    auth.resolveActor({ issuer: "vera-catalog", subject: user });
  return {
    migrate: async (target) => {
      await migrateSharedAuthoring(
        postgres.url("vera_authority_maintenance", target.databaseName),
        target,
      );
    },
    async createScript(project, owner, picture) {
      await person(owner);
      const { document } = extrasDocumentFor(project);
      const checked = checkedDocument(
        { ...document, title: "First draft" },
        project,
      );
      const db = await pool.connect();
      const create = randomUUID();
      try {
        await db.query(
          "INSERT INTO stt_projects(id,title,created_by,client_create_request_id,create_request_digest) VALUES($1,'Synthetic',$2,$3,$4)",
          [project, owner, create, checked.digest],
        );
        await db.query(
          "INSERT INTO stt_document_heads(project_id,document_id,revision,document_json,content_digest,updated_by) VALUES($1,$2,0,$3,$4,$5)",
          [
            project,
            checked.document.id,
            checked.documentJson,
            checked.digest,
            owner,
          ],
        );
        await db.query(
          "INSERT INTO stt_document_revisions(project_id,revision,document_id,actor_id,client_mutation_id,request_digest,content_digest,document_json) VALUES($1,0,$2,$3,$4,$5,$5,$6)",
          [
            project,
            checked.document.id,
            owner,
            create,
            checked.digest,
            checked.documentJson,
          ],
        );
        // Any stored JSON column may keep a picture; ideas have the fewest rules.
        const ideas = JSON.stringify({
          payload: { researchQuotePicture: picture },
        });
        await db.query(
          "INSERT INTO stt_idea_revisions(project_id,revision,expected_revision,document_id,actor_id,client_mutation_id,operation,request_digest,content_digest,ideas_json) VALUES($1,1,0,$2,$3,$4,'put_ideas',$5,$5,$6)",
          [
            project,
            checked.document.id,
            owner,
            randomUUID(),
            "sha256:" + sha(ideas),
            ideas,
          ],
        );
      } finally {
        db.release?.();
      }
    },
    openSession: async (project, user) =>
      auth.openWriteSession(project, await person(user)),
    async save(project, user, session, title) {
      const principal = await person(user);
      const current = await documents.getDocument(project, principal);
      await documents.putDocument(project, principal, {
        document: { ...current.document, title },
        expectedRevision: current.revision,
        clientMutationId: randomUUID(),
        writeSessionId: session,
      });
    },
    async history(project, user) {
      const principal = await person(user);
      const { revision } = await documents.getDocument(project, principal);
      const titles: string[] = [];
      for (let n = 0; n <= revision; n++)
        titles.push(
          (await documents.getDocumentRevision(project, principal, n)).document
            .title,
        );
      return titles;
    },
    async projectName(project, user) {
      const { title, projectVersion } = await documents.getProject(
        project,
        await person(user),
      );
      return { name: title, version: projectVersion };
    },
    firstOpen: async (project, user) =>
      documents.openCatalogProject(project, await person(user)),
    async pairAgent(project, producer) {
      const offer = await pairing.createOffer(project, await person(producer), {
        agentLabel: "Synthetic Mac",
        protocolVersion: AGENT_PROTOCOL_VERSION,
      });
      return pairing.consumeOffer({
        projectId: project,
        offerToken: offer.offerToken,
        protocolVersion: AGENT_PROTOCOL_VERSION,
        capabilities: ["free_package_v1"],
      });
    },
    agentWorks: (credential) =>
      agents.heartbeat(credential).then(
        () => true,
        () => false,
      ),
    close: () => pool.close(),
  };
}

export type Running = {
  release: OpenedRelease;
  database: PostgresCloudDatabase;
  catalog: SharedProjectCatalog;
  broker: AuthorityBroker;
  authoring: AuthoringSide;
};

export async function startRehearsal() {
  const postgres = await startDisposablePostgres();
  const root = await mkdtemp(join(await realpath(tmpdir()), "vera-rehearsal-"));
  const independent = await mkdtemp("/dev/shm/vera-rehearsal-");
  const dirs = Object.fromEntries(
    await Promise.all(
      [
        "home",
        "gate",
        "journal",
        "backups",
        "objects",
        "pictures",
        "assets",
      ].map(async (name) => {
        const path =
          name === "pictures" ? authoringPicturesRoot(root) : join(root, name);
        await mkdir(path, { recursive: name === "pictures", mode: 0o700 });
        return [name, path];
      }),
    ),
  ) as Record<
    "home" | "gate" | "journal" | "backups" | "objects" | "pictures" | "assets",
    string
  >;
  const keyFile = join(root, "backup.key");
  await createKeyFile(keyFile);
  const live = "vera_catalog_live";
  const admin = new Pool({
    connectionString: postgres.url("operator", "postgres"),
    max: 2,
  });
  await admin.query(`CREATE DATABASE ${live}`);
  const pools = new Map<string, Pool>();
  const operatorPool = (name: string) => {
    let pool = pools.get(name);
    if (!pool) {
      pool = new Pool({
        connectionString: postgres.url("operator", name),
        max: 4,
      });
      pool.on("error", () => undefined);
      // A drill drops its own copy by force, which may still cut a connection
      // that is between two owners and so has nobody else listening.
      pool.on("connect", (client) => client.on("error", () => undefined));
      pools.set(name, pool);
    }
    return pool;
  };
  const connectOperatorTo = (name: string) =>
    operatorPool(name).connect() as Promise<DatabaseFenceConnection>;
  const connectMaintenanceTo = async (name: string) => {
    const client = new Client({
      connectionString: postgres.url("vera_authority_maintenance", name),
    });
    await client.connect();
    return {
      query: client.query.bind(client) as DatabaseFenceConnection["query"],
      release: () => void client.end(),
    };
  };

  // Standalone catalog first, exactly as today, then the shared provisioning.
  const standalone = createPostgresCloudDatabase({
    connectionString: postgres.url("operator", live),
  });
  await runCloudMigrations(standalone);
  await standalone.close();
  const { rows } = await operatorPool(live).query<SharedDatabaseIdentity>(
    `SELECT system_identifier::text AS "systemIdentifier",current_database()::text AS "databaseName",
       (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS "databaseOid" FROM pg_control_system()`,
  );
  const database = rows[0]!;
  const authoringFor = (target: SharedDatabaseIdentity, started = true) =>
    authoringCheckout
      ? realAuthoring(authoringCheckout, postgres, target, started)
      : Promise.resolve(syntheticAuthoring(postgres, target));
  const operator = await connectOperatorTo(live);
  let approved: ReleaseDigests;
  try {
    await provisionSharedRoles(operator);
    await provisionSharedCatalog(operator);
    const authoring = await authoringFor(database, false);
    await authoring.migrate(database);
    await authoring.close();
    approved = sharedReleaseDigests(await readClosedInventory(operator));
  } finally {
    operator.release();
  }

  const gate = new SharedAdmissionGate(dirs.gate);
  const deployment = randomUUID();
  const paths = { primary: dirs.journal, independent, deployment };
  const children: { job: OwnedJob; child: ChildProcess }[] = [];
  let running: Running | undefined;
  const settings: HostSettings = {
    home: dirs.home,
    pgUrl: postgres.url("operator", live),
    objectRoot: dirs.objects,
    destination: dirs.backups,
    keyFile,
    operatorPort: 1,
    publicPort: 2,
    metricsPort: 3,
  };

  /** Both services and the broker, each holding its real startup lease. */
  let apiUrl = "";
  const startJob = async (job: OwnedJob["job"], release: OpenedRelease) => {
    const service = job.startsWith("research") ? "research" : job;
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        job === "research-api"
          ? // The product's own request hook, serving real HTTP.
            `import Fastify from "fastify";
             import {SharedAdmissionGate} from ${JSON.stringify(new URL("./shared-admission-fence.ts", import.meta.url).href)};
             import {SharedProcessAdmission} from ${JSON.stringify(new URL("./shared-process-admission.ts", import.meta.url).href)};
             import {installSharedHttpAdmission} from ${JSON.stringify(new URL("../../apps/cloud-api/src/shared-http-admission.ts", import.meta.url).href)};
             const lifetime = await SharedProcessAdmission.start(new SharedAdmissionGate(${JSON.stringify(dirs.gate)}), ${JSON.stringify(release.identity)}, "research");
             const app = Fastify();
             installSharedHttpAdmission(app, lifetime);
             app.get("/ok", async () => ({ ok: true }));
             app.get("/slow", async () => { await new Promise((r) => setTimeout(r, 300)); return { ok: true }; });
             app.get("/fail", async () => { throw new Error("synthetic failure"); });
             const url = await app.listen({ host: "127.0.0.1", port: 0 });
             process.on("message", async (m) => { if (m === "drain") await lifetime.drain(() => app.close()); process.disconnect(); });
             process.send(url);`
          : `import {SharedAdmissionGate} from ${JSON.stringify(new URL("./shared-admission-fence.ts", import.meta.url).href)};
             const lease = await new SharedAdmissionGate(${JSON.stringify(dirs.gate)}).admit(${JSON.stringify(release.identity)}, ${JSON.stringify(service)}, "startup");
             process.on("message", async (m) => { if (m === "drain") await lease.release(); process.disconnect(); });
             process.send("ready");`,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const [ready] = (await Promise.race([
      once(child, "message"),
      once(child, "exit"),
    ])) as [unknown];
    if (typeof ready !== "string") throw new Error(job + " did not start");
    if (job === "research-api") apiUrl = ready;
    children.push({
      child,
      job: {
        job,
        service: service as OwnedJob["service"],
        pid: child.pid!,
        startedAtMs: Date.now(),
      },
    });
  };
  const start = async (release: OpenedRelease) => {
    for (const job of sharedJobs) await startJob(job, release);
    const name = release.identity.database.databaseName;
    const research = createSharedResearchDatabase(
      postgres.url("vera_catalog_runtime", name),
      release.identity.database,
      () => undefined,
    );
    await verifySharedResearchStartup(research);
    const permits = openAuthorityPermitDatabase(
      release.identity,
      postgres.url("vera_authority_journal_broker", name),
    );
    permitClosers.push(permits.close);
    const broker = new AuthorityBroker(
      release.identity,
      gate,
      new AuthorityJournal(paths),
      permits.database,
    );
    running = {
      release,
      broker,
      database: research,
      catalog: new SharedProjectCatalog(
        research,
        new LocalTranscriptObjectStore(release.objects),
        undefined,
        undefined,
        undefined,
        broker,
      ),
      authoring: await authoringFor(release.identity.database),
    };
  };
  const permitClosers: (() => Promise<void>)[] = [];
  const stopClients = async () => {
    await running?.database.close();
    await running?.authoring.close();
    for (const close of permitClosers.splice(0)) await close();
    running = undefined;
  };

  const { identity, journal } = await activateSharedCatalog({
    gate,
    authoringHome: root,
    backupDestination: settings.destination,
    retainedPicturesRoot: dirs.pictures,
    deployment,
    operation: randomUUID(),
    database,
    operatorLogin: "operator",
    connectOperator: () => connectOperatorTo(live),
    approved,
    journal: {
      async initialize(ceiling) {
        await initializeAuthorityJournal(paths, randomBytes(32), ceiling);
        return new AuthorityJournal(paths);
      },
    },
  });
  const releases = { research: "1".repeat(40), authoring: "2".repeat(40) };
  await start({
    identity,
    releases,
    objects: dirs.objects,
    pictures: dirs.pictures,
  });

  /** A new operation against whatever is running now. */
  const host = (
    override: { start?: SharedHost["start"]; operation?: string } = {},
  ): SharedHost => {
    const current = running!.release;
    const name = current.identity.database.databaseName;
    return {
      settings: { ...settings, objectRoot: current.objects },
      journal,
      operatorUrl: postgres.url("operator", name),
      retainedPicturesRoot: current.pictures,
      assetsRoot: dirs.assets,
      releases: current.releases,
      connectOperatorTo,
      connectMaintenanceTo,
      start: override.start ?? start,
      maintenance: {
        home: dirs.home,
        gate,
        identity: current.identity as AdmissionIdentity,
        operation: override.operation ?? randomUUID(),
        operatorLogin: "operator",
        connectOperator: () => connectOperatorTo(name),
        jobs: {
          inspect: (job) =>
            Promise.resolve(
              children.filter((c) => c.job.job === job).at(-1)!.job,
            ),
          async stopExact(job) {
            const { child } = children.find((c) => c.job.pid === job.pid)!;
            if (child.exitCode === null && child.signalCode === null) {
              const exited = once(child, "exit");
              child.send("drain");
              await exited;
            }
            // The in-process clients belong to the services being stopped.
            if (job.job === "broker") await stopClients();
          },
          isGone: (pid) => {
            const own = children.find((c) => c.job.pid === pid);
            return Promise.resolve(
              own
                ? own.child.exitCode !== null || own.child.signalCode !== null
                : false,
            );
          },
          assertStopped: (job) =>
            children.find((c) => c.job.pid === job.pid)!.child.exitCode ===
              null &&
            children.find((c) => c.job.pid === job.pid)!.child.signalCode ===
              null
              ? Promise.reject(new Error("still running"))
              : Promise.resolve(),
        },
      },
    };
  };

  return {
    postgres,
    admin,
    gate,
    journal,
    approved,
    dirs,
    host,
    start,
    connectOperatorTo,
    running: () => running!,
    api: (path: string, signal?: AbortSignal) =>
      fetch(apiUrl + path, signal ? { signal } : {}),
    /** Kill one service outright, as a power cut would. */
    async crash(job: OwnedJob["job"]) {
      const { child } = children.filter((c) => c.job.job === job).at(-1)!;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    },
    /** Start one service again, as launchd would. */
    startJob: (job: OwnedJob["job"]) => startJob(job, running!.release),
    async person(name: string): Promise<AuthenticatedActor> {
      const actor = {
        userId: randomUUID(),
        externalSubject: "cognito:" + name,
      };
      await running!.catalog.registerUser(actor, name);
      return actor;
    },
    async member(project: string, user: string) {
      const { rows } = await running!.database.query<{
        role: string;
        version: number;
      }>(
        "SELECT role,version FROM project_members WHERE project_id=$1 AND user_id=$2",
        [project, user],
      );
      return rows[0];
    },
    /** Invite through the product's own command; accept unless left waiting. */
    async invite(
      owner: AuthenticatedActor,
      project: string,
      who: AuthenticatedActor,
      role: "administrator" | "editor" | "researcher" | "viewer",
      accept = true,
    ) {
      const { catalog, database: db } = running!;
      const { rows: handles } = await db.query<{ handle: string }>(
        "SELECT handle FROM users WHERE id=$1",
        [who.userId],
      );
      const invitation = await catalog.createProjectInvitation(owner, project, {
        handle: handles[0]!.handle,
        role,
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      });
      if (accept)
        await catalog.decideProjectInvitation(who, invitation.id, {
          idempotencyKey: randomUUID(),
          expectedVersion: invitation.version,
          decision: "accept",
        });
      return invitation;
    },
    async keepPicture(project: string, bytes: Buffer): Promise<Pin> {
      const pin: Pin = {
        researchProjectId: project,
        revisionId: randomUUID(),
        ownerKind: "quote",
        ownerId: randomUUID(),
        original: { sha256: sha(bytes), byteCount: bytes.length },
      };
      const dir = join(running!.release.pictures, project, pin.revisionId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, pin.original.sha256), bytes, { mode: 0o600 });
      return pin;
    },
    readPicture: (pin: Pin) =>
      readFile(
        join(
          running!.release.pictures,
          pin.researchProjectId,
          pin.revisionId,
          pin.original.sha256,
        ),
      ),
    async stop() {
      await stopClients().catch(() => undefined);
      for (const { child } of children)
        if (child.exitCode === null) child.kill("SIGKILL");
      for (const pool of pools.values()) await pool.end();
      await admin.end();
      postgres.stop();
      await rm(root, { recursive: true, force: true });
      await rm(independent, { recursive: true, force: true });
    },
  };
}
