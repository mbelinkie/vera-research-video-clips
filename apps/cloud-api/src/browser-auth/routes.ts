import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthenticationError } from "@research-video/auth";
import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  LocalFileNativeSelectionPath,
  PlannedDowntimeDismissalSchema,
  type AuthenticatedActor,
  type PlannedDowntimeProjection,
  type User,
} from "@research-video/contracts";
import { z } from "zod";
import {
  beginLogin,
  digestSecret,
  matchesCallback,
  matchesExactOrigin,
  MemoryLoginAttemptStore,
  type LoginAttemptStore,
} from "./flow.ts";
import {
  loginCookieName,
  loginCookieNames,
  SESSION_COOKIE,
  MemorySessionStore,
  SIGNED_IN_MS,
  clearCookie,
  cookieHeader,
  readCookie,
  surplusLoginCookies,
} from "./sessions.ts";
import type { PlannedDowntime } from "../planned-downtime.ts";
import { accessIdentity } from "../cloudflare-access.ts";
import type { PublicClientKey } from "../public-client-limit.ts";
import {
  describeWait,
  PublicWindowLimit,
  RollingLimit,
  usageLimits,
} from "../usage-limits.ts";
import type { IdentityProvider } from "./provider.ts";
import type { SessionVault } from "./session-vault.ts";

/** One signed-in browser, as the Authoring adapter may use it (#287). */
export type FrontDoorSession = Readonly<{
  key: string;
  actor: AuthenticatedActor;
  csrf: string;
  lastMomentMs: number;
  /** Is it still live and admitted? Asking never counts as activity. */
  check(): Promise<boolean>;
  /** The person did something, so the idle clock starts again. */
  active(): void;
}>;
/** The one sign-in authority. Both listeners provide it; neither checks a second time elsewhere. */
export type SignOutHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<{ logoutUrl: string }>;

export interface FrontDoorSessions {
  readonly origin: string;
  /** The Mac-only listener, which a tunnel can never reach. */
  readonly macOnly: boolean;
  find(request: FastifyRequest): Promise<FrontDoorSession | undefined>;
  /** From memory alone, for page files that hold nobody's data, for signing out,
   * and for whose request this is before anything is checked (#890). It must
   * never grant access. */
  known(request: FastifyRequest):
    | (Pick<FrontDoorSession, "key" | "csrf" | "lastMomentMs"> & {
        /** The account, as `AuthenticatedActor.externalSubject` names it. */
        subject: string;
      })
    | undefined;
  onEnd(listener: (key: string) => void): void;
  /** Ends this browser's session and clears its cookies. */
  signOut: SignOutHandler;
}

export interface BrowserAuth {
  frontDoor: FrontDoorSessions;
  routes(
    app: FastifyInstance,
    downtime?: PlannedDowntime,
    /** Whether Authoring is closed to whoever asks (#306). */
    authoringGated?: (request: FastifyRequest) => boolean,
    sharedSignOut?: SignOutHandler,
  ): void;
  invalidateSubject(subject: string, beforeGeneration: number): void;
  onRequest(request: FastifyRequest): Promise<void>;
  authenticate(request: FastifyRequest): Promise<AuthenticatedActor>;
  register(request: FastifyRequest, displayName: string): Promise<User>;
  /** Live admitted account, including before profile registration. */
  verifiedSubject(request: FastifyRequest): Promise<string | undefined>;
  /** Public login admission, before a shared durable request lease. */
  admitPublicLogin(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void>;
}
export type BrowserAuthOptions = {
  publicOrigin: string;
  trustedProxyPeers: readonly string[];
  provider: IdentityProvider;
  catalog: SharedProjectCatalog;
  now?: () => number;
  attempts?: LoginAttemptStore;
  sessions?: MemorySessionStore;
  /** Carries sign-ins over a restart. Without one they end with the process. */
  sessionVault?: SessionVault;
  sessionIdleMs?: number;
  sessionAbsoluteMs?: number;
  publicClientKey?: PublicClientKey | undefined;
  /** New sign-ins per verified legacy Access identity. */
  signInLimit?: RollingLimit;
};
const AuthRejected = () => new AuthenticationError("Sign in to continue.");
const forbidden = () =>
  Object.assign(new Error("Request not permitted."), {
    statusCode: 403,
    code: "forbidden",
  });
const revocationUnavailable = () =>
  Object.assign(
    new Error("VERA could not check your sign-in. Try again in a moment."),
    {
      statusCode: 503,
      code: "signin_unavailable",
    },
  );
const invalidCallback = () =>
  Object.assign(
    new Error("Sign-in could not be completed. Please try again."),
    { statusCode: 400, code: "invalid_callback" },
  );
export const localFilesUnavailableInPilot = () =>
  Object.assign(
    new Error(
      "Registering or relinking files by reference is unavailable in the pilot.",
    ),
    { statusCode: 403, code: "local_files_unavailable_in_pilot" },
  );

/** What was asked for and what will answer: a rule holds if either one matches. */
const targets = (request: FastifyRequest) => [
  request.url,
  request.routeOptions.url ?? "",
];

export function checkBrowserRoute(request: FastifyRequest) {
  const path = request.url.split("?", 1)[0] ?? "";
  if (
    request.method === "POST" &&
    LocalFileNativeSelectionPath.test(path.replace(/^\/local-agent\//u, "/"))
  )
    throw localFilesUnavailableInPilot();

  // Internal transcription workers and direct transcript publication have
  // a separate trust boundary. A browser login is never worker authority.
  if (
    targets(request).some(
      (target) =>
        target.startsWith("/api/transcription-jobs/") ||
        target.startsWith("/api/transcripts/finalize") ||
        /^\/api\/projects\/[^/]+\/videos\/[^/]+\/transcript-uploads(?:\/|\?|$)/u.test(
          target,
        ) ||
        target.startsWith("/local-agent/"),
    )
  ) {
    throw Object.assign(new Error("Not found."), {
      statusCode: 404,
      code: "not_found",
    });
  }
}

export function createBrowserAuth(options: BrowserAuthOptions): BrowserAuth {
  const allowedHost = new URL(options.publicOrigin).host;
  const now = options.now ?? Date.now;
  const attempts = options.attempts ?? new MemoryLoginAttemptStore(now);
  const sessions =
    options.sessions ??
    new MemorySessionStore(
      options.provider,
      now,
      options.sessionIdleMs,
      options.sessionAbsoluteMs,
      undefined,
      options.sessionVault,
    );
  const signIns =
    options.signInLimit ??
    new RollingLimit(
      usageLimits.signIn.perIdentity,
      usageLimits.signIn.windowMs,
      now,
    );
  const publicSignIns = new PublicWindowLimit(
    usageLimits.signIn.perIdentity,
    usageLimits.signIn.total,
    usageLimits.signIn.windowMs,
    now,
  );
  const publicAdmitted = new WeakSet<FastifyRequest>();
  function refuseLogin(
    request: FastifyRequest,
    reply: FastifyReply,
    waitMs: number,
  ) {
    const message = `Too many sign-in attempts. Wait ${describeWait(waitMs)}, then open VERA again.`;
    reply.code(429).header("retry-after", Math.ceil(waitMs / 1000));
    // The early public hook can refuse before the ordinary route hooks.
    reply.header("cache-control", "no-store");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-content-type-options", "nosniff");
    return request.headers.accept?.includes("text/html")
      ? reply.type("text/plain; charset=utf-8").send(message)
      : reply.send({
          error: { code: "signin_limited", message, retryable: false },
        });
  }
  const cookieId = (request: FastifyRequest) =>
    readCookie(request.headers.cookie, SESSION_COOKIE);
  const admittedSession = (request: FastifyRequest, touch = true) =>
    admittedId(cookieId(request), touch);
  const admittedId = (id: string | undefined, touch: boolean) => {
    if (!id) return Promise.resolve(undefined);
    const keyDigest = digestSecret(id);
    return sessions.get(id, touch, async (session) => {
      // A loaded vault entry is only a candidate for admission. Even a fresh
      // cached access token cannot override an explicit durable logout.
      try {
        if (await options.catalog.isBrowserSessionRevoked(keyDigest))
          return false;
      } catch {
        throw revocationUnavailable();
      }
      const admission = await options.catalog.subjectAdmission(session.subject);
      if (
        session.revoked ||
        admission.disabled ||
        session.admissionGeneration !== admission.generation
      ) {
        sessions.invalidateSubject(
          session.subject,
          session.admissionGeneration + 1,
        );
        return false;
      }
      return true;
    });
  };
  const resolveSession = async (request: FastifyRequest) => {
    const session = await admittedSession(request);
    if (!session) throw AuthRejected();
    return session;
  };
  const noticeActor = async (
    request: FastifyRequest,
  ): Promise<AuthenticatedActor> => {
    const session = await resolveSession(request);
    const user = await options.catalog.findUserByVerifiedSubject(
      session.subject,
    );
    if (!user) throw AuthRejected();
    return { userId: user.id, externalSubject: session.subject };
  };
  /** The notice, with whether this person has dismissed this very notice. */
  const noticeFor = async (
    downtime: PlannedDowntime,
    actor: AuthenticatedActor,
  ): Promise<PlannedDowntimeProjection> => {
    const projection = await downtime.project(actor);
    const revision = projection.notice?.revision;
    return revision &&
      (await options.catalog.hasOwnDowntimeDismissal(actor, revision))
      ? { ...projection, dismissedRevision: revision }
      : projection;
  };
  const signOut = async (request: FastifyRequest, reply: FastifyReply) => {
    const id = cookieId(request);
    // Record the fence before invalidating memory or clearing the cookie.
    // If the catalog fails, retain the session and CSRF for a safe retry.
    if (id) {
      try {
        await options.catalog.revokeBrowserSession(digestSecret(id));
      } catch {
        throw revocationUnavailable();
      }
    }
    await sessions.invalidate(id);
    reply.header("set-cookie", [
      clearCookie(SESSION_COOKIE),
      ...loginCookieNames(request.headers.cookie).map(clearCookie),
    ]);
    return { logoutUrl: options.provider.logoutUrl() };
  };
  return {
    frontDoor: {
      origin: options.publicOrigin,
      macOnly: false,
      async find(request) {
        const id = cookieId(request);
        const session = await admittedId(id, false);
        if (!id || !session) return undefined;
        const user = await options.catalog.findUserByVerifiedSubject(
          session.subject,
        );
        if (!user) return undefined;
        return {
          key: digestSecret(id),
          actor: { userId: user.id, externalSubject: session.subject },
          csrf: session.csrf,
          lastMomentMs: sessions.lastMomentMs(session),
          check: async () => Boolean(await admittedId(id, false)),
          active: () => sessions.touch(session),
        };
      },
      known: (request) => sessions.known(cookieId(request)),
      onEnd: (listener) => sessions.onEnd(listener),
      signOut,
    },
    invalidateSubject(subject, beforeGeneration) {
      sessions.invalidateSubject(subject, beforeGeneration);
    },
    async onRequest(request) {
      // Never downgrade to bearer credentials in friend-facing browser mode.
      if (request.headers.authorization !== undefined) throw AuthRejected();
      // A TLS proxy must preserve the exact public Host. Forwarded headers
      // never override this allowlist or determine OAuth redirect targets.
      if (request.headers.host !== allowedHost) throw forbidden();
      checkBrowserRoute(request);
      const forwarded = [
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "forwarded",
      ];
      if (
        forwarded.some((header) => request.headers[header] !== undefined) &&
        !options.trustedProxyPeers.includes(
          request.raw.socket.remoteAddress ?? "",
        )
      )
        throw forbidden();
      if (
        targets(request).some((target) => target.startsWith("/api/")) ||
        request.routeOptions.url === "/auth/logout" ||
        request.routeOptions.url === "/__objects/:token"
      ) {
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
          if (
            typeof request.headers.origin !== "string" ||
            !matchesExactOrigin(request.headers.origin, options.publicOrigin)
          )
            throw forbidden();
          // Signing out only ends access, so it must not wait for a refresh
          // that may fail. Everything else needs a session that still works.
          const session =
            request.routeOptions.url === "/auth/logout"
              ? sessions.held(cookieId(request))
              : await resolveSession(request);
          if (!session) throw AuthRejected();
          if (!sessions.verifyCsrf(session, request.headers["x-vera-csrf"]))
            throw forbidden();
        }
      }
    },
    async admitPublicLogin(request, reply) {
      if (
        !options.publicClientKey ||
        request.routeOptions.url !== "/auth/login" ||
        !["GET", "HEAD"].includes(request.method)
      )
        return;
      // Preserve Host, proxy and bearer refusals before counting an attempt.
      await this.onRequest(request);
      const wait = publicSignIns.take(options.publicClientKey(request));
      if (wait) return refuseLogin(request, reply, wait);
      publicAdmitted.add(request);
    },
    async verifiedSubject(request) {
      return (await admittedSession(request))?.subject;
    },
    async authenticate(request) {
      const session = await resolveSession(request);
      const user = await options.catalog.findUserByVerifiedSubject(
        session.subject,
      );
      if (!user) throw AuthRejected();
      return { userId: user.id, externalSubject: user.externalSubject };
    },
    async register(request, displayName) {
      const session = await resolveSession(request);
      return options.catalog.registerVerifiedSubject(
        session.subject,
        displayName,
        session.memberEmail,
        session.admissionGeneration,
      );
    },
    routes(app, downtime, authoringGated, sharedSignOut) {
      app.addHook("onRequest", (request) => this.onRequest(request));
      app.addHook("onSend", async (request, reply, payload) => {
        if (
          request.url.startsWith("/api/") ||
          request.url.startsWith("/auth/")
        ) {
          reply.header("cache-control", "no-store");
          reply.header("referrer-policy", "no-referrer");
          reply.header("x-content-type-options", "nosniff");
        }
        return payload;
      });
      app.get("/auth/login", async (request, reply) => {
        // Public sign-ins share one capacity, with a bounded network share.
        // Refuse before any database or sign-in work.
        const identity = accessIdentity(request);
        const waitMs = options.publicClientKey
          ? publicAdmitted.has(request)
            ? 0
            : publicSignIns.take(options.publicClientKey(request))
          : identity
            ? signIns.take(identity)
            : 0;
        if (waitMs > 0) return refuseLogin(request, reply, waitMs);
        const query = z
          .object({ returnTo: z.string().optional() })
          .passthrough()
          .parse(request.query);
        const admissionClock = await options.catalog.pilotAdmissionClock();
        const login = beginLogin(now(), query.returnTo);
        await attempts.put({ ...login.pending, admissionClock });
        reply.header("set-cookie", [
          cookieHeader(loginCookieName(login.state), login.browserBinding, 300),
          ...surplusLoginCookies(request.headers.cookie).map(clearCookie),
        ]);
        return reply.code(303).redirect(
          options.provider.authorizeUrl({
            state: login.state,
            nonce: login.pending.nonce,
            challenge: login.challenge,
          }),
        );
      });
      app.get("/auth/callback", async (request, reply) => {
        // Only a well-formed state identifies a binding to clear. Even a
        // malformed code or failed exchange must not clear another flow.
        const stateSchema = z.string().regex(/^[\w-]{43}$/u);
        const state = z.object({ state: stateSchema }).safeParse(request.query);
        if (state.success)
          reply.header(
            "set-cookie",
            clearCookie(loginCookieName(state.data.state)),
          );
        const refuse = () => {
          // This fixed presentation hint grants no authority. Preserve the JSON
          // contract for API clients; never reflect code, state or returnTo.
          if (
            request.headers.accept
              ?.split(",")
              .some((value) => value.trim().split(";")[0] === "text/html")
          )
            return reply.code(303).redirect("/?signin=failed");
          throw invalidCallback();
        };
        const query = z
          .object({
            code: z.string().min(1).max(4096),
            state: stateSchema,
          })
          .safeParse(request.query);
        if (!query.success) return refuse();
        const pending = await attempts.take(digestSecret(query.data.state)); // atomic one-time consume
        if (
          !pending ||
          !matchesCallback(
            pending,
            query.data.state,
            readCookie(
              request.headers.cookie,
              loginCookieName(query.data.state),
            ),
            now(),
          )
        )
          return refuse();
        try {
          const observedAtMs = now();
          const tokens = await options.provider.exchange(
            query.data.code,
            pending.verifier,
            pending.nonce,
          );
          if (
            !tokens.subject.startsWith("cognito:") ||
            tokens.expiresAtMs <= now()
          )
            throw new Error("Invalid provider subject");
          await sessions.invalidate(cookieId(request)); // no session fixation on account switch
          const admission = await options.catalog.subjectAdmission(
            tokens.subject,
          );
          if (
            admission.disabled ||
            pending.admissionClock === undefined ||
            admission.generation > pending.admissionClock
          )
            throw invalidCallback();
          const { id, session } = sessions.create(
            tokens,
            observedAtMs,
            admission.generation,
          );
          try {
            await options.catalog.associateVerifiedMemberEmail(
              session.subject,
              session.memberEmail,
              session.admissionGeneration,
            );
            const current = await options.catalog.subjectAdmission(
              session.subject,
            );
            if (
              session.revoked ||
              current.disabled ||
              current.generation !== session.admissionGeneration
            )
              throw invalidCallback();
          } catch (error) {
            await sessions.invalidate(id);
            throw error;
          }
          await sessions.flush();
          reply.header(
            "set-cookie",
            cookieHeader(
              SESSION_COOKIE,
              id,
              Math.ceil((options.sessionAbsoluteMs ?? SIGNED_IN_MS) / 1000),
            ),
          );
          return reply.code(303).redirect(pending.returnTo);
        } catch {
          return refuse();
        }
      });
      app.get("/api/session", async (request, reply) => {
        reply.header("cache-control", "no-store");
        // Background status checks must not turn an idle session into an immortal one.
        const session = await admittedSession(request, false);
        if (!session) return { authenticated: false, registered: false };
        const user = await options.catalog.findUserByVerifiedSubject(
          session.subject,
        );
        return {
          authenticated: true,
          registered: Boolean(user),
          user: user ? { id: user.id, displayName: user.displayName } : null,
          csrfToken: session.csrf,
          ...(user && authoringGated
            ? { authoringGated: authoringGated(request) }
            : {}),
          ...(user && downtime
            ? {
                plannedDowntime: await noticeFor(downtime, {
                  userId: user.id,
                  externalSubject: session.subject,
                }),
              }
            : {}),
        };
      });
      if (downtime) {
        app.put("/api/planned-downtime", async (request) =>
          downtime.set(await noticeActor(request), request.body),
        );
        app.delete("/api/planned-downtime", async (request) =>
          downtime.remove(await noticeActor(request)),
        );
        app.post("/api/planned-downtime/dismissal", async (request) => {
          const actor = await noticeActor(request);
          const { revision } = PlannedDowntimeDismissalSchema.parse(
            request.body,
          );
          // A late click on a strip that was replaced dismisses nothing.
          const { notice } = await downtime.project(actor);
          if (notice?.revision === revision)
            await options.catalog.dismissOwnDowntimeNotice(actor, revision);
          return noticeFor(downtime, actor);
        });
      }
      app.post(
        "/auth/logout",
        { ...(sharedSignOut && { config: { sharedSignOut: true } }) },
        sharedSignOut ?? signOut,
      );
    },
  };
}
