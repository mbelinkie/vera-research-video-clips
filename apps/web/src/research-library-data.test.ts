import { describe, expect, it, vi } from "vitest";
import { ImportWebPageRequestSchema } from "@research-video/contracts";
import {
  createResearchSource,
  jsonWrite,
  verifySource,
} from "./research-library-data.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const source = {
  id: "019fbb95-cd76-7920-93fa-e23ba755ee3f",
  projectId,
  kind: "web_page",
  bibliography: {
    url: { value: "https://example.com/shared", state: "confirmed" },
  },
  details: {
    submittedUrl: "https://example.com/shared",
    extraction: { status: "failed", reason: "unavailable" },
  },
  version: 1,
};

describe("source create disposition", () => {
  it.each([200, 201])(
    "preserves the bare record and distinguishes %i",
    async (status) => {
      const request = vi.fn(async () => Response.json(source, { status }));
      const body = jsonWrite("POST", {
        mode: "public_url",
        url: "https://example.com/shared?utm_source=mine",
        idempotencyKey: "deliberate-intent",
      });
      const result = await createResearchSource(
        request,
        "/sources",
        body,
        "local",
      );
      expect(result.reused).toBe(status === 200);
      expect(verifySource(result.source, projectId)).toEqual(source);
      expect(request).toHaveBeenCalledWith("/sources", body, "local");
      expect(JSON.parse(body.body as string).url).toContain("utm_source=mine");
    },
  );

  it("retains the named refusal instead of treating it as reuse", async () => {
    const request = async () =>
      Response.json(
        {
          error: {
            code: "conflict",
            retryable: false,
            message: "Changed by Bob; reload to see it.",
          },
        },
        { status: 409 },
      );
    await expect(
      createResearchSource(request, "/sources", jsonWrite("POST", {})),
    ).rejects.toMatchObject({
      status: 409,
      message: "Changed by Bob; reload to see it.",
    });
  });

  it("accepts a stable public-import key without requiring it of old callers", () => {
    const input = { mode: "public_url", url: "https://example.com/shared" };
    expect(ImportWebPageRequestSchema.parse(input)).toEqual(input);
    expect(
      ImportWebPageRequestSchema.parse({ ...input, idempotencyKey: "intent" }),
    ).toEqual({ ...input, idempotencyKey: "intent" });
  });
});
