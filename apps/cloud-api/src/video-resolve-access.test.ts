import { randomUUID } from "node:crypto";

import { SharedProjectCatalog } from "@research-video/catalog";
import type { ProjectRole } from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { expect, it, vi } from "vitest";

import { authenticateDevBearer, createCloudApi } from "./app.ts";

// Exercise the actual route and catalog permission checks without a live
// provider or a migrated database. Membership can change during the lookup.
function fixture(initialRole: ProjectRole | undefined) {
  const actor = { userId: randomUUID(), externalSubject: "fixture:resolver" };
  const projectId = randomUUID();
  let role = initialRole;
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes("FROM users")) {
      expect(values).toEqual([actor.userId, actor.externalSubject]);
      return { rows: [{ registered: 1 }] };
    }
    if (sql.includes("FROM project_members")) {
      expect(values).toEqual([projectId, actor.userId, actor.externalSubject]);
      return { rows: role ? [{ role }] : [] };
    }
    if (sql.includes("SELECT state FROM projects")) {
      expect(values).toEqual([projectId]);
      return { rows: [{ state: "active" }] };
    }
    throw new Error("Unexpected catalog query: " + sql);
  });
  const transaction = vi.fn(async () => {
    throw new Error("A refused request must not enter a write transaction");
  });
  const database: CloudDatabase = {
    query: query as CloudDatabase["query"],
    execute: async () => {
      throw new Error("Unexpected catalog write");
    },
    transaction,
    close: async () => {},
  };
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const resolve = vi.fn(async (videoId: string) => ({
    videoId,
    title: "Fixture YouTube video",
  }));
  const app = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    videoMetadataProvider: { resolve },
  });
  return {
    app,
    resolve,
    transaction,
    revoke: () => {
      role = undefined;
    },
    request: (authenticated = true) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/videos/resolve`,
        ...(authenticated
          ? {
              headers: {
                authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
              },
            }
          : {}),
        payload: { url: "https://youtu.be/M7lc1UVf-VE" },
      }),
  };
}

it.each([
  { description: "viewer", role: "viewer" as const },
  { description: "removed member", role: undefined },
])(
  "refuses a $description before resolving YouTube metadata",
  async ({ role }) => {
    const { app, request, resolve, transaction } = fixture(role);
    try {
      const response = await request();
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe("project_access_denied");
      expect(resolve).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);

it("authenticates before resolving YouTube metadata", async () => {
  const { app, request, resolve } = fixture("researcher");
  try {
    expect((await request(false)).statusCode).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("still refuses the catalog write if membership is revoked during metadata lookup", async () => {
  const { app, request, resolve, revoke, transaction } = fixture("researcher");
  resolve.mockImplementationOnce(async (videoId) => {
    revoke();
    return { videoId, title: "Fixture YouTube video" };
  });
  try {
    const response = await request();
    expect(resolve).toHaveBeenCalledExactlyOnceWith("M7lc1UVf-VE");
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("project_access_denied");
    expect(transaction).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
