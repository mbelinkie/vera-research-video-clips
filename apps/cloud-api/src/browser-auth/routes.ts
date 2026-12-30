import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthenticationError } from "@research-video/auth";
import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  LocalFileNativeSelectionPath,
  EnrollmentTokenSchema,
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
  type ServerSession,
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
import type { IdentityProvider, DiscordVerifiedTokens } from "./provider.ts";
import { DISCORD_ISSUER } from "./discord-provider.ts";
import type { SessionVault } from "./session-vault.ts";
import {
  ENROLLMENT_STATUS_COOKIE,
  ENROLLMENT_STATUS_SECONDS,
  MemoryEnrollmentStatusStore,
  type EnrollmentStatusSource,
} from "./enrollment-status.ts";
import { MemoryExtensionEnrollmentStore } from "./extension-enrollment.ts";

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
  readonly discordSignInEnabled: boolean;
  readonly extensionEnrollment: MemoryExtensionEnrollmentStore;
  frontDoor: FrontDoorSessions;
  routes(
    app: FastifyInstance,
    downtime?: PlannedDowntime,
    /** Whether Authoring is closed to whoever asks (#306). */
    authoringGated?: (
      request: FastifyRequest,
      verifiedUserId?: string,
    ) => boolean,
    sharedSignOut?: SignOutHandler,
    enrollmentEnabled?: boolean,
    /** Whether this server checks released videos for YouTube comments (#981). */
    youtubeComments?: boolean,
    /** An additional Authoring gate after transport trust, before API mutation checks. */
    beforeApiMutation?: (request: FastifyRequest) => Promise<void>,
    /** Positive reachability only for the verified named outside account. */
    namedAuthoringAccess?: (
      request: FastifyRequest,
      verifiedUserId: string,
    ) => boolean,
  ): void;
  invalidateSubject(subject: string, beforeGeneration: number): void;
  onRequest(
    request: FastifyRequest,
    beforeApiMutation?: (request: FastifyRequest) => Promise<void>,
  ): Promise<void>;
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
  discordProvider?: IdentityProvider<DiscordVerifiedTokens>;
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
  const enrollmentStatuses = new MemoryEnrollmentStatusStore(now);
  const extensionEnrollment = new MemoryExtensionEnrollmentStore(now);
  const statusCredential = (request: FastifyRequest) =>
    readCookie(request.headers.cookie, ENROLLMENT_STATUS_COOKIE);
  const clearEnrollmentStatus = (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const credential = statusCredential(request);
    if (!credential) return;
    enrollmentStatuses.revoke(credential);
    reply.header("set-cookie", clearCookie(ENROLLMENT_STATUS_COOKIE));
  };
  const issueEnrollmentStatus = (
    request: FastifyRequest,
    reply: FastifyReply,
    source: EnrollmentStatusSource,
  ) => {
    const status = enrollmentStatuses.issue(source, statusCredential(request));
    reply.header("cache-control", "no-store");
    if (!status) {
      reply.header("set-cookie", clearCookie(ENROLLMENT_STATUS_COOKIE));
      return undefined;
    }
    reply.header(
      "set-cookie",
      cookieHeader(
        ENROLLMENT_STATUS_COOKIE,
        status.credential,
        ENROLLMENT_STATUS_SECONDS,
      ),
    );
    return status.selector;
  };
  const sessions =
    options.sessions ??
    new MemorySessionStore(
      options.provider,
      now,
      options.sessionIdleMs,
      options.sessionAbsoluteMs,
      undefined,
      options.sessionVault,
      undefined,
      options.discordProvider,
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
    return sessions.get(
      id,
      touch,
      async (session) => {
        // A loaded vault entry is only a candidate for admission. Even a fresh
        // cached access token cannot override an explicit durable logout.
        try {
          if (await options.catalog.isBrowserSessionRevoked(keyDigest))
            return false;
        } catch {
          throw revocationUnavailable();
        }
        if (session.tokens.provider === "discord") {
          if (
            !options.discordProvider ||
            !session.canonicalUserId ||
            session.revoked
          )
            return false;
          try {
            return await options.catalog.isDiscordSessionAdmitted(
              session.tokens.subject,
              {
                userId: session.canonicalUserId,
                externalSubject: session.subject,
              },
              session.admissionGeneration,
              keyDigest,
            );
          } catch {
            throw revocationUnavailable();
          }
        }
        const admission = await options.catalog.subjectAdmission(
          session.subject,
        );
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
      },
      async (session, tokens, observedAtMs) => {
        if (tokens.provider !== "discord") return;
        // Refresh keeps its original generation; a regrant cannot revive it.
        const resolved = await options.catalog.resolveDiscordIdentity(
          {
            subject: tokens.subject,
            username: tokens.username,
            observedAt: new Date(observedAtMs).toISOString(),
          },
          session.admissionGeneration,
        );
        if (
          resolved.generation !== session.admissionGeneration ||
          resolved.user.id !== session.canonicalUserId ||
          resolved.user.externalSubject !== session.subject
        )
          throw AuthRejected();
      },
    );
  };
  const resolveSession = async (request: FastifyRequest) => {
    const session = await admittedSession(request);
    if (!session) throw AuthRejected();
    return session;
  };
  const sessionUser = async (session: ServerSession) => {
    const user = await options.catalog.findUserByVerifiedSubject(
      session.subject,
    );
    if (
      session.tokens.provider === "discord" &&
      (!user ||
        user.id !== session.canonicalUserId ||
        user.externalSubject !== session.subject)
    )
      return undefined;
    return user;
  };
  const noticeActor = async (
    request: FastifyRequest,
  ): Promise<AuthenticatedActor> => {
    const session = await resolveSession(request);
    const user = await sessionUser(session);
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
    const provider =
      sessions.held(id)?.tokens.provider === "discord"
        ? options.discordProvider
        : options.provider;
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
    clearEnrollmentStatus(request, reply);
    return { logoutUrl: provider?.logoutUrl() ?? options.publicOrigin + "/" };
  };
  return {
    discordSignInEnabled: Boolean(options.discordProvider),
    extensionEnrollment,
    frontDoor: {
      origin: options.publicOrigin,
      macOnly: false,
      async find(request) {
        const id = cookieId(request);
        const session = await admittedId(id, false);
        if (!id || !session) return undefined;
        const user = await sessionUser(session);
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
    async onRequest(request, beforeApiMutation) {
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
        request.routeOptions.url === "/auth/discord/link" ||
        request.routeOptions.url === "/auth/logout" ||
        request.routeOptions.url === "/__objects/:token"
      ) {
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
          if (beforeApiMutation) await beforeApiMutation(request);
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
        (request.routeOptions.url !== "/auth/login" &&
          request.routeOptions.url !== "/auth/discord/login") ||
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
      const user = await sessionUser(session);
      if (!user) throw AuthRejected();
      return { userId: user.id, externalSubject: user.externalSubject };
    },
    async register(request, displayName) {
      const session = await resolveSession(request);
      if (session.tokens.provider === "discord") throw forbidden();
      return options.catalog.registerVerifiedSubject(
        session.subject,
        displayName,
        session.memberEmail,
        session.admissionGeneration,
      );
    },
    routes(
      app,
      downtime,
      authoringGated,
      sharedSignOut,
      enrollmentEnabled = false,
      youtubeComments = false,
      beforeApiMutation,
      namedAuthoringAccess,
    ) {
      app.addHook("onRequest", (request) =>
        this.onRequest(request, beforeApiMutation),
      );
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
          (pending.provider ?? "cognito") !== "cognito" ||
          (pending.purpose ?? "login") !== "login" ||
          pending.link ||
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
            tokens.provider === "discord" ||
            !tokens.subject.startsWith("cognito:") ||
            tokens.expiresAtMs <= now()
          )
            throw new Error("Invalid provider subject");
          const admission = await options.catalog.subjectAdmission(
            tokens.subject,
          );
          if (
            admission.disabled ||
            pending.admissionClock === undefined ||
            admission.generation > pending.admissionClock
          )
            throw invalidCallback();
          const oldId = cookieId(request);
          if (oldId) {
            await options.catalog.revokeBrowserSession(digestSecret(oldId));
            await sessions.invalidate(oldId);
          }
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
          clearEnrollmentStatus(request, reply);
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
      const discord = options.discordProvider;
      if (discord) {
        const startDiscord = async (
          request: FastifyRequest,
          reply: FastifyReply,
          link: boolean,
          enrollmentToken?: string,
          enrollmentHandoff?: string,
        ) => {
          const identity = accessIdentity(request);
          const waitMs = options.publicClientKey
            ? publicAdmitted.has(request)
              ? 0
              : publicSignIns.take(options.publicClientKey(request))
            : identity
              ? signIns.take(identity)
              : 0;
          if (waitMs > 0)
            return reply
              .code(429)
              .header("retry-after", Math.ceil(waitMs / 1000))
              .send({
                error: {
                  code: "signin_limited",
                  message: "Too many sign-in attempts.",
                  retryable: false,
                },
              });
          if (enrollmentToken) {
            const inspection =
              await options.catalog.inspectEnrollment(enrollmentToken);
            if (
              inspection.state !== "setup" ||
              inspection.target.kind !== "discord"
            )
              return reply.code(410).send({ state: "unavailable" });
          }
          const query = z
            .object({ returnTo: z.string().optional() })
            .parse(request.query);
          const login = beginLogin(now(), query.returnTo);
          let binding;
          if (link) {
            const id = cookieId(request);
            const session = await admittedId(id, false);
            if (!id || !session || session.tokens.provider === "discord")
              throw AuthRejected();
            const user = await options.catalog.findUserByVerifiedSubject(
              session.subject,
            );
            if (!user) throw AuthRejected();
            binding = {
              keyDigest: digestSecret(id),
              actor: { userId: user.id, externalSubject: user.externalSubject },
              generation: session.admissionGeneration,
            };
          }
          const admissionClock = await options.catalog.pilotAdmissionClock();
          await attempts.put({
            ...login.pending,
            provider: "discord",
            purpose: link ? "link" : enrollmentToken ? "enrollment" : "login",
            admissionClock,
            ...(enrollmentToken ? { enrollmentToken } : {}),
            ...(enrollmentHandoff ? { enrollmentHandoff } : {}),
            ...(binding ? { link: binding } : {}),
          });
          reply.header("set-cookie", [
            cookieHeader(
              loginCookieName(login.state),
              login.browserBinding,
              300,
            ),
            ...surplusLoginCookies(request.headers.cookie).map(clearCookie),
          ]);
          const authorizeUrl = discord.authorizeUrl({
            state: login.state,
            nonce: login.pending.nonce,
            challenge: login.challenge,
          });
          // The link starts with an authenticated CSRF-header POST from the
          // page. Return a navigation target, not a cross-origin fetch redirect.
          return link || enrollmentToken
            ? reply.send({ authorizeUrl })
            : reply.code(303).redirect(authorizeUrl);
        };
        app.get("/auth/discord/login", (request, reply) =>
          startDiscord(request, reply, false),
        );
        app.post("/auth/discord/link", (request, reply) =>
          startDiscord(request, reply, true),
        );
        // The invitation secret is submitted in a same-origin POST, never
        // placed in an OAuth URL. Only the provider callback can bind it.
        if (enrollmentEnabled) {
          app.post(
            "/auth/discord/extension-enrollment",
            { bodyLimit: 512 },
            async (request, reply) => {
              reply.header("cache-control", "no-store");
              if (
                !matchesExactOrigin(
                  request.headers.origin,
                  options.publicOrigin,
                )
              )
                throw forbidden();
              const { selector, handoff } = z
                .strictObject({
                  selector: z.uuid(),
                  handoff: EnrollmentTokenSchema,
                })
                .parse(request.body);
              const source = enrollmentStatuses.lookup(
                statusCredential(request),
                selector,
              );
              if (
                !source ||
                (await options.catalog.discordEnrollmentStatus(source)) ===
                  "unavailable"
              )
                throw forbidden();
              return { bound: extensionEnrollment.bind(handoff, source) };
            },
          );
          app.post(
            "/auth/discord/enrollment-status",
            { bodyLimit: 512 },
            async (request, reply) => {
              reply.header("cache-control", "no-store");
              if (
                !matchesExactOrigin(
                  request.headers.origin,
                  options.publicOrigin,
                )
              )
                throw forbidden();
              const { selector } = z
                .strictObject({ selector: z.uuid() })
                .parse(request.body);
              const source = enrollmentStatuses.lookup(
                statusCredential(request),
                selector,
              );
              return {
                state: source
                  ? await options.catalog.discordEnrollmentStatus(source)
                  : "unavailable",
              };
            },
          );
          app.post(
            "/auth/discord/enrollment",
            { bodyLimit: 1024 },
            async (request, reply) => {
              if (
                !matchesExactOrigin(
                  request.headers.origin,
                  options.publicOrigin,
                )
              )
                throw forbidden();
              const { token, handoff } = z
                .strictObject({
                  token: EnrollmentTokenSchema,
                  handoff: EnrollmentTokenSchema.optional(),
                })
                .parse(request.body);
              return startDiscord(request, reply, false, token, handoff);
            },
          );
          app.post(
            "/auth/discord/request",
            { bodyLimit: 1024 },
            async (request, reply) => {
              if (
                !matchesExactOrigin(
                  request.headers.origin,
                  options.publicOrigin,
                )
              )
                throw forbidden();
              const { state, handoff } = z
                .strictObject({
                  state: EnrollmentTokenSchema,
                  handoff: EnrollmentTokenSchema.optional(),
                })
                .parse(request.body);
              reply.header("set-cookie", clearCookie(loginCookieName(state)));
              const proof = await attempts.take(digestSecret(state));
              if (
                !proof ||
                proof.provider !== "discord" ||
                proof.purpose !== "request-proof" ||
                !proof.requestProof ||
                !matchesCallback(
                  proof,
                  state,
                  readCookie(request.headers.cookie, loginCookieName(state)),
                  now(),
                )
              )
                return reply.code(400).send({
                  error: {
                    code: "discord_invalid",
                    message: "Sign in with Discord again.",
                  },
                });
              if (
                await options.catalog.discordEnrollmentIdentityKnown(
                  proof.requestProof,
                )
              )
                return reply.code(409).send({ state: "unavailable" });
              const submitted =
                await options.catalog.accountRegistrationRequests.submitDiscord(
                  proof.requestProof,
                  options.publicClientKey?.(request) ?? request.ip,
                );
              if (submitted.kind === "limited")
                return reply.code(429).send({ state: "limited" });
              if (submitted.kind === "known")
                return reply.code(409).send({ state: "unavailable" });
              const source = {
                kind: "discord_request" as const,
                id: submitted.id,
                subject: proof.requestProof.subject,
              };
              if (handoff) extensionEnrollment.bind(handoff, source);
              const selector = issueEnrollmentStatus(request, reply, source);
              return reply
                .code(202)
                .send({ state: "waiting", ...(selector ? { selector } : {}) });
            },
          );
        }
        app.get("/auth/discord/callback", async (request, reply) => {
          const messages = {
            discord_invalid:
              "Discord sign-in could not be completed. Try again.",
            discord_expired: "That Discord sign-in attempt expired. Try again.",
            discord_cancelled: "Discord sign-in was cancelled.",
            discord_unavailable:
              "Discord sign-in is unavailable. Try again later.",
            discord_link_refused:
              "That Discord account could not be connected.",
            discord_not_approved: "Discord account approval is required.",
            discord_wrong_account:
              "This invitation is for a different Discord account.",
            discord_invitation_unavailable:
              "Ask the person who sent the invitation for a new one.",
          } as const;
          const result = (
            code: keyof typeof messages,
            status = 400,
            fragment = "",
          ) => {
            if (
              request.headers.accept
                ?.split(",")
                .some((v) => v.trim().split(";")[0] === "text/html")
            )
              return reply.code(303).redirect("/?signin=" + code + fragment);
            return reply.code(status).send({
              error: {
                code,
                message: messages[code],
                retryable: status === 503,
              },
            });
          };
          const state = z
            .object({ state: z.string().regex(/^[\w-]{43}$/u) })
            .safeParse(request.query);
          if (!state.success) return result("discord_invalid");
          reply.header(
            "set-cookie",
            clearCookie(loginCookieName(state.data.state)),
          );
          const pending = await attempts.take(digestSecret(state.data.state));
          if (
            !pending ||
            pending.provider !== "discord" ||
            (pending.purpose !== "login" &&
              pending.purpose !== "link" &&
              !(enrollmentEnabled && pending.purpose === "enrollment")) ||
            (pending.purpose === "link") !== Boolean(pending.link) ||
            (pending.purpose === "enrollment") !==
              Boolean(pending.enrollmentToken)
          )
            return result("discord_invalid");
          if (now() >= pending.expiresAtMs) return result("discord_expired");
          const query = z
            .object({
              state: z.string().regex(/^[\w-]{43}$/u),
              code: z.string().min(1).max(4096).optional(),
              error: z.string().max(128).optional(),
              iss: z.string().optional(),
            })
            .safeParse(request.query);
          if (!query.success) return result("discord_invalid");
          if (
            !matchesCallback(
              pending,
              query.data.state,
              readCookie(
                request.headers.cookie,
                loginCookieName(query.data.state),
              ),
              now(),
            ) ||
            (query.data.iss !== undefined && query.data.iss !== DISCORD_ISSUER)
          )
            return result("discord_invalid");
          if (query.data.error === "access_denied" && !query.data.code)
            return result("discord_cancelled");
          if (
            !query.data.code &&
            (query.data.error === "server_error" ||
              query.data.error === "temporarily_unavailable")
          )
            return result("discord_unavailable", 503);
          if (query.data.error || !query.data.code)
            return result("discord_invalid");
          const link = pending.link;
          const sameLink = async () => {
            const id = cookieId(request);
            if (!link || !id || digestSecret(id) !== link.keyDigest)
              return false;
            const session = await admittedId(id, false);
            if (
              !session ||
              session.tokens.provider === "discord" ||
              session.subject !== link.actor.externalSubject ||
              session.admissionGeneration !== link.generation
            )
              return false;
            const user = await options.catalog.findUserByVerifiedSubject(
              session.subject,
            );
            return user?.id === link.actor.userId;
          };
          try {
            if (link && !(await sameLink()))
              return result("discord_link_refused", 403);
          } catch {
            return result("discord_unavailable", 503);
          }
          const observedAt = now();
          let tokens: DiscordVerifiedTokens;
          try {
            tokens = await discord.exchange(
              query.data.code,
              pending.verifier,
              pending.nonce,
            );
          } catch {
            return result("discord_unavailable", 503);
          }
          let retainTokens = false;
          try {
            if (
              tokens.provider !== "discord" ||
              !tokens.subject.startsWith("discord:") ||
              tokens.expiresAtMs <= now()
            )
              return result("discord_invalid");
            const observation = {
              subject: tokens.subject,
              username: tokens.username,
              observedAt: new Date(observedAt).toISOString(),
            };
            if (now() >= pending.expiresAtMs) return result("discord_expired");
            if (link) {
              if (!(await sameLink()))
                return result("discord_link_refused", 403);
              const initiating = sessions.held(cookieId(request));
              const stillHeld = () =>
                Boolean(
                  initiating &&
                  sessions.held(cookieId(request)) === initiating &&
                  now() < pending.expiresAtMs,
                );
              if (!stillHeld()) return result("discord_link_refused", 403);
              await options.catalog.linkDiscordIdentity(
                link.actor,
                link.generation,
                link.keyDigest,
                observation,
                stillHeld,
              );
              return reply.code(303).redirect("/?signin=discord_linked");
            }
            if (pending.admissionClock === undefined)
              return result("discord_invalid");
            if (pending.purpose === "enrollment" && pending.enrollmentToken) {
              const claim = await options.catalog.claimDiscordEnrollment(
                pending.enrollmentToken,
                observation,
              );
              const source = {
                kind: "invitation" as const,
                id: claim.invitationId,
                subject: observation.subject,
              };
              if (pending.enrollmentHandoff)
                extensionEnrollment.bind(pending.enrollmentHandoff, source);
              const selector = issueEnrollmentStatus(request, reply, source);
              return reply
                .code(303)
                .redirect(
                  "/?signin=" +
                    (claim.state === "joined"
                      ? "discord_enrollment_ready"
                      : "discord_enrollment_waiting") +
                    (selector ? "&status=" + selector : ""),
                );
            }
            // Unknown accounts may explicitly request admission. Disabled,
            // pre-existing and conflicting mappings must never fall through.
            if (
              enrollmentEnabled &&
              !(await options.catalog.discordEnrollmentIdentityKnown(
                observation,
              ))
            ) {
              const continuation = beginLogin(now(), "/");
              await attempts.put({
                ...continuation.pending,
                provider: "discord",
                purpose: "request-proof",
                requestProof: observation,
              });
              reply.header("set-cookie", [
                clearCookie(loginCookieName(state.data.state)),
                cookieHeader(
                  loginCookieName(continuation.state),
                  continuation.browserBinding,
                  300,
                ),
                ...surplusLoginCookies(request.headers.cookie).map(clearCookie),
              ]);
              return reply
                .code(303)
                .redirect(
                  "/?signin=discord_request#proof=" + continuation.state,
                );
            }
            const { user, generation } =
              await options.catalog.resolveDiscordIdentity(
                observation,
                pending.admissionClock,
              );
            if (now() >= pending.expiresAtMs) return result("discord_expired");
            const actor = {
              userId: user.id,
              externalSubject: user.externalSubject,
            };
            const oldId = cookieId(request);
            if (oldId) {
              await options.catalog.revokeBrowserSession(digestSecret(oldId));
              await sessions.invalidate(oldId);
            }
            if (now() >= pending.expiresAtMs || tokens.expiresAtMs <= now())
              return result("discord_expired");
            const { id, session } = sessions.create(
              tokens,
              observedAt,
              generation,
              actor,
            );
            try {
              if (
                session.revoked ||
                !(await options.catalog.isDiscordSessionAdmitted(
                  tokens.subject,
                  actor,
                  generation,
                  digestSecret(id),
                ))
              )
                throw AuthRejected();
              await sessions.flush();
            } catch (error) {
              await sessions.invalidate(id);
              throw error;
            }
            retainTokens = true;
            clearEnrollmentStatus(request, reply);
            reply.header(
              "set-cookie",
              cookieHeader(
                SESSION_COOKIE,
                id,
                Math.ceil((options.sessionAbsoluteMs ?? SIGNED_IN_MS) / 1000),
              ),
            );
            return reply.code(303).redirect(pending.returnTo);
          } catch (error) {
            if (
              link &&
              (error instanceof AuthenticationError ||
                (error as { code?: unknown })?.code === "conflict")
            )
              return result("discord_link_refused", 403);
            if (
              (error as { code?: unknown })?.code ===
              "enrollment_wrong_discord_account"
            ) {
              // This browser opened the link moments ago. Handing it back in the
              // fragment, which never reaches a server, lets the person switch.
              reply.header("cache-control", "no-store");
              return result(
                "discord_wrong_account",
                403,
                "#invitation=" + pending.enrollmentToken,
              );
            }
            if (
              pending.purpose === "enrollment" &&
              ((error as { statusCode?: number })?.statusCode === 410 ||
                (error as { statusCode?: number })?.statusCode === 403 ||
                (error as { statusCode?: number })?.statusCode === 409)
            )
              return result("discord_invitation_unavailable", 410);
            if (error instanceof AuthenticationError)
              return result("discord_not_approved", 403);
            return result("discord_unavailable", 503);
          } finally {
            if (!retainTokens)
              await discord.revoke(tokens.refreshToken).catch(() => undefined);
          }
        });
      }
      app.get("/api/session", async (request, reply) => {
        reply.header("cache-control", "no-store");
        // Background status checks must not turn an idle session into an immortal one.
        const capability = options.discordProvider
          ? { discordSignInEnabled: true as const }
          : {};
        const signedOut = {
          authenticated: false,
          registered: false,
          ...capability,
        };
        const session = await admittedSession(request, false);
        if (!session) return signedOut;
        const user = await sessionUser(session);
        if (session.tokens.provider === "discord" && !user) return signedOut;
        let ownSignInMethods;
        if (options.discordProvider && user) {
          const id = cookieId(request)!;
          ownSignInMethods = await options.catalog.readOwnSignInMethods(
            { userId: user.id, externalSubject: session.subject },
            session.admissionGeneration,
            digestSecret(id),
          );
          if (!ownSignInMethods) return signedOut;
        }
        const projection = {
          ...capability,
          ...(ownSignInMethods ? { ownSignInMethods } : {}),
          authenticated: true,
          registered: Boolean(user),
          user: user ? { id: user.id, displayName: user.displayName } : null,
          csrfToken: session.csrf,
          ...(user
            ? {
                canStartProjects: await options.catalog.canStartProjects({
                  userId: user.id,
                  externalSubject: session.subject,
                }),
              }
            : {}),
          ...(user && authoringGated
            ? { authoringGated: authoringGated(request, user.id) }
            : {}),
          ...(user && namedAuthoringAccess?.(request, user.id)
            ? { namedAuthoringAccess: true }
            : {}),
          ...(user && youtubeComments ? { youtubeComments: true } : {}),
          ...(user && downtime
            ? {
                plannedDowntime: await noticeFor(downtime, {
                  userId: user.id,
                  externalSubject: session.subject,
                }),
              }
            : {}),
        };
        // The read and other projections may have awaited storage. Do not
        // publish own methods after logout, expiry or admission replacement.
        if (
          ownSignInMethods &&
          (await admittedSession(request, false)) !== session
        )
          return signedOut;
        return projection;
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
