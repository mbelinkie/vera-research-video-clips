import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { LibraryImportReceiptSchema } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptHttpFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";

it("imports through the ordinary authenticated Library route and replays a durable receipt", async () => {
  const database = await createMigratedCloudTestDatabase();
  const app = createCloudApi({
    catalog: new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    ),
    authenticate: authenticateDevBearer,
  });
  try {
    const register = async (label: string) => {
      const id = randomUUID();
      const headers = { authorization: `Bearer ${id}|fixture:${label}` };
      const request = (
        method: "POST" | "GET" | "PATCH" | "PUT" | "DELETE",
        url: string,
        payload?: Record<string, unknown>,
      ) =>
        app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      expect(
        (await request("POST", "/api/session/register", { displayName: label }))
          .statusCode,
      ).toBe(200);
      return request;
    };
    const owner = await register("import-owner");
    const viewer = await register("import-viewer");
    const targetViewer = await register("import-target-viewer");
    const post = async (url: string, payload: Record<string, unknown>) => {
      const response = await owner("POST", url, payload);
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{ id: string; version: number }>();
    };
    const origin = await post("/api/projects", { name: "Origin" });
    const target = await post("/api/projects", { name: "Target" });
    const originPath = "/api/projects/" + origin.id;
    const targetPath = "/api/projects/" + target.id;
    await inviteAndAcceptHttpFixtureMember(owner, viewer, originPath, "viewer");
    await inviteAndAcceptHttpFixtureMember(owner, viewer, targetPath, "editor");
    await inviteAndAcceptHttpFixtureMember(
      owner,
      targetViewer,
      originPath,
      "editor",
    );
    await inviteAndAcceptHttpFixtureMember(
      owner,
      targetViewer,
      targetPath,
      "viewer",
    );
    const source = await post(originPath + "/sources", {
      kind: "offline",
      bibliography: { title: { value: "Book", state: "confirmed" } },
      details: { subtype: "book" },
    });
    const item = await post(originPath + "/items", {
      kind: "quote",
      sourceId: source.id,
      content: { text: "An excerpt" },
      notes: "A note",
    });
    const payload = {
      originProjectId: origin.id,
      operationId: randomUUID(),
      items: [{ itemId: item.id, version: item.version }],
    };
    const path = targetPath + "/library/imports";
    const forbidden = await viewer("POST", path, payload);
    expect(forbidden.statusCode, forbidden.body).toBe(403);
    const deniedTarget = await targetViewer("POST", path, payload);
    expect(deniedTarget.statusCode, deniedTarget.body).toBe(403);
    const result = await owner("POST", path, payload);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    const receipt = LibraryImportReceiptSchema.parse(result.json());
    expect(receipt.imported).toBe(1);
    const replay = await owner("POST", path, payload);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(receipt);
    const read = await owner(
      "GET",
      targetPath + "/items/" + receipt.items[0]!.targetItemId,
    );
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      notes: "A note",
      content: { text: "An excerpt" },
      importProvenance: {
        originItemId: item.id,
        originProjectId: origin.id,
        originVersion: item.version,
      },
    });
  } finally {
    await app.close();
    await database.close();
  }
});
