import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  ExportStorageSafetyReserveBytes,
  type ClipCandidate,
  type CreateClipExportRequest,
  type CreateLoggedExportBatchRequest,
  type ExportRequest,
  type LoggedExportBatch,
  type ExportSourceLanguageClass,
} from "@research-video/contracts";
import { resolveExportSettings } from "@research-video/export-settings";
import type { LocalClipOriginalResult } from "./local-files.ts";
import { createLocalAgent } from "./app.ts";

import {
  ClipLibraryExportOperationError,
  ClipLibraryExportOperationService,
  createFileSystemStorageCapacityProvider,
  createPostAcquisitionExportStorageGuard,
  estimateOutputPackageBytes,
  type ExportStorageCapacityProvider,
} from "./export-storage-preflight.ts";

describe("Clip Library export storage preflight", () => {
  it("requires a writable Desktop export directory and hides unavailable paths", async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "export-capacity-")),
    );
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    let capacity = createFileSystemStorageCapacityProvider(
      directory,
      undefined,
      true,
    );
    const service = serviceFixture([candidate], {
      availableBytes: 0,
      capacity: {
        availableBytes: () => capacity.availableBytes(),
        activeCheckpointReserveBytes: () =>
          capacity.activeCheckpointReserveBytes(),
      },
    });
    const app = createLocalAgent({
      prepareClipLibraryExport: (input) => service.prepare(input),
    });
    try {
      const blocked = join(directory, "blocked");
      await writeFile(blocked, "");
      expect(await capacity.availableBytes()).toBeGreaterThanOrEqual(0);
      for (const path of [undefined, join(directory, "missing"), blocked]) {
        capacity = createFileSystemStorageCapacityProvider(
          path,
          undefined,
          true,
        );
        const response = await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/clip-library/export-preflight`,
          headers: { authorization: "Bearer test" },
          payload: {
            clipIds: [candidate.id],
            settingsSelection: { base: "application_default", overrides: {} },
          },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error).toMatchObject({
          code: "invalid_root",
          message: "The selected folder is not a canonical writable folder.",
        });
        expect(response.body).not.toContain(directory);
      }
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("counts three clips from two sources, every output, active reserve, and the exact 2 GiB margin", async () => {
    const projectId = randomUUID();
    const clips = [
      clip(projectId, "source-a", 1),
      clip(projectId, "source-a", 2),
      clip(projectId, "source-b", 3),
    ];
    const activeReserve = 321_000_000;
    const service = serviceFixture(clips, {
      availableBytes: Number.MAX_SAFE_INTEGER,
      activeReserve,
    });
    const preflight = await service.prepare({
      projectId,
      authorization: "Bearer preflight-secret",
      request: {
        clipIds: clips.map((candidate) => candidate.id),
        settingsSelection: { base: "application_default", overrides: {} },
      },
    });

    expect(preflight).toMatchObject({
      uniqueSourceCount: 2,
      sourceSharingAssurance: "same_worker_profile_only",
      knownSourceBytes: 0,
      unknownSourceCount: 2,
      activeCheckpointReserveBytes: activeReserve,
      safetyReserveBytes: 2_147_483_648,
      decision: "confirmation_required",
    });
    expect(preflight.outputEstimatedBytes).toBe(
      preflight.items.reduce((sum, item) => sum + item.outputEstimatedBytes, 0),
    );
    expect(preflight.knownRequiredBytes).toBe(
      preflight.outputEstimatedBytes +
        preflight.promotionReserveBytes +
        activeReserve +
        ExportStorageSafetyReserveBytes,
    );
    expect(JSON.stringify(preflight)).not.toMatch(
      /preflight-secret|youtube\.com|source-a|source-b|localPath/u,
    );
  });

  it("blocks when the known floor misses by one and requires confirmation at equality for unknown sources", async () => {
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    const output = estimateOutputPackageBytes(
      candidate.selection.exportEndMs - candidate.selection.exportStartMs,
      preview("confirmed_english").snapshot.settings,
    );
    const knownFloor = output * 2 + ExportStorageSafetyReserveBytes;
    const insufficient = serviceFixture([candidate], {
      availableBytes: knownFloor - 1,
    });
    const exact = serviceFixture([candidate], { availableBytes: knownFloor });
    const request = {
      clipIds: [candidate.id],
      settingsSelection: {
        base: "application_default" as const,
        overrides: {},
      },
    };

    expect(
      (
        await insufficient.prepare({
          projectId,
          authorization: "Bearer test",
          request,
        })
      ).decision,
    ).toBe("insufficient");
    expect(
      (
        await exact.prepare({
          projectId,
          authorization: "Bearer test",
          request,
        })
      ).decision,
    ).toBe("confirmation_required");
  });

  it("preserves unknown and mixed native-language provenance", async () => {
    const projectId = randomUUID();
    const unknown = clip(projectId, "source-und", 1);
    const mixed = clip(projectId, "source-mul", 2);
    if (
      unknown.languageEvidence?.schemaVersion !== 2 ||
      mixed.languageEvidence?.schemaVersion !== 2
    ) {
      throw new Error("Expected v2 language evidence fixtures");
    }
    unknown.languageEvidence.native.language = "und";
    mixed.languageEvidence.native.language = "mul";
    const service = serviceFixture([unknown, mixed], {
      availableBytes: Number.MAX_SAFE_INTEGER,
    });

    const preflight = await service.prepare({
      projectId,
      authorization: "Bearer test",
      request: {
        clipIds: [unknown.id, mixed.id],
        settingsSelection: { base: "application_default", overrides: {} },
      },
    });

    expect(
      Object.fromEntries(
        preflight.items.map((item) => [item.clipId, item.sourceLanguageClass]),
      ),
    ).toEqual({ [unknown.id]: "unknown", [mixed.id]: "mixed" });
  });

  it("does not submit an unknown source without confirmation", async () => {
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    const createIndividual = vi.fn(async () => {
      throw new Error("createIndividual should not be called");
    });
    const service = serviceFixture([candidate], {
      availableBytes: Number.MAX_SAFE_INTEGER,
      createIndividual,
    });
    const request = {
      clipIds: [candidate.id],
      settingsSelection: {
        base: "application_default" as const,
        overrides: {},
      },
    };
    const preflight = await service.prepare({
      projectId,
      authorization: "Bearer test",
      request,
    });

    await expect(
      service.submit({
        projectId,
        authorization: "Bearer test",
        request: {
          ...request,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: false,
          sourceRights: rightsFor([candidate]),
        },
      }),
    ).rejects.toMatchObject({
      code: "export_storage_unknown_confirmation_required",
    });
    expect(createIndividual).not.toHaveBeenCalled();
  });

  it("replays one deterministic batch command across diagnostic origins", async () => {
    const projectId = randomUUID();
    const clips = [
      clip(projectId, "source-a", 1),
      clip(projectId, "source-b", 2),
    ];
    const batchId = randomUUID();
    const createBatch = vi.fn(
      async ({ command }: { command: CreateLoggedExportBatchRequest }) => {
        for (const candidate of clips) {
          candidate.exportStatus = "queued";
          candidate.version += 1;
        }
        return batchFixture(projectId, batchId, command);
      },
    );
    const service = serviceFixture(clips, {
      availableBytes: Number.MAX_SAFE_INTEGER,
      createBatch,
    });
    const request = {
      clipIds: clips.map((candidate) => candidate.id).toReversed(),
      settingsSelection: {
        base: "application_default" as const,
        overrides: {},
      },
    };
    const preflight = await service.prepare({
      projectId,
      authorization: "Bearer test",
      request,
    });
    const submit = () =>
      service.submit({
        projectId,
        authorization: "Bearer test",
        request: {
          ...request,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: true,
          sourceRights: rightsFor(clips),
        },
      });

    await expect(submit()).resolves.toMatchObject({
      kind: "batch",
      batch: { id: batchId },
    });
    await expect(submit()).resolves.toMatchObject({
      kind: "batch",
      batch: { id: batchId },
    });
    await expect(
      service.submit({
        projectId,
        authorization: "Bearer test",
        requestOrigin: "authoring_build",
        request: {
          ...request,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: true,
          sourceRights: rightsFor(clips),
        },
      }),
    ).resolves.toMatchObject({ kind: "batch", batch: { id: batchId } });
    expect(createBatch).toHaveBeenCalledTimes(3);
    const first = createBatch.mock.calls[0]![0].command;
    const second = createBatch.mock.calls[1]![0].command;
    expect(second).toEqual(first);
    expect(
      first.items.every((item) => item.export.requestOrigin === "clip_library"),
    ).toBe(true);
    expect(first.idempotencyKey).toBe(
      `clip-library:${preflight.preflightFingerprint}`,
    );
    const authoring = createBatch.mock.calls[2]![0].command;
    expect(authoring.idempotencyKey).toBe(first.idempotencyKey);
    expect(
      authoring.items.every(
        (item) => item.export.requestOrigin === "authoring_build",
      ),
    ).toBe(true);
  });

  it("preflights an explicit completed-version re-export and keeps its identity in replay", async () => {
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    candidate.exportStatus = "complete";
    const artifactVersionId = randomUUID();
    const createReexport = vi.fn(async ({ command }) =>
      exportRequestFixture(candidate, command),
    );
    const service = serviceFixture([candidate], {
      availableBytes: Number.MAX_SAFE_INTEGER,
      createReexport,
    });
    const request = {
      clipIds: [candidate.id],
      reexportArtifactVersionId: artifactVersionId,
      settingsSelection: {
        base: "application_default" as const,
        overrides: {},
      },
    };
    const preflight = await service.prepare({
      projectId,
      authorization: "Bearer test",
      request,
    });
    const submit = () =>
      service.submit({
        projectId,
        authorization: "Bearer test",
        request: {
          ...request,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: true,
          sourceRights: rightsFor([candidate]),
        },
      });
    await expect(submit()).resolves.toMatchObject({ kind: "individual" });
    await expect(submit()).resolves.toMatchObject({ kind: "individual" });
    expect(createReexport).toHaveBeenCalledTimes(2);
    expect(createReexport.mock.calls[0]![0]).toMatchObject({
      artifactVersionId,
      command: { requestOrigin: "clip_library" },
    });
    expect(createReexport.mock.calls[1]![0].command).toEqual(
      createReexport.mock.calls[0]![0].command,
    );
  });

  it("rejects mismatched exact-source rights before creating cloud work", async () => {
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    const createIndividual = vi.fn();
    const service = serviceFixture([candidate], {
      availableBytes: Number.MAX_SAFE_INTEGER,
      createIndividual,
    });
    const request = {
      clipIds: [candidate.id],
      settingsSelection: {
        base: "application_default" as const,
        overrides: {},
      },
    };
    const preflight = await service.prepare({
      projectId,
      authorization: "Bearer test",
      request,
    });

    await expect(
      service.submit({
        projectId,
        authorization: "Bearer test",
        request: {
          ...request,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: true,
          sourceRights: [
            {
              clipId: candidate.id,
              sourceRights: {
                schemaVersion: 1,
                source: "youtube",
                youtubeVideoId: "different-source",
                confirmation: "authorized_to_process",
                disclosureVersion: 1,
              },
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "export_source_rights_mismatch" });
    expect(createIndividual).not.toHaveBeenCalled();
  });

  it("rechecks remaining bytes after acquisition without double-counting the source", async () => {
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    if (candidate.selection.selectionType === "player_time_range") {
      throw new Error("This storage fixture requires a transcript selection.");
    }
    const selection = candidate.selection;
    const snapshot = preview("confirmed_english").snapshot;
    const output = estimateOutputPackageBytes(
      candidate.selection.exportEndMs - candidate.selection.exportStartMs,
      snapshot.settings,
    );
    const required = output * 2 + ExportStorageSafetyReserveBytes;
    const guard = createPostAcquisitionExportStorageGuard({
      availableBytes: async () => required,
      activeCheckpointReserveBytes: async () => 0,
    });
    const request = {
      id: randomUUID(),
      jobId: randomUUID(),
      mode: "logged" as const,
      requestOrigin: "clip_library" as const,
      projectId,
      clipId: candidate.id,
      video: candidate.video,
      selection,
      sourceLanguageClass: "confirmed_english" as const,
      preset: {
        presetVersion: 1,
        name: "Editing MP4",
        settings: snapshot.settings,
      },
      resolvedSettingsSnapshot: snapshot,
      state: "processing" as const,
      createdAt: now,
      updatedAt: now,
    };

    const reservation = await guard.assertCanRender(request, 9_000_000_000);
    reservation.release();
    const blocked = createPostAcquisitionExportStorageGuard({
      availableBytes: async () => required - 1,
      activeCheckpointReserveBytes: async () => 0,
    });
    await expect(blocked.assertCanRender(request, 1)).rejects.toMatchObject({
      code: "export_storage_insufficient_after_acquisition",
    });

    const largeRequest = {
      ...request,
      selection: {
        ...selection,
        transcriptEndMs: 3_599_000,
        exportEndMs: 3_600_000,
      },
    };
    const largeOutput = estimateOutputPackageBytes(
      3_600_000,
      snapshot.settings,
    );
    expect(largeOutput).toBeGreaterThan(ExportStorageSafetyReserveBytes);
    const promotionPeak = largeOutput * 2 + ExportStorageSafetyReserveBytes;
    const largeReservation = await createPostAcquisitionExportStorageGuard({
      availableBytes: async () => promotionPeak,
      activeCheckpointReserveBytes: async () => 0,
    }).assertCanRender(largeRequest, 1);
    largeReservation.release();
    await expect(
      createPostAcquisitionExportStorageGuard({
        availableBytes: async () => promotionPeak - 1,
        activeCheckpointReserveBytes: async () => 0,
      }).assertCanRender(largeRequest, 1),
    ).rejects.toMatchObject({
      code: "export_storage_insufficient_after_acquisition",
    });

    const sharedGuard = createPostAcquisitionExportStorageGuard({
      availableBytes: async () => required,
      activeCheckpointReserveBytes: async () => 0,
    });
    const firstSibling = await sharedGuard.assertCanRender(request, 1);
    await expect(
      sharedGuard.assertCanRender(
        { ...request, id: randomUUID(), jobId: randomUUID() },
        1,
      ),
    ).rejects.toMatchObject({
      code: "export_storage_insufficient_after_acquisition",
    });
    firstSibling.release();
    const secondSibling = await sharedGuard.assertCanRender(
      { ...request, id: randomUUID(), jobId: randomUUID() },
      1,
    );
    secondSibling.release();
  });
});

describe("local original classification on candidate lookup failure", () => {
  const expectedError = {
    statusCode: 409,
    code: "local_original_relink_required",
    message:
      "The original video file for this clip can't be found on this Mac. Relink it, then export again.",
  };

  function fixture() {
    const projectId = randomUUID();
    const candidate = clip(projectId, "source-a", 1);
    candidate.id = "00000000-0000-4000-8000-000000000002";
    const authorization = "Bearer test";
    const lookup = { projectId, clipId: candidate.id, authorization };
    const controller = new AbortController();
    const input = {
      signal: controller.signal,
      projectId,
      authorization,
      request: {
        clipIds: [candidate.id],
        settingsSelection: {
          base: "application_default" as const,
          overrides: {},
        },
      },
    };
    const error = Object.assign(new Error("candidate not found"), {
      statusCode: 404,
    });
    const getClip = vi.fn(
      async (_lookup: typeof lookup): Promise<ClipCandidate> => {
        throw error;
      },
    );
    const checkLocalClipOriginal = vi.fn(
      async (
        _lookup: typeof lookup & { signal: AbortSignal },
      ): Promise<LocalClipOriginalResult> => ({
        kind: "relink_required",
      }),
    );
    const deps = {
      getClip,
      previewSettings: vi.fn(async () => preview("foreign")),
      estimateSourceBytes: vi.fn(async () => undefined),
      capacity: {
        availableBytes: vi.fn(async () => Number.MAX_SAFE_INTEGER),
        activeCheckpointReserveBytes: vi.fn(async () => 0),
      },
      createIndividual: vi.fn(async () => {
        throw new Error("unexpected individual creation");
      }),
      createBatch: vi.fn(async () => {
        throw new Error("unexpected batch creation");
      }),
      createReexport: vi.fn(async () => {
        throw new Error("unexpected reexport creation");
      }),
    };
    const service = new ClipLibraryExportOperationService({
      ...deps,
      checkLocalClipOriginal,
    });
    function expectNoLaterWork() {
      expect(deps.previewSettings).not.toHaveBeenCalled();
      expect(deps.estimateSourceBytes).not.toHaveBeenCalled();
      expect(deps.capacity.availableBytes).not.toHaveBeenCalled();
      expect(deps.capacity.activeCheckpointReserveBytes).not.toHaveBeenCalled();
      expect(deps.createIndividual).not.toHaveBeenCalled();
      expect(deps.createBatch).not.toHaveBeenCalled();
      expect(deps.createReexport).not.toHaveBeenCalled();
    }
    return {
      candidate,
      controller,
      input,
      lookup,
      error,
      getClip,
      checkLocalClipOriginal,
      deps,
      service,
      expectNoLaterWork,
    };
  }

  it("reports the fixed relink error for a missing original", async () => {
    const f = fixture();
    const result = f.service.prepare(f.input);
    await expect(result).rejects.toBeInstanceOf(
      ClipLibraryExportOperationError,
    );
    await expect(result).rejects.toMatchObject(expectedError);
    expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
      ...f.lookup,
      signal: f.input.signal,
    });
    f.expectNoLaterWork();
  });

  it.each(["clip_library", "authoring"] as const)(
    "preserves the fixed relink error through the %s preflight route without leaking provider text",
    async (operation) => {
      const f = fixture();
      let routeSignal: AbortSignal | undefined;
      const app = createLocalAgent({
        prepareClipLibraryExport: (input) => {
          routeSignal = input.signal;
          return f.service.prepare(input);
        },
        prepareAuthoringExport: (input) => {
          routeSignal = input.signal;
          return f.service.prepare({
            ...input,
            requestOrigin: "authoring_build",
          });
        },
      });
      const url =
        operation === "clip_library"
          ? `/api/projects/${f.input.projectId}/clip-library/export-preflight`
          : `/api/authoring/projects/${f.input.projectId}/export-preflight`;
      const inject = (authorization?: string) =>
        app.inject({
          method: "POST",
          url,
          payload: f.input.request,
          ...(authorization && { headers: { authorization } }),
        });
      try {
        expect((await inject()).statusCode).toBe(401);
        expect(f.getClip).not.toHaveBeenCalled();
        expect(f.checkLocalClipOriginal).not.toHaveBeenCalled();

        const response = await inject(f.input.authorization);
        expect(response.statusCode).toBe(expectedError.statusCode);
        expect(response.json()).toMatchObject({
          error: {
            code: expectedError.code,
            message: expectedError.message,
            retryable: false,
          },
          operationFailure: {
            operation,
            failureClass: "conflict",
            retryable: false,
          },
        });
        expect(f.getClip).toHaveBeenCalledExactlyOnceWith(f.lookup);
        expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
          ...f.lookup,
          signal: routeSignal,
        });
        expect(routeSignal).toBeInstanceOf(AbortSignal);

        const privateText = "Bearer secret /private/original.mp4";
        f.checkLocalClipOriginal.mockRejectedValueOnce(
          Object.assign(new Error(privateText), {
            statusCode: 409,
            code: expectedError.code,
          }),
        );
        const untrusted = await inject(f.input.authorization);
        expect(untrusted.statusCode).toBe(409);
        expect(untrusted.json().error).toEqual({
          code: expectedError.code,
          message: expectedError.message,
          retryable: false,
        });
        expect(untrusted.body).not.toContain(privateText);

        f.getClip.mockRejectedValueOnce(
          Object.assign(new Error(privateText), {
            statusCode: 409,
            code: "unrecognized_provider_code",
          }),
        );
        const unrelated = await inject(f.input.authorization);
        expect(unrelated.statusCode).toBe(409);
        expect(unrelated.json().error).toEqual({
          code: "conflict",
          message: "The operation conflicts with current durable state.",
          retryable: false,
        });
        expect(unrelated.body).not.toContain(privateText);
        expect(f.checkLocalClipOriginal).toHaveBeenCalledTimes(2);
        f.expectNoLaterWork();
      } finally {
        await app.close();
      }
    },
  );

  function verified(f: ReturnType<typeof fixture>) {
    return {
      kind: "available" as const,
      id: f.candidate.id,
      projectId: f.input.projectId,
      sourceId: randomUUID(),
      sha256: "a".repeat(64),
      startMs: 1000,
      endMs: 3000,
    };
  }

  it("costs verified Authoring ranges once per output without acquiring the original", async () => {
    const f = fixture();
    const original = verified(f);
    const otherId = randomUUID();
    f.checkLocalClipOriginal.mockImplementation(async ({ clipId }) => ({
      ...original,
      id: clipId,
    }));
    const input = {
      ...f.input,
      requestOrigin: "authoring_build" as const,
      request: { ...f.input.request, clipIds: [original.id, otherId] },
    };
    const result = await f.service.prepare(input);
    expect(result).toMatchObject({
      decision: "ready",
      uniqueSourceCount: 1,
      knownSourceBytes: 0,
      unknownSourceCount: 0,
    });
    expect(result.items.map((item) => item.clipId)).toEqual(
      input.request.clipIds.toSorted(),
    );
    expect(result.outputEstimatedBytes).toBe(
      2 *
        estimateOutputPackageBytes(2000, preview("unknown").snapshot.settings),
    );
    expect(f.deps.estimateSourceBytes).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(original.sha256);
    original.startMs++;
    original.endMs++;
    expect((await f.service.prepare(input)).preflightFingerprint).not.toBe(
      result.preflightFingerprint,
    );
  });

  it("keeps acquisition and confirmation for the candidate in a mixed Authoring selection", async () => {
    const f = fixture();
    const local = verified(f);
    const candidate = clip(f.input.projectId, "source-b", 2);
    f.getClip.mockImplementation(async ({ clipId }) => {
      if (clipId === candidate.id) return candidate;
      throw f.error;
    });
    f.checkLocalClipOriginal.mockResolvedValue(local);
    const result = await f.service.prepare({
      ...f.input,
      requestOrigin: "authoring_build",
      request: { ...f.input.request, clipIds: [local.id, candidate.id] },
    });
    expect(result).toMatchObject({
      decision: "confirmation_required",
      uniqueSourceCount: 2,
      unknownSourceCount: 1,
    });
    expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
      ...f.lookup,
      signal: f.input.signal,
    });
    expect(f.deps.estimateSourceBytes).toHaveBeenCalledExactlyOnceWith(
      candidate,
    );
  });

  it.each(["not_local", "available"] as const)(
    "preserves the original 404 identity when the classifier returns %s",
    async (classification) => {
      const f = fixture();
      f.checkLocalClipOriginal.mockResolvedValue(
        classification === "available" ? verified(f) : { kind: classification },
      );
      await expect(f.service.prepare(f.input)).rejects.toBe(f.error);
      expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
        ...f.lookup,
        signal: f.input.signal,
      });
      f.expectNoLaterWork();
    },
  );

  it.each([401, 403, 503, "404", undefined])(
    "does not classify candidate failures with status %s",
    async (statusCode) => {
      const f = fixture();
      const failure = Object.assign(new Error("candidate not found"), {
        statusCode,
      });
      f.getClip.mockRejectedValue(failure);
      await expect(f.service.prepare(f.input)).rejects.toBe(failure);
      expect(f.checkLocalClipOriginal).not.toHaveBeenCalled();
      f.expectNoLaterWork();
    },
  );

  it("preserves the original 404 without a configured classifier", async () => {
    const f = fixture();
    const service = new ClipLibraryExportOperationService(f.deps);
    await expect(service.prepare(f.input)).rejects.toBe(f.error);
    f.expectNoLaterWork();
  });

  it("propagates classifier failure without converting it to relink", async () => {
    const f = fixture();
    const failure = Object.assign(new Error("classifier denied"), {
      statusCode: 403,
    });
    f.checkLocalClipOriginal.mockRejectedValue(failure);
    await expect(f.service.prepare(f.input)).rejects.toBe(failure);
    f.expectNoLaterWork();
  });

  it("never classifies a valid candidate", async () => {
    const f = fixture();
    f.getClip.mockResolvedValue(f.candidate);
    const result = await f.service.prepare(f.input);
    expect(result.items).toHaveLength(1);
    expect(f.checkLocalClipOriginal).not.toHaveBeenCalled();
    expect(f.deps.previewSettings).toHaveBeenCalledTimes(1);
  });

  it("checks every selected candidate before any later preflight work", async () => {
    const f = fixture();
    const valid = clip(f.input.projectId, "source-b", 2);
    valid.id = "00000000-0000-4000-8000-000000000001";
    f.getClip.mockImplementation(async ({ clipId }) => {
      if (clipId === valid.id) return valid;
      throw f.error;
    });
    await expect(
      f.service.prepare({
        ...f.input,
        request: { ...f.input.request, clipIds: [f.candidate.id, valid.id] },
      }),
    ).rejects.toMatchObject(expectedError);
    expect(f.getClip.mock.calls).toEqual([
      [{ ...f.lookup, clipId: valid.id }],
      [f.lookup],
    ]);
    expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
      ...f.lookup,
      signal: f.input.signal,
    });
    f.expectNoLaterWork();
  });

  it("refuses submission when a previously valid candidate now needs relink", async () => {
    const f = fixture();
    f.getClip.mockResolvedValueOnce(f.candidate);
    const preflight = await f.service.prepare(f.input);
    vi.clearAllMocks();
    await expect(
      f.service.submit({
        ...f.input,
        request: {
          ...f.input.request,
          expectedPreflightFingerprint: preflight.preflightFingerprint,
          confirmUnknownSourceSizes: true,
          sourceRights: rightsFor([f.candidate]),
        },
      }),
    ).rejects.toMatchObject(expectedError);
    expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
      ...f.lookup,
      signal: f.input.signal,
    });
    f.expectNoLaterWork();
  });
  it.each(["clip_library", "authoring_build"] as const)(
    "passes the same cancellation signal through %s prepare and submit rebuild",
    async (requestOrigin) => {
      for (const operation of ["prepare", "submit"] as const) {
        const f = fixture();
        const reason = new Error("caller disconnected");
        f.checkLocalClipOriginal.mockImplementation(async ({ signal }) => {
          expect(signal).toBe(f.input.signal);
          f.controller.abort(reason);
          return verified(f);
        });
        const input = { ...f.input, requestOrigin };
        const pending =
          operation === "prepare"
            ? f.service.prepare(input)
            : f.service.submit({
                ...input,
                request: {
                  ...input.request,
                  expectedPreflightFingerprint: "a".repeat(64),
                  confirmUnknownSourceSizes: true,
                  sourceRights: rightsFor([f.candidate]),
                },
              });
        await expect(pending).rejects.toBe(reason);
        expect(f.checkLocalClipOriginal).toHaveBeenCalledExactlyOnceWith({
          ...f.lookup,
          signal: f.input.signal,
        });
        f.expectNoLaterWork();
      }
    },
  );

  it("does not start a local check when the candidate lookup outlives the caller", async () => {
    const f = fixture();
    const reason = new Error("caller disconnected before candidate lookup");
    f.getClip.mockImplementation(async () => {
      f.controller.abort(reason);
      throw f.error;
    });
    await expect(f.service.prepare(f.input)).rejects.toBe(reason);
    expect(f.checkLocalClipOriginal).not.toHaveBeenCalled();
    f.expectNoLaterWork();
  });
});

function rightsFor(clips: readonly ClipCandidate[]) {
  return clips.map((candidate) => ({
    clipId: candidate.id,
    sourceRights: {
      schemaVersion: 1 as const,
      source: "youtube" as const,
      youtubeVideoId: candidate.video.youtubeVideoId,
      confirmation: "authorized_to_process" as const,
      disclosureVersion: 1,
    },
  }));
}

const now = "2026-08-22T20:00:00.000Z";

function serviceFixture(
  clips: ClipCandidate[],
  options: {
    availableBytes: number;
    activeReserve?: number;
    capacity?: ExportStorageCapacityProvider;
    createIndividual?: (input: {
      projectId: string;
      clipId: string;
      authorization: string;
      command: CreateClipExportRequest;
    }) => Promise<ExportRequest>;
    createBatch?: (input: {
      projectId: string;
      authorization: string;
      command: CreateLoggedExportBatchRequest;
    }) => Promise<LoggedExportBatch>;
    createReexport?: (input: {
      projectId: string;
      clipId: string;
      artifactVersionId: string;
      authorization: string;
      command: CreateClipExportRequest;
    }) => Promise<ExportRequest>;
  },
) {
  return new ClipLibraryExportOperationService({
    getClip: async ({ clipId }) => clips.find((item) => item.id === clipId)!,
    previewSettings: async ({ sourceLanguageClass }) =>
      preview(sourceLanguageClass),
    createIndividual:
      options.createIndividual ??
      (async () => {
        throw new Error("createIndividual is not configured");
      }),
    ...(options.createReexport
      ? { createReexport: options.createReexport }
      : {}),
    createBatch:
      options.createBatch ??
      (async () => {
        throw new Error("createBatch is not configured");
      }),
    capacity: options.capacity ?? {
      availableBytes: async () => options.availableBytes,
      activeCheckpointReserveBytes: async () => options.activeReserve ?? 0,
    },
    now: () => new Date(now),
  });
}

function preview(sourceLanguageClass: ExportSourceLanguageClass) {
  return resolveExportSettings({
    context: "logged",
    sourceLanguageClass,
    useApplicationDefault: true,
    resolvedAt: now,
  });
}

function clip(
  projectId: string,
  source: string,
  ordinal: number,
): ClipCandidate {
  const nativeTrackId = randomUUID();
  const englishTrackId = randomUUID();
  return {
    id: randomUUID(),
    projectId,
    catalogVideoId: randomUUID(),
    video: {
      youtubeVideoId: source,
      canonicalUrl: `https://www.youtube.com/watch?v=${source}`,
      title: `Clip ${ordinal}`,
      sourceLanguage: "es",
    },
    selection: {
      trackId: nativeTrackId,
      transcriptVersion: 1,
      firstSegmentId: randomUUID(),
      lastSegmentId: randomUUID(),
      transcriptStartMs: 1_000,
      transcriptEndMs: 11_000,
      exportStartMs: 0,
      exportEndMs: 12_000,
      text: `Selection ${ordinal}`,
      timingPrecision: "cue",
    },
    languageEvidence: {
      schemaVersion: 2,
      native: {
        role: "native",
        language: "es",
        text: "Texto",
        trackId: nativeTrackId,
        trackVersion: 1,
        timingPrecision: "cue",
      },
      english: {
        role: "english",
        language: "en",
        text: "Text",
        trackId: englishTrackId,
        trackVersion: 1,
        sourceTrackId: nativeTrackId,
        timingPrecision: "cue",
      },
    },
    englishText: "Text",
    originalText: "Texto",
    notes: "private note",
    tags: ["private-tag"],
    researchStatus: "candidate",
    exportStatus: "not_requested",
    createdBy: randomUUID(),
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function exportRequestFixture(
  candidate: ClipCandidate,
  command: CreateClipExportRequest,
): ExportRequest {
  const snapshot = preview(command.sourceLanguageClass).snapshot;
  return {
    id: randomUUID(),
    jobId: randomUUID(),
    mode: "logged",
    requestOrigin: "clip_library",
    projectId: candidate.projectId,
    clipId: candidate.id,
    video: candidate.video,
    selection: candidate.selection,
    sourceLanguageClass: command.sourceLanguageClass,
    ...(command.subtitleTracks
      ? { subtitleTracks: command.subtitleTracks }
      : {}),
    preset: {
      presetVersion: 1,
      name: "Editing MP4",
      settings: snapshot.settings,
    },
    resolvedSettingsSnapshot: snapshot,
    state: "queued",
    createdAt: now,
    updatedAt: now,
  };
}

function batchFixture(
  projectId: string,
  batchId: string,
  command: CreateLoggedExportBatchRequest,
): LoggedExportBatch {
  return {
    id: batchId,
    projectId,
    createdAt: now,
    summary: {
      total: command.items.length,
      queued: command.items.length,
      claimed: 0,
      processing: 0,
      needsUserAction: 0,
      complete: 0,
      failed: 0,
      canceled: 0,
      status: "active",
    },
    items: command.items.map((item, ordinal) => ({
      id: randomUUID(),
      batchId,
      ordinal,
      clipId: item.clipId,
      rootRequestId: randomUUID(),
      currentRequest: {
        id: randomUUID(),
        jobId: randomUUID(),
        state: "queued",
      },
    })),
  };
}
