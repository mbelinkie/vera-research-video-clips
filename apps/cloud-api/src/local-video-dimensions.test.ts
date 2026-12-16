import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { Transaction } from "@electric-sql/pglite";
import { ProjectLibrary } from "../../../packages/catalog/src/project-library.ts";
import {
  CreateSourceRequestSchema,
  type LibrarySource,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";

const actor = () => ({
  userId: randomUUID(),
  externalSubject: `fixture:${randomUUID()}`,
});
const owner = actor(),
  producer = actor(),
  writer = actor(),
  viewer = actor(),
  outsider = actor();
const identity = {
  sha256: "a".repeat(64),
  byteSize: 123,
  format: "mp4" as const,
};

describe("registered video display dimension repair", () => {
  let db: Awaited<ReturnType<typeof createMigratedCloudTestDatabase>>;
  let catalog: SharedProjectCatalog;
  let app: ReturnType<typeof createCloudApi>;
  let project: string, otherProject: string;
  let stale: LibrarySource,
    correct: LibrarySource,
    manual: LibrarySource,
    editable: LibrarySource;
  const correctIdentity = { ...identity, sha256: "b".repeat(64) };
  const editableIdentity = { ...identity, sha256: "d".repeat(64) };
  const input = (source: LibrarySource) => ({
    expectedVersion: source.version,
    identity,
    width: 853,
    height: 480,
  });
  const repair = (
    source: LibrarySource,
    body: object = input(source),
    who = owner,
    projectId = project,
  ) =>
    app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/local-files/${source.id}/display-dimensions`,
      headers: { authorization: `Bearer ${who.userId}|${who.externalSubject}` },
      payload: body,
    });
  const raw = async (source: LibrarySource) => {
    const { rows } = await db.query<Record<string, unknown>>(
      "SELECT * FROM library_sources WHERE project_id=$1 AND id=$2",
      [project, source.id],
    );
    const row = rows[0];
    if (!row) throw new Error("Expected fixture source");
    return row;
  };
  const assets = async () =>
    (
      await db.query(
        "SELECT * FROM library_local_file_assets WHERE project_id=$1 ORDER BY source_id,role",
        [project],
      )
    ).rows;
  beforeAll(async () => {
    db = await createMigratedCloudTestDatabase();
    catalog = new SharedProjectCatalog(db, new MemoryTranscriptObjectStore());
    app = createCloudApi({ catalog, authenticate: authenticateDevBearer });
    for (const who of [owner, producer, writer, viewer, outsider])
      await catalog.registerUser(who, `Fixture ${who.userId}`);
    project = (await catalog.createProject(owner, { name: "Repair fixture" }))
      .id;
    otherProject = (
      await catalog.createProject(owner, { name: "Other fixture" })
    ).id;
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project,
      producer.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project,
      writer.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project,
      viewer.userId,
      "viewer",
    );
    const make = (width: number, localFile: typeof identity) =>
      catalog.library.publishLocalVisual(
        owner,
        project,
        CreateSourceRequestSchema.parse({
          kind: "local_video",
          bibliography: { title: { value: "Fixture", state: "confirmed" } },
          details: { localFile, width, height: 480, durationMs: 1000 },
        }),
        new Uint8Array([1]),
        new Uint8Array([2]),
      );
    stale = await make(720, identity);
    correct = await make(853, correctIdentity);
    editable = await make(853, editableIdentity);
    manual = await catalog.library.createSource(
      owner,
      project,
      CreateSourceRequestSchema.parse({
        kind: "local_video",
        bibliography: { title: { value: "Manual", state: "confirmed" } },
        details: { width: 720, height: 480 },
      }),
    );
  });
  afterAll(async () => {
    await app?.close();
    await db?.close();
  });

  it("corrects only geometry and version, preserves assets, and makes identical direct repairs no-ops", async () => {
    const before = await raw(stale),
      beforeCorrect = await raw(correct),
      beforeAssets = await assets();
    const fixed = await repair(stale);
    expect(fixed.statusCode, fixed.body).toBe(200);
    const updated = fixed.json<LibrarySource>();
    expect(updated).toEqual({
      ...stale,
      version: stale.version + 1,
      details: { ...stale.details, width: 853, height: 480 },
    });
    expect(await raw(stale)).toEqual({
      ...before,
      version: stale.version + 1,
      details: { ...(before.details as object), width: 853, height: 480 },
    });
    const noop = await catalog.library.repairLocalVideoDisplayDimensions(
      producer,
      project,
      updated.id,
      input(updated),
    );
    expect(noop).toEqual(updated);
    const routeNoop = await repair(updated, input(updated), producer);
    expect(routeNoop.statusCode, routeNoop.body).toBe(200);
    expect(routeNoop.json()).toEqual(updated);
    const alreadyCorrect = await repair(correct, {
      ...input(correct),
      identity: correctIdentity,
    });
    expect(alreadyCorrect.statusCode, alreadyCorrect.body).toBe(200);
    expect(alreadyCorrect.json()).toEqual(correct);
    expect(await raw(correct)).toEqual(beforeCorrect);
    expect(await assets()).toEqual(beforeAssets);
    expect((await raw(stale)).version).toBe(updated.version);
    expect((await repair(stale)).statusCode).toBe(409);
  });

  it("rejects a repeated stale expected version before identical geometry no-op", async () => {
    const originalIdentity = { ...identity, sha256: "f".repeat(64) };
    const source = await catalog.library.publishLocalVisual(
      owner,
      project,
      CreateSourceRequestSchema.parse({
        kind: "local_video",
        bibliography: {
          title: { value: "Stale repair fixture", state: "confirmed" },
        },
        details: {
          localFile: originalIdentity,
          width: 720,
          height: 480,
          durationMs: 1000,
        },
      }),
      new Uint8Array([1]),
      new Uint8Array([2]),
    );
    const request = { ...input(source), identity: originalIdentity };
    const before = await raw(source);
    const beforeAssets = await assets();
    const first = await repair(source, request);
    expect(first.statusCode, first.body).toBe(200);
    const updated = first.json<LibrarySource>();
    expect(updated).toEqual({
      ...source,
      version: source.version + 1,
      details: {
        ...source.details,
        width: request.width,
        height: request.height,
      },
    });
    const saved = await raw(source);
    expect(saved).toEqual({
      ...before,
      version: source.version + 1,
      details: {
        ...(before.details as object),
        width: request.width,
        height: request.height,
      },
    });
    const currentRequest = { ...request, expectedVersion: updated.version };
    const noOp = await repair(updated, currentRequest, producer);
    expect(noOp.statusCode, noOp.body).toBe(200);
    expect(noOp.json()).toEqual(updated);

    // The stale request has identical geometry. The SQL CAS cannot protect
    // this no-op path if the earlier version check is omitted.
    const replay = await repair(source, request, producer);
    expect(replay.statusCode, replay.body).toBe(409);
    expect(replay.json()).toMatchObject({
      error: {
        message: "Reload the updated source before repairing dimensions.",
      },
    });
    await expect(
      catalog.library.repairLocalVideoDisplayDimensions(
        owner,
        project,
        source.id,
        request,
      ),
    ).rejects.toThrow("Reload the updated source before repairing dimensions.");
    expect(await raw(source)).toEqual(saved);
    expect(await assets()).toEqual(beforeAssets);
  });

  it("rejects wrong identity, wrong scope, manual sources, unauthorized roles and invalid bodies without writing", async () => {
    const source = await catalog.library.getSource(owner, project, stale.id);
    const before = await raw(source);
    for (const changed of [
      { sha256: "c".repeat(64) },
      { byteSize: 124 },
      { format: "mov" },
    ])
      expect(
        (
          await repair(source, {
            ...input(source),
            identity: { ...identity, ...changed },
          })
        ).statusCode,
      ).toBe(409);
    expect(
      (await repair(source, input(source), owner, otherProject)).statusCode,
    ).toBe(404);
    expect((await repair(manual)).statusCode).toBe(409);
    for (const who of [writer, viewer, outsider])
      expect((await repair(source, input(source), who)).statusCode).toBe(403);
    for (const body of [
      { ...input(source), width: 0 },
      { ...input(source), height: 32769 },
      { ...input(source), width: 1.5 },
      { ...input(source), expectedVersion: 0 },
      { ...input(source), path: "/private/fixture" },
      { ...input(source), identity: { ...identity, path: "fixture" } },
      { ...input(source), identity: { ...identity, format: "mp3" } },
    ])
      expect((await repair(source, body)).statusCode).toBe(400);
    expect(await raw(source)).toEqual(before);
  });

  it("fills absent dimensions on a registered source and rejects non-video sources", async () => {
    const original = { ...identity, sha256: "e".repeat(64) };
    const source = await catalog.library.publishLocalVisual(
      owner,
      project,
      CreateSourceRequestSchema.parse({
        kind: "local_video",
        bibliography: { title: { value: "Old fixture", state: "confirmed" } },
        details: {
          localFile: original,
          durationMs: 1000,
          width: 720,
          height: 480,
        },
      }),
      new Uint8Array([1]),
      new Uint8Array([2]),
    );
    await db.query(
      "UPDATE library_sources SET details=details-'width'-'height' WHERE project_id=$1 AND id=$2",
      [project, source.id],
    );
    const before = await raw(source);
    const result = await catalog.library.repairLocalVideoDisplayDimensions(
      owner,
      project,
      source.id,
      { ...input(source), identity: original },
    );
    expect(result.details).toMatchObject({
      localFile: original,
      durationMs: 1000,
      width: 853,
      height: 480,
    });
    expect(await raw(source)).toEqual({
      ...before,
      version: source.version + 1,
      details: { ...(before.details as object), width: 853, height: 480 },
    });
    const other = await catalog.library.createSource(
      owner,
      project,
      CreateSourceRequestSchema.parse({
        kind: "offline",
        bibliography: {
          title: { value: "Offline fixture", state: "confirmed" },
        },
        details: {},
      }),
    );
    const otherBefore = await raw(other);
    expect((await repair(other)).statusCode).toBe(409);
    expect(await raw(other)).toEqual(otherBefore);
  });

  it("rejects a version change between the read and conditional update", async () => {
    const current = await catalog.library.getSource(owner, project, stale.id);
    const before = await raw(current);
    let tx: Transaction | undefined;
    let intervened = false;
    // Simulate a competing version advance at the exact SQL boundary. The
    // synthetic intervening write rolls back together with the failed repair.
    const boundary: SqlDatabase = {
      query: async <Row extends Record<string, unknown>>(
        statement: string,
        parameters?: unknown[],
      ) => {
        if (!tx) throw new Error("Expected transaction");
        if (statement.includes("SET details=details || $4::jsonb")) {
          await tx.query(
            "UPDATE library_sources SET version=version+1 WHERE project_id=$1 AND id=$2",
            [project, current.id],
          );
          intervened = true;
        }
        return tx.query<Row>(statement, parameters);
      },
      exec: async () => {
        throw new Error("Unexpected exec");
      },
      withTransaction: (action) =>
        db.transaction(async (transaction) => {
          tx = transaction;
          try {
            return await action();
          } finally {
            tx = undefined;
          }
        }),
    };
    const library = new ProjectLibrary(
      boundary,
      new MemoryTranscriptObjectStore(),
      () => new Date(),
      async () => {},
      async () => {
        throw new Error("Unexpected clip");
      },
    );
    await expect(
      library.repairLocalVideoDisplayDimensions(owner, project, current.id, {
        ...input(current),
        width: 900,
      }),
    ).rejects.toThrow("Reload the updated source");
    expect(intervened).toBe(true);
    expect(await raw(current)).toEqual(before);
  });

  it("preserves generic geometry guards and rejects a stale repair after unrelated edits", async () => {
    const previous = editable;
    const edited = await catalog.library.updateSource(
      owner,
      project,
      editable.id,
      {
        expectedVersion: editable.version,
        bibliography: { title: { value: "Edited", state: "confirmed" } },
        details: { ...editable.details, width: 720, height: 400 },
      },
    );
    expect(edited.details).toMatchObject({ width: 853, height: 480 });
    const before = await raw(editable);
    expect(
      (
        await repair(previous, {
          ...input(previous),
          identity: editableIdentity,
          width: 900,
        })
      ).statusCode,
    ).toBe(409);
    expect(await raw(editable)).toEqual(before);
    const repaired = await repair(
      edited,
      { ...input(edited), identity: editableIdentity, width: 900 },
      producer,
    );
    expect(repaired.statusCode, repaired.body).toBe(200);
    expect(repaired.json()).toMatchObject({
      version: edited.version + 1,
      details: { width: 900, height: 480 },
      bibliography: edited.bibliography,
    });
  });
});
