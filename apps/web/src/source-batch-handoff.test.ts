import { describe, expect, it, vi } from "vitest";
import { fetchSourceSearch } from "./source-ingest-panel.tsx";
import {
  batchSnapshot,
  currentBatchInputs,
  sameBatchSnapshot,
  scopedBatchInputs,
} from "./source-batch-handoff.ts";
import type { ResearchRequest } from "./research-library-data.ts";

const project = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
const payload = {
  outcomes: [
    {
      provider: "youtube",
      state: "success",
      nextCursor: "next-page",
      candidates: [
        {
          sourceIdentity: {
            schemaVersion: 1,
            provider: "youtube",
            providerMediaId: "M7lc1UVf-VE",
            canonicalUrl: url,
          },
          title: "Fixture candidate",
          availability: "available",
          provenance: { provider: "youtube", resultPosition: 0 },
        },
      ],
    },
  ],
};

describe("source search to batch handoff", () => {
  it("searches through the supplied authenticated adapter; selection only prepares input, never creates a batch", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(payload));
    const signal = new AbortController().signal;
    const page = await fetchSourceSearch(
      request,
      project,
      "  sample query ",
      ["youtube"],
      signal,
      { youtube: "previous-page" },
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/projects/${project}/source-search`,
      {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "sample query",
          providers: ["youtube"],
          pageSize: 12,
          cursors: { youtube: "previous-page" },
        }),
      },
    );
    const scope = {};
    const selected = scopedBatchInputs(
      scope,
      true,
      page!.outcomes[0]!.candidates.map((c) => c.sourceIdentity.canonicalUrl),
    );
    expect(currentBatchInputs(selected, scope, true)?.inputs).toEqual([url]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(page?.outcomes[0]?.nextCursor).toBe("next-page");
    expect(scopedBatchInputs(scope, false, [url])).toBeUndefined();
  });

  it("discards a late response even when the transport ignores abort (query change, close, or project change)", async () => {
    let finish!: (value: Response) => void;
    const request = vi.fn<ResearchRequest>().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = fetchSourceSearch(
      request,
      project,
      "old",
      ["youtube"],
      controller.signal,
    );
    controller.abort();
    finish(Response.json(payload));
    expect(await pending).toBeUndefined();
    expect(
      await fetchSourceSearch(
        request,
        project,
        "old",
        ["youtube"],
        controller.signal,
      ),
    ).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("never applies a handoff in a different project/session or after permissions change", () => {
    const first = {},
      second = {},
      returnedToFirst = {};
    const request = scopedBatchInputs(first, true, [url]);
    expect(currentBatchInputs(request, first, true)?.inputs).toEqual([url]);
    expect(currentBatchInputs(request, second, true)).toBeUndefined();
    expect(currentBatchInputs(request, returnedToFirst, true)).toBeUndefined();
    expect(currentBatchInputs(request, first, false)).toBeUndefined();
  });

  it("requires a current explicit preflight snapshot; identical inputs after a switch or edit cannot revive a prior receipt", () => {
    const scope = {};
    const initial = batchSnapshot(scope, [url], { priority: "normal" });
    expect(sameBatchSnapshot(undefined, initial)).toBe(false);
    expect(sameBatchSnapshot(initial, initial)).toBe(true);
    expect(
      sameBatchSnapshot(
        initial,
        batchSnapshot(scope, [url], { priority: "high" }),
      ),
    ).toBe(false);
    expect(
      sameBatchSnapshot(
        initial,
        batchSnapshot(scope, [url], { priority: "normal" }),
      ),
    ).toBe(false);
    expect(
      sameBatchSnapshot(
        initial,
        batchSnapshot({}, [url], { priority: "normal" }),
      ),
    ).toBe(false);
  });

  it("surfaces denied and malformed search replies instead of inventing results", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ outcomes: [] }));
    const signal = new AbortController().signal;
    await expect(
      fetchSourceSearch(request, project, "denied", ["youtube"], signal),
    ).rejects.toThrow("The request could not be completed.");
    await expect(
      fetchSourceSearch(request, project, "bad", ["youtube"], signal),
    ).rejects.toThrow();
  });
});
