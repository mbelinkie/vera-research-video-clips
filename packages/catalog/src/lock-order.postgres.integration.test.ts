import { createHash, randomUUID } from "node:crypto";
import {
  type TranscriptManifest,
  TranscriptionJobPayloadSchema,
} from "@research-video/contracts";
import {
  deriveTranscriptSelection,
  buildClipLanguageEvidence,
  normalizeGeneratedTranscript,
} from "@research-video/transcript";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  hasPostgres,
  startDisposablePostgres,
  type DisposablePostgres,
} from "../../../scripts/pilot-host/disposable-postgres.ts";

import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";

const pgUrl = process.env.VERA1214_TEST_PG_URL;

describe.skipIf(!hasPostgres && !pgUrl)(
  "catalog lock order on PostgreSQL",
  () => {
    let server: DisposablePostgres;
    let left: CloudDatabase, right: CloudDatabase;
    let catalog: SharedProjectCatalog, other: SharedProjectCatalog;
    const store = new MemoryTranscriptObjectStore();
    const connect = () =>
      asCloudDatabase(
        new ConnectionAffineDatabase(
          new Pool({
            connectionString: pgUrl ?? server.url("operator", "postgres"),
            max: 1,
            connectionTimeoutMillis: 5000,
            statement_timeout: 15000,
            lock_timeout: 10000,
          }),
        ),
      );
    let owner: { userId: string; externalSubject: string };
    const video = {
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: "Fixture video",
      sourceLanguage: "en",
    };

    beforeAll(async () => {
      if (pgUrl) {
        const url = new URL(pgUrl);
        if (
          !["postgres:", "postgresql:"].includes(url.protocol) ||
          url.hostname !== "127.0.0.1" ||
          !/^\/vera1214_test_\w+$/.test(url.pathname) ||
          url.search ||
          url.hash
        )
          throw new Error(
            "A disposable loopback vera1214_test_ database is required",
          );
      } else server = await startDisposablePostgres();
      left = connect();
      right = connect();
      catalog = new SharedProjectCatalog(left, store);
      other = new SharedProjectCatalog(right, store);
      const tables = await left.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      if (tables.rows.length)
        throw new Error("A new empty test database is required");
      await runCloudMigrations(left);
    }, 30000);
    beforeEach(async () => {
      // Workers claim across all their projects. A failed race must not
      // leave a queued job that the next test's worker can pick up.
      owner = {
        userId: randomUUID(),
        externalSubject: "fixture:" + randomUUID(),
      };
      await catalog.registerUser(owner, "Fixture owner");
    });
    afterAll(async () => {
      try {
        await Promise.all([left?.close(), right?.close()]);
      } finally {
        server?.stop();
      }
    });

    // Pause the first operation with a real row lock held. Resume only once
    // PostgreSQL confirms the other connection is waiting on this transaction.
    async function race<A, B>(
      afterLock: RegExp,
      first: (db: SharedProjectCatalog) => Promise<A>,
      second: () => Promise<B>,
    ) {
      const pid = (await right.query("SELECT pg_backend_pid() AS pid")).rows[0]!
        .pid;
      let pending: Promise<[PromiseSettledResult<B>]> | undefined;
      const observed: CloudDatabase = {
        ...left,
        query: async <Row extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => {
          const result = await left.query<Row>(sql, params);
          if (!pending && afterLock.test(sql)) {
            // Either side can be the deadlock victim. Collect both outcomes.
            pending = Promise.allSettled([second()]);
            await expect
              .poll(
                async () =>
                  (
                    await left.query(
                      "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                      [pid],
                    )
                  ).rows[0]!.blocked,
                { timeout: 5000, interval: 10 },
              )
              .toBe(true);
          }
          return result;
        },
      };
      const [one] = await Promise.allSettled([
        first(new SharedProjectCatalog(observed, store)),
      ]);
      const two = (await pending)?.[0];
      if (one.status === "rejected") throw one.reason;
      if (!two) throw new Error("Did not observe the expected lock");
      if (two.status === "rejected") throw two.reason;
      return [one.value, two.value] as const;
    }

    async function queuedBatch(sourceLanguage = "en") {
      const project = await catalog.createProject(owner, {
        name: randomUUID(),
      });
      const submit = (db: SharedProjectCatalog, actor = owner) =>
        db.createTranscriptionBatch(actor, {
          projectId: project.id,
          name: "Fixture batch",
          options: {
            targetLanguage: "en",
            transcriptionProfile: "default",
            sourcePolicy: "prefer-existing",
            executionLocation: "local",
            priority: "normal",
          },
          items: [
            {
              ...video,
              sourceLanguage,
              durationMs: 60000,
              inputIndex: 0,
              input: video.canonicalUrl,
              status: "ready",
              processingNeed: "transcription",
            },
          ],
        });
      const { batch, items } = await submit(catalog);
      return { projectId: project.id, batch, item: items[0]!, submit };
    }

    async function claimedBatch() {
      const { projectId, batch } = await queuedBatch();
      const claim = await catalog.claimTranscriptionJob(owner, "local", 120);
      const { items } = await catalog.getTranscriptionBatch(
        owner,
        projectId,
        batch.id,
      );
      const item = items[0]!;
      expect(claim!.job.id).toBe(item.jobId);
      return {
        languageDecision: TranscriptionJobPayloadSchema.parse(
          claim!.job.payload,
        ).languageDecision,
        projectId,
        batch,
        item,
        jobId: claim!.job.id,
        attempt: claim!.lease.attempt,
      };
    }

    it("cancels a running item while its worker heartbeats", async () => {
      const { projectId, batch, item, jobId, attempt } = await claimedBatch();
      const [cancel, heartbeat] = await race(
        /FOR UPDATE OF bi\b/,
        (db) =>
          db.cancelTranscriptionBatchItem(owner, projectId, batch.id, item.id, {
            expectedVersion: item.version,
            idempotencyKey: randomUUID(),
          }),
        () =>
          other.heartbeatTranscriptionJob(
            owner,
            jobId,
            attempt,
            120,
            "transcribing",
          ),
      );
      expect(cancel).toMatchObject({
        outcome: "canceling",
        jobCancellationRequested: true,
      });
      expect(heartbeat.status).toBe("cancellation_requested");
      const updated = await catalog.getTranscriptionBatch(
        owner,
        projectId,
        batch.id,
      );
      expect(updated.items[0]!.state).toBe("canceled");
    });

    it.each(["cancel_all", "cancel_unstarted"] as const)(
      "cancels a queued item during %s",
      async (action) => {
        const { projectId, batch, item } = await queuedBatch();
        const [bulk, single] = await race(
          /UPDATE transcription_batch_items\s+SET state =/,
          (db) =>
            db.controlTranscriptionBatch(owner, projectId, batch.id, {
              action,
              expectedVersion: batch.version,
            }),
          () =>
            other.cancelTranscriptionBatchItem(
              owner,
              projectId,
              batch.id,
              item.id,
              {
                expectedVersion: item.version,
                idempotencyKey: randomUUID(),
              },
            ),
        );
        expect(bulk.items[0]!.state).toBe("canceled");
        expect(single.outcome).toBe("already_canceled");
      },
    );

    it("records a single cancellation while Cancel All waits", async () => {
      const { projectId, batch, item } = await queuedBatch();
      const [single, bulk] = await race(
        /FOR UPDATE OF bi\b/,
        (db) =>
          db.cancelTranscriptionBatchItem(owner, projectId, batch.id, item.id, {
            expectedVersion: item.version,
            idempotencyKey: randomUUID(),
          }),
        () =>
          other.controlTranscriptionBatch(owner, projectId, batch.id, {
            action: "cancel_all",
            expectedVersion: batch.version,
          }),
      );
      expect(single.outcome).toBe("canceled");
      expect(bulk.items[0]!.state).toBe("canceled");
    });

    it("rejects a stale cancellation while retrying a failed item", async () => {
      const { projectId, batch, jobId, attempt } = await claimedBatch();
      await catalog.failTranscriptionJob(owner, jobId, {
        attempt,
        code: "temporary_caption_failure",
        message: "Temporary failure.",
        retryable: true,
      });
      const { items } = await catalog.getTranscriptionBatch(
        owner,
        projectId,
        batch.id,
      );
      const item = items[0]!;
      expect(item.state).toBe("failed");
      const [retry] = await race(
        /FOR UPDATE OF bi\b/,
        (db) =>
          db.retryTranscriptionBatchItem(owner, projectId, batch.id, item.id, {
            expectedVersion: item.version,
            idempotencyKey: randomUUID(),
          }),
        async () => {
          await expect(
            other.cancelTranscriptionBatchItem(
              owner,
              projectId,
              batch.id,
              item.id,
              {
                expectedVersion: item.version,
                idempotencyKey: randomUUID(),
              },
            ),
          ).rejects.toMatchObject({ statusCode: 409 });
        },
      );
      expect(retry.outcome).toBe("queued");
      await catalog.cancelTranscriptionBatchItem(
        owner,
        projectId,
        batch.id,
        item.id,
        {
          expectedVersion: retry.item.version,
          idempotencyKey: randomUUID(),
        },
      );
    });

    async function stageTranscript(
      fixture: Awaited<ReturnType<typeof claimedBatch>>,
    ) {
      const { jobId, attempt, projectId, item, languageDecision } = fixture;
      const lineageId = randomUUID();
      const grant = await catalog.createClaimedTranscriptUpload(
        owner,
        jobId,
        attempt,
        {
          lineageId,
          version: 1,
          artifactTypes: ["english-normalized"],
        },
      );
      const transcript = await normalizeGeneratedTranscript({
        videoId: video.youtubeVideoId,
        language: "en",
        provider: "fixture",
        model: "fixture",
        segments: [{ text: "Fixture", startMs: 0, endMs: 1000 }],
      });
      async function put(
        type: "manifest" | "english-normalized",
        value: unknown,
      ) {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        const stored = await store.put({
          key: grant.targets.find((target) => target.type === type)!.objectKey,
          bytes,
          contentType: "application/json",
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        return {
          objectKey: stored.key,
          objectVersionId: stored.versionId,
          byteSize: bytes.byteLength,
          sha256: stored.sha256,
        };
      }
      const manifest: TranscriptManifest = {
        schemaVersion: 1,
        id: randomUUID(),
        projectId,
        catalogVideoId: item.catalogVideoId!,
        videoId: video.youtubeVideoId,
        lineageId,
        version: 1,
        sourceLanguage: "en",
        targetLanguage: "en",
        timingPrecision: "cue",
        provider: "fixture",
        normalizationSchemaVersion: 1,
        jobId,
        createdBy: owner.userId,
        createdAt: new Date().toISOString(),
        ...(languageDecision ? { languageDecision } : {}),
        artifacts: [
          {
            type: "english-normalized",
            ...(await put("english-normalized", transcript)),
          },
        ],
      };
      const request = {
        uploadId: grant.uploadId,
        idempotencyKey: randomUUID(),
        manifest: {
          type: "manifest" as const,
          ...(await put("manifest", manifest)),
        },
      };
      return {
        transcript,
        finalize: () =>
          other.finalizeTranscript(owner, request, { jobId, attempt }),
      };
    }

    it.each(["finalize", "language"])(
      "dismisses a video while its worker reports %s",
      async (action) => {
        const fixture = await claimedBatch();
        const { projectId, jobId, attempt, item } = fixture;
        const videoId = item.catalogVideoId!;
        const list = await catalog.listProjectVideoWorklist(owner, projectId, {
          view: "all",
          limit: 25,
        });
        const expectedProjectVideoVersion = list.items[0]!.projectVideoVersion;
        const worker =
          action === "finalize"
            ? (await stageTranscript(fixture)).finalize
            : () =>
                other.observeWorkerLanguageEvidence(owner, jobId, {
                  attempt,
                  evidence: {
                    id: randomUUID(),
                    projectId,
                    videoId,
                    jobId,
                    attempt,
                    source: "caption",
                    provider: "caption-discovery",
                    captionKind: "manual",
                    reportedLanguage: "en",
                    createdAt: new Date().toISOString(),
                  },
                });
        const [dismissed, result] = await race(
          /FOR UPDATE OF pv\b/,
          (db) =>
            db.updateProjectVideoTriage(owner, projectId, {
              action: "dismiss",
              idempotencyKey: randomUUID(),
              items: [{ videoId, expectedProjectVideoVersion }],
            }),
          async () => worker(),
        );
        expect(dismissed.cancellation.activeJobsRequested).toBe(1);
        expect(dismissed.items[0]!.triage.state).toBe("dismissed");
        if (action === "finalize")
          expect(result).toMatchObject({ manifest: { jobId } });
        else expect(result).toMatchObject({ evidence: { jobId } });
      },
    );

    it("rechecks dismissal when resubmission restores a flag on the same queued job", async () => {
      const { projectId, item, submit } = await queuedBatch();
      const videoId = item.catalogVideoId!;
      const producer = {
        userId: randomUUID(),
        externalSubject: "fixture:triage-producer",
      };
      await catalog.registerUser(producer, "Fixture producer");
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        projectId,
        producer.userId,
        "administrator",
      );
      await catalog.updateOwnProjectVideoFlag(owner, projectId, videoId, {
        active: false,
        expectedVersion: 1,
      });
      const list = () =>
        catalog.listProjectVideoWorklist(owner, projectId, {
          view: "all",
          limit: 25,
        });
      const dismiss = (expectedProjectVideoVersion: number) =>
        other.updateProjectVideoTriage(producer, projectId, {
          action: "dismiss",
          idempotencyKey: randomUUID(),
          items: [{ videoId, expectedProjectVideoVersion }],
        });
      const before = (await list()).items[0]!;
      const [submitted] = await race(
        /UPDATE project_videos\s+SET version = version \+ 1/,
        submit,
        async () => {
          await expect(
            dismiss(before.projectVideoVersion),
          ).rejects.toMatchObject({ statusCode: 409 });
        },
      );
      expect(submitted.items[0]).toMatchObject({
        state: "queued",
        jobId: item.jobId,
      });
      const restored = (await list()).items[0]!;
      expect(restored.ownFlag?.active).toBe(true);
      expect(
        (await dismiss(restored.projectVideoVersion)).cancellation
          .queuedJobsCanceled,
      ).toBe(1);
    });

    it.each(["failed", "canceled", "blocked"] as const)(
      "allows triage while a new submitter flags a video with a %s job",
      async (state) => {
        const { projectId, item, submit } = await queuedBatch(
          state === "blocked" ? "es" : "en",
        );
        const videoId = item.catalogVideoId!;
        const submitter = {
          userId: randomUUID(),
          externalSubject: "fixture:" + randomUUID(),
        };
        await catalog.registerUser(submitter, "Fixture submitter");
        await inviteAndAcceptFixtureMember(
          catalog,
          owner,
          projectId,
          submitter.userId,
          "administrator",
        );
        const list = await catalog.listProjectVideoWorklist(owner, projectId, {
          view: "all",
          limit: 25,
        });
        let expectedProjectVideoVersion = list.items[0]!.projectVideoVersion;
        const triage = (
          db: SharedProjectCatalog,
          action: "dismiss" | "restore",
        ) =>
          db.updateProjectVideoTriage(owner, projectId, {
            action,
            idempotencyKey: randomUUID(),
            items: [{ videoId, expectedProjectVideoVersion }],
          });
        if (state === "canceled") {
          const dismissed = await triage(catalog, "dismiss");
          expect(dismissed.cancellation.queuedJobsCanceled).toBe(1);
          expectedProjectVideoVersion = dismissed.items[0]!.projectVideoVersion;
        } else {
          const claim = await catalog.claimTranscriptionJob(
            owner,
            "local",
            120,
          );
          expect(claim!.job.id).toBe(item.jobId);
          const { attempt } = claim!.lease;
          if (state === "failed") {
            await catalog.failTranscriptionJob(owner, claim!.job.id, {
              attempt,
              code: "temporary_caption_failure",
              message: "Temporary failure.",
              retryable: true,
            });
          } else {
            await catalog.keepOriginalTranscript(owner, claim!.job.id, {
              attempt,
              translatable: true,
              transcript: await normalizeGeneratedTranscript({
                videoId: video.youtubeVideoId,
                language: "es",
                provider: "fixture",
                model: "fixture",
                segments: [{ text: "Hola", startMs: 0, endMs: 1000 }],
              }),
            });
          }
        }
        const [submitted, result] = await race(
          /INSERT INTO project_video_flags\b/,
          (db) => submit(db, submitter),
          () => triage(other, state === "canceled" ? "restore" : "dismiss"),
        );
        expect(submitted.items[0]).toMatchObject({ state, jobId: item.jobId });
        expect(result.items[0]!.triage.state).toBe(
          state === "canceled" ? "active" : "dismissed",
        );
      },
    );

    async function publishedClip() {
      const fixture = await claimedBatch();
      const { projectId, item } = fixture;
      const { finalize, transcript } = await stageTranscript(fixture);
      const { transcriptVersionId } = await finalize();
      const mark = { segmentId: transcript.segments[0]!.id };
      const selection = deriveTranscriptSelection({
        transcript,
        anchor: mark,
        focus: mark,
      });
      const languageEvidence = buildClipLanguageEvidence({
        original: transcript,
        english: transcript,
        startMs: selection.transcriptStartMs,
        endMs: selection.transcriptEndMs,
      });
      const log = () =>
        other.createHostedClipCandidate(owner, projectId, {
          transcriptVersionId,
          clip: {
            idempotencyKey: randomUUID(),
            video,
            selection,
            languageEvidence,
            notes: "",
            tags: [],
          },
        });
      return { projectId, item, selection, log, transcriptVersionId };
    }

    it("logs a hosted clip while re-adding a previously unflagged video", async () => {
      const { projectId, item, selection, log } = await publishedClip();
      await catalog.updateOwnProjectVideoFlag(
        owner,
        projectId,
        item.catalogVideoId!,
        { active: false, expectedVersion: 1 },
      );
      const [added, clip] = await race(
        /INSERT INTO videos\b/,
        (db) => db.addVideo(owner, projectId, video),
        log,
      );
      expect(added.id).toBe(item.catalogVideoId);
      expect(clip.selection).toEqual(selection);
      const list = await catalog.listProjectVideoWorklist(owner, projectId, {
        view: "all",
        limit: 25,
      });
      expect(list.items[0]!.ownFlag?.active).toBe(true);
    });

    it("logs from the existing publication as a corrected timed import finishes", async () => {
      const { projectId, item, selection, log, transcriptVersionId } =
        await publishedClip();
      const videoId = item.catalogVideoId!;
      const gate = await catalog.getProjectVideoLanguageGate(
        owner,
        projectId,
        videoId,
      );
      const { decision } = await catalog.confirmProjectVideoLanguageDecision(
        owner,
        projectId,
        videoId,
        {
          expectedDecisionVersion: gate.decision?.decisionVersion ?? 0,
          idempotencyKey: randomUUID(),
          resolvedLanguage: "es",
          basis: "user_confirmation",
        },
      );
      // The original publication remains active while the corrected source is staged.
      const blocked = await left.query(
        "UPDATE transcription_batch_items SET state = 'blocked' WHERE id = $1 RETURNING version",
        [item.id],
      );
      function subtitle(text: string) {
        const bytes = new TextEncoder().encode(
          `1\n00:00:00,000 --> 00:00:01,000\n${text}\n`,
        );
        return {
          bytes,
          file: {
            format: "srt" as const,
            byteSize: bytes.byteLength,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        };
      }
      const files = { original: subtitle("Hola"), english: subtitle("Hello") };
      const grant = await catalog.createManualTimedTranscriptImport(
        owner,
        projectId,
        videoId,
        {
          idempotencyKey: randomUUID(),
          languageDecisionId: decision.id,
          expectedDecisionVersion: decision.decisionVersion,
          batchItemId: item.id,
          expectedBatchItemVersion: Number(blocked.rows[0]!.version),
          original: files.original.file,
          english: files.english.file,
        },
      );
      async function upload(role: keyof typeof files) {
        const { bytes, file } = files[role];
        const stored = await store.put({
          key: grant.targets.find((target) => target.role === role)!.objectKey,
          bytes,
          sha256: file.sha256,
          contentType: "application/x-subrip",
        });
        return {
          objectVersionId: stored.versionId,
          sha256: stored.sha256,
          byteSize: bytes.byteLength,
        };
      }
      const command = {
        idempotencyKey: randomUUID(),
        original: await upload("original"),
        english: await upload("english"),
      };
      const [corrected, clip] = await race(
        /FOR UPDATE OF mi, pv/,
        (db) =>
          db.finalizeManualTimedTranscriptImport(
            owner,
            projectId,
            videoId,
            grant.importId,
            command,
          ),
        log,
      );
      expect(corrected.state).toBe("finalized");
      expect(clip.selection).toEqual(selection);
      const active = await left.query(
        "SELECT active_transcript_version_id FROM project_videos WHERE project_id = $1 AND video_id = $2",
        [projectId, videoId],
      );
      expect(active.rows[0]!.active_transcript_version_id).toBe(
        transcriptVersionId,
      );
    });

    it.each([
      "captions",
      "create",
      "rescan",
      "suggest",
      "review",
      "withdraw",
      "update",
      "details",
      "alias",
    ] as const)(
      "checks the new role when a Producer loses access during %s",
      async (action) => {
        const { id } = await catalog.createProject(owner, {
          name: randomUUID(),
        });
        const admin = {
          userId: randomUUID(),
          externalSubject: "fixture:" + randomUUID(),
        };
        await catalog.registerUser(admin, "Fixture producer");
        await inviteAndAcceptFixtureMember(
          catalog,
          owner,
          id,
          admin.userId,
          "administrator",
        );
        const { version } = await catalog.getOwnMembership(admin, id);
        const { keyword, keywordSetVersion: expectedKeywordSetVersion } =
          await catalog.createProjectKeyword(owner, id, {
            label: "Winter",
            idempotencyKey: randomUUID(),
          });
        const alias = keyword.aliases[0]!;
        const proposed = await catalog.suggestProjectKeyword(admin, id, {
          language: "en",
          proposedLabel: "Summer",
          phrase: "Summer",
          idempotencyKey: randomUUID(),
        });
        if (!("suggestion" in proposed))
          throw new Error("Expected a new suggestion");
        const { suggestion } = proposed;
        const idempotencyKey = randomUUID();
        const expectedSuggestionVersion = suggestion.version;
        const expectedKeywordVersion = keyword.version;
        const edits = {
          captions: () =>
            other.updateProjectSourceCaptions(admin, id, {
              preferred: false,
              expectedVersion: 1,
              idempotencyKey,
            }),
          create: () =>
            other.createProjectKeyword(admin, id, {
              label: "Spring",
              idempotencyKey,
            }),
          rescan: () =>
            other.rescanProjectKeywords(admin, id, { idempotencyKey }),
          suggest: () =>
            other.suggestProjectKeyword(admin, id, {
              proposedLabel: "Fall",
              language: "en",
              phrase: "Fall",
              idempotencyKey,
            }),
          review: () =>
            other.reviewProjectKeywordSuggestion(admin, id, suggestion.id, {
              action: "approve",
              expectedSuggestionVersion,
              expectedKeywordSetVersion,
              idempotencyKey,
            }),
          withdraw: () =>
            other.withdrawProjectKeywordSuggestion(admin, id, suggestion.id, {
              expectedSuggestionVersion,
              idempotencyKey,
            }),
          update: () =>
            other.updateProjectKeyword(admin, id, keyword.id, {
              label: "Cold",
              expectedKeywordVersion,
              expectedKeywordSetVersion,
              idempotencyKey,
            }),
          details: () =>
            other.updateProjectKeywordDetails(admin, id, keyword.id, {
              label: "Winter",
              description: "Cold",
              expectedKeywordVersion,
              aliases: [
                {
                  id: alias.id,
                  expectedAliasVersion: alias.version,
                  language: alias.language,
                  phrase: alias.phrase,
                  enabled: true,
                },
              ],
              idempotencyKey,
            }),
          alias: () =>
            other.updateProjectKeywordAlias(admin, id, keyword.id, alias.id, {
              phrase: "Cold",
              expectedAliasVersion: alias.version,
              expectedKeywordSetVersion,
              idempotencyKey,
            }),
        };
        await race(
          /SELECT \* FROM projects WHERE id = \$1 FOR UPDATE/,
          (db) =>
            db.changeMemberRole(owner, id, admin.userId, "viewer", version),
          async () => {
            await expect(edits[action]()).rejects.toMatchObject({
              statusCode: 403,
            });
          },
        );
        expect((await catalog.getOwnMembership(admin, id)).role).toBe("viewer");
      },
    );
  },
);
