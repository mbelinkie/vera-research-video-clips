import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function setup(session: object) {
  vi.stubEnv("PROD", true);
  vi.stubGlobal("location", new URL("https://research.example/"));
  const fetcher = vi.fn(async (_input: string, init?: RequestInit) =>
    init?.method === "PUT"
      ? new Response(null, { headers: { "x-amz-version-id": "v1" } })
      : Response.json(session),
  );
  vi.stubGlobal("fetch", fetcher);
  vi.resetModules();
  return {
    fetcher,
    ...(await import("./timed-transcript-upload.ts")),
  };
}
const signedIn = {
  authenticated: true,
  registered: true,
  csrfToken: "c".repeat(43),
  user: { id: "u", displayName: "U" },
};

it("sends the session's CSRF token with a same-origin upload", async () => {
  const { fetcher, uploadTimedTranscriptInBrowser } = await setup(signedIn);
  const url = "https://research.example/cloud-api/__objects/token";
  await expect(
    uploadTimedTranscriptInBrowser(url, new Blob(["x"]), "text/vtt"),
  ).resolves.toBe("v1");
  expect(fetcher).toHaveBeenLastCalledWith(
    url,
    expect.objectContaining({
      credentials: "same-origin",
      headers: {
        "content-type": "text/vtt",
        "x-vera-csrf": signedIn.csrfToken,
      },
    }),
  );
});

it("never sends the CSRF token to external object storage", async () => {
  const { fetcher, uploadTimedTranscriptInBrowser } = await setup(signedIn);
  await uploadTimedTranscriptInBrowser(
    "https://bucket.example/object?signature=x",
    new Blob(["x"]),
    "text/vtt",
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]![1]!.headers).toEqual({
    "content-type": "text/vtt",
  });
});

it("does not upload after the session has ended", async () => {
  const { fetcher, uploadTimedTranscriptInBrowser } = await setup({
    authenticated: false,
    registered: false,
  });
  await expect(
    uploadTimedTranscriptInBrowser(
      "https://research.example/cloud-api/__objects/token",
      new Blob(["x"]),
      "text/vtt",
    ),
  ).rejects.toThrow("Sign in to continue.");
  expect(fetcher).toHaveBeenCalledTimes(1);
});
