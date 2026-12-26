import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  LoggedExportAccessEndedCode,
  type LoggedExportDelivery,
} from "@research-video/contracts";
import {
  LocalExportQueue,
  openLocalDatabase,
  runLocalMigrations,
} from "@research-video/db-local";
import {
  resolveExportSettings,
  sha256Fingerprint,
} from "@research-video/export-settings";

import { createLocalAgent } from "./app.ts";
import { discardCompletedLoggedExportForCancellation } from "./export-run-once.ts";
import {
  LocalExportSupervisor,
  processAndSettleLoggedExport,
} from "./export-supervisor.ts";

const at = "2026-08-20T12:00:10.000Z";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const refused = () =>
  Object.assign(new Error("Access to this export's project has ended."), {
    statusCode: 409,
    code: LoggedExportAccessEndedCode,
  });
const conflict = () =>
  Object.assign(new Error("Worker registration is stale."), {
    statusCode: 409,
    code: "conflict",
  });
const serverError = () =>
  Object.assign(new Error("Internal server error."), {
    statusCode: 500,
    code: "internal_error",
  });
const offline = () => new TypeError("fetch failed");

type Step = "start" | "heartbeat" | "report";

/** The real queue, process route and scheduler, against a pretend server. */
function computer() {
  const directory = mkdtempSync(join(tmpdir(), "export-report-refused-"));
  const database = openLocalDatabase(join(directory, "local.sqlite"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  cleanups.push(() => database.close());
  runLocalMigrations(database);
  const queue = new LocalExportQueue(database, () => new Date(at));
  const workerId = randomUUID();
  const faults = new Map<string, { step: Step; error: () => Error }>();
  const reported: string[] = [];
  const rendered: string[] = [];
  const executions = new Map<string, Record<string, unknown>>();
  const calls: string[] = [];
  const call = (step: Step, requestId: string) => {
    calls.push(`${step}:${requestId}`);
    const fault = faults.get(requestId);
    if (!fault) return;
    const order: Step[] = ["start", "heartbeat", "report"];
    if (order.indexOf(step) >= order.indexOf(fault.step)) throw fault.error();
  };
  const packagePath = (requestId: string) =>
    join(directory, `clip-${requestId}`, "clip.mp4");
  const byDelivery = new Map<string, LoggedExportDelivery>();

  const app = createLocalAgent({
    workerIdentity: {
      get: () => identity,
      prepareRegistration: () => identity,
    },
    getAcceptedLoggedDelivery: (id) => queue.getAcceptedLoggedDelivery(id),
    buildLoggedExportSuccessResult: (id) =>
      queue.buildLoggedExportSuccessResult(id),
    buildLoggedExportFailureResult: (id) =>
      queue.buildLoggedExportFailureResult(id),
    buildLoggedExportCanceledResult: (id) =>
      queue.buildLoggedExportCanceledResult(id),
    getLoggedExecution: (id) => queue.getLoggedExecution(id),
    activateLoggedExecution: (value) => queue.activateLoggedExecution(value),
    recordLoggedExecutionHeartbeat: (value) =>
      queue.recordLoggedExecutionHeartbeat(value),
    recordLoggedExportNotStartedCancellation: (...input) =>
      queue.recordLoggedExportNotStartedCancellation(...input),
    recordLoggedExportPersistedFailureCancellation: (...input) =>
      queue.recordLoggedExportPersistedFailureCancellation(...input),
    discardCompletedLoggedExportForCancellation: (id, reason) =>
      discardCompletedLoggedExportForCancellation(id, reason, {
        queue,
        dataRoot: directory,
        exportRoot: directory,
      }),
    executionHeartbeatIntervalMs: 10_000,
    startLoggedExportExecution: async ({ request }) => {
      const delivery = byDelivery.get(request.deliveryId)!;
      call("start", delivery.request.id);
      const execution = executions.get(delivery.request.id) ?? {
        executionId: randomUUID(),
        requestId: delivery.request.id,
        attempt: 1,
        workerId,
        workerEpoch: 1,
        leaseToken: randomUUID(),
        startedAt: "2026-08-20T12:00:06.000Z",
        heartbeatAt: "2026-08-20T12:00:07.000Z",
        expiresAt: "2026-08-23T12:00:37.000Z",
      };
      executions.set(delivery.request.id, execution);
      return { status: "started", execution } as never;
    },
    heartbeatLoggedExportExecution: async ({ request }) => {
      const requestId = byDelivery.get(request.deliveryId)!.request.id;
      call("heartbeat", requestId);
      return { execution: executions.get(requestId) } as never;
    },
    reconcileLoggedExportSuccess: async ({ request }) => {
      const delivery = byDelivery.get(request.deliveryId)!;
      call("report", delivery.request.id);
      reported.push(delivery.request.id);
      return {
        id: randomUUID(),
        deliveryId: delivery.deliveryId,
        generation: 1,
        workerId,
        workerEpoch: 1,
        result: request.result,
        resultFingerprint: "a".repeat(64),
        reconciledAt: at,
      };
    },
    reconcileLoggedExportFailure: async () => {
      throw new Error("No export fails to render here.");
    },
    reconcileLoggedExportCanceled: async ({ request }) => {
      call("report", request.result.requestId);
      throw new Error("Nobody canceled an export here.");
    },
    runLoggedExportOnce: async ({ requestId }) => {
      const request = queue.get(requestId)!;
      const alreadyComplete = request.state === "complete";
      if (!alreadyComplete) {
        rendered.push(requestId);
        mkdirSync(join(directory, `clip-${requestId}`));
        writeFileSync(packagePath(requestId), "finished video");
        completeLocally(queue, requestId);
      }
      return {
        requestId,
        status: alreadyComplete ? "already_complete" : "complete",
        state: "complete",
      };
    },
  });
  cleanups.push(() => app.close());
  const identity = {
    workerId,
    epoch: 1,
    advertisementFingerprint: "a".repeat(64),
    createdAt: at,
    updatedAt: at,
  };

  let clock = 0;
  const supervisor = new LocalExportSupervisor({
    canRun: () => true,
    isDraining: () => false,
    register: async () => undefined,
    heartbeat: async () => undefined,
    nextAcceptedLoggedRequestId: (skipped) =>
      queue.getNextRunnableAcceptedLoggedDelivery(skipped)?.request.id,
    claimLoggedRequestId: async () => undefined,
    processLogged: (requestId) =>
      processAndSettleLoggedExport(
        requestId,
        async () => {
          const response = await app.inject({
            method: "POST",
            url: "/api/export-deliveries/process",
            headers: { authorization: "Bearer fixture" },
            payload: { requestId, authorizationConfirmed: true },
          });
          const body = response.json() as { error?: { code: string } };
          if (response.statusCode >= 400)
            throw Object.assign(new Error("Processing failed."), {
              statusCode: response.statusCode,
              code: body.error?.code,
            });
          return body;
        },
        queue,
      ),
    nextExportOnlyRequestId: () => undefined,
    processExportOnly: async () => undefined,
    now: () => clock,
    schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    cancelSchedule: () => undefined,
  });
  supervisor.enable();

  return {
    queue,
    faults,
    reported,
    rendered,
    calls,
    packagePath,
    accept(createdAt: string) {
      const delivery = acceptedDelivery(workerId, createdAt);
      byDelivery.set(delivery.deliveryId, delivery);
      const { acceptedAt: _acceptedAt, ...reserved } = delivery;
      queue.importLoggedDeliveryPending({ ...reserved, status: "reserved" });
      queue.activateLoggedDelivery(delivery);
      return delivery.request.id;
    },
    async turn(seconds = 31) {
      clock += seconds * 1_000;
      await supervisor.runOnce().catch(() => undefined);
    },
    refusal: (requestId: string) =>
      database
        .prepare(
          `SELECT cloud_report_refused_reason AS reason,
                  cloud_terminal_outcome AS outcome
           FROM export_requests WHERE id = ?`,
        )
        .get(requestId),
  };
}

describe("an export whose report is refused (#1020)", () => {
  it.each(["start", "heartbeat", "report"] as const)(
    "sets aside an export whose project is gone at %s and finishes the next one",
    async (step) => {
      const mac = computer();
      const gone = mac.accept("2026-08-20T11:58:00.000Z");
      const healthy = mac.accept("2026-08-20T11:59:00.000Z");
      mac.faults.set(gone, { step, error: refused });

      await mac.turn();
      await mac.turn();

      expect(mac.reported).toEqual([healthy]);
      expect(mac.queue.get(healthy)?.state).toBe("complete");
      expect(mac.refusal(gone)).toEqual({
        reason: "project_access_ended",
        outcome: null,
      });
      const asked = mac.calls.length;
      await mac.turn();
      expect(mac.calls).toHaveLength(asked);

      if (step === "start") {
        expect(mac.rendered).toEqual([healthy]);
        expect(mac.queue.get(gone)?.state).toBe("canceled");
      } else {
        expect(existsSync(mac.packagePath(gone))).toBe(true);
        expect(mac.queue.get(gone)).toMatchObject({ state: "complete" });
        expect(mac.queue.get(gone)?.finalArtifacts).toHaveLength(5);
      }
    },
  );

  it.each([
    ["a network failure", offline],
    ["a server error", serverError],
    ["a temporary conflict", conflict],
  ])(
    "retries after %s without holding up the next export",
    async (_, error) => {
      const mac = computer();
      const waiting = mac.accept("2026-08-20T11:58:00.000Z");
      const healthy = mac.accept("2026-08-20T11:59:00.000Z");
      mac.faults.set(waiting, { step: "report", error });

      await mac.turn();
      await mac.turn();
      expect(mac.reported).toEqual([healthy]);
      expect(mac.refusal(waiting)).toEqual({ reason: null, outcome: null });

      await mac.turn();
      expect(mac.calls.filter((c) => c === `report:${waiting}`)).toHaveLength(
        3,
      );
      mac.faults.delete(waiting);
      await mac.turn();
      expect(mac.reported).toEqual([healthy, waiting]);
      expect(mac.refusal(waiting)).toEqual({
        reason: null,
        outcome: "success",
      });
      expect(mac.rendered).toEqual([waiting, healthy]);
      expect(existsSync(mac.packagePath(waiting))).toBe(true);
    },
  );

  it("still reaches a healthy export behind many that keep failing", async () => {
    const mac = computer();
    for (let minute = 10; minute < 16; minute++)
      mac.faults.set(mac.accept(`2026-08-20T11:${minute}:00.000Z`), {
        step: "start",
        error: serverError,
      });
    const healthy = mac.accept("2026-08-20T11:59:00.000Z");
    for (let turn = 0; turn < 7; turn++) await mac.turn();
    expect(mac.reported).toEqual([healthy]);
  });
});

function acceptedDelivery(
  workerId: string,
  createdAt: string,
): LoggedExportDelivery {
  const resolved = resolveExportSettings({
    context: "logged",
    sourceLanguageClass: "confirmed_english",
    resolvedAt: createdAt,
  }).snapshot;
  return {
    deliveryId: randomUUID(),
    generation: 1,
    reservationToken: randomUUID(),
    workerId,
    workerEpoch: 1,
    status: "accepted",
    reservedAt: "2026-08-20T12:00:00.000Z",
    reservationExpiresAt: "2026-08-20T12:00:30.000Z",
    acceptedAt: "2026-08-20T12:00:05.000Z",
    request: {
      id: randomUUID(),
      jobId: randomUUID(),
      mode: "logged",
      projectId: randomUUID(),
      clipId: randomUUID(),
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "Fixture video",
      },
      selection: {
        trackId: randomUUID(),
        transcriptVersion: 1,
        firstSegmentId: randomUUID(),
        lastSegmentId: randomUUID(),
        firstTokenId: randomUUID(),
        lastTokenId: randomUUID(),
        transcriptStartMs: 300,
        transcriptEndMs: 2_900,
        exportStartMs: 0,
        exportEndMs: 3_200,
        text: "Fixture words",
        timingPrecision: "word",
      },
      sourceLanguageClass: "confirmed_english",
      sourceRights: {
        schemaVersion: 1,
        source: "youtube",
        youtubeVideoId: "M7lc1UVf-VE",
        confirmation: "authorized_to_process",
        disclosureVersion: 1,
      },
      preset: {
        presetVersion: 1,
        name: "Editing MP4",
        settings: resolved.settings,
      },
      resolvedSettingsSnapshot: resolved,
      state: "queued",
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function completeLocally(queue: LocalExportQueue, requestId: string) {
  const request = queue.get(requestId)!;
  if (request.selection.selectionType === "player_time_range")
    throw new Error("This fixture requires a transcript selection.");
  const { attempt } = queue.beginSourceAcquisition(requestId);
  const { jobId } = request;
  queue.recordSourceReady(jobId, attempt, {
    provider: "fixture",
    sourceIdentity: "fixture-source",
    byteSize: 123,
    contentSha256: "a".repeat(64),
  });
  queue.recordSourceInspection(
    jobId,
    attempt,
    { durationMs: 3_200 },
    { startMs: 0, endMs: 3_200 },
  );
  queue.recordRenderedOutputValidation(jobId, attempt, {
    durationMs: 3_200,
    ffprobeVersion: "7.1",
    ffmpegVersion: "7.1",
    verificationSchemaVersion: 1,
    settingsSha256: sha256Fingerprint(
      request.resolvedSettingsSnapshot!.settings,
    ),
    observedProperties: {
      schemaVersion: 1,
      container: { formatNames: ["mp4"], majorBrand: "isom" },
      streamCounts: {
        total: 2,
        video: 1,
        audio: 1,
        subtitle: 0,
        data: 0,
        other: 0,
      },
      video: {
        codec: "h264",
        profile: "High",
        pixelFormat: "yuv420p",
        width: 640,
        height: 360,
        sampleAspectRatio: { numerator: 1, denominator: 1 },
        displayAspectRatio: { numerator: 16, denominator: 9 },
        averageFrameRate: { numerator: 30, denominator: 1 },
      },
      audio: {
        codec: "aac",
        sampleRate: 48_000,
        channels: 1,
        channelLayout: "mono",
        reportedBitRate: 128_000,
      },
      durationMs: 3_200,
      ffprobeVersion: "7.1",
    },
  });
  queue.recordThumbnailValidation(jobId, attempt, {
    extractionTimeMs: 1_600,
    width: 640,
    height: 360,
  });
  queue.recordEnglishSubtitleValidation(jobId, attempt, {
    trackId: request.selection.trackId,
    trackVersion: request.selection.transcriptVersion,
    cueCount: 1,
    byteSize: 64,
    contentSha256: "b".repeat(64),
    startMs: 300,
    endMs: 2_900,
  });
  queue.recordFinalArtifactPromotion(
    jobId,
    attempt,
    (
      [
        "video_mp4",
        "english_srt",
        "clip_metadata_json",
        "thumbnail_jpg",
        "manifest_json",
      ] as const
    ).map((role, index) => ({
      role,
      packageIdentity: `clip-${requestId}`,
      byteSize: 128,
      contentSha256: String(index + 1).repeat(64),
      sourceAttempt: attempt,
      validatedAt: at,
    })),
  );
  queue.recordSourceCleanupStarted(jobId, attempt);
  queue.recordSourceCleanupSucceeded(jobId, attempt);
}
