import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  DialogImportReceiptSchema,
  LibraryImportOriginSchema,
  LibraryImportReceiptSchema,
} from "@research-video/contracts";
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
    // RS#292 uses the same protected POST but a separate, actor-bound receipt.
    const secondOrigin = await post("/api/projects", { name: "Second origin" });
    const secondPath = "/api/projects/" + secondOrigin.id;
    const secondSource = await post(secondPath + "/sources", {
      kind: "offline",
      bibliography: { title: { value: "Second book", state: "confirmed" } },
      details: { subtype: "book" },
    });
    const second = await post(secondPath + "/items", {
      kind: "quote",
      sourceId: secondSource.id,
      content: { text: "Second quote" },
    });
    await inviteAndAcceptHttpFixtureMember(owner, viewer, secondPath, "editor");
    await inviteAndAcceptHttpFixtureMember(
      owner,
      targetViewer,
      secondPath,
      "editor",
    );
    const writer = await register("import-second-writer");
    for (const projectPath of [originPath, secondPath, targetPath])
      await inviteAndAcceptHttpFixtureMember(
        owner,
        writer,
        projectPath,
        "researcher",
      );
    const dialog = {
      kind: "dialog",
      operationId: randomUUID(),
      items: [
        { originProjectId: origin.id, itemId: item.id, version: item.version },
        {
          originProjectId: secondOrigin.id,
          itemId: second.id,
          version: second.version,
        },
      ],
    };
    const statusPath = path + "/" + dialog.operationId;
    expect((await owner("GET", statusPath)).json()).toEqual({
      status: "unknown",
    });
    expect((await viewer("POST", path, dialog)).statusCode).toBe(403);
    expect((await targetViewer("POST", path, dialog)).statusCode).toBe(403);
    const sent = await owner("POST", path, dialog);
    expect(sent.statusCode, sent.body).toBe(200);
    const dialogReceipt = DialogImportReceiptSchema.parse(sent.json());
    expect(dialogReceipt).toMatchObject({
      imported: 1,
      already: 1,
      changed: 0,
    });
    const status = await owner("GET", statusPath);
    expect(status.statusCode, status.body).toBe(200);
    expect(status.headers["cache-control"]).toBe("private, no-store");
    expect(status.json()).toEqual({
      status: "committed",
      receipt: dialogReceipt,
    });
    expect(
      (
        await owner("POST", path, {
          ...dialog,
          items: [...dialog.items].reverse(),
        })
      ).json(),
    ).toEqual(dialogReceipt);
    expect((await writer("GET", statusPath)).json()).toEqual({
      status: "unknown",
    });
    expect((await writer("POST", path, dialog)).statusCode).toBe(409);
    expect((await targetViewer("GET", statusPath)).statusCode).toBe(403);
    expect(
      (await owner("GET", path + "/" + payload.operationId)).json(),
    ).toEqual({ status: "unknown" });
    expect(
      (
        await owner("POST", path, {
          ...dialog,
          operationId: payload.operationId,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await owner("POST", path, {
          ...payload,
          operationId: dialog.operationId,
        })
      ).statusCode,
    ).toBe(409);
    const read = await owner(
      "GET",
      targetPath + "/items/" + receipt.items[0]!.targetItemId,
    );
    expect(read.statusCode, read.body).toBe(200);
    const resolutionPath =
      targetPath +
      "/items/" +
      receipt.items[0]!.targetItemId +
      "/import-origin";
    for (const request of [viewer, targetViewer]) {
      const resolved = await request("GET", resolutionPath);
      expect(resolved.statusCode, resolved.body).toBe(200);
      expect(resolved.headers["cache-control"]).toBe("private, no-store");
      expect(LibraryImportOriginSchema.parse(resolved.json())).toEqual({
        projectId: target.id,
        itemId: receipt.items[0]!.targetItemId,
        originProjectId: origin.id,
        originItemId: item.id,
        originVersion: item.version,
        access: "member",
        currentProjectName: "Origin",
      });
    }
    expect(
      (await app.inject({ method: "GET", url: resolutionPath })).statusCode,
    ).toBe(401);
    expect(
      (await owner("GET", resolutionPath + "?originProjectId=" + origin.id))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await owner(
          "GET",
          originPath +
            "/items/" +
            receipt.items[0]!.targetItemId +
            "/import-origin",
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await owner("GET", originPath + "/items/" + item.id + "/import-origin"))
        .statusCode,
    ).toBe(404);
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

it("refuses someone outside the origin without saying what exists, and keeps the copies when they are removed", async () => {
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
      return { id, request };
    };
    const owner = await register("import-owner");
    const person = await register("import-person");
    const post = async (
      request: typeof owner.request,
      url: string,
      payload: Record<string, unknown>,
    ) => {
      const response = await request("POST", url, payload);
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{ id: string; version: number }>();
    };
    const origin = await post(owner.request, "/api/projects", { name: "A" });
    const target = await post(person.request, "/api/projects", { name: "B" });
    const originPath = "/api/projects/" + origin.id;
    const targetPath = "/api/projects/" + target.id;
    const source = await post(owner.request, originPath + "/sources", {
      kind: "offline",
      bibliography: { title: { value: "Book", state: "confirmed" } },
      details: { subtype: "book" },
    });
    const quote = (text: string) =>
      post(owner.request, originPath + "/items", {
        kind: "quote",
        sourceId: source.id,
        content: { text },
      });
    const item = await quote("An excerpt");
    const later = await quote("Another excerpt");
    const importing = (
      { id, version }: { id: string; version: number },
      operationId: string = randomUUID(),
      originProjectId = origin.id,
    ) =>
      person.request("POST", targetPath + "/library/imports", {
        originProjectId,
        operationId,
        items: [{ itemId: id, version }],
      });
    const copies = async () =>
      (
        await database.query(
          "SELECT id,content,notes,version FROM library_items WHERE project_id=$1 ORDER BY id",
          [target.id],
        )
      ).rows;

    // Never a member: a real item, a wrong version, a made-up item and a
    // made-up project all get one answer.
    const refusals = [
      await importing(item),
      await importing({ ...item, version: item.version + 1 }),
      await importing({ id: randomUUID(), version: 1 }),
      await importing(item, randomUUID(), randomUUID()),
    ];
    for (const refusal of refusals) {
      expect(refusal.statusCode, refusal.body).toBe(403);
      expect(refusal.json()).toEqual(refusals[0]!.json());
    }
    expect(await copies()).toEqual([]);

    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      person.request,
      originPath,
      "editor",
    );
    const operationId = randomUUID();
    const imported = await importing(item, operationId);
    expect(imported.statusCode, imported.body).toBe(200);
    const dialog = {
      kind: "dialog",
      operationId: randomUUID(),
      items: [
        {
          originProjectId: origin.id,
          itemId: later.id,
          version: later.version,
        },
      ],
    };
    const sent = await person.request(
      "POST",
      targetPath + "/library/imports",
      dialog,
    );
    expect(sent.statusCode, sent.body).toBe(200);
    const statusPath = targetPath + "/library/imports/" + dialog.operationId;
    expect((await person.request("GET", statusPath)).json()).toEqual({
      status: "committed",
      receipt: sent.json(),
    });
    const before = await copies();
    expect(before).toHaveLength(2);

    const member = await database.query<{ version: number }>(
      "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
      [origin.id, person.id],
    );
    const removed = await owner.request(
      "DELETE",
      `${originPath}/members/${person.id}`,
      { expectedVersion: member.rows[0]!.version },
    );
    expect(removed.statusCode, removed.body).toBe(204);
    expect(await copies()).toEqual(before);
    const { targetItemId } = LibraryImportReceiptSchema.parse(imported.json())
      .items[0]!;
    const read = await person.request(
      "GET",
      `${targetPath}/items/${targetItemId}`,
    );
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      content: { text: "An excerpt" },
      importProvenance: {
        importerDisplayName: "import-person",
        originalLoggerDisplayName: "import-owner",
        originalLoggedAt: expect.any(String),
        originProjectName: "A",
      },
    });
    await database.query(
      "UPDATE projects SET name='Private renamed project' WHERE id=$1",
      [origin.id],
    );
    const resolution = await person.request(
      "GET",
      `${targetPath}/items/${targetItemId}/import-origin`,
    );
    expect(resolution.statusCode, resolution.body).toBe(200);
    expect(LibraryImportOriginSchema.parse(resolution.json())).toEqual({
      projectId: target.id,
      itemId: targetItemId,
      originProjectId: origin.id,
      originItemId: item.id,
      originVersion: item.version,
      access: "unavailable",
    });
    expect(
      (
        await owner.request(
          "GET",
          `${targetPath}/items/${targetItemId}/import-origin`,
        )
      ).statusCode,
    ).toBe(403);
    // Neither something new nor a repeat of the earlier request gets through.
    for (const refused of [
      await importing(later),
      await importing(item, operationId),
    ]) {
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json()).toEqual(refusals[0]!.json());
    }
    expect(
      (await person.request("POST", targetPath + "/library/imports", dialog))
        .statusCode,
    ).toBe(403);
    expect((await person.request("GET", statusPath)).statusCode).toBe(403);
    expect(await copies()).toEqual(before);
  } finally {
    await app.close();
    await database.close();
  }
});
