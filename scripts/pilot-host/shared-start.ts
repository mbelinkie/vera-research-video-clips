// #287: everything a shared process needs is checked here before it is started
// and before it takes a lease. Each refusal names the piece that is missing.
import { constants } from "node:fs";
import { access, lstat, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AuthorityBroker,
  openAuthorityPermitDatabase,
} from "./authority-broker.ts";
import { listenSharedAuthorityBroker } from "./authority-broker-ipc.ts";
import { AuthorityJournal, type JournalPaths } from "./authority-journal.ts";
import { ownerStillRunning, type GateOwner } from "./operations.ts";
import { readState, writeState } from "./files.ts";
import { secretForms } from "./log-redaction.ts";
import {
  hostContract,
  intakeTokenFile,
  readSharedSecret,
  sharedDatabaseUrl,
  SharedRefusal,
  type SharedSecret,
  type SharedSettings,
} from "./shared-config.ts";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import {
  createSharedResearchDatabase,
  verifySharedResearchStartup,
} from "./shared-research-database.ts";
import type { SharedResearchInfrastructure } from "./shared-research-runtime.ts";
import {
  noteStart,
  readOperation,
  readRecord,
  sameOpening,
  thisProcess,
  type SharedRecord,
  type SharedStart,
} from "./shared-state.ts";
import { pendingReleasePath, readReleaseCommit } from "./update.ts";

const jobSecrets = {
  api: ["research.password", "front-door.secret"],
  worker: ["research.password"],
  authoring: ["authoring.password", "front-door.secret"],
  broker: ["broker.password"],
} as const;

/** What a service reads from its private files, for removing from its log. */
export async function fileSecrets(
  settings: Pick<SharedSettings, "secretsDir">,
  job: keyof typeof jobSecrets,
): Promise<string[]> {
  const names: SharedSecret[] = [...jobSecrets[job]];
  if (job === "authoring" && (await intakeTokenFile(settings)))
    names.push("intake.token");
  const values = await Promise.all(
    names.map((name) => readSharedSecret(settings, name)),
  );
  return values.flatMap(secretForms);
}

export const infrastructureOf = (
  settings: SharedSettings,
  record: SharedRecord,
): SharedResearchInfrastructure => ({
  admissionRoot: settings.gateRoot,
  identity: record.identity,
  brokerSocket: settings.brokerSocket,
});

/** True only if something accepts connections on the socket. */
export function socketAnswers(target: string | number): Promise<boolean> {
  return new Promise((done) => {
    const socket =
      typeof target === "string"
        ? connect(target)
        : connect(target, "127.0.0.1");
    const finish = (value: boolean) => {
      socket.destroy();
      done(value);
    };
    socket.setTimeout(1_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function gateProblem(
  settings: SharedSettings,
  record: SharedRecord,
): Promise<string | undefined> {
  const fence = await new SharedAdmissionGate(settings.gateRoot)
    .current()
    .catch(() => null);
  if (fence === null) return "the shared gate cannot be read";
  if (!fence) return "the shared catalog has never been opened";
  const operation = await readOperation(settings.home).catch(() => undefined);
  if (fence.mode === "closed")
    return operation &&
      !operation.live &&
      (await ownerStillRunning(operation.owner))
      ? `the shared catalog is closed for a ${operation.kind} that is running`
      : "the shared catalog is closed and nothing is working on it; run `npm run pilot -- shared-recover`";
  if (!sameOpening(fence, record.identity))
    return "the gate is open for another database than the host's record; run `npm run pilot -- shared-recover`";
  return undefined;
}

/** Both releases are the pair that was opened together, by their own files. */
export async function versionProblems(
  record: Pick<SharedRecord, "releases" | "roots">,
  repoRoot: string = record.roots.research,
): Promise<string[]> {
  const problems: string[] = [];
  if (repoRoot !== record.roots.research)
    problems.push(
      `versions do not match: this is ${repoRoot}, but Research ${record.releases.research.slice(0, 12)} was opened; run \`npm run pilot -- install\``,
    );
  for (const [name, root, expected] of [
    ["Research", record.roots.research, record.releases.research],
    ["Authoring", record.roots.authoring, record.releases.authoring],
  ] as const) {
    const commit = await readReleaseCommit(root);
    if (!commit)
      problems.push(`the ${name} release folder is missing or incomplete`);
    else if (commit !== expected)
      problems.push(
        `versions do not match: the ${name} folder holds ${commit.slice(0, 12)}, but ${expected.slice(0, 12)} was opened`,
      );
  }
  const [research, authoring] = await Promise.all([
    hostContract(record.roots.research, "research"),
    hostContract(record.roots.authoring, "authoring"),
  ]);
  if (research === undefined || research !== authoring)
    problems.push(
      `versions do not match: Research needs host contract ${research ?? "unknown"}, Authoring has ${authoring ?? "none"}`,
    );
  return problems;
}

/**
 * Check everything one process needs, and wait a little for what another
 * process brings. launchd starts all of them at once after a login.
 */
export async function prepareStart(
  settings: SharedSettings,
  job: SharedStart,
  repoRoot: string,
  options: { waitMs?: number } = {},
): Promise<SharedRecord> {
  const problems: string[] = [];
  const add = (error: unknown) =>
    problems.push(
      ...(error instanceof SharedRefusal
        ? error.problems
        : [error instanceof Error ? error.message : "unknown failure"]),
    );
  const refuse = async () => {
    await noteStart(settings.home, job, problems).catch(() => undefined);
    return new SharedRefusal(
      problems,
      `Shared VERA did not start its ${job} process:`,
    );
  };
  for (const name of jobSecrets[job])
    await readSharedSecret(settings, name).catch(add);
  if (job === "authoring") await intakeTokenFile(settings).catch(add);
  const record = await readRecord(settings.home).catch(add);
  if (!record || typeof record !== "object") {
    if (!problems.length)
      problems.push(
        "the shared catalog has never been opened on this Mac (no release record)",
      );
    throw await refuse();
  }
  const closed = await gateProblem(settings, record);
  if (closed) problems.push(closed);
  problems.push(...(await versionProblems(record, repoRoot)));
  if (problems.length) throw await refuse();

  // Authoring checks its own login, migrations and port the same way.
  if (job === "api" || job === "worker") {
    const database = createSharedResearchDatabase(
      await sharedDatabaseUrl(
        settings,
        "research",
        record.identity.database.databaseName,
      ),
      record.identity.database,
      () => undefined,
    );
    try {
      const reached = await database.query("SELECT 1").then(
        () => true,
        () => false,
      );
      if (!reached)
        problems.push(
          "PostgreSQL did not accept the Research login: check that it runs, and research.password",
        );
      else
        await verifySharedResearchStartup(database).catch(() =>
          problems.push(
            "the database's migrations or privileges are not the ones this Research release needs",
          ),
        );
    } finally {
      await database.close();
    }
    const until = Date.now() + (options.waitMs ?? 60_000);
    while (!problems.length && !(await socketAnswers(settings.brokerSocket))) {
      if (Date.now() >= until)
        problems.push("the journal broker is not running");
      else await sleep(250);
    }
  }
  if (problems.length) throw await refuse();
  await noteStart(settings.home, job, []);
  return record;
}

/** Everything Authoring is told. No value here is a secret, or leads to one that
 * this user could not already read. */
export async function authoringCommand(
  settings: SharedSettings,
  record: SharedRecord,
  contract: number,
) {
  const root = record.roots.authoring;
  const script = join(
    root,
    "packages/project-service-host/src/serve-shared.ts",
  );
  await access(script, constants.R_OK);
  const intake = await intakeTokenFile(settings);
  const research = settings.authoringResearch;
  return {
    cwd: root,
    args: ["--import", "tsx", script],
    env: {
      VERA_STT_MODE: "shared-catalog",
      VERA_STT_SHARED_HOST: "127.0.0.1",
      VERA_STT_SHARED_PORT: String(settings.authoringPort),
      VERA_STT_SOURCE_SHA: record.releases.authoring,
      VERA_SHARED_PICTURES_ROOT: record.pictures,
      VERA_STT_SHARED_CONTRACT: String(contract),
      VERA_STT_SHARED_DATABASE_PORT: String(settings.pgPort),
      VERA_STT_SHARED_PASSWORD_FILE: join(
        settings.secretsDir,
        "authoring.password",
      ),
      VERA_STT_SHARED_FRONT_DOOR_SECRET_FILE: join(
        settings.secretsDir,
        "front-door.secret",
      ),
      ...(intake && { VERA_STT_SHARED_INTAKE_TOKEN_FILE: intake }),
      VERA_STT_SHARED_COUNTDOWN_ROOT: settings.countdownRoot,
      VERA_STT_SHARED_ADMISSION_ROOT: settings.gateRoot,
      VERA_STT_SHARED_IDENTITY: JSON.stringify(record.identity),
      VERA_STT_SHARED_PENDING_FILE: pendingReleasePath(record.roots.research),
      // Off by default. Authoring proves who is asking, and holds no credential.
      ...(research && {
        VERA_STT_SHARED_RESEARCH_ORIGIN: `http://127.0.0.1:${research.port}`,
        VERA_STT_SHARED_RESEARCH_MEDIA_ROOT: research.mediaRoot,
        VERA_STT_SHARED_RESEARCH_PYTHON: research.python,
        VERA_STT_SHARED_RESEARCH_EXPORT_ROOT: research.exportRoot,
        ...(research.preparedRoot && {
          VERA_STT_SHARED_RESEARCH_PREPARED_ROOT: research.preparedRoot,
        }),
      }),
    },
  };
}

const brokerOwner = (home: string) =>
  join(home, "state", "shared-broker-owner.json");

/** A crash leaves the socket's file behind. Remove it only if the broker that
 * recorded itself is gone and nothing answers there. */
async function clearLeftoverSocket(settings: SharedSettings) {
  const info = await lstat(settings.brokerSocket).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!info) return;
  const owner = await readState<GateOwner>(brokerOwner(settings.home));
  if (
    !info.isSocket() ||
    info.uid !== process.getuid?.() ||
    !owner ||
    (await ownerStillRunning(owner)) ||
    (await socketAnswers(settings.brokerSocket))
  )
    throw new SharedRefusal([
      "the broker's socket is in use, or was not left by an earlier broker",
    ]);
  await rm(settings.brokerSocket);
}

export const journalPathsOf = (
  settings: SharedSettings,
  deployment: string,
): JournalPaths => ({
  primary: settings.journalPrimary,
  independent: settings.journalSecond,
  deployment,
  ...(settings.journalSnapshot && { snapshot: settings.journalSnapshot }),
});
export const journalOf = (settings: SharedSettings, deployment: string) =>
  new AuthorityJournal(journalPathsOf(settings, deployment));

/** The journal broker, in this very process. Returns how to stop it. */
export async function startBroker(
  settings: SharedSettings,
  record: SharedRecord,
): Promise<() => Promise<void>> {
  const refuseWith = (problem: string) => async (error: unknown) => {
    await noteStart(settings.home, "broker", [problem]).catch(() => undefined);
    throw error instanceof SharedRefusal
      ? error
      : new SharedRefusal([problem], "The journal broker did not start:");
  };
  await clearLeftoverSocket(settings).catch(
    refuseWith("the broker's socket could not be prepared"),
  );
  const journal = journalOf(settings, record.identity.deployment);
  await journal
    .verify()
    .catch(
      refuseWith(
        "the authority journal is missing, locked, or its two copies differ",
      ),
    );
  const permits = openAuthorityPermitDatabase(
    record.identity,
    await sharedDatabaseUrl(
      settings,
      "broker",
      record.identity.database.databaseName,
    ),
  );
  const gate = new SharedAdmissionGate(settings.gateRoot);
  await permits.verify().catch(async (error: unknown) => {
    await permits.close();
    return refuseWith(
      "PostgreSQL did not accept the broker login: check that it runs, and broker.password",
    )(error);
  });
  await writeState(brokerOwner(settings.home), thisProcess());
  const stopSnapshots = await journal.startSnapshots();
  const listener = await listenSharedAuthorityBroker(
    settings.brokerSocket,
    record.identity,
    gate,
    new AuthorityBroker(record.identity, gate, journal, permits.database),
    permits.close,
  ).catch((error: unknown) => {
    stopSnapshots();
    throw error;
  });
  await noteStart(settings.home, "broker", []);
  return async () => {
    stopSnapshots();
    await listener.close();
  };
}
