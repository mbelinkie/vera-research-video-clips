// The running app for the video source recheck (#794): the isolated host of
// capture-research-composition.mjs (real cloud API and catalog on synthetic
// records, loopback only) with a Viewer, an Editor, a local video file, a
// stand-in YouTube player that keeps time, and the Desktop renderer.
import { randomUUID } from "node:crypto";
import { newAppContext, startAppHost } from "./visual-fidelity-capture.mjs";

export const WAIT = { state: "visible", timeout: 30_000 };
export const LOCAL_TITLE = "Fairmount walk";

/** Signed-in API calls in one browser context, as the app makes them. */
export async function api(context, app) {
  const session = await context.request.get(
    `${app.origin}/cloud-api/api/session`,
  );
  const { csrfToken } = await session.json();
  return async (method, route, data) => {
    const response = await context.request.fetch(
      `${app.origin}/cloud-api/api${route}`,
      {
        method,
        headers: { origin: app.origin, "x-vera-csrf": csrfToken },
        ...(data === undefined ? {} : { data }),
      },
    );
    if (!response.ok())
      throw new Error(
        `${method} ${route}: ${response.status()} ${await response.text()}`,
      );
    return response.status() === 204 ? undefined : response.json();
  };
}

/** Sign in project members and let each accept a real invitation. */
export async function inviteFixtureMembers(browser, app, roles) {
  const project = `/projects/${app.sampleProject}`;
  const owner = await newAppContext(browser, app);
  const contexts = [owner];
  try {
    const asOwner = await api(owner, app);
    for (const role of roles) {
      const context = await newAppContext(browser, app, `shell-${role}`);
      contexts.push(context);
      const member = await api(context, app);
      const { handle } = await member("GET", "/session/profile");
      const invitation = await asOwner("POST", `${project}/invitations`, {
        handle,
        role,
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      });
      await member("PATCH", `/project-invitations/${invitation.id}`, {
        decision: "accept",
        expectedVersion: invitation.version,
        idempotencyKey: randomUUID(),
      });
    }
  } finally {
    for (const context of contexts) await context.close();
  }
}

export async function startVideoHost(browser, roles = ["viewer", "editor"]) {
  const app = await startAppHost("local-video");
  try {
    await inviteFixtureMembers(browser, app, roles);
    return app;
  } catch (error) {
    await app.stop();
    throw error;
  }
}

/** An isolated host where the Producer releases the queued transcript. */
export async function startPendingVideoHost(browser, role) {
  const app = await startAppHost("transcript-pending");
  let owner;
  try {
    if (role === "viewer") await inviteFixtureMembers(browser, app, ["viewer"]);
    owner = await newAppContext(browser, app);
    const asOwner = await api(owner, app);
    return {
      ...app,
      asOwner,
      releaseTranscript: () => asOwner("POST", "/fixture/release-transcript"),
      async stop() {
        try {
          await owner.close();
        } finally {
          await app.stop();
        }
      },
    };
  } catch (error) {
    await owner?.close();
    await app.stop();
    throw error;
  }
}

// Serialized into the page. A player that keeps real time and paints nothing:
// YouTube itself is never contacted. `window.recheckPlayer` lets a check read
// where it is, or move it near an Out instead of waiting.
function installPlayer() {
  window.recheckCalls = [];
  window.YT = {
    PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 },
    Player: class {
      constructor(_element, options) {
        this.events = options.events;
        this.at = 0;
        this.started = undefined;
        window.recheckPlayer = this;
        setTimeout(() => this.events.onReady(), 0);
      }
      cueVideoById() {}
      loadVideoById({ startSeconds = 0 }) {
        this.seekTo(startSeconds);
        this.playVideo();
      }
      destroy() {}
      getDuration() {
        return 862;
      }
      getCurrentTime() {
        return this.started === undefined
          ? this.at
          : this.at + (performance.now() - this.started) / 1000;
      }
      playVideo() {
        this.started ??= performance.now();
        window.recheckCalls.push("play");
        this.events.onStateChange({ data: 1 });
      }
      pauseVideo() {
        this.at = this.getCurrentTime();
        this.started = undefined;
        window.recheckCalls.push("pause");
        this.events.onStateChange({ data: 2 });
      }
      seekTo(seconds) {
        this.at = seconds;
        if (this.started !== undefined) this.started = performance.now();
        window.recheckCalls.push(seconds);
      }
      setVolume(volume) {
        this.volume = volume;
      }
      mute() {
        this.muted = true;
      }
      unMute() {
        this.muted = false;
      }
    },
  };
}

// VERA Desktop talks to YouTube's embed page by messages instead. This page
// answers them from the same stand-in player.
const embedPage = `<!doctype html><script>(${installPlayer})();
  const say = (event, info) =>
    parent.postMessage(JSON.stringify({ event, info }), "*");
  const player = new YT.Player("", { events: {
    onReady() {},
    onStateChange: ({ data }) => say("onStateChange", { playerState: data }),
  } });
  addEventListener("message", ({ data }) => {
    const { event, func, args = [] } = JSON.parse(data);
    if (event === "listening")
      return say("initialDelivery", { duration: 862, currentTime: 0 });
    if (func === "getCurrentTime" || func === "getDuration")
      return say("infoDelivery", {
        duration: 862, currentTime: player.getCurrentTime() });
    player[func]?.(...args);
    say("infoDelivery", { currentTime: player.getCurrentTime() });
  });
</script>`;

// Serialized into the page. The real Desktop renderer (desktop-main.tsx) over
// a stand-in bridge: cloud calls go to the host, and there is no local agent.
// It is not Electron. Like the main process, only pictures, audio and the
// shared preview come back as bytes.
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
    async request({ target, path: route, method, body, bytes, contentType }) {
      const none = { status: 404, body: "{}", contentType: "application/json" };
      if (target !== "cloud") return none;
      const url = new URL(`/cloud-api${route}`, origin);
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
      const asBytes = response.ok && /^(image|audio|video)\//.test(type);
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

/** One signed-in page, as the Producer or an invited project member. */
export async function openAppPage(
  browser,
  app,
  { role = "producer", desktop = false } = {},
) {
  const context = await newAppContext(
    browser,
    app,
    role === "producer" ? app.code : `shell-${role}`,
  );
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: app.origin,
  });
  const page = await context.newPage();
  await page.addInitScript(installPlayer);
  if (desktop) {
    await page.addInitScript(installDesktopRenderer, app.origin);
    await page.route("https://www.youtube-nocookie.com/embed/**", (route) =>
      route.fulfill({ contentType: "text/html", body: embedPage }),
    );
  }
  return { context, page };
}

/** The sample project's Sources, however this renderer starts. */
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

/** The video, with its transcript and player ready. */
export async function openVideo(page, app, desktop = false) {
  await openSources(page, app, desktop);
  await page.getByRole("button", { name: /^Cooling cities/ }).click();
  await videoReady(page);
}
export async function videoReady(page) {
  await page.locator('.video-transcript [data-text="1"]').waitFor(WAIT);
  await page
    .locator('.video-rail-embed[data-player-state="ready"]')
    .waitFor(WAIT);
  await page
    .locator('.video-rail [data-f="list"] [data-open]')
    .first()
    .waitFor(WAIT);
}

export async function openLocal(page, app, desktop = false) {
  await openSources(page, app, desktop);
  await page.getByRole("button", { name: LOCAL_TITLE }).first().click();
  await localReady(page);
}
export async function localReady(page) {
  const video = page.getByLabel("Shared video preview", { exact: true });
  await video.waitFor(WAIT);
  await page.waitForFunction(
    (element) => element.readyState >= 1,
    await video.elementHandle(),
  );
  await page
    .getByText("Approximate cue timing.", { exact: false })
    .waitFor(WAIT);
}

export async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
}

/** Run something in the page that holds the stand-in player. */
export async function inPlayer(page, run, value) {
  const embed = page
    .frames()
    .find((frame) => frame.url().includes("youtube-nocookie.com/embed/"));
  return (embed ?? page).evaluate(run, value);
}
