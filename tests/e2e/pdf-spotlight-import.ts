import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";

// Same actual upload endpoint as the explicit Add PDF file workflow. No URL
// refetch, no relation to the extension capture, no live project or account.
export async function verifySeparatePdfImport(bytes: Uint8Array) {
  const database = await createMigratedCloudTestDatabase();
  const cloud = createCloudApi({
    catalog: new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    ),
    authenticate: authenticateDevBearer,
  });
  const headers = {
    authorization: `Bearer ${randomUUID()}|fixture:pdf-spotlight`,
  };
  try {
    expect(
      (
        await cloud.inject({
          method: "POST",
          url: "/api/session/register",
          headers,
          payload: { displayName: "Synthetic PDF researcher" },
        })
      ).statusCode,
    ).toBe(200);
    const project = await cloud.inject({
      method: "POST",
      url: "/api/projects",
      headers,
      payload: { name: "Synthetic separate PDF" },
    });
    expect(project.statusCode).toBe(201);
    const base = `/api/projects/${project.json<{ id: string }>().id}/pdfs`;
    const form = new FormData();
    form.set(
      "metadata",
      JSON.stringify({
        idempotencyKey: "r743-separate-export",
        title: "Explicit export.pdf",
      }),
    );
    form.set(
      "pdf",
      new Blob([Uint8Array.from(bytes)], { type: "application/pdf" }),
      "export.pdf",
    );
    const request = new Response(form);
    const imported = await cloud.inject({
      method: "POST",
      url: `${base}/from-file`,
      headers: {
        ...headers,
        "content-type": request.headers.get("content-type")!,
      },
      payload: Buffer.from(await request.arrayBuffer()),
    });
    expect(imported.statusCode, imported.body).toBe(201);
    expect(imported.json()).toMatchObject({
      kind: "pdf",
      details: { pageCount: 1 },
    });
    const original = await cloud.inject({
      url: `${base}/${imported.json<{ id: string }>().id}/document`,
      headers,
    });
    expect(original.statusCode).toBe(200);
    expect(original.rawPayload).toEqual(Buffer.from(bytes));
  } finally {
    await cloud.close();
    await database.close();
  }
}
