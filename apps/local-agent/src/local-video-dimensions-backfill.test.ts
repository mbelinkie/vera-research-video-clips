import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LibrarySourceSchema,
  type LibrarySource,
} from "@research-video/contracts";
import type { LocalFileLocations } from "@research-video/db-local";
import * as media from "@research-video/media/local-file-video";
import * as originals from "./local-file-original.ts";
import { backfillLocalVideoDimensions } from "./local-video-dimensions-backfill.ts";

const projectId = randomUUID();
const userId = randomUUID();
const identity = { sha256: "a".repeat(64), byteSize: 42, format: "mp4" };
const source = (
  n: number,
  details: object = {
    localFile: identity,
    width: 720,
    height: 480,
    durationMs: 1000,
  },
) =>
  LibrarySourceSchema.parse({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    projectId,
    kind: "local_video",
    version: 3,
    hidden: true,
    addedAt: null,
    bibliography: { title: { value: "Fixture", state: "confirmed" } },
    details,
  });

function setup(pages: LibrarySource[][]) {
  const check = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const resolve = vi.spyOn(originals, "resolveOriginal").mockResolvedValue({
    file: { fd: 7, close },
    check,
  } as unknown as Awaited<ReturnType<typeof originals.resolveOriginal>>);
  const probe = vi.spyOn(media, "probeReferenceVideo").mockResolvedValue({
    width: 853,
    height: 480,
    durationMs: 1000,
    container: "mov,mp4",
    streams: [],
  });
  const get = vi.fn(() => undefined);
  const post = vi.fn(
    async (id: string, body: { width: number; height: number }) => {
      const row = pages.flat().find((entry) => entry.id === id)!;
      return Response.json({
        ...row,
        version: row.version + 1,
        details: { ...row.details, width: body.width, height: body.height },
      });
    },
  );
  const urls: string[] = [];
  const fetchCloud: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url.pathname + url.search);
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer fixture",
    );
    if (url.pathname === "/api/session/profile")
      return Response.json({ id: userId });
    if (init?.method === "HEAD") return new Response(null, { status: 204 });
    if (init?.method === "POST")
      return post(
        url.pathname.split("/").at(-2)!,
        JSON.parse(String(init.body)),
      );
    expect(url.searchParams.get("kind")).toBe("local_video");
    expect(url.searchParams.get("limit")).toBe("100");
    expect(url.searchParams.has("hidden")).toBe(false);
    expect(url.searchParams.has("sort")).toBe(false);
    return Response.json(
      pages[Number(url.searchParams.get("offset")) / 100] ?? [],
    );
  };
  const abort = new AbortController();
  const run = (apply = false) =>
    backfillLocalVideoDimensions(
      {
        projectId,
        authorization: "Bearer fixture",
        apply,
        signal: abort.signal,
      },
      {
        cloudOrigin: "https://fixture.invalid",
        fetch: fetchCloud,
        tools: { ffmpeg: "fixture", ffprobe: "fixture" },
        locations: { get } as unknown as LocalFileLocations,
      },
    );
  return { run, abort, get, resolve, check, close, probe, post, urls };
}
afterEach(() => vi.restoreAllMocks());

describe("workstation dimension repair", () => {
  it("collects all pages including hidden sources before measuring; skips manual rows", async () => {
    const stale = source(101);
    const f = setup([
      Array.from({ length: 100 }, (_, i) => source(i + 1, {})),
      [stale],
    ]);
    const result = await f.run();
    expect(result).toHaveLength(101);
    expect(result.slice(0, 100).every((r) => r.status === "skipped")).toBe(
      true,
    );
    expect(result.at(-1)).toEqual({
      sourceId: stale.id,
      status: "would_update",
    });
    expect(f.get).toHaveBeenCalledExactlyOnceWith({
      userId,
      projectId,
      sourceId: stale.id,
    });
    expect(f.urls.at(-1)).toContain("offset=100");
    expect(f.post).not.toHaveBeenCalled();
    expect(f.check).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it("writes only differing geometry, with exact version and identity; skips correct rows", async () => {
    const stale = source(1);
    const correct = source(2, { localFile: identity, width: 853, height: 480 });
    const f = setup([[stale, correct]]);
    expect(await f.run(true)).toEqual([
      { sourceId: stale.id, status: "updated" },
      { sourceId: correct.id, status: "unchanged" },
    ]);
    expect(f.post).toHaveBeenCalledExactlyOnceWith(stale.id, {
      identity,
      expectedVersion: 3,
      width: 853,
      height: 480,
    });
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it.each(["duplicate", "foreign"] as const)(
    "refuses %s list before touching originals",
    async (kind) => {
      const row = source(1);
      const f = setup([
        [
          row,
          kind === "duplicate"
            ? row
            : { ...source(2), projectId: randomUUID() },
        ],
      ]);
      await expect(f.run(true)).rejects.toThrow("inconsistent");
      expect(f.get).not.toHaveBeenCalled();
      expect(f.post).not.toHaveBeenCalled();
    },
  );

  it("closes on a changed original and a failed probe, continues unrelated rows", async () => {
    const f = setup([[source(1), source(2), source(3)]]);
    f.check.mockRejectedValueOnce(
      new originals.OriginalUnavailable("private path"),
    );
    f.probe
      .mockResolvedValueOnce({
        width: 853,
        height: 480,
        durationMs: 1000,
        container: "mov",
        streams: [],
      })
      .mockRejectedValueOnce(new Error("private path"));
    expect((await f.run(true)).map((r) => r.status)).toEqual([
      "relink_required",
      "failed",
      "updated",
    ]);
    expect(f.close).toHaveBeenCalledTimes(3);
    expect(f.post).toHaveBeenCalledTimes(1);
  });

  it("cancels between probe and publication and closes the descriptor", async () => {
    const f = setup([[source(1), source(2)]]);
    f.check.mockImplementationOnce(async () => f.abort.abort());
    await expect(f.run(true)).rejects.toThrow();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.resolve).toHaveBeenCalledOnce();
    expect(f.post).not.toHaveBeenCalled();
  });

  it("reports conflicts without retrying and continues ordinary row failures", async () => {
    const f = setup([[source(1), source(2)]]);
    f.post.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await f.run(true)).map((r) => r.status)).toEqual([
      "conflict",
      "updated",
    ]);
    expect(f.post).toHaveBeenCalledTimes(2);
  });

  it("stops on denied authorization", async () => {
    const f = setup([[source(1), source(2), source(3)]]);
    f.post.mockResolvedValueOnce(new Response(null, { status: 409 }));
    f.post.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(f.run(true)).rejects.toThrow("access was refused");
    expect(f.post).toHaveBeenCalledTimes(2);
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it("refuses a mismatched repair response", async () => {
    const f = setup([[source(1)]]);
    f.post.mockResolvedValueOnce(Response.json(source(2)));
    expect((await f.run(true))[0]?.status).toBe("failed");
  });
});
