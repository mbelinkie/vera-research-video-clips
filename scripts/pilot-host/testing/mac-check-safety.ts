// The Mac check has one private scratch directory per login. The token separates
// its launchd overrides from earlier runs, which launchctl cannot delete.
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from "node:fs";
import {
  lstat,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";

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
const marker = ".vera-mac-check";
const tokenPattern = /^[a-f0-9]{16}$/u;
const fileId = (stat: Stats) => `${stat.dev}:${stat.ino}`;

export function openScratch(location: string) {
  const pointer = lstatSync(location);
  if (!pointer.isSymbolicLink() || pointer.uid !== userInfo().uid)
    throw refusal("foreign scratch location");
  const name = readlinkSync(location);
  const prefix = basename(location) + "-";
  if (
    !name.startsWith(prefix) ||
    !/^[a-zA-Z0-9]{6}$/u.test(name.slice(prefix.length))
  )
    throw refusal("foreign scratch target");
  const root = join(dirname(location), name);
  const dir = lstatSync(root);
  const receipt = lstatSync(join(root, marker));
  if (
    !dir.isDirectory() ||
    !receipt.isFile() ||
    receipt.nlink !== 1 ||
    dir.uid !== userInfo().uid ||
    receipt.uid !== dir.uid ||
    (dir.mode & 0o777) !== 0o700 ||
    (receipt.mode & 0o777) !== 0o600 ||
    realpathSync(root) !== root
  )
    throw refusal("scratch ownership could not be proved");
  const [token, id, recordedLocation, extra] = readFileSync(
    join(root, marker),
    "utf8",
  ).split("\n");
  if (
    !token ||
    !tokenPattern.test(token) ||
    id !== fileId(dir) ||
    recordedLocation !== location ||
    extra !== undefined
  )
    throw refusal("scratch receipt does not match this directory");
  const label = (job: Job) => checkLabel(token, job);
  const plist = (job: Job) =>
    join(root, "Library/LaunchAgents", label(job) + ".plist");
  const verify = () => {
    const current = openScratch(location);
    if (current.root !== root || current.token !== token)
      throw refusal("scratch changed during the check");
  };
  return {
    root,
    token,
    label,
    plist,
    verify,
    async remove(path = root) {
      verify();
      if (path !== root) throw refusal("removal outside recorded scratch");
      await unlink(location);
      await rm(root, { recursive: true });
    },
  };
}
export type CheckScratch = ReturnType<typeof openScratch>;

export async function createScratch(location: string, token: string) {
  if (!tokenPattern.test(token)) throw refusal("invalid scratch token");
  // Publish an initialized private directory in one no-overwrite operation.
  // An interruption before publication leaves the reserved name vacant.
  const root = await mkdtemp(location + "-");
  try {
    await writeFile(
      join(root, marker),
      `${token}\n${fileId(await lstat(root))}\n${location}`,
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    await symlink(basename(root), location);
  } catch (error) {
    await rm(root, { recursive: true });
    throw error;
  }
  return openScratch(location);
}

export async function withCheckLock(
  scratch: CheckScratch,
  startTime: (
    pid: number,
    allowMissing?: boolean,
  ) => Promise<string | undefined>,
  work: () => Promise<void>,
) {
  scratch.verify();
  const path = join(scratch.root, "runner.lock");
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
    scratch.verify();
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
  const servers: Server[] = [];
  try {
    for (const port of ports) {
      const server = createServer();
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen({ port, host: "0.0.0.0", exclusive: true }, done);
      }).catch(() => {
        throw refusal(`port ${port} is in use or unavailable`);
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
  const assertPlist = async (job: Job) => {
    const path = scratch.plist(job);
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== uid ||
      (await realpath(path)) !== path
    )
      throw refusal("foreign LaunchAgent file");
    const text = await readFile(path, "utf8");
    const value = (key: string) => {
      const fields = [
        ...text.matchAll(
          new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, "gu"),
        ),
      ];
      return fields.length === 1 ? fields[0]![1] : undefined;
    };
    if (
      value("Label") !== scratch.label(job) ||
      value("HOME") !== scratch.root ||
      value("PILOT_ENV_FILE") !== join(scratch.root, "pilot/pilot.env") ||
      value("VERA_MAC_CHECK_TOKEN") !== scratch.token ||
      !value("WorkingDirectory")?.startsWith(scratch.root + "/pilot/releases/")
    )
      throw refusal("foreign LaunchAgent contents");
  };
  return async (args) => {
    scratch.verify();
    const [verb, target, last] = args;
    if (verb === "print-disabled" && target === domain && args.length === 2)
      return run(args);
    if (verb === "bootstrap" && target === domain && args.length === 3) {
      const job = checkJobs.find((job) => last === scratch.plist(job));
      if (!job) throw refusal("foreign bootstrap target");
      await assertPlist(job);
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
      await assertPlist(job);
    }
    return verb === "print" ? loaded! : run(args);
  };
}
