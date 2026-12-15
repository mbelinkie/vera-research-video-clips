import { describe, expect, it, vi } from "vitest";
import {
  ImportWebPageRequestSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  createResearchSource,
  jsonWrite,
  listCountedSources,
  listSources,
  readItemCount,
  readSourceCounts,
  verifySource,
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

describe("source create disposition", () => {
  const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
  const source = {
    id: "019fbb95-cd76-7920-93fa-e23ba755ee3f",
    projectId,
    kind: "web_page",
    bibliography: {
      url: { value: "https://example.com/shared", state: "confirmed" },
    },
    details: {
      submittedUrl: "https://example.com/shared",
      extraction: { status: "failed", reason: "unavailable" },
    },
    version: 1,
  };

  it.each([200, 201])(
    "preserves the bare record and distinguishes %i",
    async (status) => {
      const request = vi.fn(async () => Response.json(source, { status }));
      const body = jsonWrite("POST", {
        mode: "public_url",
        url: "https://example.com/shared?utm_source=mine",
        idempotencyKey: "deliberate-intent",
      });
      const result = await createResearchSource(
        request,
        "/sources",
        body,
        "local",
      );
      expect(result.reused).toBe(status === 200);
      expect(verifySource(result.source, projectId)).toEqual(source);
      expect(request).toHaveBeenCalledWith("/sources", body, "local");
      expect(JSON.parse(body.body as string).url).toContain("utm_source=mine");
    },
  );

  it("retains the named refusal instead of treating it as reuse", async () => {
    const request = async () =>
      Response.json(
        {
          error: {
            code: "conflict",
            retryable: false,
            message: "Changed by Bob; reload to see it.",
          },
        },
        { status: 409 },
      );
    await expect(
      createResearchSource(request, "/sources", jsonWrite("POST", {})),
    ).rejects.toMatchObject({
      status: 409,
      message: "Changed by Bob; reload to see it.",
    });
  });

  it("accepts a stable public-import key without requiring it of old callers", () => {
    const input = { mode: "public_url", url: "https://example.com/shared" };
    expect(ImportWebPageRequestSchema.parse(input)).toEqual(input);
    expect(
      ImportWebPageRequestSchema.parse({ ...input, idempotencyKey: "intent" }),
    ).toEqual({ ...input, idempotencyKey: "intent" });
  });
});
