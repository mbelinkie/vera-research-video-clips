// The front door's Authoring adapter (#287): an explicit list of addresses, one
// gate for requests and live connections alike, and a signed statement of who is
// asking. See docs/design/287-front-door.md.
import {
  request as httpRequest,
  ServerResponse,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SharedProcessAdmission } from "../../../../scripts/pilot-host/shared-process-admission.ts";
import { enterSharedHttp } from "../shared-http-admission.ts";
import { InFlightLimit, usageLimits } from "../usage-limits.ts";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type { OwnProjectMembership } from "@research-video/contracts";
import { constantEqual, digestSecret } from "../browser-auth/flow.ts";
import type {
  FrontDoorSession,
  FrontDoorSessions,
  SignOutHandler,
} from "../browser-auth/routes.ts";
import { isResearchPageFile } from "./web-app.ts";
import { accessIdentity } from "../cloudflare-access.ts";
import type { PublicClientKey } from "../public-client-limit.ts";
import { isSavedPageDownload } from "../saved-pages.ts";
import { endTurn, type UsageControl } from "../usage-control.ts";
import {
  isLookup,
  matchAuthoringAddress,
  type MatchedAddress,
} from "./addresses.ts";
import { isAuthoringGated, needsNamedAuthoringSession } from "./gate.ts";
import {
  ANSWER_HEADER,
  authoringSessionId,
  FRONT_DOOR_HEADER,
  isAuthoringAnswer,
  SESSION_ENDED_PATH,
  signHandover,
} from "./handover.ts";
import {
  joinLiveConnection,
  refuseUpgrade,
  type LiveConnection,
} from "./socket.ts";

export type AuthoringFrontDoorOptions = {
  /** Authoring's own loopback port. The host is never configurable. */
  port: number;
  secret: string;
  /** Q6: off until milestone 5. */
  throughTunnel: boolean;
  /** #1191: immutable startup list of canonical catalog account IDs. */
  people?: readonly string[];
  sessions: FrontDoorSessions;
  sharedSignOut?: SignOutHandler;
  sharedAdmission?: SharedProcessAdmission;
  catalog: Pick<SharedProjectCatalog, "getOwnMembership">;
  /** The same per-person and per-project budget as Research. */
  usage?: UsageControl;
  /** Saving is paused or blocked, so live editing must stop as well. */
  writesPaused?: () => Promise<boolean>;
  /** Authoring answered with this member's project: their last-used mode (#306). */
  opened?: (
    actor: FrontDoorSession["actor"],
    membership: OwnProjectMembership,
  ) => Promise<unknown>;
  /** Tests only. */
  recheckMs?: number;
};

const MAX_BODY_BYTES = 16 * 1024 * 1024 + 64 * 1024;
/** Authoring takes only two bodies above this at once, for everybody. */
const LARGE_BODY_BYTES = 512 * 1024;
const RESPONSE_TIMEOUT_MS = 120_000;
const PROBLEM_REPORTS = "/api/problem-reports";
const frontDoorRoutes = [
  "/p/:project/authoring",
  "/next/*",
  "/:file(^[a-z0-9-]+\\.(?:js|css)$)",
  "/contracts/*",
  // Named, because signing out also works while saving is paused.
  "/authoring/account/sign-out",
  "/authoring/*",
  PROBLEM_REPORTS,
];
const MAX_LIVE_PER_SESSION = 16;
/** How long Authoring has to close a connection with its own reason. */
const CLOSE_GRACE_MS = 1_000;

/** Everything else the browser sends, cookies included, stops here. */
const requestHeaders = [
  "accept",
  "content-type",
  "content-length",
  "sec-fetch-site",
  "x-vera-authoring",
  "x-vera-csrf",
  "x-vera-write-session",
  "x-vera-frame-name",
  "x-vera-frame-length",
  "x-vera-frame-offset",
];
const responseHeaders = [
  "content-type",
  "content-length",
  "content-disposition",
  "content-security-policy",
  "cache-control",
  "cross-origin-resource-policy",
  "referrer-policy",
  "x-content-type-options",
  "x-vera-library-cut",
];
const previewByteRequestHeaders = ["range", "sec-fetch-dest", "sec-fetch-mode"];
const previewByteResponseHeaders = ["accept-ranges", "content-range"];
const previewByteDestinations = new Set(["video", "audio", "image", "empty"]);

const refusal = (statusCode: number, code: string, message: string) =>
  Object.assign(new Error(message), { statusCode, code });
const notFound = () => refusal(404, "not_found", "Not found.");
const forbidden = () => refusal(403, "forbidden", "Request not permitted.");
const signedOut = () =>
  refusal(401, "authentication_required", "Sign in to continue.");
const unavailable = () =>
  refusal(503, "authoring_unavailable", "Authoring is unavailable.");
export const authoringNotAvailable = () =>
  refusal(
    403,
    "authoring_not_available",
    "Authoring is not available here yet.",
  );
// This one Authoring address also falls under Research's /api mutation rules.
export const isAuthoringProblemReport = (request: FastifyRequest) =>
  request.method === "POST" && request.routeOptions.url === PROBLEM_REPORTS;

/** A page file holds nobody's data; legacy admission needs no database read. */
export const isAuthoringPageFile = (request: FastifyRequest) =>
  matchAuthoringAddress(request.raw.method ?? "", request.raw.url ?? "")
    ?.kind === "asset";
/** These reads serve bytes that can take a long time to reach the browser. */
const researchDownloads = new Set([
  "/api/local-model-catalog/:releaseId/versions/:versionId/artifact",
  "/api/projects/:projectId/audio/:sourceId/playback",
  "/api/projects/:projectId/local-files/:sourceId/:role",
  "/api/projects/:projectId/pdfs/:sourceId/document",
  "/api/projects/:projectId/pages/:pageId/revisions/:revision/pdf-representation/artifacts/:artifactId",
  "/api/projects/:projectId/videos/:videoId/transcripts/:transcriptVersionId/artifacts/:artifactType",
  "/api/projects/:projectId/clips.csv",
  "/api/projects/:projectId/clip-comments.csv",
]);

const researchOriginals = new Set([
  "/api/projects/:projectId/stills/:itemId/assets/:role",
  "/api/projects/:projectId/library-reference-pictures/:ownerKind/:ownerId/:role",
]);

/**
 * Takes a running place before the request reaches the maintenance lock.
 * Memory, the network address and a legacy Access identity tell us whom to
 * count, never who may enter. The same places serve Research and Authoring (#890, #1052).
 */
export function authoringPlaces(
  usage: UsageControl,
  sessions: Pick<FrontDoorSessions, "known"> | undefined,
  {
    authoring,
    shared,
    publicClientKey,
  }: {
    authoring:
      | Pick<AuthoringFrontDoorOptions, "throughTunnel" | "sessions" | "people">
      | undefined;
    shared: boolean;
    publicClientKey?: PublicClientKey | undefined;
  },
) {
  const place = (request: FastifyRequest) => {
    const route = request.routeOptions.url ?? "";
    const authoringRoute =
      authoring && frontDoorRoutes.includes(route) && route !== PROBLEM_REPORTS;
    if (
      isResearchPageFile(request) ||
      (authoringRoute &&
        isAuthoringPageFile(request) &&
        !needsNamedAuthoringSession(authoring, request))
    )
      return;
    if (
      isSharedSignOut(request) ||
      (request.method === "POST" &&
        !shared &&
        ["/auth/logout", "/authoring/account/sign-out"].includes(route))
    )
      return;

    const known = sessions?.known(request);
    const access = shared && !known ? accessIdentity(request) : undefined;
    if (access) return { person: `access:${access}`, scope: "access" } as const;
    // The public site has no Access identity, so strangers share by network.
    // A paired Chrome signs in with its own key later and saves for longer, so
    // it gets a person's places and can't hold up the sign-in page.
    if (shared && !known && publicClientKey)
      return {
        person: publicClientKey(request),
        scope:
          route.startsWith("/extension/v1/") && route !== "/extension/v1/pair"
            ? "person"
            : "access",
      } as const;

    const read = request.method === "GET" || request.method === "HEAD";
    const download =
      read &&
      (isSavedPageDownload(request) ||
        researchDownloads.has(route) ||
        (researchOriginals.has(route) &&
          (request.params as { role: string }).role === "original"));
    const researchRoute =
      shared &&
      ((route.startsWith("/api/") && !download) ||
        route.startsWith("/auth/") ||
        (!read && route === "/__objects/:token"));
    if (known && (authoringRoute || researchRoute))
      return { person: known.subject, scope: "person" } as const;
  };
  return {
    tracks: (request: FastifyRequest) => place(request) !== undefined,
    async enter(request: FastifyRequest) {
      const turn = place(request);
      if (turn) await usage.takePlace(request, turn.person, turn.scope);
    },
  };
}
declare module "fastify" {
  interface FastifyContextConfig {
    sharedSignOut?: boolean;
  }
}

export const isSharedSignOut = (request: FastifyRequest) =>
  request.method === "POST" &&
  request.routeOptions.config.sharedSignOut === true;

/** The route's normal checks must pass before a request can join a sign-out. */
export function sharedSignOut(
  app: FastifyInstance,
  lifetime: SharedProcessAdmission,
  research: FrontDoorSessions | undefined,
  authoring: FrontDoorSessions | undefined,
): SignOutHandler {
  const known = new WeakMap<
    FastifyRequest,
    { key: string; subject: string; sessions: FrontDoorSessions }
  >();
  app.addHook("onRequest", async (request) => {
    if (!isSharedSignOut(request)) return;
    const sessions =
      request.routeOptions.url === "/auth/logout" ? research : authoring;
    const session = sessions?.known(request);
    if (sessions && session)
      known.set(request, {
        key: session.key,
        subject: session.subject,
        sessions,
      });
  });
  const running = new InFlightLimit();
  const revoke = async (
    session: { subject: string; sessions: FrontDoorSessions },
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    // The wait is bounded by validated sessions, one operation per session.
    // Finish revoking even if the request that started it disconnects.
    const release = await running.enterInTurn(
      session.subject,
      usageLimits.ingress.signOut,
      session.subject,
      Infinity,
      () => {},
    );
    if (typeof release !== "function")
      throw new Error("Missing sign-out place");
    try {
      const lease = await enterSharedHttp(lifetime);
      try {
        const result = await session.sessions.signOut(request, reply);
        return { result, cookies: reply.getHeader("set-cookie") };
      } finally {
        await lease.complete();
      }
    } finally {
      release();
    }
  };
  const pending = new Map<string, ReturnType<typeof revoke>>();
  return async (request, reply) => {
    const session = known.get(request);
    if (!session) throw signedOut();
    const existing = pending.get(session.key);
    if (existing) {
      const { result, cookies } = await existing;
      if (cookies) reply.header("set-cookie", cookies);
      return result;
    }
    const operation = revoke(session, request, reply);
    pending.set(session.key, operation);
    try {
      return (await operation).result;
    } finally {
      pending.delete(session.key);
    }
  };
}

/** Any other `Upgrade` request stays the ordinary request it always was. */
export const isLiveConnection = (request: IncomingMessage) =>
  request.headers.upgrade?.toLowerCase() === "websocket" &&
  matchAuthoringAddress(
    request.method ?? "",
    // The app removes this prefix from every request before routing it.
    (request.url ?? "").replace(/^\/cloud-api(?=\/)/u, ""),
  )?.kind === "live";

type Admitted = MatchedAddress & {
  known: Pick<FrontDoorSession, "key" | "lastMomentMs">;
  /** Absent only for page files and for signing out. */
  session?: FrontDoorSession;
};
type Upgrade = { socket: Duplex; head: Buffer };
const upgradeKey = Symbol("vera live connection");
type Raw = IncomingMessage & { [upgradeKey]?: Upgrade };

const csrfMatches = (request: FastifyRequest, expected: string) => {
  const supplied = request.headers["x-vera-csrf"];
  return (
    typeof supplied === "string" &&
    constantEqual(digestSecret(expected), digestSecret(supplied))
  );
};

/** Reads never extend a session by themselves when the page makes them unasked. */
const countsAsActivity = (
  method: string,
  { kind, path, project }: MatchedAddress,
  target: string,
) =>
  kind === "page" ||
  (kind === "data" &&
    !/\/access(?:\?|$)/u.test(target) &&
    !(
      method === "GET" &&
      path === `/authoring/projects/${project}/contributions`
    ));

async function wholeBody(request: FastifyRequest): Promise<Buffer> {
  const parts: Buffer[] = [];
  if (Number(request.headers["content-length"] ?? 0) > 0)
    try {
      for await (const part of request.raw) parts.push(part as Buffer);
    } catch {
      throw refusal(400, "client_disconnected", "The client disconnected.");
    }
  return Buffer.concat(parts);
}

export function registerAuthoringFrontDoor(
  app: FastifyInstance,
  options: AuthoringFrontDoorOptions,
): void {
  const { sessions, secret, port } = options;
  const authoringHost = `127.0.0.1:${port}`;
  const authoringOrigin = `http://${authoringHost}`;
  const live = new Map<
    string,
    { session: FrontDoorSession; connections: Set<LiveConnection> }
  >();

  /** Sessions Authoring has heard of, until their last moment. */
  const told = new Map<string, number>();
  const uploading = new Set<string>();
  const paused = async () => (await options.writesPaused?.()) ?? false;

  const handover = (
    kind: "http" | "upgrade",
    { known, session }: Pick<Admitted, "known" | "session">,
    method: string,
    path: string,
  ) => {
    const exact = {
      method,
      path,
      issuedAt: Date.now(),
      sessionId: authoringSessionId(known.key),
      expiresAt: known.lastMomentMs,
    };
    if (!session) return signHandover(secret, { kind: "asset", ...exact });
    told.set(known.key, known.lastMomentMs);
    return signHandover(secret, {
      kind,
      ...exact,
      personId: session.actor.userId,
      csrfToken: session.csrf,
    });
  };

  /** Tell Authoring at once; never wait for it longer than the grace. */
  const tellAuthoring = (sessionKey: string, expiresAt: number) =>
    new Promise<void>((resolve) => {
      const outgoing = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: SESSION_ENDED_PATH,
          method: "POST",
          agent: false,
          timeout: CLOSE_GRACE_MS,
          headers: {
            host: authoringHost,
            [FRONT_DOOR_HEADER]: signHandover(secret, {
              kind: "control",
              method: "POST",
              path: SESSION_ENDED_PATH,
              issuedAt: Date.now(),
              sessionId: authoringSessionId(sessionKey),
              expiresAt,
            }),
          },
        },
        (response) => {
          response.resume();
          response.once("close", () => resolve());
        },
      );
      outgoing.once("timeout", () => outgoing.destroy());
      outgoing.once("error", () => resolve());
      outgoing.end();
    });

  sessions.onEnd((key) => {
    const lastMoment = told.get(key);
    if (lastMoment !== undefined) {
      told.delete(key);
      void tellAuthoring(key, lastMoment);
    }
    const open = live.get(key);
    if (!open) return;
    live.delete(key);
    const last = setTimeout(() => {
      for (const connection of open.connections) connection.destroy();
    }, CLOSE_GRACE_MS);
    last.unref();
  });

  // Nobody makes a request when a session merely runs out, so ask.
  let checking = false;
  const recheck = setInterval(() => {
    if (checking) return;
    checking = true;
    void (async () => {
      for (const [key, until] of told) if (until < Date.now()) told.delete(key);
      if (live.size && (await paused().catch(() => true)))
        for (const { connections } of live.values())
          for (const connection of connections) connection.destroy();
      for (const { session, connections } of [...live.values()]) {
        // `false` has already ended the session, which closes everything. A
        // failed check proves nothing, so the connection may not outlive it.
        const ok = await session.check().catch(() => undefined);
        if (ok !== true)
          for (const connection of connections)
            if (ok === undefined) connection.destroy();
      }
    })().finally(() => {
      checking = false;
    });
  }, options.recheckMs ?? 5_000);
  recheck.unref();

  /** Whom to charge. Whether the request is allowed stays Authoring's decision. */
  const mayUse = async (
    session: FrontDoorSession,
    project: string,
    read: boolean,
  ) => {
    try {
      const { role } = await options.catalog.getOwnMembership(
        session.actor,
        project,
      );
      return read || role === "owner" || role === "editor";
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 403) return false;
      throw error;
    }
  };

  // Named-only sign-out is exempt from the ordinary request lease, just like
  // Research logout. Bound the additional verified lookup before taking its
  // own lease; release it before the existing durable revocation takes one.
  const signOutLookups = new InFlightLimit();
  async function findNamedSession(request: FastifyRequest) {
    if (!isSharedSignOut(request)) return sessions.find(request);
    const known = sessions.known(request);
    if (!known) return undefined;
    const release = signOutLookups.enter([
      [known.subject, usageLimits.ingress.signOut],
    ]);
    if (typeof release !== "function")
      throw refusal(429, "sign_out_busy", "Please try signing out again.");
    try {
      const lease = options.sharedAdmission
        ? await enterSharedHttp(options.sharedAdmission)
        : undefined;
      try {
        return await sessions.find(request);
      } finally {
        await lease?.complete();
      }
    } finally {
      release();
    }
  }

  /** Checks 4–9 of the design. The app's own hooks have already done 1–3. */
  async function admit(request: FastifyRequest): Promise<Admitted> {
    const method = request.raw.method ?? "";
    const upgrade = (request.raw as Raw)[upgradeKey];
    const named = needsNamedAuthoringSession(options, request)
      ? await findNamedSession(request)
      : undefined;
    if (isAuthoringGated(options, request, named?.actor.userId))
      throw authoringNotAvailable();
    const target = request.raw.url ?? "";
    const address = matchAuthoringAddress(method, target);
    if (!address || (address.kind === "live") !== Boolean(upgrade))
      throw notFound();
    const { origin } = request.headers;
    if (
      (origin !== undefined || upgrade || method !== "GET") &&
      origin !== sessions.origin
    )
      throw forbidden();
    if (address.kind === "asset") {
      const known = named ?? sessions.known(request);
      if (!known) throw signedOut();
      return { ...address, known };
    }
    // Legacy sign-out only ends access and does not wait for a provider check.
    // The named exception above must first establish the actual catalog actor.
    if (address.kind === "sign-out") {
      const known = named ?? sessions.known(request);
      if (!known) throw signedOut();
      if (!csrfMatches(request, known.csrf)) throw forbidden();
      return { ...address, known };
    }
    const session = named ?? (await sessions.find(request));
    if (!session) throw signedOut();
    if (
      address.kind === "preview-byte" &&
      (request.headers["sec-fetch-site"] !== "same-origin" ||
        !previewByteDestinations.has(request.headers["sec-fetch-dest"] ?? "") ||
        request.headers["sec-fetch-mode"] === "navigate")
    )
      throw forbidden();
    if (method !== "GET" && !csrfMatches(request, session.csrf))
      throw forbidden();
    if (options.usage && address.path !== PROBLEM_REPORTS) {
      const { project } = address;
      const read = isLookup(method, address);
      await options.usage.charge(request, {
        person: session.actor.externalSubject,
        project:
          project && (await mayUse(session, project, read))
            ? project
            : undefined,
        read,
        bytes: Number(request.headers["content-length"] ?? 0),
      });
    }
    if (countsAsActivity(method, address, target)) session.active();
    return { ...address, known: session, session };
  }

  const admitted = new WeakMap<FastifyRequest, Admitted>();

  void app.register(async (scope) => {
    // Bodies are passed on as they arrive; Authoring parses and limits them.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request, payload, done) =>
      done(null, payload),
    );
    scope.addHook("onRequest", async (request, reply) => {
      try {
        admitted.set(request, await admit(request));
      } catch (error) {
        // A person following a link gets the sign-in page, not JSON.
        if (
          (error as { statusCode?: number }).statusCode === 401 &&
          matchAuthoringAddress("GET", request.raw.url ?? "")?.kind === "page"
        )
          return reply
            .code(303)
            .redirect(
              "/auth/login?returnTo=" + encodeURIComponent(request.raw.url!),
            );
        throw error;
      }
    });

    const handler = async (
      request: FastifyRequest,
      reply: import("fastify").FastifyReply,
    ) => {
      const allowed = admitted.get(request)!;
      const { kind, project, session } = allowed;
      const upgrade = (request.raw as Raw)[upgradeKey];
      if (upgrade && session) {
        if (await paused())
          throw refusal(503, "writes_paused", "Saving is paused.");
        reply.hijack();
        try {
          await connect(request, session, upgrade);
        } finally {
          endTurn(request);
        }
        return;
      }
      if (kind === "sign-out")
        return (options.sharedSignOut ?? sessions.signOut)(request, reply);
      const target = new URL(request.raw.url!, authoringOrigin);
      let opened: (() => Promise<unknown>) | undefined;
      if (kind === "page" && session) {
        try {
          const membership = await options.catalog.getOwnMembership(
            session.actor,
            project!,
          );
          opened = async () =>
            (await paused()) || options.opened?.(session.actor, membership);
        } catch (error) {
          if (((error as { statusCode?: number }).statusCode ?? 500) >= 500)
            throw error;
          // Research already explains having no access, or no such project.
          return reply.code(303).redirect(`/p/${project}/research`);
        }
        target.pathname = "/next/";
        target.searchParams.set("project", project!);
      }
      return forward(
        request,
        reply,
        allowed,
        target.pathname + target.search,
        opened,
      );
    };
    for (const url of frontDoorRoutes)
      scope.route({
        // An unlisted method must meet the list, not a different handler.
        method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        url,
        exposeHeadRoute: false,
        bodyLimit: MAX_BODY_BYTES,
        ...(url === "/authoring/account/sign-out" &&
          options.sharedSignOut && { config: { sharedSignOut: true } }),
        handler,
      });
  });

  async function forward(
    request: FastifyRequest,
    reply: import("fastify").FastifyReply,
    allowed: Admitted,
    path: string,
    opened?: () => Promise<unknown>,
  ) {
    const method = request.raw.method!;
    const length = request.headers["content-length"];
    // A stated length keeps both services agreeing on where a request ends.
    if (request.headers["transfer-encoding"] !== undefined)
      throw refusal(411, "length_required", "State the request's length.");
    if (Number(length ?? 0) > MAX_BODY_BYTES)
      throw refusal(413, "request_too_large", "The request is too large.");
    const { key } = allowed.known;
    const large = Number(length ?? 0) > LARGE_BODY_BYTES;
    if (large) {
      if (uploading.has(key))
        throw refusal(503, "authoring_busy", "Another save is still arriving.");
      uploading.add(key);
      reply.raw.once("close", () => uploading.delete(key));
    }
    // Authoring starts work on the first line of a request, and goes on after a
    // browser leaves. So it hears of a request only when all of it is here, and
    // the place is held until it answers: leaving early must not start more.
    // A GET's body is never passed on, because its length is not either.
    const body =
      method === "GET"
        ? Buffer.alloc(0)
        : large
          ? undefined
          : await wholeBody(request);
    const statement = handover("http", allowed, method, path);
    const headers: OutgoingHttpHeaders = {
      host: authoringHost,
      connection: "close",
      [FRONT_DOOR_HEADER]: statement,
    };
    // Authoring verifies this session against the prepared handle and project.
    // Only this read needs the browser's media metadata and byte range.
    const previewByte = allowed.kind === "preview-byte";
    for (const name of previewByte
      ? [...requestHeaders, ...previewByteRequestHeaders]
      : requestHeaders) {
      if (method === "GET" && name === "content-length") continue;
      const value = request.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    // The real origin has been checked; Authoring checks its own.
    if (request.headers.origin !== undefined) headers.origin = authoringOrigin;
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          agent: false,
          headers,
          timeout: RESPONSE_TIMEOUT_MS,
        },
        (response) => {
          if (
            !isAuthoringAnswer(
              secret,
              statement,
              response.headers[ANSWER_HEADER],
            )
          ) {
            response.destroy();
            reject(unavailable());
            return;
          }
          if (reply.raw.destroyed) {
            response.destroy();
            reject(unavailable());
            return;
          }
          reply.code(response.statusCode ?? 502);
          for (const name of previewByte
            ? [...responseHeaders, ...previewByteResponseHeaders]
            : responseHeaders) {
            const value = response.headers[name];
            if (typeof value === "string") reply.header(name, value);
          }
          reply.raw.once("close", () => response.destroy());
          const deliver = () => {
            // The browser may have left while the mode was being remembered.
            if (reply.raw.destroyed) reject(unavailable());
            else resolve(reply.send(response));
          };
          // Remembering the mode is a convenience: it never costs the page.
          if (opened && response.statusCode === 200)
            void opened().then(deliver, deliver);
          else deliver();
        },
      );
      outgoing.once("timeout", () => outgoing.destroy());
      outgoing.once("error", () => reject(unavailable()));
      if (body) outgoing.end(body);
      else {
        reply.raw.once("close", () => {
          if (!request.raw.complete) outgoing.destroy();
        });
        let bytes = 0;
        request.raw.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_BODY_BYTES) outgoing.destroy();
        });
        request.raw.once("error", () => outgoing.destroy());
        request.raw.pipe(outgoing);
      }
    });
  }

  async function connect(
    request: FastifyRequest,
    session: FrontDoorSession,
    { socket, head }: Upgrade,
  ): Promise<void> {
    let open = live.get(session.key);
    if ((open?.connections.size ?? 0) >= MAX_LIVE_PER_SESSION) {
      refuseUpgrade(socket, 503);
      return;
    }
    if (!open)
      live.set(session.key, (open = { session, connections: new Set() }));
    const path = request.raw.url!;
    const site = request.headers["sec-fetch-site"];
    const statement = handover(
      "upgrade",
      { known: session, session },
      "GET",
      path,
    );
    const connection = joinLiveConnection({
      request: request.raw,
      socket,
      head,
      port,
      path,
      headers: {
        host: authoringHost,
        origin: authoringOrigin,
        ...(typeof site === "string" ? { "sec-fetch-site": site } : {}),
        [FRONT_DOOR_HEADER]: statement,
      },
      trusted: (response) =>
        isAuthoringAnswer(secret, statement, response.headers[ANSWER_HEADER]),
      onEdit: () => session.active(),
      pace: () => options.usage?.typingWait(session.actor.externalSubject) ?? 0,
      onAnswer: () => endTurn(request),
    });
    // Registered before the next check, so a sign-out either finds it here or
    // is found by the check. There is no gap between the two.
    open.connections.add(connection);
    if (!(await session.check().catch(() => false))) connection.destroy();
    await connection.closed;
    open.connections.delete(connection);
    if (open.connections.size === 0 && live.get(session.key) === open)
      live.delete(session.key);
  }

  app.server.on("upgrade", (raw: Raw, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    raw[upgradeKey] = { socket, head };
    // The same routing, hooks and refusals as every other request.
    const response = new ServerResponse(raw);
    response.shouldKeepAlive = false;
    response.assignSocket(socket as never);
    // Only a refusal is ever written through this response.
    response.once("finish", () => {
      socket.end();
      setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref();
    });
    app.routing(raw, response);
  });
  app.addHook("preClose", async () => {
    clearInterval(recheck);
    for (const { connections } of live.values())
      for (const connection of connections) connection.destroy();
  });
}
