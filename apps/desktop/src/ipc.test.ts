import { describe, expect, it } from "vitest";

import {
  desktopIpcChannels,
  desktopLocalMediaTarget,
  isLocalFileProjectRequest,
  isPrivateLocalFilePath,
  isLocalTranscriptWorkspaceRequest,
  isOfflineSourceTransportFailure,
  isPrivateDesktopSetupPath,
  requireTrustedRenderer,
} from "./ipc.ts";

describe("desktop IPC sender policy", () => {
  it("accepts only a top-level trusted renderer frame", () => {
    const frame = { url: "rvc://app/index.html" } as {
      url: string;
      top?: unknown;
    };
    frame.top = frame;
    expect(() =>
      requireTrustedRenderer({ senderFrame: frame } as never),
    ).not.toThrow();
    for (const url of [
      "https://attacker.example/",
      "file:///tmp/index.html",
      "rvc://evil/index.html",
    ]) {
      const attacker = { url } as { url: string; top?: unknown };
      attacker.top = attacker;
      expect(() =>
        requireTrustedRenderer({ senderFrame: attacker } as never),
      ).toThrow("Untrusted");
    }
  });
});

describe("private local media protocol", () => {
  const source =
    "/api/projects/019fbb95-cd76-7920-93fa-e23ba755ee42/local-files/019fbb95-cd76-7920-93fa-e23ba755ee43";
  const url = `rvc://app${source}`;

  it("admits original and converted GETs with the exact validated query", () => {
    for (const suffix of [
      "/original",
      "/playable",
      "/playable?start=0",
      "/playable?start=31.25",
      "/playable?start=1e-7",
    ]) {
      expect(desktopLocalMediaTarget(url + suffix, "GET")).toBe(
        source + suffix,
      );
    }
  });

  it("rejects unsafe origins, methods, paths and queries", () => {
    for (const suffix of [
      "/original?start=0",
      "/playable?start=-1",
      "/playable?start=NaN",
      "/playable?start=Infinity",
      "/playable?start=1e999",
      "/playable?start=0x10",
      "/playable?start=",
      "/playable?start=%20",
      "/playable?start=1&start=2",
      "/playable?start=1&extra=2",
      "/playable?path=/etc/passwd",
      "/playable?start=1&",
      "/playable#fragment",
      "/playable#",
      "/playable?",
      "/preview",
      "/other/../playable",
      "/%2e%2e/playable",
      "/playable/other",
    ]) {
      expect(
        desktopLocalMediaTarget(url + suffix, "GET"),
        suffix,
      ).toBeUndefined();
    }
    for (const origin of [
      "https://app",
      "rvc://evil",
      "rvc://user@app",
      "rvc://app:1234",
      "rvc://app.evil",
    ]) {
      expect(
        desktopLocalMediaTarget(origin + source + "/playable", "GET"),
      ).toBeUndefined();
    }
    expect(desktopLocalMediaTarget("not a URL", "GET")).toBeUndefined();
    expect(desktopLocalMediaTarget(url + "/playable", "POST")).toBeUndefined();
    expect(desktopLocalMediaTarget(url + "/original", "HEAD")).toBeUndefined();
    expect(
      desktopLocalMediaTarget(
        url.replace(/019fbb95/u, "invalid") + "/playable",
        "GET",
      ),
    ).toBeUndefined();
  });

  it("denies playable through generic IPC independently of query validity", () => {
    for (const suffix of [
      "/playable",
      "/playable?start=31",
      "/playable?bad=1",
      "/other/../playable?start=1",
    ]) {
      const path = source + suffix;
      expect(isPrivateLocalFilePath(path)).toBe(true);
      expect(
        isLocalFileProjectRequest({ target: "local", method: "GET", path }),
      ).toBe(false);
    }
    expect(isPrivateLocalFilePath(source + "/preview")).toBe(false);
  });
});

describe("desktop IPC channel vocabulary", () => {
  it("keeps native setup actions separately named from the generic API proxy", () => {
    expect(Object.values(desktopIpcChannels)).toEqual([
      "desktop:get-status",
      "desktop:sign-in",
      "desktop:sign-out",
      "desktop:get-setup",
      "desktop:get-readiness",
      "desktop:update-setup",
      "desktop:check-recommended-setup",
      "desktop:apply-recommended-setup",
      "desktop:choose-setup-target",
      "desktop:start-model-download",
      "desktop:cancel-model-download",
      "desktop:model-download-progress",
      "desktop:timed-transcript-upload",
      "desktop:get-notification-preferences",
      "desktop:update-notification-preferences",
      "desktop:get-notification-support",
      "desktop:notification-navigation",
      "desktop:request",
      "desktop:choose-local-file",
      "desktop:pick-local-file",
      "desktop:commit-local-file",
      "desktop:discard-local-file",
    ]);
  });
});

it("keeps native file selection and original playback behind the trusted desktop bridge", () => {
  const project =
    "/api/projects/019fbb95-cd76-7920-93fa-e23ba755ee42/local-files";
  const source = project + "/019fbb95-cd76-7920-93fa-e23ba755ee43";
  expect(isPrivateLocalFilePath(project + "/native-selection")).toBe(true);
  expect(
    isPrivateLocalFilePath(project + "/any/../native-selection?unused=1"),
  ).toBe(true);
  expect(isPrivateLocalFilePath(source + "/original")).toBe(true);
  expect(isPrivateLocalFilePath(source + "/preview")).toBe(false);
  expect(
    isLocalFileProjectRequest({
      target: "local",
      method: "GET",
      path: source + "/availability",
    }),
  ).toBe(true);
  expect(
    isLocalFileProjectRequest({
      target: "local",
      method: "POST",
      path: source + "/transcript",
    }),
  ).toBe(true);
  expect(
    isLocalFileProjectRequest({
      target: "local",
      method: "GET",
      path: source + "/original",
    }),
  ).toBe(false);
  expect(
    isLocalFileProjectRequest({
      target: "cloud",
      method: "POST",
      path: source + "/transcript",
    }),
  ).toBe(false);
});

describe("desktop private setup route policy", () => {
  it("blocks canonical and traversal-spelled private routes", () => {
    expect(isPrivateDesktopSetupPath("/api/desktop-setup/runtime-config")).toBe(
      true,
    );
    expect(
      isPrivateDesktopSetupPath("/api/desktop-setup/recommended/apply"),
    ).toBe(true);
    expect(
      isPrivateDesktopSetupPath(
        "/api/desktop-setup/public/../runtime-config?ignored=1",
      ),
    ).toBe(true);
    expect(
      isPrivateDesktopSetupPath("/api/desktop-setup/working-files/clear"),
    ).toBe(true);
    expect(
      isPrivateDesktopSetupPath(
        "/api/desktop-setup/public/../working-files/clear?ignored=1",
      ),
    ).toBe(true);
    expect(isPrivateDesktopSetupPath("/api/desktop-setup/this-computer")).toBe(
      false,
    );
    expect(isPrivateDesktopSetupPath("/api/projects?limit=25")).toBe(false);
  });
});

describe("desktop transcript capability route policy", () => {
  const request = {
    target: "local" as const,
    method: "GET" as const,
    path: "/api/projects/019fbb95-cd76-7920-93fa-e23ba755e391/videos/019fbb95-cd76-7920-93fa-e23ba755e392/transcript?preferredLanguage=es-MX",
  };

  it("matches only the exact canonical local transcript GET", () => {
    expect(isLocalTranscriptWorkspaceRequest(request)).toBe(true);
    expect(
      isLocalTranscriptWorkspaceRequest({
        ...request,
        path: request.path.replace("?preferredLanguage=es-MX", ""),
      }),
    ).toBe(true);
    for (const candidate of [
      { ...request, target: "cloud" as const },
      { ...request, method: "POST" as const },
      { ...request, path: `${request.path}&extra=1` },
      {
        ...request,
        path: request.path.replace("/transcript?", "/other/../transcript?"),
      },
      { ...request, path: `https://attacker.example${request.path}` },
    ]) {
      expect(isLocalTranscriptWorkspaceRequest(candidate)).toBe(false);
    }
  });
});

describe("desktop source detail connectivity classification", () => {
  const input = {
    target: "cloud" as const,
    method: "GET",
    path: "/api/projects/019fbb95-cd76-7920-93fa-e23ba755ee42/sources/019fbb95-cd76-7920-93fa-e23ba755ee43",
  };
  const network = (code: string) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("fixture"), { code }),
    });
  it("classifies an exact cloud GET connectivity failure without broadening IPC", () => {
    expect(isOfflineSourceTransportFailure(input, network("ENETUNREACH"))).toBe(
      true,
    );
    expect(isOfflineSourceTransportFailure(input, network("ENOTFOUND"))).toBe(
      true,
    );
    for (const changed of [
      { ...input, method: "POST" },
      { ...input, target: "local" as const },
      { ...input, path: input.path + "/youtube-details" },
      { ...input, path: input.path + "?x=1" },
    ])
      expect(
        isOfflineSourceTransportFailure(changed, network("ENETUNREACH")),
      ).toBe(false);
  });
  it("does not turn unknown, TLS, redirect or authorization errors into offline availability", () => {
    for (const error of [
      new TypeError("redirect error"),
      network("CERT_HAS_EXPIRED"),
      new Error("Unauthorized"),
    ])
      expect(isOfflineSourceTransportFailure(input, error)).toBe(false);
  });
});
