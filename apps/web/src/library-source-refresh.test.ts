import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import { LibrarySourceSchema } from "@research-video/contracts";
import {
  librarySourceIds,
  startLibrarySourceReads,
  useLibrarySourceReads,
} from "./library-source-refresh.ts";
import { startResearchRead, researchRefreshMs } from "./research-refresh.ts";

const project = "019fbd01-1c70-72ea-8dbc-000000000001";
const first = "019fbd01-1c70-72ea-8dbc-000000000003";
const second = "019fbd01-1c70-72ea-8dbc-000000000004";
const row = (sourceId: string) => ({ sourceId });
const source = (id: string, title: string, version = 1, projectId = project) =>
  LibrarySourceSchema.parse({
    id,
    projectId,
    version,
    kind: "offline",
    details: {},
    bibliography: { title: { value: title, state: "confirmed" } },
  });

function environment() {
  return {
    document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
    window: Object.assign(new EventTarget(), {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    }),
    now: () => Date.now(),
  } as unknown as Parameters<typeof startResearchRead>[4];
}
const settle = () => vi.advanceTimersByTimeAsync(0);
afterEach(() => vi.useRealTimers());

describe("Library source refresh #1030", () => {
  it("deduplicates rows and detail and canonicalizes order", () => {
    expect(
      librarySourceIds([row(second), row(first), row(first)], row(first)),
    ).toEqual([first, second]);
    expect(librarySourceIds([row(first)], row(second))).toEqual([
      first,
      second,
    ]);
    expect(librarySourceIds(undefined, row(first))).toEqual([first]);
    expect(librarySourceIds(undefined, undefined)).toEqual([]);
  });

  it("reads once per distinct source per poll, regardless of unchanged item versions", async () => {
    vi.useFakeTimers();
    let title = "Before";
    let version = 1;
    const request = vi.fn(async (path: string) =>
      Response.json(
        source(path.endsWith(first) ? first : second, title, version),
      ),
    );
    const publish = vi.fn();
    const reader = startLibrarySourceReads(
      request,
      project,
      [first, first, second],
      publish,
      environment(),
    );
    try {
      await settle();
      expect(request).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenCalledWith(first, {
        data: source(first, "Before"),
        loaded: true,
      });
      title = "After";
      version++;
      await vi.advanceTimersByTimeAsync(researchRefreshMs);
      expect(request).toHaveBeenCalledTimes(4);
      expect(publish).toHaveBeenCalledWith(first, {
        data: source(first, "After", 2),
        loaded: true,
      });
      expect(request.mock.calls.map(([path]) => path)).toEqual(
        [first, second, first, second].map(
          (id) => `/api/projects/${project}/sources/${id}`,
        ),
      );
    } finally {
      reader.stop();
    }
  });

  it("retains transient failures, independently clears refusal and wrong identity, and recovers", async () => {
    vi.useFakeTimers();
    let mode = "ok";
    let release!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const request = vi.fn(async (path: string) => {
      if (path.endsWith(second))
        return mode === "ok" ? Response.json(source(second, "Other")) : slow;
      if (mode === "temporary") return Response.json({}, { status: 503 });
      if (mode === "forbidden") return Response.json({}, { status: 403 });
      if (mode === "unauthorized") return Response.json({}, { status: 401 });
      if (mode === "missing") return Response.json({}, { status: 404 });
      if (mode === "wrong-id") return Response.json(source(second, "Wrong"));
      if (mode === "wrong-project")
        return Response.json(source(first, "Wrong", 1, second));
      return Response.json(source(first, "Current"));
    });
    const publish = vi.fn();
    const reader = startLibrarySourceReads(
      request,
      project,
      [first, second],
      publish,
      environment(),
    );
    try {
      await settle();
      mode = "temporary";
      await vi.advanceTimersByTimeAsync(researchRefreshMs);
      expect(publish).toHaveBeenLastCalledWith(
        first,
        expect.objectContaining({
          data: source(first, "Current"),
          error: expect.any(String),
        }),
      );
      for (const refusal of [
        "forbidden",
        "unauthorized",
        "missing",
        "wrong-id",
        "wrong-project",
      ]) {
        mode = refusal;
        await vi.advanceTimersByTimeAsync(researchRefreshMs);
        expect(publish).toHaveBeenLastCalledWith(first, {
          refused: true,
          error: expect.any(String),
        });
      }
      expect(
        request.mock.calls.filter(([path]) => path.endsWith(second)),
      ).toHaveLength(2);
      mode = "ok";
      await vi.advanceTimersByTimeAsync(researchRefreshMs);
      expect(publish).toHaveBeenLastCalledWith(first, {
        data: source(first, "Current"),
        loaded: true,
      });
      release(Response.json(source(second, "Other")));
      await settle();
    } finally {
      reader.stop();
    }
  });

  it("keeps retained readers when the page changes and stops removed sources", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (path: string) =>
      Response.json(source(path.endsWith(first) ? first : second, "Current")),
    );
    const publish = vi.fn();
    const reader = startLibrarySourceReads(
      request,
      project,
      [first],
      publish,
      environment(),
    );
    try {
      await settle();
      reader.setIds([first, second, first]);
      await settle();
      expect(
        request.mock.calls.map(([path]) => path.split("/").at(-1)),
      ).toEqual([first, second]);
      reader.setIds([second, first]);
      await settle();
      expect(request).toHaveBeenCalledTimes(2);
      reader.setIds([second]);
      await vi.advanceTimersByTimeAsync(researchRefreshMs);
      expect(
        request.mock.calls.map(([path]) => path.split("/").at(-1)),
      ).toEqual([first, second, second]);
    } finally {
      reader.stop();
    }
  });

  it("cancels obsolete reads even if transport ignores abort and does not overlap refresh", async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const request = vi
      .fn()
      .mockReturnValueOnce(slow)
      .mockImplementation(async () => Response.json(source(first, "Fresh")));
    const publish = vi.fn();
    const reader = startLibrarySourceReads(
      request,
      project,
      [first],
      publish,
      environment(),
    );
    try {
      await settle();
      const signal = request.mock.calls[0]![1].signal as AbortSignal;
      reader.refresh();
      reader.refresh();
      expect(signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(researchRefreshMs);
      expect(request).toHaveBeenCalledTimes(1);
      release(Response.json(source(first, "Obsolete")));
      await settle();
      expect(request).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls).toEqual([
        [first, { data: source(first, "Fresh"), loaded: true }],
      ]);
      reader.stop();
      await vi.advanceTimersByTimeAsync(researchRefreshMs);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      reader.stop();
    }
  });
});

it("shares mounted state across equal row sets and suppresses old scope data and late completions", async () => {
  const oldReply = deferredResponse();
  const newReply = deferredResponse();
  const scope = {};
  const newScope = {};
  const request = vi
    .fn<ResearchRequest>()
    .mockImplementationOnce(async () => Response.json(source(first, "Before")))
    .mockImplementationOnce(() => oldReply.promise)
    .mockImplementationOnce(() => newReply.promise);
  const rendered: string[] = [];
  function Fixture({
    visit,
    enabled,
    refresh,
    ids,
  }: {
    visit: object;
    enabled: boolean;
    refresh: number;
    ids: string[];
  }) {
    const reads = useLibrarySourceReads(
      request,
      project,
      visit,
      enabled,
      ids.map(row),
      row(first),
      refresh,
    );
    const title =
      reads?.get(first)?.data?.bibliography.title?.value ?? "No source";
    rendered.push(title);
    return createElement("div", null, title);
  }
  const fixture = (
    visit: object,
    enabled: boolean,
    refresh: number,
    ids = [first, first],
  ) => createElement(Fixture, { visit, enabled, refresh, ids });
  const panel = await renderPanel(fixture(scope, true, 0));
  try {
    expect(panel.host.textContent).toBe("Before");
    expect(request).toHaveBeenCalledTimes(1);
    await panel.rerender(fixture(scope, true, 0, [first]));
    expect(request).toHaveBeenCalledTimes(1);
    await panel.rerender(fixture(scope, true, 1));
    expect(request).toHaveBeenCalledTimes(2);
    const oldSignal = request.mock.calls[1]![1]?.signal;
    rendered.length = 0;
    await panel.rerender(fixture(newScope, true, 1));
    expect(oldSignal?.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
    expect(panel.host.textContent).toBe("No source");
    expect(rendered).not.toContain("Before");
    await act(async () =>
      oldReply.resolve(Response.json(source(first, "Obsolete"))),
    );
    expect(panel.host.textContent).toBe("No source");
    await act(async () =>
      newReply.resolve(Response.json(source(first, "Fresh", 2))),
    );
    expect(panel.host.textContent).toBe("Fresh");
    expect(rendered).not.toContain("Obsolete");
    await panel.rerender(fixture(newScope, false, 1));
    expect(panel.host.textContent).toBe("No source");
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    await panel.unmount();
  }
});

it("refreshes a page of distinct Library sources in one scoped read and clears missing rows", async () => {
  vi.useFakeTimers();
  const ids = Array.from(
    { length: 30 },
    (_, i) => first.slice(0, -2) + (i + 1).toString(16).padStart(2, "0"),
  );
  let rows = ids.map((id) => source(id, "Current"));
  const request = vi.fn<ResearchRequest>(async () => Response.json(rows));
  const publish = vi.fn();
  const reader = startLibrarySourceReads(
    request,
    project,
    ids,
    publish,
    environment(),
  );
  try {
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    expect(
      new URL(
        request.mock.calls[0]![0],
        "https://fixture.invalid",
      ).searchParams.get("ids"),
    ).toBe(ids.join(","));
    expect(publish).toHaveBeenCalledWith(first, {
      data: source(first, "Current"),
      loaded: true,
    });
    rows = rows.filter((row) => row.id !== first);
    await vi.advanceTimersByTimeAsync(researchRefreshMs);
    expect(request).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledWith(first, {
      refused: true,
      error: expect.any(String),
    });
    rows = [source(first, "Wrong", 1, second)];
    await vi.advanceTimersByTimeAsync(researchRefreshMs);
    expect(
      publish.mock.calls.filter(([id]) => id === first).at(-1)?.[1],
    ).toMatchObject({ refused: true });
  } finally {
    reader.stop();
  }
});

it("loads thumbnail sources independently of batched text sources on a mixed page", async () => {
  const textIds = [second, first.slice(0, -1) + "5", first.slice(0, -1) + "6"];
  const pending = deferredResponse();
  const request = vi.fn<ResearchRequest>(async (path) =>
    path.endsWith(first)
      ? Response.json(source(first, "Image"))
      : pending.promise,
  );
  const scope = {};
  function Fixture() {
    const reads = useLibrarySourceReads(
      request,
      project,
      scope,
      true,
      [
        ...[first, ...textIds].map((sourceId) => ({ sourceId, kind: "quote" })),
        { sourceId: first, kind: "still" },
      ],
      undefined,
      0,
    );
    return createElement(
      "div",
      null,
      reads?.get(first)?.data?.bibliography.title?.value,
    );
  }
  const panel = await renderPanel(createElement(Fixture));
  try {
    expect(panel.host.textContent).toBe("Image");
    expect(request).toHaveBeenCalledTimes(2);
    const batch = request.mock.calls.find(([path]) => path.includes("?ids="));
    expect(
      new URL(batch![0], "https://fixture.invalid").searchParams.get("ids"),
    ).toBe(textIds.join(","));
    await act(async () =>
      pending.resolve(Response.json(textIds.map((id) => source(id, "Text")))),
    );
  } finally {
    await panel.unmount();
  }
});

it("remembers a rejected ids query and polls individual sources independently on an older API", async () => {
  vi.useFakeTimers();
  const third = first.slice(0, -1) + "5";
  const ids = [first, second, third];
  const request = vi.fn<ResearchRequest>(async (path) => {
    if (path.includes("?ids=")) return Response.json({}, { status: 400 });
    const id = path.split("/").at(-1)!;
    return id === second
      ? Response.json({}, { status: 403 })
      : Response.json(source(id, "Saved PDF"));
  });
  const publish = vi.fn();
  const reader = startLibrarySourceReads(
    request,
    project,
    ids,
    publish,
    environment(),
  );
  try {
    await settle();
    for (const id of [first, third])
      expect(publish).toHaveBeenCalledWith(id, {
        data: source(id, "Saved PDF"),
        loaded: true,
      });
    expect(publish).toHaveBeenCalledWith(second, {
      refused: true,
      error: expect.any(String),
    });
    await vi.advanceTimersByTimeAsync(researchRefreshMs);
    reader.setIds([...ids, first.slice(0, -1) + "6"]);
    await settle();
    expect(
      request.mock.calls.filter(([path]) => path.includes("?ids=")),
    ).toHaveLength(1);
    expect(
      request.mock.calls.filter(([path]) => path.endsWith(first)),
    ).toHaveLength(2);
    expect(request).toHaveBeenCalledTimes(8);
  } finally {
    reader.stop();
  }
});

it("does not fan out a refused batch", async () => {
  vi.useFakeTimers();
  const ids = [first, second, first.slice(0, -1) + "5"];
  const request = vi.fn<ResearchRequest>(async () =>
    Response.json({}, { status: 403 }),
  );
  const publish = vi.fn();
  const reader = startLibrarySourceReads(
    request,
    project,
    ids,
    publish,
    environment(),
  );
  try {
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    for (const id of ids)
      expect(publish).toHaveBeenCalledWith(id, {
        refused: true,
        error: expect.any(String),
      });
  } finally {
    reader.stop();
  }
});
