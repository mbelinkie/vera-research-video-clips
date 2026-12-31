import { expect, test, vi } from "vitest";
import { limitArticleImageRequests } from "./article-image-requests.ts";
import type { ResearchRequest } from "./research-library-data.ts";

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("article images use at most two concurrent requests and queued cancellation never fetches", async () => {
  const first = deferred();
  const second = deferred();
  const request = vi.fn<ResearchRequest>((path) => {
    if (path === "/first") return first.promise;
    if (path === "/second") return second.promise;
    return Promise.resolve(new Response("image"));
  });
  const read = limitArticleImageRequests(request);
  const a = read("/first");
  const b = read("/second");
  const controller = new AbortController();
  const c = read("/cancelled", { signal: controller.signal });
  const cancelled = expect(c).rejects.toMatchObject({ name: "AbortError" });
  const d = read("/fourth");
  const e = read("/fifth");
  await Promise.resolve();
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    "/first",
    "/second",
  ]);
  controller.abort();
  first.resolve(new Response(null, { status: 429 }));
  expect((await a).status).toBe(429);
  await cancelled;
  expect((await e).ok).toBe(true);
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    "/first",
    "/second",
    "/fifth",
  ]);
  second.resolve(new Response("image"));
  await b;
  expect((await d).ok).toBe(true);
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    "/first",
    "/second",
    "/fifth",
    "/fourth",
  ]);
});
