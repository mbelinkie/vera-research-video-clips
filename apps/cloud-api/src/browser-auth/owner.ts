import { lstat, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuthenticationError } from "@research-video/auth";
import type { CloudApiDependencies } from "../app.ts";
import { proxyHeaderPattern, scopedSubject } from "../pilot-operations.ts";
import { constantEqual, digestSecret, secret } from "./flow.ts";
import { checkBrowserRoute, type FrontDoorSessions } from "./routes.ts";
import { clearCookie, cookieHeader, readCookie } from "./sessions.ts";

const cookie = "__Host-vera_owner";
const denied = () =>
  Object.assign(new Error("Local entry refused."), {
    statusCode: 403,
    code: "local_entry_refused",
  });
const matches = (expected: string, actual: unknown) =>
  typeof actual === "string" &&
  constantEqual(digestSecret(expected), digestSecret(actual));

/** Only installed on the dedicated IPv4 loopback listener. Possession of
 * the private launcher proves more than a connection from the same Mac. */
export function createOwnerEntry(options: {
  catalog: CloudApiDependencies["catalog"];
  issuer: string;
  subject: string;
  port: number;
  publicPort: number;
  operatorPort: number;
  sessionAbsoluteMs: number;
  sessionIdleMs: number;
  /** The shared Authoring adapter is configured on this listener. */
  authoringAvailable?: boolean;
}) {
  const { catalog, subject, port } = options;
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    port === options.publicPort ||
    port === options.operatorPort ||
    !options.issuer ||
    !scopedSubject(options.issuer, subject)
  )
    throw new Error(
      "Configure a distinct pilot owner port and the existing Producer subject for this issuer.",
    );

  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const launch = secret();
  // A single Producer browser session. Relaunch or logout invalidates it.
  let session:
    | {
        id: string;
        csrf: string;
        generation: number;
        created: number;
        lastSeen: number;
      }
    | undefined;
  const endListeners = new Set<(key: string) => void>();
  /** Relaunch, sign-out and expiry all end the one session here. */
  function replaceSession(next: typeof session) {
    const previous = session;
    session = next;
    if (previous)
      for (const listener of endListeners) listener(digestSecret(previous.id));
  }
  const expired = (current: NonNullable<typeof session>, now = Date.now()) =>
    now - current.created >= options.sessionAbsoluteMs ||
    now - current.lastSeen >= options.sessionIdleMs;
  async function owner() {
    const admission = await catalog.subjectAdmission(subject);
    if (admission.disabled) throw denied();
    const user = await catalog.findUserByVerifiedSubject(subject);
    if (!user) throw denied();
    return { user, generation: admission.generation };
  }
  async function resolve(
    request: FastifyRequest,
    touch = request.routeOptions.url !== "/api/session",
  ) {
    const current = session;
    if (
      !current ||
      !matches(current.id, readCookie(request.headers.cookie, cookie))
    )
      throw new AuthenticationError(
        "Open the private Research launcher on this Mac.",
      );
    const { user, generation } = await owner();
    const now = Date.now();
    if (
      current !== session ||
      generation !== current.generation ||
      expired(current, now)
    )
      throw new AuthenticationError(
        "Reopen the private Research launcher on this Mac.",
      );
    if (touch) current.lastSeen = now;
    return { user, csrf: current.csrf, current };
  }
  async function signOut(request: FastifyRequest, reply: FastifyReply) {
    if (
      session &&
      matches(session.id, readCookie(request.headers.cookie, cookie))
    )
      replaceSession(undefined);
    reply.header("set-cookie", clearCookie(cookie));
    return { logoutUrl: "/auth/login" };
  }
  const frontDoor: FrontDoorSessions = {
    origin,
    macOnly: true,
    async find(request) {
      try {
        const { user, csrf, current } = await resolve(request, false);
        return {
          key: digestSecret(current.id),
          actor: { userId: user.id, externalSubject: subject },
          csrf,
          lastMomentMs: current.created + options.sessionAbsoluteMs,
          async check() {
            if (current !== session) return false;
            // Only a refusal ends the session. A database fault is not one.
            const admitted = await owner().then(
              ({ generation }) => generation === current.generation,
              (error: { statusCode?: number }) => {
                if (error.statusCode !== 403) throw error;
                return false;
              },
            );
            if (current !== session) return false;
            if (admitted && !expired(current)) return true;
            replaceSession(undefined);
            return false;
          },
          active() {
            if (current === session && !expired(current))
              current.lastSeen = Date.now();
          },
        };
      } catch (error) {
        if (error instanceof AuthenticationError) return undefined;
        throw error;
      }
    },
    known: (request) =>
      session &&
      !expired(session) &&
      matches(session.id, readCookie(request.headers.cookie, cookie))
        ? {
            key: digestSecret(session.id),
            subject,
            csrf: session.csrf,
            lastMomentMs: session.created + options.sessionAbsoluteMs,
          }
        : undefined,
    onEnd: (listener) => void endListeners.add(listener),
    signOut,
  };

  const auth: Pick<
    CloudApiDependencies,
    "ingressGuard" | "browserAuth" | "authenticate" | "ownerSubject"
  > = {
    ownerSubject: subject,
    async ingressGuard(request) {
      if (
        request.raw.socket.remoteAddress !== "127.0.0.1" ||
        request.headers.host !== host ||
        Object.keys(request.headers).some((name) =>
          proxyHeaderPattern.test(name),
        ) ||
        request.headers.authorization !== undefined
      )
        throw denied();
    },
    async authenticate(request) {
      const { user } = await resolve(request);
      return { userId: user.id, externalSubject: subject };
    },
    browserAuth: {
      frontDoor,
      async register() {
        throw denied();
      },
      routes(
        app,
        _downtime,
        authoringGated,
        sharedSignOut,
        youtubeComments = false,
      ) {
        app.addHook("onRequest", async (request, reply) => {
          reply
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header("x-content-type-options", "nosniff")
            .header("x-frame-options", "DENY");
          checkBrowserRoute(request);
          const route = request.routeOptions.url;
          // The Chrome gateway has its own extension-origin, pairing and key
          // checks. It never authenticates via the owner's browser cookie.
          if (route?.startsWith("/extension/v1/") || route === "/auth/owner")
            return;
          if (
            request.headers.origin !== undefined &&
            request.headers.origin !== origin
          )
            throw denied();
          if (!["GET", "HEAD"].includes(request.method)) {
            if (request.headers.origin !== origin) throw denied();
            const signingOut =
              route === "/auth/logout" ||
              route === "/authoring/account/sign-out";
            const current = signingOut
              ? frontDoor.known(request)
              : await resolve(request);
            if (
              !current ||
              !matches(current.csrf, request.headers["x-vera-csrf"])
            )
              throw denied();
          }
        });
        app.post("/auth/owner", { bodyLimit: 128 }, async (request, reply) => {
          if (
            request.headers.origin !== "null" ||
            typeof request.body !== "string" ||
            !matches("launch=" + launch, request.body.trimEnd())
          )
            throw denied();
          const { generation } = await owner();
          const now = Date.now();
          const id = secret();
          replaceSession({
            id,
            csrf: secret(),
            generation,
            created: now,
            lastSeen: now,
          });
          return reply
            .header("set-cookie", cookieHeader(cookie, id))
            .code(303)
            .redirect("/");
        });
        app.get("/api/session", async (request, reply) => {
          try {
            const { user, csrf } = await resolve(request);
            reply.header("x-vera-session-entry", "owner");
            return {
              authenticated: true,
              registered: true,
              user: { id: user.id, displayName: user.displayName },
              csrfToken: csrf,
              ...(options.authoringAvailable
                ? { authoringAvailable: true }
                : {}),
              canStartProjects: await catalog.canStartProjects({
                userId: user.id,
                externalSubject: subject,
              }),
              ...(authoringGated
                ? { authoringGated: authoringGated(request, user.id) }
                : {}),
              ...(youtubeComments ? { youtubeComments: true } : {}),
            };
          } catch (error) {
            // Status is a snapshot, not a protected action. Only a missing or
            // invalid session is signed out; denial and service faults still fail.
            if (!(error instanceof AuthenticationError)) throw error;
            reply.header("x-vera-session-entry", "owner");
            return { authenticated: false, registered: false };
          }
        });
        app.post(
          "/auth/logout",
          { ...(sharedSignOut && { config: { sharedSignOut: true } }) },
          sharedSignOut ?? signOut,
        );
        app.get("/auth/login", async (_request, reply) =>
          reply
            .type("text/plain")
            .send(
              "Open VERA Research.html in your private pilot folder on this Mac.",
            ),
        );
      },
    },
  };
  return {
    auth,
    frontDoor,
    async writeLauncher(home: string) {
      const info = await lstat(home);
      if (
        !isAbsolute(home) ||
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0
      )
        throw new Error(
          "The owner launcher requires a private pilot home (0700).",
        );
      // A file bookmark survives restarts. Rotate its secret at each start,
      // never putting it in URLs, browser history, logs or the web root.
      const temp = join(home, `.launch-${secret()}`);
      await writeFile(
        temp,
        `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>VERA Research</title>
<form method="post" enctype="text/plain" action="${origin}/auth/owner"><input type="hidden" name="launch" value="${launch}"><button>Open VERA Research</button></form>
<script>document.forms[0].submit()</script>`,
        { mode: 0o600, flag: "wx" },
      );
      await rename(temp, join(home, "VERA Research.html"));
    },
  };
}
