import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  CreateSourceRequestSchema,
  SourceListQuerySchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

const pgUrl = process.env.VERA300_TEST_PG_URL;
const enabled =
  Boolean(pgUrl) && process.env.VERA300_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

async function migrateBeforeAttribution(db: ConnectionAffineDatabase) {
  const migrations = fileURLToPath(
    new URL("../../db-cloud/migrations/", import.meta.url),
  );
  const dir = await mkdtemp(join(tmpdir(), "vera300-migrations-"));
  try {
    for (const name of await readdir(migrations)) {
      // Current catalog registration requires the independent admission
      // schema; leave attribution itself unapplied for the historical fixture.
      if (
        /^\d{4}_.*\.sql$/u.test(name) &&
        (name < "0069_" || name === "0073_pilot_subject_admission.sql")
      ) {
        await copyFile(join(migrations, name), join(dir, name));
      }
    }
    await runCloudMigrations(db, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const videoInput = (youtubeVideoId: string) => ({
  youtubeVideoId,
  canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
  title: "Synthetic video",
});
const videoSource = (youtubeVideoId: string) =>
  CreateSourceRequestSchema.parse({
    kind: "youtube",
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: youtubeVideoId,
      canonicalUrl: videoInput(youtubeVideoId).canonicalUrl,
    },
  });
const article = (url: string, title: string, idempotencyKey: string) =>
  CreateSourceRequestSchema.parse({
    kind: "web_page",
    bibliography: {
      url: { value: url, state: "confirmed" },
      title: { value: title, state: "confirmed" },
    },
    idempotencyKey,
  });

describe.skipIf(!enabled)("real PostgreSQL source creator", () => {
  it("preserves first writer through concurrent canonical adds, replay and legacy links", async () => {
    const parsed = new URL(pgUrl!);
    const dbName = decodeURIComponent(parsed.pathname.slice(1));
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !/^vera300_test_[a-zA-Z0-9_]+$/u.test(dbName) ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error("A disposable local vera300_test_ database is required");
    }
    const pools = [
      new Pool({
        connectionString: pgUrl,
        max: 2,
        connectionTimeoutMillis: 5000,
      }),
      new Pool({
        connectionString: pgUrl,
        max: 2,
        connectionTimeoutMillis: 5000,
      }),
    ];
    try {
      const first = new ConnectionAffineDatabase(pools[0]!);
      const second = new ConnectionAffineDatabase(pools[1]!);
      const identity = (
        await first.query(
          "SELECT current_database() AS name, inet_server_addr()::text AS address",
        )
      ).rows[0];
      if (
        identity?.name !== dbName ||
        !["127.0.0.1/32", "::1/128", "127.0.0.1", "::1"].includes(
          String(identity?.address),
        )
      ) {
        throw new Error("Expected the named loopback disposable database");
      }
      const existing =
        await first.query(`SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        UNION ALL SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
        UNION ALL SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'`);
      if (existing.rows.length)
        throw new Error("A brand-new empty public schema is required");
      await migrateBeforeAttribution(first);
      const left = new SharedProjectCatalog(
        first,
        new MemoryTranscriptObjectStore(),
      );
      const right = new SharedProjectCatalog(
        second,
        new MemoryTranscriptObjectStore(),
      );
      const register = async (name: string): Promise<AuthenticatedActor> => {
        const actor = {
          userId: randomUUID(),
          externalSubject: `vera300:fixture:${randomUUID()}`,
        };
        await left.registerUser(actor, name);
        return actor;
      };
      const a = await register("First researcher");
      const b = await register("Second researcher");
      // Seed the historical project without today's post-0111 create guard.
      const projectId = randomUUID();
      await first.query(
        "INSERT INTO projects(id,name,created_by,kind,visibility) VALUES($1,'Attribution fixture',$2,'shared','invitation_only')",
        [projectId, a.userId],
      );
      await first.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
        [projectId, a.userId],
      );
      await inviteAndAcceptFixtureMember(
        left,
        a,
        projectId,
        b.userId,
        "researcher",
      );
      const persisted = async (id: string) =>
        (
          await second.query(
            "SELECT added_by,legacy_video_id,create_actor_id FROM library_sources WHERE project_id=$1 AND id=$2",
            [projectId, id],
          )
        ).rows;

      // Seed a pre-migration source with a receipt but no creator evidence.
      const historical = randomUUID();
      const oldVideo = "OldVideo001";
      await first.query("SELECT library_youtube_id($1,$2,$3)", [
        historical,
        oldVideo,
        videoInput(oldVideo).canonicalUrl,
      ]);
      await first.query(
        `INSERT INTO library_sources(project_id,id,kind,source_identity,create_actor_id,create_idempotency_key,create_fingerprint)
        VALUES($1,$2,'youtube',$3,$4,'old-key','old-fingerprint')`,
        [
          projectId,
          historical,
          JSON.stringify(videoSource(oldVideo).sourceIdentity),
          a.userId,
        ],
      );
      await runCloudMigrations(first);
      expect(
        await right.library.getSource(b, projectId, historical),
      ).toMatchObject({ addedBy: null });
      await right.addVideo(b, projectId, videoInput(oldVideo));
      expect(
        await right.library.getSource(b, projectId, historical),
      ).toMatchObject({ addedBy: null });
      expect(await persisted(historical)).toEqual([
        {
          added_by: null,
          legacy_video_id: historical,
          create_actor_id: a.userId,
        },
      ]);

      // The winning title is independent of the creator field under test.
      const url = "https://example.org/attribution-race";
      const inputA = article(url, "A's title", "race-a");
      const inputB = article(
        url + "?utm_source=fixture",
        "B's title",
        "race-b",
      );
      const [resultA, resultB] = await Promise.all([
        left.library.createSource(a, projectId, inputA),
        right.library.createSource(b, projectId, inputB),
      ]);
      expect(resultA.id).toBe(resultB.id);
      const winner = await left.library.getSource(a, projectId, resultA.id);
      const title = winner.bibliography.title?.value;
      expect(["A's title", "B's title"]).toContain(title);
      const winningActor = title === "A's title" ? a : b;
      const losingActor = winningActor === a ? b : a;
      for (const row of [resultA, resultB, winner])
        expect(row.addedBy).toBe(winningActor.userId);
      expect(await persisted(winner.id)).toEqual([
        {
          added_by: winningActor.userId,
          legacy_video_id: null,
          create_actor_id: winningActor.userId,
        },
      ]);
      expect(
        (
          await second.query(
            "SELECT actor_id,source_id FROM library_source_reuse_receipts WHERE project_id=$1",
            [projectId],
          )
        ).rows,
      ).toEqual([{ actor_id: losingActor.userId, source_id: winner.id }]);
      for (let i = 0; i < 2; i++) {
        expect(
          await left.library.createSource(a, projectId, inputA),
        ).toMatchObject({ id: winner.id, addedBy: winningActor.userId });
        expect(
          await right.library.createSource(b, projectId, inputB),
        ).toMatchObject({ id: winner.id, addedBy: winningActor.userId });
      }
      expect(
        await right.library.listSources(
          b,
          projectId,
          SourceListQuerySchema.parse({ kind: "web_page" }),
        ),
      ).toEqual([
        expect.objectContaining({
          id: winner.id,
          addedBy: winningActor.userId,
        }),
      ]);
      expect(await persisted(winner.id)).toEqual([
        {
          added_by: winningActor.userId,
          legacy_video_id: null,
          create_actor_id: winningActor.userId,
        },
      ]);

      // Linking an already-created source must preserve the first creator.
      const direct = await left.library.createSource(
        a,
        projectId,
        videoSource("NewVideo001"),
      );
      expect(direct.addedBy).toBe(a.userId);
      const linked = await right.addVideo(
        b,
        projectId,
        videoInput("NewVideo001"),
      );
      expect(linked.id).toBe(direct.id);
      expect(await persisted(direct.id)).toEqual([
        {
          added_by: a.userId,
          legacy_video_id: direct.id,
          create_actor_id: null,
        },
      ]);
      expect(
        await right.library.getSource(b, projectId, direct.id),
      ).toMatchObject({ addedBy: a.userId });
      // New legacy source, then a different actor's redundant add.
      const legacy = await right.addVideo(
        b,
        projectId,
        videoInput("NewVideo002"),
      );
      expect(
        await left.library.getSource(a, projectId, legacy.id),
      ).toMatchObject({ addedBy: b.userId });
      await left.addVideo(a, projectId, videoInput("NewVideo002"));
      expect(await persisted(legacy.id)).toEqual([
        {
          added_by: b.userId,
          legacy_video_id: legacy.id,
          create_actor_id: null,
        },
      ]);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  }, 120_000);
});
