import { PGlite } from "@electric-sql/pglite";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  AuthoringClipCatalogWithLibraryPageSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  ExtensionCaptureRequestSchema,
  UpdateItemRequestSchema,
} from "@research-video/contracts";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { prepareStill } from "@research-video/media/still-images";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
  MemoryTranscriptObjectStore,
} from "@research-video/storage";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  savedPageRequest,
  stripPicture,
} from "../../../tests/fixtures/saved-page.ts";
import { pdfFixture } from "../../../tests/fixtures/pdf-document.ts";
import { createCloudApi } from "./app.ts";
import { createAuthoringResearchApi } from "./authoring-research.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";
import { MemorySessionStore, SESSION_COOKIE } from "./browser-auth/sessions.ts";
import type { IdentityProvider } from "./browser-auth/provider.ts";
import { DiskSpaceMonitor, PilotWriteGate } from "./pilot-operations.ts";
import { decodeExtensionCaptureRasters } from "./extension-capture.ts";
import { saveChromePage } from "./saved-pages.ts";

const secret = "synthetic-front-door-secret-for-authoring-research";
const credentialPath = "/internal/authoring/v1/credential";
const credentialHeader = "x-vera-research-credential";
const sign = (body: string, key = secret) =>
  createHmac("sha256", key)
    .update("vera-authoring-research/v1\n")
    .update(body)
    .digest("base64url");

describe("private Research access for Authoring", () => {
  const alice = {
    userId: randomUUID(),
    externalSubject: "cognito:fixture#alice",
  };
  const bob = { userId: randomUUID(), externalSubject: "fixture:bob" };
  let database: ReturnType<typeof asCloudDatabase>;
  let catalog: SharedProjectCatalog;
  let app: ReturnType<typeof createAuthoringResearchApi>;
  let browser: ReturnType<typeof createCloudApi>;
  let origin: string;
  let aliceProject: string;
  let bobProject: string;
  let browserCookie: string;
  let now = Date.now();

  beforeAll(async () => {
    // This suite shares one database, so it needs no archive for later copies.
    database = asCloudDatabase(new PGlite());
    await runCloudMigrations(database);
    catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    await catalog.registerUser(alice, "Alice Fixture", "alice_fixture");
    await catalog.registerUser(bob, "Bob Fixture", "bob_fixture");
    aliceProject = (
      await catalog.createProject(alice, { name: "Alice's project" })
    ).id;
    bobProject = (await catalog.createProject(bob, { name: "Bob's project" }))
      .id;
    app = createAuthoringResearchApi({
      database,
      catalog,
      secret,
      now: () => now,
    });
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:/u);
    const provider: IdentityProvider = {
      authorizeUrl: () => {
        throw new Error("Unexpected sign-in");
      },
      exchange: async () => {
        throw new Error("Unexpected token exchange");
      },
      refresh: async () => {
        throw new Error("Unexpected token refresh");
      },
      revoke: async () => {
        throw new Error("Unexpected sign-out");
      },
      logoutUrl: () => "https://research.example/",
    };
    const sessions = new MemorySessionStore(provider, () => now);
    const { id } = sessions.create({
      subject: alice.externalSubject,
      accessToken: "synthetic-access-token",
      refreshToken: "synthetic-refresh-token",
      expiresAtMs: now + 300_000,
    });
    browserCookie = `${SESSION_COOKIE}=${id}`;
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: [],
      catalog,
      provider,
      sessions,
    });
    browser = createCloudApi({
      catalog,
      browserAuth: auth,
      authenticate: auth.authenticate,
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await browser?.close();
    await database?.close();
  });

  const claims = (overrides: Record<string, unknown> = {}) => ({
    personId: alice.userId,
    admissionGeneration: "0",
    issuedAt: ++now,
    ...overrides,
  });
  const exchange = (body: string, proof = sign(body)) =>
    fetch(origin + credentialPath, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-vera-authoring-proof": proof,
      },
    });
  const mint = async (overrides?: Record<string, unknown>) => {
    const response = await exchange(JSON.stringify(claims(overrides)));
    expect(response.status, await response.text()).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const token = response.headers.get(credentialHeader);
    expect(token).toMatch(/^[A-Za-z0-9._~-]{1,4096}$/u);
    return `Bearer ${token}`;
  };

  const passagePng = (background: string) =>
    sharp({ create: { width: 8, height: 4, channels: 4, background } })
      .png()
      .toBuffer();
  const normalized = [{ x: 0.25, y: 0.5, width: 0.5, height: 0.5 }];
  const pixels = [{ x: 2, y: 2, width: 4, height: 2 }];
  const sha256 = (bytes: Buffer) =>
    createHash("sha256").update(bytes).digest("hex");

  it("reads only the selected browser quote's pinned passage and refuses hidden and cross-project reads", async () => {
    const projectId = aliceProject;
    const base = `/api/projects/${projectId}`;
    const authorization = await mint();
    const get = (path: string, bearer = authorization) =>
      fetch(origin + path, { headers: { authorization: bearer } });
    const png = await passagePng("#224ca8");
    const top = await passagePng("#743635");
    const picture = (bytes: Buffer) => ({
      data: bytes.toString("base64"),
      width: 8,
      height: 4,
    });
    const save = async (withPassage: boolean, withHighlight: boolean) => {
      const request = ExtensionCaptureRequestSchema.parse({
        kind: "quote",
        requestId: randomUUID(),
        url: "https://fixture.example/article",
        metadata: { title: "Fixture article" },
        top: picture(top),
        ...(withPassage ? { passage: picture(png) } : {}),
        quote: {
          text: "Saved words from the article.",
          ...(withHighlight ? { highlight: { rectangles: normalized } } : {}),
        },
      });
      return catalog.library.createExtensionCapture(
        alice,
        projectId,
        request,
        await decodeExtensionCaptureRasters(request),
      );
    };
    const receipt = await save(true, true);
    const topOnly = await save(false, false);
    const noHighlight = await save(true, false);
    const discovery = `${base}/sources/${receipt.sourceId}/extension-captures?offset=0`;
    const discover = (
      quoteId: string | undefined,
      path = discovery,
      bearer = authorization,
    ) =>
      fetch(origin + path, {
        headers: { authorization: bearer, "x-vera-quote-id": quoteId! },
      });
    const legacy = await get(discovery);
    expect(legacy.status).toBe(200);
    const captures = await legacy.json();
    expect(captures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ captureId: receipt.captureId }),
      ]),
    );
    const plain = await get(`${base}/items/${receipt.itemId}`);
    expect(plain.status).toBe(200);
    expect(await plain.json()).toMatchObject({
      id: receipt.itemId,
      kind: "quote",
    });
    const manifest = await discover(receipt.itemId);
    expect(manifest.status, await manifest.clone().text()).toBe(200);
    const result = await manifest.json();
    expect(result.captures).toEqual(captures);
    const { passagePicture } = result;
    const { revisionId, versionId } = receipt.assets.find(
      ({ role }) => role === "passage",
    )!;
    expect(result).toMatchObject({
      passagePicture: {
        state: "available",
        path: `${base}/extension-captures/${receipt.captureId}/assets/passage?revisionId=${revisionId}`,
        revisionId,
        versionId,
        sha256: sha256(png),
        byteCount: png.length,
        width: 8,
        height: 4,
        normalizedRectangles: normalized,
        pixelRectangles: pixels,
      },
    });
    const image = await get(passagePicture.path);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await image.arrayBuffer());
    expect(sha256(bytes)).toBe(passagePicture.sha256);
    expect(await sharp(bytes).metadata()).toMatchObject({
      width: 8,
      height: 4,
    });
    expect(
      (await get(passagePicture.path.replace(revisionId, randomUUID()))).status,
    ).toBe(404);
    for (const other of [topOnly, noHighlight]) {
      const missing = await discover(other.itemId);
      expect(missing.status).toBe(200);
      expect((await missing.json()).passagePicture).toEqual({ state: "none" });
    }
    const bobAuthorization = await mint({ personId: bob.userId });
    expect(
      (await discover(receipt.itemId, discovery, bobAuthorization)).status,
    ).toBe(403);
    expect(
      (
        await discover(
          receipt.itemId,
          discovery.replace(projectId, bobProject),
          bobAuthorization,
        )
      ).status,
    ).toBe(404);
    expect((await get(passagePicture.path, bobAuthorization)).status).toBe(403);
    expect(
      (
        await get(
          passagePicture.path.replace(projectId, bobProject),
          bobAuthorization,
        )
      ).status,
    ).toBe(404);
    const source = await catalog.library.getSource(
      alice,
      projectId,
      receipt.sourceId,
    );
    await catalog.library.updateSource(alice, projectId, source.id, {
      expectedVersion: source.version,
      hidden: true,
    });
    expect((await discover(receipt.itemId)).status).toBe(404);
    expect((await get(passagePicture.path)).status).toBe(404);
  });

  it("provides an availability fallback when the source resolver ignores the quote header", async () => {
    const capture = await catalog.library.createExtensionCapture(
      alice,
      aliceProject,
      ExtensionCaptureRequestSchema.parse({
        kind: "page",
        requestId: randomUUID(),
        url: "https://fixture.example/legacy",
        metadata: { title: "Legacy resolver fixture" },
      }),
      {},
    );
    const url = `/cloud-api/api/projects/${aliceProject}/sources/${capture.sourceId}/extension-captures?offset=0`;
    const headers = { host: "research.example", cookie: browserCookie };
    const plain = await browser.inject({ url, headers });
    const withQuote = await browser.inject({
      url,
      headers: { ...headers, "x-vera-quote-id": randomUUID() },
    });
    expect(plain.statusCode).toBe(200);
    expect(withQuote.statusCode).toBe(200);
    expect(withQuote.json()).toEqual(plain.json());
    expect(withQuote.json()).not.toHaveProperty("passagePicture");
  });

  it("resolves a saved web quote against the pinned strip containing its words", async () => {
    const projectId = aliceProject;
    const capture = await catalog.library.createExtensionCapture(
      alice,
      projectId,
      ExtensionCaptureRequestSchema.parse({
        kind: "page",
        requestId: randomUUID(),
        url: "https://fixture.example/saved-web-quote",
        metadata: { title: "Saved web quote fixture" },
      }),
      {},
    );
    const request = await savedPageRequest();
    const data = await stripPicture(80, 50, 30);
    request.strips[1]!.data = data;
    request.words[8]!.y = 28;
    const page = await saveChromePage(
      catalog,
      alice,
      projectId,
      capture.captureId,
      request,
    );
    const log = (start: number, end: number) =>
      catalog.library.captureSavedPageQuote(alice, projectId, page.id, {
        idempotencyKey: randomUUID(),
        words: { start, end },
        notes: "",
        topics: [],
      });
    const quote = await log(8, 8);
    const acrossStrips = await log(7, 8);
    const authorization = await mint();
    const base = `/api/projects/${projectId}`;
    const stripPath = `${base}/saved-pages/${page.id}/strips/1`;
    const discover = (quoteId: string) =>
      fetch(
        `${origin}${base}/sources/${page.sourceId}/extension-captures?role=top`,
        {
          headers: { authorization, "x-vera-quote-id": quoteId },
        },
      );
    const manifest = await discover(quote.id);
    expect(manifest.status, await manifest.clone().text()).toBe(200);
    const { passagePicture } = await manifest.json();
    const strip = await catalog.library.getSavedPageStrip(
      alice,
      projectId,
      page.id,
      1,
    );
    expect(passagePicture).toMatchObject({
      state: "available",
      versionId: strip.versionId,
      sha256: sha256(Buffer.from(data, "base64")),
      byteCount: strip.bytes.byteLength,
      mimeType: "image/png",
      width: 80,
      height: 50,
      pixelRectangles: [{ x: 0, y: 6, width: 19, height: 23 }],
      normalizedRectangles: [
        { x: 0, y: 6 / 50, width: 19 / 80, height: 22.26 / 50 },
      ],
    });
    expect(passagePicture.path).toBe(
      stripPath +
        "?" +
        new URLSearchParams({
          quoteId: quote.id,
          versionId: strip.versionId,
          sha256: strip.sha256,
        }),
    );
    const get = (path: string) =>
      fetch(origin + path, { headers: { authorization } });
    const image = await get(passagePicture.path);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer()).toString("base64")).toBe(
      data,
    );
    expect(
      (await get(passagePicture.path.replace(quote.id, acrossStrips.id)))
        .status,
    ).toBe(404);
    const missing = await discover(acrossStrips.id);
    expect(missing.status).toBe(200);
    expect((await missing.json()).passagePicture).toEqual({ state: "none" });
  });

  it("uses the retained page picture of a selected PDF quote and requires its exact pin", async () => {
    const projectId = aliceProject;
    const pdf = pdfFixture();
    const png = await passagePng("#2e7348");
    const source = await catalog.library.publishPdf(
      alice,
      projectId,
      {
        kind: "pdf",
        idempotencyKey: "publish-selected-pdf-fixture",
        bibliography: {
          title: { value: "Selected PDF fixture", state: "confirmed" },
        },
        details: { pageCount: 3 },
      },
      3,
      pdf,
    );
    const item = await catalog.library.capturePdfQuote(
      alice,
      projectId,
      source.id,
      {
        idempotencyKey: "selected-pdf-fixture",
        documentSha256: sha256(pdf),
        content: {
          text: "Selected words.",
          highlight: { page: 2, rectangles: normalized },
        },
        notes: "",
        topics: [],
      },
      async () => png,
    );
    const authorization = await mint();
    const get = (path: string) =>
      fetch(origin + path, { headers: { authorization } });
    const base = `/api/projects/${projectId}`;
    const discover = (quoteId: string) =>
      fetch(
        `${origin}${base}/sources/${source.id}/extension-captures?role=top`,
        {
          headers: { authorization, "x-vera-quote-id": quoteId },
        },
      );
    const manifest = await discover(item.id);
    expect(manifest.status).toBe(200);
    const { passagePicture } = await manifest.json();
    expect(passagePicture).toMatchObject({
      state: "available",
      sha256: sha256(png),
      byteCount: png.length,
      width: 8,
      height: 4,
      normalizedRectangles: normalized,
      pixelRectangles: pixels,
    });
    const imagePath = `${base}/pdfs/${source.id}/pages/2/picture`;
    expect(passagePicture.path).toBe(
      imagePath +
        "?" +
        new URLSearchParams({
          quoteId: item.id,
          versionId: passagePicture.versionId,
          sha256: passagePicture.sha256,
        }),
    );
    const image = await get(passagePicture.path);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    expect((await get(imagePath)).status).toBe(404);
    expect(
      (await get(passagePicture.path.replace("/pages/2/", "/pages/1/"))).status,
    ).toBe(404);
    expect(
      (
        await get(
          passagePicture.path.replace(passagePicture.sha256, "0".repeat(64)),
        )
      ).status,
    ).toBe(404);
    const wrongVersion = new URL(passagePicture.path, origin);
    wrongVersion.searchParams.set("versionId", randomUUID());
    expect(
      (await get(wrongVersion.pathname + wrongVersion.search)).status,
    ).toBe(404);
    const typed = await catalog.library.capturePdfQuote(
      alice,
      projectId,
      source.id,
      {
        idempotencyKey: "typed-pdf-fixture",
        documentSha256: sha256(pdf),
        page: 2,
        content: { text: "Typed words on the same page." },
        notes: "",
        topics: [],
      },
      async () => png,
    );
    const missing = await discover(typed.id);
    expect(missing.status).toBe(200);
    expect((await missing.json()).passagePicture).toEqual({ state: "none" });
  });

  it("verifies the exact raw body and consumes a proof only once, including overlapping requests", async () => {
    const body = JSON.stringify(claims(), null, 2);
    expect((await exchange(body, sign(body, "wrong secret"))).status).toBe(401);
    expect((await exchange(body + "\n", sign(body))).status).toBe(401);
    const pair = await Promise.all([exchange(body), exchange(body)]);
    expect(pair.map((result) => result.status).sort()).toEqual([204, 401]);
    expect((await exchange(body)).status).toBe(401);
    const restarted = createAuthoringResearchApi({
      database,
      catalog,
      secret,
      now: () => now,
    });
    try {
      const replay = await restarted.inject({
        method: "POST",
        url: credentialPath,
        headers: {
          host: "127.0.0.1",
          "content-type": "application/json",
          "x-vera-authoring-proof": sign(body),
        },
        payload: body,
      });
      expect(replay.statusCode).toBe(401);
    } finally {
      await restarted.close();
    }
    expect(
      (await exchange(JSON.stringify(claims({ issuedAt: now + 5_002 }))))
        .status,
    ).toBe(401);
    expect(
      (await exchange(JSON.stringify(claims({ admissionGeneration: 0 }))))
        .status,
    ).toBe(401);
  });

  it("accepts an unused post-start proof at 5,000 ms and refuses one at 5,001 ms", async () => {
    const stale = JSON.stringify(claims());
    const lastValid = JSON.stringify(claims());
    now += 5_000;
    expect((await exchange(lastValid)).status).toBe(204);
    expect((await exchange(stale)).status).toBe(401);
  });

  it("scopes reads to the person's own current projects and expires the bearer", async () => {
    const authorization = await mint();
    const get = (path: string) =>
      fetch(origin + path, { headers: { authorization } });
    const projects = await get("/api/projects");
    expect(projects.status, await projects.clone().text()).toBe(200);
    expect(await projects.json()).toMatchObject([{ id: aliceProject }]);
    expect((await get(`/api/projects/${aliceProject}/members`)).status).toBe(
      200,
    );
    expect((await get(`/api/projects/${bobProject}/members`)).status).toBe(403);
    now += 30_000;
    expect((await get("/api/projects")).status).toBe(401);
  });

  it("lists only issued project memberships for a configured VERA Administrator", async () => {
    const administratorCatalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      { ownerSubject: alice.externalSubject },
    );
    const listener = createAuthoringResearchApi({
      database,
      catalog: administratorCatalog,
      secret,
      now: () => now,
    });
    try {
      expect(await administratorCatalog.listProjects(alice)).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: bobProject })]),
      );
      const body = JSON.stringify(claims());
      const exchanged = await listener.inject({
        method: "POST",
        url: credentialPath,
        headers: {
          host: "127.0.0.1",
          "content-type": "application/json",
          "x-vera-authoring-proof": sign(body),
        },
        payload: body,
      });
      expect(exchanged.statusCode, exchanged.body).toBe(204);
      const headers = {
        host: "127.0.0.1",
        authorization: `Bearer ${String(exchanged.headers[credentialHeader])}`,
      };
      const list = () => listener.inject({ url: "/api/projects", headers });
      const ownProjects = await list();
      expect(ownProjects.statusCode, ownProjects.body).toBe(200);
      expect(ownProjects.json()).toMatchObject([{ id: aliceProject }]);

      await database.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')",
        [bobProject, alice.userId],
      );
      const afterJoin = await list();
      expect(afterJoin.statusCode, afterJoin.body).toBe(200);
      expect(afterJoin.json()).toMatchObject([{ id: aliceProject }]);
    } finally {
      await listener.close();
      await database.query(
        "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
        [bobProject, alice.userId],
      );
    }
  });

  it("refuses a private bearer even when presented with a valid signed-in cookie on the public API", async () => {
    const authorization = await mint();
    const headers = { host: "research.example", cookie: browserCookie };
    const url = "/cloud-api/api/projects";
    const signedIn = await browser.inject({ url, headers });
    expect(signedIn.statusCode, signedIn.body).toBe(200);
    expect(signedIn.json()).toMatchObject([{ id: aliceProject }]);
    expect(
      (await browser.inject({ url, headers: { ...headers, authorization } }))
        .statusCode,
    ).toBe(401);
    const publicExchange = await browser.inject({
      method: "POST",
      url: credentialPath,
      headers,
      payload: claims(),
    });
    expect(publicExchange.statusCode).toBe(404);
  });

  it("allows the original and thumbnail of a saved reference picture but refuses its display asset", async () => {
    const source = await catalog.library.createSource(alice, aliceProject, {
      kind: "offline",
      bibliography: {
        title: { value: "Reference fixture", state: "confirmed" },
      },
      details: { subtype: "book" },
    });
    const png = await sharp({
      create: { width: 6, height: 4, channels: 4, background: "#e0bcd9" },
    })
      .png()
      .toBuffer();
    await catalog.library.putReferencePicture(
      alice,
      aliceProject,
      "source",
      source.id,
      null,
      await prepareStill(png),
    );
    const path = `/api/projects/${aliceProject}/library-reference-pictures/source/${source.id}`;
    const headers = { authorization: await mint() };
    for (const role of ["original", "thumbnail"]) {
      const response = await fetch(`${origin}${path}/${role}`, { headers });
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
    expect((await fetch(`${origin}${path}/display`, { headers })).status).toBe(
      404,
    );
  });

  it("keeps reads working while a full disk pauses writes, and still refuses a cut", async () => {
    const root = await mkdtemp(join(tmpdir(), "authoring-research-disk-"));
    const paused = createAuthoringResearchApi({
      database,
      catalog,
      secret,
      now: () => now,
      localArtifacts: {
        store: new LocalTranscriptObjectStore(root),
        issuer: new LocalStagedUploadUrlIssuer(
          "http://127.0.0.1:43111/",
          "authoring-research-test-secret-at-least-32-bytes",
        ),
        objectRoot: root,
        gate: new PilotWriteGate(
          root,
          new DiskSpaceMonitor(root, 1, Date.now, async () => 0),
        ),
      },
    });
    try {
      const body = JSON.stringify(claims());
      const exchanged = await paused.inject({
        method: "POST",
        url: credentialPath,
        headers: {
          host: "127.0.0.1",
          "content-type": "application/json",
          "x-vera-authoring-proof": sign(body),
        },
        payload: body,
      });
      expect(exchanged.statusCode, exchanged.body).toBe(204);
      const headers = {
        host: "127.0.0.1",
        authorization: `Bearer ${String(exchanged.headers[credentialHeader])}`,
      };
      expect(
        (await paused.inject({ url: "/api/projects", headers })).statusCode,
      ).toBe(200);
      const cut = await paused.inject({
        method: "POST",
        url: `/api/projects/${aliceProject}/clips/cut`,
        headers,
        payload: {
          clipIds: [randomUUID()],
          expectedClipVersion: 1,
          authorizationConfirmed: true,
        },
      });
      expect(cut.statusCode).toBe(507);
      expect(cut.json().error.code).toBe("host_disk_low");
    } finally {
      await paused.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  // Opt-in: needs an Authoring checkout. Authoring must send a distinct issuedAt
  // for each exchange (script-to-timeline #2055) before the parallel case passes
  // and before this listener is switched on.
  it.skipIf(!process.env.VERA_AUTHORING_CHECKOUT)(
    "serves two parallel reads by the real Authoring client started in one clock tick",
    async () => {
      const { createSharedResearchAccess } = await import(
        /* @vite-ignore */ resolve(
          process.env.VERA_AUTHORING_CHECKOUT!,
          "packages/project-service-host/src/shared-research.ts",
        )
      );
      // Resolve both admission lookups in the same turn. The HTTP listener still
      // checks admission against the real catalog for the two proof exchanges.
      const pool = {
        connect: async () => ({
          query: async () => ({ rows: [{ generation: "0" }] }),
        }),
      };
      const client = await createSharedResearchAccess(
        pool,
        origin,
        secret,
      ).researchFor({
        principalKind: "user",
        principalId: alice.userId,
      });
      const firstTick = ++now;
      const issuedAt: number[] = [];
      const realFetch = globalThis.fetch;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) => {
          if (input === origin + credentialPath) {
            issuedAt.push(JSON.parse(String(init?.body)).issuedAt);
            // Let both lookups finish before allowing the next wall-clock tick.
            if (issuedAt.length === 1)
              setImmediate(() => {
                now = firstTick + 1;
              });
          }
          return realFetch(input, init);
        });
      try {
        const [projects, members] = await Promise.all([
          client.projects(),
          client.members(aliceProject),
        ]);
        expect(projects).toMatchObject([{ id: aliceProject }]);
        expect(members).toHaveLength(1);
        expect(issuedAt).toEqual([firstTick, firstTick + 1]);
      } finally {
        clock.mockRestore();
        fetch.mockRestore();
      }
    },
  );

  it("rechecks membership, removal and a new bigint admission on every request", async () => {
    const authorization = await mint();
    const get = () =>
      fetch(origin + "/api/projects", { headers: { authorization } });
    const remove = await database.query(
      "DELETE FROM project_members WHERE user_id=$1 RETURNING *",
      [alice.userId],
    );
    expect(remove.rows).toHaveLength(1);
    try {
      expect((await get()).status).toBe(403);
      expect((await exchange(JSON.stringify(claims()))).status).toBe(403);
    } finally {
      await database.query(
        "INSERT INTO project_members SELECT * FROM json_populate_record(NULL::project_members, $1::json)",
        [JSON.stringify(remove.rows[0])],
      );
    }
    try {
      await database.query(
        "UPDATE users SET admission_disabled=true WHERE id=$1",
        [alice.userId],
      );
      expect((await get()).status).toBe(403);
      expect((await exchange(JSON.stringify(claims()))).status).toBe(403);
      const admissionGeneration = "9007199254740993";
      await database.query(
        "UPDATE users SET admission_disabled=false, admission_generation=$2 WHERE id=$1",
        [alice.userId, admissionGeneration],
      );
      expect((await get()).status).toBe(403);
      expect((await exchange(JSON.stringify(claims()))).status).toBe(403);
      const renewed = await mint({ admissionGeneration });
      expect(
        (
          await fetch(origin + "/api/projects", {
            headers: { authorization: renewed },
          })
        ).status,
      ).toBe(200);
    } finally {
      await database.query(
        "UPDATE users SET admission_disabled=false, admission_generation=0 WHERE id=$1",
        [alice.userId],
      );
    }
  });

  it("keeps an old bearer refused after its person is removed from one project and invited back", async () => {
    const { id: shared } = await catalog.createProject(bob, { name: "Shared" });
    const join = () =>
      database.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')",
        [shared, alice.userId],
      );
    await join();
    const authorization = await mint();
    const get = (path: string, bearer = authorization) =>
      fetch(origin + path, { headers: { authorization: bearer } }).then(
        ({ status }) => status,
      );
    const members = `/api/projects/${shared}/members`;
    expect(await get(members)).toBe(200);
    await database.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
      [shared, alice.userId],
    );
    expect(await get(members)).toBe(403);
    await join();
    expect(await get(members)).toBe(403);
    expect(await get("/api/projects")).toBe(403);
    // Another project of theirs did not change, and a new bearer reads both.
    expect(await get(`/api/projects/${aliceProject}/members`)).toBe(200);
    const renewed = await mint();
    expect(await get(members, renewed)).toBe(200);
    // A project joined later is not one the bearer was given for.
    const { id: later } = await catalog.createProject(alice, { name: "Later" });
    expect(await get(`/api/projects/${later}/members`, renewed)).toBe(403);
    expect(await get("/api/projects", renewed)).toBe(200);
    await database.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [
      [shared, later],
    ]);
  });

  it("limits the listener to the client's reads and one exact-clip POST", async () => {
    const authorization = await mint();
    const project = `/api/projects/${aliceProject}`;
    const id = randomUUID();
    const cut = `${project}/clips/cut`;
    const revision = `${project}/pages/${id}/revisions/1`;
    for (const path of [
      "/api/projects",
      `/api/authoring/projects/${aliceProject}/clip-catalog`,
      `/api/authoring/projects/${aliceProject}/library-clips/${id}?version=1`,
      `/api/authoring/projects/${aliceProject}/my-role-changed-by?membershipVersion=1`,
      `${project}/members`,
      `${project}/clips/${id}`,
      `${project}/items?kind=quote`,
      `${project}/items/${id}`,
      `${project}/sources/${id}`,
      `${project}/audio/${id}`,
      `${project}/audio/${id}/playback`,
      `${project}/stills/${id}/assets`,
      `${project}/stills/${id}/assets/thumbnail`,
      `${project}/sources/${id}/extension-captures`,
      `${project}/extension-captures/${id}/assets/top`,
      `${project}/library-reference-pictures/quote/${id}`,
      `${project}/library-reference-pictures/source/${id}/original`,
      `${project}/sources/${id}/page`,
      revision,
      revision + "/raster",
      revision + "/pdf-representation/digest",
      revision + "/pdf-representation",
      revision + `/pdf-representation/artifacts/${id}`,
      `${project}/saved-pages/${id}`,
      `${project}/saved-pages/${id}/words`,
      `${project}/saved-pages/${id}/strips/0`,
      `${project}/videos/${id}/transcript?preferredLanguage=en`,
    ]) {
      expect((await fetch(origin + path)).status, path).toBe(401);
      if (path === "/api/projects") continue;
      const theirs = path.replace(aliceProject, bobProject);
      expect(
        (await fetch(origin + theirs, { headers: { authorization } })).status,
        theirs,
      ).toBe(403);
    }
    const ownRole = await fetch(
      `${origin}/api/authoring/projects/${aliceProject}/my-role-changed-by?membershipVersion=1`,
      { headers: { authorization } },
    );
    expect(ownRole.status).toBe(200);
    expect(await ownRole.json()).toEqual({ roleChangedBy: null });
    const exact = {
      clipIds: [id],
      expectedClipVersion: 1,
      authorizationConfirmed: true,
    };
    for (const [method, url] of [
      ["GET", "/health"],
      ["GET", "/api/session"],
      ["GET", "/cloud-api/api/projects"],
      ["HEAD", "/api/projects"],
      ["OPTIONS", "/api/projects"],
      ["POST", "/api/projects"],
      ["GET", project],
      ["PATCH", `${project}/items/${id}`],
      ["DELETE", `${project}/items/${id}`],
      ["GET", `${project}/items/snapshot`],
      ["GET", `${project}/stills/${id}/assets/original`],
      ["GET", `${project}/extension-captures/${id}/assets/passage`],
      ["GET", `${project}/videos/${id}/transcripts/active`],
      ["GET", `${project}/rights-basis`],
      ["POST", `${project}/clips/${id}/pinned-cut`],
      ["POST", `/api/authoring/projects/${aliceProject}/build-snapshots`],
      ["PUT", "/__objects/anything"],
      ["GET", "/__operator/status"],
      ["GET", credentialPath],
    ] as const) {
      const response = await fetch(origin + url, {
        method,
        headers: { authorization },
      });
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    const post = (path: string, body: unknown) =>
      fetch(origin + path, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(
      (await post(cut, { ...exact, expectedClipVersion: undefined })).status,
    ).toBe(400);
    expect(
      (await post(cut, { ...exact, clipIds: [id, randomUUID()] })).status,
    ).toBe(400);
    expect(
      (await post(cut, { ...exact, authorizationConfirmed: false })).status,
    ).toBe(400);
    expect(
      (await post(`/api/projects/${bobProject}/clips/cut`, exact)).status,
    ).toBe(403);
    expect((await post(cut, exact)).status).toBe(503); // Source acquisition is off in this fixture.
    expect(
      (
        await fetch(origin + "/api/projects", {
          headers: { authorization, origin: "https://research.example" },
        })
      ).status,
    ).toBe(403);
  });

  it("reads an exact Library clip version and lists hidden clips and untitled sources for Authoring", async () => {
    const { id: projectId } = await catalog.createProject(alice, {
      name: "Library clips",
    });
    const authorization = await mint();
    const authoringUrl = `${origin}/api/authoring/projects/${projectId}`;
    const read = (path: string) =>
      fetch(authoringUrl + path, { headers: { authorization } });
    const range = { startMs: 1_000, endMs: 2_500 };
    async function saveClip(sha256: string, title?: string) {
      const source = await catalog.library.publishLocalVisual(
        alice,
        projectId,
        CreateSourceRequestSchema.parse({
          kind: "local_video",
          bibliography: title
            ? { title: { value: title, state: "confirmed" } }
            : {},
          details: {
            durationMs: 10_000,
            localFile: { sha256, byteSize: 4_000, format: "mp4" },
          },
        }),
        Uint8Array.of(1),
        Uint8Array.of(2),
      );
      return catalog.library.createItem(
        alice,
        projectId,
        CreateItemRequestSchema.parse({
          kind: "clip",
          sourceId: source.id,
          content: range,
        }),
      );
    }

    const sha256 = "a".repeat(64);
    const clip = await saveClip(sha256, "Harbor reel");
    const clipPath = `/library-clips/${clip.id}`;
    const exactPath = `${clipPath}?version=${clip.version}`;
    const exact = await read(exactPath);
    expect(exact.status, await exact.clone().text()).toBe(200);
    expect(await exact.json()).toMatchObject({
      form: "library_item",
      id: clip.id,
      projectId,
      version: clip.version,
      source: { id: clip.sourceId, localFile: { sha256, byteSize: 4_000 } },
      ...range,
    });

    const updated = await catalog.library.updateItem(
      alice,
      projectId,
      clip.id,
      UpdateItemRequestSchema.parse({
        expectedVersion: clip.version,
        notes: "Use in the opening.",
      }),
    );
    const stale = await read(exactPath);
    expect(stale.status, await stale.clone().text()).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "conflict" } });
    const current = await read(`${clipPath}?version=${updated.version}`);
    expect(current.status, await current.clone().text()).toBe(200);
    expect(await current.json()).toMatchObject({ version: updated.version });

    await catalog.library.setItemHidden(alice, projectId, clip.id, true);
    const untitled = await saveClip("b".repeat(64));
    const listed = await read("/clip-catalog?includeLibraryClips=true");
    expect(listed.status, await listed.clone().text()).toBe(200);
    const { clips } = AuthoringClipCatalogWithLibraryPageSchema.parse(
      await listed.json(),
    );
    expect(clips.find(({ id }) => id === clip.id)).toMatchObject({
      form: "library_item",
      hidden: true,
    });
    const untitledEntry = clips.find(({ id }) => id === untitled.id);
    expect(untitledEntry).toMatchObject({
      form: "library_item",
      source: { id: untitled.sourceId },
      hidden: false,
    });
    expect(untitledEntry).not.toHaveProperty("source.title");
  });
});
