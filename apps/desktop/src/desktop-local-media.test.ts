import { describe, expect, it, vi } from "vitest";

import { serveDesktopLocalMedia } from "./desktop-local-media.ts";
import { desktopLocalMediaTarget } from "./ipc.ts";

describe("desktop private media streaming", () => {
  const source =
    "/api/projects/019fbb95-cd76-7920-93fa-e23ba755ee42/local-files/019fbb95-cd76-7920-93fa-e23ba755ee43";
  const options = {
    port: 43123,
    origin: "rvc://app",
    getAccessToken: async () => "fake-access-token",
    sessionSecret: "fake-session",
    nativeActionSecret: "fake-native-action",
  };

  it.each(["/original", "/playable?start=31.25"])(
    "streams %s through the authenticated loopback without buffering",
    async (suffix) => {
      const abort = new AbortController();
      const request = new Request(`rvc://app${source}${suffix}`, {
        headers: { range: "bytes=1-3", authorization: "untrusted" },
        signal: abort.signal,
      });
      const path = desktopLocalMediaTarget(request.url, request.method)!;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      });
      const response = new Response(stream, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 1-3/4",
        },
      });
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(response);
      const result = await serveDesktopLocalMedia(request, path, {
        ...options,
        fetch,
      });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        `http://127.0.0.1:43123${source}${suffix}`,
        {
          headers: {
            authorization: "Bearer fake-access-token",
            origin: "rvc://app",
            "x-research-video-session": "fake-session",
            "x-research-video-native-action": "fake-native-action",
            range: "bytes=1-3",
          },
          redirect: "error",
          signal: request.signal,
        },
      );
      expect(result.body).toBe(stream);
      expect(result.status).toBe(206);
      expect(result.headers.get("content-range")).toBe("bytes 1-3/4");
      expect(result.headers.get("content-type")).toBe("video/mp4");
      abort.abort();
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3]),
      );
    },
  );

  it("fails closed without a port or token and on transport failure", async () => {
    const path = `${source}/playable?start=0`;
    const request = new Request(`rvc://app${path}`);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new Error("transport failed"));
    const getAccessToken = vi.fn(async () => undefined);
    expect(
      (
        await serveDesktopLocalMedia(request, path, {
          ...options,
          port: undefined,
          getAccessToken,
          fetch,
        })
      ).status,
    ).toBe(503);
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(
      (
        await serveDesktopLocalMedia(request, path, {
          ...options,
          getAccessToken,
          fetch,
        })
      ).status,
    ).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
    expect(
      (await serveDesktopLocalMedia(request, path, { ...options, fetch }))
        .status,
    ).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
