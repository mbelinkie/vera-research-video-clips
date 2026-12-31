import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderRecordHook } from "./test-support/render-record-hook.ts";

const project = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const source = {
  id: sourceId,
  projectId: project,
  kind: "offline",
  version: 1,
  bibliography: {},
  details: {},
};
let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.stubEnv("VITE_BROWSER_AUTH", "true");
  vi.useFakeTimers();
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function open(
  first: () => Promise<Response>,
  second = async () => Response.json(source),
) {
  const { researchRequest } = await import("./research-library-data.ts");
  const { createScopedSourceReader } =
    await import("./offline-video-source.ts");
  const { useResearchRead } = await import("./research-refresh.ts");
  const onUnavailable = vi.fn();
  const request = researchRequest({
    authorization: "",
    onUnavailable,
    isCurrent: () => true,
  });
  const fetch = vi
    .fn()
    .mockImplementationOnce(first)
    .mockImplementation(second);
  vi.stubGlobal("fetch", fetch);
  const read = createScopedSourceReader(
    request,
    project,
    sourceId,
    undefined,
    "en",
  );
  const hook = await renderRecordHook(
    ({ refresh }) => useResearchRead(read, true, refresh, true, "opening"),
    { refresh: 0 },
  );
  cleanup = hook.unmount;
  return { hook, fetch, onUnavailable };
}
const dropped = async (): Promise<Response> => {
  throw new TypeError("Failed to fetch");
};
const stalled = () => new Promise<Response>(() => {});

it.each([
  ["connection reset", dropped],
  [
    "reset while reading JSON",
    async () => {
      const response = Response.json(source);
      vi.spyOn(response, "json").mockRejectedValue(
        new TypeError("connection reset"),
      );
      return response;
    },
  ],
  ["stalled response", stalled],
  ["gateway outage", async () => new Response("Bad gateway", { status: 502 })],
  ["server error", async () => Response.json({}, { status: 500 })],
] as const)(
  "recovers an initial source %s before signed-in outage recovery",
  async (_, first) => {
    const { hook, fetch, onUnavailable } = await open(first);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(hook.current.data).toMatchObject({ kind: "online", source });
  },
);

it.each([401, 403, 404])(
  "handles %s immediately without a second read",
  async (status) => {
    const { hook, fetch, onUnavailable } = await open(async () =>
      Response.json({}, { status }),
    );
    expect(hook.current.refused).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(fetch).toHaveBeenCalledTimes(1);
    if (status === 401)
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith("expired");
    else expect(onUnavailable).not.toHaveBeenCalled();
  },
);

it.each([
  ["drops", dropped],
  [
    "hits a gateway outage",
    async () => new Response("Bad gateway", { status: 502 }),
  ],
] as const)("reports an outage once if the retry also %s", async (_, fail) => {
  const { fetch, onUnavailable } = await open(fail, fail);
  await act(async () =>
    vi.advanceTimersByTimeAsync(fail === dropped ? 3000 : 5000),
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onUnavailable).toHaveBeenCalledExactlyOnceWith("unavailable");
});

it("opens a slow source on the last attempt without retiring the workspace", async () => {
  const slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return Response.json(source);
  };
  const { hook, fetch, onUnavailable } = await open(slow, slow);
  await act(async () => vi.advanceTimersByTimeAsync(5100));
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(hook.current.data).toMatchObject({ kind: "online", source });
});

it("keeps a double stall in the page with a manual retry", async () => {
  const { hook, fetch, onUnavailable } = await open(stalled, stalled);
  await act(async () => vi.advanceTimersByTimeAsync(32000));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(hook.current.error).toBeTruthy();
  fetch.mockResolvedValueOnce(Response.json(source));
  await hook.rerender({ refresh: 1 });
  expect(hook.current.data).toMatchObject({ kind: "online", source });
});

it("cancels a stalled opening without retrying or reporting an outage after leaving", async () => {
  const { hook, fetch, onUnavailable } = await open(stalled);
  await hook.unmount();
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onUnavailable).not.toHaveBeenCalled();
});

it("retries a dropped signed-in transcript request without retiring the session", async () => {
  const { researchRequest } = await import("./research-library-data.ts");
  const { useVideoTranscript } = await import("./video-transcript-records.ts");
  const onUnavailable = vi.fn();
  const request = researchRequest({
    authorization: "",
    onUnavailable,
    isCurrent: () => true,
  });
  let attempts = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.includes("/clip-evidence/") && ++attempts === 1) return dropped();
    return Response.json({}, { status: 404 });
  });
  const hook = await renderRecordHook(
    () => useVideoTranscript(request, project, "M7lc1UVf-VE", 0),
    undefined,
  );
  cleanup = hook.unmount;
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(attempts).toBe(2);
  expect(hook.current.load.state).toBe("unavailable");
});

it("keeps Try again available on an HTTP failure and lets it replace the scheduled retry", async () => {
  const { hook, fetch } = await open(async () =>
    Response.json({}, { status: 503 }),
  );
  expect(hook.current.error).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  await hook.rerender({ refresh: 1 });
  expect(hook.current.data).toMatchObject({ kind: "online", source });
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps a dropped Sources list read in the workspace and retries at polling speed", async () => {
  const { researchRequest, keywordPageReader } =
    await import("./research-library-data.ts");
  const { SourceKeywordHitsQuerySchema } =
    await import("@research-video/contracts");
  const { useResearchRead } = await import("./research-refresh.ts");
  const onUnavailable = vi.fn();
  const request = researchRequest({
    authorization: "",
    onUnavailable,
    isCurrent: () => true,
  });
  const fetch = vi.fn(dropped);
  vi.stubGlobal("fetch", fetch);
  const read = keywordPageReader(
    request,
    project,
    SourceKeywordHitsQuerySchema.parse({}),
  );
  const hook = await renderRecordHook(
    () => useResearchRead(read, true, 0, true, "sources"),
    undefined,
  );
  cleanup = hook.unmount;
  expect(hook.current.error).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(3999));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onUnavailable).not.toHaveBeenCalled();
});
