import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { currentExportWorkerAdvertisement } from "@research-video/export-settings";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { SharedProjectCatalog } from "./index.ts";

const pgUrl = process.env.VERA49_TEST_PG_URL;
const enabled =
  Boolean(pgUrl) && process.env.VERA49_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

describe.skipIf(!enabled)(
  "real PostgreSQL range revision serialization",
  () => {
    it("keeps a history read on one snapshot and holds membership authority through a save", async () => {
      const parsed = new URL(pgUrl!);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
        !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera49_test_")
      ) {
        throw new Error("A disposable local vera49_test_ database is required");
      }
      const pools = [
        new Pool({
          connectionString: pgUrl,
          max: 2,
          statement_timeout: 15_000,
          lock_timeout: 10_000,
          connectionTimeoutMillis: 5_000,
        }),
        new Pool({
          connectionString: pgUrl,
          max: 2,
          statement_timeout: 15_000,
          lock_timeout: 10_000,
          connectionTimeoutMillis: 5_000,
        }),
      ];
      try {
        const first = new ConnectionAffineDatabase(pools[0]!);
        const second = new ConnectionAffineDatabase(pools[1]!);
        const existing = await first.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        );
        if (existing.rows.length)
          throw new Error("A brand-new empty test database is required");
        await runCloudMigrations(first);
        const store = new MemoryTranscriptObjectStore();
        const left = new SharedProjectCatalog(first, store);
        const right = new SharedProjectCatalog(second, store);
        const owner = {
          userId: randomUUID(),
          externalSubject: "fixture:" + randomUUID(),
        };
        const user = await left.registerUser(
          owner,
          "Revision owner",
          "revision_owner",
        );
        const project = await left.createProject(owner, {
          name: "Range serialization",
        });
        const range = (start: number) => ({
          selectionType: "player_time_range" as const,
          sourceStartMs: start,
          sourceEndMs: start + 1000,
          exportStartMs: start,
          exportEndMs: start + 1000,
          origin: "manual_player" as const,
          speechStatus: "transcript_unavailable" as const,
        });
        const clip = await left.createClipCandidate(owner, project.id, {
          idempotencyKey: "range-serialization",
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Fixture",
          },
          selection: range(1000),
          notes: "Synthetic clip",
          tags: [],
        });
        const cloud = asCloudDatabase(first);
        let mode: "read" | "write" = "read";
        let observedRead = false;
        let observedWrite = false;
        const observed: CloudDatabase = {
          ...cloud,
          query: async <Row extends Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) => {
            const result = await cloud.query<Row>(sql, params);
            if (
              mode === "read" &&
              !observedRead &&
              sql.includes("SELECT c.* FROM clip_candidates c")
            ) {
              observedRead = true;
              await right.reviseClipRange(owner, project.id, clip.id, {
                expectedVersion: clip.version,
                selection: range(3000),
              });
            }
            if (
              mode === "write" &&
              !observedWrite &&
              sql.includes("SELECT m.role FROM project_members m") &&
              params?.length === 3 &&
              params[0] === project.id &&
              params[1] === owner.userId &&
              params[2] === owner.externalSubject
            ) {
              observedWrite = true;
              // Match the authority lookup independently of its lock clause:
              // removing the lock must fail the competing database operation,
              // not merely prevent this observer from running.
              await expect(
                second.query(
                  "SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
                  [project.id, owner.userId],
                ),
              ).rejects.toMatchObject({ code: "55P03" });
              expect(sql.trim()).toMatch(/ FOR SHARE OF m$/);
            }
            return result;
          },
        };
        const racing = new SharedProjectCatalog(observed, store);
        const before = await racing.listClipRangeRevisions(
          owner,
          project.id,
          clip.id,
        );
        expect(observedRead).toBe(true);
        expect(before.currentClipVersion).toBe(clip.version);
        expect(before.revisions).toHaveLength(1);
        expect(before.revisions[0]?.selection).toEqual(clip.selection);
        mode = "write";
        await racing.reviseClipRange(owner, project.id, clip.id, {
          expectedVersion: clip.version + 1,
          selection: range(5000),
        });
        expect(observedWrite).toBe(true);
        const after = await right.listClipRangeRevisions(
          owner,
          project.id,
          clip.id,
        );
        expect(after.currentClipVersion).toBe(clip.version + 2);
        expect(after.revisions.map((r) => r.selection.exportStartMs)).toEqual([
          1000, 3000, 5000,
        ]);
        expect(after.revisions.map((r) => r.lastClipVersion)).toEqual([
          clip.version,
          clip.version + 1,
          undefined,
        ]);
        // Keep both cases in this test: the disposable runner requires one
        // initially empty database and one migration pass.
        for (const winner of ["save", "retry"] as const) {
          const raceProject = await left.createProject(owner, {
            name: `Retry/save ${winner} winner`,
          });
          await confirmRightsBasis(left, owner, raceProject.id);
          const trackId = randomUUID();
          const evidence = {
            language: "en",
            text: "Synthetic selection",
            trackId,
            trackVersion: 1,
            timingPrecision: "word" as const,
          };
          const candidate = await left.createClipCandidate(
            owner,
            raceProject.id,
            {
              idempotencyKey: "retry-save-clip",
              video: clip.video,
              selection: {
                selectionType: "transcript_range",
                trackId,
                transcriptVersion: 1,
                firstSegmentId: randomUUID(),
                lastSegmentId: randomUUID(),
                firstTokenId: randomUUID(),
                lastTokenId: randomUUID(),
                transcriptStartMs: 1000,
                transcriptEndMs: 2000,
                exportStartMs: 1000,
                exportEndMs: 2000,
                text: evidence.text,
                timingPrecision: "word",
              },
              languageEvidence: {
                schemaVersion: 2,
                native: { ...evidence, role: "native" },
                english: { ...evidence, role: "english" },
              },
              notes: "Synthetic retry race",
              tags: [],
            },
          );
          const settingsSelection = {
            base: "application_default" as const,
            overrides: {},
          };
          const preview = await left.previewProjectExportSettings(
            owner,
            raceProject.id,
            {
              sourceLanguageClass: "confirmed_english",
              selection: settingsSelection,
            },
          );
          const parent = await left.createClipExport(
            owner,
            raceProject.id,
            candidate.id,
            {
              idempotencyKey: "race-parent",
              requestOrigin: "selection_action",
              sourceLanguageClass: "confirmed_english",
              settingsSelection,
              expectedResolutionFingerprint:
                preview.snapshot.resolutionFingerprint!,
              sourceRights: {
                schemaVersion: 1,
                source: "youtube",
                youtubeVideoId: candidate.video.youtubeVideoId,
                confirmation: "authorized_to_process",
                disclosureVersion: 1,
              },
            },
          );
          const worker = {
            workerId: randomUUID(),
            epoch: 1,
            ...currentExportWorkerAdvertisement({
              ffmpegVersion: "8.1.2",
              encoders: ["libx264", "mov_text"],
              muxers: ["mp4"],
              filters: ["scale", "fps"],
            }),
          };
          await left.registerExportWorker(owner, worker);
          const reserved = (
            await left.claimLoggedExportDelivery(owner, {
              workerId: worker.workerId,
              workerEpoch: worker.epoch,
            })
          ).delivery!;
          expect(reserved.request.id).toBe(parent.id);
          const accepted = await left.acceptLoggedExportDelivery(owner, {
            workerId: worker.workerId,
            workerEpoch: worker.epoch,
            deliveryId: reserved.deliveryId,
            generation: reserved.generation,
            reservationToken: reserved.reservationToken,
          });
          await left.reconcileLoggedExportFailure(owner, {
            workerId: accepted.workerId,
            workerEpoch: accepted.workerEpoch,
            deliveryId: accepted.deliveryId,
            generation: accepted.generation,
            reservationToken: accepted.reservationToken,
            result: {
              schemaVersion: 1,
              requestId: parent.id,
              jobId: parent.jobId,
              projectId: raceProject.id,
              clipId: candidate.id,
              error: {
                code: "export_source_provider_unconfigured",
                message: "Synthetic failure",
              },
              attempt: 0,
              sourceCleanup: { lifecycle: "not_started" },
            },
          });
          const failed = await left.getClipCandidate(
            owner,
            raceProject.id,
            candidate.id,
          );
          expect(failed.exportStatus).toBe("failed");
          const parentEvidence = async () =>
            (
              await first.query(
                `SELECT er.*, j.payload, j.state, f.result_json, d.reservation_token
             FROM export_requests er JOIN jobs j ON j.id = er.job_id
             JOIN logged_export_failure_results f ON f.export_request_id = er.id
             JOIN logged_export_deliveries d ON d.id = f.delivery_id
             WHERE er.id = $1`,
                [parent.id],
              )
            ).rows;
          const priorEvidence = await parentEvidence();
          expect(priorEvidence).toHaveLength(1);
          const save = (
            catalog: SharedProjectCatalog,
            expectedVersion = failed.version,
          ) =>
            catalog.reviseClipRange(owner, raceProject.id, candidate.id, {
              expectedVersion,
              selection: range(4000),
            });
          const retry = (catalog: SharedProjectCatalog) =>
            catalog.retryLoggedExport(owner, raceProject.id, parent.id, {
              idempotencyKey: "race-retry",
            });

          const secondCloud = asCloudDatabase(second);
          let loserPid: number | undefined;
          const competing = new SharedProjectCatalog(
            {
              ...secondCloud,
              transaction: (action, options) =>
                secondCloud.transaction(async () => {
                  const pid = await second.query<{ pid: number }>(
                    "SELECT pg_backend_pid() AS pid",
                  );
                  loserPid = pid.rows[0]!.pid;
                  return action();
                }, options),
            },
            store,
          );
          let loser: Promise<unknown> | undefined;
          let clipLockObserved = false;
          let competingWaitObserved = false;
          const winnerCloud: CloudDatabase = {
            ...cloud,
            query: async <Row extends Record<string, unknown>>(
              sql: string,
              params?: readonly unknown[],
            ) => {
              const result = await cloud.query<Row>(sql, params);
              const isClipLock =
                winner === "save"
                  ? sql.includes("FOR UPDATE OF c") &&
                    sql.includes("FROM clip_candidates c")
                  : sql.includes("retry_parent_job_payload");
              if (!clipLockObserved && isClipLock) {
                clipLockObserved = true;
                // Independent probe on the exact clip row, not merely the
                // membership/project lock. Removing the retry clip lock
                // must make this assertion fail.
                await expect(
                  second.query(
                    "SELECT id FROM clip_candidates WHERE id = $1 FOR UPDATE NOWAIT",
                    [candidate.id],
                  ),
                ).rejects.toMatchObject({ code: "55P03" });
                const operation =
                  winner === "save" ? retry(competing) : save(competing);
                // Attach rejection handling immediately, before releasing the winner.
                loser = operation.then(
                  (value) => ({ value }),
                  (error) => ({ error }),
                );
                // Confirm the competing transaction is actually waiting on
                // this connection before letting the winner finish. The
                // membership lock may be the first contested lock.
                const deadline = Date.now() + 5000;
                while (Date.now() < deadline) {
                  if (loserPid !== undefined) {
                    const blocked = await first.query<{ blocked: boolean }>(
                      "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                      [loserPid],
                    );
                    if (blocked.rows[0]?.blocked) {
                      competingWaitObserved = true;
                      break;
                    }
                  }
                  await new Promise((resolve) => setTimeout(resolve, 20));
                }
                expect(competingWaitObserved).toBe(true);
              }
              return result;
            },
          };
          const winning = new SharedProjectCatalog(winnerCloud, store);
          try {
            if (winner === "save") await save(winning);
            else await retry(winning);
            expect(clipLockObserved).toBe(true);
            expect(competingWaitObserved).toBe(true);
            expect(loser).toBeDefined();
            expect(await loser).toMatchObject({ error: { statusCode: 409 } });
          } finally {
            // The winning transaction has committed or rolled back before
            // reaching here; always settle the competing operation.
            await loser;
          }
          const current = await right.getClipCandidate(
            owner,
            raceProject.id,
            candidate.id,
          );
          const children = (
            await first.query(
              "SELECT selection_snapshot FROM export_requests WHERE retry_of_request_id = $1",
              [parent.id],
            )
          ).rows;
          const history = await right.listClipRangeRevisions(
            owner,
            raceProject.id,
            candidate.id,
          );
          expect(current.version).toBe(failed.version + 1);
          if (winner === "save") {
            expect(current).toMatchObject({
              selection: range(4000),
              exportStatus: "not_requested",
              rangeRevision: failed.rangeRevision! + 1,
            });
            expect(children).toEqual([]);
            expect(history.revisions).toHaveLength(2);
          } else {
            expect(current).toMatchObject({
              selection: failed.selection,
              exportStatus: "queued",
              rangeRevision: failed.rangeRevision,
            });
            expect(children).toEqual([
              { selection_snapshot: parent.selection },
            ]);
            expect(history.revisions).toHaveLength(1);
            await expect(save(right, current.version)).rejects.toMatchObject({
              statusCode: 409,
              message: expect.stringContaining("export in progress"),
            });
          }
          expect(await parentEvidence()).toEqual(priorEvidence);
          const counts = (
            await first.query(
              `SELECT (SELECT count(*)::int FROM jobs WHERE project_id = $1 AND kind = 'export') AS jobs,
                    (SELECT count(*)::int FROM export_requests WHERE project_id = $1) AS requests,
                    (SELECT count(*)::int FROM logged_export_failure_results f JOIN export_requests er ON er.id = f.export_request_id WHERE er.project_id = $1) AS failures,
                    (SELECT count(*)::int FROM logged_export_success_results s JOIN export_requests er ON er.id = s.export_request_id WHERE er.project_id = $1) AS successes`,
              [raceProject.id],
            )
          ).rows[0];
          const expectedCount = winner === "save" ? 1 : 2;
          expect(counts).toEqual({
            jobs: expectedCount,
            requests: expectedCount,
            failures: 1,
            successes: 0,
          });
          if (winner === "save") {
            // The same historical failed A is now archived. Give the revised
            // clip exportable synthetic silence, then race both key shapes.
            const attestation = {
              schemaVersion: 1 as const,
              actor: {
                id: user.id,
                handle: user.handle,
                displayName: user.displayName,
              },
              attestedAt: new Date().toISOString(),
            };
            const saved = await left.reviseClipRange(
              owner,
              raceProject.id,
              candidate.id,
              {
                expectedVersion: current.version,
                selection: {
                  ...range(6000),
                  speechStatus: "no_speech" as const,
                  noSpeechAttestation: attestation,
                },
              },
            );
            const enqueue = (catalog: SharedProjectCatalog, key: string) =>
              catalog.createClipExport(owner, raceProject.id, candidate.id, {
                idempotencyKey: key,
                requestOrigin: "clip_library",
                sourceLanguageClass: "confirmed_english",
                noSpeechAttestation: attestation,
                settingsSelection,
                expectedResolutionFingerprint:
                  preview.snapshot.resolutionFingerprint!,
                sourceRights: {
                  schemaVersion: 1,
                  source: "youtube",
                  youtubeVideoId: candidate.video.youtubeVideoId,
                  confirmation: "authorized_to_process",
                  disclosureVersion: 1,
                },
              });
            const pids: number[] = [];
            const contenders = new SharedProjectCatalog(
              {
                ...secondCloud,
                transaction: (action, options) =>
                  secondCloud.transaction(async () => {
                    pids.push(
                      (
                        await second.query<{ pid: number }>(
                          "SELECT pg_backend_pid() AS pid",
                        )
                      ).rows[0]!.pid,
                    );
                    return action();
                  }, options),
              },
              store,
            );
            let pending:
              | Promise<
                  PromiseSettledResult<Awaited<ReturnType<typeof enqueue>>>[]
                >
              | undefined;
            let observed = false;
            const holder = new SharedProjectCatalog(
              {
                ...cloud,
                query: async <Row extends Record<string, unknown>>(
                  sql: string,
                  params?: readonly unknown[],
                ) => {
                  const result = await cloud.query<Row>(sql, params);
                  if (
                    !pending &&
                    sql.includes("SELECT * FROM clip_candidates") &&
                    sql.includes("FOR UPDATE")
                  ) {
                    await expect(
                      second.query(
                        "SELECT id FROM clip_candidates WHERE id = $1 FOR UPDATE NOWAIT",
                        [candidate.id],
                      ),
                    ).rejects.toMatchObject({ code: "55P03" });
                    pending = Promise.allSettled([
                      enqueue(contenders, "race-b"),
                      enqueue(contenders, "different-b"),
                    ]);
                    const deadline = Date.now() + 5000;
                    while (Date.now() < deadline) {
                      if (pids.length === 2) {
                        const waiting = await first.query<{ blocked: boolean }>(
                          "SELECT cardinality(pg_blocking_pids($1)) > 0 AND cardinality(pg_blocking_pids($2)) > 0 AS blocked",
                          pids,
                        );
                        if (waiting.rows[0]?.blocked) {
                          observed = true;
                          break;
                        }
                      }
                      await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    expect(observed).toBe(true);
                  }
                  return result;
                },
              },
              store,
            );
            try {
              const admitted = await enqueue(holder, "race-b");
              expect(observed).toBe(true);
              expect(await pending).toEqual([
                { status: "fulfilled", value: admitted },
                {
                  status: "rejected",
                  reason: expect.objectContaining({ statusCode: 409 }),
                },
              ]);
              const afterRace = await right.getClipCandidate(
                owner,
                raceProject.id,
                candidate.id,
              );
              expect(afterRace).toMatchObject({
                version: saved.version + 1,
                exportStatus: "queued",
                selection: saved.selection,
              });
              expect(await parentEvidence()).toEqual(priorEvidence);
              expect(
                (
                  await first.query(
                    "SELECT er.id, er.selection_snapshot FROM export_requests er WHERE er.clip_id = $1 AND er.id <> $2",
                    [candidate.id, parent.id],
                  )
                ).rows,
              ).toEqual([
                { id: admitted.id, selection_snapshot: saved.selection },
              ]);
              expect(
                (
                  await first.query(
                    "SELECT j.id FROM jobs j LEFT JOIN export_requests er ON er.job_id = j.id WHERE j.project_id = $1 AND j.kind = 'export' AND er.id IS NULL",
                    [raceProject.id],
                  )
                ).rows,
              ).toEqual([]);
              await left.cancelLoggedExport(
                owner,
                raceProject.id,
                admitted.id,
                { idempotencyKey: "cancel-race-b" },
              );
            } finally {
              await pending;
            }
          }
          // Leave no queued revised export that the next fixture could claim.
          // Retry is intentionally the last case.
        }
      } finally {
        await Promise.all(pools.map((pool) => pool.end()));
      }
    }, 120_000);
  },
);
