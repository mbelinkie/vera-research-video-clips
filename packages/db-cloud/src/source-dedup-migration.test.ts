import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import {
  asCloudDatabase,
  createPostgresCloudDatabase,
  type CloudDatabase,
  canonicalWebLink,
  inventorySourceIdentityIssues,
  runCloudMigrations,
} from "./index.ts";

const version = "0083_project_canonical_source_identity";

// Default to embedded fixtures. The opt-in native run executes these exact
// forward and abort assertions against separately owned, empty databases.
async function fixtureDatabase(
  suffix: "forward" | "abort",
): Promise<CloudDatabase> {
  const raw = process.env.VERA275_TEST_PG_MIGRATION_BASE;
  if (!raw) return asCloudDatabase(new PGlite());
  if (process.env.VERA275_TEST_PG_ALLOW_SCHEMA_CREATE !== "1")
    throw Error("Explicit disposable database authorization is required");
  const url = new URL(raw);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !/^\/vera275_test_[a-zA-Z0-9_]+$/u.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw Error("A disposable loopback vera275_test_ database is required");
  url.pathname += "_" + suffix;
  const db = createPostgresCloudDatabase({ connectionString: url.href });
  try {
    const {
      rows: [current],
    } = await db.query(
      "SELECT current_database() AS name, inet_server_addr()::text AS address",
    );
    if (
      current?.name !== url.pathname.slice(1) ||
      !["127.0.0.1/32", "::1/128", "127.0.0.1", "::1"].includes(
        String(current?.address),
      )
    )
      throw Error("Wrong database");
    const { rows } = await db.query(
      "SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' UNION ALL SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' UNION ALL SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'",
    );
    if (rows.length) throw Error("An empty database is required");
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function beforeIdentity(db: CloudDatabase) {
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "vera275-migrations-"));
  try {
    for (const name of await readdir(migrations)) {
      if (/^\d+_.+\.sql$/u.test(name) && name < "0083_")
        await copyFile(join(migrations, name), join(dir, name));
    }
    await runCloudMigrations(db, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const userId = randomUUID();
  await db.query(
    "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES($1,'fixture:275','Fixture','fixture275','fixture275')",
    [userId],
  );
  const project = async () => {
    const id = randomUUID();
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'Synthetic project',$2)",
      [id, userId],
    );
    return id;
  };
  return { userId, projectId: await project(), otherId: await project() };
}

const citation = (url: string | null) =>
  JSON.stringify({
    title: { value: "Original citation", state: "confirmed" },
    ...(url === null ? {} : { url: { value: url, state: "confirmed" } }),
  });
async function legacyPage(
  db: CloudDatabase,
  projectId: string,
  url: string | null,
) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO library_sources(project_id,id,kind,bibliography) VALUES($1,$2,'web_page',$3)",
    [projectId, id, citation(url)],
  );
  return id;
}
async function boundPage(db: CloudDatabase, projectId: string, url: string) {
  const key = canonicalWebLink(url);
  return db.query(
    "INSERT INTO library_sources(project_id,id,kind,bibliography,web_url_raw,web_url_canonical,web_url_sha256) VALUES($1,$2,'web_page',$3,$4,$5,$6)",
    [
      projectId,
      randomUUID(),
      citation(url),
      key.raw,
      key.canonical,
      key.digest,
    ],
  );
}
const mediaId = "M7lc1UVf-VE";
const canonicalUrl = "https://www.youtube.com/watch?v=" + mediaId;
const identity = JSON.stringify({
  schemaVersion: 1,
  provider: "youtube",
  providerMediaId: mediaId,
  canonicalUrl,
});
async function reserveVideo(db: CloudDatabase) {
  return (
    await db.query<{ id: string }>(
      "SELECT library_youtube_id($1,$2,$3) AS id",
      [randomUUID(), mediaId, canonicalUrl],
    )
  ).rows[0]!.id;
}
async function linkVideo(db: CloudDatabase, projectId: string, id: string) {
  await db.query(
    "INSERT INTO project_videos(project_id,video_id) VALUES($1,$2)",
    [projectId, id],
  );
}
async function explicitVideo(db: CloudDatabase, projectId: string, id: string) {
  return db.query(
    "INSERT INTO library_sources(project_id,id,kind,source_identity) VALUES($1,$2,'youtube',$3)",
    [projectId, id, identity],
  );
}

it("backfills exact canonical keys without changing records and enforces project-scoped identity", async () => {
  const db = await fixtureDatabase("forward");
  try {
    const { projectId, otherId, userId } = await beforeIdentity(db);
    const url = "https://example.org/A?k=1&k=2#x";
    const raw = url.replace("#", "&utm_source=email#");
    const id = await legacyPage(db, projectId, raw);
    await db.query(
      "UPDATE library_sources SET hidden_at=now(),hidden_by=$3 WHERE project_id=$1 AND id=$2",
      [projectId, id, userId],
    );
    const other = await legacyPage(db, otherId, url);
    const longUrl = "https://example.org/" + "x".repeat(4000);
    const longId = await legacyPage(db, projectId, longUrl);
    const noUrl = await legacyPage(db, projectId, null);
    const videoId = await reserveVideo(db);
    await linkVideo(db, projectId, videoId);
    await explicitVideo(db, otherId, videoId);
    const snapshot = async () =>
      (
        await db.query(
          "SELECT id,project_id,kind,bibliography,details,source_identity,legacy_video_id,version,created_at,hidden_at,hidden_by,added_by FROM library_sources ORDER BY project_id,id",
        )
      ).rows;
    const before = await snapshot();
    expect(await inventorySourceIdentityIssues(asCloudDatabase(db))).toEqual(
      [],
    );
    expect(await runCloudMigrations(db)).toEqual([
      version,
      "0084_source_contributor_receipts",
      "0085_one_vera_project_roles",
      "0086_library_pdf_assets",
      "0087_library_page_pending_captures",
      "0088_shared_source_reason",
      "0089_library_member_seen",
      "0090_extension_capture_top_lookup",
      "0090_library_item_hide_id",
      "0091_membership_open_join_block",
      "0091_word_timing_jobs",
      "0092_authoring_membership_generation",
      "0092_people_profile_pending",
      "0093_authoring_membership_batch",
      "0094_authority_journal_permits",
      "0096_paid_service_requests",
      "0098_current_keyword_scan_projection",
      "0099_kept_original_transcripts",
      "0100_youtube_search_daily_budget",
      "0101_chrome_connection_admission",
      "0102_worker_lease_progress",
      "0104_library_saved_pages",
      "0105_library_saved_page_quotes",
      "0106_pdf_page_representations",
      "0107_project_rename_event",
      "0108_project_state",
      "0109_project_provider_authority",
      "0110_browser_session_revocations",
      "0112_project_release",
      "0113_library_import",
      "0114_batch_submission_receipts",
      "0115_paid_translation_calls",
      "0116_library_audio_transcript_jobs",
      "0117_project_shell_state",
      "0118_discord_account_identities",
      "0118_project_rights_basis",
      "0119_role_change_member_version",
      "0119_translation_estimate_acceptance",
      "0121_project_creation_permission",
      "0122_pdf_preparation",
      "0123_pdf_typed_quote",
      "0124_export_target_worker",
      "0125_capture_topics",
      "0126_source_keyword_text_hits",
      "0127_account_registration_requests",
      "0128_youtube_comments",
      "0129_provider_reservation_pricing",
      "0130_registration_mail_attempts",
      "0131_registration_approval_revision",
      "0135_library_import_attribution",
      "0136_extension_page_notes",
      "0137_clip_footage_confirmations",
    ]);
    expect(await snapshot()).toEqual(before);
    expect(await runCloudMigrations(db)).toEqual([]);
    for (const [rowId, original] of [
      [id, raw],
      [other, url],
      [longId, longUrl],
    ] as const) {
      const key = canonicalWebLink(original);
      expect(
        (
          await db.query(
            "SELECT web_url_raw,web_url_canonical,web_url_sha256 FROM library_sources WHERE id=$1",
            [rowId],
          )
        ).rows,
      ).toEqual([
        {
          web_url_raw: original,
          web_url_canonical: key.canonical,
          web_url_sha256: key.digest,
        },
      ]);
    }
    expect(
      (
        await db.query(
          "SELECT web_url_raw,web_url_canonical,web_url_sha256 FROM library_sources WHERE id=$1",
          [noUrl],
        )
      ).rows,
    ).toEqual([
      { web_url_raw: null, web_url_canonical: null, web_url_sha256: null },
    ]);
    // Hidden rows count, and direct writes cannot bypass the identity check.
    await expect(boundPage(db, projectId, url)).rejects.toMatchObject({
      code: "23505",
    });
    await expect(boundPage(db, projectId, longUrl)).rejects.toMatchObject({
      code: "23505",
    });
    await expect(
      legacyPage(db, projectId, "https://example.org/missing-key"),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.query(
        "UPDATE library_sources SET bibliography=$3 WHERE project_id=$1 AND id=$2",
        [projectId, id, citation("https://example.org/changed")],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.query(
        "UPDATE library_sources SET web_url_sha256=repeat('0',64) WHERE project_id=$1 AND id=$2",
        [projectId, id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    // A legacy linked row has no explicit identity, so the old expression
    // index alone did not reject an explicit row for the same video/different UUID.
    await expect(
      explicitVideo(db, projectId, randomUUID()),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query(
        "INSERT INTO library_sources(project_id,id,kind,source_identity) VALUES($1,$2,'offline',$3)",
        [projectId, randomUUID(), identity],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    // The valid direct row in the other project may acquire the real link.
    await linkVideo(db, otherId, videoId);
    expect(
      (
        await db.query(
          "SELECT id,legacy_video_id FROM library_sources WHERE project_id=$1 AND kind='youtube'",
          [otherId],
        )
      ).rows,
    ).toEqual([{ id: videoId, legacy_video_id: videoId }]);
    expect(await inventorySourceIdentityIssues(asCloudDatabase(db))).toEqual(
      [],
    );
  } finally {
    await db.close();
  }
}, 60_000);

it("reports historical duplicates and invalid URLs read-only, and refuses the migration atomically", async () => {
  const db = await fixtureDatabase("abort");
  try {
    const { projectId, otherId } = await beforeIdentity(db);
    const url = "https://example.org/private-path?edition=2";
    const first = await legacyPage(db, projectId, url);
    const second = await legacyPage(db, projectId, url + "&utm_campaign=x");
    const malformed = await legacyPage(db, projectId, "not a url");
    await legacyPage(db, otherId, url);
    const registryId = await reserveVideo(db);
    await linkVideo(db, projectId, registryId);
    // Prove the mixed-representation hole on the actual historical schema.
    const duplicateVideo = randomUUID();
    await explicitVideo(db, projectId, duplicateVideo);
    const wrongKind = randomUUID();
    await db.query(
      "INSERT INTO library_sources(project_id,id,kind,source_identity) VALUES($1,$2,'offline',$3)",
      [otherId, wrongKind, identity],
    );
    const snapshot = async () =>
      (
        await db.query(
          "SELECT to_jsonb(s)::text AS row FROM library_sources s ORDER BY project_id,id",
        )
      ).rows;
    const before = await snapshot();
    const database = asCloudDatabase(db);
    const inventory = await database.transaction(
      () => inventorySourceIdentityIssues(database),
      { readOnly: true, repeatableRead: true },
    );
    expect(inventory).toEqual(
      expect.arrayContaining([
        {
          projectId,
          kind: "web_page",
          sourceIds: [first, second].sort(),
          reason: "duplicate",
          digest: canonicalWebLink(url).digest,
        },
        {
          projectId,
          kind: "web_page",
          sourceIds: [malformed],
          reason: "invalid_web_url",
        },
        {
          projectId,
          kind: "youtube",
          sourceIds: [duplicateVideo],
          reason: "invalid_video_binding",
        },
        {
          projectId: otherId,
          kind: "youtube",
          sourceIds: [wrongKind],
          reason: "invalid_video_binding",
        },
        expect.objectContaining({
          projectId,
          kind: "youtube",
          sourceIds: [registryId, duplicateVideo].sort(),
          reason: "duplicate",
        }),
      ]),
    );
    expect(inventory).toHaveLength(5);
    expect(JSON.stringify(inventory)).not.toContain(url);
    expect(await snapshot()).toEqual(before);
    await expect(runCloudMigrations(db)).rejects.toThrow(
      "Source identity migration refused",
    );
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await db.query(
          "SELECT version FROM schema_migrations WHERE version=$1",
          [version],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await db.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='library_sources' AND column_name='web_url_sha256'",
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await db.close();
  }
}, 60_000);
