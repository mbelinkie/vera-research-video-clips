import { describe, expect, it, vi } from "vitest";

import { HttpProjectClipCatalog } from "./clip-cut-runtime.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755e391";
const clipId = "019fbb95-cd76-7920-93fa-e23ba755e392";

describe("authenticated cloud clip reader", () => {
  it("forwards the caller bearer only to the configured cloud GET without redirects", async () => {
    const fetcher = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response("{}", { status: 200 }),
    );
    const reader = new HttpProjectClipCatalog(
      "http://127.0.0.1:43111",
      fetcher as typeof fetch,
    );
    await expect(
      reader.getAuthorizedClip({
        projectId,
        clipId,
        authorization: "Bearer test-secret",
      }),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]![0]).toBe(
      `http://127.0.0.1:43111/api/projects/${projectId}/clips/${clipId}`,
    );
    expect(fetcher.mock.calls[0]![1]).toMatchObject({
      headers: {
        accept: "application/json",
        authorization: "Bearer test-secret",
      },
      redirect: "error",
    });
  });

  it("treats only this project's confirmed rights basis as confirmed", async () => {
    const answer = (body: unknown, status = 200) =>
      new HttpProjectClipCatalog(
        "http://127.0.0.1:43111",
        vi.fn(async () => Response.json(body, { status })) as typeof fetch,
      ).isRightsBasisConfirmed({
        projectId,
        authorization: "Bearer test-secret",
      });
    const confirmed = {
      projectId,
      version: 1,
      state: "confirmed",
      basis: "fair_use",
      confirmedBy: { userId: clipId, handle: "producer", displayName: "P" },
      confirmedAt: "2026-12-22T12:00:00.000Z",
      exportsCovered: 0,
    };
    await expect(answer(confirmed)).resolves.toBe(true);
    await expect(answer({ ...confirmed, projectId: clipId })).resolves.toBe(
      false,
    );
    await expect(
      answer({
        projectId,
        version: 0,
        state: "not_confirmed",
        exportsCovered: 0,
      }),
    ).resolves.toBe(false);
    // Anything unreadable refuses the cut rather than allowing it.
    await expect(answer({ state: "confirmed" })).rejects.toThrow();
    await expect(answer({}, 500)).rejects.toMatchObject({ statusCode: 502 });
  });

  it("reads a clip's range revisions from the authenticated revision history route", async () => {
    const fetcher = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response("{}", { status: 200 }),
    );
    const reader = new HttpProjectClipCatalog(
      "http://127.0.0.1:43111",
      fetcher as typeof fetch,
    );
    // An empty body is not a revision history: it cannot stand in for one.
    await expect(
      reader.getAuthorizedRangeRevisions({
        projectId,
        clipId,
        authorization: "Bearer test-secret",
      }),
    ).rejects.toThrow();
    expect(fetcher.mock.calls[0]![0]).toBe(
      `http://127.0.0.1:43111/api/projects/${projectId}/clips/${clipId}/range-revisions`,
    );
    expect(fetcher.mock.calls[0]![1]).toMatchObject({
      headers: { authorization: "Bearer test-secret" },
      redirect: "error",
    });
    for (const status of [401, 403, 404, 500]) {
      await expect(
        new HttpProjectClipCatalog(
          "http://127.0.0.1:43111",
          vi.fn(async () => new Response("x", { status })) as typeof fetch,
        ).getAuthorizedRangeRevisions({
          projectId,
          clipId,
          authorization: "Bearer private-value",
        }),
      ).rejects.toMatchObject({ statusCode: status === 500 ? 502 : status });
    }
  });

  it("refuses member denial or cloud failure with sanitized status messages", async () => {
    for (const status of [401, 403, 404, 500]) {
      const reader = new HttpProjectClipCatalog(
        "http://127.0.0.1:43111",
        vi.fn(
          async () => new Response("Do not print credentials", { status }),
        ) as typeof fetch,
      );
      await expect(
        reader.getAuthorizedClip({
          projectId,
          clipId,
          authorization: "Bearer private-value",
        }),
      ).rejects.toMatchObject({
        statusCode: status === 500 ? 502 : status,
      });
    }
  });

  it("does not follow redirects and cannot interpret a broken catalog response as authority", async () => {
    const reader = new HttpProjectClipCatalog(
      "http://127.0.0.1:43111",
      vi.fn(async () => {
        throw new TypeError("fetch redirect not followed");
      }) as typeof fetch,
    );
    await expect(
      reader.getAuthorizedClip({
        projectId,
        clipId,
        authorization: "Bearer private-value",
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
  });
});
