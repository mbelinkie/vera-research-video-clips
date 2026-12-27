import { PGlite } from "@electric-sql/pglite";
import { createHmac, randomUUID } from "node:crypto";
import { SharedProjectCatalog } from "@research-video/catalog";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCloudApi } from "./app.ts";
import { createAuthoringResearchApi } from "./authoring-research.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";

const secret = "synthetic-front-door-secret-for-authoring-research";
const credentialPath = "/internal/authoring/v1/credential";
const credentialHeader = "x-vera-research-credential";
const sign = (body: string, key = secret) =>
  createHmac("sha256", key)
    .update("vera-authoring-research/v1\n")
    .update(body)
    .digest("base64url");

describe("private Research access for Authoring", () => {
  const alice = { userId: randomUUID(), externalSubject: "fixture:alice" };
  const bob = { userId: randomUUID(), externalSubject: "fixture:bob" };
  let database: ReturnType<typeof asCloudDatabase>;
  let catalog: SharedProjectCatalog;
  let app: ReturnType<typeof createAuthoringResearchApi>;
  let browser: ReturnType<typeof createCloudApi>;
  let origin: string;
  let aliceProject: string;
  let bobProject: string;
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
    const auth = createBrowserAuth({
      publicOrigin: "https://research.example",
      trustedProxyPeers: [],
      catalog,
      provider: {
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
      },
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
      (await exchange(JSON.stringify(claims({ issuedAt: now - 5_001 }))))
        .status,
    ).toBe(401);
    expect(
      (await exchange(JSON.stringify(claims({ issuedAt: now + 5_002 }))))
        .status,
    ).toBe(401);
    expect(
      (await exchange(JSON.stringify(claims({ admissionGeneration: 0 }))))
        .status,
    ).toBe(401);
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
    const publicRead = await browser.inject({
      url: "/cloud-api/api/projects",
      headers: { host: "research.example", authorization },
    });
    expect(publicRead.statusCode).toBe(401);
    const publicExchange = await browser.inject({
      method: "POST",
      url: credentialPath,
      headers: { host: "research.example" },
      payload: claims(),
    });
    expect(publicExchange.statusCode).toBe(404);
    now += 30_000;
    expect((await get("/api/projects")).status).toBe(401);
  });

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

  it("limits the listener to the client's reads and one exact-clip POST", async () => {
    const authorization = await mint();
    const project = `/api/projects/${aliceProject}`;
    const id = randomUUID();
    const cut = `${project}/clips/cut`;
    const revision = `${project}/pages/${id}/revisions/1`;
    for (const path of [
      "/api/projects",
      `/api/authoring/projects/${aliceProject}/clip-catalog`,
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
      revision + "/pdf-representation",
      revision + `/pdf-representation/artifacts/${id}`,
      `${project}/saved-pages/${id}`,
      `${project}/saved-pages/${id}/words`,
      `${project}/saved-pages/${id}/strips/0`,
      `${project}/videos/${id}/transcript?preferredLanguage=en`,
    ]) {
      expect((await fetch(origin + path)).status, path).toBe(401);
    }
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
});
