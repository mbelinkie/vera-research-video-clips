import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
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
      const backendIds = await Promise.all(
        [a, b].map(
          async (db) =>
            (await db.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid,
        ),
      );
      expect(backendIds.every((pid) => typeof pid === "number")).toBe(true);
      expect(new Set(backendIds).size).toBe(2);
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
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        project.id,
        member.userId,
        "researcher",
      );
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
      const newVideo = "M7lc1UVf-VF";
      const batch = (reason: string, url: string) => ({
        projectId: project.id,
        name: "Concurrent PG captures",
        chromeRequestId: randomUUID(),
        youtubeDetails: {
          kind: "author-reason" as const,
          reason,
          expectedReasonVersion: 0,
        },
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "prefer-existing",
          executionLocation: "local",
          priority: "high",
        } as const,
        items: [
          {
            inputIndex: 0,
            input: url,
            status: "ready" as const,
            processingNeed: "transcription" as const,
            youtubeVideoId: newVideo,
            canonicalUrl: "https://www.youtube.com/watch?v=" + newVideo,
            title: "Synthetic race",
            sourceLanguage: "en",
          },
        ],
      });
      const first = batch("Owner Why", "https://youtu.be/" + newVideo);
      const second = batch(
        "Member Why",
        "https://www.youtube.com/watch?v=" + newVideo,
      );
      const results = await Promise.all([
        left.createTranscriptionBatch(owner, first),
        right.createTranscriptionBatch(member, second),
      ]);
      expect(
        results.map((r) => r.captureReceipt?.sourceDisposition).sort(),
      ).toEqual(["created", "reused"]);
      const sourceId = results[0]!.captureReceipt!.sourceId;
      expect(results[1]!.captureReceipt!.sourceId).toBe(sourceId);
      expect(results[0]!.items[0]!.jobId).toBeTruthy();
      expect(results[1]!.items[0]!.jobId).toBe(results[0]!.items[0]!.jobId);
      expect(
        (
          await a.query(
            "SELECT id FROM library_sources WHERE project_id=$1 AND id=$2",
            [project.id, sourceId],
          )
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await a.query(
            "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription'",
            [project.id],
          )
        ).rows,
      ).toHaveLength(1);
      expect(
        (await left.youtubeSourceDetails(owner, project.id, sourceId))
          .contributorReasons,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            authorId: owner.userId,
            text: "Owner Why",
          }),
          expect.objectContaining({
            authorId: member.userId,
            text: "Member Why",
          }),
        ]),
      );
      expect(
        (await left.createTranscriptionBatch(owner, first)).captureReceipt,
      ).toEqual(results[0]!.captureReceipt);
      await expect(
        left.createTranscriptionBatch(owner, {
          ...first,
          youtubeDetails: { ...first.youtubeDetails, reason: "Changed" },
        }),
      ).rejects.toThrow("different submission");
      await expect(
        left.createTranscriptionBatch(owner, {
          ...first,
          chromeRequestId: randomUUID(),
        }),
      ).rejects.toThrow("Your Why changed");
      expect(
        (
          await a.query(
            "SELECT id FROM chrome_video_submissions WHERE project_id=$1",
            [project.id],
          )
        ).rows,
      ).toHaveLength(2);
      const named = await left.createTranscriptionBatch(owner, {
        projectId: first.projectId,
        options: first.options,
        items: first.items,
        name: "Ordinary named batch",
      });
      expect(named.batch.id).not.toBe(results[0]!.batch.id);
      expect(named.items[0]!.sourceDisposition).toBe("reused");
      expect(named.items[0]!.jobId).toBe(results[0]!.items[0]!.jobId);
      const moment = (timecodeMs: number) => ({
        ...first,
        chromeRequestId: randomUUID(),
        youtubeDetails: {
          kind: "moment" as const,
          timecodeMs,
          note: timecodeMs ? "Independent moment" : "",
        },
      });
      const one = moment(100),
        two = moment(0);
      const moments = await Promise.all([
        left.createTranscriptionBatch(owner, one),
        right.createTranscriptionBatch(member, two),
      ]);
      expect(moments.map((r) => r.captureReceipt?.sourceDisposition)).toEqual([
        "reused",
        "reused",
      ]);
      expect(
        (await left.createTranscriptionBatch(owner, one)).captureReceipt,
      ).toEqual(moments[0]!.captureReceipt);
      expect(
        (await left.youtubeSourceDetails(owner, project.id, sourceId)).moments,
      ).toMatchObject([
        { timecodeMs: 0, note: null, authorId: member.userId },
        { timecodeMs: 100, note: "Independent moment", authorId: owner.userId },
      ]);
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        other.id,
        member.userId,
        "viewer",
      );
      await expect(
        right.createTranscriptionBatch(member, {
          ...second,
          projectId: other.id,
        }),
      ).rejects.toThrow();
      expect(
        (await left.lookupYouTubeSource(owner, other.id, newVideo, "author"))
          .sourceId,
      ).toBeNull();
      const otherAdd = await left.createTranscriptionBatch(owner, {
        ...first,
        projectId: other.id,
      });
      expect(otherAdd.captureReceipt?.sourceDisposition).toBe("created");
      expect(
        (
          await left.youtubeSourceDetails(
            owner,
            other.id,
            otherAdd.captureReceipt!.sourceId,
          )
        ).contributorReasons,
      ).toHaveLength(1);
      expect(
        (await left.youtubeSourceDetails(owner, project.id, sourceId))
          .contributorReasons,
      ).toHaveLength(2);

      // R715: two ordinary Link submissions contend through the real catalog.
      const ordinaryVideo = "M7lc1UVf-VH";
      const ordinaryUrl = "https://www.youtube.com/watch?v=" + ordinaryVideo;
      const ordinary = {
        projectId: project.id,
        name: "Immediate review",
        options: { ...first.options, priority: "normal" as const },
        items: [
          {
            ...first.items[0]!,
            input: ordinaryUrl,
            youtubeVideoId: ordinaryVideo,
            canonicalUrl: ordinaryUrl,
          },
        ],
      };
      const [ordinaryA, ordinaryB] = await Promise.all([
        left.createTranscriptionBatch(owner, ordinary),
        right.createTranscriptionBatch(member, ordinary),
      ]);
      const ordinarySource = ordinaryA.items[0]!.catalogVideoId;
      const ordinaryJob = ordinaryA.items[0]!.jobId;
      expect(ordinarySource).toBeTruthy();
      expect(ordinaryJob).toBeTruthy();
      expect(ordinaryA.batch.id).not.toBe(ordinaryB.batch.id);
      expect(ordinaryB.items[0]).toMatchObject({
        catalogVideoId: ordinarySource,
        jobId: ordinaryJob,
        canonicalUrl: ordinaryUrl,
      });
      expect(
        [
          ordinaryA.items[0]!.sourceDisposition,
          ordinaryB.items[0]!.sourceDisposition,
        ].sort(),
      ).toEqual(["created", "reused"]);
      expect(
        (
          await a.query(
            "SELECT s.id FROM library_sources s JOIN videos v ON v.id=s.id WHERE s.project_id=$1 AND v.youtube_video_id=$2",
            [project.id, ordinaryVideo],
          )
        ).rows,
      ).toEqual([{ id: ordinarySource }]);
      expect(
        (
          await b.query(
            "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription' AND payload->>'catalogVideoId'=$2",
            [project.id, ordinarySource],
          )
        ).rows,
      ).toEqual([{ id: ordinaryJob }]);
      expect(
        (
          await left.lookupYouTubeSource(
            owner,
            project.id,
            ordinaryVideo,
            "author",
          )
        ).sourceId,
      ).toBe(ordinarySource);
      await expect(
        right.createTranscriptionBatch(member, {
          ...ordinary,
          projectId: other.id,
        }),
      ).rejects.toThrow();
      expect(
        (
          await left.lookupYouTubeSource(
            owner,
            other.id,
            ordinaryVideo,
            "author",
          )
        ).sourceId,
      ).toBeNull();

      // Race a Chrome force-generate capture against an ordinary named web
      // batch on a new source. The independent pools contend on the actual
      // PostgreSQL registry upsert, not a single PGlite transaction queue.
      const preference = await left.getProjectSourceCaptions(owner, project.id);
      expect(
        await left.updateProjectSourceCaptions(owner, project.id, {
          preferred: false,
          expectedVersion: preference.version,
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ preferred: false });
      const mixedVideo = "M7lc1UVf-VG";
      const mixedItem = {
        ...first.items[0]!,
        input: "https://youtu.be/" + mixedVideo,
        youtubeVideoId: mixedVideo,
        canonicalUrl: "https://www.youtube.com/watch?v=" + mixedVideo,
      };
      const capture = {
        ...first,
        chromeRequestId: randomUUID(),
        options: { ...first.options, sourcePolicy: "force-generate" as const },
        items: [mixedItem],
      };
      const web = {
        projectId: project.id,
        name: "Mixed-policy named web batch",
        options: first.options,
        items: [{ ...mixedItem, input: mixedItem.canonicalUrl }],
      };
      const [chromeResult, webResult] = await Promise.all([
        left.createTranscriptionBatch(owner, capture),
        right.createTranscriptionBatch(member, web),
      ]);
      const mixedSourceId = chromeResult.captureReceipt!.sourceId;
      const mixedJobId = chromeResult.items[0]!.jobId;
      expect(mixedJobId).toBeTruthy();
      expect(webResult.batch.id).not.toBe(chromeResult.batch.id);
      expect(webResult.items[0]!.catalogVideoId).toBe(mixedSourceId);
      expect(webResult.items[0]!.jobId).toBe(mixedJobId);
      expect(
        [
          chromeResult.captureReceipt?.sourceDisposition,
          webResult.items[0]!.sourceDisposition,
        ].sort(),
      ).toEqual(["created", "reused"]);
      expect(
        (
          await a.query(
            "SELECT s.id FROM library_sources s JOIN videos v ON v.id=s.id WHERE s.project_id=$1 AND v.youtube_video_id=$2",
            [project.id, mixedVideo],
          )
        ).rows,
      ).toEqual([{ id: mixedSourceId }]);
      expect(
        (
          await b.query(
            "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription' AND payload->>'catalogVideoId'=$2",
            [project.id, mixedSourceId],
          )
        ).rows,
      ).toEqual([{ id: mixedJobId }]);
      expect(
        (await left.createTranscriptionBatch(owner, capture)).captureReceipt,
      ).toEqual(chromeResult.captureReceipt);
      expect(
        (await left.youtubeSourceDetails(owner, project.id, mixedSourceId))
          .contributorReasons,
      ).toEqual([
        expect.objectContaining({ authorId: owner.userId, text: "Owner Why" }),
      ]);
      expect(
        (await left.lookupYouTubeSource(owner, other.id, mixedVideo, "author"))
          .sourceId,
      ).toBeNull();

      // #976: simultaneous retries on independent PG connections return one
      // named batch, not two batches sharing a source/job.
      const submission = { id: randomUUID(), fingerprint: "a".repeat(64) };
      const namedSubmission = { ...ordinary, submission };
      const [namedA, namedB] = await Promise.all([
        left.createTranscriptionBatch(owner, namedSubmission),
        right.createTranscriptionBatch(owner, namedSubmission),
      ]);
      expect(namedA.batch.id).toBe(namedB.batch.id);
      expect(namedA.items).toEqual(namedB.items);
      const receiptRows = () =>
        a.query(
          "SELECT id FROM transcription_batches WHERE project_id=$1 AND created_by=$2 AND submission_id=$3",
          [project.id, owner.userId, submission.id],
        );
      expect((await receiptRows()).rows).toEqual([{ id: namedA.batch.id }]);
      await expect(
        right.createTranscriptionBatch(owner, {
          ...namedSubmission,
          submission: { ...submission, fingerprint: "b".repeat(64) },
        }),
      ).rejects.toThrow("different inputs");
      expect((await receiptRows()).rows).toEqual([{ id: namedA.batch.id }]);
      const differentActor = await right.createTranscriptionBatch(
        member,
        namedSubmission,
      );
      const differentProject = await right.createTranscriptionBatch(owner, {
        ...namedSubmission,
        projectId: other.id,
      });
      expect(
        new Set([
          namedA.batch.id,
          differentActor.batch.id,
          differentProject.batch.id,
        ]).size,
      ).toBe(3);
      // The unique index and paired-null constraint are independent backstops.
      await expect(
        b.query(
          "UPDATE transcription_batches SET submission_id=$1, submission_fingerprint=$2 WHERE id=$3",
          [submission.id, submission.fingerprint, ordinaryA.batch.id],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      await expect(
        b.query(
          "UPDATE transcription_batches SET submission_fingerprint=NULL WHERE id=$1",
          [namedA.batch.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  },
  60_000,
);
