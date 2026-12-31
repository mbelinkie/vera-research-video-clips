import { execFileSync } from "node:child_process";
import {
  accessSync,
  chownSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";

function entries(path: string) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** Pick an actual server version, including Postgres.app's numbered installs. */
export function newestServerBinaries(candidates: string[]): string | undefined {
  const seen = new Set<string>();
  const versions: { dir: string; version: number[] }[] = [];
  for (const path of candidates) {
    try {
      const dir = realpathSync(path);
      if (seen.has(dir)) continue;
      seen.add(dir);
      for (const tool of [
        "postgres",
        "initdb",
        "pg_ctl",
        "pg_dump",
        "pg_restore",
        "psql",
      ])
        accessSync(join(dir, tool), constants.X_OK);
      const output = execFileSync(join(dir, "initdb"), ["--version"], {
        encoding: "utf8",
        timeout: 3_000,
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
      });
      const version = /PostgreSQL\) (\d+(?:\.\d+)*)/u.exec(output)?.[1];
      if (version)
        versions.push({ dir, version: version.split(".").map(Number) });
    } catch {
      // An incomplete installation is not a server candidate.
    }
  }
  return versions.sort((a, b) => {
    for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
      const difference = (b.version[i] ?? 0) - (a.version[i] ?? 0);
      if (difference) return difference;
    }
    return 0;
  })[0]?.dir;
}

function serverBinaries(): string | undefined {
  const versioned = [
    "/usr/lib/postgresql",
    "/Applications/Postgres.app/Contents/Versions",
    join(userInfo().homedir, "Applications/Postgres.app/Contents/Versions"),
  ].flatMap((base) =>
    entries(base).map((version) => join(base, version, "bin")),
  );
  const brew = ["/opt/homebrew/opt", "/usr/local/opt"].flatMap((base) =>
    entries(base)
      .filter((name) => /^postgresql(?:@\d+)?$/u.test(name))
      .map((name) => join(base, name, "bin")),
  );
  return newestServerBinaries([
    ...versioned,
    ...brew,
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter((path) => path.startsWith("/")),
  ]);
}
const found = serverBinaries();
export const hasPostgres = found !== undefined;
export const serverBinaryFolder = () => found;

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

export interface DisposablePostgres {
  readonly port: number;
  url(user: string, database: string): string;
  stop(): void;
}

type Owner = { uid: number; gid: number };
function pgTool(bin: string, root: string, owner?: Owner) {
  return (tool: string, args: string[]) =>
    execFileSync(join(bin, tool), args, {
      ...owner,
      cwd: root,
      encoding: "utf8",
      timeout: 90_000,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
}

/** Never give pg_ctl a stale or redirected pid file for signal delivery. */
export function stopOwnedPostgres(bin: string, root: string, owner?: Owner) {
  const data = join(root, "data");
  const pidFile = join(data, "postmaster.pid");
  if (!existsSync(pidFile)) return;
  const uid = owner?.uid ?? userInfo().uid;
  if (
    realpathSync(pidFile) !== pidFile ||
    lstatSync(data).uid !== uid ||
    !lstatSync(pidFile).isFile() ||
    lstatSync(pidFile).uid !== uid
  )
    throw new Error("Refusing an unowned PostgreSQL pid file");
  const [pid, directory, started] = readFileSync(pidFile, "utf8").split("\n");
  if (
    !pid ||
    !/^[1-9]\d*$/u.test(pid) ||
    directory !== data ||
    !/^\d+$/u.test(started ?? "")
  )
    throw new Error("Refusing an invalid PostgreSQL pid file");
  let processInfo: string;
  try {
    processInfo = execFileSync(
      "/bin/ps",
      ["-ww", "-p", pid, "-o", "lstart=", "-o", "command="],
      {
        encoding: "utf8",
        env: { LC_ALL: "C", TZ: "UTC" },
      },
    ).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return;
    throw error;
  }
  const commands = [
    join(bin, "postgres"),
    realpathSync(join(bin, "postgres")),
  ].map((program) => `${program} -D ${data} `);
  const date = processInfo.slice(0, 24);
  const commandLine = processInfo.slice(24).trimStart();
  if (
    !commands.some((command) => commandLine.startsWith(command)) ||
    Math.abs(Date.parse(date + " GMT") / 1000 - Number(started)) > 2 ||
    !Number.isFinite(Date.parse(date + " GMT"))
  )
    throw new Error(
      "Refusing to stop a process that is not this PostgreSQL cluster",
    );
  pgTool(
    bin,
    root,
    owner,
  )("pg_ctl", ["-w", "-D", data, "-m", "immediate", "stop"]);
}

export async function startDisposablePostgres(
  superuser = "operator",
  options: {
    bin?: string;
    password?: string;
    encoding?: "SQL_ASCII";
    /** A fixed private path and port for the restart rehearsal. */
    persistent?: { root: string; port: number; resume: boolean };
  } = {},
): Promise<DisposablePostgres> {
  const binaries = options.bin ?? found;
  if (!binaries) throw new Error("PostgreSQL server binaries are required");
  const persistent = options.persistent;
  const port = persistent?.port ?? (await freePort());
  const root =
    persistent?.root ??
    mkdtempSync(join(realpathSync(tmpdir()), "vera1256-pg-"));
  if (persistent && !persistent.resume) mkdirSync(root, { mode: 0o700 });
  // PostgreSQL refuses to run as root; containers often do.
  const owner =
    process.getuid?.() === 0
      ? {
          uid: Number(
            execFileSync("id", ["-u", "postgres"], { encoding: "utf8" }),
          ),
          gid: Number(
            execFileSync("id", ["-g", "postgres"], { encoding: "utf8" }),
          ),
        }
      : undefined;
  if (owner) chownSync(root, owner.uid, owner.gid);
  const data = join(root, "data");
  const run = pgTool(binaries, root, owner);
  const passwordFile = join(root, "password");
  const stop = () => {
    stopOwnedPostgres(binaries, root, owner);
    if (!persistent) rmSync(root, { recursive: true });
  };
  try {
    if (!persistent?.resume) {
      if (options.password) {
        writeFileSync(passwordFile, options.password + "\n", {
          flag: "wx",
          mode: 0o600,
        });
        if (owner) chownSync(passwordFile, owner.uid, owner.gid);
      }
      try {
        run("initdb", [
          "-D",
          data,
          "-U",
          superuser,
          ...(options.password
            ? ["-A", "scram-sha-256", `--pwfile=${passwordFile}`]
            : ["-A", "trust"]),
          "-E",
          options.encoding ?? "UTF8",
          "--no-sync",
        ]);
      } finally {
        if (options.password) unlinkSync(passwordFile);
      }
    }
    run("pg_ctl", [
      "-w",
      "-D",
      data,
      "-l",
      join(root, "log"),
      "-o",
      `-p ${port} -k "${root}" -c listen_addresses=127.0.0.1 -c fsync=${persistent ? "on" : "off"} -c max_prepared_transactions=2`,
      "start",
    ]);
  } catch (error) {
    stop();
    throw error;
  }
  return {
    port,
    url: (user, database) =>
      `postgresql://${user}:synthetic@127.0.0.1:${port}/${database}`,
    stop,
  };
}
