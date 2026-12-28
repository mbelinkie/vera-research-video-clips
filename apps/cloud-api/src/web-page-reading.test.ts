import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerWebPageReading } from "./web-page-reading.ts";
import type { CloudApiDependencies } from "./app.ts";
import { LibrarySourceSchema } from "@research-video/contracts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";
const url = "https://fixture.example/story";
const base = `/api/projects/${projectId}/sources/${sourceId}`;
const article =
  "<html><head><title>New title</title></head><body><article><p>Generated article text for a local fixture. The researchers recorded their observations and checked them against their notes.</p></article></body></html>";

describe("same-source page retry route", () => {
  it("admits only a current failed source and updates extraction without altering its citation", async () => {
    const source = LibrarySourceSchema.parse({
      projectId,
      id: sourceId,
      version: 2,
      kind: "web_page",
      bibliography: { title: { value: "Confirmed title", state: "confirmed" } },
      details: {
        submittedUrl: url,
        extraction: { status: "failed", reason: "blocked" },
      },
    });
    const actor = { userId, externalSubject: "fixture" };
    const authorizeSourceWrite = vi.fn(async () => {});
    const getSource = vi.fn(async () => source);
    const updateSource = vi.fn(async () => ({ ...source, version: 3 }));
    const publicPageReader = vi.fn(async () => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from(article),
      finalUrl: url,
      redactedFinalUrl: url,
      trace: {
        actualConnectionCount: 0,
        dnsAdmissions: [],
        peerConnections: [],
        redirectChain: [],
        tls: {
          availability: "not_applicable",
          protocol: null,
          cipherSuite: null,
          unavailableReason: null,
        },
      },
    }));
    const app = Fastify();
    registerWebPageReading(app, {
      authenticate: async () => actor,
      catalog: { authorizeSourceWrite, library: { getSource, updateSource } },
      publicPageReader,
    } as unknown as CloudApiDependencies);
    try {
      const attempt = (expectedVersion: number) =>
        app.inject({
          method: "POST",
          url: base + "/retry-reading",
          payload: { expectedVersion },
        });
      expect((await attempt(1)).statusCode).toBe(409);
      expect(publicPageReader).not.toHaveBeenCalled();
      authorizeSourceWrite.mockRejectedValueOnce(
        Object.assign(new Error("Denied"), { statusCode: 403 }),
      );
      expect((await attempt(2)).statusCode).toBe(403);
      expect(publicPageReader).not.toHaveBeenCalled();
      expect((await attempt(2)).statusCode).toBe(200);
      expect(publicPageReader).toHaveBeenCalledWith(url);
      expect(updateSource).toHaveBeenCalledWith(actor, projectId, sourceId, {
        expectedVersion: 2,
        details: {
          submittedUrl: url,
          extraction: {
            status: "ready",
            text: expect.stringContaining("Generated article text"),
          },
        },
      });
    } finally {
      await app.close();
    }
  });
});
