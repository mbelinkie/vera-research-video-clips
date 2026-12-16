import { lstat, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { FastifyRequest } from "fastify";
import { AuthenticationError } from "@research-video/auth";
import type { CloudApiDependencies } from "../app.ts";
import { proxyHeaderPattern, scopedSubject } from "../pilot-operations.ts";
import { constantEqual, digestSecret, secret } from "./flow.ts";
import { checkBrowserRoute } from "./routes.ts";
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
  async function owner() {
    const admission = await catalog.subjectAdmission(subject);
    if (admission.disabled) throw denied();
    const user = await catalog.findUserByVerifiedSubject(subject);
    if (!user) throw denied();
    return { user, generation: admission.generation };
  }
  async function resolve(request: FastifyRequest) {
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
      now - current.created >= options.sessionAbsoluteMs ||
      now - current.lastSeen >= options.sessionIdleMs
    )
      throw new AuthenticationError(
        "Reopen the private Research launcher on this Mac.",
      );
    if (request.routeOptions.url !== "/api/session") current.lastSeen = now;
    return { user, csrf: current.csrf };
  }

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
      async register() {
        throw denied();
      },
      routes(app) {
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
            const { csrf } = await resolve(request);
            if (!matches(csrf, request.headers["x-vera-csrf"])) throw denied();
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
          session = {
            id: secret(),
            csrf: secret(),
            generation,
            created: now,
            lastSeen: now,
          };
          return reply
            .header("set-cookie", cookieHeader(cookie, session.id))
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
            };
          } catch (error) {
            // Status is a snapshot, not a protected action. Only a missing or
            // invalid session is signed out; denial and service faults still fail.
            if (!(error instanceof AuthenticationError)) throw error;
            reply.header("x-vera-session-entry", "owner");
            return { authenticated: false, registered: false };
          }
        });
        app.post("/auth/logout", async (_request, reply) => {
          session = undefined;
          return reply
            .header("set-cookie", clearCookie(cookie))
            .send({ logoutUrl: "/auth/login" });
        });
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
