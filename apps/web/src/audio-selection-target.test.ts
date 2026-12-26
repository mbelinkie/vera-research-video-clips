import { describe, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  readAudioSelectionTarget,
  type LibraryAudio,
} from "./library-clip-metadata.ts";
import { matchesAudioTarget } from "./source-route.ts";
import type { ResearchRequest } from "./research-library-data.ts";
const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const itemId = "33333333-3333-4333-8333-333333333333";
const userId = "44444444-4444-4444-8444-444444444444";
const time = "2026-12-26T00:00:00.000Z";
const source = LibrarySourceSchema.parse({
  id: sourceId,
  projectId,
  version: 1,
  kind: "audio",
  bibliography: { title: { value: "Sound", state: "confirmed" } },
  details: {},
});
const item = LibraryItemSchema.parse({
  id: itemId,
  projectId,
  sourceId,
  createdBy: userId,
  kind: "audio",
  version: 1,
  createdAt: time,
  updatedAt: time,
  notes: "Note",
  topics: ["Topic"],
  content: { title: "Clip", startMs: 123, endMs: 456, speaker: "Speaker" },
}) as LibraryAudio;
const signal = new AbortController().signal;
describe("verified audio Open source", () => {
  it("opens the exact current item and refuses bounds outside the manifest", async () => {
    const request = vi.fn<ResearchRequest>(async () => Response.json(item));
    const target = await readAudioSelectionTarget(
      request,
      item,
      source,
      "intent",
      signal,
    );
    expect(request.mock.calls[0]?.[0]).toContain("/items/" + itemId);
    expect(target).toEqual({
      kind: "audio_selection",
      intentId: "intent",
      projectId,
      sourceId,
      itemId,
      startMs: 123,
      endMs: 456,
    });
    expect(matchesAudioTarget(target, source, 456)).toBe(true);
    expect(matchesAudioTarget(target, source, 455)).toBe(false);
    expect(
      matchesAudioTarget({ ...target, projectId: userId }, source, 456),
    ).toBe(false);
  });
  it.each([
    { id: userId },
    { projectId: userId },
    { sourceId: userId },
    { version: 2 },
    { kind: "clip" },
    { content: { ...item.content, endMs: 457 } },
  ])("rejects mismatched receipt %j", async (patch) => {
    const request = vi.fn<ResearchRequest>(async () =>
      Response.json({ ...item, ...patch }),
    );
    await expect(
      readAudioSelectionTarget(request, item, source, "intent", signal),
    ).rejects.toThrow();
  });
  it("does not even read a foreign source", async () => {
    const request = vi.fn<ResearchRequest>();
    await expect(
      readAudioSelectionTarget(
        request,
        item,
        { ...source, id: userId },
        "intent",
        signal,
      ),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});
