// Shared signed-in Desktop fixture for browser tests with a routed cloud API.
// Keep this function self-contained: Playwright serializes it into the page.
export function installDesktopCatalogBridge(expiresAt: string) {
  Object.defineProperty(window, "researchVideoDesktop", {
    value: {
      async getStatus() {
        return { auth: { state: "signed_in", expiresAt }, services: [] };
      },
      onNotificationNavigation(listener: (target: unknown) => void) {
        Reflect.set(window, "desktopCatalogNotify", listener);
        return () => {
          if (Reflect.get(window, "desktopCatalogNotify") === listener)
            Reflect.deleteProperty(window, "desktopCatalogNotify");
        };
      },
      async getNotificationSupport() {
        return { available: false, reason: "unsupported_platform" };
      },
      onModelDownloadProgress() {
        return () => undefined;
      },
      async getSetup() {
        return {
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
        };
      },
      async getReadiness() {
        return {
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
        };
      },
      async request({
        target,
        path,
        method,
        body,
      }: {
        target: "cloud" | "local";
        path: string;
        method: string;
        body?: string;
      }) {
        if (target === "local")
          return {
            status: 404,
            body: "{}",
            contentType: "application/json",
          };
        const response = await fetch("/cloud-api" + path, {
          method,
          ...(body === undefined
            ? {}
            : { body, headers: { "content-type": "application/json" } }),
        });
        const contentType =
          response.headers.get("content-type") ?? "application/json";
        // The main process hands a shared preview or Page raster over as bytes, not text.
        return response.ok &&
          (contentType.startsWith("video/") || contentType.startsWith("image/"))
          ? {
              status: response.status,
              contentType,
              body: "",
              bytes: new Uint8Array(await response.arrayBuffer()),
            }
          : {
              status: response.status,
              contentType,
              body: await response.text(),
            };
      },
    },
  });
}
