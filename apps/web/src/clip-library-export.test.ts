import { describe, expect, it, vi } from "vitest";
import {
  ExportStoragePreflightSchema,
  ExportStorageSafetyReserveBytes,
  type ExportSettingsSelection,
} from "@research-video/contracts";
import { resolveExportSettings } from "@research-video/export-settings";
import {
  buildClipLibraryExportBody,
  exactPreflightItems,
  prepareClipLibraryExport,
  submitClipLibraryExport,
  clipLibraryPresetOptions,
  clipExportStatusLabel,
} from "./clip-library-export.ts";

const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
const projectId = id(1);
const first = id(2);
const second = id(3);
const artifactVersionId = id(4);
const now = "2026-11-20T12:00:00.000Z";
const settingsSelection: ExportSettingsSelection = {
  base: "context_default",
  overrides: {},
};
const command = { clipIds: [first], settingsSelection };
const clip = (clipId: string, youtubeVideoId = "abcdefghijk") => ({
  id: clipId,
  projectId,
  video: { youtubeVideoId },
});
function preflight(ids = [first], unknown = 0, insufficient = false) {
  const preview = resolveExportSettings({
    context: "logged",
    sourceLanguageClass: "foreign",
    useApplicationDefault: true,
    resolvedAt: now,
  });
  const outputEstimatedBytes = 100 * ids.length;
  const knownRequiredBytes =
    ExportStorageSafetyReserveBytes + 100 + 2 * outputEstimatedBytes;
  return ExportStoragePreflightSchema.parse({
    schemaVersion: 1,
    projectId,
    preflightFingerprint: "a".repeat(64),
    checkedAt: now,
    availableBytes: insufficient ? 0 : knownRequiredBytes + 100,
    uniqueSourceCount: 1,
    sourceSharingAssurance: "same_worker_profile_only",
    knownSourceBytes: 100,
    unknownSourceCount: unknown,
    outputEstimatedBytes,
    promotionReserveBytes: outputEstimatedBytes,
    activeCheckpointReserveBytes: 0,
    safetyReserveBytes: ExportStorageSafetyReserveBytes,
    knownRequiredBytes,
    decision: insufficient
      ? "insufficient"
      : unknown
        ? "confirmation_required"
        : "ready",
    items: ids.map((clipId) => ({
      clipId,
      sourceLanguageClass: "foreign",
      resolvedSettingsSnapshot: preview.snapshot,
      outputEstimatedBytes: 100,
    })),
  });
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });
const rights = (clipId: string, youtubeVideoId: string) => ({
  clipId,
  sourceRights: {
    schemaVersion: 1,
    source: "youtube",
    youtubeVideoId,
    confirmation: "authorized_to_process",
    disclosureVersion: 1,
  },
});
const receipt = (request = command, evidence = preflight()) => ({
  projectId,
  authorization: "test-auth",
  command: request,
  preflight: evidence,
});
const input = {
  projectId,
  authorization: "test-auth",
  command,
  clips: [clip(first)],
  review: receipt(),
  confirmUnknownSources: false,
  sourceRightsConfirmed: true,
};

describe("shared local Clip Library export protocol", () => {
  it("POSTs exactly the existing preflight command and preserves its scope", async () => {
    const transport = vi.fn(async () => json(preflight()));
    const result = await prepareClipLibraryExport(
      { projectId, authorization: "test-auth", command },
      transport,
    );
    expect(result).toEqual({ kind: "review", review: receipt() });
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "local",
      `/api/projects/${projectId}/clip-library/export-preflight`,
      {
        method: "POST",
        body: JSON.stringify({
          clipIds: [first],
          settingsSelection: { base: "context_default", overrides: {} },
        }),
      },
      "test-auth",
    );
  });

  it("keeps the exact literal single-clip body", () => {
    expect(buildClipLibraryExportBody(input)).toEqual({
      clipIds: [first],
      settingsSelection: { base: "context_default", overrides: {} },
      expectedPreflightFingerprint: "a".repeat(64),
      confirmUnknownSourceSizes: false,
      sourceRights: [rights(first, "abcdefghijk")],
    });
  });

  it("preserves sorted batch selection and the preflight's rights order", () => {
    const batchCommand = { clipIds: [second, first], settingsSelection };
    expect(
      buildClipLibraryExportBody({
        ...input,
        command: batchCommand,
        clips: [clip(first), clip(second, "12345678901")],
        review: receipt(batchCommand, preflight([second, first])),
      }),
    ).toEqual({
      clipIds: [first, second],
      settingsSelection: { base: "context_default", overrides: {} },
      expectedPreflightFingerprint: "a".repeat(64),
      confirmUnknownSourceSizes: false,
      sourceRights: [
        rights(second, "12345678901"),
        rights(first, "abcdefghijk"),
      ],
    });
  });

  it("preserves the explicit reexport key on both calls and forwards confirmation", async () => {
    const reexport = {
      ...command,
      reexportArtifactVersionId: artifactVersionId,
    };
    const evidence = preflight([first], 1);
    const transport = vi.fn(async () => json(evidence));
    const result = await prepareClipLibraryExport(
      { projectId, authorization: "test-auth", command: reexport },
      transport,
    );
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "local",
      `/api/projects/${projectId}/clip-library/export-preflight`,
      { method: "POST", body: JSON.stringify(reexport) },
      "test-auth",
    );
    if (result.kind !== "review") throw new Error("Expected review");
    expect(
      buildClipLibraryExportBody({
        ...input,
        command: reexport,
        review: result.review,
        confirmUnknownSources: true,
      }),
    ).toEqual({
      clipIds: [first],
      settingsSelection: { base: "context_default", overrides: {} },
      reexportArtifactVersionId: artifactVersionId,
      expectedPreflightFingerprint: "a".repeat(64),
      confirmUnknownSourceSizes: true,
      sourceRights: [rights(first, "abcdefghijk")],
    });
  });

  it("requires exactly the reviewed project and set, never merely the same count", () => {
    const p = preflight();
    expect(exactPreflightItems(projectId, [first], p)).toBe(true);
    expect(exactPreflightItems(id(9), [first], p)).toBe(false);
    expect(exactPreflightItems(projectId, [], p)).toBe(false);
    expect(exactPreflightItems(projectId, [first, first], p)).toBe(false);
    expect(exactPreflightItems(projectId, [second], p)).toBe(false);
    expect(exactPreflightItems(projectId, [first, second], p)).toBe(false);
    expect(exactPreflightItems(projectId, [first], { ...p, items: [] })).toBe(
      false,
    );
    expect(
      exactPreflightItems(projectId, [first], {
        ...p,
        items: [...p.items, ...p.items],
      }),
    ).toBe(false);
  });

  it.each([
    { projectId: id(9) },
    { authorization: "different-auth" },
    { command: { ...command, clipIds: [second] } },
    {
      command: {
        ...command,
        settingsSelection: {
          base: "application_default" as const,
          overrides: {},
        },
      },
    },
    { command: { ...command, reexportArtifactVersionId: artifactVersionId } },
    { clips: [] },
    { clips: [clip(second)] },
    { clips: [clip(first), clip(first)] },
    { clips: [{ ...clip(first), projectId: id(9) }] },
    { sourceRightsConfirmed: false },
    { review: receipt(command, preflight([first], 1)) },
    { review: receipt(command, preflight([first], 0, true)) },
  ])(
    "refuses unreviewed or mismatched submissions without any POST %#",
    async (change) => {
      const transport = vi.fn(async () => json({}));
      await expect(
        submitClipLibraryExport({ ...input, ...change }, transport),
      ).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it("preserves relink, ordinary API errors, malformed JSON and scope failures", async () => {
    const args = { projectId, authorization: "test-auth", command };
    const error = (code: string) => ({
      error: { code, message: "Original API message", retryable: false },
    });
    await expect(
      prepareClipLibraryExport(args, async () =>
        json(error("local_original_relink_required"), 409),
      ),
    ).resolves.toEqual({
      kind: "relink",
      message: { kind: "local_original_relink_required" },
    });
    await expect(
      prepareClipLibraryExport(args, async () => json(error("conflict"), 409)),
    ).rejects.toThrow("Original API message");
    await expect(
      prepareClipLibraryExport(
        args,
        async () => new Response("not JSON", { status: 500 }),
      ),
    ).rejects.toThrow("Unable to preflight export.");
    await expect(
      prepareClipLibraryExport(args, async () => json(preflight([second]))),
    ).rejects.toThrow("did not match");
    await expect(
      prepareClipLibraryExport(args, async () => json({})),
    ).rejects.toThrow();
  });

  it("uses the exact local submission endpoint and rejects malformed receipts without retry", async () => {
    const transport = vi.fn(async () => json({}));
    await expect(submitClipLibraryExport(input, transport)).rejects.toThrow();
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "local",
      `/api/projects/${projectId}/clip-library/exports`,
      {
        method: "POST",
        body: JSON.stringify({
          clipIds: [first],
          settingsSelection: { base: "context_default", overrides: {} },
          expectedPreflightFingerprint: "a".repeat(64),
          confirmUnknownSourceSizes: false,
          sourceRights: [rights(first, "abcdefghijk")],
        }),
      },
      "test-auth",
    );
    await expect(
      submitClipLibraryExport(input, async () =>
        json(
          {
            error: {
              code: "conflict",
              message: "Stale receipt",
              retryable: false,
            },
          },
          409,
        ),
      ),
    ).rejects.toThrow("Stale receipt");
  });

  it("accepts only an exact, schema-valid individual or reexport receipt", async () => {
    const settings = preflight().items[0]!.resolvedSettingsSnapshot.settings;
    const individual = {
      kind: "individual",
      request: {
        id: id(10),
        jobId: id(11),
        mode: "logged",
        projectId,
        clipId: first,
        video: {
          youtubeVideoId: "abcdefghijk",
          canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
          title: "Synthetic clip",
        },
        selection: {
          trackId: id(15),
          transcriptVersion: 1,
          firstSegmentId: id(16),
          lastSegmentId: id(17),
          transcriptStartMs: 1000,
          transcriptEndMs: 2000,
          exportStartMs: 500,
          exportEndMs: 2500,
          text: "Synthetic selection",
          timingPrecision: "cue",
        },
        sourceLanguageClass: "foreign",
        preset: { presetVersion: 1, name: "Editing MP4", settings },
        state: "queued",
        createdAt: now,
        updatedAt: now,
      },
    };
    await expect(
      submitClipLibraryExport(input, async () => json(individual, 201)),
    ).resolves.toEqual(individual);
    const reexport = {
      ...command,
      reexportArtifactVersionId: artifactVersionId,
    };
    await expect(
      submitClipLibraryExport(
        { ...input, command: reexport, review: receipt(reexport) },
        async () => json(individual, 201),
      ),
    ).resolves.toEqual(individual);
    for (const wrong of [
      { ...individual.request, projectId: id(9) },
      { ...individual.request, clipId: second },
      { ...individual.request, mode: "export_only" },
    ]) {
      await expect(
        submitClipLibraryExport(input, async () =>
          json({ kind: "individual", request: wrong }, 201),
        ),
      ).rejects.toThrow("did not match");
    }
  });

  it("accepts a batch receipt only for the exact selected set and project", async () => {
    const batchCommand = { clipIds: [first, second], settingsSelection };
    const batchInput = {
      ...input,
      command: batchCommand,
      clips: [clip(first), clip(second, "12345678901")],
      review: receipt(batchCommand, preflight([first, second])),
    };
    const batchId = id(10);
    const batch = {
      id: batchId,
      projectId,
      createdAt: now,
      summary: {
        total: 2,
        queued: 2,
        claimed: 0,
        processing: 0,
        needsUserAction: 0,
        complete: 0,
        failed: 0,
        canceled: 0,
        status: "active",
      },
      items: [second, first].map((clipId, ordinal) => ({
        id: id(20 + ordinal),
        batchId,
        ordinal,
        clipId,
        rootRequestId: id(30 + ordinal),
        currentRequest: {
          id: id(30 + ordinal),
          jobId: id(40 + ordinal),
          state: "queued",
        },
      })),
    };
    const submitted = { kind: "batch", batch };
    const transport = vi.fn(async () => json(submitted, 201));
    await expect(
      submitClipLibraryExport(batchInput, transport),
    ).resolves.toEqual(submitted);
    expect(transport).toHaveBeenCalledOnce();
    for (const wrong of [
      { ...batch, projectId: id(9) },
      {
        ...batch,
        items: [batch.items[0], { ...batch.items[1], clipId: second }],
      },
      {
        ...batch,
        items: [batch.items[0], { ...batch.items[1], clipId: id(9) }],
      },
    ]) {
      await expect(
        submitClipLibraryExport(batchInput, async () =>
          json({ kind: "batch", batch: wrong }, 201),
        ),
      ).rejects.toThrow("did not match");
    }
  });

  it("pins named project and personal presets to their exact versions", () => {
    const settings = preflight().items[0]!.resolvedSettingsSnapshot.settings;
    const preset = (
      scope: "project" | "personal",
      presetId: string,
      version: number,
    ) => ({
      id: presetId,
      scope,
      ...(scope === "project" ? { projectId } : {}),
      currentVersion: version,
      entityVersion: version,
      current: {
        presetId,
        presetVersion: version,
        name: "Synthetic " + scope,
        description: "",
        settings,
        createdBy: id(12),
        createdAt: now,
      },
      createdBy: id(12),
      createdAt: now,
      updatedAt: now,
    });
    expect(
      clipLibraryPresetOptions({
        projectPresets: [preset("project", id(13), 2)],
        personalPresets: [preset("personal", id(14), 3)],
      }).slice(2),
    ).toEqual([
      {
        key: `project:${id(13)}:2`,
        label: "Synthetic project (project v2)",
        selection: {
          base: "context_default",
          selectedPreset: {
            scope: "project",
            presetId: id(13),
            presetVersion: 2,
          },
          overrides: {},
        },
      },
      {
        key: `personal:${id(14)}:3`,
        label: "Synthetic personal (personal v3)",
        selection: {
          base: "context_default",
          selectedPreset: {
            scope: "personal",
            presetId: id(14),
            presetVersion: 3,
          },
          overrides: {},
        },
      },
    ]);
  });

  it("preserves real base preset options and all durable status distinctions", () => {
    expect(
      clipLibraryPresetOptions({ projectPresets: [], personalPresets: [] }),
    ).toEqual([
      {
        key: "context_default",
        label: "Project default",
        selection: { base: "context_default", overrides: {} },
      },
      {
        key: "application_default",
        label: "Editing MP4",
        selection: { base: "application_default", overrides: {} },
      },
    ]);
    expect(
      [
        "not_requested",
        "queued",
        "processing",
        "complete",
        "failed",
        "canceled",
        null,
      ].map((status) =>
        clipExportStatusLabel(
          status as Parameters<typeof clipExportStatusLabel>[0],
        ),
      ),
    ).toEqual([
      "Not requested",
      "Waiting",
      "Running",
      "Done",
      "Failed",
      "Canceled",
      "Unavailable",
    ]);
  });
});
