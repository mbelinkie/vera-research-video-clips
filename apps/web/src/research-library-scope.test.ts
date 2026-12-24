import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.hoisted(() => {
  vi.stubEnv("VITE_BROWSER_AUTH", "true");
});
import { researchRequest, readResearch } from "./research-library-data.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => vi.unstubAllEnvs());

describe("hosted Research read boundary", () => {
  it("rejects a response whose JSON body finishes after account retirement", async () => {
    vi.stubGlobal("window", {});
    let current = true;
    const response = new Response("{}");
    vi.spyOn(response, "json").mockImplementation(async () => {
      current = false;
      return {};
    });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const request = researchRequest({
      authorization: "",
      isCurrent: () => current,
    });
    await expect(
      readResearch(request, "/api/projects", z.object({})),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
