import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, it, vi } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import {
  CancelTranscriptionBatchItemResponseSchema,
  CreateTranscriptionBatchResponseSchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { cancelBatchItem } from "../../apps/web/src/batch-item-cancel.ts";
import {
  jsonWrite,
  readResearch,
  researchRequest,
} from "../../apps/web/src/research-library-data.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";

let app: ReturnType<typeof createCloudApi> | undefined;
let database: PGlite | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  await app?.close();
  await database?.close();
});

// A mocked request accepts any headers. Only the real route, reached over HTTP
// the way the website reaches it, shows whether the server can read the body.
it("cancels one queued video through the website's request and the real API route", async () => {
  database = await createMigratedCloudTestDatabase();
  app = createCloudApi({
    catalog: new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    ),
    authenticate: authenticateDevBearer,
    videoMetadataProvider: {
      resolve: async (videoId) => ({
        videoId,
        title: `Cancel fixture ${videoId}`,
        sourceLanguage: "en",
      }),
    },
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const realFetch = globalThis.fetch;
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
    realFetch(origin + path.replace(/^\/cloud-api/u, ""), init),
  );
  const request = researchRequest({
    authorization: `Bearer ${randomUUID()}|fixture:cancel-owner`,
  });
  const write = async (path: string, body: unknown) => {
    const response = await request(path, jsonWrite("POST", body));
    expect(response.ok).toBe(true);
    return (await response.json()) as unknown;
  };

  await write("/api/session/register", { displayName: "Cancel Owner" });
  const project = (await write("/api/projects", { name: "Cancel" })) as {
    id: string;
  };
  const batches = `/api/projects/${project.id}/transcription-batches`;
  const created = CreateTranscriptionBatchResponseSchema.parse(
    await write(batches, {
      name: "Two videos",
      inputs: ["CancelVid01", "CancelVid02"],
    }),
  );
  const [target, sibling] = created.items;
  expect(target!.state).toBe("queued");

  const result = await cancelBatchItem(
    (path, init) =>
      readResearch(
        request,
        path,
        CancelTranscriptionBatchItemResponseSchema,
        init,
      ),
    project.id,
    created.batch.id,
    target!,
  );

  expect(result.message).toBe("Item canceled.");
  const after = CreateTranscriptionBatchResponseSchema.parse(
    await (await request(`${batches}/${created.batch.id}`)).json(),
  );
  const state = (id: string) => after.items.find((row) => row.id === id)?.state;
  expect(state(target!.id)).toBe("canceled");
  expect(state(sibling!.id)).toBe("queued");
});
