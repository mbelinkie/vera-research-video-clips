import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { ConnectionAffineDatabase } from "./pg-database.ts";
import { runCloudMigrations } from "./index.ts";
import { SharedProjectCatalog } from "../../catalog/src/index.ts";
import { MemoryTranscriptObjectStore } from "../../storage/src/index.ts";

/**
 * Non-destructive gated test. Supply a fresh, empty vera50_test_* PostgreSQL
 * DB explicitly; no CI or normal local tests touch live PostgreSQL.
 */
const pgUrl = process.env.VERA50_TEST_PG_URL;
const permitted =
  pgUrl && process.env.VERA50_TEST_PG_ALLOW_SCHEMA_CREATE === "1";
const pools: Pool[] = [];
const database = () => {
  const pool = new Pool({
    connectionString: pgUrl,
    max: 3,
    connectionTimeoutMillis: 3000,
  });
  pools.push(pool);
  return new ConnectionAffineDatabase(pool);
};
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
});

describe.skipIf(!permitted)(
  "real PostgreSQL isolated pilot integration",
  () => {
    it("serializes simultaneous cold migrations and verifies durable data using independent clients", async () => {
      const parsed = new URL(pgUrl!);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
        !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera50_test_")
      )
        throw new Error("Test DB URL is not a safe disposable local target");
      const first = database();
      const second = database();
      const before = await first.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      if (before.rows.length !== 0)
        throw new Error("A brand-new empty test database is required");
      const [left, right] = await Promise.all([
        runCloudMigrations(first),
        runCloudMigrations(second),
      ]);
      const expected = readdirSync(new URL("../migrations/", import.meta.url))
        .filter((name) => /^\d+_.+\.sql$/.test(name))
        .map((name) => name.slice(0, -4))
        .sort();
      expect([...left, ...right].sort()).toEqual(expected);
      expect(left.length === 0 || right.length === 0).toBe(true);
      expect(await runCloudMigrations(second)).toEqual([]);

      const catalog = new SharedProjectCatalog(
        first,
        new MemoryTranscriptObjectStore(),
      );
      const actor = {
        userId: randomUUID(),
        externalSubject: "vera50-synthetic-owner",
      };
      await catalog.registerUser(actor, "Owner");
      const project = await catalog.createProject(actor, {
        name: "Durable PG fixture",
      });
      const secondCatalog = new SharedProjectCatalog(
        second,
        new MemoryTranscriptObjectStore(),
      );
      const found = await secondCatalog.listProjects(actor);
      expect(found.some((item) => item.id === project.id)).toBe(true);

      // Independent pools prove that the project lock serializes writes without
      // rejecting edits to distinct items from the same starting set version.
      const admin = {
        userId: randomUUID(),
        externalSubject: "vera50-synthetic-keyword-admin",
      };
      await secondCatalog.registerUser(admin, "Keyword Admin");
      await inviteAndAcceptFixtureMember(
        catalog,
        actor,
        project.id,
        admin.userId,
        "administrator",
      );
      const alpha = await catalog.createProjectKeyword(actor, project.id, {
        label: "Alpha",
        idempotencyKey: "alpha",
      });
      const beta = await secondCatalog.createProjectKeyword(admin, project.id, {
        label: "Beta",
        idempotencyKey: "beta",
      });
      const update = {
        description: "Revised",
        expectedKeywordVersion: 1,
        expectedKeywordSetVersion: 3,
        idempotencyKey: "edit",
      };
      const distinct = await Promise.all([
        catalog.updateProjectKeyword(
          actor,
          project.id,
          alpha.keyword.id,
          update,
        ),
        secondCatalog.updateProjectKeyword(
          admin,
          project.id,
          beta.keyword.id,
          update,
        ),
      ]);
      expect(distinct.map((result) => result.keywordSetVersion).sort()).toEqual(
        [4, 5],
      );
      const sameItem = await Promise.allSettled([
        catalog.updateProjectKeyword(actor, project.id, alpha.keyword.id, {
          ...update,
          description: "Left",
          expectedKeywordVersion: 2,
          idempotencyKey: "same-item",
        }),
        secondCatalog.updateProjectKeyword(
          admin,
          project.id,
          alpha.keyword.id,
          {
            ...update,
            description: "Right",
            expectedKeywordVersion: 2,
            idempotencyKey: "same-item",
          },
        ),
      ]);
      const winner = sameItem.find((result) => result.status === "fulfilled");
      const loser = sameItem.find((result) => result.status === "rejected");
      expect(winner?.value.keywordSetVersion).toBe(6);
      expect(loser?.reason).toMatchObject({
        code: "stale_change",
        current: winner?.value.keyword,
      });
      const ownership = await Promise.allSettled([
        catalog.updateProjectKeywordAlias(
          actor,
          project.id,
          alpha.keyword.id,
          alpha.keyword.aliases[0]!.id,
          {
            language: "en",
            phrase: "Common",
            expectedAliasVersion: 1,
            expectedKeywordSetVersion: 3,
            idempotencyKey: "ownership",
          },
        ),
        secondCatalog.updateProjectKeywordAlias(
          admin,
          project.id,
          beta.keyword.id,
          beta.keyword.aliases[0]!.id,
          {
            language: "fr",
            phrase: "Common",
            expectedAliasVersion: 1,
            expectedKeywordSetVersion: 3,
            idempotencyKey: "ownership",
          },
        ),
      ]);
      const aliasWinner = ownership.find(
        (result) => result.status === "fulfilled",
      );
      const aliasLoser = ownership.find(
        (result) => result.status === "rejected",
      );
      expect(aliasWinner?.value.keywordSetVersion).toBe(7);
      expect(aliasLoser?.reason).toMatchObject({
        code: "phrase_owned",
        current: { keywordId: aliasWinner?.value.keyword.id },
      });

      // Exercise the defensive database trigger directly in separate sessions,
      // independent of the catalog's precheck and same-language UNIQUE.
      const insert = (
        db: ConnectionAffineDatabase,
        keywordId: string,
        language: string,
      ) =>
        db.query(
          `INSERT INTO project_keyword_aliases (id, project_id, keyword_id, language, phrase, normalized_phrase, created_by, updated_by)
           VALUES ($1,$2,$3,$4,'Direct phrase','direct phrase',$5,$5)`,
          [randomUUID(), project.id, keywordId, language, actor.userId],
        );
      const direct = await Promise.allSettled([
        insert(first, alpha.keyword.id, "en"),
        insert(second, beta.keyword.id, "fr"),
      ]);
      expect(
        direct.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        direct.find((result) => result.status === "rejected")?.reason,
      ).toMatchObject({
        code: "23505",
        constraint: "project_keyword_aliases_single_owner",
      });
      expect(
        (await catalog.listProjectKeywords(actor, project.id))
          .keywordSetVersion,
      ).toBe(7);

      const webSource = (url: string) => ({
        kind: "web_page" as const,
        bibliography: { url: { value: url, state: "automatic" as const } },
        details: {},
      });
      const articleUrl = "https://example.org/concurrent?edition=1";
      const [article, concurrent] = await Promise.all([
        catalog.library.createSource(actor, project.id, {
          ...webSource(articleUrl + "&utm_source=first"),
          idempotencyKey: "first capture",
        }),
        secondCatalog.library.createSource(actor, project.id.toUpperCase(), {
          ...webSource(articleUrl + "&utm_source=second"),
          idempotencyKey: "second capture",
        }),
      ]);
      expect(concurrent.id).toBe(article.id);

      const corrected = "https://example.org/concurrent?edition=2";
      const [edit, capture] = await Promise.allSettled([
        catalog.library.updateSource(actor, project.id, article.id, {
          expectedVersion: article.version,
          bibliography: webSource(corrected).bibliography,
        }),
        secondCatalog.library.createSource(
          actor,
          project.id,
          webSource(corrected),
        ),
      ]);
      expect(capture.status).toBe("fulfilled");
      if (capture.status === "fulfilled") {
        if (edit.status === "fulfilled")
          expect(capture.value.id).toBe(article.id);
        else {
          expect(edit.reason).toMatchObject({ statusCode: 409 });
          expect(capture.value.id).not.toBe(article.id);
        }
      }
      const sources = await catalog.library.listSources(actor, project.id, {
        limit: 50,
        offset: 0,
      });
      expect(
        sources.filter(
          (source) => source.bibliography.url?.value === corrected,
        ),
      ).toHaveLength(1);

      // Two independently leased writers; rollback cannot leave partial state.
      const marker = randomUUID();
      await expect(
        first.withTransaction(async () => {
          await first.query("UPDATE projects SET name = $1 WHERE id = $2", [
            marker,
            project.id,
          ]);
          throw new Error("rollback fixture");
        }),
      ).rejects.toThrow("rollback fixture");
      const afterRollback = await second.query<{ name: string }>(
        "SELECT name FROM projects WHERE id=$1",
        [project.id],
      );
      expect(afterRollback.rows[0]?.name).toBe("Durable PG fixture");
      const stale = await second.query(
        "UPDATE projects SET version=version+1 WHERE id=$1 AND version=$2 RETURNING id",
        [project.id, 999],
      );
      expect(stale.rows).toEqual([]);
      const won = await first.query(
        "UPDATE projects SET version=version+1 WHERE id=$1 AND version=$2 RETURNING id",
        [project.id, 1],
      );
      expect(won.rows).toHaveLength(1);
      const retry = await second.query(
        "UPDATE projects SET version=version+1 WHERE id=$1 AND version=$2 RETURNING id",
        [project.id, 1],
      );
      expect(retry.rows).toHaveLength(0);

      // A held row lock must force SKIP LOCKED to return no rows on the second pool.
      let indicateLocked!: () => void;
      const waitForLock = new Promise<void>((resolve) => {
        indicateLocked = resolve;
      });
      const heldTransaction = first.withTransaction(async () => {
        await first.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [
          project.id,
        ]);
        indicateLocked();
        await new Promise((release) => setTimeout(release, 350));
      });
      await waitForLock;
      const skipped = await second.withTransaction(() =>
        second.query(
          "SELECT id FROM projects WHERE id=$1 FOR UPDATE SKIP LOCKED",
          [project.id],
        ),
      );
      expect(skipped.rows).toEqual([]);
      await heldTransaction;
      const committed = await second.query<{ version: number }>(
        "SELECT version FROM projects WHERE id=$1",
        [project.id],
      );
      expect(committed.rows[0]?.version).toBe(2);

      // A later-completing obsolete scan must not replace the active scan's
      // counts or its source filter membership on real PostgreSQL.
      const scanProject = await catalog.createProject(actor, {
        name: "Scan selection fixture",
      });
      const keyword = await catalog.createProjectKeyword(
        actor,
        scanProject.id,
        {
          label: "Climate",
          idempotencyKey: "scan-selection-keyword",
        },
      );
      const video = await catalog.addVideo(
        actor,
        scanProject.id,
        {
          youtubeVideoId: "LateScan001",
          canonicalUrl: "https://www.youtube.com/watch?v=LateScan001",
          title: "Synthetic scan",
          durationMs: 60000,
          sourceLanguage: "en",
        },
        { automaticLocalProcessing: false },
      );
      const transcript = randomUUID();
      await first.query(
        `INSERT INTO transcript_versions
         (id,project_id,video_id,lineage_id,version,schema_version,source_language,target_language,
          timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,finalized_at)
         VALUES ($1,$2,$3,$4,1,1,'en','en','word','fixtures/test.json','fixture-version',$5,now())`,
        [transcript, scanProject.id, video.id, randomUUID(), "a".repeat(64)],
      );
      await first.query(
        "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
        [transcript, scanProject.id, video.id],
      );
      for (const [version, count, completedAt] of [
        [1, 1, "2026-01-03T00:00:00Z"],
        [2, 0, "2026-01-02T00:00:00Z"],
      ] as const) {
        await first.query(
          `INSERT INTO project_keyword_scans
           (id,project_id,video_id,transcript_version_id,keyword_set_version,scanner_schema_version,
            state,attempt,approved_keyword_count,artifact_object_key,artifact_object_version_id,
            artifact_sha256,artifact_size_bytes,artifact_schema_version,occurrence_count,
            matched_keyword_count,duration_ms,terminal_actor_id,completed_at,keyword_counts)
           VALUES ($1,$2,$3,$4,$5,1,'completed',1,1,'fixtures/scan.json','fixture-version',
             $6,1,1,$7,$8,60000,$9,$10,$11)`,
          [
            randomUUID(),
            scanProject.id,
            video.id,
            transcript,
            version,
            "b".repeat(64),
            count,
            count ? 1 : 0,
            actor.userId,
            completedAt,
            JSON.stringify([
              { keywordId: keyword.keyword.id, occurrenceCount: count },
            ]),
          ],
        );
      }
      const selectedCounts = await catalog.listProjectKeywords(
        actor,
        scanProject.id,
      );
      expect(selectedCounts.keywords).toMatchObject([
        { id: keyword.keyword.id, matchCount: 0, sourceCount: 0 },
      ]);
      expect(selectedCounts.counts).toMatchObject({
        updating: false,
        notCurrentSourceCount: 0,
      });
      expect(
        await catalog.library.listSources(actor, scanProject.id, {
          keywordId: keyword.keyword.id,
          limit: 50,
          offset: 0,
        }),
      ).toEqual([]);
      await first.query(
        "UPDATE projects SET keyword_set_version=3 WHERE id=$1",
        [scanProject.id],
      );
      await first.query(
        `INSERT INTO project_keyword_scans
        (id, project_id, video_id, transcript_version_id, keyword_set_version, scanner_schema_version, approved_keyword_count)
        VALUES ($1,$2,$3,$4,3,1,1)`,
        [randomUUID(), scanProject.id, video.id, transcript],
      );
      const pendingCounts = await catalog.listProjectKeywords(
        actor,
        scanProject.id,
      );
      expect(pendingCounts.keywords).toMatchObject([
        { id: keyword.keyword.id, matchCount: 1, sourceCount: 1 },
      ]);
      expect(pendingCounts.counts).toMatchObject({
        updating: true,
        pendingSourceCount: 1,
      });
      expect(
        await catalog.library.listSources(actor, scanProject.id, {
          keywordId: keyword.keyword.id,
          limit: 50,
          offset: 0,
        }),
      ).toHaveLength(1);

      // Moving to another transcript keeps the fallback until that transcript
      // has its own completed scan. That scan then wins, although the obsolete
      // one still carries the later completion time.
      const replacement = randomUUID();
      await first.query(
        `INSERT INTO transcript_versions
         (id,project_id,video_id,lineage_id,version,schema_version,source_language,target_language,
          timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,finalized_at)
         VALUES ($1,$2,$3,$4,1,1,'en','en','word','fixtures/next.json','fixture-version',$5,now())`,
        [replacement, scanProject.id, video.id, randomUUID(), "c".repeat(64)],
      );
      await first.query(
        "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
        [replacement, scanProject.id, video.id],
      );
      const replacedCounts = await catalog.listProjectKeywords(
        actor,
        scanProject.id,
      );
      expect(replacedCounts.keywords).toMatchObject([
        { id: keyword.keyword.id, matchCount: 1, sourceCount: 1 },
      ]);
      expect(replacedCounts.counts).toMatchObject({ notCurrentSourceCount: 1 });
      const completeReplacementScan = async (
        scannerSchemaVersion: number,
        count: number,
        completedAt: string,
      ) => {
        const id = randomUUID();
        await first.query(
          `INSERT INTO project_keyword_scans
           (id,project_id,video_id,transcript_version_id,keyword_set_version,scanner_schema_version,
            state,attempt,approved_keyword_count,artifact_object_key,artifact_object_version_id,
            artifact_sha256,artifact_size_bytes,artifact_schema_version,occurrence_count,
            matched_keyword_count,duration_ms,terminal_actor_id,completed_at,keyword_counts)
           VALUES ($1,$2,$3,$4,3,$5,'completed',1,1,'fixtures/scan.json','fixture-version',
             $6,1,$5,$7,1,60000,$8,$9,$10)`,
          [
            id,
            scanProject.id,
            video.id,
            replacement,
            scannerSchemaVersion,
            "b".repeat(64),
            count,
            actor.userId,
            completedAt,
            JSON.stringify([
              { keywordId: keyword.keyword.id, occurrenceCount: count },
            ]),
          ],
        );
        return id;
      };
      const currentScan = await completeReplacementScan(
        1,
        5,
        "2026-01-02T12:00:00Z",
      );
      // Another scanner's result, finishing last of all, is not current either.
      const otherScannerScan = await completeReplacementScan(
        2,
        9,
        "2026-01-04T00:00:00Z",
      );
      const currentCounts = await catalog.listProjectKeywords(
        actor,
        scanProject.id,
      );
      expect(currentCounts.keywords).toMatchObject([
        { id: keyword.keyword.id, matchCount: 5, sourceCount: 1 },
      ]);
      expect(currentCounts.counts).toMatchObject({
        updating: false,
        notCurrentSourceCount: 0,
      });
      for (const [scannerSchemaVersion, scanId] of [
        [1, currentScan],
        [2, otherScannerScan],
      ] as const)
        expect(
          (
            await first.query<{ scan_id: string }>(
              "SELECT scan_id FROM project_keyword_selected_scans($1, $2)",
              [scanProject.id, scannerSchemaVersion],
            )
          ).rows,
        ).toEqual([{ scan_id: scanId }]);
      // Selection only reads: every scan is still on record.
      expect(
        (
          await first.query(
            "SELECT id FROM project_keyword_scans WHERE project_id=$1",
            [scanProject.id],
          )
        ).rows,
      ).toHaveLength(5);

      // The new full details command must serialize on real independent
      // connections, not merely on the in-memory test database.
      const detailsProject = await catalog.createProject(actor, {
        name: "Atomic details PG fixture",
      });
      const details = await catalog.createProjectKeyword(
        actor,
        detailsProject.id,
        {
          label: "Coast",
          aliases: [{ language: "es", phrase: "Costa" }],
          idempotencyKey: "details-pg-create",
        },
      );
      const command = {
        label: "Shore",
        description: "Revised on one connection",
        expectedKeywordVersion: details.keyword.version,
        aliases: [
          ...details.keyword.aliases.map(
            ({ id, version, language, phrase, enabled }) => ({
              id,
              expectedAliasVersion: version,
              language,
              phrase,
              enabled: language === "es" ? false : enabled,
            }),
          ),
          { language: "fr", phrase: "Rivage", enabled: true },
        ],
        idempotencyKey: "details-pg-save",
      };
      const saveDetails = (client: SharedProjectCatalog) =>
        client.updateProjectKeywordDetails(
          actor,
          detailsProject.id,
          details.keyword.id,
          command,
        );
      const [savedLeft, savedRight] = await Promise.all([
        saveDetails(catalog),
        saveDetails(secondCatalog),
      ]);
      expect(savedLeft).toEqual(savedRight);
      expect(savedLeft.keywordSetVersion).toBe(details.keywordSetVersion + 1);
      expect(savedLeft.keyword.version).toBe(details.keyword.version + 1);
      expect(savedLeft.keyword.aliases).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            language: "mul",
            phrase: "Shore",
            enabled: true,
          }),
          expect.objectContaining({
            language: "es",
            phrase: "Costa",
            enabled: false,
          }),
          expect.objectContaining({
            language: "fr",
            phrase: "Rivage",
            enabled: true,
          }),
        ]),
      );
      await expect(
        secondCatalog.updateProjectKeywordDetails(
          actor,
          detailsProject.id,
          details.keyword.id,
          {
            ...command,
            description: "Stale writer",
            idempotencyKey: "details-pg-stale",
          },
        ),
      ).rejects.toMatchObject({ code: "stale_change" });
      const persisted = await secondCatalog.listProjectKeywords(
        actor,
        detailsProject.id,
      );
      expect(persisted.keywordSetVersion).toBe(savedLeft.keywordSetVersion);
      expect(persisted.keywords).toEqual([savedLeft.keyword]);
    });
  },
);
