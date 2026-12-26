import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import type {
  AuthenticatedActor,
  ProjectReleaseCommand,
} from "@research-video/contracts";
import { inviteAndAcceptFixtureMember } from "../../tests/fixtures/project-membership.ts";
import {
  startDisposablePostgres,
  type DisposablePostgres,
} from "./disposable-postgres.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

describe("project release on disposable PostgreSQL", () => {
  let pg: DisposablePostgres, db: CloudDatabase, second: CloudDatabase;
  let catalog: SharedProjectCatalog, other: SharedProjectCatalog;
  const fixtureTime = new Date("2026-12-01T12:00:00Z");
  const video = {
    videoId: "M7lc1UVf-VE",
    title: "Synthetic title",
    publishedAt: "2026-11-01T12:00:00.000Z",
    metadataFetchedAt: fixtureTime.toISOString(),
  };
  const request = (
    command: "mark" | "change-video",
    expectedRevision: number,
    videoId: string | null = null,
  ): ProjectReleaseCommand => ({
    command,
    expectedRevision,
    videoId,
    idempotencyKey: randomUUID(),
  });
  const person = async (name: string) => {
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:" + randomUUID(),
    };
    await catalog.registerUser(actor, name);
    return actor;
  };

  beforeAll(async () => {
    pg = await startDisposablePostgres();
    const connectionString = pg.url("operator", "postgres");
    db = createPostgresCloudDatabase({ connectionString });
    second = createPostgresCloudDatabase({ connectionString });
    await runCloudMigrations(db);
    catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      () => fixtureTime,
    );
    other = new SharedProjectCatalog(
      second,
      new MemoryTranscriptObjectStore(),
      () => fixtureTime,
    );
  });
  afterAll(async () => {
    await second?.close();
    await db?.close();
    pg?.stop();
  });

  it("enforces roles, serializes independent writers, keeps replay metadata-free and clears closure", async () => {
    const owner = await person("Owner");
    const producer = await person("Producer");
    const editor = await person("Editor");
    const researcher = await person("Researcher");
    const viewer = await person("Viewer");
    const outsider = await person("Outsider");
    const disabled = await person("Disabled");
    const id = (await catalog.createProject(owner, { name: "Release fixture" }))
      .id;
    for (const [actor, role] of [
      [producer, "administrator"],
      [editor, "editor"],
      [researcher, "researcher"],
      [viewer, "viewer"],
      [disabled, "administrator"],
    ] as const)
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        id,
        actor.userId,
        role,
      );
    await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
      disabled.userId,
    ]);
    const mark = request("mark", 0, video.videoId);
    for (const actor of [editor, researcher, viewer, outsider, disabled]) {
      await expect(
        catalog.prepareProjectRelease(actor, id, mark),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.changeProjectRelease(actor, id, mark, video),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    const before = await catalog.getProjectSummary(owner, id);
    const receipts = await Promise.allSettled([
      catalog.changeProjectRelease(owner, id, mark, video),
      other.changeProjectRelease(producer, id, request("mark", 0), null),
    ]);
    expect(receipts.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(receipts.find((x) => x.status === "rejected")).toMatchObject({
      reason: { statusCode: 409 },
    });
    const first = await catalog.getProjectSummary(viewer, id);
    expect(first).toMatchObject({
      version: before.version,
      updatedAt: before.updatedAt,
      releaseRevision: 1,
    });
    const change = request("change-video", 1, video.videoId);
    const undo: ProjectReleaseCommand = {
      command: "undo",
      expectedRevision: 2,
      idempotencyKey: randomUUID(),
    };
    for (const actor of [editor, researcher, viewer, outsider, disabled]) {
      await expect(
        catalog.changeProjectRelease(actor, id, change, video),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.changeProjectRelease(actor, id, undo),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    const changed = await catalog.changeProjectRelease(
      producer,
      id,
      change,
      video,
    );
    expect(await other.changeProjectRelease(producer, id, change)).toEqual(
      changed,
    );
    await expect(
      other.changeProjectRelease(producer, id, {
        ...change,
        videoId: null,
      } as ProjectReleaseCommand),
    ).rejects.toMatchObject({ statusCode: 409 });
    // A replay or a preflight is not authority after a role change.
    const producerMembership = await catalog.getOwnMembership(producer, id);
    await catalog.changeMemberRole(
      owner,
      id,
      producer.userId,
      "viewer",
      producerMembership.version,
    );
    await expect(
      other.changeProjectRelease(producer, id, change),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      other.prepareProjectRelease(producer, id, undo),
    ).rejects.toMatchObject({ statusCode: 403 });
    const demoted = await catalog.getOwnMembership(producer, id);
    await catalog.changeMemberRole(
      owner,
      id,
      producer.userId,
      "administrator",
      demoted.version,
    );
    await catalog.changeProjectRelease(producer, id, undo);
    const undoRow = (
      await db.query("SELECT * FROM project_releases WHERE project_id=$1", [id])
    ).rows[0];
    expect(undoRow).toMatchObject({
      released: false,
      video_title: null,
      video_published_at: null,
      undo_video_id: video.videoId,
    });
    const restore = {
      command: "put-back",
      expectedRevision: 3,
      idempotencyKey: randomUUID(),
      undoKey: undo.idempotencyKey,
    } as const;
    expect(await other.prepareProjectRelease(producer, id, restore)).toEqual({
      videoId: video.videoId,
    });
    await expect(
      other.changeProjectRelease(producer, id, restore),
    ).rejects.toMatchObject({ statusCode: 409 });
    await other.changeProjectRelease(producer, id, restore, video);
    expect((await catalog.getProjectSummary(viewer, id)).release).toMatchObject(
      {
        markId: first.release?.markId,
        markedBy: first.release?.markedBy,
        markedAt: first.release?.markedAt,
        video,
      },
    );
    // Use the original closure command and version, not a release-only shortcut.
    const move = async (
      who: AuthenticatedActor,
      command: "archive" | "restore" | "delete",
    ) =>
      catalog.changeProjectState(who, id, command, {
        expectedVersion: (await catalog.getProjectSummary(owner, id)).version,
        idempotencyKey: randomUUID(),
      });
    await move(producer, "archive");
    expect(
      (await catalog.listProjects(viewer, false, "archived"))[0],
    ).toMatchObject({
      archivedByDisplayName: "Producer",
      releaseRevision: 4,
      release: { video },
    });
    await expect(
      catalog.changeProjectRelease(producer, id, request("change-video", 4)),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(move(producer, "delete")).rejects.toMatchObject({
      statusCode: 403,
    });
    await move(producer, "restore");
    await move(owner, "delete");
    expect(
      (
        await db.query("SELECT * FROM project_releases WHERE project_id=$1", [
          id,
        ])
      ).rows,
    ).toEqual([]);
    const result = JSON.stringify(
      (
        await db.query(
          "SELECT result_json FROM project_governance_commands WHERE project_id=$1",
          [id],
        )
      ).rows,
    );
    expect(result).not.toContain(video.title);
    expect(result).not.toContain(video.videoId);
    expect(result).not.toContain(video.publishedAt);
    await expect(
      db.query(
        "INSERT INTO project_releases(project_id,revision,released,mark_id,marked_by,marked_at) VALUES ($1,1,true,$2,$3,now())",
        [id, randomUUID(), owner.userId],
      ),
    ).rejects.toMatchObject({ code: "VP409" });
    await expect(
      other.changeProjectRelease(producer, id, change),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
