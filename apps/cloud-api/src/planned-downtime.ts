import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
  PlannedDowntimeNoticeSchema,
  PlannedDowntimeRequestSchema,
  type AuthenticatedActor,
  type PlannedDowntimeNotice,
  type PlannedDowntimeProjection,
} from "@research-video/contracts";
import {
  ensurePrivateDir,
  writeState,
} from "../../../scripts/pilot-host/files.ts";

const StoredNotice = z.strictObject({
  version: z.literal(1),
  notice: PlannedDowntimeNoticeSchema.nullable(),
});
const unavailable = () =>
  Object.assign(new Error("Planned downtime notice is unavailable."), {
    statusCode: 503,
    code: "notice_unavailable",
  });
const denied = () =>
  Object.assign(new Error("Request not permitted."), {
    statusCode: 403,
    code: "forbidden",
  });

/** One API process owns this private, host-global operational state. */
export class PlannedDowntime {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly home: string,
    private readonly adminSubject: string | undefined,
    private readonly now: () => number = Date.now,
  ) {
    if (!isAbsolute(home) || resolve(home) !== home) throw unavailable();
  }

  private canManage(actor: AuthenticatedActor): boolean {
    return Boolean(
      this.adminSubject &&
      actor.userId &&
      actor.externalSubject === this.adminSubject,
    );
  }

  private async path() {
    // Do not accept symlink aliases, foreign ownership, or public state.
    const directory = join(this.home, "state");
    for (const path of [this.home, directory]) {
      if (path === directory) await ensurePrivateDir(path);
      const info = await lstat(path);
      if (
        !info.isDirectory() ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid()) ||
        (await realpath(path)) !== path
      )
        throw unavailable();
    }
    return join(directory, "planned-downtime.json");
  }

  private async read(): Promise<PlannedDowntimeNotice | null> {
    const path = await this.path();
    let file;
    try {
      file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw unavailable();
    }
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid()) ||
        info.size > 8192
      )
        throw unavailable();
      return StoredNotice.parse(JSON.parse(await file.readFile("utf8"))).notice;
    } finally {
      await file.close();
    }
  }

  async project(actor: AuthenticatedActor): Promise<PlannedDowntimeProjection> {
    const canManage = this.canManage(actor);
    try {
      const notice = await this.read();
      return {
        canManage,
        notice:
          notice && Date.parse(notice.endsAt) > this.now() ? notice : null,
      };
    } catch {
      return { canManage, notice: null, unavailable: true };
    }
  }

  private mutate(
    actor: AuthenticatedActor,
    next: () => PlannedDowntimeNotice | null,
  ) {
    if (!this.canManage(actor)) throw denied();
    const result = this.queue.then(async () => {
      const notice = next();
      try {
        await this.read(); // Never silently overwrite malformed/unsafe state.
        await writeState(await this.path(), { version: 1, notice });
      } catch {
        throw unavailable();
      }
      return { canManage: true, notice };
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  set(actor: AuthenticatedActor, body: unknown) {
    return this.mutate(actor, () => {
      const input = PlannedDowntimeRequestSchema.parse(body);
      const ends = Date.parse(input.endsAt);
      if (!Number.isFinite(ends) || ends <= this.now()) {
        throw Object.assign(new Error("Choose a future end time."), {
          statusCode: 400,
          code: "invalid_notice_time",
        });
      }
      return {
        revision: randomUUID(),
        message: input.message,
        endsAt: new Date(ends).toISOString(),
      };
    });
  }

  remove(actor: AuthenticatedActor) {
    return this.mutate(actor, () => null);
  }
}
