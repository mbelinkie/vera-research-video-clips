import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { serveWithFallback, unavailablePage } from "./off-mac-worker.ts";

const home = "https://research.example.test/";
const project = home + "p/project/research?sourceId=source";
const navigation = (url = home, init?: RequestInit) =>
  new Request(url, {
    headers: {
      accept: "text/html,application/xhtml+xml",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
    ...init,
  });

describe("off-Mac fallback", () => {
  it.each([502, 504, 530])(
    "replaces gateway %i only on navigation",
    async (status) => {
      const request = navigation(project);
      const origin = vi.fn(
        async () => new Response("provider error", { status }),
      );
      const result = await serveWithFallback(request, origin);
      expect(origin).toHaveBeenCalledExactlyOnceWith(request, {
        redirect: "manual",
      });
      expect(result.status).toBe(503);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("retry-after")).toBe("30");
      expect(result.headers.get("content-type")).toContain("text/html");
      expect(await result.text()).toBe(unavailablePage);
      expect(unavailablePage).not.toContain("provider error");
      expect(unavailablePage).not.toContain("sourceId");
      expect(unavailablePage).not.toMatch(/your work is safe|all.*saved/i);
      expect(unavailablePage).toContain('http-equiv="refresh" content="30"');
      const script = /<script>(.*?)<\/script>/.exec(unavailablePage)?.[1];
      expect(script).toContain("location.reload()");
      const hash = createHash("sha256").update(script!).digest("base64");
      expect(result.headers.get("content-security-policy")).toContain(
        "sha256-" + hash,
      );
    },
  );

  it("recovers at the same address without state or a manual switch", async () => {
    const request = navigation(project);
    const healthy = new Response("real app");
    const origin = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(healthy);
    expect((await serveWithFallback(request, origin)).status).toBe(503);
    expect(await serveWithFallback(request, origin)).toBe(healthy);
    expect(origin.mock.calls).toEqual([
      [request, { redirect: "manual" }],
      [request, { redirect: "manual" }],
    ]);
  });

  it.each([200, 302, 401, 403, 404, 429, 500, 503])(
    "passes through %i unchanged",
    async (status) => {
      const response = new Response("original", { status });
      expect(await serveWithFallback(navigation(), async () => response)).toBe(
        response,
      );
    },
  );

  it.each([
    navigation(home + "cloud-api/api/session"),
    navigation(home + "cloud-api/auth/callback"),
    navigation(home + "assets/app.js"),
    navigation(home + "p/project/research", { method: "POST", body: "edit" }),
    new Request(project, { headers: { accept: "text/html" } }),
    new Request(project, {
      headers: {
        accept: "application/json",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
      },
    }),
    new Request(home + "p/project/authoring", {
      headers: { upgrade: "websocket" },
    }),
  ])("does not mask non-page traffic: %s", async (request) => {
    const original = new Response("gateway", { status: 502 });
    expect(await serveWithFallback(request, async () => original)).toBe(
      original,
    );
    await expect(
      serveWithFallback(request, async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
  });
});
