import { describe, expect, it, vi } from "vitest";
import {
  ClipCandidateSchema,
  ClipLibraryEntrySchema,
  ExportRequestSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  type ClipCandidate,
} from "@research-video/contracts";
import { resolveExportSettings } from "@research-video/export-settings";
import {
  exactWebExportClip,
  readWebExportEntry,
  readWebExportPanelData,
  startWebExport,
  updateWebExport,
  webExportBody,
  webExportEvidence,
  webExportLeaf,
  webExportStatus,
} from "./library-web-export.ts";

const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
const now = "2026-11-20T12:00:00.000Z";
const item = LibraryItemSchema.parse({
  id: id(2),
  projectId: id(1),
  sourceId: id(3),
  kind: "clip",
  content: { startMs: 1000, endMs: 2000, text: "Synthetic" },
  notes: "",
  topics: [],
  createdBy: id(4),
  version: 1,
  createdAt: now,
  updatedAt: now,
});
if (item.kind !== "clip") throw new Error("Expected a clip");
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
const native = {
  role: "native",
  language: "en",
  text: "Synthetic",
  trackId: id(5),
  trackVersion: 1,
  timingPrecision: "cue",
};
const clip = ClipCandidateSchema.parse({
  id: item.id,
  projectId: item.projectId,
  catalogVideoId: source.id,
  video: {
    youtubeVideoId: "abcdefghijk",
    canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
    title: "Synthetic",
  },
  selection: {
    trackId: id(5),
    transcriptVersion: 1,
    firstSegmentId: id(6),
    lastSegmentId: id(6),
    transcriptStartMs: 1000,
    transcriptEndMs: 2000,
    exportStartMs: 1000,
    exportEndMs: 2000,
    text: "Synthetic",
    timingPrecision: "cue",
  },
  languageEvidence: {
    schemaVersion: 2,
    native,
    english: { ...native, role: "english" },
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
const selection = { base: "application_default" as const, overrides: {} };
const preview = resolveExportSettings({
  context: "logged",
  sourceLanguageClass: "confirmed_english",
  useApplicationDefault: true,
  resolvedAt: now,
});
const fingerprint = preview.snapshot.resolutionFingerprint!;
const entry = ClipLibraryEntrySchema.parse({
  clip,
  currentLeaves: [],
  hasMoreLeaves: false,
  completedVersionCount: 0,
  recentArtifactVersions: [],
});
const leaf = {
  requestId: id(7),
  jobId: id(8),
  state: "queued" as const,
  requestOrigin: "clip_library" as const,
  updatedAt: now,
};
const json = (value: unknown) => new Response(JSON.stringify(value));
const page = (entries: unknown[]) => ({
  projectId: item.projectId,
  entries,
  syncCursor: "0",
  fetchedAt: now,
});
const receipt = ExportRequestSchema.parse({
  id: leaf.requestId,
  jobId: leaf.jobId,
  mode: "logged",
  requestOrigin: "clip_library",
  projectId: item.projectId,
  clipId: item.id,
  video: clip.video,
  selection: clip.selection,
  sourceLanguageClass: "confirmed_english",
  sourceRights: {
    schemaVersion: 1,
    source: "youtube",
    youtubeVideoId: "abcdefghijk",
    confirmation: "authorized_to_process",
    disclosureVersion: 1,
  },
  preset: {
    presetVersion: 1,
    name: "Editing MP4",
    settings: preview.snapshot.settings,
  },
  state: "queued",
  createdAt: now,
  updatedAt: now,
});

describe("Library web export", () => {
  it("maps all durable job states without claiming that attention is completion", () => {
    expect(webExportStatus(undefined).label).toBe("");
    expect(webExportStatus("queued").label).toBe("Waiting for VERA Desktop");
    expect(webExportStatus("claimed").label).toContain("Exporting");
    expect(webExportStatus("processing").label).toContain("Exporting");
    expect(webExportStatus("complete").label).toContain(
      "file is on that computer",
    );
    expect(webExportStatus("failed").label).toContain("failed");
    expect(webExportStatus("canceled").label).toContain("canceled");
    expect(webExportStatus("needs_user_action").label).toContain("attention");
  });
  it("requires exact source, range, scope and current-or-newer status evidence", () => {
    expect(exactWebExportClip({ ...clip, version: 2 }, item, source).id).toBe(
      item.id,
    );
    for (const candidate of [
      { ...clip, id: id(99) },
      { ...clip, catalogVideoId: id(99) },
      { ...clip, projectId: id(99) },
      { ...clip, video: { ...clip.video, youtubeVideoId: "xxxxxxxxxxx" } },
      { ...clip, selection: { ...clip.selection, exportStartMs: 1100 } },
    ] as ClipCandidate[])
      expect(() => exactWebExportClip(candidate, item, source)).toThrow();
    expect(() =>
      exactWebExportClip(clip, { ...item, version: 2 }, source),
    ).toThrow();
    expect(() =>
      exactWebExportClip(clip, item, { ...source, projectId: id(99) }),
    ).toThrow();
    expect(() =>
      exactWebExportClip(clip, item, { ...source, id: id(99) }),
    ).toThrow();
  });
  it("uses immutable source evidence and the existing rights and preset contract", () => {
    expect(webExportEvidence(clip)).toEqual({
      sourceLanguageClass: "confirmed_english",
    });
    expect(() =>
      webExportBody(clip, selection, fingerprint, false, "test"),
    ).toThrow();
    expect(webExportBody(clip, selection, fingerprint, true, "test")).toEqual({
      idempotencyKey: "test",
      requestOrigin: "clip_library",
      sourceLanguageClass: "confirmed_english",
      sourceRights: receipt.sourceRights,
      settingsSelection: selection,
      expectedResolutionFingerprint: fingerprint,
    });
    const foreign = ClipCandidateSchema.parse({
      ...clip,
      languageEvidence: {
        schemaVersion: 2,
        native: { ...native, language: "es" },
        english: {
          ...native,
          role: "english",
          trackId: id(9),
          sourceTrackId: native.trackId,
        },
      },
    });
    expect(webExportEvidence(foreign)).toEqual({
      sourceLanguageClass: "foreign",
      subtitleTracks: {
        original: { trackId: native.trackId, trackVersion: 1 },
        english: { trackId: id(9), trackVersion: 1 },
      },
    });
    expect(() =>
      webExportEvidence({
        ...clip,
        languageEvidence: undefined,
      } as ClipCandidate),
    ).toThrow();
  });
  it("loads the exact durable leaf after reload and refuses ambiguous or wrong clip status", async () => {
    const waiting = {
      ...entry,
      clip: { ...clip, exportStatus: "queued", version: 2 },
      currentLeaves: [leaf],
    };
    const request = vi.fn(async () => json(page([waiting])));
    const read = await readWebExportEntry(request, item, source);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${item.projectId}/clip-library?limit=1&clipId=${item.id}`,
      undefined,
      undefined,
    );
    expect(read && webExportLeaf(read)).toMatchObject(leaf);
    expect(
      webExportLeaf({
        ...entry,
        currentLeaves: [leaf, { ...leaf, requestId: id(10) }],
      }),
    ).toBeUndefined();
    expect(
      webExportLeaf({ ...entry, hasMoreLeaves: true, currentLeaves: [leaf] }),
    ).toBeUndefined();
    request.mockResolvedValueOnce(
      json(page([{ ...entry, clip: { ...clip, id: id(99) } }])),
    );
    await expect(readWebExportEntry(request, item, source)).rejects.toThrow(
      "did not match",
    );
    request.mockResolvedValueOnce(json({ ...page([]), projectId: id(99) }));
    await expect(readWebExportEntry(request, item, source)).rejects.toThrow(
      "did not match this project",
    );
  });
  it("shows the replacement export instead of an older failed request", () => {
    const failed = {
      ...leaf,
      requestId: id(9),
      jobId: id(10),
      state: "failed" as const,
    };
    expect(
      webExportLeaf({
        ...entry,
        clip: { ...clip, exportStatus: "failed" },
        currentLeaves: [failed],
      }),
    ).toBe(failed);

    for (const state of ["queued", "complete"] as const) {
      const replacement = { ...leaf, state };
      expect(
        webExportLeaf({
          ...entry,
          clip: { ...clip, exportStatus: state },
          currentLeaves: [failed, replacement],
        }),
      ).toBe(replacement);
    }
  });
  it("keeps a fresh queued leaf through a preset outage and recovers the catalog", async () => {
    const waiting = {
      ...entry,
      clip: { ...clip, exportStatus: "queued", version: 2 },
      currentLeaves: [leaf],
    };
    let failPresets = true;
    const request = vi.fn(async (path: string) => {
      if (path.endsWith("/export-presets"))
        return failPresets
          ? new Response("Unavailable", { status: 503 })
          : json({ projectPresets: [], personalPresets: [] });
      if (path.includes("/clip-library?")) return json(page([waiting]));
      throw new Error(`Unexpected path: ${path}`);
    });
    const signal = new AbortController().signal;
    const partial = await readWebExportPanelData(
      request,
      item,
      source,
      true,
      signal,
    );
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${item.projectId}/clip-library?limit=1&clipId=${item.id}`,
      `/api/projects/${item.projectId}/export-presets`,
    ]);
    expect(partial.entry?.clip.id).toBe(item.id);
    expect(partial.entry && webExportLeaf(partial.entry)).toMatchObject(leaf);
    expect(partial.presets).toEqual([]);
    expect(partial.presetReadFailed).toBe(true);
    failPresets = false;
    const recovered = await readWebExportPanelData(
      request,
      item,
      source,
      true,
      signal,
    );
    expect(recovered.entry && webExportLeaf(recovered.entry)).toMatchObject(
      leaf,
    );
    expect(recovered.presetReadFailed).toBe(false);
    expect(recovered.presets.map((option) => option.key)).toContain(
      "application_default",
    );
  });
  it("does not treat successful presets as successful status", async () => {
    const request = vi.fn(async (path: string) =>
      path.endsWith("/export-presets")
        ? json({ projectPresets: [], personalPresets: [] })
        : new Response("Unavailable", { status: 503 }),
    );
    await expect(
      readWebExportPanelData(
        request,
        item,
        source,
        true,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ status: 503 });
  });
  it.each([401, 403, 404])(
    "discards queued status on preset access refusal %s",
    async (status) => {
      const request = vi.fn(async (path: string) =>
        path.endsWith("/export-presets")
          ? new Response("Refused", { status })
          : json(
              page([
                {
                  ...entry,
                  clip: { ...clip, exportStatus: "queued" },
                  currentLeaves: [leaf],
                },
              ]),
            ),
      );
      await expect(
        readWebExportPanelData(
          request,
          item,
          source,
          true,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ status });
    },
  );
  it("loads read-only status without requesting presets", async () => {
    const request = vi.fn(async (path: string) => {
      if (!path.includes("/clip-library?"))
        throw new Error(`Unexpected path: ${path}`);
      return json(
        page([
          {
            ...entry,
            clip: { ...clip, exportStatus: "queued" },
            currentLeaves: [leaf],
          },
        ]),
      );
    });
    const result = await readWebExportPanelData(
      request,
      item,
      source,
      false,
      new AbortController().signal,
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.entry && webExportLeaf(result.entry)).toMatchObject(leaf);
    expect(result.presets).toEqual([]);
    expect(result.presetReadFailed).toBe(false);
  });
  it("previews named settings, creates one cloud request, and never requires a local Desktop", async () => {
    const request = vi.fn(async () => json(page([entry])));
    request
      .mockResolvedValueOnce(json(page([entry])))
      .mockResolvedValueOnce(json(preview))
      .mockResolvedValueOnce(json(receipt));
    const input = {
      request,
      item,
      source,
      selection,
      confirmed: true,
      key: "test",
      signal: new AbortController().signal,
      stillCurrent: () => true,
    };
    await expect(startWebExport(input)).resolves.toMatchObject({
      id: receipt.id,
      state: "queued",
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenNthCalledWith(
      3,
      `/api/projects/${item.projectId}/clips/${item.id}/exports`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(
          webExportBody(clip, selection, fingerprint, true, "test"),
        ),
      }),
      undefined,
    );
    request.mockClear();
    await expect(
      startWebExport({ ...input, confirmed: false }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(
      json(page([{ ...entry, currentLeaves: [leaf] }])),
    );
    await expect(startWebExport(input)).rejects.toThrow("Refresh");
    expect(request).toHaveBeenCalledTimes(1);
    request.mockClear();
    request.mockResolvedValueOnce(
      json(page([{ ...entry, clip: { ...clip, exportStatus: "queued" } }])),
    );
    await expect(startWebExport(input)).rejects.toThrow("Refresh");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("rechecks the exact canceled request that the user confirmed", async () => {
    const canceled = { ...leaf, state: "canceled" };
    const request = vi.fn(async () =>
      json(
        page([
          {
            ...entry,
            clip: { ...clip, exportStatus: "canceled" },
            currentLeaves: [canceled],
          },
        ]),
      ),
    );
    const input = {
      request,
      item,
      source,
      selection,
      confirmed: true,
      key: "test",
      signal: new AbortController().signal,
      stillCurrent: () => true,
    };
    await expect(
      startWebExport({ ...input, confirmedCanceledRequestId: id(99) }),
    ).rejects.toThrow("Refresh");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("refuses a create receipt for a different clip or project", async () => {
    for (const wrong of [
      { ...receipt, clipId: id(99) },
      { ...receipt, projectId: id(99) },
    ]) {
      const request = vi.fn(async () => json(page([entry])));
      request
        .mockResolvedValueOnce(json(page([entry])))
        .mockResolvedValueOnce(json(preview))
        .mockResolvedValueOnce(json(wrong));
      await expect(
        startWebExport({
          request,
          item,
          source,
          selection,
          confirmed: true,
          key: "test",
          signal: new AbortController().signal,
          stillCurrent: () => true,
        }),
      ).rejects.toThrow("receipt did not match");
      expect(request).toHaveBeenCalledTimes(3);
    }
  });
  it("checks current scope after the asynchronous preview, before committing", async () => {
    let current = true;
    const request = vi.fn(async () => json(page([entry])));
    request
      .mockResolvedValueOnce(json(page([entry])))
      .mockImplementationOnce(async () => {
        current = false;
        return json(preview);
      });
    await expect(
      startWebExport({
        request,
        item,
        source,
        selection,
        confirmed: true,
        key: "test",
        signal: new AbortController().signal,
        stillCurrent: () => current,
      }),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("cancels only the exact queued leaf and requires renewed rights for retry", async () => {
    const waiting = {
      ...entry,
      clip: { ...clip, exportStatus: "queued" },
      currentLeaves: [leaf],
    };
    const request = vi.fn(async () => json(page([waiting])));
    request.mockResolvedValueOnce(json(page([waiting]))).mockResolvedValueOnce(
      json({
        outcome: "canceled",
        request: { ...receipt, state: "canceled" },
      }),
    );
    const input = {
      request,
      item,
      source,
      leaf,
      key: "test",
      signal: new AbortController().signal,
      stillCurrent: () => true,
    };
    await expect(
      updateWebExport({ ...input, operation: "cancel", confirmed: false }),
    ).resolves.toMatchObject({ state: "canceled" });
    expect(request).toHaveBeenNthCalledWith(
      2,
      `/api/projects/${item.projectId}/export-requests/${leaf.requestId}/cancel`,
      expect.objectContaining({ method: "POST" }),
      undefined,
    );
    request.mockClear();
    const failed = { ...leaf, state: "failed" as const };
    const failedEntry = {
      ...entry,
      clip: { ...clip, exportStatus: "failed" },
      currentLeaves: [failed],
    };
    request.mockResolvedValueOnce(json(page([failedEntry])));
    await expect(
      updateWebExport({
        ...input,
        leaf: failed,
        operation: "retry",
        confirmed: false,
      }),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    request.mockClear();
    const otherFailure = { ...failed, requestId: id(99) };
    request.mockResolvedValueOnce(
      json(page([{ ...failedEntry, currentLeaves: [otherFailure] }])),
    );
    await expect(
      updateWebExport({
        ...input,
        leaf: failed,
        operation: "retry",
        confirmed: true,
      }),
    ).rejects.toThrow("status changed");
    expect(request).toHaveBeenCalledTimes(1);
    request.mockClear();
    request
      .mockResolvedValueOnce(json(page([failedEntry])))
      .mockResolvedValueOnce(
        json({
          request: {
            ...receipt,
            id: id(11),
            retryOfRequestId: failed.requestId,
            retryOrdinal: 1,
          },
        }),
      );
    await expect(
      updateWebExport({
        ...input,
        leaf: failed,
        operation: "retry",
        confirmed: true,
      }),
    ).resolves.toMatchObject({ retryOfRequestId: failed.requestId });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
