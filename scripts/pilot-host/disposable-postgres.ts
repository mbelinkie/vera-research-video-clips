import { execFileSync } from "node:child_process";
import {
  chownSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** The real roles and row locks only exist in a real server, so these tests
 * start their own throwaway one. They never connect to a configured database. */
function serverBinaries(): string | undefined {
  const debian = "/usr/lib/postgresql";
  const candidates = [
    ...(existsSync(debian)
      ? readdirSync(debian)
          .sort((a, b) => Number(b) - Number(a))
          .map((v) => join(debian, v, "bin"))
      : []),
    "/opt/homebrew/opt/postgresql@16/bin",
    "/usr/local/opt/postgresql@16/bin",
    "/Applications/Postgres.app/Contents/Versions/16/bin",
  ];
  return candidates.find(
    (dir) => existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl")),
  );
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
  /** URL for one login and database; the cluster trusts loopback unless asked
   * otherwise, so the password is a placeholder. */
  url(user: string, database: string): string;
  stop(): void;
}

export async function startDisposablePostgres(
  superuser = "operator",
  options: {
    /** The folder of one exact server version, instead of the first found. */
    bin?: string;
    /** Check passwords, with this one for the superuser. */
    password?: string;
    /** Only to prove that another encoding is refused. */
    encoding?: "SQL_ASCII";
  } = {},
): Promise<DisposablePostgres> {
  const binaries = options.bin ?? found;
  if (!binaries) throw new Error("PostgreSQL server binaries are required");
  const root = mkdtempSync("/tmp/vera1256-pg-");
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
  const run = (tool: string, args: string[]) =>
    execFileSync(join(binaries, tool), args, {
      ...owner,
      cwd: root,
      stdio: "ignore",
      env: { PATH: process.env.PATH, LC_ALL: "C" },
    });
  const port = await freePort();
  const passwordFile = join(root, "password");
  try {
    if (options.password) {
      writeFileSync(passwordFile, options.password + "\n", { mode: 0o600 });
      if (owner) chownSync(passwordFile, owner.uid, owner.gid);
    }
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
    run("pg_ctl", [
      "-w",
      "-D",
      data,
      "-l",
      join(root, "log"),
      "-o",
      `-p ${port} -k ${root} -c listen_addresses=127.0.0.1 -c fsync=off -c max_prepared_transactions=2`,
      "start",
    ]);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    port,
    url: (user, database) =>
      `postgresql://${user}:synthetic@127.0.0.1:${port}/${database}`,
    stop: () => {
      try {
        run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
