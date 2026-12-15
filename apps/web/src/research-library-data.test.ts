import { describe, expect, it, vi } from "vitest";
import { LibrarySourceSchema } from "@research-video/contracts";
import {
  listCountedSources,
  listSources,
  readItemCount,
  readSourceCounts,
} from "./research-library-data.ts";

const projectId = "019fbd01-1c70-72ea-8dbc-000000000001";
const source = LibrarySourceSchema.parse({
  id: "019fbd01-1c70-72ea-8dbc-000000000003",
  projectId,
  version: 1,
  kind: "offline",
  details: {},
  bibliography: {},
});
const signal = new AbortController().signal;

describe("Sources list reads", () => {
  it("opts in on the page only, passes cancellation and preserves count order", async () => {
    const loggedCounts = [
      { kind: "still", count: 101 },
      { kind: "clip", count: 1 },
    ];
    const request = vi.fn(async () =>
      Response.json([{ ...source, loggedCounts }]),
    );
    const query = new URLSearchParams({
      offset: "30",
      hidden: "only",
      topic: "Evidence",
    });
    expect(await listCountedSources(request, projectId, query, signal)).toEqual(
      [{ ...source, loggedCounts }],
    );
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/sources?offset=30&hidden=only&topic=Evidence&includeLoggedCounts=true`,
      { signal },
      undefined,
    );
    expect(query.has("includeLoggedCounts")).toBe(false);
  });

  it("rejects omitted counts on opt-in but accepts empty counts and ordinary old responses", async () => {
    const query = new URLSearchParams();
    const missing = async () => Response.json([source]);
    await expect(
      listCountedSources(missing, projectId, query, signal),
    ).rejects.toThrow("Logged counts were missing");
    expect(await listSources(missing, projectId, query, signal)).toEqual([
      source,
    ]);
    expect(
      await listCountedSources(
        async () => Response.json([{ ...source, loggedCounts: [] }]),
        projectId,
        query,
        signal,
      ),
    ).toEqual([{ ...source, loggedCounts: [] }]);
  });

  it("reads exact totals without paging and rejects malformed totals", async () => {
    const request = vi.fn(async () =>
      Response.json({ visible: 104, hidden: 103 }),
    );
    expect(await readSourceCounts(request, projectId, signal)).toEqual({
      visible: 104,
      hidden: 103,
    });
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/source-counts`,
      { signal },
      undefined,
    );
    await expect(
      readSourceCounts(
        async () => Response.json({ visible: 104 }),
        projectId,
        signal,
      ),
    ).rejects.toThrow();
  });

  it("reads the exact project item total from the server", async () => {
    const request = vi.fn(async () => Response.json({ total: 203 }));
    expect(await readItemCount(request, projectId, signal)).toEqual({
      total: 203,
    });
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/item-count`,
      { signal },
      undefined,
    );
    await expect(
      readItemCount(async () => Response.json({}), projectId, signal),
    ).rejects.toThrow();
  });
});
