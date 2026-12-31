import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LibraryItemSchema } from "@research-video/contracts";

vi.hoisted(() => {
  vi.stubEnv("VITE_BROWSER_AUTH", "true");
});
import {
  researchRequest,
  readResearch,
  readImportOrigin,
} from "./research-library-data.ts";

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

it("rejects an import-origin success that finishes after the project admission retires (#293)", async () => {
  vi.stubGlobal("window", {});
  const projectId = "019fbd01-1c70-72ea-8dbc-000000000001";
  const sourceId = "019fbd01-1c70-72ea-8dbc-000000000002";
  const itemId = "019fbd01-1c70-72ea-8dbc-000000000003";
  const actor = "019fbd01-1c70-72ea-8dbc-000000000004";
  const originProjectId = "019fbd01-1c70-72ea-8dbc-000000000005";
  const originItemId = "019fbd01-1c70-72ea-8dbc-000000000006";
  const now = "2026-11-19T12:00:00.000Z";
  const item = LibraryItemSchema.parse({
    id: itemId,
    projectId,
    sourceId,
    kind: "quote",
    version: 1,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
    notes: "",
    topics: [],
    content: { text: "Copied text" },
    importProvenance: {
      originProjectId,
      originItemId,
      originVersion: 2,
      originProjectName: "Historical",
      importedBy: actor,
      importedAt: now,
      operationId: "019fbd01-1c70-72ea-8dbc-000000000007",
    },
  });
  let current = true;
  const response = new Response("{}");
  vi.spyOn(response, "json").mockImplementation(async () => {
    current = false;
    return {
      projectId,
      itemId,
      originProjectId,
      originItemId,
      originVersion: 2,
      access: "member",
      currentProjectName: "Live name",
    };
  });
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  const request = researchRequest({
    authorization: "",
    isCurrent: () => current,
  });
  await expect(
    readImportOrigin(request, projectId, item, new AbortController().signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
