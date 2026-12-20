import { describe, expect, it, vi } from "vitest";
import {
  appendSuggestedTopic,
  readClipExportStatus,
  readExactClipCandidate,
  readClipMetadata,
  saveClipMetadata,
  type LibraryClip,
} from "./library-clip-metadata.ts";

const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
const time = "2026-11-19T12:00:00.000Z";
const item: LibraryClip = {
  id: id(1),
  projectId: id(2),
  sourceId: id(3),
  createdBy: id(4),
  kind: "clip",
  content: { startMs: 1000, endMs: 2000, text: "Synthetic passage" },
  version: 3,
  notes: "Old",
  topics: ["Old topic"],
  createdAt: time,
  updatedAt: time,
};
const saved = { ...item, version: 4, notes: "New", topics: ["New topic"] };
const candidate = {
  id: item.id,
  projectId: item.projectId,
  catalogVideoId: item.sourceId,
  video: {
    youtubeVideoId: "M7lc1UVf-VE",
    canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    title: "Synthetic video",
  },
  selection: {
    selectionType: "player_time_range",
    sourceStartMs: 1000,
    sourceEndMs: 2000,
    exportStartMs: 1000,
    exportEndMs: 2000,
    origin: "manual_player",
    speechStatus: "transcript_unavailable",
  },
  notes: item.notes,
  tags: item.topics,
  researchStatus: "candidate",
  exportStatus: "queued",
  createdBy: item.createdBy,
  version: item.version,
  createdAt: time,
  updatedAt: time,
};
const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });

describe("canonical Library clip metadata", () => {
  it("appends an existing Topic without losing the current draft or duplicating normalized names", () => {
    expect(appendSuggestedTopic("Research", "Evidence")).toBe(
      "Research, Evidence",
    );
    expect(appendSuggestedTopic("research, EVIDENCE", "Evidence")).toBe(
      "research, EVIDENCE",
    );
    expect(appendSuggestedTopic("", "Evidence")).toBe("Evidence");
    expect(appendSuggestedTopic("Research", "bad, ambiguous")).toBe("Research");
  });

  it("PATCHes only notes and Topics on the exact versioned item", async () => {
    const request = vi.fn(async () => response(saved));
    expect(await saveClipMetadata(request, item, "New", ["New topic"])).toEqual(
      saved,
    );
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${item.projectId}/items/${item.id}`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          expectedVersion: 3,
          notes: "New",
          topics: ["New topic"],
        }),
      }),
      undefined,
    );
  });

  it.each([
    { ...saved, projectId: id(5) },
    { ...saved, id: id(5) },
    { ...saved, sourceId: id(5) },
    { ...saved, version: 3 },
    { ...saved, version: 5 },
  ])("refuses an unrelated or non-exact save receipt %#", async (receipt) => {
    await expect(
      saveClipMetadata(async () => response(receipt), item, "New", [
        "New topic",
      ]),
    ).rejects.toThrow();
  });

  it("keeps conflicts as failures and reloads the authoritative exact item", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(response(saved))
      .mockResolvedValueOnce(response({ ...item, version: 2 }));
    await expect(
      saveClipMetadata(request, item, "New", ["New topic"]),
    ).rejects.toThrow();
    await expect(readClipMetadata(request, item)).resolves.toEqual(saved);
    await expect(readClipMetadata(request, item)).rejects.toThrow("older");
  });

  it("reads export status for the exact legacy item, not another clip from the same video", async () => {
    const signal = new AbortController().signal;
    const request = vi.fn(async () => response(candidate));
    await expect(readClipExportStatus(request, item, signal)).resolves.toBe(
      "queued",
    );
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${item.projectId}/clips/${item.id}`,
      { signal },
      undefined,
    );
    for (const wrong of [
      { ...candidate, id: id(5) },
      { ...candidate, projectId: id(5) },
      { ...candidate, catalogVideoId: id(5) },
    ]) {
      await expect(
        readClipExportStatus(async () => response(wrong), item, signal),
      ).rejects.toThrow("did not match");
    }
  });

  it("returns the exact candidate and its saved export bounds without remapping", async () => {
    const signal = new AbortController().signal;
    const exact = {
      ...candidate,
      selection: {
        ...candidate.selection,
        exportStartMs: 500,
        exportEndMs: 2500,
      },
    };
    const request = vi.fn(async () => response(exact));
    await expect(
      readExactClipCandidate(request, item, signal),
    ).resolves.toEqual(exact);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/projects/${item.projectId}/clips/${item.id}`,
      { signal },
      undefined,
    );
    for (const wrong of [
      { ...exact, id: id(5) },
      { ...exact, projectId: id(5) },
      { ...exact, catalogVideoId: id(5) },
    ]) {
      await expect(
        readExactClipCandidate(async () => response(wrong), item, signal),
      ).rejects.toThrow("did not match");
    }
    await expect(
      readExactClipCandidate(async () => response({}, 404), item, signal),
    ).resolves.toBeNull();
    await expect(
      readExactClipCandidate(async () => response({}, 403), item, signal),
    ).rejects.toThrow();
  });

  it("does not infer not-requested from missing or refused legacy receipts", async () => {
    const signal = new AbortController().signal;
    await expect(
      readClipExportStatus(async () => response({}, 404), item, signal),
    ).resolves.toBeNull();
    await expect(
      readClipExportStatus(async () => response({}, 403), item, signal),
    ).rejects.toThrow();
  });
});
