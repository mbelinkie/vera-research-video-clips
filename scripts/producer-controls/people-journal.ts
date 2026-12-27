import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  migrateLegacyRecord,
  parsePeopleTarget,
  validateRecord,
  type PeopleJournal,
  type PeopleRecord,
} from "./people.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const stateSchema = z.strictObject({
  version: z.literal(2),
  records: z.array(z.unknown()).max(1000),
  confirmations: z.record(z.string(), z.string()),
});
const legacyStateSchema = stateSchema.extend({ version: z.literal(1) });
export class LegacyPeopleJournalError extends Error {
  constructor() {
    super(
      "legacy-people-journal: private reconciliation or verified migration required",
    );
  }
}
type State = {
  version: 2;
  records: PeopleRecord[];
  confirmations: Record<string, string>;
};
const empty = (): State => ({ version: 2, records: [], confirmations: {} });
function decode(raw: unknown): State {
  if (legacyStateSchema.safeParse(raw).success)
    throw new LegacyPeopleJournalError();
  const parsed = stateSchema.parse(raw);
  const records = parsed.records.map((value) => {
    const header = z
      .object({ target: z.unknown(), goal: z.enum(["invite", "remove"]) })
      .parse(value);
    return validateRecord(value, parsePeopleTarget(header.target), header.goal);
  });
  if (new Set(records.map((r) => r.target.operationId)).size !== records.length)
    throw new Error("journal");
  return { ...parsed, records };
}
export async function privateText(
  path: string,
  max = MAX_BYTES,
): Promise<string> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.mode & 0o077 ||
      info.uid !== process.getuid?.() ||
      info.size > max
    )
      throw new Error("private-file");
    const bytes = await file.readFile();
    if (bytes.length > max) throw new Error("private-file");
    return bytes.toString("utf8");
  } finally {
    await file.close();
  }
}
export interface PeopleStore extends PeopleJournal {
  records(): Promise<PeopleRecord[]>;
  confirmed(key: string, revision: string): Promise<boolean>;
  confirm(key: string, revision: string): Promise<void>;
}
function update(state: State, record: PeopleRecord): State {
  const valid = validateRecord(
    record,
    parsePeopleTarget(record.target),
    record.goal,
  );
  const { target } = valid;
  if (
    state.records.some(
      (r) =>
        r.target.operationId !== target.operationId &&
        r.target.deployment === target.deployment &&
        r.target.email === target.email &&
        (r.status === "pending" || r.status === "undoing"),
    )
  )
    throw new Error("journal");
  const previous = state.records.find(
    (r) => r.target.operationId === target.operationId,
  );
  if (previous) validateRecord(previous, target, valid.goal);
  return {
    ...state,
    records: [
      ...state.records.filter(
        (r) => r.target.operationId !== target.operationId,
      ),
      valid,
    ],
  };
}
/** An abandoned lock is intentionally not stolen: the operator must establish
 * that the former process has exited before removing the empty lock directory.
 * Atomic rename + file and directory fsync make the last intent durable. */
export class FilePeopleJournal implements PeopleStore {
  private held = false;
  constructor(private readonly directory: string) {}
  private async directoryReady() {
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const info = await lstat(this.directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.mode & 0o077 ||
      info.uid !== process.getuid?.()
    )
      throw new Error("journal");
  }
  private get path() {
    return join(this.directory, "journal.json");
  }
  private async read(): Promise<State> {
    await this.directoryReady();
    let raw: string;
    try {
      raw = await privateText(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        // A migrated journal must not silently become a fresh installation.
        // A leftover archive proves there was durable state to reconcile.
        try {
          await lstat(join(this.directory, "journal.v1.json"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return empty();
        }
      }
      throw new Error("journal");
    }
    try {
      return decode(JSON.parse(raw));
    } catch (error) {
      if (error instanceof LegacyPeopleJournalError) throw error;
      throw new Error("journal");
    }
  }
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.held) throw new Error("busy");
    await this.directoryReady();
    const lock = join(this.directory, "operation.lock");
    await mkdir(lock, { mode: 0o700 });
    this.held = true;
    try {
      return await run();
    } finally {
      this.held = false;
      await rmdir(lock);
    }
  }
  private async write(state: State) {
    await this.writePrivate(this.path, JSON.stringify(decode(state)));
  }
  private async writePrivate(path: string, data: string, archive = false) {
    if (!this.held) throw new Error("journal");
    if (Buffer.byteLength(data) > MAX_BYTES) throw new Error("journal");
    const temp = join(this.directory, `.${randomUUID()}.tmp`);
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
      if (archive)
        await link(temp, path); // never overwrite an archive
      else await rename(temp, path);
      const dir = await open(this.directory, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } finally {
      await rm(temp, { force: true });
    }
  }
  /** Explicit offline migration under the same exclusive journal lock. Archive
   * the exact v1 bytes before atomically replacing the active file. A crash
   * between writes can retry only against the identical archived bytes. */
  async migrateLegacy(
    oldDeployment: string,
    newDeployment: string,
    issuer: string,
  ) {
    await this.exclusive(async () => {
      const original = await privateText(this.path);
      const parsed = legacyStateSchema.parse(JSON.parse(original));
      const records = parsed.records.map((r) =>
        migrateLegacyRecord(r, oldDeployment, newDeployment),
      );
      const confirmations: Record<string, string> = {};
      const prefix = "signout:" + oldDeployment + ":";
      for (const [key, revision] of Object.entries(parsed.confirmations)) {
        const subject = key.slice(prefix.length);
        if (
          !key.startsWith(prefix) ||
          !subject.startsWith("cognito:" + issuer + "#") ||
          !z.uuid().safeParse(subject.slice(issuer.length + 9)).success ||
          !/^[a-f0-9]{64}$/u.test(revision)
        )
          throw new Error("journal");
        confirmations["signout:" + newDeployment + ":" + subject] = revision;
      }
      const state = decode({ version: 2, records, confirmations });
      const archive = join(this.directory, "journal.v1.json");
      try {
        if ((await privateText(archive)) !== original)
          throw new Error("journal");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await this.writePrivate(archive, original, true);
      }
      await this.write(state);
    });
  }
  async records() {
    return structuredClone((await this.read()).records);
  }
  async load(id: string) {
    return (
      (await this.records()).find((r) => r.target.operationId === id) ?? null
    );
  }
  async save(record: PeopleRecord) {
    await this.write(update(await this.read(), record));
  }
  async confirmed(key: string, revision: string) {
    return (await this.read()).confirmations[key] === revision;
  }
  async confirm(key: string, revision: string) {
    const state = await this.read();
    await this.write({
      ...state,
      confirmations: { ...state.confirmations, [key]: revision },
    });
  }
}
export class MemoryPeopleJournal implements PeopleStore {
  private state = empty();
  private held = false;
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.held) throw new Error("busy");
    this.held = true;
    try {
      return await run();
    } finally {
      this.held = false;
    }
  }
  async records() {
    return structuredClone(this.state.records);
  }
  async load(id: string) {
    return (
      (await this.records()).find((r) => r.target.operationId === id) ?? null
    );
  }
  async save(record: PeopleRecord) {
    if (!this.held) throw new Error("journal");
    this.state = structuredClone(update(this.state, record));
  }
  async confirmed(key: string, revision: string) {
    return this.state.confirmations[key] === revision;
  }
  async confirm(key: string, revision: string) {
    if (!this.held) throw new Error("journal");
    this.state.confirmations[key] = revision;
  }
}
