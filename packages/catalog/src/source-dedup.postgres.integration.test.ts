import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
  canonicalWebLink,
} from "@research-video/db-cloud";
import { CreateSourceRequestSchema } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

const url = process.env.VERA275_TEST_PG_URL;
const enabled =
  Boolean(url) && process.env.VERA275_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

it.skipIf(!enabled)(
  "native PG source identity is project-scoped across independent writers (#275 foundation)",
  async () => {
    const parsed = new URL(url!);
    const name = decodeURIComponent(parsed.pathname.slice(1));
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ||
      !/^vera275_test_[a-zA-Z0-9_]+$/u.test(name) ||
      parsed.search ||
      parsed.hash
    )
      throw Error("A disposable loopback vera275_test_ database is required");
    const pools = [
      new Pool({ connectionString: url, max: 2 }),
      new Pool({ connectionString: url, max: 2 }),
    ];
    const a = new ConnectionAffineDatabase(pools[0]!);
    const b = new ConnectionAffineDatabase(pools[1]!);
    try {
      const current = (
        await a.query(
          "SELECT current_database() AS name, inet_server_addr()::text AS address",
        )
      ).rows[0];
      if (
        current?.name !== name ||
        !["127.0.0.1/32", "::1/128", "127.0.0.1", "::1"].includes(
          String(current?.address),
        )
      )
        throw Error("Wrong database");
      const existing = await a.query(
        "SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' UNION ALL SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' UNION ALL SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'",
      );
      if (existing.rows.length) throw Error("An empty database is required");
      await runCloudMigrations(a);
      const store = new MemoryTranscriptObjectStore();
      const left = new SharedProjectCatalog(a, store);
      const right = new SharedProjectCatalog(b, store);
      const owner = { userId: randomUUID(), externalSubject: "pg:dedup-owner" };
      const member = {
        userId: randomUUID(),
        externalSubject: "pg:dedup-member",
      };
      await left.registerUser(owner, "Owner");
      await right.registerUser(member, "Member");
      const project = await left.createProject(owner, {
        name: "PG source dedup",
        kind: "shared",
      });
      const other = await left.createProject(owner, {
        name: "Other project",
        kind: "shared",
      });
      await left.addMember(owner, project.id, member.userId, "researcher");
      const locator = "https://example.org/article?edition=2";
      const article = (raw: string) =>
        CreateSourceRequestSchema.parse({
          kind: "web_page",
          bibliography: { url: { value: raw, state: "confirmed" } },
          idempotencyKey: randomUUID(),
        });
      const replies = await Promise.all([
        left.library.createSourceWithDisposition(
          owner,
          project.id,
          article(locator),
        ),
        right.library.createSourceWithDisposition(
          member,
          project.id,
          article(locator + "&utm_source=x"),
        ),
      ]);
      expect(replies.map((r) => r.disposition).sort()).toEqual([
        "created",
        "reused",
      ]);
      expect(replies[0]!.source.id).toBe(replies[1]!.source.id);
      expect(
        (await left.library.createSource(owner, other.id, article(locator))).id,
      ).not.toBe(replies[0]!.source.id);
      const key = canonicalWebLink(locator);
      const direct = (db: ConnectionAffineDatabase, projectId: string) =>
        db.query(
          "INSERT INTO library_sources(project_id,id,kind,bibliography,web_url_raw,web_url_canonical,web_url_sha256) VALUES($1,$2,'web_page',$3,$4,$5,$6)",
          [
            projectId,
            randomUUID(),
            JSON.stringify({ url: { value: locator, state: "confirmed" } }),
            key.raw,
            key.canonical,
            key.digest,
          ],
        );
      await expect(direct(b, project.id)).rejects.toMatchObject({
        code: "23505",
      });
      const videoId = "M7lc1UVf-VE";
      await left.addVideo(owner, project.id, {
        youtubeVideoId: videoId,
        canonicalUrl: "https://www.youtube.com/watch?v=" + videoId,
        title: "Synthetic video",
      });
      await expect(
        b.query(
          "INSERT INTO library_sources(project_id,id,kind,source_identity) VALUES($1,$2,'youtube',$3)",
          [
            project.id,
            randomUUID(),
            JSON.stringify({
              schemaVersion: 1,
              provider: "youtube",
              providerMediaId: videoId,
              canonicalUrl: "https://www.youtube.com/watch?v=" + videoId,
            }),
          ],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      // Phase 2: add independent contributor-note and equivalent transcription
      // job race here; this foundation test deliberately does not claim it.
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  },
  60_000,
);
