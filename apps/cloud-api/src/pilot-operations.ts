import { installSharedHttpAdmission } from "./shared-http-admission.ts";
import type { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";
/**
 * Mac pilot operations (#53): write admission, disk-space pause, bounded
 * diagnostics counters and the loopback-only operator listener.
 *
 * The public listener is reachable through the Cloudflare tunnel, whose
 * connector also connects from 127.0.0.1, so "loopback" alone no longer
 * proves a request came from the Producer's own laptop. Operator endpoints
 * therefore live on a separate port that the tunnel never targets, and that
 * listener additionally refuses any proxy or Cloudflare header.
 */
import { lstat, open, statfs } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PilotQueueCancelSchema } from "@research-video/contracts";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthoringAnswer } from "./front-door/handover.ts";
import type { BrowserAuth } from "./browser-auth/routes.ts";

import Fastify, { type FastifyInstance } from "fastify";

import { pilotBackupGateIsActive } from "@research-video/db-cloud";

export class PilotWritesPausedError extends Error {
  readonly statusCode = 507;
  readonly code = "host_disk_low";
  constructor() {
    super(
      "Saving is paused because the host laptop is nearly out of disk space. Reading still works.",
    );
  }
}

/** Free-space probe for the volume that holds transcripts (and usually PostgreSQL). */
export class DiskSpaceMonitor {
  private cached: { at: number; freeBytes: number } | undefined;
  constructor(
    private readonly path: string,
    private readonly pauseBelowBytes: number,
    private readonly now: () => number = Date.now,
    private readonly probe: (path: string) => Promise<number> = async (p) => {
      const info = await statfs(p);
      return Number(info.bavail) * Number(info.bsize);
    },
    private readonly cacheMs = 15_000,
  ) {}

  async freeBytes(): Promise<number> {
    const at = this.now();
    if (this.cached && at - this.cached.at < this.cacheMs)
      return this.cached.freeBytes;
    const freeBytes = await this.probe(this.path);
    this.cached = { at, freeBytes };
    return freeBytes;
  }

  async paused(): Promise<boolean> {
    try {
      return (await this.freeBytes()) < this.pauseBelowBytes;
    } catch {
      // An unreadable volume is not evidence that a write can succeed.
      return true;
    }
  }

  get thresholdBytes(): number {
    return this.pauseBelowBytes;
  }
}

/** Tracks admitted writes so a backup can drain them, and refuses new ones when unsafe. */
export class PilotWriteGate {
  inFlightWrites = 0;
  constructor(
    readonly objectRoot: string,
    private readonly disk?: DiskSpaceMonitor,
  ) {}

  writesBlocked(): Promise<boolean> {
    return pilotBackupGateIsActive(this.objectRoot);
  }

  async diskPaused(): Promise<boolean> {
    return this.disk ? this.disk.paused() : false;
  }

  async status() {
    return {
      writesBlocked: await this.writesBlocked(),
      inFlightWrites: this.inFlightWrites,
      diskPaused: await this.diskPaused(),
    };
  }
}

type CounterName =
  | "signedOut"
  | "forbidden"
  | "accessDenied"
  | "callbackFailed"
  | "writesPaused"
  | "serverErrors";

/** Bounded, process-lifetime counters. No user identifiers, URLs or tokens are kept. */
export class OperatorCounters {
  readonly startedAt: string;
  private readonly counts: Record<CounterName, number> = {
    signedOut: 0,
    forbidden: 0,
    accessDenied: 0,
    callbackFailed: 0,
    writesPaused: 0,
    serverErrors: 0,
  };
  private readonly lastAt: Partial<Record<CounterName, string>> = {};

  constructor(private readonly now: () => Date = () => new Date()) {
    this.startedAt = now().toISOString();
  }

  record(statusCode: number, routeUrl: string, errorCode?: string): void {
    let name: CounterName | undefined;
    if (statusCode === 401) name = "signedOut";
    else if (statusCode === 403)
      name = errorCode === "access_denied" ? "accessDenied" : "forbidden";
    else if (statusCode === 400 && routeUrl.startsWith("/auth/callback"))
      name = "callbackFailed";
    else if (statusCode === 507 || statusCode === 503) name = "writesPaused";
    else if (statusCode >= 500) name = "serverErrors";
    if (!name) return;
    this.counts[name] = Math.min(
      this.counts[name] + 1,
      Number.MAX_SAFE_INTEGER,
    );
    this.lastAt[name] = this.now().toISOString();
  }

  snapshot() {
    return {
      startedAt: this.startedAt,
      counts: { ...this.counts },
      lastAt: { ...this.lastAt },
    };
  }
}

export const proxyHeaderPattern =
  /^(?:x-forwarded(?:-|$)|forwarded(?:-|$)|cf-|cloudflare-|x-real-ip$|via$)/iu;

export function guardPilotRelease(
  app: FastifyInstance,
  path: string | undefined,
) {
  const pending = async () => {
    if (!path) return false;
    return lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
  };
  if (path) {
    // Browser session refreshes can write on GET, so hold all public traffic
    // until the updater commits, while leaving the operator listener alone.
    app.addHook("onRequest", async (_request, reply) => {
      if (await pending())
        return reply.code(503).send({ error: { code: "pilot_updating" } });
    });
  }
  return pending;
}

/** Explicitly provisioned owner-only file, never the browser controls token
 * or the Cognito client secret. No fallback to environment credentials. */
export async function readPilotPeopleToken(path: string): Promise<string> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > 256
    )
      throw new Error("Invalid private people token file.");
    const bytes = await file.readFile();
    if (bytes.length > 256)
      throw new Error("Invalid private people token file.");
    const token = bytes.toString("utf8").trim();
    if (!/^[A-Za-z0-9_-]{43,128}$/u.test(token))
      throw new Error("Invalid private people token.");
    return token;
  } finally {
    await file.close();
  }
}

const peoplePath = "/__operator/people";
const queuePath = "/__operator/transcription-queue";
const peopleBinding = z.object({
  issuer: z.string().max(512),
  publicOrigin: z.string().max(512),
  protocol: z.literal(2),
  producerSubject: z.string().max(512),
});
const peopleProject = peopleBinding.extend({ projectId: z.uuid() });
const peopleTarget = peopleProject.extend({ subject: z.string().max(512) });
const peopleRequest = z.discriminatedUnion("action", [
  peopleBinding.extend({ action: z.literal("projects") }).strict(),
  peopleProject.extend({ action: z.literal("roster") }).strict(),
  peopleTarget.extend({ action: z.literal("inspect") }).strict(),
  peopleTarget
    .extend({
      action: z.enum(["grant", "remove", "permission"]),
      canStartProjects: z.boolean().optional(),
      wholeAccount: z.literal(true).optional(),
      expectedRevision: z.string().min(1).max(256),
      role: z.enum(["editor", "researcher", "viewer"]),
    })
    .strict(),
]);
const queueBinding = peopleBinding;
const queueRequest = z.discriminatedUnion("action", [
  queueBinding.extend({ action: z.literal("list") }).strict(),
  queueBinding
    .extend(PilotQueueCancelSchema.shape)
    .extend({ action: z.literal("cancel") })
    .strict(),
]);
export type PilotPeopleOperator = {
  token: string;
  issuer: string;
  publicOrigin: string;
  protocol: 2;
  producerSubject: string;
  catalog: Pick<
    SharedProjectCatalog,
    | "pilotPeopleProjects"
    | "pilotPeopleRoster"
    | "pilotPeopleState"
    | "changePilotPerson"
  >;
  queue?: Pick<
    SharedProjectCatalog,
    "pilotTranscriptionQueue" | "cancelPilotTranscription"
  >;
  sessions: Pick<BrowserAuth, "invalidateSubject">;
  releasePending?: () => Promise<boolean>;
};
const tokenDigest = (token: string) =>
  createHash("sha256").update(token).digest();
export function scopedSubject(issuer: string, subject: string) {
  const prefix = `cognito:${issuer}#`;
  return (
    subject.startsWith(prefix) &&
    z.uuid().safeParse(subject.slice(prefix.length)).success
  );
}

/**
 * A loopback-only operator listener for `pilot status`, backups and drills.
 * Never point the tunnel at this port.
 */
export function createOperatorApi(options: {
  sharedAdmission?: SharedProcessAdmission;
  port: number;
  gate?: PilotWriteGate;
  counters: OperatorCounters;
  disk?: DiskSpaceMonitor;
  publicOrigin?: string;
  /** The tunnel-facing port this process serves, so the tunnel can verify it. */
  publicPort?: number;
  pilotPublicAuthMode?: "vera" | undefined;
  release?: string;
  /** #287: a signed question to Authoring, made with the secret in use here. */
  checkAuthoring?: () => Promise<AuthoringAnswer>;
  checkDatabase?: () => Promise<unknown>;
  people?: PilotPeopleOperator;
}): FastifyInstance {
  const app = Fastify({ logger: false });
  if (options.sharedAdmission)
    installSharedHttpAdmission(app, options.sharedAdmission);
  const allowedHosts = new Set([
    `127.0.0.1:${options.port}`,
    `localhost:${options.port}`,
    `[::1]:${options.port}`,
  ]);
  app.addHook("onRequest", async (request, reply) => {
    const proxied = Object.keys(request.headers).some((name) =>
      proxyHeaderPattern.test(name.toLowerCase()),
    );
    // Host allowlist defeats DNS rebinding from a page in the Producer's browser.
    if (
      proxied ||
      !allowedHosts.has(request.headers.host ?? "") ||
      (request.method !== "GET" &&
        !(
          options.people &&
          options.gate &&
          request.method === "POST" &&
          (request.url === peoplePath ||
            (options.people.queue && request.url === queuePath))
        ))
    )
      return reply.code(404).send({ error: { code: "not_found" } });
  });
  if (options.people && options.gate) {
    const people = options.people;
    const gate = options.gate;
    if (
      !scopedSubject(people.issuer, people.producerSubject) ||
      !/^[A-Za-z0-9_-]{43,128}$/u.test(people.token)
    )
      throw new Error("Invalid private people operator configuration.");
    const expected = tokenDigest(people.token);
    const privateRequest = (
      headers: import("node:http").IncomingHttpHeaders,
    ) => {
      const supplied = headers["x-vera-people-token"];
      return !(
        headers.origin !== undefined ||
        headers.cookie !== undefined ||
        headers.authorization !== undefined ||
        Object.keys(headers).some((name) => name.startsWith("sec-fetch-")) ||
        typeof supplied !== "string" ||
        !timingSafeEqual(tokenDigest(supplied), expected)
      );
    };
    app.post(peoplePath, { bodyLimit: 4096 }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!privateRequest(request.headers))
        return reply.code(404).send({ error: { code: "not_found" } });
      const parsed = peopleRequest.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: { code: "invalid_target" } });
      const input = parsed.data;
      if (
        input.issuer !== people.issuer ||
        input.publicOrigin !== people.publicOrigin ||
        input.protocol !== people.protocol ||
        input.producerSubject !== people.producerSubject ||
        ("subject" in input && !scopedSubject(people.issuer, input.subject))
      )
        return reply.code(403).send({ error: { code: "invalid_target" } });
      try {
        if (input.action === "projects")
          return await people.catalog.pilotPeopleProjects(
            people.producerSubject,
          );
        if (input.action === "roster")
          return await people.catalog.pilotPeopleRoster(
            people.producerSubject,
            input.projectId,
          );
        if (input.action === "inspect")
          return await people.catalog.pilotPeopleState(
            people.producerSubject,
            input.projectId,
            input.subject,
          );
        if (
          (await people.releasePending?.()) ||
          (await gate.writesBlocked()) ||
          (await gate.diskPaused())
        )
          return reply.code(503).send({ error: { code: "writes_paused" } });
        gate.inFlightWrites++;
        try {
          if ((await gate.writesBlocked()) || (await people.releasePending?.()))
            return reply.code(503).send({ error: { code: "writes_paused" } });
          const state = await people.catalog.changePilotPerson({
            producerSubject: people.producerSubject,
            projectId: input.projectId,
            subject: input.subject,
            action: input.action,
            role: input.role,
            expectedRevision: input.expectedRevision,
            ...(input.canStartProjects === undefined
              ? {}
              : { canStartProjects: input.canStartProjects }),
            ...(input.wholeAccount
              ? {
                  wholeAccount: true,
                  onShutOut: (generation: number) =>
                    people.sessions.invalidateSubject(
                      input.subject,
                      generation,
                    ),
                }
              : {}),
          });
          people.sessions.invalidateSubject(state.subject, state.generation);
          return state;
        } finally {
          gate.inFlightWrites--;
        }
      } catch (error) {
        const code = (error as { statusCode?: number }).statusCode;
        return reply.code(code === 403 || code === 409 ? code : 503).send({
          error: {
            code:
              code === 403
                ? "protected"
                : code === 409
                  ? "conflict"
                  : "unavailable",
          },
        });
      }
    });
    const queue = people.queue;
    if (queue)
      app.post(queuePath, { bodyLimit: 4096 }, async (request, reply) => {
        reply.header("cache-control", "no-store");
        if (!privateRequest(request.headers))
          return reply.code(404).send({ error: { code: "not_found" } });
        const parsed = queueRequest.safeParse(request.body);
        if (!parsed.success)
          return reply.code(400).send({ error: { code: "invalid_target" } });
        const { issuer, publicOrigin, protocol, producerSubject, ...input } =
          parsed.data;
        if (
          issuer !== people.issuer ||
          publicOrigin !== people.publicOrigin ||
          protocol !== people.protocol ||
          producerSubject !== people.producerSubject
        )
          return reply.code(403).send({ error: { code: "invalid_target" } });
        try {
          if (input.action === "list")
            return await queue.pilotTranscriptionQueue(people.producerSubject);
          if (
            (await people.releasePending?.()) ||
            (await gate.writesBlocked()) ||
            (await gate.diskPaused())
          )
            return reply.code(503).send({ error: { code: "writes_paused" } });
          gate.inFlightWrites++;
          try {
            if (
              (await gate.writesBlocked()) ||
              (await people.releasePending?.()) ||
              (await gate.diskPaused())
            )
              return reply.code(503).send({ error: { code: "writes_paused" } });
            const { action: _action, ...command } = input;
            return await queue.cancelPilotTranscription(
              people.producerSubject,
              command,
            );
          } finally {
            gate.inFlightWrites--;
          }
        } catch (error) {
          const e = error as { statusCode?: number; code?: string };
          const code = e.code === "55P03" ? 409 : e.statusCode;
          return reply.code(code === 403 || code === 409 ? code : 503).send({
            error: {
              code:
                code === 403
                  ? "protected"
                  : code === 409
                    ? "conflict"
                    : "unavailable",
            },
          });
        }
      });
  }
  app.get("/health", async (_request, reply) => {
    try {
      await options.checkDatabase?.();
    } catch {
      return reply.code(503).send({ status: "catalog_unavailable" });
    }
    return {
      service: "cloud-api-operator",
      status: "ok",
      timestamp: new Date().toISOString(),
    };
  });
  app.get("/__maintenance/status", async () =>
    options.gate
      ? options.gate.status()
      : { writesBlocked: false, inFlightWrites: 0, diskPaused: false },
  );
  app.get("/__operator/diagnostics", async () => ({
    pid: process.pid,
    node: process.version,
    publicOrigin: options.publicOrigin ?? null,
    pilotPublicAuthMode: options.pilotPublicAuthMode ?? null,
    publicPort: options.publicPort ?? null,
    release: options.release ?? null,
    ...(options.checkAuthoring
      ? { authoring: await options.checkAuthoring() }
      : {}),
    process: options.counters.snapshot(),
    maintenance: options.gate ? await options.gate.status() : null,
    disk: options.disk
      ? {
          freeBytes: await options.disk.freeBytes().catch(() => null),
          pauseBelowBytes: options.disk.thresholdBytes,
        }
      : null,
  }));
  return app;
}
