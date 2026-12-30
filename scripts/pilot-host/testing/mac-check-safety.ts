// The Mac check has one private scratch directory per login. The token separates
// its launchd overrides from earlier runs, which launchctl cannot delete.
import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from "node:fs";
import {
  lstat,
  mkdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { syncDirectory, writeAtomicFile } from "../files.ts";

export const checkJobs = [
  "api",
  "worker",
  "tunnel",
  "backup",
  "drill",
  "broker",
  "authoring",
] as const;
type Job = (typeof checkJobs)[number];
export const checkRoot = () =>
  join(
    realpathSync(process.platform === "darwin" ? "/var/tmp" : "/tmp"),
    `vmc-${userInfo().uid}`,
  );
const prefix = "com.vera-research.mac-check";
const checkLabel = (token: string, job: Job) => `${prefix}.${token}.${job}`;

export const checkPortsList = [
  27171, 27172, 27173, 27174, 27175, 27176,
] as const;
export const within = (root: string, path: string) => {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(".." + sep);
};
const refusal = (detail: string) => new Error(`Mac check refused: ${detail}`);
const tokenPattern = /^[a-f0-9]{16}$/u;
const fileId = (stat: Stats) => `${stat.dev}:${stat.ino}`;
const digest = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
const optionalStat = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false });

function ownedLink(path: string, kind: string) {
  const info = lstatSync(path);
  if (!info.isSymbolicLink() || info.uid !== userInfo().uid)
    throw refusal(`foreign ${kind}`);
  return readlinkSync(path);
}

function scratchReservation(location: string) {
  const name = ownedLink(location, "scratch location");
  const prefix = basename(location) + "-";
  const token = name.slice(prefix.length);
  if (!name.startsWith(prefix) || !tokenPattern.test(token))
    throw refusal("foreign scratch target");
  return { root: join(dirname(location), name), token };
}

function scratchDirectory(root: string) {
  const dir = optionalStat(root);
  if (
    dir &&
    (!dir.isDirectory() ||
      dir.uid !== userInfo().uid ||
      (dir.mode & 0o777) !== 0o700 ||
      realpathSync(root) !== root)
  )
    throw refusal("scratch ownership could not be proved");
  return dir;
}

function scratchReceipt(path: string, token: string) {
  const [recordedToken, id, extra] = ownedLink(path, "scratch receipt").split(
    "\n",
  );
  if (
    recordedToken !== token ||
    !id ||
    !/^\d+:\d+$/u.test(id) ||
    extra !== undefined
  )
    throw refusal("scratch receipt does not match this directory");
  return id;
}

async function removeScratch(location: string, root: string, token: string) {
  const deleting = location + ".deleting";
  const id = scratchReceipt(deleting, token);
  const dir = scratchDirectory(root);
  if (dir) {
    if (fileId(dir) !== id)
      throw refusal("scratch receipt does not match this directory");
    await rm(root, { recursive: true });
  }
  await syncDirectory(dirname(location));
  await unlink(deleting);
  await unlink(location);
}

export function openScratch(location: string) {
  const { root, token } = scratchReservation(location);
  const receipt = location + ".owner";
  const id = scratchReceipt(receipt, token);
  const dir = scratchDirectory(root);
  if (!dir || fileId(dir) !== id || optionalStat(location + ".deleting"))
    throw refusal("scratch receipt does not match this directory");
  const label = (job: Job) => checkLabel(token, job);
  const agentDir = join(root, "Library/LaunchAgents");
  const plist = (job: Job) => join(agentDir, label(job) + ".plist");
  const plistReceipt = (job: Job) => join(root, label(job) + ".receipt");
  const verify = () => {
    const current = openScratch(location);
    if (current.root !== root || current.token !== token || current.id !== id)
      throw refusal("scratch changed during the check");
  };
  return {
    root,
    token,
    id,
    label,
    plist,
    verify,
    async writePlist(job: Job, contents: string) {
      verify();
      for (const dir of [dirname(agentDir), agentDir]) {
        if (!optionalStat(dir)) await mkdir(dir, { mode: 0o700 });
        if ((await realpath(dir)) !== dir)
          throw refusal("LaunchAgents directory resolves outside scratch");
      }
      const generated = await writeAtomicFile(plist(job), contents, 0o644);
      await writeAtomicFile(
        plistReceipt(job),
        `${fileId(generated)}\n${digest(contents)}`,
        0o600,
      );
    },
    assertPlist(job: Job, uid: number) {
      const path = plist(job);
      const receipt = plistReceipt(job);
      const safeFile = (path: string) => {
        const info = optionalStat(path);
        if (
          !info?.isFile() ||
          info.nlink !== 1 ||
          info.uid !== uid ||
          realpathSync(path) !== path
        )
          throw refusal("foreign LaunchAgent file or receipt");
        return info;
      };
      const recorded = safeFile(receipt);
      if ((recorded.mode & 0o777) !== 0o600)
        throw refusal("foreign LaunchAgent receipt");
      const generated = safeFile(path);
      const expected = `${fileId(generated)}\n${digest(readFileSync(path))}`;
      if (readFileSync(receipt, "utf8") !== expected)
        throw refusal("LaunchAgent file differs from the generated plist");
    },
    async remove(path = root) {
      verify();
      if (path !== root) throw refusal("removal outside recorded scratch");
      // Keep the inode receipt outside the tree until recursive removal finishes.
      await rename(receipt, location + ".deleting");
      await syncDirectory(dirname(location));
      await removeScratch(location, root, token);
    },
  };
}
export type CheckScratch = ReturnType<typeof openScratch>;

export async function createScratch(location: string, token: string) {
  if (!tokenPattern.test(token)) throw refusal("invalid scratch token");
  const root = location + "-" + token;
  if ([root, location + ".owner", location + ".deleting"].some(optionalStat))
    throw refusal("scratch path or receipt already exists");
  // Reserve the random name before creating anything at it. The directory stays
  // empty until its inode is recorded, so cleanup can recover an interrupted mkdir.
  await symlink(basename(root), location);
  await syncDirectory(dirname(location));
  await mkdir(root, { mode: 0o700 });
  await symlink(`${token}\n${fileId(lstatSync(root))}`, location + ".owner");
  await syncDirectory(dirname(location));
  return openScratch(location);
}

export async function cleanScratch(
  location: string,
  stop: (scratch: CheckScratch) => Promise<void>,
  expectedToken?: string,
) {
  const owned = optionalStat(location + ".owner");
  const deleting = optionalStat(location + ".deleting");
  if (!optionalStat(location)) {
    if (owned || deleting) throw refusal("scratch reservation is missing");
    return false;
  }
  const { root, token } = scratchReservation(location);
  if (expectedToken !== undefined && token !== expectedToken)
    throw refusal("scratch token does not match");
  if (owned) {
    const scratch = openScratch(location);
    await stop(scratch);
    await scratch.remove();
  } else if (deleting) {
    await removeScratch(location, root, token);
  } else {
    // Initialization never writes into a directory before recording its inode.
    // An unexpected nonempty directory is left in place for investigation.
    if (scratchDirectory(root)) await rmdir(root);
    await unlink(location);
  }
  return true;
}

export async function withCheckLock(
  location: string,
  startTime: (
    pid: number,
    allowMissing?: boolean,
  ) => Promise<string | undefined>,
  work: () => Promise<void>,
) {
  const path = location + ".lock";
  const started = await startTime(process.pid);
  if (!started) throw refusal("could not identify the check process");
  const receipt = `${process.pid}\n${started}`;
  // Store the receipt in the link itself. The lock is either absent or has
  // a complete receipt, even if the runner is killed during publication.
  const lock = () => symlink(receipt, path);
  const inspect = async () => {
    const info = await lstat(path);
    if (!info.isSymbolicLink() || info.uid !== userInfo().uid)
      throw refusal("foreign lock");
    return { info, receipt: await readlink(path) };
  };
  const remove = (info: Stats) => {
    if (fileId(lstatSync(path)) !== fileId(info))
      throw refusal("check lock changed");
    return unlink(path);
  };
  try {
    await lock();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = await inspect();
    const match = /^([1-9]\d*)\n([^\n]+)$/u.exec(previous.receipt);
    if (!match) throw refusal("invalid lock receipt");
    if ((await startTime(Number(match[1]), true)) === match[2])
      throw refusal("another Mac check is running");
    await remove(previous.info);
    await lock();
  }
  try {
    await work();
  } finally {
    const current = await inspect().catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (current) {
      if (current.receipt !== receipt) throw refusal("check lock changed");
      await remove(current.info);
    }
  }
}

export function checkEnvironment() {
  const token = process.env.VERA_MAC_CHECK_TOKEN;
  if (token === undefined) return undefined;
  const scratch = openScratch(checkRoot());
  const { root } = scratch;
  if (
    process.env.HOME !== root ||
    process.env.PILOT_ENV_FILE !== join(root, "pilot/pilot.env")
  )
    throw refusal("check services require their own home and env file");
  if (scratch.token !== token) throw refusal("wrong scratch token");
  return scratch;
}

export async function checkPorts(ports: readonly number[]) {
  for (const host of ["0.0.0.0", "127.0.0.1"]) {
    const servers: Server[] = [];
    try {
      for (const port of ports) {
        const server = createServer();
        await new Promise<void>((done, fail) => {
          server.once("error", fail);
          server.listen({ port, host, exclusive: true }, done);
        }).catch(() => {
          throw refusal(`port ${port} is in use or unavailable on ${host}`);
        });
        servers.push(server);
      }
    } finally {
      await Promise.all(
        servers.map(
          (server) => new Promise<void>((done) => server.close(() => done())),
        ),
      );
    }
  }
}

type Launch = (args: string[]) => Promise<{ stdout: string }>;
export const missingService = (error: unknown) =>
  /Could not find (specified )?service|No such process/iu.test(
    String((error as { stderr?: unknown }).stderr ?? error),
  );

export async function vacantLabels(run: Launch, uid: number, token: string) {
  const domain = `gui/${uid}`;
  const overrides = (await run(["print-disabled", domain])).stdout;
  for (const job of checkJobs) {
    const label = checkLabel(token, job);
    if (overrides.includes(`"${label}"`))
      throw refusal(`launchd override already exists for ${label}`);
    await run(["print", `${domain}/${label}`]).then(
      () => {
        throw refusal(`service already loaded for ${label}`);
      },
      (error: unknown) => {
        if (!missingService(error)) throw error;
      },
    );
  }
}

/** All writes to launchd use an exact label and prove the origin of any loaded job. */
export function scopedLaunchctl(
  scratch: CheckScratch,
  uid: number,
  run: Launch,
): Launch {
  const domain = `gui/${uid}`;
  return async (args) => {
    scratch.verify();
    const [verb, target, last] = args;
    if (verb === "print-disabled" && target === domain && args.length === 2)
      return run(args);
    if (verb === "bootstrap" && target === domain && args.length === 3) {
      const job = checkJobs.find((job) => last === scratch.plist(job));
      if (!job) throw refusal("foreign bootstrap target");
      scratch.assertPlist(job, uid);
      return run(args);
    }
    const kill = verb === "kill" && target === "SIGKILL" && args.length === 3;
    const service = kill ? last : target;
    const job = checkJobs.find(
      (job) => service === `${domain}/${scratch.label(job)}`,
    );
    if (
      !job ||
      (!kill &&
        (args.length !== 2 ||
          !["print", "bootout", "enable", "disable", "kickstart"].includes(
            verb!,
          )))
    )
      throw refusal("foreign launchctl target");
    const loaded = await run(["print", service!]).catch((error: unknown) => {
      if (!missingService(error)) throw error;
      if (
        verb === "print" ||
        verb === "bootout" ||
        verb === "kickstart" ||
        kill
      )
        throw error;
      return undefined;
    });
    if (loaded) {
      const paths = [...loaded.stdout.matchAll(/^[\t ]+path = (.+)$/gmu)];
      if (paths.length !== 1 || paths[0]![1] !== scratch.plist(job))
        throw refusal("loaded service belongs to a foreign plist");
      scratch.assertPlist(job, uid);
    }
    return verb === "print" ? loaded! : run(args);
  };
}
