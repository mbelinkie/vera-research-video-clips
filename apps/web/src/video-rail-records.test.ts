import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  ProjectMemberSummarySchema,
  type LibraryItem,
  type ProjectMemberSummary,
} from "@research-video/contracts";
import type { ResearchRequest } from "./research-library-data.ts";
import {
  deferred,
  renderRecordHook,
} from "./test-support/render-record-hook.ts";
import {
  railClipRecord,
  resolveMemberName,
  VeraAdministratorContext,
  verifyMemberRoster,
  recordAuthorDescription,
  useMemberNames,
  useVideoRailRecords,
} from "./video-rail-records.ts";

const id = (n: number) =>
  "11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0");
const project = id(1);
const source = id(2);
const otherSource = id(3);
const author = id(4);
const secondAuthor = id(5);
const time = "2026-11-19T12:00:00.000Z";
const membersPath = `/api/projects/${project}/members`;
const itemsPath = (sourceId: string, offset = 0) =>
  `/api/projects/${project}/items?kind=clip&sourceId=${sourceId}&limit=100&offset=${offset}`;

function record(n: number, sourceId = source, projectId = project) {
  return {
    id: id(n),
    sourceId,
    projectId,
    createdBy: n === 101 ? secondAuthor : author,
    createdAt: time,
    updatedAt: time,
    version: 1,
    notes: `Context ${n}`,
    topics: ["Evidence"],
  };
}

function clip(n: number, sourceId = source, projectId = project) {
  return LibraryItemSchema.parse({
    ...record(n, sourceId, projectId),
    kind: "clip",
    content: {
      startMs: n * 100,
      endMs: n * 100 + 500,
      ...(n === 101 ? {} : { text: `Synthetic words ${n}` }),
      title: "Not a rail field",
    },
  });
}

function projected(n: number) {
  return {
    id: id(n),
    startMs: n * 100,
    endMs: n * 100 + 500,
    text: n === 101 ? undefined : `Synthetic words ${n}`,
    notes: `Context ${n}`,
    createdBy: n === 101 ? secondAuthor : author,
    createdAt: time,
  };
}

function member(userId: string, name: string, handle: string) {
  return ProjectMemberSummarySchema.parse({
    projectId: project,
    userId,
    role: "researcher",
    version: 1,
    createdAt: time,
    updatedAt: time,
    user: { id: userId, handle, displayName: name },
  });
}

const members = [
  member(author, "Fixture Member", "fixture"),
  member(secondAuthor, "Second Member", "second"),
];

function refusal(message: string) {
  return Response.json(
    { error: { code: "forbidden", message, retryable: false } },
    { status: 403 },
  );
}

let cleanup: (() => Promise<void>) | undefined;
let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, "error");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected real fetch");
    }),
  );
});
afterEach(async () => {
  try {
    await cleanup?.();
    expect(consoleError).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    cleanup = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

type RailProps = { sourceId: string | undefined; refresh: number };

async function rail(
  request: ResearchRequest,
  sourceId: string | undefined = source,
  refresh = 0,
) {
  const hook = await renderRecordHook(
    (props: RailProps) =>
      useVideoRailRecords(request, project, props.sourceId, props.refresh),
    { sourceId, refresh },
  );
  cleanup = hook.unmount;
  return hook;
}

async function names(request: ResearchRequest, enabled: boolean) {
  const hook = await renderRecordHook(
    (props: { enabled: boolean; refresh: number }) =>
      useMemberNames(request, project, props.enabled, props.refresh),
    { enabled, refresh: 0 },
  );
  cleanup = hook.unmount;
  return hook;
}

describe("useVideoRailRecords", () => {
  it("reads only the selected video's paginated clips and projects exactly the rail fields", async () => {
    const quote = LibraryItemSchema.parse({
      ...record(500),
      kind: "quote",
      content: { text: "Not a clip" },
    });
    const firstPage = [
      ...Array.from({ length: 99 }, (_, i) => clip(i + 10)),
      quote,
    ];
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === membersPath) return Response.json(members);
      if (path === itemsPath(source)) return Response.json(firstPage);
      if (path === itemsPath(source, 100)) return Response.json([clip(120)]);
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await rail(request);
    expect(hook.current.clipsError).toBeUndefined();
    expect(hook.current.clips).toStrictEqual([
      ...Array.from({ length: 99 }, (_, i) => projected(i + 10)),
      projected(120),
    ]);
    expect(hook.current.members).toEqual(members);
    expect(hook.current.memberName(author)).toBe("Fixture Member");
    expect(hook.current.memberName(id(999))).toBe("Former member");
    expect(hook.current.memberName(secondAuthor)).toBe("Second Member");
    expect(request).toHaveBeenCalledTimes(3);
    const calls = request.mock.calls.filter(([path]) => path !== membersPath);
    const signal = calls[0]?.[1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    expect(calls).toEqual([
      [itemsPath(source), { signal }, undefined],
      [itemsPath(source, 100), { signal }, undefined],
    ]);
    expect(calls[1]?.[1]?.signal).toBe(signal);
    expect(request).toHaveBeenCalledWith(
      membersPath,
      { signal: expect.any(AbortSignal) },
      undefined,
    );
  });

  it("does not read either endpoint without a source id", async () => {
    const request = vi.fn<ResearchRequest>(async () => {
      throw new Error("Unexpected request");
    });
    const hook = await renderRecordHook(
      () => useVideoRailRecords(request, project, undefined, 0),
      undefined,
    );
    cleanup = hook.unmount;
    expect(request).not.toHaveBeenCalled();
    expect(hook.current.clips).toBeUndefined();
    expect(hook.current.clipsError).toBeUndefined();
    expect(hook.current.members).toBeUndefined();
    expect(hook.current.memberName(author)).toBe("");
  });

  it.each([
    ["source", clip(11, otherSource)],
    ["project", clip(11, source, id(9))],
  ])("rejects the entire result for a wrong %s", async (_boundary, invalid) => {
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === membersPath) return Response.json(members);
      if (path === itemsPath(source)) return Response.json([clip(10), invalid]);
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await rail(request);
    expect(hook.current.clips).toBeUndefined();
    expect(hook.current.clipsError).toBe(
      "Item does not belong to the selected project or source.",
    );
    expect(hook.current.memberName(author)).toBe("Fixture Member");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retains valid clips when member lookup fails", async () => {
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === membersPath) return refusal("Members unavailable");
      if (path === itemsPath(source)) return Response.json([clip(101)]);
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await rail(request);
    expect(hook.current.clips).toStrictEqual([projected(101)]);
    expect(hook.current.clipsError).toBeUndefined();
    expect(hook.current.members).toBeUndefined();
    expect(hook.current.memberName(author)).toBe("");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("reports a failed clip read without discarding members", async () => {
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === membersPath) return Response.json(members);
      if (path === itemsPath(source)) return refusal("Clips unavailable");
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await rail(request);
    expect(hook.current.clips).toBeUndefined();
    expect(hook.current.clipsError).toBe("Clips unavailable");
    expect(hook.current.members).toEqual(members);
    expect(hook.current.memberName(author)).toBe("Fixture Member");
  });

  it("refreshes both endpoints and replaces results, including a successful empty clip list", async () => {
    let generation = 0;
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === membersPath)
        return Response.json(
          generation ? [member(author, "Renamed Member", "fixture")] : members,
        );
      if (path === itemsPath(source))
        return Response.json(generation ? [] : [clip(10)]);
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await rail(request);
    expect(hook.current.clips).toStrictEqual([projected(10)]);
    expect(hook.current.memberName(author)).toBe("Fixture Member");
    generation++;
    await hook.rerender({ sourceId: source, refresh: 1 });
    expect(hook.current.clips).toStrictEqual([]);
    expect(hook.current.clipsError).toBeUndefined();
    expect(hook.current.memberName(author)).toBe("Renamed Member");
    expect(hook.current.memberName(secondAuthor)).toBe("Former member");
    expect(request.mock.calls.map(([path]) => path).sort()).toEqual(
      [itemsPath(source), membersPath, itemsPath(source), membersPath].sort(),
    );
  });

  it("aborts an old source read and ignores its late response; unmount aborts pending work", async () => {
    const old = deferred<Response>();
    const pending = deferred<Response>();
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === membersPath) return Response.json(members);
      if (path === itemsPath(source)) return old.promise;
      if (path === itemsPath(otherSource))
        return Response.json([clip(12, otherSource)]);
      if (path === itemsPath(id(6))) return pending.promise;
      throw new Error(`Unexpected request: ${path}`);
    });
    const signalFor = (path: string) =>
      request.mock.calls.find(([p]) => p === path)?.[1]?.signal;
    const hook = await rail(request);
    try {
      expect(hook.current.clips).toBeUndefined();
      const oldSignal = signalFor(itemsPath(source));
      expect(oldSignal?.aborted).toBe(false);
      await hook.rerender({ sourceId: otherSource, refresh: 0 });
      expect(oldSignal?.aborted).toBe(true);
      expect(hook.current.clips).toStrictEqual([projected(12)]);
      await act(async () => old.resolve(Response.json([clip(10)])));
      expect(hook.current.clips).toStrictEqual([projected(12)]);
      expect(hook.current.clipsError).toBeUndefined();
      await hook.rerender({ sourceId: id(6), refresh: 0 });
      expect(hook.current.clips).toBeUndefined();
      const pendingSignal = signalFor(itemsPath(id(6)));
      expect(pendingSignal?.aborted).toBe(false);
      await hook.unmount();
      expect(pendingSignal?.aborted).toBe(true);
    } finally {
      await act(async () => {
        old.resolve(Response.json([clip(10)]));
        pending.resolve(Response.json([]));
      });
    }
  });
});

describe("useMemberNames", () => {
  it("names VERA's Administrator, who is not on the member list", async () => {
    const administrator = { userId: id(999), displayName: "Robin Hale" };
    const request = vi.fn<ResearchRequest>(async () => Response.json(members));
    const hook = await renderRecordHook(
      () => useMemberNames(request, project, true, 0),
      undefined,
      (probe) =>
        createElement(
          VeraAdministratorContext.Provider,
          { value: administrator },
          probe,
        ),
    );
    cleanup = hook.unmount;
    expect(hook.current.memberName(author)).toBe("Fixture Member");
    expect(hook.current.memberName(id(999))).toBe("Robin Hale");
    expect(hook.current.memberName(id(998))).toBe("Former member");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("loads names directly, distinguishes unknown members, and refreshes", async () => {
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path !== membersPath) throw new Error(`Unexpected request: ${path}`);
      return Response.json(members);
    });
    const hook = await names(request, true);
    expect(hook.current.members).toEqual(members);
    expect(hook.current.memberName(author)).toBe("Fixture Member");
    expect(hook.current.memberName(id(999))).toBe("Former member");
    expect(hook.current.memberName(secondAuthor)).toBe("Second Member");
    request.mockResolvedValueOnce(
      Response.json([member(author, "New Name", "fixture")]),
    );
    await hook.rerender({ enabled: true, refresh: 1 });
    expect(hook.current.memberName(author)).toBe("New Name");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(
      1,
      membersPath,
      { signal: expect.any(AbortSignal) },
      undefined,
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      membersPath,
      { signal: expect.any(AbortSignal) },
      undefined,
    );
  });

  it("does not read on a disabled mount and returns no names on failed enable", async () => {
    const request = vi.fn<ResearchRequest>(async () =>
      refusal("Members unavailable"),
    );
    const hook = await names(request, false);
    expect(request).not.toHaveBeenCalled();
    expect(hook.current.members).toBeUndefined();
    expect(hook.current.memberName(author)).toBe("");
    await hook.rerender({ enabled: true, refresh: 0 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(hook.current.members).toBeUndefined();
    expect(hook.current.memberName(author)).toBe("");
  });
});

const savedClip: Extract<LibraryItem, { kind: "clip" }> = {
  id: "clip",
  projectId: "project",
  sourceId: "video",
  kind: "clip",
  content: { startMs: 10, endMs: 100, text: "new clip" },
  createdBy: "bob",
  version: 1,
  notes: "note",
  topics: [],
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
};
const bob: ProjectMemberSummary = {
  projectId: "project",
  userId: "bob",
  role: "researcher",
  version: 1,
  user: { id: "bob", handle: "bob", displayName: "Bob" },
  createdAt: savedClip.createdAt,
  updatedAt: savedClip.updatedAt,
};
describe("source rail refresh records", () => {
  it("keeps persisted clip identity, timing and actor, excluding other kinds", () => {
    expect(railClipRecord(savedClip)).toEqual([
      {
        id: "clip",
        startMs: 10,
        endMs: 100,
        text: "new clip",
        notes: "note",
        createdBy: "bob",
        createdAt: savedClip.createdAt,
      },
    ]);
    expect(
      railClipRecord({ ...savedClip, kind: "still", content: {} }),
    ).toEqual([]);
  });
  it("resolves a newly loaded member without inventing names before roster arrives", () => {
    expect(resolveMemberName(undefined, savedClip.createdBy)).toBe("");
    expect(resolveMemberName([bob], savedClip.createdBy)).toBe("Bob");
    expect(resolveMemberName([bob], "departed")).toBe("Former member");
    const robin = { userId: "robin", displayName: "Robin Hale" };
    expect(resolveMemberName([bob], "robin", robin)).toBe("Robin Hale");
    expect(resolveMemberName([bob], "departed", robin)).toBe("Former member");
    expect(resolveMemberName(undefined, "robin", robin)).toBe("");
    expect(
      recordAuthorDescription(savedClip.createdBy, "alice", (id) =>
        resolveMemberName([bob], id),
      ),
    ).toBe("Saved by Bob");
    expect(recordAuthorDescription(savedClip.createdBy, "bob", () => "")).toBe(
      "Saved by You",
    );
    expect(
      recordAuthorDescription(savedClip.createdBy, "alice", () => ""),
    ).toBeUndefined();
  });
  it("rejects out-of-scope roster records and mismatched member identity", () => {
    expect(verifyMemberRoster([bob], "project")).toEqual([bob]);
    expect(() => verifyMemberRoster([bob], "different")).toThrow();
    expect(() =>
      verifyMemberRoster([{ ...bob, userId: "alice" }], "project"),
    ).toThrow();
  });
});

it("refreshes only changed pages of long video clip lists and removes deleted clips", async () => {
  let items = Array.from({ length: 310 }, (_, i) => clip(i + 10));
  const request = vi.fn<ResearchRequest>(async (path) => {
    if (path === membersPath) return Response.json(members);
    const url = new URL(path, "https://fixture.invalid");
    expect(url.searchParams.get("sourceId")).toBe(source);
    expect(url.searchParams.get("kind")).toBe("clip");
    if (url.pathname.endsWith("/snapshot"))
      return Response.json(
        items.map(
          ({ id, version, projectId, sourceId, createdBy, createdAt }) => ({
            id,
            version,
            projectId,
            sourceId,
            createdBy,
            createdAt,
            hidden: false,
          }),
        ),
      );
    const offset = Number(url.searchParams.get("offset"));
    return Response.json(items.slice(offset, offset + 100));
  });
  const hook = await rail(request);
  expect(hook.current.clips).toHaveLength(310);
  request.mockClear();
  items = [clip(500), ...items.slice(0, -1)];
  items[2] = { ...items[2]!, notes: "Edited", version: 2 };
  await hook.rerender({ sourceId: source, refresh: 1 });
  expect(hook.current.clips).toStrictEqual(items.flatMap(railClipRecord));
  expect(
    request.mock.calls.filter(([path]) => path.includes("/items?")),
  ).toHaveLength(1);
  const previous = hook.current.clips;
  request.mockClear();
  await hook.rerender({ sourceId: source, refresh: 2 });
  expect(hook.current.clips).toBe(previous);
  expect(
    request.mock.calls.filter(([path]) => path.includes("/items?")),
  ).toHaveLength(0);
});
