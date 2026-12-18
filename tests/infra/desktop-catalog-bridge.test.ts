import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { installDesktopCatalogBridge } from "../e2e/fixtures/desktop-catalog-bridge.ts";

const expiresAt = "2026-11-25T12:00:00.000Z";

type Bridge = {
  getStatus(): Promise<unknown>;
  getSetup(): Promise<unknown>;
  getReadiness(): Promise<unknown>;
  getNotificationSupport(): Promise<unknown>;
  onNotificationNavigation(): () => void;
  onModelDownloadProgress(): () => void;
  request(request: {
    target: "local" | "cloud";
    path: string;
    method: string;
    body?: string;
  }): Promise<unknown>;
};

function isolatedBridge() {
  const browserWindow = {} as { researchVideoDesktop: Bridge };
  const fetch = vi.fn<typeof globalThis.fetch>();
  // Like Playwright, evaluate only the function's source and a serializable
  // argument in another realm, with no access to module-level bindings.
  runInNewContext(`(${installDesktopCatalogBridge.toString()})(expiresAt)`, {
    window: browserWindow,
    expiresAt,
    fetch,
  });
  return { bridge: browserWindow.researchVideoDesktop, fetch };
}

describe("signed-in Desktop catalog bridge fixture", () => {
  it("serializes the seven-method bridge and preserves signed-in setup and readiness", async () => {
    const { bridge, fetch } = isolatedBridge();
    expect(Object.keys(bridge).sort()).toEqual([
      "getNotificationSupport",
      "getReadiness",
      "getSetup",
      "getStatus",
      "onModelDownloadProgress",
      "onNotificationNavigation",
      "request",
    ]);
    expect(await bridge.getStatus()).toEqual({
      auth: { state: "signed_in", expiresAt },
      services: [],
    });
    expect(await bridge.getSetup()).toEqual({
      setup: {
        schemaVersion: 1,
        rightsAcknowledged: true,
        privacyAcknowledged: false,
        workerEnabled: false,
        translationConsent: false,
        captionProvider: "disabled",
        mediaProvider: "disabled",
        exportSourceProvider: "disabled",
        speechToTextProvider: "disabled",
        translationProvider: "disabled",
        updatedAt: expiresAt,
      },
      activeComponents: [],
    });
    expect(await bridge.getReadiness()).toEqual({
      schemaVersion: 1,
      generatedAt: expiresAt,
      components: [
        {
          component: "cloud_api",
          state: "ready",
          reason: "ready",
          remediation: "none",
          checkedAt: expiresAt,
        },
      ],
      operations: [
        "project_browsing",
        "verified_cached_review",
        "project_logging",
        "transcript_processing",
        "export_processing",
      ].map((operation) => ({
        operation,
        state: "ready",
        blockingComponents: [],
      })),
    });
    expect(await bridge.getNotificationSupport()).toEqual({
      available: false,
      reason: "unsupported_platform",
    });
    expect(bridge.onNotificationNavigation()()).toBeUndefined();
    expect(bridge.onModelDownloadProgress()()).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns the local 404 without making a cloud request", async () => {
    const { bridge, fetch } = isolatedBridge();
    expect(
      await bridge.request({
        target: "local",
        path: "/api/status",
        method: "GET",
      }),
    ).toEqual({ status: 404, body: "{}", contentType: "application/json" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forwards cloud reads and writes and preserves response metadata", async () => {
    const { bridge, fetch } = isolatedBridge();
    fetch.mockResolvedValueOnce(
      new Response("missing", {
        status: 404,
        headers: { "content-type": "text/plain" },
      }),
    );
    expect(
      await bridge.request({
        target: "cloud",
        path: "/api/missing",
        method: "GET",
      }),
    ).toEqual({ status: 404, body: "missing", contentType: "text/plain" });
    expect(fetch).toHaveBeenNthCalledWith(1, "/cloud-api/api/missing", {
      method: "GET",
    });
    fetch.mockResolvedValueOnce(
      new Response(new TextEncoder().encode("{}"), { status: 201 }),
    );
    expect(
      await bridge.request({
        target: "cloud",
        path: "/api/sources",
        method: "POST",
        body: "{}",
      }),
    ).toEqual({ status: 201, body: "{}", contentType: "application/json" });
    expect(fetch).toHaveBeenNthCalledWith(2, "/cloud-api/api/sources", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
  });
});
