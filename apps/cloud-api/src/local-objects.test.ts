import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import { runCloudMigrations } from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import { createCloudApi } from "./app.ts";
import { UsageControl } from "./usage-control.ts";
import { usageLimits } from "./usage-limits.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";
import type { IdentityProvider } from "./browser-auth/provider.ts";
import { loginCookieName, SESSION_COOKIE } from "./browser-auth/sessions.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";

const roots: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const close of closers.splice(0).reverse()) await close();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const newRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "vera50-http-"));
  roots.push(root);
  return root;
};
const key = "projects/synthetic/transcripts/english-normalized.json";

describe("local signed transcript HTTP transport", () => {
  it("keeps browser BFF sessions and signed objects available together without bypassing the backup gate", async () => {
    const root = await newRoot();
    const store = new LocalTranscriptObjectStore(root);
    const issuer = new LocalStagedUploadUrlIssuer(
      "https://research.example/cloud-api/",
      "local-objects-test-secret-at-least-32-bytes",
    );
    const projectId = "fca4f774-f508-4e47-ae4e-a1a508f5ce11";
    const projectKey = `projects/${projectId}/transcripts/english-normalized.json`;
    const actor = {
      userId: "fa23cc45-03b5-4517-82a8-f5e408d1a0d4",
      externalSubject: "fixture:member",
    };
    const getOwnMembership = vi.fn().mockResolvedValue({ role: "viewer" });
    const requireFileGrantProject = vi.fn().mockResolvedValue(undefined);
    const catalog = {
      getOwnMembership,
      requireFileGrantProject,
    } as unknown as SharedProjectCatalog;
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: ["127.0.0.1"],
      catalog,
      provider: {} as IdentityProvider,
    });
    const authenticate = vi.fn(auth.authenticate);
    const app = createCloudApi({
      catalog,
      browserAuth: auth,
      authenticate,
      localArtifacts: { store, issuer, objectRoot: root },
    });
    const headers = { host: "research.example" };
    try {
      const session = await app.inject({
        method: "GET",
        url: "/cloud-api/api/session",
        headers,
      });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toEqual({
        authenticated: false,
        registered: false,
      });

      const putCapability = new URL(
        await issuer.issuePutUrl({
          objectKey: projectKey,
          projectId,
          expiresInSeconds: 30,
        }),
      );
      expect(putCapability.origin).toBe("https://research.example");
      expect(putCapability.pathname).toMatch(/^\/cloud-api\/__objects\//u);
      const putUrl = putCapability.pathname;
      const upload = () =>
        app.inject({
          method: "PUT",
          url: putUrl,
          headers: { ...headers, "content-type": "application/octet-stream" },
          payload: Buffer.from("test object"),
        });
      // A signed link alone is no longer enough to write from a browser.
      expect((await upload()).statusCode).toBe(403);
      expect(await store.get(projectKey)).toBeUndefined();
      const bytes = Buffer.from("test object");
      await store.put({
        key: projectKey,
        bytes,
        contentType: "application/octet-stream",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      const stored = await store.get(projectKey);
      const pinnedCapability = new URL(
        await issuer.issueGetUrl({
          objectKey: projectKey,
          projectId,
          objectVersionId: stored!.versionId,
          expiresInSeconds: 30,
        }),
      );
      expect(pinnedCapability.origin).toBe("https://research.example");
      expect(pinnedCapability.pathname).toMatch(/^\/cloud-api\/__objects\//u);
      const download = () =>
        app.inject({ method: "GET", url: pinnedCapability.pathname, headers });
      expect((await download()).statusCode).toBe(401);
      await mkdir(join(root, ".vera-backup-writes-blocked"));
      // Refused before the gate; a signed-in writer's 503 is proven below.
      expect((await upload()).statusCode).toBe(403);
      expect((await store.get(projectKey))?.versionId).toBe(stored!.versionId);
      authenticate.mockResolvedValueOnce(actor);
      const downloaded = await download();
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.rawPayload.toString()).toBe("test object");
      expect(getOwnMembership).toHaveBeenCalledWith(actor, projectId);
      expect(requireFileGrantProject).toHaveBeenCalledWith(
        projectId,
        "download",
      );
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/cloud-api/api/session",
            headers,
          })
        ).statusCode,
      ).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("uploads bytes, returns immutable version, pins GET and rejects forged or wrong-method URLs", async () => {
    const root = await newRoot();
    const store = new LocalTranscriptObjectStore(root);
    const issuer = new LocalStagedUploadUrlIssuer(
      "http://127.0.0.1:43111/",
      "local-objects-test-secret-at-least-32-bytes",
    );
    const app = createCloudApi({
      catalog: {} as SharedProjectCatalog,
      authenticate: vi.fn(),
      localArtifacts: { store, issuer, objectRoot: root },
    });
    try {
      const url = new URL(
        await issuer.issuePutUrl({
          objectKey: key,
          projectId: null,
          expiresInSeconds: 30,
        }),
      ).pathname;
      const first = await app.inject({
        method: "PUT",
        url,
        headers: { "content-type": "application/json" },
        payload: Buffer.from("first content"),
      });
      expect(first.statusCode).toBe(200);
      const versionId = String(first.headers["x-amz-version-id"]);
      expect(versionId).toMatch(/^[0-9a-f-]{36}$/u);
      const found = await store.get(key, versionId);
      expect(found?.sha256).toBe(
        createHash("sha256").update("first content").digest("hex"),
      );
      const second = await app.inject({
        method: "PUT",
        url,
        headers: { "content-type": "application/json" },
        payload: Buffer.from("second content"),
      });
      expect(second.statusCode).toBe(200);
      expect(second.headers["x-amz-version-id"]).not.toBe(versionId);
      const pinned = new URL(
        await issuer.issueGetUrl({
          objectKey: key,
          projectId: null,
          objectVersionId: versionId,
          expiresInSeconds: 30,
        }),
      ).pathname;
      const read = await app.inject({ method: "GET", url: pinned });
      expect(read.statusCode).toBe(200);
      expect(read.rawPayload.toString()).toBe("first content");
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(403);
      expect(
        (await app.inject({ method: "GET", url: "/__objects/fake.forged" }))
          .statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: pinned,
            payload: Buffer.from("bad"),
            headers: { "content-type": "application/octet-stream" },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("blocks all mutations during an operator backup but permits pinned reads and reports drain", async () => {
    const root = await newRoot();
    const store = new LocalTranscriptObjectStore(root);
    const issuer = new LocalStagedUploadUrlIssuer(
      "http://127.0.0.1:43111/",
      "local-objects-test-secret-at-least-32-bytes",
    );
    const app = createCloudApi({
      catalog: {} as SharedProjectCatalog,
      authenticate: vi.fn(),
      localArtifacts: { store, issuer, objectRoot: root },
    });
    try {
      const published = await store.put({
        key,
        bytes: new Uint8Array([1]),
        contentType: "application/octet-stream",
        sha256: createHash("sha256")
          .update(new Uint8Array([1]))
          .digest("hex"),
      });
      await mkdir(join(root, ".vera-backup-writes-blocked"));
      const status = await app.inject({
        method: "GET",
        url: "/__maintenance/status",
      });
      expect(status.json()).toEqual({ writesBlocked: true, inFlightWrites: 0 });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/projects",
            payload: { name: "blocked" },
          })
        ).statusCode,
      ).toBe(503);
      const put = new URL(
        await issuer.issuePutUrl({
          objectKey: key,
          projectId: null,
          expiresInSeconds: 30,
        }),
      ).pathname;
      expect(
        (
          await app.inject({
            method: "PUT",
            url: put,
            headers: { "content-type": "application/octet-stream" },
            payload: Buffer.from([2]),
          })
        ).statusCode,
      ).toBe(503);
      const pinned = new URL(
        await issuer.issueGetUrl({
          objectKey: key,
          projectId: null,
          objectVersionId: published.versionId,
          expiresInSeconds: 30,
        }),
      ).pathname;
      expect(
        (await app.inject({ method: "GET", url: pinned })).rawPayload,
      ).toEqual(Buffer.from([1]));
    } finally {
      await app.close();
    }
  });
});

type Session = { cookie: string; csrf: string };
const publicOrigin = "https://research.example";
const originalText = "1\n00:00:00,000 --> 00:00:01,000\nབཀྲ་ཤིས།\n";
const englishText = "1\n00:00:00,000 --> 00:00:01,000\nHello\n";

/** Real catalog, migrations, sessions, signer and disk store; fake IdP only. */
async function browserUploadFixture(usage?: UsageControl) {
  let now = Date.now();
  const clock = () => now;
  const root = await newRoot();
  const db = new PGlite();
  closers.push(() => db.close());
  await runCloudMigrations(db);
  const store = new LocalTranscriptObjectStore(root);
  const issuer = new LocalStagedUploadUrlIssuer(
    `${publicOrigin}/cloud-api/`,
    "local-objects-test-secret-at-least-32-bytes",
    clock,
  );
  const catalog = new SharedProjectCatalog(
    db,
    store,
    () => new Date(now),
    issuer,
  );
  const subjectIds = new Map<string, string>();
  const subjectFor = (code: string) => {
    if (!subjectIds.has(code)) subjectIds.set(code, randomUUID());
    return `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${subjectIds.get(code)}`;
  };
  const provider: IdentityProvider = {
    authorizeUrl: ({ state }) => `https://idp.example/?state=${state}`,
    logoutUrl: () => "https://idp.example/logout",
    exchange: async (code) => ({
      subject: subjectFor(code),
      accessToken: "hidden",
      refreshToken: "hidden-refresh",
      expiresAtMs: now + 3_600_000,
    }),
    refresh: async (_refresh, subject) => ({
      subject,
      accessToken: "hidden",
      refreshToken: "hidden-refresh",
      expiresAtMs: now + 3_600_000,
    }),
    revoke: async () => {},
  };
  const auth = createBrowserAuth({
    publicOrigin,
    trustedProxyPeers: ["127.0.0.1"],
    catalog,
    provider,
    now: clock,
  });
  const app = createCloudApi({
    catalog,
    browserAuth: auth,
    authenticate: (request) => auth.authenticate(request),
    localArtifacts: { store, issuer, objectRoot: root },
    ...(usage ? { usage } : {}),
  });
  closers.push(() => app.close());
  const host = { host: "research.example" };

  async function signUp(code: string) {
    const actor = { externalSubject: subjectFor(code) };
    const begun = await app.inject({
      url: "/cloud-api/auth/login",
      headers: host,
    });
    const state = new URL(String(begun.headers.location)).searchParams.get(
      "state",
    );
    const bindingName = loginCookieName(state!);
    const binding = begun.cookies.find((c) => c.name === bindingName)!.value;
    const done = await app.inject({
      url: `/cloud-api/auth/callback?state=${state}&code=${code}`,
      headers: { ...host, cookie: `${bindingName}=${binding}` },
    });
    const cookie = `${SESSION_COOKIE}=${done.cookies.find((c) => c.name === SESSION_COOKIE)!.value}`;
    const csrf = (
      await app.inject({
        url: "/cloud-api/api/session",
        headers: { ...host, cookie },
      })
    ).json<{ csrfToken: string }>().csrfToken;
    const registered = await app.inject({
      method: "POST",
      url: "/cloud-api/api/session/register",
      headers: { ...host, cookie, origin: publicOrigin, "x-vera-csrf": csrf },
      payload: { displayName: code },
    });
    expect(registered.statusCode, registered.body).toBe(200);
    return {
      cookie,
      csrf,
      actor: { ...actor, userId: registered.json<{ id: string }>().id },
    };
  }

  const owner = await signUp("owner");
  const writer = await signUp("writer");
  const project = await catalog.createProject(owner.actor, {
    name: "Uploads",
  });
  await inviteAndAcceptFixtureMember(
    catalog,
    owner.actor,
    project.id,
    writer.actor.userId,
    "editor",
  );
  const batch = await catalog.createTranscriptionBatch(owner.actor, {
    projectId: project.id,
    name: "Timed import batch",
    options: {
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
    },
    items: [
      {
        inputIndex: 0,
        input: "https://youtu.be/TimedImport1",
        status: "ready",
        processingNeed: "transcription",
        youtubeVideoId: "TimedImport1",
        canonicalUrl: "https://www.youtube.com/watch?v=TimedImport1",
        title: "Timed import fixture",
        durationMs: 60_000,
        sourceLanguage: "dz",
      },
    ],
  });
  const item = batch.items[0]!;
  const videoId = item.catalogVideoId!;
  const gate = await catalog.getProjectVideoLanguageGate(
    owner.actor,
    project.id,
    videoId,
  );
  const { decision } = await catalog.confirmProjectVideoLanguageDecision(
    owner.actor,
    project.id,
    videoId,
    {
      idempotencyKey: "confirm-dz",
      expectedDecisionVersion: gate.decision?.decisionVersion ?? 0,
      resolvedLanguage: "dz",
      basis: "user_confirmation",
    },
  );
  await db.query(
    "UPDATE transcription_batch_items SET state = 'needs_language_confirmation' WHERE id = $1",
    [item.id],
  );
  const importsPath = `/cloud-api/api/projects/${project.id}/videos/${videoId}/timed-transcript-imports`;
  const mutation = (session: Session) => ({
    ...host,
    cookie: session.cookie,
    origin: publicOrigin,
    "x-vera-csrf": session.csrf,
  });
  const describeText = (text: string) => ({
    format: "srt" as const,
    byteSize: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("hex"),
  });
  // The grant is obtained through the same browser route the client uses.
  const created = await app.inject({
    method: "POST",
    url: importsPath,
    headers: mutation(writer),
    payload: {
      idempotencyKey: "browser-upload",
      languageDecisionId: decision.id,
      expectedDecisionVersion: decision.decisionVersion,
      batchItemId: item.id,
      expectedBatchItemVersion: 1,
      original: describeText(originalText),
      english: describeText(englishText),
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const grant = created.json<{
    importId: string;
    targets: { role: string; objectKey: string; uploadUrl: string }[];
  }>();
  const original = grant.targets.find((t) => t.role === "original")!;
  const path = new URL(original.uploadUrl).pathname;
  const put = (headers: Record<string, string>, url = path) =>
    app.inject({
      method: "PUT",
      url,
      headers: { ...host, "content-type": "application/x-subrip", ...headers },
      payload: originalText,
    });
  const files = async () =>
    (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
  return {
    app,
    root,
    store,
    issuer,
    catalog,
    project,
    owner,
    writer,
    signUp,
    importsPath,
    grant,
    original,
    path,
    put,
    mutation,
    files,
    advance: (ms: number) => {
      now += ms;
    },
    async writerMembership() {
      return catalog.getOwnMembership(writer.actor, project.id);
    },
  };
}

describe("browser uploads recheck the current writer", () => {
  it("stores bytes for the current writer and still requires every earlier protection", async () => {
    const f = await browserUploadFixture();
    const ok = await f.put(f.mutation(f.writer));
    expect(ok.statusCode, ok.body).toBe(200);
    const versionId = String(ok.headers["x-amz-version-id"]);
    expect(
      Buffer.from(
        (await f.store.get(f.original.objectKey, versionId))!.bytes,
      ).toString(),
    ).toBe(originalText);

    const before = await f.files();
    await mkdir(join(f.root, ".vera-backup-writes-blocked"));
    expect((await f.put(f.mutation(f.writer))).statusCode).toBe(503);
    await rm(join(f.root, ".vera-backup-writes-blocked"), { recursive: true });
    f.advance(15 * 60_000);
    expect((await f.put(f.mutation(f.writer))).statusCode).toBe(403);
    expect(await f.files()).toEqual(before);
  }, 45_000);

  it("treats a repeated finished upload as the same version and charges its project", async () => {
    const usage = new UsageControl({
      ...usageLimits.writes,
      count: { perPerson: 100, perProject: 5, windowMs: 60_000 },
    });
    const f = await browserUploadFixture(usage);
    const first = await f.put(f.mutation(f.writer));
    expect(first.statusCode, first.body).toBe(200);
    const stored = await f.files();
    const again = await f.put(f.mutation(f.writer));
    expect(again.statusCode).toBe(200);
    expect(again.headers["x-amz-version-id"]).toBe(
      first.headers["x-amz-version-id"],
    );
    expect(await f.files()).toEqual(stored);
    // The project comes from the grant, only after its access check passed.
    let refused = again;
    for (let i = 0; i < 5 && refused.statusCode === 200; i++)
      refused = await f.put(f.mutation(f.writer));
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({
      error: { code: "project_write_limit" },
    });
    expect(await f.files()).toEqual(stored);
  }, 45_000);

  it("lets people sign out while a backup pauses saving", async () => {
    const f = await browserUploadFixture();
    await mkdir(join(f.root, ".vera-backup-writes-blocked"));
    const signOut = (csrf: string) =>
      f.app.inject({
        method: "POST",
        url: "/cloud-api/auth/logout",
        headers: {
          host: "research.example",
          origin: publicOrigin,
          cookie: f.writer.cookie,
          "x-vera-csrf": csrf,
        },
      });
    expect((await signOut("a".repeat(43))).statusCode).toBe(403);
    expect((await signOut(f.writer.csrf)).statusCode).toBe(200);
    expect((await f.put(f.mutation(f.writer))).statusCode).toBe(401);
  }, 45_000);

  it("refuses missing sessions, bad origin or CSRF, and other accounts without storing", async () => {
    const f = await browserUploadFixture();
    const before = await f.files();
    const good = f.mutation(f.writer);
    const { cookie: _cookie, ...noSession } = good;
    const { "x-vera-csrf": _csrf, ...noCsrf } = good;
    const { origin: _origin, ...noOrigin } = good;
    const otherEditor = await f.signUp("editor");
    const viewer = await f.signUp("viewer");
    const outsider = await f.signUp("outsider");
    for (const [member, role] of [
      [otherEditor, "editor"],
      [viewer, "viewer"],
    ] as const)
      await inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner.actor,
        f.project.id,
        member.actor.userId,
        role,
      );
    const cases: [string, Record<string, string>, number][] = [
      ["no session", noSession, 401],
      ["no CSRF", noCsrf, 403],
      ["wrong CSRF", { ...good, "x-vera-csrf": f.owner.csrf }, 403],
      ["no origin", noOrigin, 403],
      ["foreign origin", { ...good, origin: "https://evil.example" }, 403],
      ["project owner, not issuer", f.mutation(f.owner), 403],
      ["another editor", f.mutation(otherEditor), 403],
      ["Viewer", f.mutation(viewer), 403],
      ["non-member", f.mutation(outsider), 403],
    ];
    for (const [name, headers, status] of cases)
      expect((await f.put(headers)).statusCode, name).toBe(status);
    // An encoded spelling reaches the same route, so it meets the same checks.
    expect(
      (await f.put(noCsrf, f.path.replace("__objects", "%5F%5Fobjects")))
        .statusCode,
    ).toBe(403);
    expect(await f.files()).toEqual(before);
    // The link was good all along: only the caller was wrong.
    expect((await f.put(good)).statusCode).toBe(200);
  }, 45_000);

  it.each(["downgraded", "removed"] as const)(
    "refuses a member %s after the grant was issued",
    async (change) => {
      const f = await browserUploadFixture();
      expect((await f.put(f.mutation(f.writer))).statusCode).toBe(200);
      const before = await f.files();
      const { version } = await f.writerMembership();
      const target = [
        f.owner.actor,
        f.project.id,
        f.writer.actor.userId,
      ] as const;
      if (change === "removed")
        await f.catalog.removeMember(...target, version);
      else await f.catalog.changeMemberRole(...target, "viewer", version);
      const refused = await f.put(f.mutation(f.writer));
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({
        error: { code: "project_access_denied" },
      });
      expect(await f.files()).toEqual(before);
    },
    45_000,
  );

  it("refuses validly signed grants that no browser upload was issued for", async () => {
    const f = await browserUploadFixture();
    const before = await f.files();
    const prefix = f.original.objectKey.split("/").slice(0, -2).join("/");
    for (const objectKey of [
      // Worker grants: a browser session is never worker authority.
      `projects/${f.project.id}/videos/${randomUUID()}/transcripts/${randomUUID()}/v1/${randomUUID()}/manifest.json`,
      `keyword-scans/${f.project.id}/${randomUUID()}/${randomUUID()}/matches.json`,
      `${prefix}/${randomUUID()}/original.srt`,
      `${prefix}/not-an-import/original.srt`,
      f.original.objectKey.replace("original.srt", "extra.srt"),
    ]) {
      const url = new URL(
        await f.issuer.issuePutUrl({
          objectKey,
          projectId: null,
          expiresInSeconds: 30,
        }),
      ).pathname;
      expect(
        (await f.put(f.mutation(f.writer), url)).statusCode,
        objectKey,
      ).toBe(403);
    }
    expect(await f.files()).toEqual(before);
  }, 45_000);

  it("accepts the web client's own upload and finalizes it", async () => {
    const f = await browserUploadFixture();
    vi.stubEnv("PROD", true);
    vi.stubGlobal("location", new URL(`${publicOrigin}/`));
    // Behave as a same-origin browser: attach the session cookie and Origin.
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, publicOrigin);
      expect(url.origin).toBe(publicOrigin);
      const method = (init.method ?? "GET") as "GET" | "PUT";
      const response = await f.app.inject({
        method,
        url: url.pathname,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          host: "research.example",
          ...(init.credentials === "omit" ? {} : { cookie: f.writer.cookie }),
          ...(method === "GET" ? {} : { origin: publicOrigin }),
        },
        ...(init.body instanceof Blob
          ? { payload: Buffer.from(await init.body.arrayBuffer()) }
          : {}),
      });
      return new Response(response.body || null, {
        status: response.statusCode,
        headers: response.headers as Record<string, string>,
      });
    });
    vi.resetModules();
    const { uploadTimedTranscriptInBrowser } =
      await import("../../web/src/timed-transcript-upload.ts");
    const receipts: Record<string, unknown> = {};
    for (const [role, text] of [
      ["original", originalText],
      ["english", englishText],
    ] as const) {
      const target = f.grant.targets.find((t) => t.role === role)!;
      receipts[role] = {
        objectVersionId: await uploadTimedTranscriptInBrowser(
          target.uploadUrl,
          new Blob([text]),
          "application/x-subrip",
        ),
        byteSize: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
      };
    }
    const finalized = await f.app.inject({
      method: "POST",
      url: `${f.importsPath}/${f.grant.importId}/finalize`,
      headers: f.mutation(f.writer),
      payload: { idempotencyKey: "finalize-browser-upload", ...receipts },
    });
    expect(finalized.statusCode, finalized.body).toBe(200);
    expect(finalized.json()).toMatchObject({ state: "finalized" });
  }, 45_000);
});
