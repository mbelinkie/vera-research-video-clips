/**
 * Write, storage and concurrency limits per person and per project (#278, M2).
 *
 * A request is admitted before its body is read or its handler starts, so a
 * refusal creates no version and no job. A project is charged only for someone
 * who may write to it; anyone else could otherwise use up a project they
 * cannot open.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Transform, pipeline } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { AuthenticationError, AuthorizationError } from "@research-video/auth";
import {
  CatalogProjectArchivedError,
  type SharedProjectCatalog,
} from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import {
  describeWait,
  InFlightLimit,
  RollingLimit,
  usageLimits,
  type WriteLimits,
} from "./usage-limits.ts";

export const libraryImportRoute = "/api/projects/:projectId/library/imports";

const changes = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Research sends these automatically on visits and refreshes. Keep the
// same rolling ceilings for them without spending a person's or project's
// save allowance. Storage and running places stay shared.
const backgroundPosts = new Set([
  "/api/projects/:projectId/opened",
  "/api/projects/:projectId/library/seen",
]);
// POST carries the query and known revisions. This is the Sources page read.
const sourcesList = "/api/projects/:projectId/sources/keyword-hits";

export class UsageLimitError extends Error {
  readonly statusCode = 429;
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
  }
}

type Work = {
  releases: (() => void)[];
  handlerRunning: boolean;
  /** The handler settled, or a reply was sent without reaching it. */
  workEnded: boolean;
  /** The response was delivered, or the client is gone. */
  transportEnded: boolean;
  /** Ends a wait for a place when the client leaves. */
  leave?: (() => void) | undefined;
  /** Already admitted before the maintenance lock. */
  personPlace?: string;
};
const work = new WeakMap<FastifyRequest, Work>();

/** The signed-in account whose running place this request already holds. */
export const requestPersonPlace = (request: FastifyRequest) =>
  work.get(request)?.personPlace;

/** Runs `release` once the request's own work has really ended. */
export function onWorkEnd(request: FastifyRequest, release: () => void) {
  const state = work.get(request);
  if (!state) throw new Error("Request work is not tracked");
  state.releases.push(release);
}

const releaseAll = (state: Work) => {
  for (const release of state.releases.splice(0)) release();
};
/** Gives the places back now, for a request that lives on as a connection. */
export function endTurn(request: FastifyRequest) {
  const state = work.get(request);
  if (state) releaseAll(state);
}

const clientLeft = () =>
  Object.assign(new Error("The client disconnected."), {
    statusCode: 400,
    code: "client_disconnected",
  });

type Charge = {
  person: string;
  project?: string;
  /** 0 for a read, which uses a running place but no change allowance. */
  writes: number;
  bodyBytes: number;
  /** Body bytes already charged that stored bytes may still use. */
  credit: number;
  refusal?: UsageLimitError;
  deferredImport?: boolean;
};

export class UsageControl {
  private readonly charges = new WeakMap<FastifyRequest, Charge>();
  private readonly running = new InFlightLimit();
  private readonly counts: Record<"person" | "project", RollingLimit>;
  private readonly listCounts: Record<"person" | "project", RollingLimit>;
  private readonly backgroundCounts: Record<"person" | "project", RollingLimit>;
  private readonly bytes: Record<"person" | "project", RollingLimit>;
  private readonly typing: RollingLimit;
  private readonly importLookups: RollingLimit;

  /** A person's key is the account's `externalSubject`: the one name for them
   * that the front door knows before it asks the database anything (#890). */
  constructor(
    private readonly limits: WriteLimits = usageLimits.writes,
    now: () => number = Date.now,
  ) {
    const pair = (limit: WriteLimits["count"]) => ({
      person: new RollingLimit(limit.perPerson, limit.windowMs, now),
      project: new RollingLimit(limit.perProject, limit.windowMs, now),
    });
    this.counts = pair(limits.count);
    this.backgroundCounts = pair(limits.count);
    this.listCounts = pair(limits.count);
    this.bytes = pair(limits.bytes);
    this.importLookups = new RollingLimit(
      limits.count.perPerson,
      limits.count.windowMs,
      now,
    );
    const { perPerson, windowMs } = limits.typing;
    this.typing = new RollingLimit(perPerson, windowMs, now);
  }

  private check(
    scope: "person" | "project",
    key: string,
    writes: number,
    bytes: number,
    counts = this.counts,
  ) {
    const who = scope === "person" ? "You have" : "This project has";
    const countWait = counts[scope].waitMs(key, writes);
    if (countWait > 0 && counts === this.listCounts)
      throw new UsageLimitError(
        `${scope}_read_limit`,
        "Too many requests are still running. Try again shortly.",
        Math.ceil(countWait / 1000),
      );
    if (countWait > 0)
      throw new UsageLimitError(
        `${scope}_write_limit`,
        `${who} made too many changes in a short time. This one was not saved. Try again in ${describeWait(countWait)}.`,
        Math.ceil(countWait / 1000),
      );
    const byteWait = this.bytes[scope].waitMs(key, bytes);
    if (byteWait > 0)
      throw new UsageLimitError(
        `${scope}_storage_limit`,
        `${who} reached the daily upload limit. This was not saved. Try again in ${describeWait(byteWait)}.`,
        Math.ceil(byteWait / 1000),
      );
  }

  private enter(
    request: FastifyRequest,
    keys: (readonly ["person" | "project", string])[],
  ) {
    if (!keys.length) return;
    const release = this.running.enter(
      keys.map(([scope, key]) => [
        `${scope}:${key}`,
        scope === "person"
          ? this.limits.inFlight.perPerson
          : this.limits.inFlight.perProject,
      ]),
    );
    if (typeof release === "string")
      throw new UsageLimitError(
        release.startsWith("person:") ? "person_busy" : "project_busy",
        "Too many changes are still being saved. This one was not saved. Try again shortly.",
        5,
      );
    onWorkEnd(request, release);
  }

  /** Admits one change. `project` must already be proven writable. */
  admit(
    request: FastifyRequest,
    input: {
      person: string;
      project?: string | undefined;
      bytes?: number;
      deferredImport?: boolean;
    },
  ) {
    const { person, project, deferredImport = false } = input;
    const bytes = input.bytes ?? 0;
    const post =
      request.method === "POST" ? request.routeOptions.url : undefined;
    const counts =
      post === sourcesList
        ? this.listCounts
        : post && backgroundPosts.has(post)
          ? this.backgroundCounts
          : this.counts;
    const scopes: (readonly ["person" | "project", string])[] = [
      ["person", person],
      ...(project ? [["project", project] as const] : []),
    ];
    if (deferredImport) {
      const wait = this.importLookups.waitMs(person);
      if (wait > 0)
        throw new UsageLimitError(
          "library_import_lookup_limit",
          `Too many Library copy requests. Try again in ${describeWait(wait)}.`,
          Math.ceil(wait / 1000),
        );
    } else {
      for (const [scope, key] of scopes)
        this.check(scope, key, 1, bytes, counts);
    }
    this.enter(
      request,
      scopes.filter(
        ([scope, key]) =>
          scope !== "person" || requestPersonPlace(request) !== key,
      ),
    );
    if (deferredImport) this.importLookups.add(person);
    else
      for (const [scope, key] of scopes) {
        counts[scope].add(key);
        this.bytes[scope].add(key, bytes);
      }
    this.charges.set(request, {
      person,
      ...(project ? { project } : {}),
      writes: deferredImport ? 0 : 1,
      bodyBytes: bytes,
      credit: deferredImport ? 0 : bytes,
      deferredImport,
    });
  }

  /** For routes that learn the project only after their own access check. */
  attachProject(request: FastifyRequest, project: string) {
    const charge = this.charges.get(request);
    if (!charge || charge.project) return;
    this.check("project", project, 1, charge.bodyBytes);
    this.enter(request, [["project", project]]);
    this.counts.project.add(project);
    this.bytes.project.add(project, charge.bodyBytes);
    charge.project = project;
  }

  /**
   * Takes one running place for a request, reads included,
   * after a wait if the person has none left: a busy page is slowed, not broken.
   */
  async takePlace(
    request: FastifyRequest,
    person: string,
    scope: "person" | "project" | "access" = "person",
    key = person,
  ) {
    const state = work.get(request);
    if (!state) throw new Error("Request work is not tracked");
    const { inFlight, waiting } = this.limits;
    const release = await this.running.enterInTurn(
      `${scope}:${key}`,
      scope === "project"
        ? inFlight.perProject
        : scope === "person"
          ? inFlight.perPerson
          : usageLimits.ingress[scope],
      `${scope}:${person}`,
      waiting.perPerson,
      (leave) => (state.leave = leave),
    );
    state.leave = undefined;
    if (release === "full")
      throw new UsageLimitError(
        scope === "project" ? "project_busy" : "person_busy",
        changes.has(request.method)
          ? "Too many requests are still running. This one was not saved. Try again shortly."
          : "Too many requests are still running. Try again shortly.",
        5,
      );
    if (release === "left") throw clientLeft();
    if (state.transportEnded) {
      release();
      throw clientLeft();
    }
    onWorkEnd(request, release);
    if (scope === "person") state.personPlace = key;
  }

  private spend(scope: "person" | "project", key: string, charge: Charge) {
    this.check(scope, key, charge.writes, charge.bodyBytes);
    this.counts[scope].add(key, charge.writes);
    this.bytes[scope].add(key, charge.bodyBytes);
  }

  /** Charges an Authoring request that has its place. A read costs nothing.
   * `project` must already be authorized for this kind of request. */
  async charge(
    request: FastifyRequest,
    input: {
      person: string;
      project?: string | undefined;
      read: boolean;
      bytes: number;
    },
  ) {
    const { person, project, read } = input;
    const bytes = read ? 0 : input.bytes;
    const charge: Charge = {
      person,
      writes: read ? 0 : 1,
      bodyBytes: bytes,
      credit: bytes,
    };
    this.spend("person", person, charge);
    this.charges.set(request, charge);
    if (!project) return;
    await this.takePlace(request, person, "project", project);
    this.spend("project", project, charge);
    charge.project = project;
  }

  /** Milliseconds until this person's next live edit may pass, or 0: now. */
  typingWait(person: string) {
    return this.typing.take(person);
  }

  private addBytes(charge: Charge, bytes: number) {
    if (bytes <= 0) return;
    this.check("person", charge.person, 0, bytes);
    if (charge.project) this.check("project", charge.project, 0, bytes);
    this.bytes.person.add(charge.person, bytes);
    if (charge.project) this.bytes.project.add(charge.project, bytes);
  }

  /** A body that arrived without a declared length. */
  receivedBody(request: FastifyRequest, bytes: number) {
    const charge = this.charges.get(request);
    if (!charge) return;
    if (charge.deferredImport) {
      charge.bodyBytes += bytes;
      return;
    }
    this.addBytes(charge, bytes);
    charge.bodyBytes += bytes;
    charge.credit += bytes;
  }

  /** Both import variants charge one canonical batch after receipt lookup, then any dependent capture rows. */
  chargeLibraryImport(
    request: FastifyRequest,
    records: number,
    targetProjectId: string,
  ) {
    const charge = this.charges.get(request);
    if (!charge) return;
    const bytes = charge.deferredImport ? charge.bodyBytes : 0;
    const project = targetProjectId.toLowerCase();
    // Membership may have been granted after ingress checked it. This callback
    // only runs after the transaction has authorized the destination, so the
    // batch must pay that project's allowance even in that race.
    this.check("person", charge.person, records, bytes);
    this.check("project", project, records, bytes);
    if (!charge.project) {
      this.enter(request, [["project", project]]);
      charge.project = project;
    }
    this.counts.person.add(charge.person, records);
    this.bytes.person.add(charge.person, bytes);
    if (charge.project) {
      this.counts.project.add(charge.project, records);
      this.bytes.project.add(charge.project, bytes);
    }
    charge.deferredImport = false;
  }

  /** Runs a handler so that everything it stores is charged to its request. */
  async run<T>(request: FastifyRequest, action: () => Promise<T>): Promise<T> {
    const charge = this.charges.get(request);
    if (!charge) return action();
    try {
      return await storing.run((bytes) => {
        const extra = Math.max(0, bytes - charge.credit);
        try {
          this.addBytes(charge, extra);
        } catch (error) {
          charge.refusal = error as UsageLimitError;
          throw error;
        }
        charge.credit = Math.max(0, charge.credit - bytes);
      }, action);
    } catch (error) {
      // Asset code reports any failed store as "unavailable". Say why.
      throw charge.refusal ?? error;
    }
  }
}

const storing = new AsyncLocalStorage<(bytes: number) => void>();

/** The Mac's object store. Charges a request before its bytes reach disk. */
export class MeteredLocalObjectStore extends LocalTranscriptObjectStore {
  override async put(
    input: Parameters<LocalTranscriptObjectStore["put"]>[0],
  ): ReturnType<LocalTranscriptObjectStore["put"]> {
    storing.getStore()?.(input.bytes.byteLength);
    return super.put(input);
  }
}

/**
 * Tracks when a request's work has really ended. A client that disconnects
 * does not stop its handler, so leaving early must not free a slot: repeating
 * that would run unlimited work. Install before any route.
 */
export function trackRequestWork(
  app: FastifyInstance,
  usage?: UsageControl,
  trackAlso?: (request: FastifyRequest) => boolean,
) {
  const settle = (state: Work) => {
    if (!state.workEnded || !state.transportEnded || state.handlerRunning)
      return;
    releaseAll(state);
  };
  app.addHook("onRequest", async (request, reply) => {
    if (!changes.has(request.method) && !trackAlso?.(request)) return;
    // Its `close` has been and gone, so a place could never be given back.
    if (request.raw.destroyed || reply.raw.destroyed) throw clientLeft();
    const state: Work = {
      releases: [],
      handlerRunning: false,
      workEnded: false,
      transportEnded: false,
    };
    work.set(request, state);
    // Fastify runs no onResponse hook for a client that left early.
    reply.raw.once("close", () => {
      state.transportEnded = true;
      if (reply.raw.writableEnded) state.workEnded = true;
      state.leave?.();
      settle(state);
    });
  });
  // Every onRequest hook has ended here. Fastify would wait forever for the
  // body of a client that already left, and its place would never be freed.
  // This and every later preParsing hook must stay synchronous: the body parser
  // has to start listening before anything else runs.
  app.addHook("preParsing", (request, _reply, payload, done) => {
    if (work.get(request)?.transportEnded || request.raw.destroyed)
      done(clientLeft());
    else done(null, payload);
  });
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    // A static route can return nothing and reply later from a callback.
    route.handler = function (request, reply) {
      const state = work.get(request);
      if (!state) return handler.call(this, request, reply);
      const ended = () => {
        state.handlerRunning = false;
        settle(state);
      };
      state.handlerRunning = true;
      try {
        const result =
          usage && changes.has(request.method)
            ? usage.run(request, async () => handler.call(this, request, reply))
            : handler.call(this, request, reply);
        if (
          result !== reply &&
          typeof (result as PromiseLike<unknown> | undefined)?.then ===
            "function"
        )
          return Promise.resolve(result).finally(() => {
            state.workEnded = true;
            ended();
          });
        ended();
        return result;
      } catch (error) {
        state.workEnded = true;
        ended();
        throw error;
      }
    };
  });
  // Also reached when a hook or the body parser refuses the request, after
  // which the handler can never start.
  app.addHook("onSend", async (request) => {
    const state = work.get(request);
    if (!state) return;
    state.workEnded = true;
    settle(state);
  });
  app.addHook("onResponse", async (request) => {
    const state = work.get(request);
    if (!state) return;
    state.transportEnded = true;
    settle(state);
  });
}

const declaredBytes = (request: FastifyRequest) => {
  const header = request.headers["content-length"];
  return header === undefined ? undefined : Number(header);
};

/** Admits every browser change. Install after sign-in and CSRF checks. */
export function installUsageLimits(
  app: FastifyInstance,
  options: {
    usage: UsageControl;
    catalog: Pick<SharedProjectCatalog, "authorizeSourceWrite">;
    authenticate(request: FastifyRequest): Promise<AuthenticatedActor>;
    verifiedSubject?:
      ((request: FastifyRequest) => Promise<string | undefined>) | undefined;
  },
) {
  const { usage, catalog, authenticate } = options;
  app.addHook("onRequest", async (request) => {
    const route = request.routeOptions.url;
    // Signing out always works. The Chrome gateway has its own sign-in and
    // admits its captures itself.
    if (
      !changes.has(request.method) ||
      !(route?.startsWith("/api/") || route?.startsWith("/__objects/"))
    )
      return;
    let actor: AuthenticatedActor;
    try {
      actor = await authenticate(request);
    } catch (error) {
      if (!(error instanceof AuthenticationError)) throw error;
      // Signed in without a profile yet. The route decides what is allowed.
      const identity = await options.verifiedSubject?.(request);
      if (identity)
        usage.admit(request, {
          person: identity,
          bytes: declaredBytes(request) ?? 0,
        });
      return;
    }
    const { projectId } = (request.params ?? {}) as { projectId?: unknown };
    let project = z.uuid().safeParse(projectId).data?.toLowerCase();
    if (project)
      try {
        await catalog.authorizeSourceWrite(actor, project);
      } catch (error) {
        // This only decides whom to charge. A member of an archived project may
        // still restore it, delete it or leave: the route decides (#286).
        if (error instanceof AuthorizationError) project = undefined;
        else if (!(error instanceof CatalogProjectArchivedError)) throw error;
      }
    usage.admit(request, {
      person: actor.externalSubject,
      project,
      bytes: declaredBytes(request) ?? 0,
      deferredImport: route === libraryImportRoute,
    });
  });
  const counted = new WeakMap<FastifyRequest, { bytes: number }>();
  app.addHook("preParsing", (request, _reply, payload, done) => {
    if (!changes.has(request.method) || declaredBytes(request) !== undefined)
      return done(null, payload);
    const total = { bytes: 0 };
    counted.set(request, total);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        total.bytes += chunk.length;
        next(null, chunk);
      },
    });
    pipeline(payload, counter, () => undefined);
    done(null, counter);
  });
  app.addHook("preValidation", async (request) => {
    const total = counted.get(request);
    if (total) usage.receivedBody(request, total.bytes);
  });
}

/**
 * Slots for one kind of costly media work. Returns false when the person, the
 * project or the host is full. Call it only after the write is authorized.
 */
export function mediaSlots(limits = usageLimits.media) {
  const running = new InFlightLimit();
  return (request: FastifyRequest, person: string, project: string) => {
    const release = running.enter([
      ["total", limits.total],
      [`person:${person}`, limits.perPerson],
      [`project:${project.toLowerCase()}`, limits.perProject],
    ]);
    if (typeof release === "string") return false;
    onWorkEnd(request, release);
    return true;
  };
}
