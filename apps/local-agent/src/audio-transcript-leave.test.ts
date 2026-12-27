import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createLocalAgent } from "./app.ts";

const project = "/api/projects/11111111-1111-4111-8111-111111111111";
const sound = `${project}/audio/22222222-2222-4222-8222-222222222222`;
const bytes = Buffer.from("synthetic original");
const audioSha256 = createHash("sha256").update(bytes).digest("hex");
const secret = "s".repeat(43);

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["a browser page that opens Authoring", false],
  ["the desktop app, which stops work itself", true],
] as const)("when %s disconnects", async (_who, desktop) => {
  const completed: { outcome: string }[] = [];
  const pending = { state: "pending", active: true, attempt: 1 };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === sound)
      return Response.json({
        durationMs: 2000,
        playbackDurationMs: 2000,
        peaks: Array(256).fill(0),
        origin: { kind: "file", originalSha256: audioSha256 },
        playbackSha256: "b".repeat(64),
        mimeType: "audio/wav",
      });
    if (path.endsWith("/claim"))
      return Response.json({
        status: pending,
        lease: {
          origin: "file",
          audioSha256,
          durationMs: 2000,
          token: "33333333-3333-4333-8333-333333333333",
        },
      });
    if (path.endsWith("/complete")) {
      completed.push(JSON.parse(String(init?.body)));
      return Response.json({ ...pending, active: false, state: "ready" });
    }
    if (path.endsWith("/transcript"))
      return Response.json({ transcript: null });
    return new Response(null, { status: 204 });
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | undefined;
  const agent = createLocalAgent({
    ...(desktop ? { desktopSession: { secret, origin: "rvc://app" } } : {}),
    audioSpeech: {
      cloudOrigin: "https://cloud.example.test",
      transcribe: async (_source, _bytes, _durationMs, work) => {
        signal = work;
        started();
        await held;
        return {
          audioSha256,
          language: "en",
          model: "synthetic",
          segments: [{ startMs: 0, endMs: 1000, text: "Words" }],
        };
      },
    },
  });
  try {
    await agent.listen({ host: "127.0.0.1", port: 0 });
    const page = httpRequest({
      host: "127.0.0.1",
      port: (agent.server.address() as AddressInfo).port,
      method: "POST",
      path: sound + "/transcript",
      headers: {
        authorization: "Bearer synthetic",
        "content-type": "application/octet-stream",
        ...(desktop
          ? { origin: "rvc://app", "x-research-video-session": secret }
          : {}),
      },
    });
    page.on("error", () => {});
    page.end(bytes);
    await entered;
    page.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(signal?.aborted).toBe(desktop);
    finish();
    await vi.waitFor(() => expect(completed).toHaveLength(1));
    expect(completed[0]?.outcome).toBe(desktop ? "deferred" : "ready");
  } finally {
    finish();
    await agent.close();
  }
});
