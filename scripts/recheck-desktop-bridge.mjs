// Shared by the Desktop lanes of the whole-screen rechecks (#792, #791).
// The signed-in Desktop app's bridge, passing calls to the same real API.
export function desktopBridge() {
  const expiresAt = "2027-01-01T00:00:00.000Z";
  const nothing = () => () => undefined;
  // Signing out lasts until the page is loaded again.
  let auth = { state: "signed_in", expiresAt };
  window.researchVideoDesktop = {
    getStatus: async () => ({ auth, services: [] }),
    signOut: async () => (auth = { state: "signed_out" }),
    onNotificationNavigation: nothing,
    getNotificationSupport: async () => ({
      available: false,
      reason: "unsupported_platform",
    }),
    onModelDownloadProgress: nothing,
    getSetup: async () => ({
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
    }),
    getReadiness: async () => ({
      schemaVersion: 1,
      generatedAt: expiresAt,
      components: [],
      operations: [],
    }),
    async request({ target, path, method, body }) {
      if (target === "local")
        return { status: 404, body: "{}", contentType: "application/json" };
      const headers = {};
      if (method !== "GET" && method !== "HEAD") {
        const session = await fetch("/cloud-api/api/session").then((r) =>
          r.json(),
        );
        headers["x-vera-csrf"] = session.csrfToken;
        headers["content-type"] = "application/json";
      }
      const response = await fetch(`/cloud-api${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      });
      return {
        status: response.status,
        body: await response.text(),
        contentType: response.headers.get("content-type") ?? "application/json",
      };
    },
  };
}
