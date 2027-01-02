// #287: what shared mode needs from the host. Places come from `shared.env`,
// secrets from one private folder, and which database is open from the record.
// Off unless PILOT_SHARED_CATALOG is exactly "on". See docs/design/287-front-door.md.
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readPrivateEnvFile } from "./files.ts";
import { isInICloudDrive, type SnapshotTarget } from "./journal-snapshot.ts";
import {
  verifySnapshotRehearsal,
  type SnapshotRehearsal,
} from "./testing/mac-check-snapshot-root.ts";
import {
  AUTHORING_RESEARCH_NAMES,
  authoringResearchSettings,
  type AuthoringResearchSettings,
} from "./shared-authoring-research.ts";

export type SharedLogin = "research" | "authoring" | "broker" | "maintenance";
export type SharedSecret =
  `${SharedLogin | "operator"}.password` | "front-door.secret" | "intake.token";
export type SharedSettings = Readonly<{
  home: string;
  pgPort: number;
  operatorLogin: string;
  secretsDir: string;
  journalPrimary: string;
  journalSecond: string;
  /** #1238: set when both journal folders may share a disk. */
  journalSnapshot?: SnapshotTarget;
  assetsRoot: string;
  countdownRoot: string;
  authoringPort: number;
  authoringRepo: string;
  gateRoot: string;
  brokerSocket: string;
  /** script-to-timeline #2055: absent unless AUTHORING_RESEARCH_PORT is set. */
  authoringResearch?: AuthoringResearchSettings;
}>;

/** Every missing or unsafe piece at once. Names files and settings, never values. */
export class SharedRefusal extends Error {
  override readonly name = "SharedRefusal";
  constructor(
    readonly problems: readonly string[],
    title = "Shared VERA did not start:",
  ) {
    super([title, ...problems.map((p) => "  - " + p)].join("\n"));
  }
}

export const sharedFolder = (home: string) => join(home, "shared");
export const gateRootOf = (home: string) => join(sharedFolder(home), "gate");
const loginRole: Record<SharedLogin, string> = {
  research: "vera_catalog_runtime",
  authoring: "vera_authoring_runtime",
  broker: "vera_authority_journal_broker",
  maintenance: "vera_authority_maintenance",
};

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
/** The gate's own file is the evidence, whatever the settings now say. */
export const wasEverShared = (home: string) =>
  exists(join(gateRootOf(home), "fence.json"));

/** The one switch. Off again is refused once a shared catalog was opened, so
 * Research can never quietly go back to the database that was left behind. */
export async function sharedModeIsOn(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const value = env.PILOT_SHARED_CATALOG;
  if (value !== undefined && value !== "on" && value !== "off")
    throw new Error("PILOT_SHARED_CATALOG must be exactly on or off");
  if (value === "on") return true;
  if (await wasEverShared(home))
    throw new Error(
      "This Mac has opened the shared catalog. Set PILOT_SHARED_CATALOG=on again; without it Research would start on the old database.",
    );
  return false;
}

const inside = (parent: string, child: string) => {
  const diff = relative(parent, child);
  return (
    diff === "" ||
    (diff !== ".." && !diff.startsWith(".." + sep) && !isAbsolute(diff))
  );
};
/** macOS allows 103 bytes for the path of a socket. */
const SOCKET_BYTES = 103;
const NAMES = [
  "SHARED_PG_PORT",
  "SHARED_OPERATOR_LOGIN",
  "SHARED_SECRETS_DIR",
  "SHARED_JOURNAL_PRIMARY",
  "SHARED_JOURNAL_SECOND",
  "SHARED_ASSETS_ROOT",
  "SHARED_COUNTDOWN_ROOT",
  "SHARED_AUTHORING_PORT",
  "SHARED_AUTHORING_REPO",
] as const;

const SAME_DISK = "SHARED_JOURNAL_SAME_DISK";
/** Folders that macOS may sync. The live journal must never be in one. */
const SYNCED = [
  "Library/Mobile Documents",
  "Library/CloudStorage",
  "Desktop",
  "Documents",
];

async function privateFolderProblem(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return "is not a folder";
    if ((await realpath(path)) !== path) return "is reached through a link";
    if (info.uid !== process.getuid?.()) return "belongs to someone else";
    if ((info.mode & 0o777) !== 0o700)
      return "is open to other people on this Mac (chmod 700)";
    return undefined;
  } catch {
    return "is missing";
  }
}

export async function readSharedSettings(
  home: string,
  pilotEnv: Readonly<Record<string, string | undefined>>,
  {
    closingAccess = false,
    rehearsal,
  }: { closingAccess?: boolean; rehearsal?: SnapshotRehearsal } = {},
): Promise<SharedSettings> {
  const file = join(home, "shared.env");
  let env: Record<string, string>;
  try {
    env = await readPrivateEnvFile(file);
  } catch (error) {
    throw new SharedRefusal([
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "shared.env is missing beside pilot.env"
        : "shared.env must be a private KEY=VALUE file you own (chmod 600)",
    ]);
  }
  const problems: string[] = [];
  for (const name of NAMES)
    if (!env[name]) problems.push(`${name} is missing in shared.env`);
  for (const name of Object.keys(env))
    if (
      name !== SAME_DISK &&
      !([...NAMES, ...AUTHORING_RESEARCH_NAMES] as readonly string[]).includes(
        name,
      )
    )
      problems.push(`${name} does not belong in shared.env`);
  for (const name of ["AUTHORING_PORT", "AUTHORING_FRONT_DOOR_SECRET_FILE"])
    if (pilotEnv[name] !== undefined)
      problems.push(`remove ${name} from pilot.env; shared.env decides it`);
  const folder = (name: (typeof NAMES)[number]) => {
    const value = env[name] ?? "";
    if (value && (!isAbsolute(value) || resolve(value) !== value))
      problems.push(`${name} must be a plain absolute path`);
    return value;
  };
  const port = (name: string, value: string | undefined) => {
    if (!value) return 0;
    const number = Number(value);
    if (!/^[1-9]\d{3,4}$/u.test(value) || number < 1024 || number > 65_535)
      problems.push(`${name} must be a port from 1024 to 65535`);
    return number;
  };
  const sameDisk = env[SAME_DISK] ?? "off";
  if (sameDisk !== "on" && sameDisk !== "off")
    problems.push(`${SAME_DISK} must be exactly on or off`);
  const copyTo = pilotEnv.PILOT_BACKUP_DESTINATION;
  const keyFile = pilotEnv.PILOT_BACKUP_KEY_FILE;
  if (sameDisk === "on" && !(copyTo && keyFile))
    problems.push(
      `${SAME_DISK}=on needs PILOT_BACKUP_DESTINATION and PILOT_BACKUP_KEY_FILE in pilot.env`,
    );
  // Anywhere else, one dead disk could take the journal and every copy of it.
  if (rehearsal) await verifySnapshotRehearsal(rehearsal, copyTo);
  if (
    rehearsal &&
    (sameDisk !== "on" ||
      copyTo !== rehearsal.folder ||
      keyFile !== join(home, "backup.key"))
  )
    problems.push("snapshot rehearsal paths differ from the private lab");
  if (
    sameDisk === "on" &&
    copyTo &&
    !isInICloudDrive(copyTo, rehearsal?.cloudHome)
  )
    problems.push(
      `${SAME_DISK}=on needs PILOT_BACKUP_DESTINATION to be a folder in iCloud Drive`,
    );
  const settings: SharedSettings = {
    home,
    pgPort: port("SHARED_PG_PORT", env.SHARED_PG_PORT),
    operatorLogin: env.SHARED_OPERATOR_LOGIN ?? "",
    secretsDir: folder("SHARED_SECRETS_DIR"),
    journalPrimary: folder("SHARED_JOURNAL_PRIMARY"),
    journalSecond: folder("SHARED_JOURNAL_SECOND"),
    ...(sameDisk === "on" &&
      copyTo &&
      keyFile && {
        journalSnapshot: {
          folder: copyTo,
          keyFile,
          ...(rehearsal && { rehearsal }),
        },
      }),
    assetsRoot: folder("SHARED_ASSETS_ROOT"),
    countdownRoot: folder("SHARED_COUNTDOWN_ROOT"),
    authoringPort: port("SHARED_AUTHORING_PORT", env.SHARED_AUTHORING_PORT),
    authoringRepo: folder("SHARED_AUTHORING_REPO"),
    gateRoot: gateRootOf(home),
    brokerSocket: join(sharedFolder(home), "run", "broker.sock"),
  };
  if (problems.length) throw new SharedRefusal(problems);
  if (
    !/^[a-z][a-z0-9_]{0,62}$/u.test(settings.operatorLogin) ||
    settings.operatorLogin.startsWith("vera_")
  )
    problems.push(
      "SHARED_OPERATOR_LOGIN must name the PostgreSQL superuser, not a VERA role",
    );
  const ports: [string, number][] = [
    ["SHARED_AUTHORING_PORT", settings.authoringPort],
    ["SHARED_PG_PORT", settings.pgPort],
    ["CLOUD_API_PORT", Number(pilotEnv.CLOUD_API_PORT ?? 43_111)],
    ["OPERATOR_PORT", Number(pilotEnv.OPERATOR_PORT ?? 43_114)],
    ["metrics", Number(pilotEnv.PILOT_TUNNEL_METRICS_PORT ?? 43_113)],
    ...(pilotEnv.PILOT_OWNER_PORT
      ? ([["PILOT_OWNER_PORT", Number(pilotEnv.PILOT_OWNER_PORT)]] as [
          string,
          number,
        ][])
      : []),
  ];
  for (const [name, value] of ports.slice(1))
    if (value === settings.authoringPort)
      problems.push(`SHARED_AUTHORING_PORT must differ from ${name}`);
  // Missing Authoring media tools must never prevent closing access.
  const authoringResearch = closingAccess
    ? undefined
    : await authoringResearchSettings(env, pilotEnv, ports, problems);
  const destination = pilotEnv.PILOT_BACKUP_DESTINATION;
  const folders: [string, string][] = [
    ["SHARED_SECRETS_DIR", settings.secretsDir],
    ["SHARED_JOURNAL_PRIMARY", settings.journalPrimary],
    ["SHARED_JOURNAL_SECOND", settings.journalSecond],
    ["SHARED_ASSETS_ROOT", settings.assetsRoot],
    ["SHARED_COUNTDOWN_ROOT", settings.countdownRoot],
    ["the pilot home's shared/gate folder", settings.gateRoot],
    ["the pilot home's shared/run folder", dirname(settings.brokerSocket)],
  ];
  for (const [name, path] of folders) {
    const problem = await privateFolderProblem(path);
    if (problem) problems.push(`${name} ${problem}`);
    if (destination && inside(resolve(destination), path))
      problems.push(`${name} must not be inside the backup folder`);
  }
  const releases = join(home, "releases");
  for (const root of [releases, settings.authoringRepo])
    if (inside(root, settings.secretsDir))
      problems.push("SHARED_SECRETS_DIR must be outside every code folder");
  for (const [name, path] of folders.slice(1, 4))
    if (inside(home, path))
      problems.push(`${name} must be outside the pilot home`);
  if (settings.journalSnapshot) {
    const { journalPrimary: one, journalSecond: two } = settings;
    if (inside(one, two) || inside(two, one))
      problems.push("the two journal folders must not contain each other");
    for (const [name, path] of folders.slice(1, 3))
      if (SYNCED.some((place) => inside(join(homedir(), place), path)))
        problems.push(
          `${name} must be outside iCloud Drive, Desktop, Documents and other synced folders`,
        );
  }
  if (Buffer.byteLength(settings.brokerSocket) > SOCKET_BYTES)
    problems.push(
      `the pilot home's path is too long for the broker's socket (${SOCKET_BYTES} bytes)`,
    );
  if (!problems.length) {
    const [a, b] = await Promise.all([
      lstat(settings.journalPrimary),
      lstat(settings.journalSecond),
    ]);
    if (a.dev === b.dev && !settings.journalSnapshot)
      problems.push(
        `the two journal folders must be on two separate disks, unless ${SAME_DISK}=on`,
      );
  }
  if (problems.length) throw new SharedRefusal(problems);
  return { ...settings, ...(authoringResearch && { authoringResearch }) };
}

const PASSWORD = /^[\x21-\x7e]{16,256}$/u;
const SECRET = /^[A-Za-z0-9_-]{43,128}$/u;
const TOKEN = /^[A-Za-z0-9_]{20,255}$/u;
/** One value in one owner-only file. A refusal says which file and what to fix. */
export async function readSharedSecret(
  settings: Pick<SharedSettings, "secretsDir">,
  name: SharedSecret,
): Promise<string> {
  const refuse = (why: string) => new SharedRefusal([`${name} ${why}`]);
  let handle;
  try {
    handle = await open(
      join(settings.secretsDir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    throw refuse(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "is missing from the secrets folder"
        : "is not an ordinary file this user can read",
    );
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.())
      throw refuse("must be one ordinary file that you own, without links");
    if ((info.mode & 0o077) !== 0)
      throw refuse("can be read by other people on this Mac (chmod 600)");
    if (info.size > 512) throw refuse("does not hold one value");
    const value = (await handle.readFile("utf8")).replace(/\r?\n$/u, "");
    const valid =
      name === "front-door.secret"
        ? SECRET.test(value) && new Set(value).size >= 16
        : name === "intake.token"
          ? TOKEN.test(value)
          : PASSWORD.test(value);
    if (!valid)
      throw refuse(
        name === "front-door.secret"
          ? "must hold one random value of 43 to 128 letters, digits, - or _"
          : name === "intake.token"
            ? "must hold one GitHub token"
            : "must hold one password of 16 to 256 characters without spaces",
      );
    return value;
  } finally {
    await handle.close();
  }
}

/** "Report a problem" files into a private repository with this token. Without the
 * file that one feature says it is not set up; everything else works. */
export async function intakeTokenFile(
  settings: Pick<SharedSettings, "secretsDir">,
): Promise<string | undefined> {
  const file = join(settings.secretsDir, "intake.token");
  if (!(await exists(file))) return undefined;
  await readSharedSecret(settings, "intake.token");
  return file;
}

export async function sharedDatabaseUrl(
  settings: SharedSettings,
  who: SharedLogin | "operator",
  database: string,
): Promise<string> {
  const password = await readSharedSecret(settings, `${who}.password`);
  const user = who === "operator" ? settings.operatorLogin : loginRole[who];
  return `postgresql://${user}:${encodeURIComponent(password)}@127.0.0.1:${settings.pgPort}/${database}`;
}

/** The number both releases must carry. It changes with the signed handover, the
 * gate's files, or Authoring's start command, and never otherwise. */
export async function hostContract(
  root: string,
  which: "research" | "authoring",
): Promise<number | undefined> {
  const path =
    which === "research"
      ? "scripts/pilot-host/shared-host.json"
      : "packages/project-service-host/shared-host.json";
  try {
    const handle = await open(join(root, path), constants.O_RDONLY);
    try {
      const value = JSON.parse(await handle.readFile("utf8")) as {
        contract?: unknown;
      };
      return typeof value.contract === "number" ? value.contract : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
