// Tests only (#1256): stop this very process at its k-th durable step, as a power
// cut would. The steps are counted while the real code runs, so a step somebody
// adds later is covered without a list to update.
import { appendFileSync, existsSync } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { Client } from "pg";

const changesData =
  /^\s*(?:UPDATE|INSERT|DELETE|ALTER|GRANT|REVOKE|DROP|CREATE|COMMIT)\b/iu;

/** Every step is stopped before it happens. A file is also stopped half written,
 * and a COMMIT also after it was sent but before anyone heard the answer.
 * `trace` lists every step in order, and between them each folder made durable. */
export function stopAt(at: number, trace: string) {
  let count = 0;
  const step = async (label: string) => {
    count++;
    appendFileSync(trace, label + "\n");
    if (count !== at) return;
    process.kill(process.pid, "SIGKILL");
    await new Promise(() => undefined);
  };
  const files = fs as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  for (const name of ["mkdir", "rename", "rmdir", "rm", "unlink", "link"]) {
    const real = files[name]!;
    files[name] = async (...args) => {
      // Waiting for a lock that is taken changes nothing, however often it asks.
      if (name === "mkdir" && existsSync(String(args[0]))) return real(...args);
      await step(
        [name, ...args.filter((a) => typeof a === "string")].join(" "),
      );
      return real(...args);
    };
  }
  const open = files.open!;
  files.open = async (...args) => {
    const flags = args[1];
    const writes =
      typeof flags === "string"
        ? /[wa+]/u.test(flags)
        : typeof flags === "number" &&
          (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0;
    if (!writes) {
      const read = (await open(...args)) as FileHandle;
      const sync = read.sync.bind(read);
      read.sync = async () => {
        await sync();
        appendFileSync(trace, `sync ${String(args[0])}\n`);
      };
      return read;
    }
    await step(`create ${String(args[0])}`);
    const handle = (await open(...args)) as FileHandle;
    const write = handle.writeFile.bind(handle);
    handle.writeFile = async (data, options) => {
      await step(`write ${String(args[0])}`);
      if (count + 1 === at) {
        const bytes = Buffer.from(data as string);
        await handle.write(bytes.subarray(0, Math.ceil(bytes.length / 2)));
      }
      await step(`half write ${String(args[0])}`);
      return write(data, options);
    };
    return handle;
  };
  syncBuiltinESMExports();
  const query = Client.prototype.query as (...args: unknown[]) => unknown;
  Client.prototype.query = async function (
    this: Client,
    ...args: unknown[]
  ): Promise<unknown> {
    const sql = String(args[0]);
    if (!changesData.test(sql)) return query.apply(this, args);
    const label = sql.trim().slice(0, 60);
    await step(label);
    const answer = query.apply(this, args) as Promise<unknown>;
    if (/^\s*COMMIT\b/iu.test(sql)) {
      answer.catch(() => undefined);
      await new Promise((done) => setImmediate(done));
      await step(label + " (sent)");
    }
    return answer;
  } as unknown as typeof Client.prototype.query;
}
