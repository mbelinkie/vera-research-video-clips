import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ExportPreflightMessageLine,
  relinkPreflightMessage,
} from "./export-preflight-message.tsx";

const expected =
  "The original video file for this clip can't be found on this Mac. Relink it in the Library, then export again.";

function errorResponse(code: string, status = 409) {
  return new Response(
    JSON.stringify({
      error: { code, message: "Clip candidate not found", retryable: false },
      operationFailure: {
        operation: "authoring",
        failureClass: "conflict",
        retryable: false,
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

describe("export preflight message", () => {
  it("renders a fixed accessible alert from a fake 409 preflight", async () => {
    const fakeClient = vi.fn(async () =>
      errorResponse("local_original_relink_required"),
    );
    const response = await fakeClient();
    const message = relinkPreflightMessage(
      response.status,
      await response.json(),
    );
    expect(message).toEqual({ kind: "local_original_relink_required" });
    if (!message) throw new Error("missing relink message");
    const html = renderToStaticMarkup(
      createElement(ExportPreflightMessageLine, {
        message,
        fallback: "Unable to preflight export.",
      }),
    );
    expect(html).toBe(
      renderToStaticMarkup(
        createElement(
          "p",
          { className: "form-message", role: "alert" },
          expected,
        ),
      ),
    );
    expect(html).not.toContain("Clip candidate not found");
    expect(html).not.toContain("Unable to preflight export.");
    expect(html).not.toContain('role="status"');
  });

  it.each([
    ["conflict", 409],
    ["local_file_relink_required", 409],
    ["LOCAL_ORIGINAL_RELINK_REQUIRED", 409],
    ["not_found", 404],
    ["local_original_relink_required", 200],
    ["local_original_relink_required", 403],
    ["local_original_relink_required", 500],
  ] as const)("does not intercept %s / %s", async (code, status) => {
    const response = errorResponse(code, status);
    expect(
      relinkPreflightMessage(response.status, await response.json()),
    ).toBeUndefined();
  });

  it.each([
    undefined,
    null,
    {},
    { error: { code: "local_original_relink_required" } },
    {
      error: {
        code: "local_original_relink_required",
        message: "Missing original",
        retryable: "false",
      },
    },
  ])("ignores malformed error payload %j", (payload) => {
    expect(relinkPreflightMessage(409, payload)).toBeUndefined();
  });

  it("does not classify an invalid JSON response", async () => {
    const response = new Response("not JSON", { status: 409 });
    const payload: unknown = await response.json().catch(() => undefined);
    expect(relinkPreflightMessage(response.status, payload)).toBeUndefined();
  });

  it("preserves ordinary status copy and default summary", () => {
    for (const [message, text] of [
      ["Clip candidate not found", "Clip candidate not found"],
      ["Unable to preflight export.", "Unable to preflight export."],
      ["", "1 cached result; 1 selected."],
    ] as const) {
      const fallback = "1 cached result; 1 selected.";
      expect(
        renderToStaticMarkup(
          createElement(ExportPreflightMessageLine, { message, fallback }),
        ),
      ).toBe(
        renderToStaticMarkup(
          createElement(
            "p",
            { className: "form-message", role: "status" },
            text,
          ),
        ),
      );
    }
  });
});
