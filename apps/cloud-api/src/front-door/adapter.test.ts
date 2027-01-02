import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SharedAdmissionGate } from "../../../../scripts/pilot-host/shared-admission-fence.ts";
import { SharedProcessAdmission } from "../../../../scripts/pilot-host/shared-process-admission.ts";
import { createCloudApi, type CloudApiDependencies } from "../app.ts";
import { digestSecret } from "../browser-auth/flow.ts";
import { createOwnerEntry } from "../browser-auth/owner.ts";
import { createBrowserAuth } from "../browser-auth/routes.ts";
import {
  MemorySessionStore,
  SESSION_COOKIE,
} from "../browser-auth/sessions.ts";
import { publicClientKey } from "../public-client-limit.ts";
import { createCloudflareAccessGuard } from "../cloudflare-access.ts";
import { UsageControl } from "../usage-control.ts";
import { usageLimits } from "../usage-limits.ts";
import { guardPilotRelease, PilotWriteGate } from "../pilot-operations.ts";
import {
  ANSWER_HEADER,
  askAuthoring,
  FRONT_DOOR_HEADER,
  SESSION_ENDED_PATH,
} from "./handover.ts";
import { acceptWebSocket } from "./socket-fixture.ts";
import { registerWebApp } from "./web-app.ts";

const secret = randomBytes(32).toString("base64url");
const project = randomUUID();
const other = randomUUID();
const PUBLIC = "https://vera.example";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type Claims = Record<string, string | number>;
type Seen = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  claims: Claims;
  body: string;
};
const answerTo = (statement: unknown) =>
  createHmac("sha256", secret)
    .update("vera-front-door-answer/v1\n")
    .update(String(statement))
    .digest("base64url");

/** Stand-in for Authoring: keeps what arrived, and closes sockets when told to. */
async function standIn(
  options: {
    honest?: boolean;
    reportReadiness?: "true" | "false";
    deaf?: boolean;
    room?: boolean;
    /** Keeps a request unanswered until this settles, as a busy service does. */
    hold?: (incoming: IncomingMessage) => Promise<void> | undefined;
    respond?: (request: Seen) => {
      status: number;
      body: string;
      headers?: OutgoingHttpHeaders;
    };
  } = {},
) {
  const running = { now: 0, most: 0 };
  let onEdit: (data: Buffer) => void = () => undefined;
  const seen: Seen[] = [];
  const live = new Map<string, ReturnType<typeof acceptWebSocket>[]>();
  const ended: string[] = [];
  const claimsOf = (incoming: IncomingMessage): Claims => {
    const [, claims = "", signature] = String(
      incoming.headers[FRONT_DOOR_HEADER],
    ).split(".");
    expect(signature).toBe(
      createHmac("sha256", secret)
        .update("vera-front-door/v1\n")
        .update(claims)
        .digest("base64url"),
    );
    return JSON.parse(Buffer.from(claims, "base64url").toString()) as Claims;
  };
  const answer = (incoming: IncomingMessage) =>
    options.honest === false
      ? "forged"
      : answerTo(incoming.headers[FRONT_DOOR_HEADER]);
  const server = createServer((incoming, outgoing) => {
    let body = "";
    incoming.on("data", (chunk: Buffer) => (body += chunk.toString("latin1")));
    incoming.on("end", async () => {
      const claims = claimsOf(incoming);
      if (incoming.url === SESSION_ENDED_PATH) {
        ended.push(String(claims.sessionId));
        if (!options.deaf)
          for (const side of live.get(String(claims.sessionId)) ?? [])
            side.close(4401);
        outgoing.writeHead(204, { [ANSWER_HEADER]: answer(incoming) }).end();
        return;
      }
      const request = {
        method: incoming.method!,
        url: incoming.url!,
        headers: incoming.headers,
        claims,
        body,
      };
      seen.push(request);
      running.most = Math.max(running.most, ++running.now);
      await options.hold?.(incoming);
      running.now--;
      const response = options.respond?.(request);
      outgoing.writeHead(response?.status ?? 200, {
        [ANSWER_HEADER]: answer(incoming),
        ...(options.reportReadiness && {
          "x-vera-problem-reports-configured": options.reportReadiness,
        }),
        "content-type": "text/plain",
        ...response?.headers,
        "content-security-policy": "default-src 'none'",
        "set-cookie": "__Host-vera_session=stolen",
        "x-inside": "detail",
      });
      outgoing.end(response?.body ?? "from authoring");
    });
  });
  server.on("upgrade", (incoming, socket) => {
    const claims = claimsOf(incoming);
    seen.push({
      method: "UPGRADE",
      url: incoming.url!,
      headers: incoming.headers,
      claims,
      body: "",
    });
    const key = String(claims.sessionId);
    const side = acceptWebSocket(
      incoming,
      socket,
      ({ opcode, data }) => {
        if (opcode === 2) onEdit(data);
        if (options.room)
          for (const other of [...live.values()].flat())
            if (other !== side) other.send(data);
      },
      `${ANSWER_HEADER}: ${answer(incoming)}\r\n`,
    );
    live.set(key, [...(live.get(key) ?? []), side]);
  });
  const raw: string[] = [];
  server.on("connection", (socket) => {
    socket.prependListener("data", (part: Buffer) =>
      raw.push(part.toString("latin1")),
    );
  });
  await listen(server);
  return {
    raw,
    port: (server.address() as AddressInfo).port,
    seen,
    live,
    ended,
    running,
    onEdit: (next: (data: Buffer) => void) => void (onEdit = next),
  };
}
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
}

async function settleRequests(
  server: Server,
  ...requests: (Promise<unknown> | undefined)[]
) {
  // Drop connections that are still open when cleanup runs out of time.
  const watchdog = setTimeout(() => server.closeAllConnections(), 8_000);
  try {
    return await Promise.allSettled(requests);
  } finally {
    clearTimeout(watchdog);
  }
}

type Reply = {
  status: number;
  headers: IncomingMessage["headers"];
  body: string;
};
const send = (
  port: number,
  method: string,
  path: string,
  headers: OutgoingHttpHeaders,
  body?: string,
) =>
  new Promise<Reply>((resolve, reject) => {
    const outgoing = httpRequest(
      { host: "127.0.0.1", port, method, path, headers, agent: false },
      (response) => {
        let text = "";
        response.once("aborted", () =>
          reject(new Error("HTTP response aborted")),
        );
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => (text += chunk.toString()));
        response.on("end", () =>
          resolve({
            status: response.statusCode!,
            headers: response.headers,
            body: text,
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });

it("rejects a partial response when the cleanup watchdog closes it", async () => {
  const server = createServer((_incoming, outgoing) => {
    outgoing.writeHead(200, { "content-length": 20 });
    outgoing.write("partial body");
  });
  await listen(server);
  const port = (server.address() as AddressInfo).port;
  expect(await settleRequests(server, send(port, "GET", "/", {}))).toEqual([
    { status: "rejected", reason: new Error("HTTP response aborted") },
  ]);
});

/** A browser's upgrade by hand, so every header can be forged. */
const upgrade = (port: number, path: string, headers: OutgoingHttpHeaders) =>
  new Promise<{ status: number; socket?: Duplex; closed: Promise<number> }>(
    (resolve, reject) => {
      const outgoing = httpRequest({
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": randomBytes(16).toString("base64"),
          "sec-websocket-protocol": "vera-collaboration-v1, vera-ticket.x",
          ...headers,
        },
      });
      outgoing.on("error", reject);
      outgoing.on("response", (response) => {
        response.resume();
        resolve({ status: response.statusCode!, closed: Promise.resolve(0) });
      });
      outgoing.on("upgrade", (_response, socket) => {
        cleanup.push(() => socket.destroy());
        let code = 1006;
        socket.on("data", (data: Buffer) => {
          if (data[0] === 0x88) code = data.readUInt16BE(2);
        });
        socket.on("error", () => undefined);
        socket.on("end", () => socket.end());
        const closed = new Promise<number>((done) =>
          socket.on("close", () => done(code)),
        );
        resolve({ status: 101, socket, closed });
      });
      outgoing.end();
    },
  );
const edit = Buffer.from([0x82, 0x83, 0, 0, 0, 0, 2, 1, 1]);

const user = { id: randomUUID(), externalSubject: "s", displayName: "A" };
const someoneElse = { ...user, id: randomUUID(), displayName: "B" };
function fakeCatalog() {
  const state = {
    generation: 0,
    disabled: false,
    members: new Set<string>([project]),
    revokedSessions: new Set<string>(),
  };
  const catalog = {
    revokeBrowserSession: async (key: string) => {
      state.revokedSessions.add(key);
    },
    isBrowserSessionRevoked: async (key: string) =>
      state.revokedSessions.has(key),
    subjectAdmission: async () => ({
      disabled: state.disabled,
      generation: state.generation,
    }),
    canStartProjects: async () => true,
    // As in the database: a person's subject is the one that was asked for.
    findUserByVerifiedSubject: async (subject: string) => ({
      ...(subject.endsWith("#two") ? someoneElse : user),
      externalSubject: subject,
    }),
    listProjects: async () => [],
    library: {
      getStillObject: async () => ({
        contentType: "image/png",
        bytes: Buffer.from("synthetic still bytes"),
      }),
      getReferencePictureObject: async () => ({
        contentType: "image/png",
        bytes: Buffer.from("synthetic reference picture bytes"),
      }),
      getAudioPlayback: async () => ({
        contentType: "audio/mpeg",
        bytes: Buffer.from("synthetic audio bytes"),
      }),
      getSavedPageWords: async () => ({
        object: { bytes: Buffer.from("[]") },
      }),
      getSavedPageStrip: async () => ({
        contentType: "image/png",
        bytes: Buffer.from("synthetic saved page strip"),
      }),
    },
    createProject: async (_actor: unknown, input: { name: string }) => ({
      id: randomUUID(),
      name: input.name,
    }),
    recordOwnObservedShellMode: async () => undefined,
    getOwnMembership: async (_actor: unknown, id: string) => {
      if (!state.members.has(id))
        throw Object.assign(new Error("no"), { statusCode: 403 });
      return { role: "owner" };
    },
  };
  return {
    state,
    catalog: catalog as unknown as CloudApiDependencies["catalog"],
  };
}

async function frontDoor(
  options: {
    origin?: string;
    throughTunnel?: boolean;
    people?: readonly string[];
    retainedSessions?: MemorySessionStore;
    idleMs?: number;
    now?: () => number;
    recheckMs?: number;
    browsersPerAccount?: number;
    authoring?: Awaited<ReturnType<typeof standIn>>;
    extra?: Partial<CloudApiDependencies>;
  } = {},
) {
  const authoring = options.authoring ?? (await standIn());
  const { state, catalog } = fakeCatalog();
  const revoked: string[] = [];
  const provider = {
    revoke: async (token: string) => void revoked.push(token),
    logoutUrl: () => "https://idp.example/logout",
  } as never;
  const sessions =
    options.retainedSessions ??
    new MemorySessionStore(
      provider,
      options.now,
      options.idleMs,
      undefined,
      undefined,
      undefined,
      options.browsersPerAccount,
    );
  const now = options.now ?? Date.now;
  const signIn = (account = "one") => {
    const { id, session } = sessions.create(
      {
        subject: `cognito:issuer#${account}`,
        expiresAtMs: now() + 86_400_000,
        refreshToken: "r",
      } as never,
      now(),
      state.generation,
    );
    return { cookie: `${SESSION_COOKIE}=${id}`, csrf: session.csrf, session };
  };
  // A Mac browser on the plain listener needs the port in its origin.
  // Pick below the ephemeral range, where port 0 listeners and outgoing
  // connections do not take ports (#1236).
  const reserve = createServer();
  let port = 0;
  for (let attempt = 1; !port; attempt++) {
    const candidate = 20_000 + randomInt(10_000);
    try {
      await new Promise<void>((resolve, reject) => {
        reserve.once("error", reject);
        reserve.listen(candidate, "127.0.0.1", () => {
          reserve.off("error", reject);
          resolve();
        });
      });
      port = candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (attempt === 10) throw error;
    }
  }
  await new Promise((r) => reserve.close(r));
  const origin = options.origin ?? `http://127.0.0.1:${port}`;
  const auth = createBrowserAuth({
    publicOrigin: origin,
    trustedProxyPeers: ["127.0.0.1"],
    provider,
    catalog,
    sessions,
  });
  const app = createCloudApi({
    catalog,
    browserAuth: auth,
    authenticate: (request) => auth.authenticate(request),
    authoring: {
      port: authoring.port,
      secret,
      throughTunnel: options.throughTunnel ?? false,
      ...(options.people && { people: options.people }),
      sessions: auth.frontDoor,
      ...(options.recheckMs ? { recheckMs: options.recheckMs } : {}),
    },
    ...options.extra,
  });
  cleanup.push(() => app.close());
  // The origin already names this port, so a taken one is retried, not replaced.
  const start = async () => {
    for (let attempt = 1; ; attempt++)
      try {
        return await app.listen({ host: "127.0.0.1", port });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        if (attempt === 20) throw error;
        await new Promise((r) => setTimeout(r, 50));
      }
  };
  const host = new URL(origin).host;
  const headers = (who: { cookie: string; csrf: string }, change = false) => ({
    host,
    cookie: who.cookie,
    "sec-fetch-site": "same-origin",
    ...(change
      ? { origin, "x-vera-csrf": who.csrf, "content-type": "application/json" }
      : {}),
  });
  return {
    app,
    catalog,
    port,
    origin,
    host,
    authoring,
    state,
    sessions,
    revoked,
    signIn,
    start,
    headers,
  };
}

const live = `/authoring/projects/${project}/collaboration`;
const dictionaryWords = `/authoring/projects/${project}/dictionary/words`;
const dictionaryWord = "l'été";
const encodedWord = encodeURIComponent(dictionaryWord);
/** One real example of every row in the design's address table. */
const requests: [method: string, path: string, forwarded: boolean][] = [
  ["GET", `/p/${project}/authoring`, true],
  ["GET", "/next/app.js", true],
  ["GET", "/next/frame.css", true],
  ["GET", "/next/fonts/Inter-Regular.ttf", true],
  ["GET", "/next/youtube-logo.svg", true],
  ["GET", "/live-authoring.js", true],
  ["GET", "/authoring.css", true],
  ["GET", "/contracts/browser/authoring-v2-json.js", true],
  ["GET", "/contracts/browser/graphic-background-effect.js", true],
  ["GET", "/authoring/account", true],
  ["GET", `/authoring/projects/${project}`, true],
  ["GET", `/authoring/projects/${project}/document`, true],
  ["GET", `/authoring/projects/${project}/comments?limit=5`, true],
  ["PUT", `/authoring/projects/${project}/document`, true],
  ["PATCH", `/authoring/projects/${project}/settings`, true],
  ["POST", `/authoring/projects/${project}/agent-pairing-offers`, true],
  [
    "DELETE",
    `/authoring/projects/${project}/agent-pairing-offers/${other}`,
    true,
  ],
  ["DELETE", `/authoring/projects/${project}/agents/${other}`, true],
  ["DELETE", `${dictionaryWords}/${encodedWord}`, true],
  ["POST", `/authoring/projects/${project}/collaboration-ticket`, true],
  ["GET", `/authoring/research/${project}/library-counts`, true],
  ["POST", "/authoring/command", true],
  ["POST", "/authoring/research-replace/undo", true],
  ["POST", "/api/problem-reports", true],
  ["POST", "/authoring/account/sign-out", false],
];
const body = (method: string) =>
  ["GET", "DELETE"].includes(method) ? undefined : "{}";

describe("every Authoring address", () => {
  it("answers a signed-in browser and hands over exactly who is asking", async () => {
    const f = await frontDoor({
      authoring: await standIn({ reportReadiness: "true" }),
    });
    await f.start();
    const who = f.signIn();
    for (const [method, path, forwarded] of requests) {
      if (!forwarded) continue;
      const before = f.authoring.seen.length;
      const reply = await send(
        f.port,
        method,
        path,
        f.headers(who, method !== "GET"),
        body(method),
      );
      expect(reply.status, `${method} ${path}`).toBe(200);
      expect(reply.body).toBe("from authoring");
      expect(reply.headers["content-security-policy"]).toBe(
        "default-src 'none'",
      );
      for (const name of [
        "set-cookie",
        "x-inside",
        ANSWER_HEADER,
        "x-vera-problem-reports-configured",
      ])
        expect(reply.headers[name], name).toBeUndefined();
      const [arrived] = f.authoring.seen.slice(before);
      expect(arrived!.method).toBe(method);
      expect(arrived!.url).toBe(
        path.endsWith("/authoring") ? `/next/?project=${project}` : path,
      );
      expect(arrived!.claims).toMatchObject({
        method,
        path: arrived!.url,
        expiresAt: f.sessions.lastMomentMs(who.session),
      });
      // Page files name nobody; everything else names the catalog person.
      if (
        /\.(?:js|css|ttf)$/u.test(path) ||
        path === "/next/youtube-logo.svg"
      ) {
        expect(arrived!.claims.kind).toBe("asset");
        expect(arrived!.claims).not.toHaveProperty("personId");
      } else
        expect(arrived!.claims).toMatchObject({
          kind: "http",
          personId: user.id,
          csrfToken: who.csrf,
        });
      // The session cookie and its key stay here.
      const everything = JSON.stringify(arrived);
      expect(everything).not.toContain(who.cookie.split("=")[1]);
      expect(arrived!.headers.host).toBe(`127.0.0.1:${f.authoring.port}`);
      if (method !== "GET") {
        expect(arrived!.headers.origin).toBe(
          `http://127.0.0.1:${f.authoring.port}`,
        );
        expect(arrived!.body).toBe(body(method) ?? "");
      }
    }
    expect(
      (await upgrade(f.port, live, { ...f.headers(who, true) })).status,
    ).toBe(101);
  });

  it("refuses everyone without a session, page files included", async () => {
    const f = await frontDoor();
    await f.start();
    const ended = f.signIn();
    await f.sessions.invalidate(ended.cookie.split("=")[1]);
    for (const who of [{ cookie: "", csrf: "x" }, ended]) {
      for (const [method, path] of requests) {
        const { status, headers } = await send(
          f.port,
          method,
          path,
          f.headers(who, method !== "GET"),
          body(method),
        );
        // Only the page itself goes to sign-in, and it comes back here.
        if (path.startsWith("/p/")) {
          expect(status).toBe(303);
          expect(headers.location).toBe(
            "/auth/login?returnTo=" + encodeURIComponent(path),
          );
        } else expect(status, `${method} ${path}`).toBe(401);
      }
      expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
        401,
      );
    }
    expect(f.authoring.seen).toEqual([]);
  });

  it("needs the exact origin and the session's token on every change and upgrade", async () => {
    const f = await frontDoor();
    await f.start();
    const who = f.signIn();
    const stranger = f.signIn();
    const good = f.headers(who, true);
    for (const [method, path] of requests) {
      if (method === "GET") {
        // A bookmark has no origin and works; a foreign one never does.
        expect(
          (
            await send(f.port, method, path, {
              ...f.headers(who),
              origin: "https://evil.example",
            })
          ).status,
          path,
        ).toBe(403);
        continue;
      }
      for (const bad of [
        { ...good, origin: undefined },
        { ...good, origin: "null" },
        { ...good, origin: "https://evil.example" },
        { ...good, "x-vera-csrf": undefined },
        { ...good, "x-vera-csrf": stranger.csrf },
      ])
        expect(
          (
            await send(
              f.port,
              method,
              path,
              JSON.parse(JSON.stringify(bad)),
              body(method),
            )
          ).status,
          `${method} ${path} ${JSON.stringify(bad)}`,
        ).toBe(403);
    }
    for (const origin of [
      undefined,
      "null",
      "https://evil.example",
      f.origin + ".evil.example",
    ])
      expect(
        (
          await upgrade(f.port, live, {
            ...f.headers(who),
            ...(origin ? { origin } : {}),
          })
        ).status,
        String(origin),
      ).toBe(403);
    expect(f.authoring.seen).toEqual([]);
  });

  it("strips identity, credential and proxy headers a browser sends", async () => {
    const f = await frontDoor({ throughTunnel: true });
    await f.start();
    const who = f.signIn();
    const forged = {
      [FRONT_DOOR_HEADER]: "v1.e30.forged",
      "X-VERA-Front-Door-Person": other,
      "x-vera-session": "0".repeat(64),
      "x-user-id": other,
      "cf-connecting-ip": "203.0.113.9",
      "x-forwarded-for": "203.0.113.9",
      cookie: who.cookie + "; other=1",
    };
    expect(
      (
        await send(f.port, "GET", `/authoring/projects/${project}/access`, {
          ...f.headers(who),
          ...forged,
        })
      ).status,
    ).toBe(200);
    expect(
      (await upgrade(f.port, live, { ...f.headers(who, true), ...forged }))
        .status,
    ).toBe(101);
    expect(f.authoring.seen).toHaveLength(2);
    for (const { headers, claims } of f.authoring.seen) {
      expect(claims.personId).toBe(user.id);
      for (const name of Object.keys(forged))
        if (name !== FRONT_DOOR_HEADER)
          expect(headers[name.toLowerCase()], name).toBeUndefined();
    }
    // A bearer is refused outright, as everywhere in browser mode.
    expect(
      (
        await send(f.port, "GET", "/authoring/account", {
          ...f.headers(who),
          authorization: "Bearer x",
        })
      ).status,
    ).toBe(401);
  });

  it("knows nothing outside the list, however it is written", async () => {
    const f = await frontDoor();
    await f.start();
    const who = f.signIn();
    for (const [method, path, expectedStatus = 404] of [
      ["POST", "/v1/agent-pairing/consume"],
      ["POST", `/v1/agent/projects/${project}/heartbeat`],
      ["GET", `/v1/projects/${project}/document`],
      ["POST", "/authoring/projects"],
      ["POST", "/authoring/account/sign-in"],
      ["POST", "/authoring/session"],
      ["GET", "/next/"],
      ["GET", "/next/../v1/x.js"],
      ["GET", "/next/regions/a.js"],
      ["GET", "/next/other.svg"],
      ["POST", "/next/youtube-logo.svg"],
      ["GET", "/next/%79outube-logo.svg"],
      ["GET", "/authoring/script-preview-media/bytes/short/video"],
      ["GET", `/authoring/script-preview-media/bytes/${"A".repeat(64)}/video`],
      ["GET", `/authoring/script-preview-media/bytes/${"a".repeat(64)}/other`],
      [
        "GET",
        `/authoring/script-preview-media/bytes/${"a".repeat(64)}/video?v=1`,
      ],
      ["POST", `/authoring/script-preview-media/bytes/${"a".repeat(64)}/video`],
      ["GET", `/authoring/projects/${project}/../../v1`],
      ["GET", `/authoring//projects/${project}`],
      ["GET", `/authoring/projects/${project}/document/`],
      ["GET", `/authoring/%70rojects/${project}/document`],
      ["GET", `/%61uthoring/projects/${project}/document`],
      ["GET", `/authoring/projects/${project}%2fdocument`],
      ["GET", `/authoring/projects/${project.toUpperCase()}/document`],
      ["GET", `/Authoring/projects/${project}/document`],
      ["DELETE", `/authoring/projects/${project}`],
      ["DELETE", `/authoring/projects/${project}/document`],
      ["DELETE", `/authoring/projects/${project}/members/${other}`],
      ["DELETE", `/authoring/projects/${project}/agents`],
      ["DELETE", `/authoring/projects/${project}/agents/${other}/rotate`],
      ["DELETE", "/authoring/projects/not-a-uuid/dictionary/words/example"],
      ["DELETE", dictionaryWords],
      ["DELETE", `${dictionaryWords}/`],
      ["DELETE", `${dictionaryWords}/one/two`],
      ["DELETE", `${dictionaryWords}/one%2Ftwo`],
      ["DELETE", `${dictionaryWords}/one%5ctwo`],
      ["DELETE", `${dictionaryWords}/.`],
      ["DELETE", `${dictionaryWords}/..`],
      ["DELETE", `${dictionaryWords}/.%2e`],
      ["DELETE", `${dictionaryWords}/%2e`],
      ["DELETE", `${dictionaryWords}/%`, 400],
      ["DELETE", `${dictionaryWords}/%xz`, 400],
      ["DELETE", `${dictionaryWords}/%C3`, 400],
      ["POST", SESSION_ENDED_PATH],
      ["GET", live],
    ] as const) {
      const { status } = await send(
        f.port,
        method,
        path,
        f.headers(who, method !== "GET"),
        body(method),
      );
      expect(status, `${method} ${path}`).toBe(expectedStatus);
    }
    // Only the exact live address is ever an upgrade; anything else stays an
    // ordinary request and meets the ordinary list.
    for (const path of [live + "/", live.toUpperCase()])
      expect(
        (await upgrade(f.port, path, f.headers(who, true))).status,
        path,
      ).toBe(404);
    expect(f.authoring.seen).toEqual([]);
  });

  it("passes byte ranges to Authoring only for signed-in same-origin Preview reads", async () => {
    const path = `/authoring/script-preview-media/bytes/${"a".repeat(64)}/video`;
    const authoring = await standIn({
      respond: () => ({
        status: 206,
        body: "preview",
        headers: { "accept-ranges": "bytes", "content-range": "bytes 1-7/8" },
      }),
    });
    const f = await frontDoor({ authoring });
    await f.start();
    const who = f.signIn();
    const mediaHeaders = {
      origin: f.origin,
      range: "bytes=1-7",
      "sec-fetch-site": "same-origin",
      "sec-fetch-dest": "video",
      "sec-fetch-mode": "no-cors",
    };
    const headers = {
      ...mediaHeaders,
      ...f.headers(who),
      "x-browser-only": "private",
    };
    expect((await send(f.port, "GET", path, mediaHeaders)).status).toBe(401);
    for (const invalid of [
      { origin: "https://unrelated.example" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-dest": "document" },
      { "sec-fetch-mode": "navigate" },
    ]) {
      expect(
        (await send(f.port, "GET", path, { ...headers, ...invalid })).status,
      ).toBe(403);
    }
    expect(authoring.seen).toEqual([]);

    const reply = await send(f.port, "GET", path, headers);
    expect(reply.status).toBe(206);
    expect(reply.body).toBe("preview");
    expect(reply.headers).toMatchObject({
      "accept-ranges": "bytes",
      "content-range": "bytes 1-7/8",
    });
    expect(reply.headers["set-cookie"]).toBeUndefined();
    const [read] = authoring.seen;
    expect(read!.claims).toMatchObject({
      method: "GET",
      path,
      sessionId: expect.any(String),
    });
    expect(read!.headers).toMatchObject({
      range: "bytes=1-7",
      "sec-fetch-site": "same-origin",
      "sec-fetch-dest": "video",
      "sec-fetch-mode": "no-cors",
    });
    expect(read!.headers.cookie).toBeUndefined();
    expect(read!.headers["x-browser-only"]).toBeUndefined();

    const account = await send(f.port, "GET", "/authoring/account", headers);
    expect(account.status).toBe(206);
    expect(account.headers["content-range"]).toBeUndefined();
    expect(account.headers["accept-ranges"]).toBeUndefined();
    expect(authoring.seen[1]!.headers.range).toBeUndefined();
    expect(authoring.seen[1]!.headers["sec-fetch-dest"]).toBeUndefined();
    expect(authoring.seen[1]!.headers["sec-fetch-mode"]).toBeUndefined();

    const { "content-type": _json, ...signOut } = f.headers(who, true);
    expect(
      (await send(f.port, "POST", "/authoring/account/sign-out", signOut))
        .status,
    ).toBe(200);
    expect((await send(f.port, "GET", path, headers)).status).toBe(401);
    expect(authoring.seen).toHaveLength(2);
  });

  it("sends a person who is not a member to Research, which explains", async () => {
    const f = await frontDoor();
    await f.start();
    const reply = await send(
      f.port,
      "GET",
      `/p/${other}/authoring`,
      f.headers(f.signIn()),
    );
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe(`/p/${other}/research`);
    expect(f.authoring.seen).toEqual([]);
  });

  it("lets a project member remove a dictionary word and refuses a non-member", async () => {
    const words = new Set([dictionaryWord]);
    const authoring = await standIn({
      respond: ({ method, url, claims }) => {
        expect(method).toBe("DELETE");
        if (
          !url.startsWith(dictionaryWords + "/") ||
          claims.personId !== user.id
        )
          return { status: 403, body: "" };
        const word = decodeURIComponent(url.slice(dictionaryWords.length + 1));
        return {
          status: 200,
          body: JSON.stringify({ word, changed: words.delete(word) }),
        };
      },
    });
    const f = await frontDoor({ authoring });
    await f.start();
    const path = `${dictionaryWords}/${encodedWord}`;
    const refused = await send(
      f.port,
      "DELETE",
      path,
      f.headers(f.signIn("two"), true),
    );
    expect(refused.status).toBe(403);
    expect(words.has(dictionaryWord)).toBe(true);

    const removed = await send(
      f.port,
      "DELETE",
      path,
      f.headers(f.signIn(), true),
    );
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body)).toEqual({
      word: dictionaryWord,
      changed: true,
    });
    expect(words.has(dictionaryWord)).toBe(false);
  });

  it("keeps the idle time on contribution polls and extends it on review", async () => {
    let now = Date.now();
    const f = await frontDoor({ now: () => now, idleMs: 60_000 });
    await f.start();
    const who = f.signIn();
    const signedInAt = now;
    const path = `/authoring/projects/${project}/contributions`;

    for (const target of [path, `${path}?refresh=true`]) {
      now += 10_000;
      expect((await send(f.port, "GET", target, f.headers(who))).status).toBe(
        200,
      );
      expect(who.session.lastSeenMs).toBe(signedInAt);
    }
    now += 10_000;
    const reviewed = await send(
      f.port,
      "POST",
      `${path}/review`,
      f.headers(who, true),
      JSON.stringify({
        boundaryToken: "synthetic",
        clientMutationId: randomUUID(),
      }),
    );
    expect(reviewed.status).toBe(200);
    expect(who.session.lastSeenMs).toBe(now);
  });
});

describe("the tunnel switch", () => {
  const all = async (
    f: Awaited<ReturnType<typeof frontDoor>>,
    extra: OutgoingHttpHeaders,
  ) => {
    const who = f.signIn();
    const statuses = new Set<number>();
    for (const [method, path] of requests.filter(
      ([, , forwarded]) => forwarded,
    )) {
      const { status, headers } = await send(
        f.port,
        method,
        path,
        { ...f.headers(who, method !== "GET"), ...extra },
        body(method),
      );
      // Only a refused page goes anywhere: to the same project's Research (#306).
      if (status === 303) {
        expect([method, path]).toEqual(["GET", `/p/${project}/authoring`]);
        expect(headers.location).toBe(`/p/${project}/research`);
      }
      statuses.add(status);
    }
    statuses.add(
      (await upgrade(f.port, live, { ...f.headers(who, true), ...extra }))
        .status,
    );
    return [...statuses].sort();
  };

  it("off: refuses every address and upgrade through the tunnel, and serves the Mac", async () => {
    const f = await frontDoor();
    await f.start();
    expect(await all(f, {})).toEqual([101, 200]);
    const served = f.authoring.seen.length;
    for (const marker of [
      { "cf-connecting-ip": "203.0.113.9" },
      { "cf-ray": "abc" },
      { "cf-access-jwt-assertion": "x.y.z" },
      { "x-forwarded-for": "203.0.113.9" },
      { "x-forwarded-proto": "https" },
      { via: "1.1 proxy" },
    ])
      expect(await all(f, marker), JSON.stringify(marker)).toEqual([303, 403]);
    expect(f.authoring.seen).toHaveLength(served);
  });

  it("off: refuses the public host even if a tunnel dropped its headers", async () => {
    const f = await frontDoor({ origin: PUBLIC });
    await f.start();
    expect(await all(f, {})).toEqual([303, 403]);
    expect(f.authoring.seen).toEqual([]);
  });

  it("on: serves the public host through the same gate", async () => {
    const f = await frontDoor({ origin: PUBLIC, throughTunnel: true });
    await f.start();
    expect(await all(f, { "cf-ray": "abc" })).toEqual([101, 200]);
  });

  it("serves the Mac-only listener, and refuses a proxy there", async () => {
    const authoring = await standIn();
    const { catalog } = fakeCatalog();
    const issuer = "https://issuer.example";
    const port = 43_000 + Math.floor(Math.random() * 900);
    const entry = createOwnerEntry({
      catalog,
      issuer,
      subject: `cognito:${issuer}#${randomUUID()}`,
      port,
      authoringAvailable: true,
      publicPort: 1,
      operatorPort: 2,
      sessionAbsoluteMs: 3_600_000,
      sessionIdleMs: 3_600_000,
    });
    const app = createCloudApi({
      catalog,
      ...entry.auth,
      authoring: {
        port: authoring.port,
        secret,
        throughTunnel: false,
        sessions: entry.frontDoor,
      },
    });
    await app.listen({ host: "127.0.0.1", port });
    cleanup.push(() => app.close());
    const home = await mkdtemp(join(await realpath(tmpdir()), "vera-owner-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    await entry.writeLauncher(home);
    const launch = /name="launch" value="([\w-]+)"/u.exec(
      await readFile(join(home, "VERA Research.html"), "utf8"),
    )![1]!;
    const host = `127.0.0.1:${port}`;
    const signIn = async () => {
      const opened = await send(
        port,
        "POST",
        "/auth/owner",
        { host, origin: "null", "content-type": "text/plain" },
        "launch=" + launch,
      );
      const cookie = opened.headers["set-cookie"]![0]!.split(";")[0]!;
      const session = JSON.parse(
        (await send(port, "GET", "/api/session", { host, cookie })).body,
      ) as {
        csrfToken: string;
        authoringAvailable?: boolean;
        authoringGated?: boolean;
      };
      expect(session.authoringAvailable).toBe(true);
      expect(session.authoringGated).toBe(false);
      return {
        host,
        cookie,
        origin: `http://${host}`,
        "x-vera-csrf": session.csrfToken,
        "content-type": "application/json",
      };
    };
    const headers = await signIn();
    expect(
      (
        await send(port, "GET", `/p/${project}/authoring`, {
          host,
          cookie: headers.cookie,
        })
      ).status,
    ).toBe(200);
    expect(
      (await send(port, "POST", "/authoring/command", headers, "{}")).status,
    ).toBe(200);
    const open = await upgrade(port, live, headers);
    expect(open.status).toBe(101);
    expect(
      (
        await send(port, "GET", "/authoring/account", {
          ...headers,
          "cf-ray": "abc",
        })
      ).status,
    ).toBe(403);
    expect(
      (await upgrade(port, live, { ...headers, "cf-ray": "abc" })).status,
    ).toBe(403);
    // Opening the launcher again replaces the one session.
    await signIn();
    expect(await open.closed).toBe(4401);
    expect(
      (await send(port, "GET", "/authoring/account", headers)).status,
    ).toBe(401);
  });
});

describe("named Authoring admission (#1191)", () => {
  it("admits the verified named actor on every address, not a stranger or forged identity", async () => {
    const f = await frontDoor({ origin: PUBLIC, people: [user.id] });
    await f.start();
    const named = f.signIn();
    const unnamed = f.signIn("two");
    const stale = f.signIn();
    // Durable revocation leaves a memory entry: known() is not authority.
    f.state.revokedSessions.add(digestSecret(stale.cookie.split("=")[1]!));
    for (const [method, path, forwarded] of requests) {
      const before = f.authoring.seen.length;
      const denied = [];
      for (const who of [{ cookie: "", csrf: "x" }, unnamed, stale]) {
        const answer = await send(
          f.port,
          method,
          path,
          {
            ...f.headers(who, method !== "GET"),
            "x-user-id": user.id,
            "x-vera-person-id": user.id,
            "x-forwarded-for": "127.0.0.1",
          },
          body(method),
        );
        if (path.startsWith("/p/")) {
          expect(answer.status).toBe(303);
          expect(answer.headers.location).toBe(`/p/${project}/research`);
        } else {
          expect(answer.status, path).toBe(403);
          expect(JSON.parse(answer.body).error.code).toBe(
            "authoring_not_available",
          );
          denied.push(answer.body);
        }
      }
      expect(new Set(denied).size).toBeLessThanOrEqual(1);
      expect(f.authoring.seen).toHaveLength(before);
      if (!forwarded) continue;
      const allowed = await send(
        f.port,
        method,
        path,
        f.headers(named, method !== "GET"),
        body(method),
      );
      expect(allowed.status, path).toBe(200);
      const claims = f.authoring.seen.at(-1)!.claims;
      if (
        /\.(?:js|css|ttf)$/u.test(path) ||
        path === "/next/youtube-logo.svg"
      ) {
        expect(claims.kind).toBe("asset");
        expect(claims).not.toHaveProperty("personId");
        expect(claims).not.toHaveProperty("csrfToken");
      } else {
        expect(claims).toMatchObject({
          kind: "http",
          personId: user.id,
          csrfToken: named.csrf,
        });
      }
    }
    const before = f.authoring.seen.length;
    for (const who of [unnamed, stale, { cookie: "", csrf: "x" }]) {
      expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
        403,
      );
      expect(
        (
          await upgrade(
            f.port,
            live.replace(project, other),
            f.headers(who, true),
          )
        ).status,
      ).toBe(403);
      for (const id of [project, other]) {
        const response = await send(
          f.port,
          "GET",
          `/p/${id}/authoring`,
          f.headers(who),
        );
        expect(response.status).toBe(303);
        expect(response.headers.location).toBe(`/p/${id}/research`);
      }
    }
    expect(
      (await send(f.port, "GET", `/p/${other}/authoring`, f.headers(named)))
        .headers.location,
    ).toBe(`/p/${other}/research`);
    expect(
      (
        await send(
          f.port,
          "POST",
          "/authoring/command",
          { ...f.headers(named, true), "x-vera-csrf": "wrong" },
          "{}",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await upgrade(f.port, live, {
          ...f.headers(named, true),
          origin: "https://other.example",
        })
      ).status,
    ).toBe(403);
    expect(f.authoring.seen).toHaveLength(before);
    const tab = await upgrade(f.port, live, f.headers(named, true));
    expect(tab.status).toBe(101);
    expect(f.authoring.seen.at(-1)!.claims).toMatchObject({
      kind: "upgrade",
      personId: user.id,
    });
    const { "content-type": _json, ...signOut } = f.headers(
      named,
      true,
    ) as Record<string, string>;
    expect(
      (await send(f.port, "POST", "/authoring/account/sign-out", signOut))
        .status,
    ).toBe(200);
    expect(await tab.closed).toBe(4401);
    expect((await upgrade(f.port, live, f.headers(named, true))).status).toBe(
      403,
    );
  });

  it("holds a shared lease during named asset lookup and releases the sign-out lookup before revoking", async () => {
    const { lifetime } = await sharedLock();
    let active = 0;
    const enter = lifetime.enter.bind(lifetime);
    vi.spyOn(lifetime, "enter").mockImplementation(async (...args) => {
      const lease = await enter(...args);
      active++;
      return {
        ...lease,
        complete: async () => {
          await lease.complete();
          active--;
        },
      };
    });
    const f = await frontDoor({
      origin: PUBLIC,
      people: [user.id],
      extra: { sharedAdmission: lifetime },
    });
    const find = f.catalog.findUserByVerifiedSubject.bind(f.catalog);
    const lookup = vi
      .spyOn(f.catalog, "findUserByVerifiedSubject")
      .mockImplementation(async (...args) => {
        expect(active).toBe(1);
        return find(...args);
      });
    const revoke = f.catalog.revokeBrowserSession.bind(f.catalog);
    const revoked = vi
      .spyOn(f.catalog, "revokeBrowserSession")
      .mockImplementation(async (...args) => {
        expect(active).toBe(1);
        return revoke(...args);
      });
    await f.start();
    const who = f.signIn();
    expect(
      (await send(f.port, "GET", "/next/app.js", f.headers(who))).status,
    ).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(active).toBe(0));
    const { "content-type": _json, ...signOut } = f.headers(
      who,
      true,
    ) as Record<string, string>;
    expect(
      (await send(f.port, "POST", "/authoring/account/sign-out", signOut))
        .status,
    ).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(revoked).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(active).toBe(0));
  });

  it("ends the connection on restart and denies the still-valid cookie after removal", async () => {
    const f = await frontDoor({ origin: PUBLIC, people: [user.id] });
    await f.start();
    const who = f.signIn();
    const tab = await upgrade(f.port, live, f.headers(who, true));
    expect(tab.status).toBe(101);
    await f.app.close();
    await tab.closed;
    const restarted = await frontDoor({
      origin: PUBLIC,
      people: [someoneElse.id],
      retainedSessions: f.sessions,
    });
    await restarted.start();
    expect(
      (
        await send(
          restarted.port,
          "GET",
          "/api/session",
          restarted.headers(who),
        )
      ).status,
    ).toBe(200);
    const state = JSON.parse(
      (
        await send(
          restarted.port,
          "GET",
          "/api/session",
          restarted.headers(who),
        )
      ).body,
    );
    expect(state).toMatchObject({
      authenticated: true,
      registered: true,
      authoringGated: true,
    });
    expect(
      (
        await send(
          restarted.port,
          "GET",
          "/next/app.js",
          restarted.headers(who),
        )
      ).status,
    ).toBe(403);
    expect(
      (await upgrade(restarted.port, live, restarted.headers(who, true)))
        .status,
    ).toBe(403);
    expect(restarted.authoring.seen).toEqual([]);
  });
});

describe("ending a session", () => {
  it.each(["/auth/logout", "/authoring/account/sign-out"])(
    "%s in one tab closes that person's connection in another, and nobody else's",
    async (path) => {
      const f = await frontDoor();
      await f.start();
      const who = f.signIn();
      const colleague = f.signIn();
      const tab = await upgrade(f.port, live, f.headers(who, true));
      const theirs = await upgrade(f.port, live, f.headers(colleague, true));
      // The browser sends no body and so no content type.
      const { "content-type": _json, ...signOut } = f.headers(
        who,
        true,
      ) as Record<string, string>;
      const reply = await send(f.port, "POST", path, signOut);
      expect(reply.status).toBe(200);
      expect(String(reply.headers["set-cookie"])).toContain(
        `${SESSION_COOKIE}=;`,
      );
      expect(await tab.closed).toBe(4401);
      expect(
        (await send(f.port, "GET", "/authoring/account", f.headers(who)))
          .status,
      ).toBe(401);
      expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
        401,
      );
      expect(
        (await send(f.port, "GET", "/authoring/account", f.headers(colleague)))
          .status,
      ).toBe(200);
      expect(theirs.socket!.destroyed).toBe(false);
      expect(f.authoring.ended).toHaveLength(1);
    },
  );

  it("signs out while the identity provider cannot be reached, and grants nothing", async () => {
    const f = await frontDoor();
    await f.start();
    const who = f.signIn();
    const tab = await upgrade(f.port, live, f.headers(who, true));
    // Due for a refresh that nobody answers: not signed out, but not let in.
    who.session.tokens = { ...who.session.tokens, expiresAtMs: 0 };
    const account = () =>
      send(f.port, "GET", "/authoring/account", f.headers(who));
    expect((await account()).status).toBe(503);
    const { "content-type": _json, ...signOut } = f.headers(
      who,
      true,
    ) as Record<string, string>;
    const path = "/authoring/account/sign-out";
    const forged = { ...signOut, "x-vera-csrf": "x".repeat(43) };
    expect((await send(f.port, "POST", path, forged)).status).toBe(403);
    expect((await account()).status).toBe(503);
    expect((await send(f.port, "POST", path, signOut)).status).toBe(200);
    expect(await tab.closed).toBe(4401);
    expect((await account()).status).toBe(401);
    expect((await send(f.port, "POST", path, signOut)).status).toBe(401);
  });

  it("drops the connection itself when Authoring does not answer", async () => {
    const f = await frontDoor({ authoring: await standIn({ deaf: true }) });
    await f.start();
    const who = f.signIn();
    const tab = await upgrade(f.port, live, f.headers(who, true));
    const started = Date.now();
    await f.sessions.invalidate(who.cookie.split("=")[1]);
    expect(await tab.closed).toBe(1006);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("ends an idle session, but not one that only types", async () => {
    let now = Date.now();
    const f = await frontDoor({
      now: () => now,
      idleMs: 60_000,
      recheckMs: 20,
    });
    await f.start();
    const typist = f.signIn();
    const idle = f.signIn();
    const typing = await upgrade(f.port, live, f.headers(typist, true));
    const resting = await upgrade(f.port, live, f.headers(idle, true));
    now += 40_000;
    typing.socket!.write(edit);
    // An idle tab still renews its presence (type 3) and answers pings.
    resting.socket!.write(
      Buffer.from([0x82, 0x82, 0, 0, 0, 0, 3, 0, 0x8a, 0x80, 0, 0, 0, 0]),
    );
    await vi.waitFor(() => expect(typist.session.lastSeenMs).toBe(now));
    now += 40_000;
    expect(await resting.closed).toBe(4401);
    expect(typing.socket!.destroyed).toBe(false);
    now += 30_000;
    expect(await typing.closed).toBe(4401);
  });

  it("closes the oldest browser's connection when its account signs in once too often", async () => {
    let now = Date.now();
    const f = await frontDoor({ now: () => now, browsersPerAccount: 2 });
    await f.start();
    const colleague = f.signIn("two");
    now++;
    const typist = f.signIn();
    typist.session.tokens = {
      ...typist.session.tokens,
      refreshToken: "typist's",
    };
    now++;
    const oldest = f.signIn();
    oldest.session.tokens = {
      ...oldest.session.tokens,
      refreshToken: "oldest's",
    };
    const theirs = await upgrade(f.port, live, f.headers(colleague, true));
    const typing = await upgrade(f.port, live, f.headers(typist, true));
    const resting = await upgrade(f.port, live, f.headers(oldest, true));
    // Typing is activity, so the browser that signed in first is not the oldest.
    now++;
    typing.socket!.write(edit);
    await vi.waitFor(() => expect(typist.session.lastSeenMs).toBe(now));
    now++;
    const newest = f.signIn();
    expect(await resting.closed).toBe(4401);
    expect(f.revoked).toEqual(["oldest's"]);
    expect(f.authoring.ended).toHaveLength(1);
    expect((await upgrade(f.port, live, f.headers(oldest, true))).status).toBe(
      401,
    );
    for (const who of [colleague, typist, newest])
      expect(
        (await send(f.port, "GET", "/authoring/account", f.headers(who)))
          .status,
      ).toBe(200);
    expect(typing.socket!.destroyed).toBe(false);
    expect(theirs.socket!.destroyed).toBe(false);
  });

  it("ends access when the account is disabled or admitted afresh", async () => {
    for (const change of ["disabled", "generation"] as const) {
      const f = await frontDoor({ recheckMs: 20 });
      await f.start();
      const who = f.signIn();
      const tab = await upgrade(f.port, live, f.headers(who, true));
      if (change === "disabled") f.state.disabled = true;
      else f.state.generation = 1;
      expect(await tab.closed).toBe(4401);
      expect(
        (await send(f.port, "GET", "/authoring/account", f.headers(who)))
          .status,
      ).toBe(401);
    }
  });

  it("drops a connection whose session ended after the gate but before it was registered", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "vera-gap-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const gate = new PilotWriteGate(root);
    const f = await frontDoor({
      // The periodic check must not be what saves it.
      recheckMs: 600_000,
      extra: {
        localArtifacts: {
          store: {},
          issuer: {},
          objectRoot: root,
          gate,
        } as never,
      },
    });
    await f.start();
    const who = f.signIn();
    // Asked once the gate has said yes, just before the connection is joined.
    vi.spyOn(gate, "diskPaused").mockImplementation(async () => {
      await f.sessions.invalidate(who.cookie.split("=")[1]);
      return false;
    });
    const tab = await upgrade(f.port, live, f.headers(who, true)).catch(
      () => undefined,
    );
    if (tab?.status === 101)
      expect(
        await Promise.race([
          tab.closed,
          new Promise((resolve) => setTimeout(resolve, 2_000, "still open")),
        ]),
      ).not.toBe("still open");
  });

  it("never leaves a connection that opened while the session was ending", async () => {
    const f = await frontDoor();
    await f.start();
    // Each ends at a slightly different point of its own handshake.
    const outcomes = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const who = f.signIn();
        const opening = upgrade(f.port, live, f.headers(who, true)).catch(
          () => undefined,
        );
        await new Promise((resolve) => setTimeout(resolve, i * 4));
        void f.sessions.invalidate(who.cookie.split("=")[1]);
        const tab = await opening;
        if (tab?.status === 101) await tab.closed;
        return tab?.status ?? 0;
      }),
    );
    // Without some of each this would prove nothing.
    expect(outcomes).toContain(101);
    expect(new Set(outcomes).size).toBeGreaterThan(1);
  });
});

async function sharedLock() {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "vera-front-door-"),
  );
  const gate = new SharedAdmissionGate(root);
  const identity = {
    deployment: randomUUID(),
    epoch: 1,
    database: {
      systemIdentifier: "12345",
      databaseOid: "17890",
      databaseName: "synthetic",
    },
  };
  await gate.openVerified(
    await gate.initializeClosed(identity, randomUUID()),
    () => Promise.resolve("a".repeat(64)),
  );
  const lifetime = await SharedProcessAdmission.start(
    gate,
    identity,
    "research",
  );
  cleanup.push(async () => {
    await lifetime.drain(async () => {});
    await rm(root, { recursive: true, force: true });
  });
  return { lifetime, lockPath: join(root, "gate.lock") };
}

describe("Research request places with the maintenance lock (#1052)", () => {
  const reads = "/api/projects";

  it.each(["API reads", "Research reloads"])(
    "keeps Research and Authoring responsive during 512 %s",
    async (traffic) => {
      const reloads = traffic === "Research reloads";
      const { lifetime, lockPath } = await sharedLock();
      const enter = vi.spyOn(lifetime, "enter");
      const f = await frontDoor({ extra: { sharedAdmission: lifetime } });
      f.state.members.add(other);
      const web = await mkdtemp(
        join(await realpath(tmpdir()), "vera-research-page-"),
      );
      cleanup.push(() => rm(web, { recursive: true, force: true }));
      await writeFile(join(web, "index.html"), "<main>Research</main>");
      const assetPath = "/assets/research-test.js";
      await mkdir(join(web, "assets"));
      await writeFile(join(web, assetPath), "void 0;");
      await registerWebApp(f.app, web);
      await f.start();
      const someoneElse = f.headers(f.signIn("two"));
      const open = async (...paths: string[]) => {
        for (const path of paths)
          expect((await send(f.port, "GET", path, someoneElse)).status).toBe(
            200,
          );
      };
      const measure = () =>
        Promise.all([
          open(`/p/${other}/research`, assetPath, reads),
          open(
            `/p/${other}/authoring`,
            `/authoring/projects/${other}/document`,
          ),
        ]);
      await measure();
      // Admitted flood reads stay unanswered, outside the disk lock, until the
      // neighbour has opened both: order shows blocking, on any runner (#1236).
      let releaseFlood = () => {};
      const floodHeld = new Promise<void>(
        (resolve) => (releaseFlood = resolve),
      );
      const list = f.catalog.listProjects.bind(f.catalog);
      vi.spyOn(f.catalog, "listProjects").mockImplementation(
        async (...args) => {
          if (args[0].userId === user.id) await floodHeld;
          return list(...args);
        },
      );

      const who = f.headers(f.signIn());
      const { inFlight, waiting } = usageLimits.writes;
      await vi.waitFor(() => mkdir(lockPath, { mode: 0o700 }));
      let locked = true;
      const unlock = async () => {
        if (!locked) return;
        locked = false;
        await rmdir(lockPath);
      };
      enter.mockClear();
      let refused = 0;
      let finished = 0;
      const flood = Promise.all(
        Array.from({ length: 512 }, async () => {
          const path = reloads ? `/p/${project}/research` : reads;
          const response = await send(f.port, "GET", path, who);
          if (reloads) {
            const asset = await send(f.port, "GET", assetPath, who);
            expect(response.body).toBe("<main>Research</main>");
            expect(asset.status).toBe(200);
            expect(asset.body).toBe("void 0;");
          }
          if (response.status === 429) refused++;
          finished++;
          return response;
        }),
      );
      let neighbour: ReturnType<typeof measure> | undefined;
      try {
        const holding = reloads ? 0 : inFlight.perPerson;
        // All reloads and assets must finish with the real disk lock held.
        if (reloads)
          await vi.waitFor(() => expect(finished).toBe(512), {
            timeout: 5_000,
          });
        else
          await vi.waitFor(() =>
            expect(refused).toBe(512 - inFlight.perPerson - waiting.perPerson),
          );
        expect(enter).toHaveBeenCalledTimes(holding);
        neighbour = measure();
        await vi.waitFor(
          () => expect(enter).toHaveBeenCalledTimes(holding + 2),
          { interval: 5, timeout: 400 },
        );
        await unlock();
        // A guard against hanging, not a speed limit.
        await vi.waitFor(() => neighbour, { timeout: 10_000 });
        // No admitted flood read has been answered yet.
        expect(finished).toBe(reloads ? 512 : refused);
      } finally {
        releaseFlood();
        await unlock();
        await settleRequests(f.app.server, flood, neighbour);
      }
      const replies = await flood;
      if (reloads) expect(enter).toHaveBeenCalledTimes(3);
      expect(replies.filter((reply) => reply.status === 200)).toHaveLength(
        reloads ? 512 : inFlight.perPerson + waiting.perPerson,
      );
      for (const reply of replies.filter((reply) => reply.status === 429))
        expect(reply.headers["retry-after"]).toBe("5");
    },
    30_000,
  );

  it("lets a Research save wait outside the lock while Authoring fills every place", async () => {
    const { lifetime } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    const usage = new UsageControl();
    const takePlace = vi.spyOn(usage, "takePlace");
    const releases: (() => void)[] = [];
    const authoring = await standIn({
      hold: () => new Promise<void>((resolve) => releases.push(resolve)),
    });
    const f = await frontDoor({
      authoring,
      extra: { sharedAdmission: lifetime, usage },
    });
    await f.start();
    const who = f.signIn();
    const { perPerson } = usageLimits.writes.inFlight;
    const open = Promise.all(
      Array.from({ length: perPerson }, () =>
        send(
          f.port,
          "GET",
          `/authoring/projects/${project}/document`,
          f.headers(who),
        ),
      ),
    );
    try {
      await vi.waitFor(() => expect(releases).toHaveLength(perPerson));
      takePlace.mockClear();
      const saving = f.app.inject({
        method: "POST",
        url: reads,
        headers: f.headers(who, true),
        payload: { name: "Queued Research save" },
      });
      // Start the injection and see that it reaches the queue, before it can
      // ask for the maintenance lease.
      const saved = saving.then((reply) => reply);
      await vi.waitFor(() => expect(takePlace).toHaveBeenCalledTimes(1));
      expect(enter).toHaveBeenCalledTimes(perPerson);
      releases.shift()!();
      const response = await saved;
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ name: "Queued Research save" });
      expect(authoring.running.now).toBe(perPerson - 1);
    } finally {
      for (const release of releases) release();
      await open;
    }
  }, 15_000);

  it("keeps sign-out, playback, original and saved-page downloads available with every ordinary place occupied", async () => {
    const { lifetime, lockPath } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    const usage = new UsageControl();
    const takePlace = vi.spyOn(usage, "takePlace");
    const f = await frontDoor({ extra: { sharedAdmission: lifetime, usage } });
    const { perPerson } = usageLimits.writes.inFlight;
    const who = f.signIn();
    const signOut = async (url: string) => {
      const { "content-type": _json, ...headers } = f.headers(f.signIn(), true);
      return f.app.inject({ method: "POST", url, headers });
    };
    const get = (url: string) =>
      f.app.inject({ method: "GET", url, headers: f.headers(who) });
    const still = `/api/projects/${project}/stills/${other}/assets`;
    const picture = `/api/projects/${project}/library-reference-pictures/source/${other}`;
    const savedPage = `/api/projects/${project}/saved-pages/${other}`;
    await mkdir(lockPath, { mode: 0o700 });
    const busy = Promise.all(
      Array.from({ length: perPerson }, () =>
        f.app.inject({ method: "GET", url: reads, headers: f.headers(who) }),
      ),
    );
    const open = async () =>
      Promise.all([
        signOut("/auth/logout"),
        signOut("/authoring/account/sign-out"),
        get(`/api/projects/${project}/audio/${other}/playback`),
        get(still + "/original"),
        get(picture + "/original"),
        get(savedPage + "/words"),
        get(savedPage + "/strips/0"),
      ]);
    let independent: ReturnType<typeof open> | undefined;
    let previews: Promise<Awaited<ReturnType<typeof get>>[]> = Promise.resolve(
      [],
    );
    try {
      await vi.waitFor(() => expect(enter).toHaveBeenCalledTimes(perPerson));
      previews = Promise.all([
        get(still + "/display"),
        get(picture + "/display"),
      ]);
      await vi.waitFor(() =>
        expect(takePlace).toHaveBeenCalledTimes(perPerson + 2),
      );
      independent = open();
      await vi.waitFor(() =>
        expect(enter).toHaveBeenCalledTimes(perPerson + 7),
      );
    } finally {
      await rmdir(lockPath);
    }
    const [
      research,
      authoring,
      audio,
      originalStill,
      originalPicture,
      words,
      strip,
    ] = (await independent)!;
    for (const reply of [research, authoring]) {
      expect(reply.statusCode).toBe(200);
      expect(reply.headers["set-cookie"]).toEqual(
        expect.arrayContaining([expect.stringContaining(`${SESSION_COOKIE}=`)]),
      );
    }
    expect(audio.statusCode).toBe(200);
    expect(audio.headers["content-type"]).toBe("audio/mpeg");
    expect(words.statusCode).toBe(200);
    expect(words.json()).toEqual([]);
    expect(strip.statusCode).toBe(200);
    expect(strip.body).toBe("synthetic saved page strip");
    for (const [image, bytes] of [
      [originalStill, "synthetic still bytes"],
      [originalPicture, "synthetic reference picture bytes"],
    ] as const) {
      expect(image.statusCode).toBe(200);
      expect(image.headers["content-disposition"]).toBe("attachment");
      expect(image.body).toBe(bytes);
    }
    await busy;
    for (const preview of await previews) {
      expect(preview.statusCode).toBe(200);
      expect(preview.headers["content-disposition"]).toBeUndefined();
    }
    expect(f.revoked).toHaveLength(2);
  });

  it("coalesces a saturated sign-out queue by validated session", async () => {
    const { lifetime, lockPath } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    const f = await frontDoor({ extra: { sharedAdmission: lifetime } });
    const revoke = vi.spyOn(f.catalog, "revokeBrowserSession");
    const browsers = [f.signIn(), f.signIn(), f.signIn()];
    const signOut = (
      who: (typeof browsers)[number],
      index: number,
      csrf = who.csrf,
    ) => {
      const { "content-type": _json, ...headers } = f.headers(
        { ...who, csrf },
        true,
      );
      return f.app
        .inject({
          method: "POST",
          url: index % 2 ? "/authoring/account/sign-out" : "/auth/logout",
          headers,
        })
        .then((reply) => reply);
    };
    const duplicateCount =
      usageLimits.writes.waiting.perPerson + usageLimits.ingress.signOut;
    let validated = 0;
    // Runs after Research's global checks but before the sign-out handler.
    f.app.addHook("preHandler", async () => {
      validated++;
    });
    await mkdir(lockPath, { mode: 0o700 });
    const duplicates = Array.from({ length: duplicateCount }, (_, index) =>
      signOut(browsers[0]!, index),
    );
    let independent: typeof duplicates = [];
    try {
      await vi.waitFor(() => expect(validated).toBe(duplicateCount));
      expect(enter).toHaveBeenCalledTimes(1);
      const invalid = await signOut(browsers[0]!, 0, "wrong");
      expect(invalid.statusCode).toBe(403);
      expect(invalid.headers["set-cookie"]).toBeUndefined();
      independent = [signOut(browsers[1]!, 0), signOut(browsers[2]!, 1)];
      await vi.waitFor(() => expect(validated).toBe(duplicateCount + 2));
      expect(enter).toHaveBeenCalledTimes(usageLimits.ingress.signOut);
      expect(revoke).not.toHaveBeenCalled();
    } finally {
      await rmdir(lockPath);
      await Promise.all([...duplicates, ...independent]);
    }
    for (const reply of await Promise.all([...duplicates, ...independent])) {
      expect(reply.statusCode).toBe(200);
      expect(
        reply.cookies.filter(({ name }) => name === SESSION_COOKIE),
      ).toEqual([expect.objectContaining({ value: "", maxAge: 0 })]);
    }
    expect(enter).toHaveBeenCalledTimes(browsers.length);
    expect(revoke).toHaveBeenCalledTimes(browsers.length);
    for (const { cookie } of browsers) {
      const id = cookie.split("=")[1]!;
      expect(f.state.revokedSessions.has(digestSecret(id))).toBe(true);
      expect(f.sessions.held(id)).toBeUndefined();
    }
  });

  it("shares a small allowance across anonymous requests from one Access identity", async () => {
    const { lifetime, lockPath } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    const f = await frontDoor({
      extra: {
        sharedAdmission: lifetime,
        ingressGuard: createCloudflareAccessGuard(async (token) => ({
          email: token.split(":")[0],
        })),
        usage: new UsageControl({
          ...usageLimits.writes,
          waiting: { perPerson: 1 },
        }),
      },
    });
    f.app.get("/page-file", (_request, reply) => {
      setImmediate(() => reply.send("Research"));
    });
    const anonymous = (email: string, token: number, url = reads) =>
      f.app.inject({
        method: "GET",
        url,
        headers: {
          host: f.host,
          "cf-access-jwt-assertion": `${email}:${token}`,
        },
      });
    await mkdir(lockPath, { mode: 0o700 });
    const batch = Promise.all([
      anonymous("one", 1),
      anonymous("one", 2, "/authoring/account"),
      anonymous("one", 3),
    ]);
    const neighbour = async () => anonymous("two", 1, "/page-file");
    let otherIdentity: ReturnType<typeof neighbour> | undefined;
    try {
      await vi.waitFor(() =>
        expect(enter).toHaveBeenCalledTimes(usageLimits.ingress.access),
      );
      const excess = await anonymous("one", 4);
      expect(excess.statusCode).toBe(429);
      expect(excess.headers["retry-after"]).toBe("5");
      otherIdentity = neighbour();
      await vi.waitFor(() =>
        expect(enter).toHaveBeenCalledTimes(usageLimits.ingress.access + 1),
      );
    } finally {
      await rmdir(lockPath);
    }
    const page = (await otherIdentity)!;
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe("Research");
    expect((await batch).map((reply) => reply.statusCode)).toEqual([
      401, 403, 401,
    ]);
  });

  it("shares the same small allowance across signed-out requests from one network", async () => {
    const { lifetime, lockPath } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    const f = await frontDoor({
      extra: {
        sharedAdmission: lifetime,
        publicClientKey: publicClientKey(["127.0.0.1"]),
        usage: new UsageControl({
          ...usageLimits.writes,
          waiting: { perPerson: 1 },
        }),
      },
    });
    // async, so each request starts when it is made.
    const from = async (ip: string, url: string = reads) =>
      f.app.inject({
        method: url === reads ? "GET" : "POST",
        url,
        headers: { host: f.host, "cf-connecting-ip": ip },
      });
    const { access } = usageLimits.ingress;
    await mkdir(lockPath, { mode: 0o700 });
    const batch = [
      from("203.0.113.1"),
      from("203.0.113.1"),
      from("203.0.113.1"),
    ];
    const others: ReturnType<typeof from>[] = [];
    try {
      await vi.waitFor(() => expect(enter).toHaveBeenCalledTimes(access));
      expect((await from("203.0.113.1")).statusCode).toBe(429);
      // Neither another network nor a paired Chrome waits behind them.
      others.push(from("203.0.113.2"));
      others.push(from("203.0.113.1", "/extension/v1/projects"));
      await vi.waitFor(() => expect(enter).toHaveBeenCalledTimes(access + 2));
    } finally {
      await rmdir(lockPath);
    }
    for (const reply of await Promise.all([...batch, ...others]))
      expect(reply.statusCode).not.toBe(429);
  });

  it("paces what the browser has and presence across tabs without renewing activity", async () => {
    const { lifetime } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    let now = 0;
    const usage = new UsageControl(
      {
        ...usageLimits.writes,
        typing: { perPerson: 1, windowMs: 50 },
      },
      () => now,
    );
    const f = await frontDoor({ extra: { sharedAdmission: lifetime, usage } });
    await f.start();
    const who = f.signIn();
    const touch = vi.spyOn(f.sessions, "touch");
    const open = async (session: ReturnType<typeof f.signIn>) =>
      (await upgrade(f.port, live, f.headers(session, true))).socket!;
    const first = await open(who);
    const second = await open(f.signIn());
    const otherPerson = await open(f.signIn("two"));
    expect(enter).toHaveBeenCalledTimes(3);
    touch.mockClear();
    const received: number[][] = [];
    f.authoring.onEdit((data) => received.push([...data]));
    const frame = (type: number, n: number) =>
      Buffer.from([0x82, 0x82, 0, 0, 0, 0, type, n]);
    // Hold both tabs behind a spent turn. The other person can still send
    // presence, and the busy tabs' messages arrive whole and in tab order.
    expect(usage.typingWait(who.session.subject)).toBe(0);
    first.write(Buffer.concat([frame(0, 1), frame(3, 2)]));
    second.write(frame(3, 3));
    otherPerson.write(frame(3, 4));
    await vi.waitFor(() => expect(received).toEqual([[3, 4]]));
    for (let count = 2; count <= 4; count++) {
      now += 50;
      await vi.waitFor(() => expect(received).toHaveLength(count));
    }
    const messages = received.slice(1);
    expect(messages).toEqual(
      expect.arrayContaining([
        [0, 1],
        [3, 2],
        [3, 3],
      ]),
    );
    expect(messages.findIndex(([, n]) => n === 1)).toBeLessThan(
      messages.findIndex(([, n]) => n === 2),
    );
    expect(touch).not.toHaveBeenCalled();
  });
});

describe("one busy person (#890)", () => {
  const document = (id = project) => `/authoring/projects/${id}/document`;
  const signOutHeaders = (headers: OutgoingHttpHeaders) => {
    const { "content-type": _json, ...rest } = headers;
    return rest;
  };
  /** Authoring answers nothing of the first person's until `finish` is called. */
  async function busy(extra: Partial<CloudApiDependencies> = {}) {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const authoring = await standIn({
      hold: (incoming) =>
        incoming.url!.includes(project) ? finished : undefined,
    });
    const f = await frontDoor({ authoring, extra });
    f.state.members.add(other);
    await f.start();
    return { ...f, finish };
  }

  it("caps running and waiting places during 512 requests without holding anyone else up", async () => {
    let turns = 0;
    const gate = {
      admit: async () => {
        turns++;
        return { release: async () => undefined };
      },
    };
    const f = await busy({
      sharedAdmission: await SharedProcessAdmission.start(
        gate as never,
        {} as never,
        "research",
      ),
    });
    const startup = turns;
    const leaver = f.signIn();
    const browsers = [f.signIn(), f.signIn(), f.signIn()];
    const flood = Array.from({ length: 512 }, (_, i) =>
      send(f.port, "GET", document(), f.headers(browsers[i % 3]!)),
    );
    let refused = 0;
    for (const reply of flood)
      void reply.then(({ status }) => status === 429 && refused++);
    const { perPerson } = usageLimits.writes.inFlight;
    const waiting = usageLimits.writes.waiting.perPerson;
    await vi.waitFor(
      () => expect(refused).toBe(512 - perPerson - waiting),
      10_000,
    );
    expect(f.authoring.running.now).toBe(perPerson);
    // Research's own maintenance lock is one line for everybody as well.
    expect(turns - startup).toBe(perPerson);

    const neighbour = f.signIn("two");
    expect(
      (await send(f.port, "GET", document(other), f.headers(neighbour))).status,
    ).toBe(200);
    const typing = await upgrade(
      f.port,
      live.replace(project, other),
      f.headers(neighbour, true),
    );
    expect(typing.status).toBe(101);
    // The busy person can still leave.
    expect(
      (
        await send(
          f.port,
          "POST",
          "/authoring/account/sign-out",
          signOutHeaders(f.headers(leaver, true)),
        )
      ).status,
    ).toBe(200);

    f.finish();
    const replies = await Promise.all(flood);
    expect(replies.filter(({ status }) => status === 200)).toHaveLength(
      perPerson + waiting,
    );
    const told = replies.find(({ status }) => status === 429)!;
    expect(told.headers["retry-after"]).toBeDefined();
    expect(told.body).toContain("person_busy");
    expect(f.authoring.running.most).toBeLessThanOrEqual(perPerson + 1);
    // Every place came back, once: a second flood meets exactly the same limit.
    f.authoring.running.most = 0;
    await Promise.all(
      Array.from({ length: 60 }, () =>
        send(f.port, "GET", document(), f.headers(browsers[1]!)),
      ),
    );
    expect(f.authoring.running.most).toBeLessThanOrEqual(perPerson);
  }, 30_000);

  it.each([
    ["GET", "/authoring/nothing"],
    ["GET", `/%61uthoring/projects/${project}/document`],
    ["PUT", "/authoring/account"],
  ])(
    "holds %s %s to the limit as well, before the shared line",
    async (method, path) => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      let turns = -1; // the service's own start
      const gate = {
        admit: async () => {
          if (turns++ >= 0) await opened;
          return { release: async () => undefined };
        },
      };
      const f = await busy({
        sharedAdmission: await SharedProcessAdmission.start(
          gate as never,
          {} as never,
          "research",
        ),
      });
      const who = f.signIn();
      const sent = Array.from({ length: 60 }, () =>
        send(f.port, method, path, f.headers(who, method !== "GET")),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(turns).toBe(usageLimits.writes.inFlight.perPerson);
      open();
      for (const { status } of await Promise.all(sent))
        expect(status).toBe(404);
    },
  );

  it("leaves no place or lease behind when someone leaves before they are counted", async () => {
    let held = 0;
    const gate = {
      admit: async () => {
        held++;
        return { release: async () => void held-- };
      },
    };
    const f = await busy({
      ingressGuard: async () =>
        new Promise((resolve) => setTimeout(resolve, 40)),
      sharedAdmission: await SharedProcessAdmission.start(
        gate as never,
        {} as never,
        "research",
      ),
    });
    const who = f.signIn();
    for (let n = 0; n < 25; n++) {
      const leaving = httpRequest({
        host: "127.0.0.1",
        port: f.port,
        path: document(other),
        headers: f.headers(who),
        agent: false,
      });
      leaving.on("error", () => undefined);
      leaving.end();
      setTimeout(() => leaving.destroy(), 15);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(held).toBe(1);
    expect(
      (await send(f.port, "GET", document(other), f.headers(who))).status,
    ).toBe(200);
  });

  it("passes on no body with a GET, so both services agree where a request ends", async () => {
    const f = await busy();
    const hidden = `GET ${document(other)}?hidden HTTP/1.1\r\nhost: x\r\n\r\n`;
    for (const body of [hidden, hidden + "x".repeat(600 * 1024)]) {
      const headers = {
        ...f.headers(f.signIn()),
        "content-length": Buffer.byteLength(body),
      };
      expect(
        (await send(f.port, "GET", document(other), headers, body)).status,
      ).toBe(200);
    }
    expect(f.authoring.raw.join("")).toContain(`GET ${document(other)} HTTP`);
    expect(f.authoring.raw.join("")).not.toContain("hidden");
  });

  it("keeps the place of someone who leaves until Authoring has finished", async () => {
    const f = await busy({
      usage: new UsageControl({
        ...usageLimits.writes,
        inFlight: { perPerson: 1, perProject: 1 },
        waiting: { perPerson: 0 },
      }),
    });
    const who = f.signIn();
    const leaving = httpRequest({
      host: "127.0.0.1",
      port: f.port,
      path: document(),
      headers: f.headers(who),
      agent: false,
    });
    leaving.on("error", () => undefined);
    leaving.end();
    await vi.waitFor(() => expect(f.authoring.running.now).toBe(1));
    leaving.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const again = () =>
      send(f.port, "GET", document(other), f.headers(who)).then(
        ({ status }) => status,
      );
    expect(await again()).toBe(429);
    f.finish();
    await vi.waitFor(async () => expect(await again()).toBe(200));
  });

  it("never tells Authoring about a request cut off before it was all here", async () => {
    const f = await busy({
      usage: new UsageControl({
        ...usageLimits.writes,
        inFlight: { perPerson: 1, perProject: 1 },
        waiting: { perPerson: 0 },
      }),
    });
    const who = f.signIn();
    for (let round = 0; round < 3; round++) {
      const cut = httpRequest({
        host: "127.0.0.1",
        port: f.port,
        method: "POST",
        path: "/authoring/command",
        headers: { ...f.headers(who, true), "content-length": 100 },
        agent: false,
      });
      cut.on("error", () => undefined);
      cut.write("{");
      await new Promise((resolve) => setTimeout(resolve, 50));
      cut.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(f.authoring.seen).toEqual([]);
    expect(
      (await send(f.port, "GET", document(other), f.headers(who))).status,
    ).toBe(200);
  });

  it("opens every live connection a browser may have, because none keeps a place", async () => {
    const f = await frontDoor({
      extra: {
        usage: new UsageControl({
          ...usageLimits.writes,
          inFlight: { perPerson: 1, perProject: 1 },
          waiting: { perPerson: 0 },
        }),
      },
    });
    await f.start();
    const who = f.signIn();
    for (let tab = 0; tab < 16; tab++)
      expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
        101,
      );
    expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
      503,
    );
    expect((await send(f.port, "GET", document(), f.headers(who))).status).toBe(
      200,
    );
  });

  it("spends no change allowance on looking something up", async () => {
    const f = await frontDoor({
      extra: {
        usage: new UsageControl({
          ...usageLimits.writes,
          count: { perPerson: 1, perProject: 1, windowMs: 60_000 },
        }),
      },
    });
    await f.start();
    const headers = f.headers(f.signIn(), true);
    const post = async (path: string) =>
      (await send(f.port, "POST", path, headers, "{}")).status;
    for (let picture = 0; picture < 30; picture++)
      expect(await post("/authoring/research-media")).toBe(200);
    expect(await post("/authoring/research-trim")).toBe(200);
    expect(await post("/authoring/research-trim")).toBe(429);
    expect(await post("/authoring/research-media")).toBe(200);
  });

  it("slows one person's edits over all tabs, drops none, and leaves others alone", async () => {
    const f = await frontDoor({
      extra: {
        usage: new UsageControl({
          ...usageLimits.writes,
          typing: { perPerson: 10, windowMs: 400 },
        }),
      },
    });
    await f.start();
    const stored: number[] = [];
    const open = async (who: ReturnType<typeof f.signIn>) =>
      (await upgrade(f.port, live, f.headers(who, true))).socket!;
    const tabs = [await open(f.signIn()), await open(f.signIn())];
    const neighbour = await open(f.signIn("two"));
    f.authoring.onEdit(() => stored.push(Date.now()));
    const started = Date.now();
    for (let n = 0; n < 20; n++) for (const tab of tabs) tab.write(edit);
    await vi.waitFor(() => expect(stored).toHaveLength(10));
    neighbour.write(edit);
    await vi.waitFor(() => expect(stored).toHaveLength(11));
    expect(Date.now() - started).toBeLessThan(400);
    await vi.waitFor(() => expect(stored).toHaveLength(41), 5_000);
    // Forty edits are four windows of ten.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_150);
    for (const tab of tabs) expect(tab.destroyed).toBe(false);
  });

  it("never slows a fast typist", () => {
    let now = 0;
    const usage = new UsageControl(usageLimits.writes, () => now);
    // Fifteen keys a second for ten minutes, and a key held down for a second.
    for (; now < 600_000; now += 1_000 / 15)
      expect(usage.typingWait("writer")).toBe(0);
    now += 2_000;
    for (let repeat = 0; repeat < 33; repeat++, now += 30)
      expect(usage.typingWait("writer")).toBe(0);
  });
});

it("carries two people's edits both ways, complete and in order", async () => {
  // The room only passes messages on; the ten-minute run with the real editor is
  // `npm run front-door:live-edit`. This is many times faster than anyone types,
  // so the typing limit, which has its own test, is out of the way.
  const typing = { perPerson: 1_000_000, windowMs: 1_000 };
  const f = await frontDoor({
    authoring: await standIn({ room: true }),
    extra: { usage: new UsageControl({ ...usageLimits.writes, typing }) },
  });
  await f.start();
  const received: string[] = ["", ""];
  const sockets = await Promise.all(
    [0, 1].map(async (person) => {
      const { socket } = await upgrade(
        f.port,
        live,
        f.headers(f.signIn(), true),
      );
      socket!.on("data", (data: Buffer) => {
        // Server frames are unmasked and short here: two header bytes, then text.
        for (let at = 0; at < data.length; at += 2 + data[at + 1]!)
          received[person] += data.toString(
            "latin1",
            at + 3,
            at + 2 + data[at + 1]!,
          );
      });
      return socket!;
    }),
  );
  const sent: string[] = ["", ""];
  const until = Date.now() + 3_000;
  for (let n = 0; Date.now() < until; n++) {
    for (const person of [0, 1]) {
      const text = `<${person}.${n}>`;
      sent[person] += text;
      const data = Buffer.from("\u0002" + text, "latin1");
      sockets[person]!.write(
        Buffer.concat([
          Buffer.from([0x82, 0x80 | data.length, 0, 0, 0, 0]),
          data,
        ]),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await vi.waitFor(() => {
    expect(received[0]!.length).toBe(sent[1]!.length);
    expect(received[1]!.length).toBe(sent[0]!.length);
  });
  expect(received).toEqual([sent[1], sent[0]]);
  expect(sent[0]!.length).toBeGreaterThan(500);
});

describe("Authoring's own side of the handover", () => {
  it("accepts report readiness only from a successful signed Authoring probe", async () => {
    const configured = await standIn({ reportReadiness: "true" });
    const unconfigured = await standIn({ reportReadiness: "false" });
    const older = await standIn();
    const forged = await standIn({ honest: false, reportReadiness: "true" });
    const failed = await standIn({
      reportReadiness: "true",
      respond: () => ({ status: 503, body: "" }),
    });
    expect(await askAuthoring(configured.port, secret)).toEqual({
      authoring: "ok",
      problemReportsConfigured: true,
    });
    expect(await askAuthoring(unconfigured.port, secret)).toEqual({
      authoring: "ok",
      problemReportsConfigured: false,
    });
    expect(await askAuthoring(older.port, secret)).toEqual({ authoring: "ok" });
    expect(await askAuthoring(forged.port, secret)).toEqual({
      authoring: "refused",
    });
    expect(await askAuthoring(failed.port, secret)).toEqual({
      authoring: "refused",
    });
  });
  it("serves nothing from a program that only took the port", async () => {
    const f = await frontDoor({ authoring: await standIn({ honest: false }) });
    await f.start();
    const who = f.signIn();
    for (const path of [
      `/p/${project}/authoring`,
      "/next/app.js",
      "/authoring/account",
    ]) {
      const reply = await send(f.port, "GET", path, f.headers(who));
      expect(reply.status, path).toBe(503);
      expect(reply.body).not.toContain("from authoring");
    }
    expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
      503,
    );
  });

  it("says Authoring is unavailable when nothing listens", async () => {
    const f = await frontDoor({
      authoring: { ...(await standIn()), port: 1 },
    });
    await f.start();
    const who = f.signIn();
    expect(
      JSON.parse(
        (await send(f.port, "GET", "/authoring/account", f.headers(who))).body,
      ),
    ).toMatchObject({
      error: { code: "authoring_unavailable" },
    });
    expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
      503,
    );
  });

  it("refuses an unstated or oversized body, and a second large save at once", async () => {
    const f = await frontDoor();
    await f.start();
    const who = f.signIn();
    const save = `/authoring/projects/${project}/document`;
    const headers = f.headers(who, true);
    expect(
      (
        await send(
          f.port,
          "PUT",
          save,
          { ...headers, "transfer-encoding": "chunked" },
          "{}",
        )
      ).status,
    ).toBe(411);
    const announce = (length: number) =>
      new Promise<number>((resolve) => {
        const outgoing = httpRequest(
          {
            host: "127.0.0.1",
            port: f.port,
            method: "PUT",
            path: save,
            agent: false,
            headers: { ...headers, "content-length": length },
          },
          (response) => {
            resolve(response.statusCode!);
            outgoing.destroy();
          },
        );
        outgoing.on("error", () => undefined);
        cleanup.push(() => outgoing.destroy());
        outgoing.write("{");
      });
    expect(await announce(17 * 1024 * 1024)).toBe(413);
    void announce(1024 * 1024);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await announce(1024 * 1024)).toBe(503);
    // Somebody else's save is not in the way of theirs.
    const large = "x".repeat(600 * 1024);
    expect(
      (
        await send(
          f.port,
          "PUT",
          save,
          { ...f.headers(f.signIn(), true), "content-length": large.length },
          large,
        )
      ).status,
    ).toBe(200);
  });
});

describe("living with the rest of the service", () => {
  it.each([false, true])(
    "signs out, but does not edit live, while saving is paused (named: %s)",
    async (named) => {
      const root = await mkdtemp(join(await realpath(tmpdir()), "vera-pause-"));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      let full = false;
      const gate = new PilotWriteGate(root, {
        paused: async () => full,
      } as never);
      const f = await frontDoor({
        ...(named && { origin: PUBLIC, people: [user.id] }),
        recheckMs: 20,
        extra: {
          localArtifacts: {
            store: {},
            issuer: {},
            objectRoot: root,
            gate,
          } as never,
        },
      });
      await f.start();
      const who = f.signIn();
      const tab = await upgrade(f.port, live, f.headers(who, true));
      expect(tab.status).toBe(101);
      vi.spyOn(gate, "diskPaused").mockImplementation(async () => full);
      full = true;
      expect(await tab.closed).toBe(1006);
      expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
        503,
      );
      expect(
        (
          await send(
            f.port,
            "POST",
            "/authoring/command",
            f.headers(who, true),
            "{}",
          )
        ).status,
      ).toBe(507);
      const { "content-type": _json, ...signOut } = f.headers(
        who,
        true,
      ) as Record<string, string>;
      expect(
        (await send(f.port, "POST", "/authoring/account/sign-out", signOut))
          .status,
      ).toBe(200);
    },
  );

  it("returns Authoring's lost-reply error and forwards a retry with the same report submission ID", async () => {
    const path = "/api/problem-reports";
    let attempt = 0;
    const authoring = await standIn({
      respond: (request) =>
        request.url !== path
          ? { status: 200, body: "from authoring" }
          : ++attempt === 1
            ? { status: 502, body: '{"error":"problem_report_not_sent"}' }
            : { status: 201, body: '{"status":"sent"}' },
    });
    const f = await frontDoor({ authoring });
    await f.start();
    const headers = f.headers(f.signIn(), true);
    const body = JSON.stringify({
      projectId: project,
      submissionId: randomUUID(),
      description: "The timeline froze\nI had just added a row.",
    });
    expect(await send(f.port, "POST", path, headers, body)).toMatchObject({
      status: 502,
      body: '{"error":"problem_report_not_sent"}',
    });
    expect(attempt).toBe(1);
    expect(await send(f.port, "POST", path, headers, body)).toMatchObject({
      status: 201,
      body: '{"status":"sent"}',
    });
    expect(
      authoring.seen.filter(({ url }) => url === path).map((r) => r.body),
    ).toEqual([body, body]);
  });

  it("shares the write allowance with Authoring but leaves reads and sign-out available", async () => {
    const f = await frontDoor({
      extra: {
        usage: new UsageControl({
          ...usageLimits.writes,
          count: { perPerson: 2, perProject: 2, windowMs: 60_000 },
          inFlight: { perPerson: 1, perProject: 1 },
        }),
      },
    });
    await f.start();
    const who = f.signIn();
    const post = (path: string, headers: OutgoingHttpHeaders, body?: string) =>
      send(f.port, "POST", path, headers, body);
    const change = f.headers(who, true);
    const report = "/api/problem-reports";
    // Refused before it can use up the person's allowance.
    for (const forged of [
      { ...change, origin: "https://elsewhere.example" },
      { ...change, "x-vera-csrf": "x".repeat(43) },
    ])
      expect((await post(report, forged, "{}")).status).toBe(403);
    expect((await post(report, change, "{}")).status).toBe(200);
    expect((await post("/authoring/command", change, "{}")).status).toBe(200);
    const refused = await post(report, change, "{}");
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBeDefined();
    expect(refused.body).toContain("person_write_limit");
    expect(f.authoring.seen.filter(({ url }) => url === report)).toHaveLength(
      1,
    );

    const otherBrowser = f.signIn();
    expect(
      (await post("/authoring/command", f.headers(otherBrowser, true), "{}"))
        .status,
    ).toBe(429);
    expect(
      f.authoring.seen.filter(({ url }) => url === "/authoring/command"),
    ).toHaveLength(1);
    expect(
      (
        await send(
          f.port,
          "GET",
          `/authoring/projects/${project}/document`,
          f.headers(who),
        )
      ).status,
    ).toBe(200);
    const { "content-type": _json, ...signOut } = change as Record<
      string,
      string
    >;
    // Resuming ordinary editing is not itself a saved change.
    expect(
      (
        await post(
          `/authoring/projects/${project}/collaboration-ticket`,
          signOut,
        )
      ).status,
    ).toBe(200);
    const tab = await upgrade(f.port, live, change);
    expect(tab.status).toBe(101);
    tab.socket!.write(edit);
    expect(tab.socket!.destroyed).toBe(false);
    expect((await post("/authoring/account/sign-out", signOut)).status).toBe(
      200,
    );
  });

  it("applies the pilot's update hold to requests and upgrades", async () => {
    const f = await frontDoor();
    guardPilotRelease(f.app, new URL(import.meta.url).pathname);
    await f.start();
    const who = f.signIn();
    expect(
      (await send(f.port, "GET", "/authoring/account", f.headers(who))).status,
    ).toBe(503);
    expect((await upgrade(f.port, live, f.headers(who, true))).status).toBe(
      503,
    );
  });

  it("closes refused sockets and leaves other upgrade requests alone", async () => {
    const f = await frontDoor();
    await f.start();
    for (let i = 0; i < 10; i++)
      expect(
        (await upgrade(f.port, live, { host: f.host, origin: f.origin }))
          .status,
      ).toBe(401);
    await vi.waitFor(
      async () =>
        expect(
          await new Promise((resolve) =>
            f.app.server.getConnections((_e, count) => resolve(count)),
          ),
        ).toBe(0),
      3_000,
    );
    const plain = await send(f.port, "GET", "/health", {
      host: f.host,
      connection: "Upgrade, HTTP2-Settings",
      upgrade: "h2c",
      "http2-settings": "AAMAAABkAAQCAAAAAAIAAAAA",
    });
    expect(plain.status).toBe(200);
  });

  it("holds one maintenance lease for a live connection and none for page files", async () => {
    const { lifetime } = await sharedLock();
    const enter = vi.spyOn(lifetime, "enter");
    const f = await frontDoor({ extra: { sharedAdmission: lifetime } });
    await f.app.listen({ host: "127.0.0.1", port: f.port });
    const who = f.signIn();
    // A page load's worth of files, far more at once than one browser opens.
    let next = 0;
    const statuses = new Set<number>();
    await Promise.all(
      Array.from({ length: 50 }, async () => {
        while (next < 400)
          statuses.add(
            (
              await send(
                f.port,
                "GET",
                `/next/file-${next++}.js`,
                f.headers(who),
              )
            ).status,
          );
      }),
    );
    expect([...statuses]).toEqual([200]);
    expect(enter).not.toHaveBeenCalled();
    // And enough ordinary requests at once to have timed out before.
    expect(
      new Set(
        await Promise.all(
          Array.from(
            { length: 60 },
            async () =>
              (await send(f.port, "GET", "/authoring/account", f.headers(who)))
                .status,
          ),
        ),
      ),
    ).toEqual(new Set([200]));
    const tab = await upgrade(f.port, live, f.headers(who, true));
    expect(tab.status).toBe(101);
    // A backup's drain never waits for a typist.
    await lifetime.drain(() => f.app.close());
    await tab.closed;
  });
});

it("serves no Authoring address at all unless configured", async () => {
  const f = await frontDoor({ extra: { authoring: undefined as never } });
  await f.start();
  const who = f.signIn();
  for (const [method, path] of requests)
    expect(
      (
        await send(
          f.port,
          method,
          path,
          // Without a body a browser states no type, and Research would ask for one.
          f.headers(who, body(method) !== undefined),
          body(method),
        )
      ).status,
      path,
      // The page address opens the project in Research instead (#306).
    ).toBe(path.startsWith("/p/") ? 303 : 404);
});
