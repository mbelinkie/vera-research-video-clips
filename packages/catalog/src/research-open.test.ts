import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { asCloudDatabase } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
  normalizeTranscriptFixture,
} from "@research-video/transcript";
import cue from "../../../tests/fixtures/transcripts/english-cue.json" with { type: "json" };
import { SharedProjectCatalog } from "./index.ts";

it("records an open with shared project, user and membership locks before writing personal state", async () => {
  const db = asCloudDatabase(await createMigratedCloudTestDatabase());
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const actor = { userId: randomUUID(), externalSubject: "fixture:reader" };
    await catalog.registerUser(actor, "Reader");
    const { id } = await catalog.createProject(actor, { name: "Research" });
    const { admissionEpoch } = await catalog.getOwnMembership(actor, id);
    const open = (epoch = admissionEpoch) =>
      catalog.recordOwnResearchOpened(actor, id, {
        mode: "research",
        admissionEpoch: epoch,
      });
    const queries = vi.spyOn(db, "query");
    await open();
    const statements = queries.mock.calls.map(([sql]) => sql);
    const write = statements.findIndex((sql) =>
      sql.includes("INSERT INTO project_member_shell_state"),
    );
    expect(write).toBeGreaterThan(0);
    expect
      .soft(
        statements
          .slice(0, write)
          .filter((sql) => /FOR (?:NO KEY )?(?:UPDATE|SHARE)/u.test(sql)),
      )
      .toEqual([
        expect.stringMatching(/FROM projects .*FOR SHARE/su),
        expect.stringMatching(/FROM users .*FOR SHARE/su),
        expect.stringMatching(/FROM project_members .*FOR SHARE/su),
      ]);
    // Reaching the active-publication check is enough to observe the
    // hosted writer's lock order. No publication exists in this project.
    const youtubeVideoId = "M7lc1UVf-VE";
    const english = normalizeTranscriptFixture({
      ...cue,
      track: { ...cue.track, kind: "english", videoId: youtubeVideoId },
    });
    const boundary = { segmentId: english.segments[0]!.id };
    const selection = deriveTranscriptSelection({
      transcript: english,
      anchor: boundary,
      focus: boundary,
    });
    queries.mockClear();
    await expect(
      catalog.createHostedClipCandidate(actor, id, {
        transcriptVersionId: randomUUID(),
        clip: {
          idempotencyKey: randomUUID(),
          notes: "",
          tags: [],
          selection,
          video: {
            youtubeVideoId,
            title: "Fixture",
            canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
          },
          languageEvidence: buildClipLanguageEvidence({
            original: english,
            english,
            startMs: selection.transcriptStartMs,
            endMs: selection.transcriptEndMs,
          }),
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const locks = queries.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /FOR (?:NO KEY |KEY )?(?:UPDATE|SHARE)/u.test(sql));
    expect(locks.slice(0, 3)).toEqual([
      expect.stringMatching(/FROM projects .*FOR KEY SHARE/su),
      expect.stringMatching(/FROM users .*FOR NO KEY UPDATE/su),
      expect.stringMatching(/FROM project_members .*FOR SHARE OF m/su),
    ]);
    await expect(open(admissionEpoch + 1)).rejects.toMatchObject({
      statusCode: 403,
    });
    await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
      actor.userId,
    ]);
    await expect(open()).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    await db.close();
  }
});
