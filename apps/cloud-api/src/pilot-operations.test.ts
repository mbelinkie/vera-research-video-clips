import { publicClientKey } from "./public-client-limit.ts";
import { PlannedDowntime } from "./planned-downtime.ts";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";

import { createCloudApi } from "./app.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";
import { MemoryLoginAttemptStore } from "./browser-auth/flow.ts";
import { RollingLimit } from "./usage-limits.ts";
import type { IdentityProvider } from "./browser-auth/provider.ts";
import {
  cloudflareAccessVerifier,
  createCloudflareAccessGuard,
} from "./cloudflare-access.ts";
import {
  createOperatorApi,
  DiskSpaceMonitor,
  guardPilotRelease,
  OperatorCounters,
  PilotWriteGate,
  readPilotPeopleToken,
} from "./pilot-operations.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const newRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "vera53-ops-"));
  roots.push(root);
  return root;
};

const team = "https://vera-test.cloudflareaccess.com";
const audience = "b".repeat(64);
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const kid = "test-key";
const jwks = {
  keys: [
    {
      ...(publicKey.export({ format: "jwk" }) as { n: string; e: string }),
      kty: "RSA",
      kid,
      alg: "RS256",
      use: "sig",
    },
  ],
};
const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
function accessToken(claims: Record<string, unknown>, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid, typ: "JWT" })}.${b64({
    iss: team,
    aud: [audience],
    sub: randomUUID(),
    email: "friend@example.test",
    iat: now,
    exp: now + 300,
    ...claims,
  })}`;
  const signature = createSign("RSA-SHA256").update(body).sign(key);
  return `${body}.${signature.toString("base64url")}`;
}

describe("Cloudflare Access verification at the laptop", () => {
  const verify = cloudflareAccessVerifier({ teamDomain: team, audience, jwks });
  const guard = createCloudflareAccessGuard(verify);
  const run = (headers: Record<string, string>) =>
    guard({ headers } as never).then(
      () => "admitted",
      (error: { statusCode?: number; code?: string }) =>
        `${error.statusCode}:${error.code}`,
    );

  it("admits a valid token for this application only", async () => {
    expect(await run({ "cf-access-jwt-assertion": accessToken({}) })).toBe(
      "admitted",
    );
  });

  it("denies missing, forged, expired, foreign-audience and foreign-team tokens", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const past = Math.floor(Date.now() / 1000) - 3600;
    for (const headers of [
      {},
      { "cf-access-jwt-assertion": "" },
      { "cf-access-jwt-assertion": "not-a-jwt" },
      { "cf-access-jwt-assertion": accessToken({}, other.privateKey) },
      { "cf-access-jwt-assertion": accessToken({ exp: past, iat: past - 60 }) },
      { "cf-access-jwt-assertion": accessToken({ aud: ["c".repeat(64)] }) },
      {
        "cf-access-jwt-assertion": accessToken({
          iss: "https://attacker.cloudflareaccess.com",
        }),
      },
      // A copied cookie name is not the signed assertion header.
      { cookie: `CF_Authorization=${accessToken({})}` },
    ])
      expect(await run(headers)).toBe("403:access_denied");
  });

  it("limits new sign-ins per Access identity before any login work, leaving others free", async () => {
    let now = 1_000;
    const pilotAdmissionClock = vi.fn(async () => 0);
    const catalog = { pilotAdmissionClock } as unknown as SharedProjectCatalog;
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: ["127.0.0.1"],
      catalog,
      provider: {
        authorizeUrl: () => "https://idp.example/authorize",
      } as unknown as IdentityProvider,
      now: () => now,
      signInLimit: new RollingLimit(3, 60_000, () => now),
      // Shared capacity that one unlimited caller would use up.
      attempts: new MemoryLoginAttemptStore(() => now, 5),
    });
    const app = createCloudApi({
      catalog,
      browserAuth: auth,
      authenticate: (request) => auth.authenticate(request),
      ingressGuard: guard,
    });
    const login = (email: string, accept = "application/json") =>
      app.inject({
        method: "GET",
        url: "/cloud-api/auth/login",
        headers: {
          host: "research.example",
          accept,
          // A new Access token each time is still the same person.
          "cf-access-jwt-assertion": accessToken({ email }),
        },
      });
    try {
      for (let i = 0; i < 3; i++)
        expect((await login("alice@example.test")).statusCode).toBe(303);
      for (let i = 0; i < 10; i++) {
        const refused = await login("Alice@Example.test");
        expect(refused.statusCode).toBe(429);
        expect(refused.headers["retry-after"]).toBe("60");
        expect(refused.headers["set-cookie"]).toBeUndefined();
        expect(refused.json().error).toMatchObject({ code: "signin_limited" });
      }
      expect(pilotAdmissionClock).toHaveBeenCalledTimes(3);
      const page = await login("alice@example.test", "text/html,*/*");
      expect(page.statusCode).toBe(429);
      expect(page.body).toBe(
        "Too many sign-in attempts. Wait a minute, then open VERA again.",
      );
      expect((await login("bob@example.test")).statusCode).toBe(303);
      now += 60_000;
      expect((await login("alice@example.test")).statusCode).toBe(303);
    } finally {
      await app.close();
    }
  });

  it("runs before browser auth, so an uninvited visitor never reaches sign-in", async () => {
    const root = await newRoot();
    const catalog = {} as SharedProjectCatalog;
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: ["127.0.0.1"],
      catalog,
      provider: {} as IdentityProvider,
    });
    const counters = new OperatorCounters();
    const app = createCloudApi({
      catalog,
      browserAuth: auth,
      plannedDowntime: new PlannedDowntime(await realpath(root), undefined),
      authenticate: (request) => auth.authenticate(request),
      ingressGuard: guard,
      counters,
      localArtifacts: {
        store: new LocalTranscriptObjectStore(root),
        issuer: new LocalStagedUploadUrlIssuer(
          "https://research.example/cloud-api/",
          "pilot-operations-test-secret-at-least-32-bytes",
        ),
        objectRoot: root,
      },
    });
    const tunnel = {
      host: "research.example",
      "x-forwarded-for": "203.0.113.9",
      "x-forwarded-proto": "https",
      "cf-connecting-ip": "203.0.113.9",
    };
    try {
      const denied = await app.inject({
        method: "GET",
        url: "/cloud-api/auth/login",
        headers: tunnel,
      });
      expect(denied.statusCode).toBe(403);
      const session = await app.inject({
        method: "GET",
        url: "/cloud-api/api/session",
        headers: { ...tunnel, "cf-access-jwt-assertion": accessToken({}) },
      });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({ authenticated: false });
      expect(session.json()).not.toHaveProperty("plannedDowntime");
      for (const method of ["PUT", "DELETE"] as const) {
        const refused = await app.inject({
          method,
          url: "/cloud-api/api/planned-downtime",
          headers: tunnel,
        });
        expect(refused.statusCode).toBe(403);
      }
      // Maintenance state is never served on the tunnel-facing listener,
      // even to an invited friend, because the tunnel connects from loopback.
      for (const url of [
        "/__maintenance/status",
        "/cloud-api/__maintenance/status",
      ])
        expect(
          (
            await app.inject({
              method: "GET",
              url,
              headers: {
                ...tunnel,
                "cf-access-jwt-assertion": accessToken({}),
              },
            })
          ).statusCode,
        ).toBe(404);
      expect(counters.snapshot().counts.accessDenied).toBe(3);
    } finally {
      await app.close();
    }
  });
});

describe("VERA public browser boundary without Access", () => {
  it("limits public login before catalog or provider work, even with rotating spoofed headers", async () => {
    let now = 0;
    const pilotAdmissionClock = vi.fn(async () => 0);
    const authorizeUrl = vi.fn(() => "https://idp.example/authorize");
    const catalog = { pilotAdmissionClock } as unknown as SharedProjectCatalog;
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: ["127.0.0.1"],
      publicClientKey: publicClientKey(["127.0.0.1"]),
      catalog,
      provider: { authorizeUrl } as unknown as IdentityProvider,
      now: () => now,
    });
    const enter = vi.fn(async () => ({ complete: async () => {} }));
    const app = createCloudApi({
      sharedAdmission: { enter } as unknown as NonNullable<
        NonNullable<Parameters<typeof createCloudApi>[0]>["sharedAdmission"]
      >,
      catalog,
      browserAuth: auth,
      authenticate: auth.authenticate,
    });
    const login = (ip?: string, peer = "127.0.0.1") =>
      app.inject({
        url: "/cloud-api/auth/login",
        remoteAddress: peer,
        headers: {
          host: "research.example",
          ...(ip ? { "cf-connecting-ip": ip } : {}),
          "cf-access-authenticated-user-email": "ignored@example.test",
        },
      });
    try {
      for (let i = 0; i < 15; i++)
        expect((await login("203.0.113.9")).statusCode).toBe(303);
      const refused = await login("::ffff:203.0.113.9");
      expect(refused.statusCode).toBe(429);
      expect(refused.headers["retry-after"]).toBe("300");
      expect(refused.headers["set-cookie"]).toBeUndefined();
      for (let i = 0; i < 15; i++)
        expect((await login("203.0.113." + i, "192.0.2.1")).statusCode).toBe(
          303,
        );
      expect((await login()).statusCode).toBe(429);
      expect((await login("malformed")).statusCode).toBe(429);
      for (let i = 0; i < 90; i++)
        expect((await login("198.51.100." + i)).statusCode).toBe(303);
      expect((await login("192.0.2.200")).statusCode).toBe(429);
      expect(pilotAdmissionClock).toHaveBeenCalledTimes(120);
      expect(authorizeUrl).toHaveBeenCalledTimes(120);
      expect(enter).toHaveBeenCalledTimes(120);
      now += 300_000;
      expect((await login("203.0.113.9")).statusCode).toBe(303);
    } finally {
      await app.close();
    }
  });

  it("allows anonymous session and sign-in but refuses data, private paths and a wrong Host", async () => {
    const pilotAdmissionClock = vi.fn(async () => 0);
    const listProjects = vi.fn(async () => []);
    const catalog = {
      pilotAdmissionClock,
      listProjects,
    } as unknown as SharedProjectCatalog;
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: ["127.0.0.1"],
      catalog,
      provider: {
        authorizeUrl: () => "https://idp.example/authorize",
      } as unknown as IdentityProvider,
    });
    const app = createCloudApi({
      catalog,
      browserAuth: auth,
      authenticate: (request) => auth.authenticate(request),
    });
    const headers = {
      host: "research.example",
      "cf-connecting-ip": "203.0.113.9",
    };
    try {
      const session = await app.inject({
        url: "/cloud-api/api/session",
        headers,
      });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({
        authenticated: false,
        registered: false,
      });
      expect(session.headers["cache-control"]).toBe("no-store");
      const login = await app.inject({ url: "/cloud-api/auth/login", headers });
      expect(login.statusCode).toBe(303);
      expect(pilotAdmissionClock).toHaveBeenCalledTimes(1);
      for (const extra of [
        {},
        { "cf-access-jwt-assertion": accessToken({}) },
      ]) {
        const data = await app.inject({
          url: "/cloud-api/api/projects",
          headers: { ...headers, ...extra },
        });
        expect(data.statusCode).toBe(401);
      }
      expect(listProjects).not.toHaveBeenCalled();
      for (const url of [
        "/__operator/diagnostics",
        "/cloud-api/__operator/diagnostics",
        "/__maintenance/status",
        "/cloud-api/__maintenance/status",
      ]) {
        expect((await app.inject({ url, headers })).statusCode).toBe(404);
      }
      expect(
        (
          await app.inject({
            url: "/cloud-api/api/session",
            headers: { ...headers, host: "wrong.example" },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            url: "/cloud-api/api/session",
            headers: { ...headers, authorization: "Bearer fake" },
          })
        ).statusCode,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe("loopback operator listener", () => {
  it("keeps an uncommitted release closed to browser requests until promotion", async () => {
    const marker = join(await newRoot(), ".pilot-pending");
    await writeFile(marker, "");
    const app = createCloudApi();
    const pending = guardPilotRelease(app, marker);
    try {
      expect(await pending()).toBe(true);
      const response = await app.inject({ url: "/health" });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: { code: "pilot_updating" } });
      await rm(marker);
      expect(await pending()).toBe(false);
      expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("reports the running release and fails readiness when its catalog is unavailable", async () => {
    const release = "a".repeat(40);
    let reachable = false;
    const app = createOperatorApi({
      port: 43114,
      counters: new OperatorCounters(),
      release,
      pilotPublicAuthMode: "vera",
      checkDatabase: async () => {
        if (!reachable) throw new Error("private connection details");
      },
    });
    const headers = { host: "127.0.0.1:43114" };
    try {
      const down = await app.inject({ url: "/health", headers });
      expect(down.statusCode).toBe(503);
      expect(down.body).not.toContain("private connection details");
      reachable = true;
      expect((await app.inject({ url: "/health", headers })).statusCode).toBe(
        200,
      );
      const diagnostics = await app.inject({
        url: "/__operator/diagnostics",
        headers,
      });
      expect(diagnostics.json()).toMatchObject({
        release,
        pilotPublicAuthMode: "vera",
      });
    } finally {
      await app.close();
    }
  });

  it("serves status only to direct, un-proxied loopback GETs", async () => {
    const root = await newRoot();
    const gate = new PilotWriteGate(root);
    const counters = new OperatorCounters();
    counters.record(401, "/api/projects");
    counters.record(403, "/api/projects", "access_denied");
    counters.record(400, "/auth/callback?code=secret");
    const app = createOperatorApi({ port: 43114, gate, counters });
    try {
      const direct = await app.inject({
        method: "GET",
        url: "/__operator/diagnostics",
        headers: { host: "127.0.0.1:43114" },
      });
      expect(direct.statusCode).toBe(200);
      const body = direct.json();
      expect(body.process.counts).toMatchObject({
        signedOut: 1,
        accessDenied: 1,
        callbackFailed: 1,
      });
      // Counters never retain URLs, codes or identities.
      expect(JSON.stringify(body)).not.toContain("secret");
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/__maintenance/status",
            headers: { host: "localhost:43114" },
          })
        ).json(),
      ).toEqual({ writesBlocked: false, inFlightWrites: 0, diskPaused: false });
      for (const headers of [
        { host: "127.0.0.1:43114", "cf-connecting-ip": "203.0.113.9" },
        { host: "127.0.0.1:43114", "x-forwarded-for": "203.0.113.9" },
        { host: "127.0.0.1:43114", forwarded: "for=203.0.113.9" },
        { host: "research.example" },
        { host: "attacker.example:43114" },
      ])
        expect(
          (
            await app.inject({
              method: "GET",
              url: "/__operator/diagnostics",
              headers,
            })
          ).statusCode,
        ).toBe(404);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/__maintenance/status",
            headers: { host: "127.0.0.1:43114" },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe("disk-space pause", () => {
  it("refuses new writes below the threshold but keeps reads working", async () => {
    const root = await newRoot();
    let free = 10 * 1024 ** 3;
    let clock = 0;
    const disk = new DiskSpaceMonitor(
      root,
      2 * 1024 ** 3,
      () => clock,
      async () => free,
    );
    const counters = new OperatorCounters();
    const app = createCloudApi({
      catalog: {
        listProjects: vi.fn(async () => []),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => ({
        userId: randomUUID(),
        externalSubject: "test",
      }),
      counters,
      localArtifacts: {
        store: new LocalTranscriptObjectStore(root),
        issuer: new LocalStagedUploadUrlIssuer(
          "http://127.0.0.1:43111/",
          "pilot-operations-test-secret-at-least-32-bytes",
        ),
        objectRoot: root,
        gate: new PilotWriteGate(root, disk),
      },
    });
    try {
      expect(await disk.paused()).toBe(false);
      free = 1024 ** 3;
      // The cached reading still says "plenty" until the cache expires.
      expect(await disk.paused()).toBe(false);
      clock += 16_000;
      const write = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "while full" },
      });
      expect(write.statusCode).toBe(507);
      expect(write.json().error.code).toBe("host_disk_low");
      expect(write.json().error.message).toContain("Reading still works");
      expect(counters.snapshot().counts.writesPaused).toBe(1);
      const read = await app.inject({ method: "GET", url: "/health" });
      expect(read.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("refuses writes on an unreadable probe, preserves reads and recovers at the threshold", async () => {
    const root = await newRoot();
    let readable = false;
    const disk = new DiskSpaceMonitor(
      root,
      50,
      Date.now,
      async () => {
        if (!readable) throw new Error("fixture failure");
        return 50;
      },
      0,
    );
    const createProject = vi.fn(async () => {
      throw new Error("fixture sentinel");
    });
    const app = createCloudApi({
      catalog: {
        createProject,
        listProjects: vi.fn(async () => []),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => ({
        userId: randomUUID(),
        externalSubject: "test",
      }),
      counters: new OperatorCounters(),
      localArtifacts: {
        store: new LocalTranscriptObjectStore(root),
        issuer: new LocalStagedUploadUrlIssuer(
          "http://127.0.0.1:43111/",
          "pilot-operations-test-secret-at-least-32-bytes",
        ),
        objectRoot: root,
        gate: new PilotWriteGate(root, disk),
      },
    });
    const write = () =>
      app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "fixture" },
      });
    try {
      expect((await write()).statusCode).toBe(507);
      expect(createProject).not.toHaveBeenCalled();
      expect(
        (await app.inject({ method: "GET", url: "/api/projects" })).statusCode,
      ).toBe(200);
      readable = true;
      expect((await write()).statusCode).not.toBe(507);
      expect(createProject).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("fails closed when the volume cannot be measured", async () => {
    const disk = new DiskSpaceMonitor("/nonexistent", 1, Date.now, async () => {
      throw new Error("statfs failed");
    });
    expect(await disk.paused()).toBe(true);
  });

  it("still honours the backup write gate first", async () => {
    const root = await newRoot();
    const gate = new PilotWriteGate(root);
    await mkdir(join(root, ".vera-backup-writes-blocked"));
    expect(await gate.status()).toMatchObject({ writesBlocked: true });
  });
});

describe("development bearer API behind a tunnel", () => {
  it("refuses any request that carries Cloudflare tunnel headers", async () => {
    const app = createCloudApi({
      catalog: {
        listProjects: vi.fn(async () => []),
      } as unknown as SharedProjectCatalog,
      authenticate: async () => ({
        userId: randomUUID(),
        externalSubject: "forged-by-a-friend",
      }),
    });
    try {
      for (const header of [
        "cf-connecting-ip",
        "cf-ray",
        "cf-visitor",
        "cf-access-jwt-assertion",
      ]) {
        const response = await app.inject({
          method: "GET",
          url: "/api/projects",
          headers: { host: "research.example.com", [header]: "x" },
        });
        expect(response.statusCode).toBe(403);
        expect(response.json().error.code).toBe("tunnel_refused");
      }
      const local = await app.inject({ method: "GET", url: "/api/projects" });
      expect(local.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

it("private people operator binds deployment, token and maintenance admission, without enabling other POSTs", async () => {
  const root = await newRoot();
  let freeBytes = 100;
  let pendingRelease = false;
  const gate = new PilotWriteGate(
    root,
    new DiskSpaceMonitor(root, 50, Date.now, async () => freeBytes, 0),
  );
  const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";
  const publicOrigin = "https://research.example";
  const subject = `cognito:${issuer}#${randomUUID()}`;
  const producerSubject = `cognito:${issuer}#${randomUUID()}`;
  const token = "a".repeat(43);
  const invalidateSubject = vi.fn();
  const changePilotPerson = vi.fn(async () => {
    expect(gate.inFlightWrites).toBe(1);
    return { subject, generation: 3 };
  });
  const app = createOperatorApi({
    port: 43114,
    gate,
    counters: new OperatorCounters(),
    people: {
      issuer,
      publicOrigin,
      protocol: 2,
      producerSubject,
      token,
      sessions: { invalidateSubject },
      releasePending: async () => pendingRelease,
      catalog: { changePilotPerson } as unknown as SharedProjectCatalog,
    },
  });
  const payload = {
    issuer,
    publicOrigin,
    protocol: 2,
    producerSubject,
    subject,
    projectId: randomUUID(),
    action: "remove",
    role: "viewer",
    expectedRevision: "old",
  };
  const headers = { host: "127.0.0.1:43114", "x-vera-people-token": token };
  const post = (
    extraHeaders: Record<string, string> = {},
    body: object = payload,
    url = "/__operator/people",
  ) =>
    app.inject({
      method: "POST",
      url,
      headers: { ...headers, ...extraHeaders },
      payload: body,
    });
  try {
    for (const rejected of [
      { "x-vera-people-token": "wrong" },
      { origin: publicOrigin },
      { "cf-ray": "test" },
      { "x-forwarded-for": "127.0.0.1" },
      { host: "evil.example" },
    ])
      expect((await post(rejected)).statusCode).toBe(404);
    expect(
      (await post({}, { ...payload, issuer: "https://other.example" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post({}, { ...payload, subject: "cognito:other#invalid" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post({}, { ...payload, protocol: 1, audience })).statusCode,
    ).toBe(400);
    expect((await post({}, { ...payload, protocol: 1 })).statusCode).toBe(400);
    expect((await post({}, { ...payload, audience })).statusCode).toBe(400);
    const {
      protocol: _protocol,
      producerSubject: _producer,
      ...oldPayload
    } = payload;
    expect((await post({}, { ...oldPayload, audience })).statusCode).toBe(400);
    expect(
      (await post({}, { ...payload, producerSubject: subject })).statusCode,
    ).toBe(403);
    expect((await post({}, payload, "/health")).statusCode).toBe(404);
    await mkdir(join(root, ".vera-backup-writes-blocked"));
    expect((await post()).statusCode).toBe(503);
    expect(changePilotPerson).not.toHaveBeenCalled();
    await rm(join(root, ".vera-backup-writes-blocked"), { recursive: true });
    pendingRelease = true;
    expect((await post()).statusCode).toBe(503);
    pendingRelease = false;
    freeBytes = 0;
    expect((await post()).statusCode).toBe(503);
    expect(changePilotPerson).not.toHaveBeenCalled();
    freeBytes = 100;
    const result = await post();
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(changePilotPerson).toHaveBeenCalledWith({
      action: "remove",
      producerSubject,
      projectId: payload.projectId,
      subject,
      role: "viewer",
      expectedRevision: "old",
    });
    expect(invalidateSubject).toHaveBeenCalledWith(subject, 3);
    expect(gate.inFlightWrites).toBe(0);
  } finally {
    await app.close();
  }
});

it("reads only an owner-private regular operator token file", async () => {
  const root = await newRoot();
  const path = join(root, "fixture-token");
  const token = "synthetic-only".padEnd(43, "x");
  await writeFile(path, token, { mode: 0o600 });
  expect(await readPilotPeopleToken(path)).toBe(token);
  const alias = join(root, "alias");
  await symlink(path, alias);
  await expect(readPilotPeopleToken(alias)).rejects.toThrow();
  await chmod(path, 0o644);
  await expect(readPilotPeopleToken(path)).rejects.toThrow();
  await chmod(path, 0o600);
  await writeFile(path, "x".repeat(257));
  await expect(readPilotPeopleToken(path)).rejects.toThrow();
});

it("private transcription operator strictly binds Producer and deployment; reads survive maintenance but cancel does not", async () => {
  const root = await newRoot();
  let freeBytes = 100;
  let pending = false;
  const gate = new PilotWriteGate(
    root,
    new DiskSpaceMonitor(root, 50, Date.now, async () => freeBytes, 0),
  );
  const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";
  const producerSubject = "cognito:" + issuer + "#" + randomUUID();
  const publicOrigin = "https://research.example";
  const binding = {
    issuer,
    publicOrigin,
    protocol: 2 as const,
    producerSubject,
  };
  const token = "a".repeat(43);
  const list = vi.fn(async () => ({ jobs: [], truncated: false }));
  const cancel = vi.fn(async () => {
    expect(gate.inFlightWrites).toBe(1);
    return { outcome: "canceling" as const };
  });
  const app = createOperatorApi({
    port: 43114,
    gate,
    counters: new OperatorCounters(),
    people: {
      ...binding,
      token,
      catalog: {} as SharedProjectCatalog,
      sessions: { invalidateSubject: vi.fn() },
      releasePending: async () => pending,
      queue: {
        pilotTranscriptionQueue: list,
        cancelPilotTranscription: cancel,
      },
    },
  });
  const command = {
    jobId: randomUUID(),
    expectedAttempt: 1,
    expectedGeneration: 1,
    idempotencyKey: "fixture",
  };
  const payload = { ...binding, action: "cancel", ...command };
  const post = (body: object = payload, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: "/__operator/transcription-queue",
      headers: {
        host: "127.0.0.1:43114",
        "x-vera-people-token": token,
        ...headers,
      },
      payload: body,
    });
  try {
    for (const h of [
      { "x-vera-people-token": "bad" },
      { origin: publicOrigin },
      { cookie: "test=x" },
      { authorization: "Bearer fixture" },
      { "sec-fetch-site": "same-origin" },
      { "cf-ray": "test" },
      { forwarded: "for=127.0.0.1" },
      { host: "wrong.example" },
    ])
      expect((await post(payload, h)).statusCode).toBe(404);
    expect((await post({ ...payload, extra: true })).statusCode).toBe(400);
    expect((await post({ ...payload, expectedAttempt: -1 })).statusCode).toBe(
      400,
    );
    expect(
      (
        await post({
          ...payload,
          producerSubject: "cognito:" + issuer + "#" + randomUUID(),
        })
      ).statusCode,
    ).toBe(403);
    expect((await post({ ...payload, protocol: 1, audience })).statusCode).toBe(
      400,
    );
    expect((await post({ ...payload, protocol: 1 })).statusCode).toBe(400);
    expect((await post({ ...payload, audience })).statusCode).toBe(400);
    const { protocol: _protocol, ...oldPayload } = payload;
    expect((await post({ ...oldPayload, audience })).statusCode).toBe(400);
    expect(
      (await post({ ...payload, publicOrigin: "https://wrong.example" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post({ ...payload, issuer: "https://wrong.example" })).statusCode,
    ).toBe(403);
    await mkdir(join(root, ".vera-backup-writes-blocked"));
    expect((await post()).statusCode).toBe(503);
    expect((await post({ ...binding, action: "list" })).statusCode).toBe(200);
    await rm(join(root, ".vera-backup-writes-blocked"), { recursive: true });
    pending = true;
    expect((await post()).statusCode).toBe(503);
    pending = false;
    freeBytes = 0;
    expect((await post()).statusCode).toBe(503);
    expect((await post({ ...binding, action: "list" })).statusCode).toBe(200);
    expect(cancel).not.toHaveBeenCalled();
    freeBytes = 100;
    const result = await post();
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(cancel).toHaveBeenCalledExactlyOnceWith(producerSubject, command);
    expect(list).toHaveBeenCalledWith(producerSubject);
    expect(gate.inFlightWrites).toBe(0);
  } finally {
    await app.close();
  }
});
