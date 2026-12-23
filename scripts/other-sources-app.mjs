// The running app for the non-video source recheck (#795): the same isolated
// host as capture-research-composition.mjs (real cloud API and catalog on
// synthetic records, loopback only), plus a Viewer and the Desktop renderer.
import { randomUUID } from "node:crypto";
import { chromium } from "@playwright/test";
import {
  AudioMimeSchema,
  isDesktopAudioPlaybackPath,
  isDesktopResearchImageRead,
} from "@research-video/contracts";
import {
  LAUNCH_ARGS,
  newAppContext,
  startAppHost,
} from "./visual-fidelity-capture.mjs";

export const WAIT = { state: "visible", timeout: 30_000 };
export const launch = () =>
  chromium.launch({ headless: true, args: LAUNCH_ARGS });

/** Signed-in API calls in one browser context, as the app makes them. */
export async function api(context, app) {
  const session = await context.request.get(
    `${app.origin}/cloud-api/api/session`,
  );
  const { csrfToken } = await session.json();
  return async (method, path, data) => {
    const response = await context.request.fetch(
      `${app.origin}/cloud-api/api${path}`,
      {
        method,
        headers: { origin: app.origin, "x-vera-csrf": csrfToken },
        ...(data === undefined ? {} : { data }),
      },
    );
    if (!response.ok())
      throw new Error(
        `${method} ${path}: ${response.status()} ${await response.text()}`,
      );
    return response.status() === 204 ? undefined : response.json();
  };
}

/** Start the host and let a second synthetic account read the sample project. */
export async function startOtherSources(browser, mode) {
  const app = await startAppHost(mode);
  const owner = await newAppContext(browser, app);
  const viewer = await newAppContext(browser, app, "shell-viewer");
  try {
    const invite = await api(owner, app);
    const accept = await api(viewer, app);
    const { handle } = await accept("GET", "/session/profile");
    const invitation = await invite(
      "POST",
      `/projects/${app.sampleProject}/invitations`,
      {
        handle,
        role: "viewer",
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      },
    );
    await accept("PATCH", `/project-invitations/${invitation.id}`, {
      decision: "accept",
      expectedVersion: invitation.version,
      idempotencyKey: randomUUID(),
    });
  } finally {
    await owner.close();
    await viewer.close();
  }
  return app;
}

/**
 * One signed-in page. `desktop` mounts the real Desktop renderer
 * (desktop-main.tsx) over a stand-in bridge that forwards cloud calls to the
 * host and has no local agent. It is not Electron.
 */
export async function openAppPage(
  browser,
  app,
  { viewer = false, desktop = false } = {},
) {
  const context = await newAppContext(
    browser,
    app,
    viewer ? "shell-viewer" : app.code,
  );
  const page = await context.newPage();
  if (desktop) {
    await page.exposeFunction("desktopReturnsBytes", desktopReturnsBytes);
    await page.addInitScript(installDesktopRenderer, app.origin);
  }
  return { context, page };
}

// The rule in apps/desktop/src/main.ts (desktopIpcChannels.request): only these
// cloud reads come back as bytes. Everything else is read as text, which
// destroys a picture or a PDF, so the stand-in must do the same.
function desktopReturnsBytes(path, method, ok, mediaType) {
  return (
    ok &&
    method === "GET" &&
    ((isDesktopResearchImageRead(path) &&
      ["image/png", "image/jpeg", "image/webp"].includes(mediaType)) ||
      (isDesktopAudioPlaybackPath(path) &&
        AudioMimeSchema.safeParse(mediaType).success))
  );
}

// Serialized into the page.
function installDesktopRenderer(origin) {
  if (window.location.origin !== origin) return;
  const expiresAt = "2027-01-01T00:00:00.000Z";
  const none = () => () => undefined;
  window.researchVideoDesktop = {
    getStatus: async () => ({
      auth: { state: "signed_in", expiresAt },
      services: [],
    }),
    onNotificationNavigation: none,
    getNotificationSupport: async () => ({
      available: false,
      reason: "unsupported_platform",
    }),
    onModelDownloadProgress: none,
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
    async request({ target, path, method, body, bytes, contentType }) {
      if (target !== "cloud")
        return {
          status: 404,
          body: "{}",
          contentType: "application/json",
        };
      const url = new URL(`/cloud-api${path}`, origin);
      if (url.origin !== origin || !url.pathname.startsWith("/cloud-api/api/"))
        throw new Error("Unexpected Desktop cloud route");
      const headers = {};
      if (method !== "GET" && method !== "HEAD") {
        const session = await fetch(`${origin}/cloud-api/api/session`, {
          credentials: "same-origin",
        });
        headers["x-vera-csrf"] = (await session.json()).csrfToken;
        if (body !== undefined || bytes)
          headers["content-type"] = contentType ?? "application/json";
      }
      const response = await fetch(url.href, {
        method,
        headers,
        credentials: "same-origin",
        redirect: "error",
        ...(bytes ? { body: bytes } : body === undefined ? {} : { body }),
      });
      const type = response.headers.get("content-type") ?? "application/json";
      const asBytes = await window.desktopReturnsBytes(
        path,
        method,
        response.ok,
        type.split(";", 1)[0],
      );
      return {
        status: response.status,
        contentType: asBytes ? type.split(";", 1)[0] : type,
        ...(asBytes
          ? { body: "", bytes: new Uint8Array(await response.arrayBuffer()) }
          : { body: await response.text() }),
      };
    },
  };
}

/** Open the sample project's Sources, however this renderer starts. */
export async function openSources(page, app, desktop = false) {
  await page.goto(`${app.origin}/`, { waitUntil: "load" });
  if (!desktop)
    await page
      .getByRole("link", { name: /^Open Urban Heat Research in Research/ })
      .click();
  await page.getByRole("region", { name: "Research sources" }).waitFor(WAIT);
  // Desktop opens the account's first project, which may be another one.
  if (desktop)
    await page.getByLabel("Target project").selectOption(app.sampleProject);
}
