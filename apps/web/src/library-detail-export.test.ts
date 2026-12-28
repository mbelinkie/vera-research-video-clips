import { describe, expect, it, vi } from "vitest";
import {
  ClipCandidateSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  ExportStoragePreflightSchema,
  ExportStorageSafetyReserveBytes,
} from "@research-video/contracts";
import { resolveExportSettings } from "@research-video/export-settings";
import {
  desktopLibraryExportRefusal,
  createLibraryDetailExportController,
} from "./library-detail-export.tsx";

const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
const now = "2026-11-20T12:00:00.000Z";
const candidate = {
  id: id(2),
  projectId: id(1),
  catalogVideoId: id(3),
  video: { youtubeVideoId: "abcdefghijk" },
  selection: { exportStartMs: 74600, exportEndMs: 80700 },
};
const presets = [
  {
    key: "default",
    label: "Project default",
    selection: { base: "context_default" as const, overrides: {} },
  },
  {
    key: "editing",
    label: "Editing MP4",
    selection: { base: "application_default" as const, overrides: {} },
  },
];
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });
function preflight(
  decision: "ready" | "confirmation_required" | "insufficient" = "ready",
) {
  const preview = resolveExportSettings({
    context: "logged",
    sourceLanguageClass: "foreign",
    useApplicationDefault: true,
    resolvedAt: now,
  });
  const required = ExportStorageSafetyReserveBytes + 300;
  return ExportStoragePreflightSchema.parse({
    schemaVersion: 1,
    projectId: id(1),
    preflightFingerprint: "a".repeat(64),
    checkedAt: now,
    availableBytes: decision === "insufficient" ? 0 : required + 100,
    uniqueSourceCount: 1,
    sourceSharingAssurance: "same_worker_profile_only",
    knownSourceBytes: 100,
    unknownSourceCount: decision === "confirmation_required" ? 1 : 0,
    outputEstimatedBytes: 100,
    promotionReserveBytes: 100,
    activeCheckpointReserveBytes: 0,
    safetyReserveBytes: ExportStorageSafetyReserveBytes,
    knownRequiredBytes: required,
    decision,
    items: [
      {
        clipId: id(2),
        sourceLanguageClass: "foreign",
        resolvedSettingsSnapshot: preview.snapshot,
        outputEstimatedBytes: 100,
      },
    ],
  });
}
function setup(
  decision: "ready" | "confirmation_required" | "insufficient" = "ready",
  unavailable = "",
) {
  const transport = vi.fn(async () => json(preflight(decision)));
  const refresh = vi.fn(async () => {});
  const chooseDestination = vi.fn(async (): Promise<unknown> => ({}));
  const controller = createLibraryDetailExportController({
    candidate,
    projectId: id(1),
    itemId: id(2),
    sourceId: id(3),
    authorization: "auth",
    unavailable,
    presets,
    transport,
    chooseDestination,
    refresh,
  });
  return { controller, transport, refresh, chooseDestination };
}
describe("Library detail Export controller", () => {
  it("requires both confirmations, resets on preset change, closes without submission", async () => {
    const { controller: c, transport } = setup("confirmation_required");
    await c.open();
    expect(c.getSnapshot().open).toBe(true);
    expect(c.getSnapshot().canStart).toBe(false);
    c.confirmRights(true);
    await c.start();
    expect(transport).toHaveBeenCalledTimes(1);
    c.confirmUnknown(true);
    expect(c.getSnapshot().canStart).toBe(true);
    c.togglePreset();
    await c.pickPreset("editing");
    expect(c.getSnapshot().pickingPreset).toBe(false);
    expect(c.getSnapshot().canStart).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
    c.close();
    await c.start();
    expect(c.getSnapshot().open).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("read-only and insufficient requests cannot submit", async () => {
    const readOnly = setup("ready", "Read-only");
    await readOnly.controller.open();
    readOnly.controller.confirmRights(true);
    await readOnly.controller.start();
    expect(readOnly.transport).not.toHaveBeenCalled();
    const { controller: c, transport } = setup("insufficient");
    await c.open();
    c.confirmRights(true);
    await c.start();
    expect(c.getSnapshot().canStart).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("invalidates a delayed reply after close", async () => {
    const { controller: c, transport } = setup();
    let resolve!: (r: Response) => void;
    transport.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = c.open();
    c.close();
    resolve(json(preflight()));
    await pending;
    expect(c.getSnapshot().review).toBeNull();
    expect(c.getSnapshot().canStart).toBe(false);
  });
  it("sends only one explicit submission and refreshes even on ambiguous receipt", async () => {
    const { controller: c, transport, refresh, chooseDestination } = setup();
    await c.open();
    c.confirmRights(true);
    transport.mockResolvedValueOnce(json({ unrecognized: true }));
    const first = c.start();
    await c.changeDestination?.();
    await c.start();
    await first;
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenNthCalledWith(
      2,
      "local",
      `/api/projects/${id(1)}/clip-library/exports`,
      {
        method: "POST",
        body: JSON.stringify({
          clipIds: [id(2)],
          settingsSelection: { base: "context_default", overrides: {} },
          expectedPreflightFingerprint: "a".repeat(64),
          confirmUnknownSourceSizes: false,
          sourceRights: [
            {
              clipId: id(2),
              sourceRights: {
                schemaVersion: 1,
                source: "youtube",
                youtubeVideoId: "abcdefghijk",
                confirmation: "authorized_to_process",
                disclosureVersion: 1,
              },
            },
          ],
        }),
      },
      "auth",
    );
    expect(refresh).toHaveBeenCalledOnce();
    expect(chooseDestination).not.toHaveBeenCalled();
    expect(c.getSnapshot().canStart).toBe(false);
  });

  it.each(["selection", "cancel"])(
    "clears the old review and preflights again after native %s",
    async (outcome) => {
      const {
        controller: c,
        transport,
        chooseDestination,
      } = setup("confirmation_required");
      let finish!: (receipt: unknown) => void;
      chooseDestination.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      await c.open();
      c.confirmRights(true);
      c.confirmUnknown(true);
      const change = c.changeDestination?.();
      await c.changeDestination?.();
      await c.start();
      expect(chooseDestination).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledOnce();
      expect(c.getSnapshot()).toMatchObject({
        busy: true,
        review: null,
        canStart: false,
        rights: false,
        unknown: false,
      });
      transport.mockResolvedValueOnce(json(preflight("insufficient")));
      finish({
        activeComponents:
          outcome === "cancel" ? [] : [{ target: "output_root" }],
      });
      await change;
      expect(transport).toHaveBeenCalledTimes(2);
      expect(c.getSnapshot()).toMatchObject({
        open: true,
        busy: false,
        canStart: false,
        review: { preflight: { decision: "insufficient" } },
      });
    },
  );

  it("reports native folder validation failures and permits another selection", async () => {
    const { controller: c, chooseDestination, transport } = setup();
    const message = "The selected folder is not a canonical writable folder.";
    chooseDestination.mockRejectedValueOnce(new Error(message));
    await c.open();
    c.confirmRights(true);
    await c.changeDestination?.();
    expect(c.getSnapshot()).toMatchObject({
      open: true,
      busy: false,
      message,
      canStart: false,
      review: null,
    });
    await c.start();
    expect(transport).toHaveBeenCalledOnce();
    await c.changeDestination?.();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(c.getSnapshot().message).toBe("");
  });
});

it("missing or mismatched candidates send no request even with direct callbacks", async () => {
  const transport = vi.fn(async () => json(preflight()));
  for (const wrong of [
    null,
    { ...candidate, catalogVideoId: id(9) },
    { ...candidate, projectId: id(9) },
    { ...candidate, id: id(9) },
  ]) {
    const c = createLibraryDetailExportController({
      candidate: wrong,
      projectId: id(1),
      itemId: id(2),
      sourceId: id(3),
      authorization: "auth",
      unavailable: "",
      presets,
      transport,
      refresh: async () => {},
    });
    await c.open();
    c.confirmRights(true);
    await c.recheck();
    await c.start();
    expect(c.getSnapshot().canStart).toBe(false);
    expect(c.unavailable).toContain("No matching");
  }
  expect(transport).not.toHaveBeenCalled();
});
it("preflight relink refusal and dispose invalidate all callbacks", async () => {
  const { controller: c, transport } = setup();
  transport.mockResolvedValueOnce(
    json(
      {
        error: {
          code: "local_original_relink_required",
          message: "Relink",
          retryable: false,
        },
      },
      409,
    ),
  );
  await c.open();
  expect(c.getSnapshot().message).toEqual({
    kind: "local_original_relink_required",
  });
  c.confirmRights(true);
  await c.start();
  expect(transport).toHaveBeenCalledTimes(1);
  c.dispose();
  await c.open();
  await c.recheck();
  await c.start();
  expect(transport).toHaveBeenCalledTimes(1);
});
it("failed status refresh refuses a new preflight until refreshed", async () => {
  const { controller: c, transport, refresh } = setup();
  await c.open();
  c.confirmRights(true);
  transport.mockResolvedValueOnce(json({ bad: true }));
  refresh.mockRejectedValue(new Error("Unavailable"));
  await c.start();
  await c.recheck();
  expect(transport).toHaveBeenCalledTimes(2);
  expect(c.getSnapshot().canStart).toBe(false);
  refresh.mockResolvedValue(undefined);
  await c.recheck();
  expect(transport).toHaveBeenCalledTimes(3);
  expect(c.getSnapshot().canStart).toBe(false);
});

it("refuses desktop scope without exact source, candidate, permission or presets", () => {
  const item = LibraryItemSchema.parse({
    id: id(2),
    projectId: id(1),
    sourceId: id(3),
    kind: "clip",
    content: { startMs: 74600, endMs: 80700, text: "Synthetic" },
    notes: "",
    topics: [],
    createdBy: id(4),
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  const source = LibrarySourceSchema.parse({
    id: id(3),
    projectId: id(1),
    kind: "youtube",
    version: 1,
    bibliography: { title: { value: "Synthetic", state: "confirmed" } },
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: "abcdefghijk",
      canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
    },
    details: {},
  });
  if (item.kind !== "clip") throw new Error("Fixture must be a clip");
  const exact = ClipCandidateSchema.parse({
    ...candidate,
    video: {
      ...candidate.video,
      canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
      title: "Synthetic",
    },
    selection: {
      ...candidate.selection,
      trackId: id(5),
      transcriptVersion: 1,
      firstSegmentId: id(6),
      lastSegmentId: id(6),
      transcriptStartMs: 74600,
      transcriptEndMs: 80700,
      text: "Synthetic",
      timingPrecision: "cue",
    },
    notes: "",
    tags: [],
    researchStatus: "candidate",
    exportStatus: "not_requested",
    createdBy: id(4),
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  const scope = {
    item,
    source,
    candidate: exact,
    canWrite: true,
    authorization: "auth",
    presets,
    error: "",
  };
  expect(desktopLibraryExportRefusal(scope)).toBe("");
  for (const change of [
    { canWrite: false },
    { authorization: "" },
    { source: undefined },
    { source: { ...source, id: id(9) } },
    { candidate: null },
    { candidate: { ...exact, version: 2 } },
    {
      candidate: {
        ...exact,
        selection: { ...exact.selection, exportStartMs: 74500 },
      },
    },
    {
      candidate: {
        ...exact,
        video: { ...exact.video, youtubeVideoId: "xxxxxxxxxxx" },
      },
    },
    { candidate: { ...exact, catalogVideoId: id(9) } },
    { presets: [] },
    { error: "Refused" },
  ])
    expect(desktopLibraryExportRefusal({ ...scope, ...change })).not.toBe("");
});
