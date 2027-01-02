// #287: what `status` adds in shared mode. It only reads.
import { join } from "node:path";
import {
  launchdJob,
  ownerStillRunning,
  type JobState,
  type PilotStatus,
} from "./operations.ts";
import type { HostSettings } from "./operations.ts";
import type { SharedSettings } from "./shared-config.ts";
import { snapshotStatus, uploadedToICloud } from "./journal-snapshot.ts";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import { authoringAnswer, describeBackups } from "./shared-host.ts";
import { gateProblem, versionProblems } from "./shared-start.ts";
import {
  readOperation,
  readRecord,
  readStartRefusal,
  type SharedOnlyStatus,
} from "./shared-state.ts";
import { pathExists } from "./shared-state.ts";
import { pendingReleasePath } from "./update.ts";

export async function addSharedStatus(
  status: PilotStatus & { shared?: SharedOnlyStatus; lines?: string[] },
  { settings, shared }: { settings: HostSettings; shared: SharedSettings },
  jobState: (job: "broker" | "authoring") => Promise<JobState> = launchdJob,
): Promise<void> {
  const { home } = settings;
  const problems: string[] = [];
  const tell = (error: unknown) => {
    problems.push(error instanceof Error ? error.message : String(error));
    return undefined;
  };
  const record = await readRecord(home).catch(tell);
  const found = await readOperation(home).catch(tell);
  // A backup beside the running services changes nothing that is told here.
  const operation = found?.live ? undefined : found;
  const fence = await new SharedAdmissionGate(shared.gateRoot)
    .current()
    .catch(tell);
  const [broker, authoring] = await Promise.all([
    jobState("broker"),
    jobState("authoring"),
  ]);
  const running = operation && (await ownerStillRunning(operation.owner));
  if (operation && !running)
    problems.push(
      operation.kind === "update" &&
        !operation.committed &&
        record?.operation === operation.operation
        ? "An update is open but not finished, and saving is closed. Run `update --recover`, or `update --undo`."
        : `A shared ${operation.kind} stopped part-way. Run \`npm run pilot -- shared-recover\`.`,
    );
  if (!record) problems.push("The shared catalog has never been opened here.");
  else {
    if (!operation) {
      const gate = await gateProblem(shared, record);
      if (gate) problems.push(`Both services cannot work: ${gate}`);
    }
    problems.push(...(await versionProblems(record)));
    if (
      !operation &&
      (await pathExists(pendingReleasePath(record.roots.research)))
    )
      problems.push(
        "The running release was never committed; saving is closed.",
      );
  }
  const { authoring: answer, problemReportsConfigured } = status.api.running
    ? await authoringAnswer({ settings })
    : { authoring: "unknown" };
  if (status.access.intent.api && !running) {
    for (const [job, name, state] of [
      ["broker", "The journal broker", broker],
      ["authoring", "Authoring", authoring],
    ] as const) {
      const refusal = await readStartRefusal(home, job).catch(tell);
      if (!state.running || refusal)
        problems.push(
          `${name} is not running${refusal ? `: ${refusal.problems.join("; ")}` : ""}`,
        );
    }
    for (const job of ["api", "worker"] as const) {
      const refusal = await readStartRefusal(home, job).catch(tell);
      if (refusal)
        problems.push(
          `Research's ${job} did not start: ${refusal.problems.join("; ")}`,
        );
    }
    if (status.api.running && answer === "refused")
      problems.push(
        "The program on Authoring's port does not hold Research's secret. After replacing front-door.secret, stop and start both.",
      );
    else if (
      status.api.running &&
      answer === "unreachable" &&
      authoring.running
    )
      problems.push("Research cannot reach Authoring's port.");
  }
  const snapshot =
    record && !operation && shared.journalSnapshot
      ? await snapshotStatus(
          shared.journalSnapshot,
          shared.journalSecond,
          record.identity.deployment,
        ).catch(tell)
      : undefined;
  problems.push(...(snapshot?.problems ?? []));
  const backups = await describeBackups(home).catch(tell);
  const recentBackups = backups?.slice(0, 5) ?? [];
  const backupUploads =
    shared.journalSnapshot && recentBackups.length
      ? await uploadedToICloud(
          recentBackups.map(({ operation }) =>
            join(settings.destination, `vera-shared-${operation}.verabk`),
          ),
        )
      : undefined;
  // First: these explain most of what the ordinary checks then report.
  status.problems.unshift(...problems);
  status.shared = {
    gate: fence?.mode ?? "never opened",
    operation: operation
      ? { kind: operation.kind, running: Boolean(running) }
      : null,
    releases: record?.releases ?? null,
    database: record?.identity.database.databaseName ?? null,
    jobs: { broker, authoring },
    authoringAnswers: answer,
    problemReportsConfigured: problemReportsConfigured ?? null,
    backups: (backups ?? []).map(({ operation: id, at, kind }) => ({
      operation: id,
      at,
      kind,
    })),
  };
  const yes = (value: boolean) => (value ? "yes" : "NO");
  status.lines = [
    `Shared catalog: ${fence?.mode ?? "never opened"}${operation ? ` (${operation.kind} ${running ? "running" : "unfinished"})` : ""}`,
    `Journal broker running: ${yes(broker.running)}; Authoring running: ${yes(authoring.running)}, answers Research: ${answer}`,
    problemReportsConfigured === true
      ? "Report a problem: set up"
      : problemReportsConfigured === false
        ? "Report a problem: needs setup. Save the GitHub token as intake.token in the secrets folder with owner-only permissions, then stop and start."
        : "Report a problem: setup unknown. Check that Authoring is running and up to date.",
    `Releases open together: Research ${record?.releases.research ?? "none"}, Authoring ${record?.releases.authoring ?? "none"}`,
    ...(snapshot ? [snapshot.line] : []),
    "Backups of both that can be restored (newest first):",
    ...(recentBackups.length
      ? recentBackups.map((b, index) => {
          const line = `  ${b.operation}  ${b.at}  ${b.kind}`;
          if (!backupUploads) return line;
          const uploaded = backupUploads[index];
          const state =
            uploaded === undefined
              ? "upload unknown"
              : uploaded
                ? "uploaded"
                : "WAITING to upload";
          return `${line}  ${state}`;
        })
      : ["  none yet"]),
  ];
}
