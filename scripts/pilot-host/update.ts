import { execFile } from "node:child_process";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { assertPilotUpdateTarget } from "../pilot-data.ts";
import {
  ensurePrivateDir,
  readState,
  syncDirectory,
  writeAtomicFile,
  writeState,
} from "./files.ts";
import {
  labelFor,
  PILOT_JOBS,
  renderPlist,
  type LaunchdSettings,
  type PilotJob,
} from "./launchd.ts";
import {
  clearStaleBackupGate,
  restoreUpdateBackup,
  runBackup,
  type HostSettings,
} from "./operations.ts";

const run = promisify(execFile);
const releaseManifest = ".pilot-release.json";
const pendingMarker = ".pilot-pending";
const commitPattern = /^[0-9a-f]{40}$/u;

export type PilotRelease = { root: string; commit: string };
type PreviousJob = { plist: string | null; loaded: boolean };
type UpdateJournal = {
  release: PilotRelease;
  previous: Record<PilotJob, PreviousJob>;
  candidateApiPlist: string;
  catalog: string;
  backup?: string;
  committed?: boolean;
};
type Launchd = {
  loaded: (job: PilotJob) => Promise<boolean>;
  load: (job: PilotJob) => Promise<void>;
  unload: (job: PilotJob) => Promise<void>;
};
type UpdateOptions = {
  settings: HostSettings;
  launchd: Launchd;
  plistDir: string;
  waitForApi: (commit?: string) => Promise<void>;
  log: (line: string) => void;
};

export const pendingReleasePath = (root: string) => join(root, pendingMarker);
export const pilotUpdateJournalPath = (home: string) =>
  join(home, "state", "update.json");
const activeReleasePath = (home: string) => join(home, "state", "release.json");
const releasesPath = (home: string) => join(home, "releases");
const plistPath = (dir: string, job: PilotJob) =>
  join(dir, `${labelFor(job)}.plist`);

export async function assertNoPendingUpdate(home: string) {
  if (await exists(pilotUpdateJournalPath(home)))
    throw new Error(
      "A pilot update is in progress or needs recovery. Check `npm run pilot -- status`.",
    );
}

export async function readReleaseCommit(
  root: string,
): Promise<string | undefined> {
  const manifest = await readState<{ commit: string }>(
    join(root, releaseManifest),
  );
  return manifest && commitPattern.test(manifest.commit)
    ? manifest.commit
    : undefined;
}

export async function activeRelease(
  home: string,
): Promise<PilotRelease | undefined> {
  const path = activeReleasePath(home);
  const release = await readState<PilotRelease>(path);
  if (release) await assertRelease(home, release);
  else if (await exists(path))
    throw new Error("Invalid active pilot release record");
  return release;
}

async function assertRelease(home: string, release: PilotRelease) {
  if (
    dirname(release.root) !== releasesPath(home) ||
    (await realpath(release.root)) !== release.root ||
    (await readReleaseCommit(release.root)) !== release.commit
  )
    throw new Error("Invalid staged pilot release");
}

/** Build a recorded main revision without running install scripts or touching a worktree. */
export async function stagePilotRelease(
  repo: string,
  home: string,
  nodePath: string,
): Promise<PilotRelease> {
  const releases = releasesPath(home);
  const git = ["-C", repo];
  const commonDir = (
    await run("git", [
      ...git,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])
  ).stdout.trim();
  const checkout = dirname(await realpath(commonDir));
  const canonicalHome = await realpath(home);
  if (
    canonicalHome !== home ||
    canonicalHome === checkout ||
    canonicalHome.startsWith(`${checkout}${sep}`) ||
    canonicalHome.split(sep).includes(".worktrees")
  )
    throw new Error(
      "PILOT_HOME must be a canonical directory outside the repository and its worktrees",
    );
  await ensurePrivateDir(releases);
  await run("git", [...git, "fetch", "--no-tags", "origin", "refs/heads/main"]);
  const commit = (
    await run("git", [...git, "rev-parse", "--verify", "FETCH_HEAD^{commit}"])
  ).stdout.trim();
  if (!commitPattern.test(commit))
    throw new Error("Could not resolve the fetched main revision");
  const root = await mkdtemp(join(releases, `${commit.slice(0, 12)}-`));
  const archive = `${root}.tar`;
  try {
    await run("git", [...git, "archive", "--output", archive, commit]);
    await run("/usr/bin/tar", ["-xf", archive, "-C", root]);
    const env = {
      PATH: `${dirname(nodePath)}:${process.env.PATH ?? ""}`,
      HOME: homedir(),
    };
    for (const [step, args] of [
      [
        "dependency installation",
        ["ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
      ],
      ["website build", ["run", "build:web"]],
    ] as const) {
      await run("npm", [...args], {
        cwd: root,
        env,
        timeout: 10 * 60_000,
        maxBuffer: 4 * 1024 * 1024,
      }).catch(() => {
        throw new Error(`Pilot release ${step} failed for ${commit}`);
      });
    }
    await access(join(root, "dist/web/index.html"));
    await writeState(join(root, releaseManifest), { commit });
    await writeAtomicFile(pendingReleasePath(root), "", 0o600);
    return { root, commit };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(archive, { force: true });
  }
}

async function previousJobs(options: UpdateOptions) {
  const jobs = await Promise.all(
    PILOT_JOBS.map(async (job) => {
      const loaded = await options.launchd.loaded(job);
      const plist = await readPlist(options.plistDir, job);
      if (loaded && plist === null)
        throw new Error(`Cannot save the loaded ${labelFor(job)} plist`);
      return [job, { loaded, plist }] as const;
    }),
  );
  return Object.fromEntries(jobs) as Record<PilotJob, PreviousJob>;
}

function readPlist(dir: string, job: PilotJob) {
  return readFile(plistPath(dir, job), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    },
  );
}

async function quiesce(launchd: Launchd) {
  for (const job of ["tunnel", "backup", "drill", "api"] as const)
    await launchd.unload(job);
}

async function startCandidate(options: UpdateOptions, journal: UpdateJournal) {
  const { launchd } = options;
  await launchd.load("api");
  await options.waitForApi(journal.release.commit);
  await launchd.load("backup");
  await launchd.load("drill");
  if (journal.previous.tunnel.loaded) await launchd.load("tunnel");
  else if (await launchd.loaded("tunnel")) await launchd.unload("tunnel");
}

async function finishUpdate(options: UpdateOptions, release: PilotRelease) {
  await rm(pendingReleasePath(release.root), { force: true });
  await syncDirectory(release.root);
  await writeState(activeReleasePath(options.settings.home), release);
  const path = pilotUpdateJournalPath(options.settings.home);
  await unlink(path);
  await syncDirectory(dirname(path));
  options.log(`Research is running release ${release.commit}.`);
}

function catalogIdentity(settings: HostSettings) {
  const url = new URL(settings.pgUrl);
  return JSON.stringify([
    url.host,
    url.pathname,
    settings.objectRoot,
    settings.destination,
  ]);
}

async function rollback(options: UpdateOptions, journal: UpdateJournal) {
  const { settings, launchd } = options;
  if (journal.catalog !== catalogIdentity(settings))
    throw new Error(
      "Reinstate the pilot database, object root and backup destination used for the update before recovering",
    );
  const journalPath = pilotUpdateJournalPath(settings.home);
  await quiesce(launchd);
  if (journal.backup) {
    const installedApi = await readPlist(options.plistDir, "api");
    if (installedApi === journal.candidateApiPlist)
      await restoreUpdateBackup(settings, journal.backup);
    else if (installedApi !== journal.previous.api.plist)
      throw new Error(
        "The API LaunchAgent changed during the update. Restore its update-time plist before recovering.",
      );
    // Once the old API resumes, a repeated recovery must preserve new saves.
    delete journal.backup;
    await writeState(journalPath, journal);
  }
  for (const job of PILOT_JOBS) {
    const path = plistPath(options.plistDir, job);
    const { plist } = journal.previous[job];
    if (plist === null) await rm(path, { force: true });
    else await writeAtomicFile(path, plist, 0o644);
  }
  if (journal.previous.api.loaded) {
    await launchd.load("api");
    await options.waitForApi();
  }
  for (const job of ["backup", "drill", "tunnel"] as const)
    if (journal.previous[job].loaded) await launchd.load(job);
  await unlink(journalPath);
  await syncDirectory(dirname(journalPath));
  await rm(journal.release.root, { recursive: true, force: true });
  options.log("The previous pilot release and LaunchAgents were restored.");
}

async function withUpdateLock<T>(home: string, work: () => Promise<T>) {
  await ensurePrivateDir(join(home, "state"));
  const lock = join(home, "state", "update.lock");
  await mkdir(lock, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST")
      throw new Error(
        "A pilot update is already running or was interrupted. See the update recovery runbook.",
      );
    throw error;
  });
  try {
    return await work();
  } finally {
    await rmdir(lock);
  }
}

export async function updatePilot(
  options: UpdateOptions,
  plistSettings: Omit<LaunchdSettings, "repoRoot">,
  stage: () => Promise<PilotRelease>,
) {
  const { settings, launchd } = options;
  return withUpdateLock(settings.home, async () => {
    const journalPath = pilotUpdateJournalPath(settings.home);
    if (await exists(journalPath))
      throw new Error(
        "Recover the interrupted update with `npm run pilot -- update --recover` first",
      );
    for (const tool of ["pg_dump", "pg_restore", "psql"]) {
      await run(tool, ["--version"]).catch(() => {
        throw new Error(
          `${tool} is required for update. Set PILOT_PG_BIN to your PostgreSQL client tools.`,
        );
      });
    }
    options.log(
      "Building the fetched main revision before restarting the pilot.",
    );
    const release = await stage();
    await assertRelease(settings.home, release);
    const previous = await previousJobs(options);
    const plists = Object.fromEntries(
      PILOT_JOBS.map((job) => [
        job,
        renderPlist(job, {
          ...plistSettings,
          repoRoot: release.root,
        }),
      ]),
    );
    const journal: UpdateJournal = {
      release,
      previous,
      candidateApiPlist: plists.api!,
      catalog: catalogIdentity(settings),
    };
    await writeState(journalPath, journal);
    try {
      await quiesce(launchd);
      await clearStaleBackupGate(settings, async (line) => options.log(line), {
        waitMs: 0,
      });
      await assertPilotUpdateTarget(settings.pgUrl);
      const backup = await runBackup(settings, new Date(), {
        offline: true,
        retry: false,
      });
      journal.backup = backup.name;
      await writeState(journalPath, journal);
      options.log(
        `Verified pre-update backup ${backup.name}. Starting release ${release.commit} to apply migrations.`,
      );
      // Install the API plist last. Only this file can start migrations after
      // login, so rollback can distinguish a crash before or after that point.
      for (const job of ["tunnel", "backup", "drill", "api"] as const)
        await writeAtomicFile(
          plistPath(options.plistDir, job),
          plists[job]!,
          0o644,
        );
      await startCandidate(options, journal);
      // Record the commit before opening the candidate to saves. A retry
      // after this point may finish promotion but cannot restore old data.
      journal.committed = true;
      await writeState(journalPath, journal);
    } catch (error) {
      try {
        await rollback(options, journal);
      } catch (rollbackError) {
        throw new Error(
          `Pilot update failed (${message(error)}). Recovery incomplete (${message(rollbackError)}). Run \`npm run pilot -- update --recover\` after resolving the problem.`,
        );
      }
      throw new Error(`Pilot update rolled back: ${message(error)}`);
    }
    await finishUpdate(options, release);
  });
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function exists(path: string) {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

export async function recoverPilotUpdate(options: UpdateOptions) {
  return withUpdateLock(options.settings.home, async () => {
    const journal = await readState<UpdateJournal>(
      pilotUpdateJournalPath(options.settings.home),
    );
    if (!journal)
      throw new Error("No recoverable pilot update journal was found");
    await assertRelease(options.settings.home, journal.release);
    if (journal.committed) {
      await startCandidate(options, journal);
      await finishUpdate(options, journal.release);
    } else await rollback(options, journal);
  });
}

export async function waitForPilotRelease(
  s: HostSettings,
  commit?: string,
  timeoutMs = 60_000,
) {
  const origin = `http://127.0.0.1:${s.operatorPort}`;
  const response = async (path: string) => {
    const result = await fetch(origin + path, {
      signal: AbortSignal.timeout(2_000),
      redirect: "error",
    });
    if (!result.ok) throw new Error(`Pilot operator HTTP ${result.status}`);
    return result.json();
  };
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const health = await response("/health");
      const diagnostics = await response("/__operator/diagnostics");
      if (
        health.status === "ok" &&
        health.service === "cloud-api-operator" &&
        diagnostics.publicPort === s.publicPort &&
        diagnostics.publicOrigin === s.publicOrigin &&
        (!commit || diagnostics.release === commit)
      )
        return;
    } catch {
      // launchd may still be starting the process or applying migrations.
    }
    if (Date.now() < deadline) await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(
    `Pilot API${commit ? ` release ${commit}` : ""} did not pass its loopback health check`,
  );
}

export async function stablePilotNode(repo: string) {
  const node = await realpath(
    process.env.npm_node_execpath ?? process.execPath,
  );
  const relativeToRepo = relative(repo, node);
  if (
    !relativeToRepo.startsWith(`..${sep}`) ||
    node.split(sep).includes(".worktrees")
  )
    throw new Error(
      "Run pilot update with Node installed outside the repository and its worktrees",
    );
  return node;
}
