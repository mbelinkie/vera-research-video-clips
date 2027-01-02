import { isKeywordRead } from "../fixtures/keyword-page-delta.ts";
import { createHash, randomUUID } from "node:crypto";
import { installDesktopCatalogBridge } from "./fixtures/desktop-catalog-bridge.ts";
import { createPostgresDatabase } from "@research-video/db-cloud";
import {
  reconcileLedger,
  seededRandom,
  type LedgerRecord,
  type LedgerEvent,
} from "./concurrency-ledger.ts";
import {
  expect,
  test,
  request as playwrightRequest,
  type BrowserContext,
  type Browser,
  type Page,
  type Locator,
  type Request,
  type Response,
} from "@playwright/test";
import {
  confirmedClipExportSourceRights,
  CreateTranscriptClipItemRequestSchema,
  libraryPageSize,
  PublishedClipEvidenceTracksSchema,
  type CreateTranscriptClipItemRequest,
  type ExportSettingsPreview,
  type OwnHomeState,
  type OwnSignInMethods,
  type ProjectRightsBasis,
  type ProjectPaidServices,
  type PaidService,
  type UpdateProjectRightsBasisRequest,
} from "@research-video/contracts";

import {
  members632Codes,
  peopleFixture,
  role285Codes,
  settings735Codes,
  settings735RosterCodes,
} from "./people-fixture.ts";
import { DemoProvider } from "../../scripts/producer-controls/demo.ts";
import { requestPeopleCatalog } from "../../scripts/producer-controls/people-providers.ts";
import { startControls } from "../../scripts/producer-controls/server.ts";
import { usageLimits } from "../../apps/cloud-api/src/usage-limits.ts";
import { unavailablePage } from "../../scripts/pilot-host/off-mac-worker.ts";
import { immediateBatchRequest } from "../../apps/web/src/immediate-transcript.ts";

type FakeCode =
  | "alice"
  | "bob"
  | "carol"
  | "renew1054owner"
  | "live276owner"
  | "rights335owner"
  | "expiry622owner"
  | "expiry622editor"
  | "expiry1025wide"
  | "expiry1025compact"
  | "expiry772owner"
  | "expiry772other"
  | "onboarding573wide"
  | "onboarding573compact"
  | "profile538"
  | "rs307wideowner"
  | "rs307wideproducer"
  | "rs307wideguest"
  | "rs307compactowner"
  | "rs307compactproducer"
  | "rs307compactguest"
  | "home611ownerwide"
  | "home611viewerwide"
  | "home611ownercompact"
  | "home611viewercompact"
  | "reload810owner"
  | "reload810member"
  | "reload810other"
  | "home1060owner"
  | "home611old"
  | "home611new"
  | "signin850"
  | "signin850other"
  | "shell306owner"
  | "shell306editor"
  | keyof typeof peopleFixture.subjects
  | (typeof role285Codes)[number]
  | (typeof members632Codes)[number]
  | (typeof settings735Codes)[keyof typeof settings735Codes]
  | (typeof settings735RosterCodes)[keyof typeof settings735RosterCodes];

/** Every opened project notes the person's own last mode (#306). That is never a
 * change to the project, so tests that count changes leave it out. */
const isOwnMark = (url: string) => /\/api\/projects\/[^/]+\/opened$/u.test(url);

async function completeLogin(context: BrowserContext, code: FakeCode) {
  // Production CSP now permits the hosted API. Synthetic signed-in tests
  // must not contact YouTube unless a test supplies its own offline page route.
  await context.route(
    /^https:\/\/(?:[^/]+\.)?(?:youtube(?:-nocookie)?\.com|ytimg\.com|googlevideo\.com)(?:\/|$)/u,
    (route) => route.abort(),
  );
  // A fake IdP with a nonresolving DNS name cannot be reliably intercepted
  // after an HTTP 303 navigation. The browser context's request client shares
  // cookies with its pages: retain the real login transaction, then complete
  // the test-only fake provider callback through a top-level navigation.
  const initial = await context.request.get("/cloud-api/auth/login", {
    maxRedirects: 0,
  });
  expect(initial.status()).toBe(303);
  const url = new URL(initial.headers().location!);
  expect(url.origin).toBe("https://idp.example");
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")?.length).toBe(43);
  expect(url.searchParams.get("nonce")?.length).toBe(43);
  expect(url.searchParams.get("redirect_uri")).toBe(
    "https://127.0.0.1:43177/cloud-api/auth/callback",
  );
  const page = await context.newPage();
  await page.goto(
    `/cloud-api/auth/callback?state=${encodeURIComponent(url.searchParams.get("state")!)}&code=${code}`,
  );
  return page;
}

async function signIn(
  context: BrowserContext,
  code: FakeCode,
  displayName: string = code,
) {
  const page = await completeLogin(context, code);
  const profileName = page.getByLabel("Your name");
  if (!(await session(context)).registered) {
    await expect(profileName).toBeVisible();
    await profileName.fill(code);
    await page.getByRole("button", { name: "Continue" }).click();
  }
  await expect(signedInAs(page, displayName)).toBeVisible();
  return page;
}

const discordFixtureEnabled = process.env.VERA1047_BROWSER_DISCORD === "1";

async function beginFakeDiscord(context: BrowserContext, link = false) {
  const response = link
    ? await api(context, "/cloud-api/auth/discord/link", "POST")
    : await context.request.get("/cloud-api/auth/discord/login", {
        maxRedirects: 0,
      });
  expect(response.status()).toBe(link ? 200 : 303);
  const url = new URL(
    link ? (await response.json()).authorizeUrl : response.headers().location!,
  );
  expect(url.origin).toBe("https://discord.com");
  expect(url.searchParams.get("scope")).toBe("identify");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")?.length).toBe(43);
  expect(url.searchParams.get("state")?.length).toBe(43);
  return (
    "/cloud-api/auth/discord/callback?state=" +
    encodeURIComponent(url.searchParams.get("state")!)
  );
}

// Exercise the mounted button and the real server login/callback, without
// following the external authorization redirect. The synthetic IdP is just
// the selected callback result; preserve the server's browser-binding cookie.
async function clickFakeDiscord(page: Page, result: string) {
  const login = /\/cloud-api\/auth\/discord\/login(?:\?|$)/u;
  await page
    .context()
    .route("https://discord.com/**", (route) => route.abort());
  await page.route(login, async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(303);
    const url = new URL(response.headers().location!);
    expect(url.origin).toBe("https://discord.com");
    expect(url.pathname).toBe("/oauth2/authorize");
    expect(url.searchParams.get("scope")).toBe("identify");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")?.length).toBe(43);
    expect(url.searchParams.get("state")?.length).toBe(43);
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    expect(callback.origin).toBe("https://127.0.0.1:43177");
    expect(callback.pathname).toBe("/cloud-api/auth/discord/callback");
    callback.search = `state=${encodeURIComponent(url.searchParams.get("state")!)}&${result}`;
    await route.fulfill({
      response,
      headers: { ...response.headers(), location: callback.href },
    });
  });
  try {
    const callback = page.waitForResponse((response) =>
      response.url().includes("/cloud-api/auth/discord/callback?"),
    );
    await page.getByRole("button", { name: "Continue with Discord" }).click();
    expect((await callback).status()).toBe(303);
  } finally {
    await page.unroute(login);
  }
}

test("1047 Discord routes are absent when switched off, with Cognito unchanged", async ({
  browser,
}) => {
  test.skip(
    discordFixtureEnabled,
    "Run with the default-off synthetic fixture",
  );
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    for (const prefix of ["", "/cloud-api"]) {
      for (const [method, route] of [
        ["GET", "login"],
        ["GET", "callback"],
        ["POST", "link"],
        ["HEAD", "login"],
      ] as const) {
        const response = await context.request.fetch(
          prefix + "/auth/discord/" + route,
          { method, maxRedirects: 0 },
        );
        expect(response.status()).toBe(404);
      }
    }
    const page = await context.newPage();
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "Continue with Discord" }),
    ).toHaveCount(0);
    const signedIn = await signIn(context, "alice");
    await signedIn.locator("[data-acct-btn]").click();
    await expect(
      signedIn.getByRole("menuitem", { name: "Your settings" }),
    ).toBeVisible();
    await signedIn.getByRole("menuitem", { name: "Your settings" }).click();
    const settings = signedIn.getByRole("dialog", { name: "Your settings" });
    await expect(
      settings.getByLabel("Preferred transcript language"),
    ).toBeEnabled();
    await expect(
      settings.getByRole("button", { name: "Connect Discord" }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("1170 Reading settings save the real account language and select or clear a synthetic provider", async ({
  browser,
}, testInfo) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });
  const providerId = "fixture-translate";
  const now = "2026-12-28T00:00:00.000Z";
  let preference:
    | {
        service: "translation";
        providerId: string;
        version: number;
        updatedAt: string;
      }
    | undefined = {
    service: "translation",
    providerId: "retired-translate",
    version: 3,
    updatedAt: now,
  };
  const writes: string[] = [];
  let rejectNextSave = false;
  let original: string | undefined;
  try {
    const page = await signIn(context, "alice");
    async function capture(state: string) {
      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 1024, height: 768 },
      ]) {
        await page.setViewportSize(viewport);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        if (state === "account-menu") {
          await expect(
            page.getByRole("menuitem", { name: "Your settings" }),
          ).toBeInViewport();
        } else {
          const settings = page.getByRole("dialog", { name: "Your settings" });
          await expect(
            settings.getByRole("button", { name: "Close Your settings" }),
          ).toBeInViewport();
          if (state !== "discord-you") {
            await expect(
              settings.getByLabel("Preferred transcript language"),
            ).toBeInViewport();
            await expect(
              settings.getByLabel("Saved translation provider"),
            ).toBeInViewport();
          }
        }
        const size = `${viewport.width}x${viewport.height}`;
        const name = `1170-${state}-${size}`;
        const path = testInfo.outputPath(`${name}.png`);
        await page.screenshot({ path, animations: "disabled", caret: "hide" });
        await testInfo.attach(name, { path, contentType: "image/png" });
      }
    }
    original = (
      await json<{ preferredLanguage: string }>(
        await api(context, "/cloud-api/api/session/profile"),
      )
    ).preferredLanguage;
    // Only the provider catalogue and selection are synthetic; the language
    // uses the real browser session/profile API and survives a genuine reload.
    await context.route(
      "**/cloud-api/api/language-service-providers",
      (route) =>
        route.fulfill({
          json: [
            {
              id: providerId,
              service: "translation",
              displayName: "Fixture Translate",
              adapterContractVersion: 1,
              configurationRevision: "cfg-1",
              capabilityRevision: "cap-1",
              supportedLanguages: [
                {
                  language: "es",
                  roles: ["target"],
                  supportsAutoDetection: false,
                },
              ],
              inputModes: ["text_segments"],
              state: "enabled",
              disclosure: {
                version: 1,
                title: "Transcript text",
                summary: "Synthetic",
                dataCategories: ["transcript_text"],
                publishedAt: now,
              },
              pricing: {
                currency: "USD",
                unit: "characters",
                amountMicros: 1,
                quantity: 1,
                effectiveAt: now,
              },
            },
          ],
        }),
    );
    await context.route(
      "**/cloud-api/api/account/cloud-provider-selection-preferences",
      (route) => route.fulfill({ json: preference ? [preference] : [] }),
    );
    await context.route(
      "**/cloud-api/api/account/cloud-provider-selection-preferences/translation",
      async (route) => {
        const method = route.request().method();
        const command = route.request().postDataJSON();
        expect(command.expectedVersion).toBe(preference?.version ?? 0);
        expect(command.idempotencyKey).toEqual(expect.any(String));
        if (rejectNextSave) {
          rejectNextSave = false;
          await route.fulfill({
            status: 409,
            json: {
              error: { code: "conflict", message: "Synthetic conflict" },
            },
          });
          return;
        }
        writes.push(method);
        if (method === "DELETE") {
          preference = undefined;
          await route.fulfill({ status: 204 });
        } else {
          expect(method).toBe("PUT");
          expect(command.providerId).toBe(providerId);
          preference = {
            service: "translation",
            providerId,
            version: (preference?.version ?? 0) + 1,
            updatedAt: now,
          };
          await route.fulfill({ json: preference });
        }
      },
    );
    const unexpected: string[] = [];
    page.on("request", (req) => {
      if (
        req.method() !== "GET" &&
        /(?:launch-grant|access-request|translation-jobs|consent|transcription-jobs)/u.test(
          req.url(),
        )
      )
        unexpected.push(req.url());
    });
    const open = async (first = false) => {
      await page.locator("[data-acct-btn]").click();
      const item = page.getByRole("menuitem", { name: "Your settings" });
      await expect(item).toBeVisible();
      if (first) await capture("account-menu");
      await item.click();
      const settings = page.getByRole("dialog", { name: "Your settings" });
      if (discordFixtureEnabled) {
        await expect(
          settings.getByText("Email and password", { exact: true }),
        ).toBeVisible();
        await expect(
          settings.getByRole("button", { name: "Connect Discord" }),
        ).toBeEnabled();
        if (first) await capture("discord-you");
        await settings
          .getByRole("button", { name: "Reading", exact: true })
          .click();
      }
      return settings;
    };
    let dialog = await open(true);
    const language = () => dialog.getByLabel("Preferred transcript language");
    const provider = () => dialog.getByLabel("Saved translation provider");
    await expect(language()).toHaveValue(original);
    await expect(provider()).toHaveValue("retired-translate");
    await expect(provider().locator("option:checked")).toHaveText(
      "retired-translate — saved, unavailable",
    );
    // Check the native option property: Playwright's disabled matcher can
    // report a disabled option inside an enabled select as enabled.
    await expect(provider().locator("option:checked")).toHaveJSProperty(
      "disabled",
      true,
    );
    await expect(
      dialog.getByRole("button", { name: /(?:Request|Withdraw) access/u }),
    ).toHaveCount(0);
    await expect(
      dialog.getByText(
        "Saving a provider never starts paid work. You still pick a project, see the estimate and press Start.",
      ),
    ).toBeVisible();
    await capture("unavailable");
    // A narrow window keeps both settings reachable without sideways scroll.
    await page.setViewportSize({ width: 480, height: 800 });
    for (const field of [language(), provider()]) {
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeInViewport({ ratio: 1 });
    }
    expect(
      await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);
    const narrow = testInfo.outputPath("1170-narrow-480x800.png");
    await page.screenshot({ path: narrow, animations: "disabled" });
    await testInfo.attach("1170-narrow-480x800", {
      path: narrow,
      contentType: "image/png",
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const nextLanguage = original === "es" ? "fr" : "es";
    await language().selectOption(nextLanguage);
    await expect(language()).toHaveValue(nextLanguage);
    await expect(language()).toBeEnabled();
    await provider().selectOption("");
    await expect(provider()).toBeEnabled();
    await expect(provider()).toHaveValue("");
    await expect(provider().locator("option:checked")).toHaveText(
      "None (free only)",
    );
    await provider().selectOption(providerId);
    await expect(provider()).toHaveValue(providerId);
    await expect(provider()).toBeEnabled();
    await capture("selected");
    await dialog.getByRole("button", { name: "Close Your settings" }).click();
    await expect(page.locator("[data-acct-btn]")).toBeFocused();
    await page.reload();
    dialog = await open();
    await expect(language()).toHaveValue(nextLanguage);
    await expect(provider()).toHaveValue(providerId);
    await provider().selectOption("");
    await expect(provider()).toBeEnabled();
    await expect(provider()).toHaveValue("");
    await capture("cleared");
    await page.reload();
    dialog = await open();
    await expect(provider()).toBeEnabled();
    await expect(provider()).toHaveValue("");
    await capture("none");
    rejectNextSave = true;
    await provider().selectOption(providerId);
    await expect(dialog.getByRole("alert")).toContainText(
      "Unable to confirm provider settings",
    );
    await expect(provider()).toBeDisabled();
    await expect(provider()).toHaveValue("");
    await capture("error");
    await dialog.getByRole("button", { name: "Retry provider" }).click();
    await expect(provider()).toBeEnabled();
    await expect(provider()).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-acct-btn]")).toBeFocused();
    expect(writes).toEqual(["DELETE", "PUT", "DELETE"]);
    expect(unexpected).toEqual([]);
  } finally {
    if (original)
      await api(context, "/cloud-api/api/session/profile", "PATCH", {
        preferredLanguage: original,
      });
    await context.close();
  }
});

test("981 Your settings has a YouTube comments line only where VERA checks comments", async ({
  context,
}, testInfo) => {
  const page = await signIn(context, "alice");
  const open = async () => {
    await page.locator("[data-acct-btn]").click();
    await page.getByRole("menuitem", { name: "Your settings" }).click();
    return page.getByRole("dialog", { name: "Your settings" });
  };
  let dialog = await open();
  await expect(dialog.getByRole("button", { name: "Reading" })).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "YouTube comments" }),
  ).toHaveCount(0);

  // The fixture has no YouTube key, so say the server checks comments.
  await page.route("**/cloud-api/api/session", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), youtubeComments: true },
    });
  });
  let enabled = true;
  await page.route(
    "**/cloud-api/api/session/youtube-comments",
    async (route) => {
      if (route.request().method() === "PATCH")
        enabled = route.request().postDataJSON().enabled;
      await route.fulfill({ json: { enabled } });
    },
  );
  await page.route("**/cloud-api/api/session/youtube-comments/claim", (route) =>
    route.fulfill({ json: { card: null } }),
  );
  await page.reload();
  dialog = await open();
  await dialog.getByRole("button", { name: "YouTube comments" }).click();
  const choice = dialog.getByRole("switch", { name: "YouTube comments" });
  await expect(choice).toBeChecked();
  await expect(choice).toBeEnabled();
  for (const width of [1280, 1024, 480]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(choice).toBeInViewport({ ratio: 1 });
    expect(
      await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);
    const path = testInfo.outputPath(`981-settings-${width}.png`);
    await page.screenshot({ path, animations: "disabled" });
    await testInfo.attach(`981-settings-${width}`, {
      path,
      contentType: "image/png",
    });
  }
  await choice.click();
  await expect(choice).not.toBeChecked();
  expect(enabled).toBe(false);
  await page.reload();
  dialog = await open();
  await dialog.getByRole("button", { name: "YouTube comments" }).click();
  await expect(choice).not.toBeChecked();
});

test("1045 Discord-1, Discord-6 and Discord-7 whole-window evidence", async ({
  browser,
}, testInfo) => {
  test.skip(
    !discordFixtureEnabled,
    "Requires explicit synthetic-only Discord fixture",
  );
  const options = {
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  };
  const guest = await browser.newContext(options);
  const owner = await browser.newContext(options);
  async function capture(page: Page, screen: string) {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const path = testInfo.outputPath(`${screen}-1280x800.png`);
    await page.screenshot({ path, animations: "disabled", caret: "hide" });
    await testInfo.attach(`${screen} whole window (1280x800)`, {
      path,
      contentType: "image/png",
    });
  }
  try {
    const guestPage = await guest.newPage();
    await guestPage.goto("/");
    await expect(
      guestPage.getByRole("button", { name: "Continue with Discord" }),
    ).toBeVisible();
    await expect(
      guestPage.getByRole("button", { name: "Use email and password" }),
    ).toBeVisible();
    await capture(guestPage, "Discord-1");

    await clickFakeDiscord(guestPage, "code=approved");
    await expect(signedInAs(guestPage, "approved.discord")).toBeVisible();
    const ownerPage = await signIn(owner, "alice");
    const projects = await json<Array<{ id: string; name: string }>>(
      await api(owner, "/cloud-api/api/projects"),
    );
    const shared = projects.find(
      (project) => project.name === "RS1047 invited",
    );
    expect(shared).toBeDefined();
    await openProjectInUi(ownerPage, shared!.id);
    await ownerPage.locator("[data-acct-btn]").click();
    await ownerPage.getByRole("menuitem", { name: "Your settings" }).click();
    const settings = ownerPage.getByRole("dialog", { name: "Your settings" });
    await expect(
      settings.getByText("Email and password", { exact: true }),
    ).toBeVisible();
    await expect(
      settings.getByRole("button", { name: "Connect Discord" }),
    ).toBeEnabled();
    for (const name of ["Connect Discord", "Close Your settings"]) {
      const button = settings.getByRole("button", { name, exact: true });
      await expect(button).toHaveCSS("background-color", "rgb(28, 32, 40)");
      await expect(button).toHaveCSS("color", "rgb(231, 228, 221)");
    }
    await expect(
      settings.getByText("alice@example.test", { exact: true }),
    ).toBeVisible();
    await capture(ownerPage, "Discord-7");
    await settings.getByRole("button", { name: "Close Your settings" }).click();

    const members = await openMembers(ownerPage);
    await expect(
      members.getByText("approved.discord on Discord", { exact: true }),
    ).toBeVisible();
    await expect(members.getByLabel("Role for approved.discord")).toBeVisible();
    await capture(ownerPage, "Discord-6");
  } finally {
    await Promise.all([guest.close(), owner.close()]);
  }
});

test("1047 synthetic Discord browser admission, names and canonical linking (#1045 screens)", async ({
  browser,
}) => {
  test.skip(
    !discordFixtureEnabled,
    "Requires explicit synthetic-only Discord fixture",
  );
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const guest = await browser.newContext({ ignoreHTTPSErrors: true });
  const unknown = await browser.newContext({ ignoreHTTPSErrors: true });
  const linked = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    // Test-only provider. No browser request may contact the real Discord site.
    // The initial API login helper never follows the provider redirect.
    const unknownPage = await unknown.newPage();
    await unknownPage.goto("/");
    await expect(
      unknownPage.getByRole("button", { name: "Continue with Discord" }),
    ).toBeVisible();
    await expect(
      unknownPage.getByRole("button", { name: "Use email and password" }),
    ).toBeVisible();
    await clickFakeDiscord(unknownPage, "error=access_denied");
    await expect(unknownPage.getByRole("status")).toHaveText(
      "Discord sign-in was cancelled.",
    );
    await clickFakeDiscord(unknownPage, "error=temporarily_unavailable");
    await expect(unknownPage.getByRole("status")).toHaveText(
      "Discord sign-in is unavailable. Try again later.",
    );
    await clickFakeDiscord(unknownPage, "code=unknown");
    await expect(unknownPage.getByRole("status")).toHaveText(
      "Discord account approval is required.",
    );
    await expect(unknownPage).not.toHaveURL(/signin=|state=|code=/u);
    const rejected = await unknown.request.get(
      (await beginFakeDiscord(unknown)) + "&code=unknown",
      { maxRedirects: 0, headers: { accept: "application/json" } },
    );
    expect(rejected.status()).toBe(403);
    expect((await rejected.json()).error.code).toBe("discord_not_approved");
    expect(await session(unknown)).toMatchObject({
      authenticated: false,
      registered: false,
    });
    expect(
      (await unknown.request.get("/cloud-api/api/projects")).status(),
    ).toBe(401);
    expect(
      (await unknown.request.get("/cloud-api/api/projects/discover")).status(),
    ).toBe(401);

    const ownerPage = await signIn(owner, "alice");
    const ownerId = (await session(owner)).user!.id;
    // A forged success query cannot establish a connection.
    await ownerPage.goto("/?signin=discord_linked");
    await expect(signedInAs(ownerPage, "alice")).toBeVisible();
    await expect(
      ownerPage.getByText("Discord is connected.", { exact: true }),
    ).toHaveCount(0);
    const projects = await json<
      Array<{ id: string; name: string; currentUserRole: string }>
    >(await api(owner, "/cloud-api/api/projects"));
    const shared = projects.find(
      (project) => project.name === "RS1047 invited",
    )!;
    const privateProject = projects.find(
      (project) => project.name === "RS1047 private",
    )!;
    expect(shared).toBeDefined();
    expect(privateProject).toBeDefined();

    const guestPage = await guest.newPage();
    await guestPage.goto("/");
    await clickFakeDiscord(guestPage, "code=approved");
    await expect(signedInAs(guestPage, "approved.discord")).toBeVisible();
    const identity = await session(guest);
    expect(identity).toMatchObject({
      authenticated: true,
      registered: true,
      user: { displayName: "approved.discord" },
    });
    const guestId = identity.user!.id;
    expect(JSON.stringify(identity)).not.toContain("9007199254741001");
    expect(JSON.stringify(identity)).not.toContain("synthetic-discord-access");
    expect(JSON.stringify(identity)).not.toContain("synthetic-discord-refresh");
    expect(
      (await guest.cookies()).find(
        (cookie) => cookie.name === "__Host-vera_session",
      ),
    ).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
    });
    expect(await json(await api(guest, "/cloud-api/api/projects"))).toEqual([
      expect.objectContaining({ id: shared.id, currentUserRole: "viewer" }),
    ]);
    expect(
      (
        await api(
          guest,
          "/cloud-api/api/projects/" + privateProject.id + "/clips",
        )
      ).status(),
    ).toBe(403);
    const membersPath = "/cloud-api/api/projects/" + shared.id + "/members";
    const roster = await json<Member[]>(await api(owner, membersPath));
    expect(roster.find((member) => member.userId === guestId)).toMatchObject({
      displayName: "approved.discord",
      verifiedEmail: null,
      role: "viewer",
    });
    const before = await json<{ handle: string }>(
      await api(guest, "/cloud-api/api/session/profile"),
    );
    expect((await api(guest, "/cloud-api/auth/logout", "POST")).ok()).toBe(
      true,
    );
    await guestPage.goto((await beginFakeDiscord(guest)) + "&code=renamed");
    await expect(signedInAs(guestPage, "renamed.discord")).toBeVisible();
    expect((await session(guest)).user).toEqual({
      id: guestId,
      displayName: "renamed.discord",
    });
    expect(
      await json(await api(guest, "/cloud-api/api/session/profile")),
    ).toMatchObject({ handle: before.handle });
    expect(
      (await json<Member[]>(await api(owner, membersPath))).find(
        (member) => member.userId === guestId,
      ),
    ).toMatchObject({
      displayName: "renamed.discord",
      verifiedEmail: null,
      role: "viewer",
    });

    await guestPage.locator("[data-acct-btn]").click();
    await guestPage.getByRole("menuitem", { name: "Your settings" }).click();
    const sole = guestPage.getByRole("dialog", { name: "Your settings" });
    await expect(
      sole
        .getByRole("region", { name: "How you sign in" })
        .getByText("renamed.discord", { exact: true }),
    ).toBeVisible();
    await expect(
      sole.getByText("Email and password", { exact: true }),
    ).toHaveCount(0);
    await expect(
      sole.getByRole("button", { name: /Disconnect|Connect Discord/ }),
    ).toHaveCount(0);
    await expect(sole.getByText(/@example\.test/)).toHaveCount(0);
    expect(await session(guest)).toMatchObject({
      ownSignInMethods: {
        emailPassword: false,
        discordUsername: "renamed.discord",
      },
    });
    expect((await session(guest)).ownSignInMethods).not.toHaveProperty(
      "verifiedEmail",
    );
    await sole.getByRole("button", { name: "Close Your settings" }).click();

    await openProjectInUi(guestPage, shared.id);
    const readerPanel = await openMembers(guestPage);
    await expect(
      readerPanel.getByText("renamed.discord (you)", { exact: true }),
    ).toBeVisible();
    await expect(
      readerPanel.getByText("renamed.discord on Discord", { exact: true }),
    ).toHaveCount(0);
    await expect(
      readerPanel.getByLabel("Role for renamed.discord"),
    ).toHaveCount(0);
    await guestPage.keyboard.press("Escape");

    await openProjectInUi(ownerPage, shared.id);
    const panel = await openMembers(ownerPage);
    await expect(
      panel.getByText("renamed.discord on Discord", { exact: true }),
    ).toBeVisible();
    await expect(panel.getByLabel("Role for renamed.discord")).toBeVisible();
    await ownerPage.keyboard.press("Escape");

    await ownerPage.locator("[data-acct-btn]").click();
    await ownerPage.getByRole("menuitem", { name: "Your settings" }).click();
    const settings = ownerPage.getByRole("dialog", { name: "Your settings" });
    await expect(
      settings.getByText("Email and password", { exact: true }),
    ).toBeVisible();
    // The synthetic fixture emits the real allowlisted origin, but intercept
    // every request before network access; never contact Discord.
    await owner.route("https://discord.com/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<title>Synthetic Discord</title>",
      }),
    );
    // Refused link initiation keeps the signed-in account and offers retry.
    const linkRoute = "**/cloud-api/auth/discord/link";
    await ownerPage.route(linkRoute, (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: "{}",
      }),
    );
    await settings.getByRole("button", { name: "Connect Discord" }).click();
    await expect(settings.getByRole("alert")).toHaveText(
      "That Discord account could not be connected.",
    );
    await expect(
      settings.getByRole("button", { name: "Connect Discord" }),
    ).toBeEnabled();
    await ownerPage.unroute(linkRoute);
    const started = ownerPage.waitForResponse(
      (response) =>
        response.url().endsWith("/cloud-api/auth/discord/link") &&
        response.request().method() === "POST",
    );
    await settings.getByRole("button", { name: "Connect Discord" }).click();
    const start = await started;
    expect(start.status()).toBe(200);
    expect(start.request().headers()["x-vera-csrf"]).toBe(
      (await session(owner)).csrfToken,
    );
    // Navigation may retire the POST response body before Playwright can
    // read it. Check the actual intercepted provider navigation instead.
    await ownerPage.waitForURL("https://discord.com/**");
    const destination = new URL(ownerPage.url());
    expect(destination.origin).toBe("https://discord.com");
    expect(destination.pathname).toBe("/oauth2/authorize");
    expect(destination.searchParams.get("scope")).toBe("identify");
    expect(destination.searchParams.get("code_challenge_method")).toBe("S256");
    expect(destination.searchParams.get("code_challenge")?.length).toBe(43);
    expect(destination.searchParams.get("state")?.length).toBe(43);
    const link =
      "/cloud-api/auth/discord/callback?state=" +
      encodeURIComponent(destination.searchParams.get("state")!);
    await ownerPage.goto(link + "&code=linked");
    await expect(signedInAs(ownerPage, "alice")).toBeVisible();
    await ownerPage.locator("[data-acct-btn]").click();
    await ownerPage.getByRole("menuitem", { name: "Your settings" }).click();
    const confirmed = ownerPage.getByRole("dialog", { name: "Your settings" });
    await expect(
      confirmed.getByText("linked.discord", { exact: true }),
    ).toBeVisible();
    await expect(
      confirmed.getByText("Email and password", { exact: true }),
    ).toBeVisible();
    await expect(
      confirmed.getByRole("button", { name: /Disconnect|Connect Discord/ }),
    ).toHaveCount(0);
    await expect(
      confirmed.getByText("alice@example.test", { exact: true }),
    ).toBeVisible();
    await confirmed
      .getByRole("button", { name: "Close Your settings" })
      .click();
    expect((await session(owner)).user!.id).toBe(ownerId);
    expect(
      (
        await owner.request.get(link + "&code=linked", { maxRedirects: 0 })
      ).status(),
    ).toBe(400);
    const linkedPage = await linked.newPage();
    await linkedPage.goto((await beginFakeDiscord(linked)) + "&code=linked");
    await expect(signedInAs(linkedPage, "alice")).toBeVisible();
    expect((await session(linked)).user).toEqual({
      id: ownerId,
      displayName: "alice",
    });
    expect((await session(linked)).ownSignInMethods).toEqual({
      emailPassword: true,
      discordUsername: "linked.discord",
      verifiedEmail: "alice@example.test",
    });
    await linkedPage.locator("[data-acct-btn]").click();
    await linkedPage.getByRole("menuitem", { name: "Your settings" }).click();
    const linkedSettings = linkedPage.getByRole("dialog", {
      name: "Your settings",
    });
    await expect(
      linkedSettings.getByText("alice@example.test", { exact: true }),
    ).toBeVisible();
    await expect(
      linkedSettings.getByText("linked.discord", { exact: true }),
    ).toBeVisible();
    await expect(
      linkedSettings.getByText("bob@example.test", { exact: true }),
    ).toHaveCount(0);
    await linkedSettings
      .getByRole("button", { name: "Close Your settings" })
      .click();
    expect(await json(await api(linked, "/cloud-api/api/projects"))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: shared.id, currentUserRole: "owner" }),
        expect.objectContaining({
          id: privateProject.id,
          currentUserRole: "owner",
        }),
      ]),
    );
    expect(
      (await json<Member[]>(await api(linked, membersPath))).find(
        (member) => member.userId === ownerId,
      ),
    ).toMatchObject({
      displayName: "alice",
      verifiedEmail: "alice@example.test",
    });
  } finally {
    await Promise.all([
      owner.close(),
      guest.close(),
      unknown.close(),
      linked.close(),
    ]);
  }
});

test("1129 mounted sign-in settings show only the current account's verified email", async ({
  browser,
}, testInfo) => {
  test.skip(
    !discordFixtureEnabled,
    "Requires explicit synthetic-only Discord fixture",
  );
  test.setTimeout(90_000);
  const alice = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });
  const bob = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1024, height: 768 },
    deviceScaleFactor: 1,
  });
  async function openSettings(page: Page, own: string, other: string) {
    await page.locator("[data-acct-btn]").click();
    await page.getByRole("menuitem", { name: "Your settings" }).click();
    const settings = page.getByRole("dialog", { name: "Your settings" });
    const row = settings.locator(".discord-settings-row").filter({
      hasText: "Email and password",
    });
    await expect(row.locator(":scope > div > span")).toHaveText(own);
    await expect(row.getByText("On", { exact: true })).toBeVisible();
    await expect(settings.getByText(other, { exact: true })).toHaveCount(0);
    return settings;
  }
  try {
    const alicePage = await signIn(alice, "alice");
    const bobPage = await signIn(bob, "bob");
    const a = await session(alice);
    const b = await session(bob);
    expect(a.user!.id).not.toBe(b.user!.id);
    for (const [context, own, other] of [
      [alice, a, b],
      [bob, b, a],
    ] as const) {
      const address = own === a ? "alice@example.test" : "bob@example.test";
      expect(own.ownSignInMethods).toMatchObject({
        emailPassword: true,
        verifiedEmail: address,
      });
      const response = await context.request.get(
        "/cloud-api/api/session?userId=" + encodeURIComponent(other.user!.id),
      );
      expect(response.ok()).toBeTruthy();
      expect(response.headers()["cache-control"]).toContain("no-store");
      const selected = await response.json();
      expect(selected.user).toEqual(own.user);
      expect(selected.ownSignInMethods).toEqual(own.ownSignInMethods);
    }
    for (const [page, own, other] of [
      [alicePage, "alice@example.test", "bob@example.test"],
      [bobPage, "bob@example.test", "alice@example.test"],
    ] as const) {
      const settings = await openSettings(page, own, other);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const size = page.viewportSize()!;
      const path = testInfo.outputPath(
        `1129-settings-${size.width}x${size.height}.png`,
      );
      await page.screenshot({ path, animations: "disabled", caret: "hide" });
      await testInfo.attach(`1129 settings (${size.width}x${size.height})`, {
        path,
        contentType: "image/png",
      });
      await settings
        .getByRole("button", { name: "Close Your settings" })
        .click();
      await page.reload();
      await expect(signedInAs(page, own.split("@")[0]!)).toBeVisible();
      await openSettings(page, own, other);
      await page.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);
    }
    // Replace the admitted account in the same browser context, then reload
    // the original page: an old own-methods projection must not survive.
    expect((await api(alice, "/cloud-api/auth/logout", "POST")).ok()).toBe(
      true,
    );
    const replacement = await signIn(alice, "bob");
    await replacement.close();
    await alicePage.reload();
    await expect(signedInAs(alicePage, "bob")).toBeVisible();
    await openSettings(alicePage, "bob@example.test", "alice@example.test");
  } finally {
    await Promise.all([alice.close(), bob.close()]);
  }
});

for (const { width, height, code } of [
  { width: 1280, height: 800, code: "onboarding573wide" },
  { width: 1024, height: 768, code: "onboarding573compact" },
] as const) {
  test(`573 onboarding real profile and first project at ${width}x${height}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
    });
    try {
      let page = await completeLogin(context, code);
      expect((await session(context)).registered).toBe(false);
      const main = page.locator("main[data-onb]");
      const name = main.getByRole("textbox", { name: /Your name/ });
      const proceed = main.getByRole("button", {
        name: "Continue",
        exact: true,
      });
      const logout = main.getByRole("button", {
        name: "Sign out",
        exact: true,
      });
      await expect(logout).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Sign out", exact: true }),
      ).toHaveCount(1);
      const bounds = await main.boundingBox();
      expect(bounds?.height).toBe(height);
      expect(bounds?.width).toBe(width);
      const posts: unknown[] = [];
      page.on("request", (req) => {
        if (
          req.method() === "POST" &&
          new URL(req.url()).pathname === "/cloud-api/api/session/register"
        )
          posts.push(req.postDataJSON());
      });
      await name.fill("   ");
      await name.press("Tab");
      await expect(proceed).toBeFocused();
      await expect(proceed).toHaveCSS("outline-style", "solid");
      await proceed.press("Enter");
      await expect(main.locator("#onb-err")).toHaveText(
        "Enter the name others will see.",
      );
      await expect(name).toHaveAttribute("aria-invalid", "true");
      await expect(name).toHaveAttribute("aria-describedby", "onb-err");
      await expect(name).toBeFocused();
      expect(posts).toEqual([]);
      await name.fill("Wren");
      await expect(main.locator("#onb-err")).toHaveCount(0);
      await expect(name).toHaveAttribute("aria-invalid", "false");
      await name.press("Tab");
      await expect(proceed).toBeFocused();
      await proceed.press("Tab");
      await expect(logout).toBeFocused();
      const logoutResponse = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/cloud-api/auth/logout" &&
          response.request().method() === "POST",
      );
      await logout.press("Enter");
      expect((await logoutResponse).ok()).toBe(true);
      await expect(
        page.getByRole("button", { name: "Sign in", exact: true }),
      ).toBeVisible();
      expect((await session(context)).authenticated).toBe(false);
      await page.close();

      // Retry as the same synthetic identity, still unregistered.
      page = await completeLogin(context, code);
      expect((await session(context)).registered).toBe(false);
      const retryMain = page.locator("main[data-onb]");
      const retryName = retryMain.getByRole("textbox", { name: /Your name/ });
      const retryContinue = retryMain.getByRole("button", {
        name: "Continue",
        exact: true,
      });
      const retryLogout = retryMain.getByRole("button", {
        name: "Sign out",
        exact: true,
      });
      await expect(retryName).toBeVisible();
      let releaseFailure!: () => void;
      const failureReleased = new Promise<void>((resolve) => {
        releaseFailure = resolve;
      });
      await page.route(
        "**/cloud-api/api/session/register",
        async (route) => {
          await failureReleased;
          await route.fulfill({
            status: 400,
            json: { error: "synthetic failure" },
          });
        },
        { times: 1 },
      );
      await retryName.fill("  Wren  ");
      try {
        await retryContinue.click();
        await expect(
          retryMain.getByRole("button", { name: "Creating profile…" }),
        ).toBeVisible();
        await expect(retryLogout).toBeDisabled();
      } finally {
        releaseFailure();
      }
      await expect(retryMain.getByRole("alert")).toHaveText(
        "Unable to create profile. Please retry.",
      );
      await expect(retryLogout).toBeEnabled();
      expect((await session(context)).registered).toBe(false);
      const registered = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
            "/cloud-api/api/session/register" &&
          response.request().method() === "POST",
      );
      await retryContinue.click();
      const response = await registered;
      expect(response.ok()).toBe(true);
      expect(response.request().postDataJSON()).toEqual({
        displayName: "Wren",
      });
      const empty = page.locator("[data-home-empty]");
      await expect(empty.getByRole("heading")).toHaveText(
        "You haven’t been added to a project yet",
      );
      await expect(
        empty.getByText(
          "When a Producer adds you to a project, it appears here. You can also start your own.",
        ),
      ).toBeVisible();
      await expect(
        empty.getByText("You can invite people once the project exists."),
      ).toBeVisible();
      await expect(signedInAs(page, "Wren")).toBeVisible();
      const header = page.locator("[data-newp-btn]");
      const cardAction = empty.getByRole("button", { name: "New project" });
      const dialog = page.getByRole("dialog", { name: "New project" });
      const projectName = dialog.locator("[data-np-name]");
      const description = dialog.locator("[data-np-desc]");
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      const create = dialog.getByRole("button", {
        name: "Create",
        exact: true,
      });
      await cardAction.click();
      await expect(dialog).toHaveAttribute("aria-modal", "true");
      await cycleDialogKeys(page, [projectName, description, cancel, create]);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(cardAction).toBeFocused();
      await header.press("Enter");
      await expect(projectName).toBeFocused();
      await create.click();
      await expect(dialog.getByRole("alert")).toHaveText(
        "Enter a name for the project.",
      );
      await expect(projectName).toBeFocused();
      await cancel.click();
      await expect(dialog).toHaveCount(0);
      await expect(header).toBeFocused();
      await cardAction.click();
      const title = `Onboarding 573 ${width}`;
      await projectName.fill("  " + title + "  ");
      await description.fill("  Synthetic first project  ");
      const created = page.waitForResponse(
        (result) =>
          new URL(result.url()).pathname === "/cloud-api/api/projects" &&
          result.request().method() === "POST",
      );
      await create.click();
      const projectResponse = await created;
      expect(projectResponse.ok()).toBe(true);
      expect(projectResponse.request().postDataJSON()).toEqual({
        name: title,
        description: "Synthetic first project",
        kind: "shared",
        visibility: "invitation_only",
      });
      await expect(
        page.getByLabel("Target project").locator("option:checked"),
      ).toHaveText(title);
      await expect(empty).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
}

// Before a project is open the page says "Signed in as …"; once one is, the
// VERA header's account button names the member (RS-DF-10).
function signedInAs(page: Page, name: string) {
  return page
    .getByText(`Signed in as ${name}.`)
    .or(page.getByRole("button", { name: `Account: ${name}`, exact: true }));
}

// Root now deliberately stays on Home. Test setup explicitly opens the
// authorized project; already-open workspaces use the existing switcher.
async function openProjectInUi(page: Page, id: string) {
  const row = page.locator(`[data-popen="${id}"]`);
  const switcher = page.getByLabel("Target project");
  await expect(row.or(switcher)).toBeVisible();
  if (await row.isVisible()) await row.click();
  else if ((await switcher.inputValue()) !== id)
    await switcher.selectOption(id);
  await expect(switcher).toHaveValue(id);
}

async function createProjectInUi(page: Page, name: string) {
  const first = page.locator("[data-home-empty]");
  const homeNew = page.locator("[data-newp-btn]");
  const legacy = page.getByLabel("Create a project");
  const switcher = page.getByLabel("Target project");
  await expect(
    first
      .or(page.getByRole("table", { name: "Your projects" }))
      .or(legacy)
      .or(switcher)
      .first(),
  ).toBeVisible();
  if (await legacy.isVisible()) {
    await legacy.fill(name);
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
  } else {
    if (await first.isVisible())
      await first.getByRole("button", { name: "New project" }).click();
    else if (await homeNew.isVisible()) await homeNew.click();
    else await switcher.selectOption("__new_project__");
    const dialog = page.getByRole("dialog", { name: "New project" });
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
  }
  await expect(
    page.getByLabel("Target project").locator("option:checked"),
  ).toHaveText(name);
}

async function openMembers(page: Page) {
  await page.locator("[data-gear]").click();
  const panel = page.locator('[data-pop="settings"]');
  await expect(panel).toBeVisible();
  return panel;
}

async function signOut(page: Page) {
  const account = page.locator("[data-acct-btn]");
  if (await account.isVisible()) {
    await account.click();
    await page.getByRole("menuitem", { name: /^Sign out/ }).click();
  } else await page.getByRole("button", { name: "Sign out" }).click();
}

for (const viewport of [
  { width: 1278, height: 768 },
  { width: 1022, height: 736 },
]) {
  test(`Research #567 signed-out tracking and keyboard login (${viewport.width})`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
    });
    const heldSession = deferred();
    try {
      const page = await context.newPage();
      const panel = page.locator("[data-signin]");
      const heading = panel.getByRole("heading", { level: 1 });
      const expectTitle = async (title: string) => {
        await expect(heading).toHaveText(title);
        await expect(heading).toHaveCSS("letter-spacing", "normal");
        await expect(heading).toHaveCSS("font-size", "21px");
        await expect(page.getByLabel("Target project")).toHaveCount(0);
      };
      // Delay the real unsigned session read, rather than manufacturing
      // a checking screen or substituting a component fixture.
      await page.route("**/cloud-api/api/session", async (route) => {
        await heldSession.promise;
        await route.continue();
      });
      await page.goto("/");
      await expect(panel.getByRole("status")).toHaveText(
        "Checking your invitation…",
      );
      await expectTitle("Sign in to VERA");
      await expect(panel.getByRole("button")).toHaveCount(0);
      await expect(panel.getByText(/Accounts are by invitation/)).toBeVisible();
      heldSession.release();

      const signInButton = panel.getByRole("button", {
        name: "Sign in",
        exact: true,
      });
      await expect(signInButton).toBeVisible();
      await expectTitle("Sign in to VERA");
      await expect(panel.getByRole("status")).toHaveCount(0);
      await expect(panel.getByText(/Accounts are by invitation/)).toBeVisible();
      expect((await session(context)).authenticated).toBe(false);

      // Keep the real login transaction and callback, replacing only
      // the synthetic external IdP redirect (which cannot resolve in CI).
      let loginRequests = 0;
      await context.route(
        "**/cloud-api/auth/login?returnTo=*",
        async (route) => {
          loginRequests++;
          expect(
            new URL(route.request().url()).searchParams.get("returnTo"),
          ).toBe("/");
          const initial = await context.request.get(route.request().url(), {
            maxRedirects: 0,
          });
          expect(initial.status()).toBe(303);
          const provider = new URL(initial.headers().location!);
          expect(provider.origin).toBe("https://idp.example");
          const state = provider.searchParams.get("state");
          expect(state).toBeTruthy();
          await route.fulfill({
            status: 303,
            headers: {
              location:
                "/cloud-api/auth/callback?state=" +
                encodeURIComponent(state!) +
                "&code=unknown",
            },
          });
        },
      );
      const expectKeyboardFocus = async (button: Locator) => {
        await page.keyboard.press("Tab");
        await expect(button).toBeFocused();
        await expect(button).toHaveCSS("outline-style", "solid");
        await expect(button).toHaveCSS("outline-width", "2px");
        await expect(button).toHaveCSS("outline-offset", "2px");
        await expect(button).toHaveCSS("outline-color", "rgb(196, 155, 80)");
      };
      await expectKeyboardFocus(signInButton);
      await page.keyboard.press("Enter");

      const retry = panel.getByRole("button", {
        name: "Try again",
        exact: true,
      });
      await expect(retry).toBeVisible();
      await expectTitle("Sign-in didn’t finish");
      await expect(
        panel.getByText(
          "Sign-in could not be completed. If you expected access, ask the person who invited you.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(panel.getByRole("status")).toHaveCount(0);
      await expect(panel.getByText(/Accounts are by invitation/)).toHaveCount(
        0,
      );
      expect((await session(context)).authenticated).toBe(false);
      expect(loginRequests).toBe(1);

      await expectKeyboardFocus(retry);
      const secondFailure = page.waitForEvent(
        "framenavigated",
        (frame) =>
          frame === page.mainFrame() &&
          new URL(frame.url()).searchParams.get("signin") === "failed",
      );
      await page.keyboard.press("Space");
      await secondFailure;
      await expect(retry).toBeVisible();
      await expectTitle("Sign-in didn’t finish");
      expect(loginRequests).toBe(2);
      expect((await session(context)).authenticated).toBe(false);
    } finally {
      heldSession.release();
      await context.close();
    }
  });
}

test("RS-DF-22 real refused callback and retry never expose account data", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
    const start = await context.request.get("/cloud-api/auth/login", {
      maxRedirects: 0,
    });
    expect(start.status()).toBe(303);
    const state = new URL(start.headers().location!).searchParams.get("state")!;
    await page.goto(
      "/cloud-api/auth/callback?state=" +
        encodeURIComponent(state) +
        "&code=unknown",
    );
    await expect(
      page.getByRole("heading", { name: "Sign-in didn’t finish" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Try again", exact: true }),
    ).toBeVisible();
    expect((await session(context)).authenticated).toBe(false);
    await expect(page.getByLabel("Target project")).toHaveCount(0);
    const admitted = await signIn(context, "alice");
    await expect(signedInAs(admitted, "alice")).toBeVisible();
  } finally {
    await context.close();
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`631 unavailable session checks, keyboard and stale replies at ${viewport.width}x${viewport.height}`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      timezoneId: "UTC",
      viewport,
    });
    const staleSuccess = deferred();
    const staleFailure = deferred();
    try {
      const page = await context.newPage();
      // Track renderer delivery, not network-body consumption. A superseded
      // read can legitimately leave its response body unread.
      await page.addInitScript(() => {
        const events: string[] = [];
        Object.assign(window, { sessionDelivery: events });
        const nativeFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          try {
            const response = await nativeFetch(...args);
            if (response.url.includes("/cloud-api/api/session")) {
              events.push(
                `${response.status}:${response.headers.get("x-test-session")}`,
              );
            }
            return response;
          } catch (error) {
            events.push(`rejected:${String(error)}`);
            throw error;
          }
        };
      });
      const deliveries = () =>
        page.evaluate(
          () =>
            (window as unknown as { sessionDelivery: string[] })
              .sessionDelivery,
        );
      const expectDelivery = async (marker: string, count = 1) => {
        await expect
          .poll(
            async () =>
              (await deliveries()).filter((event) => event === marker).length,
          )
          .toBe(count);
      };
      await page.clock.install({ time: new Date("2026-12-04T10:24:00Z") });
      await page.clock.pauseAt(new Date("2026-12-04T10:24:30Z"));
      const sessionPath = "**/cloud-api/api/session";
      const panel = page.locator("main[data-signin]");
      const status = panel.getByRole("status");
      const retry = panel.getByRole("button", { name: "Try now", exact: true });
      const focusCheck = () =>
        page.evaluate(() => window.dispatchEvent(new Event("focus")));
      let reads = 0;
      let mode: "failed" | "hold-success" | "hold-failure" | "real" = "failed";
      const privateDetail = "synthetic-private-error-detail";
      await page.route(sessionPath, async (route) => {
        reads++;
        const selected = mode;
        if (selected === "real") {
          await route.continue();
          return;
        }
        if (selected === "hold-success") {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await staleSuccess.promise;
          await route.fulfill({
            response,
            headers: {
              ...response.headers(),
              "x-test-session": "stale-success",
            },
          });
          return;
        }
        if (selected === "hold-failure") await staleFailure.promise;
        await route.fulfill({
          status: 502,
          headers: {
            "content-type": "text/plain",
            "x-test-session":
              selected === "hold-failure" ? "stale-failure" : "failed",
          },
          body: privateDetail,
        });
      });
      const expectUnavailable = async (text: string) => {
        await expect(panel.getByRole("heading", { level: 1 })).toHaveText(
          "VERA is unavailable",
        );
        await expect(panel.locator("p")).toHaveText(
          "The computer VERA runs on may be asleep or offline. This page checks again by itself, so you can leave it open.",
        );
        await expect(panel.getByRole("button")).toHaveCount(1);
        await expect(retry).toBeVisible();
        await expect(status).toHaveCount(1);
        await expect(status).toHaveText(text);
        await expect(panel).not.toContainText(privateDetail);
        await expect(panel).not.toContainText("kept in your browser");
        await expect(page.getByLabel("Target project")).toHaveCount(0);
        await expect(page.locator("[data-acct-btn]")).toHaveCount(0);
      };
      await page.goto("/");
      const first = "Last tried 10:24 am · tries again every 30 seconds";
      const repeated = (time: string) =>
        `Still unavailable · last tried ${time} · tries again every 30 seconds`;
      await expectUnavailable(first);
      await expect(panel.getByRole("heading", { level: 1 })).toHaveCSS(
        "letter-spacing",
        "normal",
      );
      expect(await panel.boundingBox()).toMatchObject(viewport);
      expect(reads).toBe(1);
      await expectDelivery("502:failed");

      await page.clock.runFor(15_000);
      await page.keyboard.press("Tab");
      await expect(retry).toBeFocused();
      await expect(retry).toHaveCSS("outline-style", "solid");
      await expect(retry).toHaveCSS("outline-width", "2px");
      await expect(retry).toHaveCSS("outline-color", "rgb(196, 155, 80)");
      await page.keyboard.press("Enter");
      await expectUnavailable(repeated("10:24 am"));
      expect(reads).toBe(2);
      await page.clock.runFor(15_000);
      await expectUnavailable(repeated("10:25 am"));
      expect(reads).toBe(3);

      // A held real successful session read must not clear a newer failure.
      mode = "hold-success";
      await expect(retry).toBeFocused();
      await page.keyboard.press("Space");
      await expect.poll(() => reads).toBe(4);
      await expectUnavailable(repeated("10:25 am"));
      mode = "failed";
      await page.clock.setSystemTime(new Date("2026-12-04T10:26:10Z"));
      await focusCheck();
      await expectUnavailable(repeated("10:26 am"));
      expect(reads).toBe(5);
      await expectDelivery("502:failed", 4);
      const oldSuccess = page.waitForResponse(
        (response) => response.headers()["x-test-session"] === "stale-success",
      );
      staleSuccess.release();
      expect((await oldSuccess).status()).toBe(200);
      await page.clock.resume();
      const settle = () =>
        page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
      try {
        await expectDelivery("200:stale-success");
      } finally {
        console.log("631 renderer delivery", await deliveries());
      }
      await settle();
      await expectUnavailable(repeated("10:26 am"));

      // Conversely, a stale failure cannot resurrect an outage after recovery.
      mode = "hold-failure";
      await focusCheck();
      await expect.poll(() => reads).toBe(6);
      mode = "real";
      await focusCheck();
      await expect(panel.getByRole("heading", { level: 1 })).toHaveText(
        "Sign in to VERA",
      );
      await expect(status).toHaveCount(0);
      expect(reads).toBe(7);
      await expectDelivery("200:null");
      const oldFailure = page.waitForResponse(
        (response) => response.headers()["x-test-session"] === "stale-failure",
      );
      staleFailure.release();
      expect((await oldFailure).status()).toBe(502);
      await expectDelivery("502:stale-failure");
      await settle();
      await expect(panel.getByRole("heading", { level: 1 })).toHaveText(
        "Sign in to VERA",
      );
      await expect(status).toHaveCount(0);
      mode = "failed";
      await page.clock.setSystemTime(new Date("2026-12-04T10:27:10Z"));
      await focusCheck();
      await expectUnavailable(
        "Last tried 10:27 am · tries again every 30 seconds",
      );
      expect(reads).toBe(8);
      expect((await session(context)).authenticated).toBe(false);
    } finally {
      staleSuccess.release();
      staleFailure.release();
      await context.close();
    }
  });
}

// Exercise the real provider transaction in a separate tab. Intercept only
// the synthetic provider redirect; the server still creates and validates the
// login transaction and issues the browser session cookie.
async function readmitExpiredProject(
  context: BrowserContext,
  page: Page,
  code: FakeCode,
  expectedUserId: string,
) {
  const loginPattern = "**/cloud-api/auth/login?returnTo=*";
  await context.route(loginPattern, async (route) => {
    const login = new URL(route.request().url());
    expect(login.searchParams.get("returnTo")).toBe("/");
    await expect(
      page.locator("[data-expired-project-presentation]"),
    ).toHaveCount(0);
    await expect(page.locator('[data-notice="expired"]')).toBeVisible();
    const initial = await context.request.get(login.href, { maxRedirects: 0 });
    expect(initial.status()).toBe(303);
    const state = new URL(initial.headers().location!).searchParams.get(
      "state",
    )!;
    await route.fulfill({
      status: 303,
      headers: {
        location:
          "/cloud-api/auth/callback?state=" +
          encodeURIComponent(state) +
          "&code=" +
          code,
      },
    });
  });
  try {
    const [popup] = await Promise.all([
      context.waitForEvent("page"),
      page
        .locator('[data-notice="expired"]')
        .getByRole("button", { name: "Sign in again" })
        .click(),
    ]);
    await expect(
      page.locator("[data-expired-project-presentation]"),
    ).toHaveCount(0);
    await expect
      .poll(async () => (await session(context)).user?.id)
      .toBe(expectedUserId);
    await expect(signedInAs(popup, code)).toBeVisible();
    await popup.close();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  } finally {
    await context.unroute(loginPattern);
  }
}

async function expireOpenProject(context: BrowserContext, page: Page) {
  await context.clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const notice = page.getByRole("alertdialog", {
    name: "Your session has ended",
  });
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("data-notice", "expired");
  await expect(notice).toHaveAttribute("aria-modal", "true");
  const frozen = page.locator("[data-expired-project-presentation]");
  await expect(frozen).toBeVisible();
  await expect(frozen).toHaveAttribute("inert", "");
  await expect(frozen).toHaveAttribute("aria-hidden", "true");
  await expect(
    frozen.locator("input,textarea,button,a,iframe,img,video,audio,[tabindex]"),
  ).toHaveCount(0);
  await expect(page.locator("[data-signin]")).toHaveCount(0);
  await expect(page.getByLabel("Target project")).toHaveCount(0);
  const signInButton = notice.getByRole("button", { name: "Sign in again" });
  await expect(signInButton).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(signInButton).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(signInButton).toBeFocused();
  return { notice, frozen };
}

test("RS-772 fresh sign-in, no-draft Library renewal, and source input recovery stay scoped to the original tab", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const welcome = await context.newPage();
    await welcome.goto("/");
    await expect(welcome.locator("[data-signin]")).toBeVisible();
    await expect(
      welcome.getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await expect(
      welcome.locator(
        '[data-notice="expired"], [data-expired-project-presentation]',
      ),
    ).toHaveCount(0);
    await welcome.close();

    const page = await signIn(context, "expiry772owner");
    await signIn(other, "expiry772other");
    const userId = (await session(context)).user!.id;
    const otherId = (await session(other)).user!.id;
    expect(otherId).not.toBe(userId);
    const name = "RS-772 private project " + randomUUID();
    const { id } = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    await page.reload();
    await openProjectInUi(page, id);
    const tabs = page.getByRole("navigation", { name: "Research" });
    await tabs
      .locator('[data-restab="library"], button:text-is("Library")')
      .click();
    const library = page.getByRole("region", { name: "Research library" });
    await expect(library).toBeVisible();
    const noDraft = await expireOpenProject(context, page);
    await expect(noDraft.notice).toContainText(
      "VERA signed you out after a long time away.",
    );
    await expect(noDraft.notice.getByRole("listitem")).toHaveCount(0);
    await expect(noDraft.frozen).toContainText(name);
    // Words kept for screen readers only were never on the screen.
    await expect(noDraft.frozen).not.toContainText("Coming later");
    await expect(library).toHaveCount(0);
    await readmitExpiredProject(context, page, "expiry772owner", userId);
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await expect(library).toBeVisible();
    await expect(noDraft.notice).toHaveCount(0);

    await tabs
      .locator('[data-restab="sources"], button:text-is("Sources")')
      .click();
    const sources = page.getByRole("region", { name: "Research sources" });
    const add = sources.getByRole("button", { name: "+ Add source" });
    const draft = page.getByRole("dialog", { name: "Add a source" });
    const link = draft.getByLabel("Link", { exact: true });
    const why = draft.locator('[data-f="addwhy"]');
    const privateUrl = "https://example.test/" + randomUUID();
    const privateWhy = "Private unsent reason " + randomUUID();
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        new URL(request.url()).pathname.startsWith(
          "/cloud-api/api/projects/" + id + "/",
        ) &&
        !["GET", "HEAD"].includes(request.method()) &&
        !isKeywordRead(request.url()) &&
        !isOwnMark(request.url())
      )
        writes.push(request.url());
    });
    await add.click();
    await link.fill(privateUrl);
    await why.fill(privateWhy);
    const pending = await expireOpenProject(context, page);
    await expect(pending.notice.getByRole("listitem")).toHaveText([
      "Source address",
      "Source reason",
    ]);
    await expect(draft).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(privateWhy);
    await readmitExpiredProject(context, page, "expiry772owner", userId);
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await expect(draft).toBeVisible();
    await expect(link).toHaveValue(privateUrl);
    await expect(why).toHaveValue(privateWhy);
    expect(writes).toEqual([]);

    await expireOpenProject(context, page);
    await readmitExpiredProject(context, page, "expiry772other", otherId);
    await expect(signedInAs(page, "expiry772other")).toBeVisible();
    await expect(
      page.locator(
        "[data-expired-project-presentation], [data-notice=expired]",
      ),
    ).toHaveCount(0);
    await expect(draft).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(name);
    await expect(page.locator("body")).not.toContainText(privateWhy);
    await expect(page).not.toHaveURL(new RegExp(id));
    expect(writes).toEqual([]);
  } finally {
    await other.close();
    await context.close();
  }
});

test("RS-772 an unsaved Library clip note and Topics edit come back after signing in again", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "expiry772owner");
    const userId = (await session(context)).user!.id;
    await api(context, "/cloud-api/api/session/profile", "PATCH", {
      preferredLanguage: "en",
    });
    const { id } = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "RS-772 clip note " + randomUUID(),
      }),
    );
    const { sourceId } = await json<{ sourceId: string }>(
      await api(context, `/__fixture/projects/${id}/transcript`, "POST"),
    );
    await page.reload();
    await openProjectInUi(page, id);
    await openCaptureSource(page, id, sourceId);
    await saveCaptureRange(page, id, sourceId);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="library"], button:text-is("Library")')
      .click();
    await page.getByRole("listbox").getByRole("option").first().click();
    const metadata = page.getByRole("region", { name: "Clip metadata" });
    // A restored field's text joins its own label, so find it by kind.
    const notes = metadata.locator("textarea");
    const topics = metadata.locator("input");
    await metadata
      .getByRole("button", { name: "Edit notes and Topics" })
      .click();
    await notes.fill("Unsaved note 772");
    await topics.fill("Tides, Unsaved topic 772");
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        // Opening Library also marks it seen, which saves nothing typed.
        request.url().includes("/cloud-api/api/projects/" + id + "/items") &&
        !["GET", "HEAD"].includes(request.method())
      )
        writes.push(request.url());
    });
    const { notice } = await expireOpenProject(context, page);
    await expect(notice.getByRole("listitem")).toHaveText([
      "Clip notes and Topics",
    ]);
    await readmitExpiredProject(context, page, "expiry772owner", userId);
    await expect(notes).toHaveValue("Unsaved note 772");
    await expect(topics).toHaveValue("Tides, Unsaved topic 772");
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});

// Every string the page still holds once unused memory has been collected.
async function heapHolds(page: Page, texts: readonly string[]) {
  const cdp = await page.context().newCDPSession(page);
  const chunks: string[] = [];
  cdp.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) =>
    chunks.push(chunk),
  );
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
  await cdp.detach();
  const heap = chunks.join("");
  return texts.filter((text) => heap.includes(text));
}

test("RS-772 a different person finds nothing of the earlier person's project on the page, in the address, in storage or in memory", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "expiry772owner");
    await signIn(other, "expiry772other");
    const userId = (await session(context)).user!.id;
    const otherId = (await session(other)).user!.id;
    const mark = randomUUID().slice(0, 8);
    const name = "Private772project" + mark;
    const { id } = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    await page.reload();
    await openProjectInUi(page, id);
    await expect(page).toHaveURL(new RegExp("/p/" + id + "/research"));

    // Something typed in the header comes back for the same person.
    const address = "private772-" + mark + "@example.test";
    const invite = page.locator('[data-pop="settings"] input[type="email"]');
    await page.locator("[data-gear]").click();
    await invite.fill(address);
    const kept = await expireOpenProject(context, page);
    await expect(kept.notice.getByRole("listitem")).toHaveText([
      "Invitation address",
    ]);
    // The address no longer names the project: sign-in must not lead there.
    await expect(page).not.toHaveURL(new RegExp(id));
    await readmitExpiredProject(context, page, "expiry772owner", userId);
    await expect(invite).toHaveValue(address);
    await expect(page).toHaveURL(new RegExp("/p/" + id + "/research"));
    await page.keyboard.press("Escape");

    const why = "Private772reason" + mark;
    const sources = page.getByRole("region", { name: "Research sources" });
    await sources.getByRole("button", { name: "+ Add source" }).click();
    await page
      .getByRole("dialog", { name: "Add a source" })
      .locator('[data-f="addwhy"]')
      .fill(why);
    await expireOpenProject(context, page);
    // The search below can see what is really still held.
    expect(await heapHolds(page, [name, why])).toEqual([name, why]);

    // Coming back to this tab shows the old project only after the server has
    // said that nobody else signed in meanwhile.
    const frozen = page.locator("[data-expired-project-presentation]");
    const look = (state: "hidden" | "visible") =>
      page.evaluate((value) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => value,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, state);
    const answer = deferred();
    await page.route("**/cloud-api/api/session", async (route) => {
      await answer.promise;
      await route.continue();
    });
    await look("hidden");
    await expect(frozen).toHaveCount(0);
    await look("visible");
    await expect(page.locator('[data-notice="expired"]')).toBeVisible();
    await expect(frozen).toHaveCount(0);
    answer.release();
    await expect(frozen).toBeVisible();
    await page.unroute("**/cloud-api/api/session");

    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    await readmitExpiredProject(context, page, "expiry772other", otherId);
    await expect(signedInAs(page, "expiry772other")).toBeVisible();
    const clean = async () => {
      await expect(page.locator('[data-notice="expired"]')).toHaveCount(0);
      const left = await page.evaluate(async () =>
        JSON.stringify({
          page: document.documentElement.outerHTML,
          address: location.href,
          state: history.state as unknown,
          name: window.name,
          title: document.title,
          local: { ...localStorage },
          session: { ...sessionStorage },
          databases: await indexedDB.databases(),
          caches: await caches.keys(),
          cookies: document.cookie,
        }),
      );
      for (const secret of [id, name, why, address, userId])
        expect(left).not.toContain(secret);
    };
    await clean();
    expect(asked.filter((url) => url.includes(id))).toEqual([]);
    await expect
      .poll(() => heapHolds(page, [name, why, address]), { timeout: 20_000 })
      .toEqual([]);
    await page.reload();
    await expect(signedInAs(page, "expiry772other")).toBeVisible();
    await clean();
    expect(asked.filter((url) => url.includes(id))).toEqual([]);
  } finally {
    await other.close();
    await context.close();
  }
});

/** Flip synthetic evidence only after expiry hides the live source. Auth,
 * admission, source reads and expiry remain real browser-auth fixture requests.
 */
async function expiryPublicationFixture(page: Page, videoId: string) {
  const ids = Array.from({ length: 3 }, () => ({
    track: randomUUID(),
    publication: randomUUID(),
  }));
  const segmentIds = [randomUUID(), randomUUID()];
  const tokenIds = Array.from({ length: 12 }, () => randomUUID());
  const publication = (version: 1 | 2 | 3) => {
    const timed = version === 2;
    const lines = [
      "This fixture has accurate word timing.",
      version === 3
        ? "Click any word to seek now."
        : "Click any word to seek precisely.",
    ];
    const track = {
      id: ids[version - 1]!.track,
      videoId,
      language: "en",
      kind: "english",
      source: "youtube-auto",
      provider: "fixture",
      timingPrecision: timed ? "word" : "estimated",
      schemaVersion: 1,
      contentSha256: ["a", "b", "c"][version - 1]!.repeat(64),
      version,
      ...(timed
        ? {
            alignment: {
              artifactId: "vera-word-timing/fixture",
              fingerprint: "d".repeat(64),
              sourceContentSha256: "a".repeat(64),
            },
          }
        : {}),
    };
    const segments = lines.map((text, i) => ({
      id: segmentIds[i]!,
      trackId: track.id,
      ordinal: i,
      text,
      startMs: i === 0 ? 0 : 1800,
      endMs: i === 0 ? 1800 : 4000,
    }));
    const tokens = segments.flatMap((segment, i) =>
      segment.text.split(" ").map((text, k) => {
        const span = segment.endMs - segment.startMs;
        return {
          id: tokenIds[i * 6 + k]!,
          segmentId: segment.id,
          ordinal: i * 6 + k,
          text,
          startMs:
            segment.startMs + Math.floor((span * k) / 6) + (timed ? 100 : 0),
          endMs:
            segment.startMs +
            Math.floor((span * (k + 1)) / 6) -
            (timed ? 100 : 0),
          ...(timed
            ? { alignmentStatus: "acoustic" }
            : { endTiming: "derived" }),
        };
      }),
    );
    const english = { track, segments, tokens };
    return PublishedClipEvidenceTracksSchema.parse({
      transcriptVersionId: ids[version - 1]!.publication,
      preferredLanguage: "en",
      english,
      original: english,
    });
  };
  const publications = [publication(1), publication(2), publication(3)];
  let version: 1 | 2 | 3 = 1;
  await page.route(`**/transcripts/clip-evidence/${videoId}*`, (route) =>
    route.fulfill({ json: publications[version - 1] }),
  );
  return (next: 2 | 3) => {
    version = next;
  };
}

for (const { width, height, code } of [
  { width: 1280, height: 800, code: "expiry1025wide" },
  { width: 1024, height: 768, code: "expiry1025compact" },
] as const) {
  test(`#1025 expiry timing and replaced transcript recovery at ${width}x${height}`, async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    const browserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
    });
    try {
      const page = await signIn(browserContext, code);
      const userId = (await session(browserContext)).user!.id;
      expect(
        (
          await api(browserContext, "/cloud-api/api/session/profile", "PATCH", {
            preferredLanguage: "en",
          })
        ).ok(),
      ).toBe(true);
      const { id: projectId } = await json<{ id: string }>(
        await api(browserContext, "/cloud-api/api/projects", "POST", {
          name: "Expiry publication " + randomUUID(),
        }),
      );
      const { sourceId, videoId } = await json<{
        sourceId: string;
        videoId: string;
      }>(
        await api(
          browserContext,
          `/__fixture/projects/${projectId}/transcript`,
          "POST",
        ),
      );
      const publish = await expiryPublicationFixture(page, videoId);
      await openCaptureSource(page, projectId, sourceId);
      const tools = await selectCaptureRange(page);
      const context = page.getByLabel("Context (optional)");
      const topics = page.getByLabel("Topics", { exact: true });
      const excerpt = tools.getByLabel("Selected text");
      const inTime = tools.getByRole("textbox", { name: /^In time/ });
      const outTime = tools.getByRole("textbox", { name: /^Out time/ });
      const log = tools.getByRole("button", { name: /Log clip/ });
      const note = "Private unsaved note — café\nSecond line";
      await context.fill(note);
      await topics.fill("canopy, timing");
      await expect(log).toBeEnabled();
      await expect(page.locator('[data-f="approximate-times"]')).toBeVisible();
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname ===
            `/cloud-api/api/projects/${projectId}/items`
        )
          writes.push(request.url());
      });
      async function expire() {
        const { notice } = await expireOpenProject(browserContext, page);
        await expect(notice.getByRole("listitem")).toContainText([
          "Clip draft",
        ]);
        await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
        await expect(context).toHaveCount(0);
        await expect(topics).toHaveCount(0);
      }
      async function readmit() {
        await readmitExpiredProject(browserContext, page, code, userId);
        await expect(page.getByLabel("Target project")).toHaveValue(projectId);
        await expect(page.getByTestId("youtube-source-view")).toBeVisible();
      }
      await expire();
      publish(2);
      await readmit();
      await expect(excerpt).toHaveText(
        "“This fixture has accurate word timing. Click any word to seek precisely.”",
      );
      await expect(inTime).toHaveValue("0:00.1");
      await expect(outTime).toHaveValue("0:03.9");
      await expect(page.locator('[data-f="approximate-times"]')).toHaveCount(0);
      await expect(context).toHaveValue(note);
      await expect(topics).toHaveValue("canopy, timing");
      await expect(log).toBeEnabled();
      await page.screenshot({
        path: testInfo.outputPath("timing-restored.png"),
      });
      await expire();
      publish(3);
      await readmit();
      const recovery = page.getByRole("status").filter({
        hasText: "The previous selection could not be restored.",
      });
      await expect(recovery).toBeVisible();
      await expect(context).toBeVisible();
      await expect(topics).toBeVisible();
      await expect(context).toHaveValue(note);
      await expect(topics).toHaveValue("canopy, timing");
      await expect(excerpt).toHaveCount(0);
      await expect(inTime).toHaveCount(0);
      await expect(outTime).toHaveCount(0);
      for (const action of ["log", "preview", "copy"])
        await expect(tools.locator(`[data-f="${action}"]`)).toHaveCount(0);
      await context.fill(note + " — edited");
      await topics.fill("edited, retained");
      await page.screenshot({ path: testInfo.outputPath("metadata-only.png") });
      await expire();
      await readmit();
      await expect(recovery).toBeVisible();
      await expect(context).toHaveValue(note + " — edited");
      await expect(topics).toHaveValue("edited, retained");
      if (width === 1024) {
        await page
          .getByRole("button", { name: "Discard recovered text" })
          .click();
        await expect(recovery).toHaveCount(0);
        await expect(context).toHaveCount(0);
      }
      const text = page
        .getByRole("region", { name: "Transcript" })
        .getByRole("document", { name: /^Transcript\./ });
      await text.focus();
      for (let i = 0; i < 16; i++) await text.press("ArrowLeft");
      for (let i = 0; i < 16; i++) await text.press("Shift+ArrowRight");
      await expect(excerpt).toHaveText(
        "“This fixture has accurate word timing. Click any word to seek now.”",
      );
      await expect(recovery).toHaveCount(0);
      await expect(context).toHaveValue(
        width === 1024 ? "" : note + " — edited",
      );
      await expect(topics).toHaveValue(
        width === 1024 ? "" : "edited, retained",
      );
      await expect(log).toBeEnabled();
      expect(writes).toEqual([]);
    } finally {
      await browserContext.close();
    }
  });
}

for (const afterExpiry of ["different account", "revoked access"] as const) {
  test(`RS-DF-22 rebuilt Capture Frame restores same-account edits and refuses ${afterExpiry}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const ownerContext = await browser.newContext({ ignoreHTTPSErrors: true });
    const editorContext = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      await signIn(ownerContext, "expiry622owner");
      const page = await signIn(editorContext, "expiry622editor");
      for (const context of [ownerContext, editorContext]) {
        expect(
          (
            await api(context, "/cloud-api/api/session/profile", "PATCH", {
              preferredLanguage: "en",
            })
          ).ok(),
        ).toBe(true);
      }
      const { id: projectId } = await json<{ id: string }>(
        await api(ownerContext, "/cloud-api/api/projects", "POST", {
          name: "Capture recovery " + randomUUID(),
        }),
      );
      const base = `/cloud-api/api/projects/${projectId}`;
      // Dedicated synthetic actors keep these two grants out of the shared
      // Alice/Bob invitation budgets used by the rest of the auth suite.
      const editorId = (await session(editorContext)).user!.id;
      const ownerId = (await session(ownerContext)).user!.id;
      expect(editorId).not.toBe(ownerId);
      const invitation = await json<{ id: string; version: number }>(
        await api(ownerContext, base + "/members/by-email", "POST", {
          email: "expiry622editor@example.test",
          role: "editor",
          idempotencyKey: randomUUID(),
        }),
      );
      expect(
        (
          await api(
            editorContext,
            "/cloud-api/api/project-invitations/" + invitation.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: invitation.version,
              idempotencyKey: randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
      expect(
        await json<{ membership: Member }>(
          await api(editorContext, base + "/my-membership"),
        ),
      ).toMatchObject({
        membership: { projectId, userId: editorId, role: "editor" },
      });
      const { sourceId, videoId } = await json<{
        sourceId: string;
        videoId: string;
      }>(
        await api(
          ownerContext,
          `/__fixture/projects/${projectId}/transcript`,
          "POST",
        ),
      );
      const roster = await json<Member[]>(
        await api(ownerContext, base + "/members"),
      );
      const member = roster.find(({ userId }) => userId === editorId)!;
      expect(member).toMatchObject({
        projectId,
        userId: editorId,
        role: "editor",
      });
      // Retain the old RS-DF-22 unavailable-session retry assertion on the
      // rebuilt project before selecting a private draft.
      await openCaptureSource(page, projectId, sourceId);
      await page.route("**/cloud-api/api/session", (route) =>
        route.fulfill({
          status: 502,
          contentType: "text/plain",
          body: "Offline",
        }),
      );
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(
        page.getByRole("heading", { name: "VERA is unavailable" }),
      ).toBeVisible();
      await expect(page.getByLabel("Target project")).toHaveCount(0);
      await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
      await page.unroute("**/cloud-api/api/session");
      await page.getByRole("button", { name: "Try now" }).click();
      await expect(signedInAs(page, "expiry622editor")).toBeVisible();
      await openCaptureSource(page, projectId, sourceId);
      const tools = await selectCaptureRange(page);
      const context = page.getByLabel("Context (optional)");
      const topics = page.getByLabel("Topics", { exact: true });
      const excerpt = tools.getByLabel("Selected text");
      const inTime = tools.getByRole("textbox", { name: /^In time/ });
      const outTime = tools.getByRole("textbox", { name: /^Out time/ });
      await context.fill("Unsaved private Capture context");
      await topics.fill("expiry, retained");
      const selection = {
        text: await excerpt.textContent(),
        in: await inTime.inputValue(),
        out: await outTime.inputValue(),
      };
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname === base + "/items"
        )
          writes.push(request.url());
      });
      async function expire() {
        const { notice } = await expireOpenProject(editorContext, page);
        await expect(notice.getByRole("listitem")).toContainText([
          "Clip draft",
        ]);
        await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
        await expect(tools).toHaveCount(0);
        await expect(context).toHaveCount(0);
        await expect(topics).toHaveCount(0);
      }
      async function readmit(code: "expiry622owner" | "expiry622editor") {
        await readmitExpiredProject(
          editorContext,
          page,
          code,
          code === "expiry622editor" ? editorId : ownerId,
        );
      }
      await expire();
      const ownPath = base + "/my-membership";
      await page.route("**" + ownPath, (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "unavailable",
              message: "Temporary membership read failure",
            },
          }),
        }),
      );
      await readmit("expiry622editor");
      const unavailable = page
        .getByRole("alert")
        .filter({ hasText: "Unable to check project access." });
      await expect(unavailable).toBeVisible();
      await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
      await expect(tools).toHaveCount(0);
      await expect(context).toHaveCount(0);
      await expect(topics).toHaveCount(0);
      expect(writes).toEqual([]);
      await page.unroute("**" + ownPath);
      await unavailable
        .getByRole("button", { name: "Retry", exact: true })
        .click();
      await expect(unavailable).toHaveCount(0);
      await expect(page.getByLabel("Target project")).toHaveValue(projectId);
      await expect(page.getByTestId("youtube-source-view")).toBeVisible();
      await expect(excerpt).toHaveText(selection.text!);
      await expect(inTime).toHaveValue(selection.in);
      await expect(outTime).toHaveValue(selection.out);
      await expect(context).toHaveValue("Unsaved private Capture context");
      await expect(topics).toHaveValue("expiry, retained");
      await expect(
        tools.getByRole("button", { name: /Log clip/ }),
      ).toBeEnabled();
      await expire();
      // #1025: publication mismatch must not weaken the existing auth guard.
      await expiryPublicationFixture(page, videoId);
      if (afterExpiry === "revoked access") {
        expect(
          (
            await api(
              ownerContext,
              base + "/members/" + member.userId,
              "DELETE",
              {
                expectedVersion: member.version,
              },
            )
          ).status(),
        ).toBe(204);
        await readmit("expiry622editor");
        await expect(signedInAs(page, "expiry622editor")).toBeVisible();
        await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
        expect(
          (await api(editorContext, base + "/my-membership")).status(),
        ).toBe(403);
      } else {
        await readmit("expiry622owner");
        await expect(signedInAs(page, "expiry622owner")).toBeVisible();
        // Inspect the original tab before any navigation can clear a leaked
        // in-memory recovery draft. A reload would make this check vacuous.
        await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
        await expect(context).toHaveCount(0);
        await expect(topics).toHaveCount(0);
        // The other account owns the same source: authorization alone must
        // never let a different registered user inherit the editor's private edits.
        await openCaptureSource(page, projectId, sourceId, false);
        await expect(tools).toHaveCount(0);
        await selectCaptureRange(page);
        await expect(context).toHaveValue("");
        await expect(topics).toHaveValue("");
      }
      expect(writes).toEqual([]);
    } finally {
      await editorContext.close();
      await ownerContext.close();
    }
  });
}

// Uploaded by CI, so the outage states can be compared with the design (#308).
const picture = (page: Page, name: string) =>
  page.screenshot({ path: `out/unavailable/${name}.png`, fullPage: true });

for (const outage of ["renewal", "connection"] as const) {
  // "renewal": the real API answers 503 because the identity provider is gone.
  // "connection": nothing reaches the API, as when the Mac restarts it.
  const open850 = async (browser: Browser) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await signIn(context, "signin850");
    const provider = async (down: boolean) =>
      expect(
        (
          await context.request.post("/cloud-api/__fixture/identity-provider", {
            data: { down },
          })
        ).ok(),
      ).toBe(true);
    await provider(false);
    expect(
      (
        await api(context, "/cloud-api/api/session/profile", "PATCH", {
          preferredLanguage: "en",
        })
      ).ok(),
    ).toBe(true);
    const { id: projectId } = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Kept through an outage " + randomUUID(),
      }),
    );
    const { sourceId } = await json<{ sourceId: string }>(
      await api(context, `/__fixture/projects/${projectId}/transcript`, "POST"),
    );
    const note = page.getByLabel("Context (optional)");
    const topics = page.getByLabel("Topics", { exact: true });
    const retry = page.locator("[data-sync-retry]");
    const focus = () =>
      page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const draft = async (target = { projectId, sourceId }) => {
      await openCaptureSource(page, target.projectId, target.sourceId);
      const tools = await selectCaptureRange(page);
      await note.fill("Unsaved private note");
      await topics.fill("kept");
      return tools;
    };
    const everything = "**/cloud-api/**";
    const down = async () => {
      if (outage === "renewal") {
        await provider(true);
        const answer = page.waitForResponse("**/cloud-api/api/session");
        await focus();
        expect((await answer).status()).toBe(503);
        expect(
          await (await context.request.get("/cloud-api/api/session")).json(),
        ).toMatchObject({ error: { code: "signin_unavailable" } });
        await expect(note).toHaveValue("Unsaved private note");
        await expect(retry).toBeVisible();
      } else {
        const header = page.locator(".research-frame-header");
        await expect(header).toBeVisible();
        const headerBounds = await header.boundingBox();
        expect(headerBounds).not.toBeNull();
        await page.route(everything, (route) =>
          route.fulfill({
            status: 502,
            contentType: "text/html",
            body: "Bad gateway",
          }),
        );
        await focus();
        await expect(
          page.getByRole("heading", { name: "VERA is unavailable" }),
        ).toBeVisible();
        const strip = page.locator("[data-unavail]");
        await expect(strip).toContainText(
          "Your unsaved clip edits are kept in this tab.",
        );
        const stripBounds = await strip.boundingBox();
        expect(stripBounds).not.toBeNull();
        expect(
          Math.abs(stripBounds!.y - headerBounds!.y - headerBounds!.height),
        ).toBeLessThanOrEqual(1);
        const frame = page.locator("[data-unavailable-project-presentation]");
        await expect(frame).toBeVisible();
        await expect(frame).toHaveAttribute("inert", "");
        await expect(frame).toHaveAttribute("aria-hidden", "true");
        await expect(frame).not.toContainText("Unsaved private note");
        await expect(
          frame.locator("button,input,textarea,video,iframe"),
        ).toHaveCount(0);
        await expect(frame).toHaveText("");
        // The header's sync dot is held red, never the green of "Synced".
        const colors = await frame
          .locator("div")
          .evaluateAll((boxes) =>
            boxes.map((box) => getComputedStyle(box).backgroundColor),
          );
        expect(colors).toContain("rgb(224, 122, 122)");
        expect(colors).not.toContain("rgb(111, 191, 138)");
        await expect(note).toHaveCount(0);
      }
    };
    const up = async () => {
      if (outage === "renewal") await provider(false);
      else await page.unroute(everything);
    };
    const expectNothingPrivate = async () => {
      await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
      await expect(page.locator('[data-f="tools"]')).toHaveCount(0);
      await expect(note).toHaveCount(0);
      await expect(topics).toHaveCount(0);
    };
    return {
      context,
      page,
      projectId,
      sourceId,
      note,
      topics,
      retry,
      focus,
      draft,
      down,
      up,
      expectNothingPrivate,
      async close() {
        await provider(false);
        await context.close();
      },
    };
  };

  if (outage === "connection") {
    for (const failure of ["offline", "server error"] as const) {
      test(`967 failed sign-out (${failure}) restores the capture draft only after fresh project admission`, async ({
        browser,
      }) => {
        test.setTimeout(120_000);
        const f = await open850(browser);
        try {
          const tools = await f.draft();
          const range = await tools.getByLabel("Selected text").textContent();
          await f.page.route("**/cloud-api/auth/logout", (route) =>
            failure === "offline"
              ? route.abort("internetdisconnected")
              : route.fulfill({ status: 503, json: { error: "unavailable" } }),
          );
          await signOut(f.page);
          await expect(
            f.page.getByRole("heading", { name: "VERA is unavailable" }),
          ).toBeVisible();
          await expect(f.page.locator("[data-unavail]")).toContainText(
            "Your unsaved clip edits are kept in this tab.",
          );
          await f.expectNothingPrivate();
          const membership = f.page.waitForResponse(
            (response) =>
              response
                .url()
                .endsWith(`/projects/${f.projectId}/my-membership`) &&
              response.status() === 200,
          );
          await f.page.unroute("**/cloud-api/auth/logout");
          await f.focus();
          await membership;
          await expect(f.note).toHaveValue("Unsaved private note");
          await expect(f.topics).toHaveValue("kept");
          await expect(tools.getByLabel("Selected text")).toHaveText(range!);
        } finally {
          await f.close();
        }
      });
    }

    for (const ending of ["confirmed sign-out", "different account"] as const) {
      test(`967 failed sign-out never restores a draft after ${ending}`, async ({
        browser,
      }) => {
        test.setTimeout(120_000);
        const f = await open850(browser);
        try {
          await f.draft();
          await f.page.route("**/cloud-api/auth/logout", (route) =>
            route.abort("internetdisconnected"),
          );
          await signOut(f.page);
          await expect(
            f.page.getByRole("heading", { name: "VERA is unavailable" }),
          ).toBeVisible();
          await f.expectNothingPrivate();
          await f.page.unroute("**/cloud-api/auth/logout");
          if (ending === "confirmed sign-out") {
            // The logout completed elsewhere after this tab lost its response.
            expect(
              (await api(f.context, "/cloud-api/auth/logout", "POST")).ok(),
            ).toBe(true);
            await f.focus();
            await expect(
              f.page.getByRole("heading", { name: "Your session has ended" }),
            ).toBeVisible();
          } else {
            await f.context.clearCookies();
            await (await signIn(f.context, "signin850other")).close();
            await f.focus();
            await expect(signedInAs(f.page, "signin850other")).toBeVisible();
          }
          await f.expectNothingPrivate();
          // Return to the original account and source in the same tab. The
          // old draft must actually be gone, not just temporarily hidden.
          await f.context.clearCookies();
          await (await signIn(f.context, "signin850")).close();
          await f.focus();
          await expect(signedInAs(f.page, "signin850")).toBeVisible();
          await openCaptureSource(f.page, f.projectId, f.sourceId, false);
          await selectCaptureRange(f.page);
          await expect(f.note).toHaveValue("");
          await expect(f.topics).toHaveValue("");
        } finally {
          await f.close();
        }
      });
    }
  }

  test(`850 a brief ${outage} failure keeps the range and note, and the page recovers by itself`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const f = await open850(browser);
    try {
      const tools = await f.draft();
      const range = {
        text: await tools.getByLabel("Selected text").textContent(),
        in: await tools.getByRole("textbox", { name: /^In time/ }).inputValue(),
        out: await tools
          .getByRole("textbox", { name: /^Out time/ })
          .inputValue(),
      };
      let typed = "Unsaved private note";
      if (outage === "connection") {
        // The held frame is drawn for the window the connection was lost in, so
        // each size gets its own outage. The last one is the outage under test.
        await f.page.setViewportSize({ width: 1280, height: 800 });
        await f.down();
        await picture(f.page, "strip-1280x800");
        await f.up();
        await f.focus();
        await expect(f.note).toHaveValue(typed);
        await f.page.setViewportSize({ width: 1024, height: 768 });
      }
      await f.note.focus();
      await f.down();
      if (outage === "connection") {
        await picture(f.page, "strip-1024x768");
        // Switching tabs keeps the wordless frame, and the strip stays put.
        const strip = f.page.locator("[data-unavail]");
        const place = await strip.boundingBox();
        for (const state of ["hidden", "visible"]) {
          const read =
            state === "visible"
              ? f.page.waitForResponse("**/cloud-api/api/session")
              : undefined;
          await f.page.evaluate((value) => {
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              get: () => value,
            });
            document.dispatchEvent(new Event("visibilitychange"));
          }, state);
          await read;
        }
        await expect(strip).toContainText("Still unavailable");
        await expect(
          f.page.locator("[data-unavailable-project-presentation]"),
        ).toBeVisible();
        expect((await strip.boundingBox())!.y).toBe(place!.y);
        const edge = await f.context.newPage();
        for (const [width, height] of [
          [1280, 800],
          [1024, 768],
        ] as const) {
          await edge.setViewportSize({ width, height });
          await edge.setContent(unavailablePage);
          await expect(
            edge.getByRole("heading", { name: "VERA is unavailable" }),
          ).toBeVisible();
          await picture(edge, `page-${width}x${height}`);
        }
        await edge.close();
      }
      if (outage === "renewal") {
        // The page never went away, so the person can carry on typing.
        await expect(f.note).toBeFocused();
        await f.note.press("End");
        await f.page.keyboard.type(", still typing");
        typed += ", still typing";
        const again = f.page.waitForResponse("**/cloud-api/api/session");
        await f.retry.click();
        expect((await again).status()).toBe(503);
        await expect(f.note).toHaveValue(typed);
      }
      const access = f.page.waitForResponse(
        (response) =>
          response.url().endsWith(`/projects/${f.projectId}/my-membership`) &&
          response.status() === 200,
        { timeout: 45_000 },
      );
      await f.up();
      // No focus, click or reload: the page's own 30-second check does it, and
      // it asks again whether this person still belongs to the project.
      await access;
      await expect(f.retry).toHaveCount(0);
      await expect(
        f.page.locator(
          "[data-unavail], [data-unavailable-project-presentation]",
        ),
      ).toHaveCount(0);
      await expect(f.note).toHaveValue(typed);
      await expect(f.topics).toHaveValue("kept");
      await expect(tools.getByLabel("Selected text")).toHaveText(range.text!);
      await expect(
        tools.getByRole("textbox", { name: /^In time/ }),
      ).toHaveValue(range.in);
      await expect(
        tools.getByRole("textbox", { name: /^Out time/ }),
      ).toHaveValue(range.out);
      const saved = f.page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith(`/projects/${f.projectId}/items`),
      );
      await tools.getByRole("button", { name: /Log clip/ }).click();
      expect((await saved).status()).toBe(201);
    } finally {
      await f.close();
    }
  });

  for (const ending of [
    "signed out",
    "removed from the project",
    "switched account",
  ] as const)
    test(`850 a ${outage} failure still clears the draft of someone ${ending}`, async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      const f = await open850(browser);
      const other = await browser.newContext({ ignoreHTTPSErrors: true });
      try {
        if (ending === "removed from the project") {
          await signIn(other, "signin850other");
          const { id: projectId } = await json<{ id: string }>(
            await api(other, "/cloud-api/api/projects", "POST", {
              name: "Someone else's " + randomUUID(),
            }),
          );
          const base = `/cloud-api/api/projects/${projectId}`;
          const invitation = await json<{ id: string; version: number }>(
            await api(other, base + "/members/by-email", "POST", {
              email: "signin850@example.test",
              role: "editor",
              idempotencyKey: randomUUID(),
            }),
          );
          expect(
            (
              await api(
                f.context,
                "/cloud-api/api/project-invitations/" + invitation.id,
                "PATCH",
                {
                  decision: "accept",
                  expectedVersion: invitation.version,
                  idempotencyKey: randomUUID(),
                },
              )
            ).status(),
          ).toBe(200);
          const { sourceId } = await json<{ sourceId: string }>(
            await api(
              other,
              `/__fixture/projects/${projectId}/transcript`,
              "POST",
            ),
          );
          const me = (await session(f.context)).user!.id;
          const member = (
            await json<Member[]>(await api(other, base + "/members"))
          ).find(({ userId }) => userId === me)!;
          await f.draft({ projectId, sourceId });
          await f.down();
          expect(
            (
              await api(other, base + "/members/" + me, "DELETE", {
                expectedVersion: member.version,
              })
            ).status(),
          ).toBe(204);
          await f.up();
          await f.focus();
          await expect(
            f.page
              .getByRole("main", { name: "Your projects" })
              .or(f.page.getByText("Unable to check project access.")),
          ).toBeVisible();
        } else {
          await f.draft();
          await f.down();
          if (ending === "signed out") {
            await f.context.clearCookies();
            await f.up();
            await f.focus();
            await expect(
              f.page.getByRole("heading", { name: "Your session has ended" }),
            ).toBeVisible();
          } else {
            await f.up();
            await f.context.clearCookies();
            await (await signIn(f.context, "signin850other")).close();
            await f.focus();
            await expect(signedInAs(f.page, "signin850other")).toBeVisible();
          }
        }
        await f.expectNothingPrivate();
      } finally {
        await f.close();
        await other.close();
      }
    });
}

test("850 signing out while the identity provider is unreachable ends the session for good", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const provider = (down: boolean) =>
    context.request.post("/cloud-api/__fixture/identity-provider", {
      data: { down },
    });
  try {
    await provider(false);
    const revoked = deferred();
    const deliverLogout = deferred();
    await context.route("**/cloud-api/api/projects", async (route) => {
      await revoked.promise;
      await route.continue();
    });
    const page = await signIn(context, "signin850");
    const kept = await context.cookies();
    await provider(true);
    const oldRead = page.waitForResponse("**/cloud-api/api/projects");
    await page.route("**/cloud-api/auth/logout", async (route) => {
      const response = await route.fetch();
      revoked.release();
      await deliverLogout.promise;
      await route.fulfill({ response });
    });
    const answer = page.waitForResponse("**/cloud-api/auth/logout");
    await signOut(page);
    // Let the browser receive the old read's refusal before the logout reply.
    expect((await oldRead).status()).toBe(401);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    deliverLogout.release();
    expect((await answer).status()).toBe(200);
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await provider(false);
    // Even the old cookie, put back, no longer opens anything.
    await context.addCookies(kept);
    expect((await session(context)).authenticated).toBe(false);
  } finally {
    await provider(false);
    await context.close();
  }
});

test("538 unregistered profile can sign out without creating a profile", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await completeLogin(context, "profile538");
    const initial = await session(context);
    expect(initial).toMatchObject({ authenticated: true, registered: false });
    await expect(page.getByLabel("Your name")).toBeVisible();
    await page.getByLabel("Your name").fill("");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "Enter the name others will see.",
    );
    const signout = page.getByRole("button", { name: "Sign out", exact: true });
    await expect(signout).toHaveAttribute("data-acct-signout", "1");
    await signout.click();
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Your name")).toHaveCount(0);
    expect(await session(context)).toMatchObject({
      authenticated: false,
      registered: false,
    });
    expect(
      (await context.request.get("/cloud-api/api/projects")).status(),
    ).toBe(401);
    const again = await completeLogin(context, "profile538");
    expect(await session(context)).toMatchObject({
      authenticated: true,
      registered: false,
    });
    await expect(again.getByLabel("Your name")).toBeVisible();
  } finally {
    await context.close();
  }
});

test("1205 Home opens approval email problems while account requests are off", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await context.route("**/cloud-api/auth/registration-capability", (route) =>
      route.fulfill({ json: { enabled: false, reviewEnabled: true } }),
    );
    await context.route("**/cloud-api/api/account-requests", (route) =>
      route.fulfill({
        json: {
          requests: [
            {
              id: randomUUID(),
              displayName: "Example Applicant",
              email: "applicant@example.test",
              note: "",
              createdAt: "2026-12-28T14:15:00Z",
              state: "approved",
              approval: { projects: [], canStartProjects: true },
              approvalMailProblem: "unconfirmed",
            },
          ],
          projects: [],
        },
      }),
    );
    const page = await signIn(context, "alice");
    await expect(
      page.getByText("There’s a problem with an approval email."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Check with the person you approved." }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Approve", exact: true }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("HTTPS BFF supports two independent invited actors, CSRF and signout without browser tokens", async ({
  browser,
}) => {
  const a = await browser.newContext({ ignoreHTTPSErrors: true });
  const b = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const alice = await signIn(a, "alice");
    const bob = await signIn(b, "bob");
    const aCookies = await a.cookies();
    const sessionCookie = aCookies.find(
      (cookie) => cookie.name === "__Host-vera_session",
    );
    expect(sessionCookie).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
    });
    expect(sessionCookie?.domain).toBe("127.0.0.1");
    expect(await alice.evaluate(() => Object.keys(localStorage))).toEqual([]);
    expect(await bob.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
    await createProjectInUi(alice, "Alice private project");
    const aliceProjects = await alice.evaluate(async () =>
      (await fetch("/cloud-api/api/projects")).json(),
    );
    const bobProjects = await bob.evaluate(async () =>
      (await fetch("/cloud-api/api/projects")).json(),
    );
    // Earlier specs leave their own projects on this shared account.
    const ownProjects = (
      aliceProjects as Array<{ id: string; name: string }>
    ).filter((project) => project.name === "Alice private project");
    expect(ownProjects).toHaveLength(1);
    expect(bobProjects).toEqual([]);
    const unauthorizedRead = await bob.evaluate(
      async (projectId) =>
        fetch(`/cloud-api/api/projects/${projectId}/clips`).then(
          (response) => response.status,
        ),
      ownProjects[0]!.id,
    );
    expect(unauthorizedRead).toBe(403);
    const csrfRefused = await b.request.post("/cloud-api/api/projects", {
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      data: { name: "forgery" },
    });
    expect(csrfRefused.status()).toBe(403);
    await signOut(alice);
    await expect(alice.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(signedInAs(bob, "bob")).toBeVisible();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R715 invited hosted single pasted YouTube uses the real BFF admission and opens before hydration", async ({
  browser,
}) => {
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const researcher = await browser.newContext({ ignoreHTTPSErrors: true });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await signIn(owner, "alice");
    const page = await signIn(researcher, "bob");
    const project = await json<{ id: string }>(
      await api(owner, "/cloud-api/api/projects", "POST", {
        name: "R715 invited admission " + randomUUID(),
      }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    const profile = await json<{ handle: string }>(
      await api(researcher, "/cloud-api/api/session/profile"),
    );
    const invitation = await json<{
      id: string;
      version: number;
      state: string;
    }>(
      await api(owner, base + "/invitations", "POST", {
        handle: profile.handle,
        role: "researcher",
        idempotencyKey: randomUUID(),
      }),
    );
    expect(invitation.state).toBe("pending");
    expect((await api(researcher, base + "/sources")).status()).toBe(403);
    expect(
      (
        await api(
          researcher,
          "/cloud-api/api/project-invitations/" + invitation.id,
          "PATCH",
          {
            decision: "accept",
            expectedVersion: invitation.version,
            idempotencyKey: randomUUID(),
          },
        )
      ).status(),
    ).toBe(200);

    await page.addInitScript(() => {
      class Player {
        private ready = false;
        constructor(
          _el: HTMLElement,
          options: {
            videoId: string;
            events: {
              onReady(): void;
              onStateChange(event: { data: number }): void;
            };
          },
        ) {
          const values = (Reflect.get(window, "__r715Ids") ?? []) as string[];
          values.push(options.videoId);
          Object.assign(window, { __r715Ids: values });
          queueMicrotask(() => {
            this.ready = true;
            options.events.onReady();
          });
        }
        getDuration() {
          return 90;
        }
        getCurrentTime() {
          return 0;
        }
        playVideo() {
          if (this.ready) Object.assign(window, { __r715Played: true });
        }
        pauseVideo() {}
        seekTo() {}
        cueVideoById() {}
        loadVideoById() {}
        mute() {}
        unMute() {}
        setVolume() {}
        destroy() {}
      }
      Object.assign(window, {
        YT: { Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 } },
      });
    });
    await page.route("https://www.youtube.com/**", (route) => route.abort());
    const readPaths: string[] = [];
    const writes: string[] = [];
    await page.route(
      (url) => url.pathname.startsWith(base + "/"),
      async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (
          route.request().method() === "POST" &&
          !isKeywordRead(path) &&
          !isOwnMark(path)
        )
          writes.push(path);
        if (
          route.request().method() === "GET" &&
          (new RegExp(
            "^" + base + "/sources/[0-9a-f-]{36}(/youtube-details)?$",
          ).test(path) ||
            path.startsWith(base + "/transcripts/clip-evidence/"))
        ) {
          readPaths.push(path);
          await held;
        }
        return route.continue();
      },
    );
    await page.reload();
    await openProjectInUi(page, project.id);
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "Add a source", exact: true });
    await add
      .getByLabel("Link", { exact: true })
      .fill("https://youtu.be/VERA275fake");
    const admission = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === base + "/transcription-batches",
    );
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    const response = await admission;
    expect(response.status()).toBe(201);
    const receipt = (await response.json()) as {
      items: {
        catalogVideoId: string;
        jobId: string;
        youtubeVideoId: string;
      }[];
    };
    expect(receipt.items).toHaveLength(1);
    const item = receipt.items[0]!;
    expect(item.youtubeVideoId).toBe("VERA275fake");
    expect(item.catalogVideoId).toBeTruthy();
    expect(item.jobId).toBeTruthy();
    await page
      .locator(`[data-srow="${item.catalogVideoId}"] [data-f="stitle"]`)
      .click();
    await expect
      .poll(() => readPaths.includes(base + "/sources/" + item.catalogVideoId))
      .toBe(true);
    await expect
      .poll(() =>
        readPaths.includes(
          base + "/sources/" + item.catalogVideoId + "/youtube-details",
        ),
      )
      .toBe(true);
    await expect
      .poll(() =>
        readPaths.includes(base + "/transcripts/clip-evidence/VERA275fake"),
      )
      .toBe(true);
    await expect(page.locator(".video-rail-embed")).toHaveAttribute(
      "data-player-state",
      "ready",
    );
    await page
      .getByRole("complementary", { name: "Player" })
      .getByRole("button", { name: "Play", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__r715Played")))
      .toBe(true);
    expect(await page.evaluate(() => Reflect.get(window, "__r715Ids"))).toEqual(
      ["VERA275fake"],
    );
    expect(writes).toEqual([base + "/transcription-batches"]);
    release();
    await expect(
      page
        .getByRole("region", { name: "Source workspace" })
        .locator('[data-f="back"]'),
    ).toBeVisible();
    await expect(
      page.getByText("Loading source details…", { exact: true }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, "__r715Ids"))).toEqual(
      ["VERA275fake"],
    );
    await page
      .getByRole("region", { name: "Source workspace" })
      .locator('[data-f="back"]')
      .click();
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    await add
      .getByLabel("Link", { exact: true })
      .fill("https://www.youtube.com/watch?v=VERA275fake");
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    await expect(add).toHaveCount(0);
    await page
      .locator(`[data-srow="${item.catalogVideoId}"] [data-f="stitle"]`)
      .click();
    await expect(page.locator(".video-rail-embed")).toHaveAttribute(
      "data-player-state",
      "ready",
    );
    expect(writes).toEqual([base + "/transcription-batches"]);
  } finally {
    release();
    await owner.close();
    await researcher.close();
  }
});

test("owner session ended shows launcher instructions instead of public login or Retry", async ({
  page,
}) => {
  const message = page.getByText(
    "Your session ended. Reopen VERA Research from the launcher.",
    { exact: true },
  );
  let mode: "owner" | "public" | "unavailable" = "owner";
  await page.route("**/cloud-api/api/session", async (route) => {
    if (mode === "unavailable") {
      await route.fulfill({ status: 503, body: "Unavailable" });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: mode === "owner" ? { "x-vera-session-entry": "owner" } : {},
      json: { authenticated: false, registered: false },
    });
  });
  await page.goto("/");
  await expect(message).toBeVisible();
  await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Display name")).toHaveCount(0);
  mode = "public";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await expect(message).toHaveCount(0);
  mode = "unavailable";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("button", { name: "Try now" })).toBeVisible();
  await expect(message).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toHaveCount(0);
});

test("signed-in project actions live in the title switcher", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const firstName = "Project actions " + randomUUID();
  const secondName = "Project actions " + randomUUID();
  await createProjectInUi(page, firstName);
  const switcher = page.getByLabel("Target project");
  const firstId = await switcher.inputValue();
  await expect(page.getByLabel("Create a project")).toHaveCount(0);
  await switcher.selectOption("__new_project__");
  const create = page.getByRole("dialog", { name: "New project" });
  await expect(create.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(create).toHaveCount(0);
  await expect(switcher).toBeFocused();
  await expect(switcher).toHaveValue(firstId);

  await createProjectInUi(page, secondName);
  const secondId = await switcher.inputValue();
  expect(secondId).not.toBe(firstId);
  await expect(switcher.locator(`option[value="${firstId}"]`)).toHaveText(
    firstName,
  );
  await switcher.selectOption("__project_access__");
  const access = page.getByRole("dialog", { name: "Project access" });
  await expect(access).toBeVisible();
  await expect(access.getByText("Loading project access…")).toHaveCount(0);
  await access.getByRole("button", { name: "Close", exact: true }).click();
  await expect(access).toHaveCount(0);
  await expect(switcher).toBeFocused();
  const refresh = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/cloud-api/api/projects" &&
      response.request().method() === "GET",
  );
  await switcher.selectOption("__refresh_projects__");
  expect((await refresh).ok()).toBe(true);
  await expect(switcher).toHaveValue(secondId);
  await switcher.selectOption(firstId);
  await expect(switcher).toHaveValue(firstId);
});

test("the account menu closes when Tab leaves it, and arrows stay in it (#791)", async ({
  context,
}) => {
  // Bob has the menu everyone gets: Your settings and Sign out (#1170). Alice
  // is the fixture's host administrator and also gets planned downtime (#1171).
  const page = await signIn(context, "bob");
  await createProjectInUi(page, "Account menu " + randomUUID());
  const button = page.locator("[data-acct-btn]");
  const menu = page.getByRole("menu", { name: "Account" });
  const signOut = menu.getByRole("menuitem", { name: /^Sign out/ });
  const settings = menu.getByRole("menuitem", { name: "Your settings" });
  await button.press("Enter");
  await expect(menu.getByRole("menuitem")).toHaveCount(2);
  await expect(
    menu.getByText("Signed in to VERA as", { exact: false }),
  ).toBeVisible();
  await expect(
    signOut.getByText("Signs you out of VERA in this browser."),
  ).toBeVisible();
  await expect(settings).toBeFocused();
  const scrolled = await page.evaluate(() => scrollY);
  for (const [key, item] of [
    ["ArrowDown", signOut],
    ["ArrowDown", settings],
    ["ArrowUp", signOut],
    ["ArrowUp", settings],
    ["End", signOut],
    ["Home", settings],
  ] as const) {
    await page.keyboard.press(key);
    await expect(item).toBeFocused();
  }
  expect(await page.evaluate(() => scrollY)).toBe(scrolled);
  await page.keyboard.press("Tab");
  await expect(signOut).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.press("Enter");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();
});

async function renewInAnotherTab(page: Page, code: FakeCode) {
  const context = page.context();
  const initial = await session(context);
  await (await signIn(context, code)).close();
  expect((await session(context)).csrfToken).not.toBe(initial.csrfToken);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

test("1054 same-account renewal keeps an unsaved clip note and tags", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const { id } = await json<{ id: string }>(
    await api(context, "/cloud-api/api/projects", "POST", {
      name: "Clip renewal " + randomUUID(),
    }),
  );
  const { sourceId } = await json<{ sourceId: string }>(
    await api(context, `/__fixture/projects/${id}/transcript`, "POST"),
  );
  await openCaptureSource(page, id, sourceId);
  await selectCaptureRange(page);
  const note = page.getByLabel("Context (optional)");
  const tags = page.getByLabel("Topics", { exact: true });
  await note.fill("Unsaved clip note");
  await tags.fill("first, second");
  const refreshed = page.waitForResponse(
    `**/cloud-api/api/projects/${id}/my-membership`,
  );
  await renewInAnotherTab(page, "alice");
  expect((await refreshed).ok()).toBe(true);
  await expect(note).toHaveValue("Unsaved clip note");
  await expect(tags).toHaveValue("first, second");

  await renewInAnotherTab(page, "bob");
  await expect(signedInAs(page, "bob")).toBeVisible();
  await expect(page.getByTestId("youtube-source-view")).toHaveCount(0);
  await expect(note).toHaveCount(0);
  await expect(tags).toHaveCount(0);
});

for (const range of [
  "In only",
  "manual range",
  "adjusted transcript range",
  "manual range without a published transcript",
]) {
  test(`1054 same-account renewal keeps clip notes and tags with ${range}`, async ({
    context,
  }) => {
    await context.route("https://www.youtube.com/**", (route) => route.abort());
    const page = await signIn(context, "alice");
    const { id } = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Clip renewal " + randomUUID(),
      }),
    );
    const withoutTranscript =
      range === "manual range without a published transcript";
    const { sourceId } = await json<{ sourceId: string }>(
      await api(
        context,
        `/__fixture/projects/${id}/transcript`,
        "POST",
        withoutTranscript ? { mode: "missing-english" } : undefined,
      ),
    );
    if (withoutTranscript) {
      await page.goto(`/?projectId=${id}&sourceId=${sourceId}`);
      await expect(
        page.getByRole("region", { name: "Transcript" }),
      ).toContainText(
        "This project has no published English transcript for this video yet.",
      );
    } else {
      await openCaptureSource(page, id, sourceId);
    }
    const rail = page.getByRole("complementary", { name: "Player" });
    const inTime = rail.getByRole("textbox", { name: /^In time/ });
    const outTime = rail.getByRole("textbox", { name: /^Out time/ });
    if (range === "adjusted transcript range") {
      await selectCaptureRange(page);
    } else {
      await rail.getByRole("button", { name: "Mark In at playhead" }).click();
    }
    if (range !== "In only") {
      await outTime.fill("0:05.0");
      await outTime.press("Enter");
    }
    const expectedOut = range === "In only" ? "" : "0:05.0";
    await expect(inTime).toHaveValue("0:00.0");
    await expect(outTime).toHaveValue(expectedOut);
    const note = rail.getByLabel("Context (optional)");
    const tags = rail.getByLabel("Topics", { exact: true });
    await note.fill("Unsaved clip note");
    await tags.fill("first, second");

    const refreshed = page.waitForResponse(
      `**/cloud-api/api/projects/${id}/my-membership`,
    );
    await renewInAnotherTab(page, "alice");
    expect((await refreshed).ok()).toBe(true);
    await expect(note).toHaveValue("Unsaved clip note");
    await expect(tags).toHaveValue("first, second");
    await expect(inTime).toHaveValue("0:00.0");
    await expect(outTime).toHaveValue(expectedOut);
  });
}

for (const place of ["Home", "project header", "denied link"] as const) {
  test(`1054 same-account renewal keeps the new project draft from ${place}`, async ({
    context,
  }) => {
    const page = await signIn(context, "alice");
    if (place === "project header") {
      await createProjectInUi(page, "Header renewal " + randomUUID());
      await page.getByLabel("Target project").selectOption("__new_project__");
    } else {
      if (place === "denied link") {
        await page.goto("/?projectId=" + randomUUID());
        await expect(
          page.getByRole("heading", {
            name: "You don’t have access to this project",
          }),
        ).toBeVisible();
      }
      await page.locator("[data-newp-btn]").click();
    }
    const dialog = page.getByRole("dialog", { name: "New project" });
    const name = dialog.locator("[data-np-name]");
    const description = dialog.locator("[data-np-desc]");
    await name.fill("Unsaved project name");
    await description.fill("Unsaved project description");
    const refreshed = page.waitForResponse("**/cloud-api/api/projects");
    await renewInAnotherTab(page, "alice");
    expect((await refreshed).ok()).toBe(true);
    await expect(name).toHaveValue("Unsaved project name");
    await expect(description).toHaveValue("Unsaved project description");

    await renewInAnotherTab(page, "bob");
    await expect(signedInAs(page, "bob")).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await page.locator("[data-newp-btn]").click();
    await expect(name).toHaveValue("");
    await expect(description).toHaveValue("");
  });
}

test("1054 source link draft returns only after the same member is readmitted", async ({
  browser,
}) => {
  const project = await sharedProject(browser, ["renew1054owner", "bob"]);
  const [owner, editor] = project.actors;
  const { page, context } = editor!;
  const dialog = page.getByRole("dialog", { name: "Add a source" });
  const link = dialog.getByLabel("Link", { exact: true });
  const draft = "https://example.test/unsaved-source";
  const membership = project.root + "/my-membership";
  let release!: () => void;
  const hold = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  let held = hold();
  try {
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    await link.fill(draft);
    const admission = page.waitForRequest("**" + membership);
    await page.route("**" + membership, async (route) => {
      await held;
      await route.continue();
    });
    await renewInAnotherTab(page, "bob");
    await admission;
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-toptitle]")).toHaveCount(0);
    release();
    await expect(link).toHaveValue(draft);

    // Revoke after the refreshed list included the project, while its
    // independent membership check still waits.
    held = hold();
    const recheck = page.waitForRequest("**" + membership);
    await renewInAnotherTab(page, "bob");
    await recheck;
    const roster = await json<Member[]>(
      await api(owner!.context, project.root + "/members"),
    );
    const member = roster.find(({ userId }) => userId === editor!.id)!;
    expect(
      (
        await api(
          owner!.context,
          project.root + "/members/" + member.userId,
          "DELETE",
          {
            expectedVersion: member.version,
          },
        )
      ).status(),
    ).toBe(204);
    release();
    await expect(
      page.getByRole("main", { name: "Your projects" }),
    ).toBeVisible();
    await expect(page.getByText(project.name, { exact: true })).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect((await api(context, membership)).status()).toBe(403);
  } finally {
    release();
    await project.close();
  }
});

test("same-user renewal preserves the Bulk add draft", async ({ context }) => {
  const page = await signIn(context, "alice");
  const initial = await session(context);
  const renewedProjects = "**/cloud-api/api/projects";
  const project = await json<{ id: string }>(
    await api(context, "/cloud-api/api/projects", "POST", {
      name: "Draft " + randomUUID(),
    }),
  );
  const legacyReviewReads: string[] = [];
  const legacyClipListReads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === `/cloud-api/api/projects/${project.id}/review-inbox`)
      legacyReviewReads.push(path);
    if (path === `/cloud-api/api/projects/${project.id}/clips`)
      legacyClipListReads.push(path);
  });
  await page.reload();
  await openProjectInUi(page, project.id);
  await expect(page.getByRole("region", { name: "Project tools" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("region", { name: "Transcription queue" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Batches", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Ready for review" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Create a transcription batch" }),
  ).toHaveCount(0);
  const openBulk = async () => {
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "Add a source", exact: true })
      .getByRole("button", { name: "Bulk add", exact: true })
      .click();
  };
  const bulk = page.getByRole("dialog", {
    name: "Add a source — Bulk add",
    exact: true,
  });
  await openBulk();
  const links = bulk.getByLabel("YouTube URLs or video IDs, one per line");
  const draft = "abcdefghijk\nlmnopqrstuv";
  await links.fill(draft);
  // Closing the second tab can focus the first before close() resolves.
  const refreshed = page.waitForResponse(renewedProjects);
  await (await signIn(context, "alice")).close();
  expect((await session(context)).csrfToken).not.toBe(initial.csrfToken);

  // The project list reloads after React applies the renewed token.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await refreshed;
  await expect(page.getByLabel("Target project")).toHaveValue(project.id);
  await expect(bulk).toHaveCount(0);
  await openBulk();
  await expect(links).toHaveValue(draft);
  await expect(
    bulk.getByRole("button", { name: "Create batch", exact: true }),
  ).toBeDisabled();
  expect(legacyReviewReads).toEqual([]);
  expect(legacyClipListReads).toEqual([]);
});

test("owner session ended removes the authenticated workspace on focus", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    await page.route("**/cloud-api/api/session", (route) =>
      route.fulfill({
        status: 200,
        headers: { "x-vera-session-entry": "owner" },
        json: { authenticated: false, registered: false },
      }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByText(
        "Your session ended. Reopen VERA Research from the launcher.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(signedInAs(page, "alice")).toHaveCount(0);
    await expect(page.getByLabel("Create a project")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("owner protected 401 immediately shows launcher instructions", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const signedIn = await signIn(context, "alice");
    const snapshot = await session(context);
    await signedIn.close();
    const page = await context.newPage();
    let sessionReads = 0;
    let protectedRequests = 0;
    let readsAtUnauthorized = 0;
    await page.route("**/cloud-api/api/session", (route) => {
      sessionReads++;
      return route.fulfill({
        status: 200,
        headers: { "x-vera-session-entry": "owner" },
        json: protectedRequests
          ? { authenticated: false, registered: false }
          : snapshot,
      });
    });
    await page.route("**/cloud-api/api/projects", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      protectedRequests++;
      if (protectedRequests === 1) readsAtUnauthorized = sessionReads;
      await route.fulfill({
        status: 401,
        json: { error: { code: "unauthorized", message: "Session ended" } },
      });
    });
    await page.goto("/");
    await expect.poll(() => protectedRequests).toBeGreaterThan(0);
    expect(readsAtUnauthorized).toBeGreaterThan(0);
    // No focus, Retry, or interval tick should be necessary after the 401.
    await expect(
      page.getByText(
        "Your session ended. Reopen VERA Research from the launcher.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(signedInAs(page, "alice")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Sign in/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(0);
    expect(sessionReads).toBe(readsAtUnauthorized + 1);
  } finally {
    await context.close();
  }
});

// Synthetic browser session, using the real test IdP/cookie setup for any
// unrelated requests. Each test counts only the authoritative page reads.
async function protectedSessionPage(browser: Browser) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const signedIn = await signIn(context, "alice");
  const snapshot = await session(context);
  await signedIn.close();
  const page = await context.newPage();
  return { context, page, snapshot };
}

const launcherText =
  "Your session ended. Reopen VERA Research from the launcher.";
const endedSession = { authenticated: false, registered: false };
const unauthorized = {
  status: 401,
  json: { error: { code: "unauthorized", message: "Session ended" } },
};

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function expectGenericSessionFailure(page: Page) {
  await expect(
    page.getByRole("heading", { name: "VERA is unavailable" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Try now" })).toBeVisible();
  await expect(page.getByText(launcherText, { exact: true })).toHaveCount(0);
  await expect(signedInAs(page, "alice")).toHaveCount(0);
}

for (const failure of [
  "network",
  "gateway",
  "failed session read",
  "same credential",
  "public",
] as const) {
  test(`protected 401 recovery: ${failure}`, async ({ browser }) => {
    const { context, page, snapshot } = await protectedSessionPage(browser);
    try {
      let reads = 0;
      let projects = 0;
      let readsAtFailure = 0;
      await page.route("**/cloud-api/api/session", async (route) => {
        reads++;
        if (projects && failure === "failed session read") {
          await route.fulfill({
            status: 401,
            headers: { "x-vera-session-entry": "owner" },
            body: "Unavailable",
          });
          return;
        }
        await route.fulfill({
          headers:
            failure === "public" && projects
              ? {}
              : { "x-vera-session-entry": "owner" },
          json: projects && failure === "public" ? endedSession : snapshot,
        });
      });
      await page.route("**/cloud-api/api/projects", async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        projects++;
        if (projects === 1) readsAtFailure = reads;
        if (failure === "network") await route.abort("failed");
        else if (failure === "gateway")
          await route.fulfill({
            status: 502,
            contentType: "text/html",
            body: "Bad gateway",
          });
        else await route.fulfill(unauthorized);
      });
      await page.goto("/");
      if (failure === "public") {
        await expect(
          page.getByRole("button", { name: /Sign in/ }),
        ).toBeVisible();
        await expect(page.getByText(launcherText, { exact: true })).toHaveCount(
          0,
        );
        await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(
          0,
        );
      } else {
        await expectGenericSessionFailure(page);
      }
      expect(readsAtFailure).toBeGreaterThan(0);
      expect(projects).toBe(failure === "same credential" ? 2 : 1);
      expect(reads).toBe(
        readsAtFailure +
          (failure === "network" || failure === "gateway" ? 0 : 1),
      );
      console.log(
        `514 ${failure}: initial=${readsAtFailure}, final=${reads}, protected=${projects}`,
      );
    } finally {
      await context.close();
    }
  });
}

test("protected 401 recovery: concurrent failures while checking keep private workspace hidden", async ({
  browser,
}) => {
  const { context, page, snapshot } = await protectedSessionPage(browser);
  const project = deferred();
  const status = deferred();
  try {
    let reads = 0;
    let projects = 0;
    let logout = 0;
    let readsAtFailure = 0;
    await page.route("**/cloud-api/api/session", async (route) => {
      reads++;
      if (logout) await status.promise;
      await route.fulfill({
        headers: { "x-vera-session-entry": "owner" },
        json: logout ? endedSession : snapshot,
      });
    });
    await page.route("**/cloud-api/api/projects", async (route) => {
      projects++;
      await project.promise;
      await route.fulfill(unauthorized);
    });
    await page.route("**/cloud-api/auth/logout", async (route) => {
      logout++;
      readsAtFailure = reads;
      await route.fulfill(unauthorized);
    });
    // Keep sign-out accessible while the first project read is pending.
    await page.goto("/?fixture=english-word");
    await expect(signedInAs(page, "alice")).toBeVisible();
    await expect.poll(() => projects).toBe(1);
    await signOut(page);
    await expect(page.getByText("Checking your invitation…")).toBeVisible();
    await expect(signedInAs(page, "alice")).toHaveCount(0);
    await expect(page.getByLabel("Create a project")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(0);
    await expect.poll(() => reads).toBe(readsAtFailure + 1);
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/cloud-api/api/projects") && r.status() === 401,
    );
    project.release();
    await response;
    // Allow the fetch continuation to handle the late protected failure.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(page.getByText("Checking your invitation…")).toBeVisible();
    expect(reads).toBe(readsAtFailure + 1);
    status.release();
    await expect(page.getByText(launcherText, { exact: true })).toBeVisible();
    expect(reads).toBe(readsAtFailure + 1);
    expect(logout).toBe(1);
    console.log(
      `514 concurrent: initial=${readsAtFailure}, final=${reads}, protected=${projects + logout}`,
    );
  } finally {
    project.release();
    status.release();
    await context.close();
  }
});

test("protected 401 recovery: newer focus wins over stale status and old protected failure", async ({
  browser,
}) => {
  const { context, page, snapshot } = await protectedSessionPage(browser);
  const oldStatus = deferred();
  const oldProject = deferred();
  try {
    let reads = 0;
    let projects = 0;
    let logout = 0;
    let readsAtFailure = 0;
    let focus = false;
    const replacement = {
      ...snapshot,
      csrfToken: "b".repeat(43),
      user: { ...snapshot.user!, displayName: "Replacement" },
    };
    await page.route("**/cloud-api/api/session", async (route) => {
      reads++;
      const isOld = logout > 0 && !focus;
      const payload = isOld ? endedSession : focus ? replacement : snapshot;
      if (isOld) await oldStatus.promise;
      await route.fulfill({
        headers: {
          "x-vera-session-entry": "owner",
          "x-test-status": isOld ? "old" : "current",
        },
        json: payload,
      });
    });
    await page.route("**/cloud-api/api/projects", async (route) => {
      projects++;
      if (projects === 1) {
        await oldProject.promise;
        await route.fulfill(unauthorized);
      } else await route.fulfill({ json: [] });
    });
    await page.route("**/cloud-api/auth/logout", async (route) => {
      logout++;
      readsAtFailure = reads;
      await route.fulfill(unauthorized);
    });
    // Keep sign-out accessible while the first project read is pending.
    await page.goto("/?fixture=english-word");
    await expect(signedInAs(page, "alice")).toBeVisible();
    await expect.poll(() => projects).toBe(1);
    await signOut(page);
    await expect(page.getByText("Checking your invitation…")).toBeVisible();
    await expect.poll(() => reads).toBe(readsAtFailure + 1);
    focus = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(signedInAs(page, "Replacement")).toBeVisible();
    await expect.poll(() => projects).toBe(2);
    const oldResponse = page.waitForResponse(
      (r) => r.headers()["x-test-status"] === "old",
    );
    const oldFailure = page.waitForResponse(
      (r) => r.url().endsWith("/cloud-api/api/projects") && r.status() === 401,
    );
    oldStatus.release();
    oldProject.release();
    await Promise.all([oldResponse, oldFailure]);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(signedInAs(page, "Replacement")).toBeVisible();
    await expect(page.getByText(launcherText, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(0);
    expect(reads).toBe(readsAtFailure + 2);
    console.log(
      `514 stale: initial=${readsAtFailure}, final=${reads}, protected=${projects + logout}`,
    );
  } finally {
    oldStatus.release();
    oldProject.release();
    await context.close();
  }
});

test("protected 401 recovery: replacement cannot see the retired private project", async ({
  browser,
}) => {
  const { context, page, snapshot } = await protectedSessionPage(browser);
  const nextProjects = deferred();
  try {
    const name = "Retired private " + randomUUID();
    const created = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    const listed = await json<Array<{ id: string; name: string }>>(
      await api(context, "/cloud-api/api/projects"),
    );
    const oldProject = listed.find((project) => project.id === created.id)!;
    expect(oldProject.name).toBe(name);
    let logout = 0;
    let reads = 0;
    let replacementProjects = 0;
    const replacement = {
      ...snapshot,
      csrfToken: "c".repeat(43),
      user: { ...snapshot.user!, displayName: "Replacement" },
    };
    await page.route("**/cloud-api/api/session", (route) => {
      reads++;
      return route.fulfill({
        headers: { "x-vera-session-entry": "owner" },
        json: logout ? replacement : snapshot,
      });
    });
    await page.route("**/cloud-api/api/projects", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      if (!logout) return route.fulfill({ json: [oldProject] });
      replacementProjects++;
      await nextProjects.promise;
      await route.fulfill({ json: [] });
    });
    await page.route("**/cloud-api/auth/logout", (route) => {
      logout++;
      return route.fulfill(unauthorized);
    });
    await page.goto("/");
    await openProjectInUi(page, created.id);
    await expect(signedInAs(page, "alice")).toBeVisible();
    const before = reads;
    await signOut(page);
    await expect(page.getByText("Loading your projects")).toBeVisible();
    await expect.poll(() => replacementProjects).toBe(1);
    // The replacement session has not returned its own projects yet: merely
    // hiding the old workspace during the status GET is not sufficient.
    await expect(page.getByLabel("Target project")).toHaveCount(0);
    expect(reads).toBe(before + 1);
    expect(logout).toBe(1);
    nextProjects.release();
    await expect(signedInAs(page, "Replacement")).toBeVisible();
  } finally {
    nextProjects.release();
    await context.close();
  }
});

test("protected 401 recovery: linked membership forwards the unauthorized cause", async ({
  browser,
}) => {
  const { context, page, snapshot } = await protectedSessionPage(browser);
  try {
    const projectId = randomUUID();
    let reads = 0;
    let membership = 0;
    let readsAtFailure = 0;
    await page.route("**/cloud-api/api/session", (route) => {
      reads++;
      return route.fulfill({
        headers: { "x-vera-session-entry": "owner" },
        json: membership ? endedSession : snapshot,
      });
    });
    await page.route("**/cloud-api/api/projects", (route) =>
      route.fulfill({ json: [] }),
    );
    await page.route(
      `**/cloud-api/api/projects/${projectId}/my-membership`,
      (route) => {
        membership++;
        readsAtFailure = reads;
        return route.fulfill(unauthorized);
      },
    );
    await page.goto(`/?projectId=${projectId}&sourceId=${randomUUID()}`);
    await expect(page.getByText(launcherText, { exact: true })).toBeVisible();
    expect(membership).toBe(1);
    expect(readsAtFailure).toBeGreaterThan(0);
    expect(reads).toBe(readsAtFailure + 1);
    await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(0);
    console.log(
      `514 linked: initial=${readsAtFailure}, final=${reads}, protected=${membership}`,
    );
  } finally {
    await context.close();
  }
});

type SessionSnapshot = {
  authenticated: true;
  registered: boolean;
  csrfToken: string;
  user: { id: string; displayName: string } | null;
  ownSignInMethods?: OwnSignInMethods;
};

async function session(context: BrowserContext): Promise<SessionSnapshot> {
  const response = await context.request.get("/cloud-api/api/session");
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as SessionSnapshot;
}

async function api(
  context: BrowserContext,
  path: string,
  method = "GET",
  body?: unknown,
) {
  const current = await session(context);
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  const options: {
    method: string;
    headers: Record<string, string>;
    data?: unknown;
  } = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    headers.origin = "https://127.0.0.1:43177";
    headers["x-vera-csrf"] = current.csrfToken;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    options.data = body;
  }
  return context.request.fetch(path, options);
}

async function json<T>(response: Awaited<ReturnType<typeof api>>): Promise<T> {
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as T;
}

type Member = {
  projectId: string;
  userId: string;
  role: "owner" | "administrator" | "editor" | "researcher" | "viewer";
  version: number;
  displayName: string;
  verifiedEmail: string | null;
};

async function openCaptureSource(
  page: Page,
  projectId: string,
  sourceId: string,
  reload = true,
) {
  await page.route("https://www.youtube.com/**", (route) => route.abort());
  // The fixture publishes after the project was opened. Refresh Sources before
  // selecting its exact project-scoped row, rather than loading an arbitrary URL.
  if (reload) await page.reload();
  await openProjectInUi(page, projectId);
  await page
    .getByRole("navigation", { name: "Research" })
    .locator('[data-restab="sources"], button:text-is("Sources")')
    .click();
  const row = page.locator(`[data-srow="${sourceId}"]`);
  await expect(row).toHaveCount(1);
  await row.locator('[data-f="stitle"]').click();
  await expect(page.getByTestId("youtube-source-view")).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Transcript" })
      .getByRole("document", { name: /^Transcript\./ }),
  ).toContainText("This fixture has accurate word timing.");
  await expect(page.locator("#video-url")).toBeHidden();
}

async function selectCaptureRange(page: Page) {
  const text = page
    .getByRole("region", { name: "Transcript" })
    .getByRole("document", { name: /^Transcript\./ });
  await text.focus();
  for (let i = 0; i < 16; i++) await text.press("ArrowLeft");
  for (let i = 0; i < 16; i++) await text.press("Shift+ArrowRight");
  const tools = page.locator('[data-f="tools"]');
  await expect(tools.getByLabel("Selected text")).toHaveText(
    "“This fixture has accurate word timing. Click any word to seek precisely.”",
  );
  await expect(tools.getByRole("textbox", { name: /^In time/ })).toHaveValue(
    "0:00.0",
  );
  await expect(tools.getByRole("textbox", { name: /^Out time/ })).toHaveValue(
    "0:04.0",
  );
  return tools;
}

async function saveCaptureRange(
  page: Page,
  projectId: string,
  sourceId: string,
) {
  const tools = await selectCaptureRange(page);
  const pending = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/cloud-api/api/projects/${projectId}/items`,
  );
  await tools.getByRole("button", { name: /Log clip/ }).click();
  const receipt = await pending;
  expect(receipt.status()).toBe(201);
  expect(await receipt.json()).toMatchObject({ kind: "clip", sourceId });
  await expect(tools).toHaveCount(0);
  return receipt;
}

async function rightsSettingsProject(
  context: BrowserContext,
  name: string,
  code: FakeCode = "alice",
) {
  const page = await signIn(context, code);
  const { id } = await json<{ id: string }>(
    await api(context, "/cloud-api/api/projects", "POST", { name }),
  );
  const root = `/cloud-api/api/projects/${id}`;
  const path = root + "/rights-basis";
  const put = (
    actor: BrowserContext,
    basis: UpdateProjectRightsBasisRequest["basis"],
    expectedVersion: number,
  ) =>
    api(actor, path, "PUT", {
      basis,
      expectedVersion,
      idempotencyKey: randomUUID(),
    }).then(json<ProjectRightsBasis>);
  async function open() {
    await page.reload();
    await openProjectInUi(page, id);
    const panel = await openMembers(page);
    await panel.locator('[data-set-nav="general"]').click();
    return { panel, card: panel.locator('[data-sub="rights"]') };
  }
  return { page, id, root, path, put, open };
}

test("RS335 rights settings checks the current basis after replaying an unreadable save", async ({
  browser,
  context,
}) => {
  // Keep this invitation off Alice's shared rate-limit counter.
  const project = await rightsSettingsProject(
    context,
    "Rights replay",
    "rights335owner",
  );
  const bob = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await signIn(bob, "bob");
    const invite = await json<{ id: string; version: number }>(
      await api(context, project.root + "/members/by-email", "POST", {
        email: "bob@example.test",
        role: "administrator",
        idempotencyKey: randomUUID(),
      }),
    );
    await json(
      await api(
        bob,
        "/cloud-api/api/project-invitations/" + invite.id,
        "PATCH",
        {
          decision: "accept",
          expectedVersion: invite.version,
          idempotencyKey: randomUUID(),
        },
      ),
    );
    const writes: UpdateProjectRightsBasisRequest[] = [];
    await project.page.route(`**${project.path}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      writes.push(route.request().postDataJSON());
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      if (writes.length === 1)
        await route.fulfill({ response, body: "unreadable response" });
      else await route.fulfill({ response });
    });
    const { card } = await project.open();
    await card.getByRole("radio", { name: /^Fair use/ }).check();
    await card
      .getByRole("button", { name: "Confirm for this project" })
      .click();
    const retry = card.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    expect(await json(await api(context, project.path))).toMatchObject({
      basis: "fair_use",
      version: 1,
    });
    await project.put(bob, "permission_on_file", 1);
    await retry.click();
    await expect(card.locator("[data-rt-current]")).toContainText(
      "Permission on file",
    );
    await expect(card.getByRole("status")).toContainText(
      "Permission on file is now in effect",
    );
    expect(writes).toEqual([writes[0], writes[0]]);
    expect(await json(await api(context, project.path))).toMatchObject({
      basis: "permission_on_file",
      version: 2,
    });
  } finally {
    await bob.close();
  }
});

test("RS335 rights settings refreshes the export count and asks again if it changes", async ({
  context,
}) => {
  const project = await rightsSettingsProject(context, "Rights export count");
  await project.put(context, "fair_use", 0);
  const { sourceId, videoId } = await json<{
    sourceId: string;
    videoId: string;
  }>(
    await api(context, `/__fixture/projects/${project.id}/transcript`, "POST"),
  );
  await openCaptureSource(project.page, project.id, sourceId);
  await saveCaptureRange(project.page, project.id, sourceId);
  const [clip] = await json<Array<{ id: string }>>(
    await api(context, project.root + "/clips"),
  );
  const selection = { base: "application_default", overrides: {} };
  const sourceLanguageClass = "confirmed_english";
  const preview = await json<ExportSettingsPreview>(
    await api(context, project.root + "/export-settings/preview", "POST", {
      sourceLanguageClass,
      selection,
    }),
  );
  async function queueExport() {
    const response = await api(
      context,
      `${project.root}/clips/${clip!.id}/exports`,
      "POST",
      {
        sourceLanguageClass,
        settingsSelection: selection,
        expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint,
        idempotencyKey: randomUUID(),
        sourceRights: confirmedClipExportSourceRights({
          youtubeVideoId: videoId,
        }),
      },
    );
    expect(response.status(), await response.text()).toBe(201);
    expect(await response.json()).toMatchObject({
      rightsBasis: { version: 1, basis: "fair_use" },
    });
  }
  const { card } = await project.open();
  await expect(card.locator("[data-rt-current]")).toContainText(
    "covers 0 exports",
  );
  await queueExport();
  await card.getByRole("button", { name: "Change basis…" }).click();
  const proposed = card.getByRole("radio", { name: /^Permission on file/ });
  await proposed.check();
  const prompt = card.locator("[data-rt-change-text]");
  await expect(prompt).toContainText("1 earlier export keeps Fair use");
  await queueExport();
  const submit = card.getByRole("button", {
    name: "Change basis",
    exact: true,
  });
  await submit.click();
  await expect(card.getByRole("alert")).toContainText(
    "confirm the change again",
  );
  await expect(prompt).toContainText("2 earlier exports keep Fair use");
  await expect(proposed).toBeChecked();
  expect(await json(await api(context, project.path))).toMatchObject({
    basis: "fair_use",
    version: 1,
    exportsCovered: 2,
  });
  await submit.click();
  await expect(card.locator("[data-rt-current]")).toContainText(
    "Permission on file",
  );
  await expect(card.getByRole("status")).toContainText(
    "2 earlier exports keep Fair use",
  );
});

test("RS335 rights settings Escape cancels the draft and returns focus without writing", async ({
  context,
}) => {
  const project = await rightsSettingsProject(context, "Rights keyboard");
  await project.put(context, "fair_use", 0);
  const writes: Request[] = [];
  project.page.on("request", (request) => {
    if (
      new URL(request.url()).pathname === project.path &&
      request.method() === "PUT"
    )
      writes.push(request);
  });
  const { card, panel } = await project.open();
  const change = card.getByRole("button", { name: "Change basis…" });
  await expect(change).toBeEnabled();
  await change.focus();
  await project.page.keyboard.press("Enter");
  const proposed = card.getByRole("radio", { name: /^Permission on file/ });
  // Opening moves focus to the first choice once the choices are drawn.
  await expect(
    card.getByRole("radio", { name: /^Licensed or public domain/ }),
  ).toBeFocused();
  await expect(proposed).toBeEnabled();
  await proposed.focus();
  await project.page.keyboard.press("Space");
  await expect(proposed).toBeChecked();
  await project.page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
  await expect(change).toBeFocused();
  await expect(proposed).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(await json(await api(context, project.path))).toMatchObject({
    basis: "fair_use",
    version: 1,
  });
  await project.page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

test("owner sharing preserves role boundaries, clip durability, stale writes, revoke, and transfer", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ownerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const editorContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const viewerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const owner = await signIn(ownerContext, "alice");
    await createProjectInUi(owner, "Members acceptance");
    const projects = await json<Array<{ id: string; name: string }>>(
      await api(ownerContext, "/cloud-api/api/projects"),
    );
    const project = projects.find(
      (candidate) => candidate.name === "Members acceptance",
    );
    expect(project).toBeTruthy();
    const projectId = project!.id;
    await expect(owner.getByLabel("Target project")).toHaveValue(projectId);

    // The selected-project controls remain keyboard reachable before any
    // membership mutation. This catches a panel inserted outside the form's
    // normal tab order.
    await owner.getByLabel("Target project").focus();
    await owner.keyboard.press("Tab");
    await expect(owner.locator(":focus")).not.toHaveCount(0);

    const editor = await signIn(editorContext, "bob");
    const viewer = await signIn(viewerContext, "carol");
    const { videoId, sourceId, transcriptUrl } = await json<{
      videoId: string;
      sourceId: string;
      transcriptUrl: string;
    }>(
      await api(
        ownerContext,
        `/__fixture/projects/${projectId}/transcript`,
        "POST",
      ),
    );
    const transcriptPath = `/cloud-api/api/projects/${projectId}/transcripts/english/${videoId}`;
    const evidencePath = `/cloud-api/api/projects/${projectId}/transcripts/clip-evidence/${videoId}`;
    const csvPath = `/cloud-api/api/projects/${projectId}/clips.csv`;
    let editorClipPayload: CreateTranscriptClipItemRequest | undefined;
    editor.on("request", (request) => {
      const requestUrl = new URL(request.url());
      if (
        request.method() === "POST" &&
        requestUrl.pathname === `/cloud-api/api/projects/${projectId}/items`
      )
        editorClipPayload = CreateTranscriptClipItemRequestSchema.parse(
          request.postDataJSON(),
        );
    });

    // A signed-in nonmember cannot infer project membership or clips.
    for (const path of [transcriptPath, evidencePath, transcriptUrl, csvPath]) {
      expect((await api(viewerContext, path)).status()).toBe(403);
    }
    expect(
      (
        await api(
          viewerContext,
          `/cloud-api/api/projects/${projectId}/my-membership`,
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await api(viewerContext, `/cloud-api/api/projects/${projectId}/clips`)
      ).status(),
    ).toBe(403);

    let membersPanel = await openMembers(owner);
    await expect(membersPanel.locator("[data-mem-row]")).toHaveCount(1);
    await expect(owner.getByText("alice@example.test")).toBeVisible();
    const memberEmail = membersPanel.getByLabel("Email address to invite");
    await memberEmail.fill("missing@example.test");
    await owner.getByRole("button", { name: "Invite" }).click();
    await expect(membersPanel.getByRole("alert")).toContainText(
      "There’s no VERA account for missing@example.test, so no invitation was sent. Create the account in Amazon Cognito, then invite again.",
    );

    // Enter submits the bounded exact-email grant form through its keyboard
    // path, which also keeps the project destination visible in the panel.
    await memberEmail.fill("bob@example.test");
    await membersPanel.getByLabel("Role for the invitation").selectOption("E");
    await memberEmail.press("Enter");
    await expect(
      owner.getByText(
        "Invitation created. Access begins only after acceptance.",
      ),
    ).toBeVisible();
    await expect(membersPanel.getByText("Invitation pending")).toHaveCount(1);
    await memberEmail.fill("carol@example.test");
    await membersPanel.getByLabel("Role for the invitation").selectOption("V");
    await memberEmail.press("Enter");
    await expect(
      owner.getByText(
        "Invitation created. Access begins only after acceptance.",
      ),
    ).toBeVisible();

    await expect(membersPanel.getByText("Invitation pending")).toHaveCount(2);

    for (const context of [editorContext, viewerContext]) {
      const inbox = await json<
        Array<{ id: string; projectId: string; version: number; state: string }>
      >(await api(context, "/cloud-api/api/project-invitations"));
      const invite = inbox.find(
        (entry) => entry.projectId === projectId && entry.state === "pending",
      )!;
      expect(invite).toBeDefined();
      expect(
        (
          await api(
            context,
            `/cloud-api/api/projects/${projectId}/my-membership`,
          )
        ).status(),
      ).toBe(403);
      expect(
        (
          await api(
            context,
            "/cloud-api/api/project-invitations/" + invite.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: invite.version,
              idempotencyKey: crypto.randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
    }
    await membersPanel.locator("[data-set-close]").click();
    membersPanel = await openMembers(owner);
    await expect(membersPanel.locator("[data-mem-row]")).toHaveCount(3);
    const members = await json<Member[]>(
      await api(ownerContext, `/cloud-api/api/projects/${projectId}/members`),
    );
    expect(
      members.map(({ verifiedEmail, role }) => [verifiedEmail, role]),
    ).toEqual(
      expect.arrayContaining([
        ["alice@example.test", "owner"],
        ["bob@example.test", "editor"],
        ["carol@example.test", "viewer"],
      ]),
    );
    const bobMember = members.find(
      (member) => member.verifiedEmail === "bob@example.test",
    )!;
    const carolMember = members.find(
      (member) => member.verifiedEmail === "carol@example.test",
    )!;

    // Bob has accepted: a real duplicate invite for a different role must
    // neither change his role nor create another pending invitation.
    const membershipPath = `/cloud-api/api/projects/${projectId}/members`;
    const invitationsPath = `/cloud-api/api/projects/${projectId}/invitations`;
    const projectListPath = "/cloud-api/api/projects";
    const invitationsBefore = await json<Array<{ id: string; state: string }>>(
      await api(ownerContext, invitationsPath),
    );
    const namedInvitationsPath = invitationsPath + "?names=1&inviteeNames=1";
    const namedInvitationsBefore = await json(
      await api(ownerContext, namedInvitationsPath),
    );
    expect(namedInvitationsBefore).toHaveLength(2);
    expect(namedInvitationsBefore).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          invitee: expect.objectContaining({ displayName: "bob" }),
        }),
        expect.objectContaining({
          invitee: expect.objectContaining({ displayName: "carol" }),
        }),
      ]),
    );
    expect(invitationsBefore).toHaveLength(2);
    expect(invitationsBefore.every(({ state }) => state === "accepted")).toBe(
      true,
    );
    const bobRow = owner
      .locator("[data-mem-row]")
      .filter({ hasText: "bob@example.test" });
    const bobRole = bobRow.getByRole("combobox", { name: "Role for bob" });
    await expect(bobRole).toHaveValue("E");
    await memberEmail.fill("bob@example.test");
    const inviteRole = membersPanel.getByLabel("Role for the invitation");
    await inviteRole.selectOption("R");

    const refreshReads: Response[] = [];
    let sawDuplicate = false;
    const observeDuplicateRefresh = (response: Response) => {
      const path = new URL(response.url()).pathname;
      if (
        response.request().method() === "POST" &&
        path === membershipPath + "/by-email"
      ) {
        sawDuplicate = true;
      } else if (
        sawDuplicate &&
        response.request().method() === "GET" &&
        [membershipPath, invitationsPath, projectListPath].includes(path)
      ) {
        refreshReads.push(response);
      }
    };
    owner.on("response", observeDuplicateRefresh);
    try {
      const [duplicate] = await Promise.all([
        owner.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === membershipPath + "/by-email",
        ),
        membersPanel
          .getByRole("button", { name: "Invite", exact: true })
          .click(),
      ]);
      expect(duplicate.status()).toBe(409);
      expect(duplicate.request().postDataJSON()).toMatchObject({
        email: "bob@example.test",
        role: "researcher",
      });
      expect(await duplicate.json()).toMatchObject({
        error: {
          code: "conflict",
          message: "This user is already a project member.",
          retryable: false,
        },
      });
      const inviteAlert = membersPanel.locator("#inv-err");
      await expect(
        inviteAlert,
        "duplicate uses the inline invite alert",
      ).toHaveText(
        "This person is already a project member. To change their access, use their role in the Members list.",
      );
      await expect(inviteAlert).toHaveAttribute("role", "alert");
      await expect(memberEmail).toHaveAttribute("aria-invalid", "true");
      await expect(memberEmail).toHaveAttribute("aria-describedby", "inv-err");
      await expect(memberEmail).toHaveValue("bob@example.test");
      await expect(inviteRole).toHaveValue("R");
      await expect(membersPanel.locator("[data-mem-conflict]")).toHaveCount(0);
      await expect(membersPanel.locator("[data-mem-status]")).toHaveCount(0);
      await expect
        .poll(
          () =>
            refreshReads.map((response) => new URL(response.url()).pathname),
          {
            message:
              "duplicate refreshes roster, invitations and account projects",
          },
        )
        .toEqual(
          expect.arrayContaining([
            membershipPath,
            invitationsPath,
            projectListPath,
          ]),
        );
      const refreshedMembers = refreshReads.find(
        (response) => new URL(response.url()).pathname === membershipPath,
      )!;
      const refreshedInvitations = refreshReads.find(
        (response) => new URL(response.url()).pathname === invitationsPath,
      )!;
      expect(refreshedMembers.ok()).toBeTruthy();
      expect(refreshedInvitations.ok()).toBeTruthy();
      expect(await refreshedMembers.json()).toEqual(members);
      expect(new URL(refreshedInvitations.url()).search).toBe(
        "?names=1&inviteeNames=1",
      );
      expect(await refreshedInvitations.json()).toEqual(namedInvitationsBefore);
      expect(await json(await api(ownerContext, invitationsPath))).toEqual(
        invitationsBefore,
      );
      await expect(membersPanel.locator("[data-mem-row]")).toHaveCount(3);
      await expect(membersPanel.getByText("Invitation pending")).toHaveCount(0);
      await expect(bobRole).toHaveValue("E");
    } finally {
      owner.off("response", observeDuplicateRefresh);
    }

    await editor.reload();
    await openProjectInUi(editor, projectId);
    const editorMembership = await json<{ membership: Member }>(
      await api(
        editorContext,
        `/cloud-api/api/projects/${projectId}/my-membership`,
      ),
    );
    expect(editorMembership.membership).toMatchObject({
      role: "editor",
      userId: bobMember.userId,
    });

    // Change Bob behind the panel's back, then use its stale version through
    // the UI. The panel must surface the conflict and reload its roster.
    const roleChange = await api(
      ownerContext,
      `/cloud-api/api/projects/${projectId}/members/${bobMember.userId}`,
      "PATCH",
      { role: "viewer", expectedVersion: bobMember.version },
    );
    expect(roleChange.status()).toBe(204);
    const changedBob = (
      await json<Member[]>(await api(ownerContext, membershipPath))
    ).find((member) => member.userId === bobMember.userId)!;
    expect(changedBob).toMatchObject({
      userId: bobMember.userId,
      role: "viewer",
    });
    expect(changedBob.version).toBeGreaterThan(bobMember.version);
    const stale = await api(
      ownerContext,
      `/cloud-api/api/projects/${projectId}/members/${bobMember.userId}`,
      "PATCH",
      { role: "editor", expectedVersion: bobMember.version },
    );
    expect(stale.status()).toBe(409);
    const staleEnvelope = {
      error: {
        code: "stale_change",
        message: "Member version has changed.",
        retryable: false,
        current: {
          projectId,
          userId: bobMember.userId,
          role: "viewer",
          version: changedBob.version,
        },
      },
    };
    expect(await stale.json()).toMatchObject(staleEnvelope);
    const rolePath =
      membershipPath + "/" + encodeURIComponent(bobMember.userId);
    const [staleUi] = await Promise.all([
      owner.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === rolePath,
      ),
      bobRole.selectOption("V"),
    ]);
    expect(staleUi.status()).toBe(409);
    expect(staleUi.request().postDataJSON()).toMatchObject({
      role: "viewer",
      expectedVersion: bobMember.version,
    });
    expect(await staleUi.json()).toMatchObject(staleEnvelope);
    await expect(
      membersPanel.locator("[data-mem-conflict]"),
      "stale role change uses the panel conflict",
    ).toHaveText(
      `${bobMember.displayName}’s role changed in another session, so your change wasn’t made. ${bobMember.displayName} is now a Viewer. Choose again if you still want to change it.`,
    );
    await expect(membersPanel.locator("#inv-err")).toHaveCount(0);
    await expect(memberEmail).toHaveAttribute("aria-invalid", "false");
    await expect(memberEmail).not.toHaveAttribute(
      "aria-describedby",
      "inv-err",
    );
    await expect(bobRole).toHaveValue("V");
    await expect(bobRole).toHaveAttribute("aria-describedby", "mem-conflict");
    await expect(
      membersPanel.locator('select[aria-describedby="mem-conflict"]'),
    ).toHaveCount(1);
    const [retry] = await Promise.all([
      owner.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === rolePath,
      ),
      bobRole.selectOption("E"),
    ]);
    expect(retry.status()).toBe(204);
    // The refreshed panel sends the exact independently observed generation.
    const retried = retry.request().postDataJSON() as {
      role: string;
      expectedVersion: number;
    };
    expect(retried.role).toBe("editor");
    expect(retried.expectedVersion).toBe(changedBob.version);
    await expect(membersPanel.locator("[data-mem-status]")).toHaveText(
      "Membership updated.",
    );
    await expect(membersPanel.locator("[data-mem-conflict]")).toHaveCount(0);
    await expect(bobRole).not.toHaveAttribute(
      "aria-describedby",
      "mem-conflict",
    );
    await expect(bobRole).toHaveValue("E");
    await membersPanel.locator("[data-set-close]").click();

    await expect(editor.getByLabel("Target project")).toHaveValue(projectId);
    await openCaptureSource(editor, projectId, sourceId);
    await saveCaptureRange(editor, projectId, sourceId);
    await expect(
      editor.getByText(/Logged to Members acceptance/),
    ).toBeVisible();
    expect(editorClipPayload?.clip).toMatchObject({
      video: { youtubeVideoId: videoId },
      selection: expect.any(Object),
      languageEvidence: {
        schemaVersion: 2,
        native: { role: "native" },
        english: { role: "english", text: expect.any(String) },
      },
    });
    expect(editorClipPayload?.clip).not.toHaveProperty("englishText");
    await owner.reload();
    await openProjectInUi(owner, projectId);
    await expect(
      owner.getByRole("heading", { name: "Clip queue" }),
    ).toHaveCount(0);
    const ownerClips = await json<Array<{ id: string; englishText: string }>>(
      await api(ownerContext, `/cloud-api/api/projects/${projectId}/clips`),
    );
    expect(ownerClips).toHaveLength(1);
    expect(ownerClips[0]?.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ownerClips[0]?.englishText).toBe(
      (
        editorClipPayload?.clip.languageEvidence as {
          english: { text: string };
        }
      ).english.text,
    );
    await owner.locator('[data-restab="library"]').click();
    await owner
      .getByRole("combobox", { name: "Export status", exact: true })
      .selectOption("not_requested");
    const loggedRow = owner
      .getByRole("listbox")
      .getByRole("option")
      .filter({ hasText: ownerClips[0]!.englishText });
    await expect(loggedRow).toHaveCount(1);
    await loggedRow.click();
    const loggedDetail = owner.getByRole("region", {
      name: "Library item detail",
    });
    await expect(
      loggedDetail.getByText(`“${ownerClips[0]!.englishText}”`, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      loggedDetail.getByText("Export status: not requested"),
    ).toBeVisible();

    // Viewer can read own membership and project clips but cannot mutate
    // membership or append a project record.
    await viewer.reload();
    await openProjectInUi(viewer, projectId);
    await openCaptureSource(viewer, projectId, sourceId);
    // The read-only Capture Frame must refuse a clip even though its evidence
    // is readable. Also retain the direct legacy API authorization probe.
    const viewerTools = await selectCaptureRange(viewer);
    await expect(
      viewerTools.getByRole("button", { name: /Log clip/ }),
    ).toBeDisabled();
    await expect(
      viewer.getByText("Read-only — you cannot log clips in this project.", {
        exact: true,
      }),
    ).toBeVisible();
    expect(
      (
        await api(
          viewerContext,
          `/cloud-api/api/projects/${projectId}/items`,
          "POST",
          editorClipPayload,
        )
      ).status(),
    ).toBe(403);
    expect((await api(viewerContext, evidencePath)).status()).toBe(200);
    const viewerDownload = await api(viewerContext, transcriptUrl);
    expect(viewerDownload.status()).toBe(200);
    expect(viewerDownload.headers()["cache-control"]).toBe("no-store");
    const viewerCsv = await api(viewerContext, csvPath);
    expect(viewerCsv.status()).toBe(200);
    expect(viewerCsv.headers()["cache-control"]).toBe("no-store");
    const viewerMembership = await json<{ membership: Member }>(
      await api(
        viewerContext,
        `/cloud-api/api/projects/${projectId}/my-membership`,
      ),
    );
    expect(viewerMembership.membership).toMatchObject({
      role: "viewer",
      userId: carolMember.userId,
    });
    const viewerWrite = await api(
      viewerContext,
      `/cloud-api/api/projects/${projectId}/clips/hosted`,
      "POST",
      {
        ...editorClipPayload?.publication,
        clip: {
          ...editorClipPayload?.clip,
          idempotencyKey: `viewer-denied-${Date.now()}`,
        },
      },
    );
    expect(viewerWrite.status()).toBe(403);
    // A viewer may read the flat roster but never the owner-only identity
    // details (display name and verified email).
    const viewerRoster = await api(
      viewerContext,
      `/cloud-api/api/projects/${projectId}/members`,
    );
    expect(viewerRoster.status()).toBe(200);
    for (const member of await json<Array<Record<string, unknown>>>(
      viewerRoster,
    )) {
      expect(member).not.toHaveProperty("verifiedEmail");
      expect(member.displayName).toEqual(expect.any(String));
    }
    expect(
      (
        await api(
          viewerContext,
          `/cloud-api/api/projects/${projectId}/members/by-email`,
          "POST",
          {
            email: "alice@example.test",
            role: "viewer",
            idempotencyKey: crypto.randomUUID(),
          },
        )
      ).status(),
    ).toBe(403);

    // Revocation requires explicit confirmation and invalidates a still-open
    // browser session on its next protected request.
    membersPanel = await openMembers(owner);
    const carolRow = owner
      .locator("[data-mem-row]")
      .filter({ hasText: "carol@example.test" });
    await carolRow
      .getByRole("button", { name: "More actions for carol" })
      .click();
    await carolRow
      .getByRole("menuitem", { name: /Remove from project/ })
      .click();
    await expect(carolRow.locator("[data-mem-confirm]")).toContainText(
      "Remove carol from this project? They lose access at once. Their work in the project stays.",
    );
    await carolRow.locator("[data-mem-confirm-ok]").click();
    await expect(carolRow).toHaveCount(0);
    for (const path of [transcriptPath, evidencePath, transcriptUrl, csvPath]) {
      expect((await api(viewerContext, path)).status()).toBe(403);
    }
    expect(
      (
        await api(
          viewerContext,
          `/cloud-api/api/projects/${projectId}/my-membership`,
        )
      ).status(),
    ).toBe(403);

    // Promote the Editor to Producer before transferring ownership with explicit
    // confirmation. The former owner remains a Producer and retains management
    // access.
    const bobTransferRow = owner
      .locator("[data-mem-row]")
      .filter({ hasText: "bob@example.test" });
    await bobTransferRow
      .getByRole("combobox", { name: "Role for bob" })
      .selectOption("P");
    await bobTransferRow.locator("[data-mem-confirm-ok]").click();
    await expect(bobTransferRow.getByLabel("Role for bob")).toHaveValue("P");
    // With another Producer, handing ownership on is bright and works.
    await expect(membersPanel.locator("[data-own-go]")).toBeEnabled();
    await expect(membersPanel.locator("[data-own-go]")).toHaveCSS(
      "color",
      "rgb(231, 228, 221)",
    );
    await membersPanel.locator("[data-own-go]").click();
    await expect(membersPanel.locator("[data-own-ok]")).toBeVisible();
    await membersPanel.locator("[data-own-ok]").click();
    await expect(bobTransferRow.locator("[data-mem-right]")).toContainText(
      "Owner",
    );
    const transferred = await json<Member[]>(
      await api(editorContext, `/cloud-api/api/projects/${projectId}/members`),
    );
    expect(
      transferred.find((member) => member.userId === bobMember.userId)?.role,
    ).toBe("owner");
    // The former owner is now a non-owning Producer: roster contact details remain available.
    const formerOwnerRoster = await api(
      ownerContext,
      `/cloud-api/api/projects/${projectId}/members`,
    );
    expect(formerOwnerRoster.status()).toBe(200);
    for (const member of await json<Array<Record<string, unknown>>>(
      formerOwnerRoster,
    )) {
      expect(member.verifiedEmail).toEqual(expect.any(String));
    }
  } finally {
    await ownerContext.close();
    await editorContext.close();
    await viewerContext.close();
  }
});

test("RS285 second Producer manages independent sessions with Owner signed out", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all(
    role285Codes.map(() => browser.newContext({ ignoreHTTPSErrors: true })),
  );
  const [owner, producer, editor, researcher, viewer, outsider] = contexts as [
    BrowserContext,
    BrowserContext,
    BrowserContext,
    BrowserContext,
    BrowserContext,
    BrowserContext,
  ];
  try {
    const pages = [];
    for (const [index, code] of role285Codes.entries()) {
      pages.push(await signIn(contexts[index]!, code));
    }
    const project = await json<{
      id: string;
      kind: string;
      visibility: string;
    }>(
      await api(owner, "/cloud-api/api/projects", "POST", {
        name: "RS285 separate sessions " + crypto.randomUUID(),
        kind: "personal",
      }),
    );
    expect(project).toMatchObject({ kind: "personal", visibility: "private" });
    const base = "/cloud-api/api/projects/" + project.id;
    const roster = (context: BrowserContext) =>
      api(context, base + "/members").then(json<Member[]>);
    const summary = async (context: BrowserContext) => {
      const projects = await json<
        Array<{ id: string; kind: string; visibility: string; version: number }>
      >(await api(context, "/cloud-api/api/projects"));
      const found = projects.find((row) => row.id === project.id);
      expect(found).toBeDefined();
      return found!;
    };
    const invite = async (
      actor: BrowserContext,
      target: BrowserContext,
      role: Exclude<Member["role"], "owner">,
      address: { email: string } | { handle: string },
    ) => {
      const pending = await json<{
        id: string;
        version: number;
        state: string;
        role: string;
      }>(
        await api(
          actor,
          base + ("email" in address ? "/members/by-email" : "/invitations"),
          "POST",
          {
            ...address,
            role,
            idempotencyKey: crypto.randomUUID(),
          },
        ),
      );
      expect(pending).toMatchObject({ state: "pending", role });
      expect((await api(target, base + "/items")).status()).toBe(403);
      const inbox = await json<Array<{ id: string; state: string }>>(
        await api(target, "/cloud-api/api/project-invitations"),
      );
      expect(inbox).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: pending.id, state: "pending" }),
        ]),
      );
      expect(
        (
          await api(
            target,
            "/cloud-api/api/project-invitations/" + pending.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: pending.version,
              idempotencyKey: crypto.randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
      expect(
        await json<{ membership: Member }>(
          await api(target, base + "/my-membership"),
        ),
      ).toMatchObject({ membership: { role } });
    };
    await invite(owner, producer, "administrator", {
      email: "role285producer@example.test",
    });
    expect(await summary(owner)).toMatchObject({
      kind: "shared",
      visibility: "invitation_only",
    });
    await signOut(pages[0]!);
    await expect(
      pages[0]!.getByRole("button", { name: "Sign in" }),
    ).toBeVisible();
    expect((await owner.request.get(base + "/members")).status()).toBe(401);

    await invite(producer, editor, "editor", {
      email: "role285editor@example.test",
    });
    const profile = await json<{ handle: string }>(
      await api(researcher, "/cloud-api/api/session/profile"),
    );
    await invite(producer, researcher, "researcher", {
      handle: profile.handle,
    });
    await invite(producer, viewer, "viewer", {
      email: "role285viewer@example.test",
    });

    const settings = base + "/settings/source-captions";
    const initialSetting = await json<{ preferred: boolean; version: number }>(
      await api(producer, settings),
    );
    const setting = {
      preferred: !initialSetting.preferred,
      expectedVersion: initialSetting.version,
      idempotencyKey: crypto.randomUUID(),
    };
    for (const member of [editor, researcher, viewer]) {
      expect(await json(await api(member, settings))).toEqual(initialSetting);
      expect((await api(member, settings, "PATCH", setting)).status()).toBe(
        403,
      );
      expect(
        (await roster(member)).every((row) => !("verifiedEmail" in row)),
      ).toBe(true);
    }
    expect(await json(await api(producer, settings))).toEqual(initialSetting);
    expect((await api(producer, settings, "PATCH", setting)).status()).toBe(
      200,
    );
    expect(await json(await api(viewer, settings))).toMatchObject({
      preferred: setting.preferred,
      version: initialSetting.version + 1,
    });

    const source = await json<{ id: string }>(
      await api(producer, base + "/sources", "POST", { kind: "offline" }),
    );
    for (const writer of [editor, researcher]) {
      const item = await json<{ id: string; version: number }>(
        await api(writer, base + "/items", "POST", {
          sourceId: source.id,
          kind: "quote",
          content: { text: "Synthetic quote" },
        }),
      );
      const path = base + "/items/" + item.id;
      const patch = {
        expectedVersion: item.version,
        notes: "Updated by writer",
      };
      expect((await api(viewer, path, "PATCH", patch)).status()).toBe(403);
      expect((await api(writer, path, "PATCH", patch)).status()).toBe(200);
      expect(
        (await api(viewer, path + "/hidden", "PUT", { hidden: true })).status(),
      ).toBe(403);
      expect(
        (await api(writer, path + "/hidden", "PUT", { hidden: true })).status(),
      ).toBe(200);
      expect(await json(await api(viewer, path))).toMatchObject({
        notes: patch.notes,
        hidden: true,
      });
    }
    expect(
      (
        await api(viewer, base + "/items", "POST", {
          sourceId: source.id,
          kind: "quote",
          content: { text: "Forbidden" },
        })
      ).status(),
    ).toBe(403);

    const members = await roster(producer);
    const byRole = (role: Member["role"]) =>
      members.find((row) => row.role === role)!;
    const editorMember = byRole("editor");
    const ownerMember = byRole("owner");
    expect(
      (
        await api(producer, base + "/members/" + ownerMember.userId, "DELETE", {
          expectedVersion: ownerMember.version,
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await api(producer, base + "/members/" + ownerMember.userId, "PATCH", {
          expectedVersion: ownerMember.version,
          role: "viewer",
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await api(
          producer,
          base + "/members/" + editorMember.userId,
          "DELETE",
          { expectedVersion: editorMember.version },
        )
      ).status(),
    ).toBe(204);
    expect((await api(editor, base + "/items")).status()).toBe(403);

    const changeVisibility = async (
      actor: BrowserContext,
      visibility: "open_to_join" | "invitation_only",
      confirmed = false,
    ) =>
      api(actor, base + "/governance", "PATCH", {
        idempotencyKey: crypto.randomUUID(),
        expectedVersion: (await summary(actor)).version,
        action: {
          type: "set_visibility",
          visibility,
          ...(confirmed ? { confirmOpenToJoin: true } : {}),
        },
      });
    expect(
      (await changeVisibility(producer, "open_to_join", true)).status(),
    ).toBe(403);
    await signIn(owner, role285Codes[0]);
    expect((await changeVisibility(owner, "open_to_join")).status()).toBe(400);
    expect((await changeVisibility(owner, "open_to_join", true)).status()).toBe(
      200,
    );
    expect(
      (
        await api(outsider, base + "/join", "POST", {
          idempotencyKey: crypto.randomUUID(),
        })
      ).status(),
    ).toBe(200);
    expect(
      await json(await api(outsider, base + "/my-membership")),
    ).toMatchObject({ membership: { role: "researcher" } });
    expect((await changeVisibility(producer, "invitation_only")).status()).toBe(
      200,
    );

    const current = await roster(owner);
    const transfer = (target: Member) =>
      api(owner, base + "/members/transfer", "POST", {
        targetUserId: target.userId,
        expectedOwnerVersion: current.find((row) => row.role === "owner")!
          .version,
        expectedTargetVersion: target.version,
      });
    expect(
      (await transfer(current.find((row) => row.role === "viewer")!)).status(),
    ).toBe(403);
    expect(
      (
        await transfer(current.find((row) => row.role === "administrator")!)
      ).status(),
    ).toBe(204);
    const after = await roster(owner);
    expect(after.filter((row) => row.role === "owner")).toHaveLength(1);
    expect(after.find((row) => row.userId === ownerMember.userId)?.role).toBe(
      "administrator",
    );
    const newOwner = after.find((row) => row.role === "owner")!;
    expect(
      (
        await api(owner, base + "/members/" + newOwner.userId, "DELETE", {
          expectedVersion: newOwner.version,
        })
      ).status(),
    ).toBe(403);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

for (const fixture of [
  {
    width: 1280,
    height: 800,
    owner: "rs307wideowner",
    producer: "rs307wideproducer",
    guest: "rs307wideguest",
  },
  {
    width: 1024,
    height: 768,
    owner: "rs307compactowner",
    producer: "rs307compactproducer",
    guest: "rs307compactguest",
  },
] as const) {
  test(`Research #307 real membership refusals and draft admission at ${fixture.width}x${fixture.height}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const contexts = await Promise.all(
      Array.from({ length: 4 }, () =>
        browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: fixture.width, height: fixture.height },
        }),
      ),
    );
    const [creator, owner, producer, guest] = contexts as [
      BrowserContext,
      BrowserContext,
      BrowserContext,
      BrowserContext,
    ];
    try {
      const creatorPage = await completeLogin(creator, "alice");
      if (!(await session(creator)).registered) {
        await creatorPage.getByLabel("Your name").fill("alice");
        await creatorPage.getByRole("button", { name: "Continue" }).click();
        await expect
          .poll(async () => (await session(creator)).registered)
          .toBe(true);
      }
      const creatorName = (await session(creator)).user!.displayName;
      const creatorProject = await json<{ id: string }>(
        await api(creator, "/cloud-api/api/projects", "POST", {
          name: "RS307 creator " + randomUUID(),
          kind: "personal",
        }),
      );
      await creatorPage.reload();
      await openProjectInUi(creatorPage, creatorProject.id);
      const creatorPanel = await openMembers(creatorPage);
      await creatorPanel
        .getByLabel("Email address to invite")
        .fill("missing307@example.test");
      await creatorPanel
        .getByRole("button", { name: "Invite", exact: true })
        .click();
      await expect(creatorPanel.locator("#inv-err")).toHaveText(
        "There’s no VERA account for missing307@example.test, so no invitation was sent. Create the account in Amazon Cognito, then invite again.",
      );
      expect(
        await json(
          await api(
            creator,
            "/cloud-api/api/projects/" + creatorProject.id + "/invitations",
          ),
        ),
      ).toEqual([]);

      const ownerPage = await signIn(owner, fixture.owner);
      const producerPage = await signIn(producer, fixture.producer);
      const guestPage = await completeLogin(guest, fixture.guest);
      const guestName = `Guest ${fixture.width}`;
      expect(
        (
          await api(guest, "/cloud-api/api/session/register", "POST", {
            displayName: "   ",
          })
        ).status(),
      ).toBe(400);
      expect((await session(guest)).registered).toBe(false);
      await guestPage.getByLabel("Your name").fill("  " + guestName + "  ");
      await guestPage.getByRole("button", { name: "Continue" }).click();
      await expect(signedInAs(guestPage, guestName)).toBeVisible();
      const guestId = (await session(guest)).user!.id;
      expect((await session(guest)).user!.displayName).toBe(guestName);
      const project = await json<{ id: string; name: string }>(
        await api(owner, "/cloud-api/api/projects", "POST", {
          name: "RS307 " + randomUUID(),
          kind: "personal",
        }),
      );
      const base = "/cloud-api/api/projects/" + project.id;
      const summary = async () =>
        (
          await json<
            Array<{
              id: string;
              kind: string;
              visibility: string;
              version: number;
            }>
          >(await api(owner, "/cloud-api/api/projects"))
        ).find((row) => row.id === project.id)!;
      const membership = async () =>
        (
          await json<{ membership: Member & { admissionEpoch: number } }>(
            await api(guest, base + "/my-membership"),
          )
        ).membership;
      const invite = async (
        actor: BrowserContext,
        target: BrowserContext,
        email: string,
        role: "administrator" | "editor",
      ) => {
        const pending = await json<{ id: string; version: number }>(
          await api(actor, base + "/members/by-email", "POST", {
            email,
            role,
            idempotencyKey: randomUUID(),
          }),
        );
        expect(
          (
            await api(
              target,
              "/cloud-api/api/project-invitations/" + pending.id,
              "PATCH",
              {
                decision: "accept",
                expectedVersion: pending.version,
                idempotencyKey: randomUUID(),
              },
            )
          ).status(),
        ).toBe(200);
      };
      // Owner is a Producer, but isn't the configured account creator.
      await ownerPage.reload();
      await openProjectInUi(ownerPage, project.id);
      let ownerPanel = await openMembers(ownerPage);
      await ownerPanel
        .getByLabel("Email address to invite")
        .fill("missing307@example.test");
      await ownerPanel
        .getByRole("button", { name: "Invite", exact: true })
        .click();
      await expect(ownerPanel.locator("#inv-err")).toHaveText(
        `There’s no VERA account for missing307@example.test, so no invitation was sent. Only ${creatorName} can create VERA accounts. Ask ${creatorName}, then invite again.`,
      );
      expect(await summary()).toMatchObject({
        kind: "personal",
        visibility: "private",
        version: 1,
      });
      expect(await json(await api(owner, base + "/invitations"))).toEqual([]);
      await invite(
        owner,
        producer,
        fixture.producer + "@example.test",
        "administrator",
      );
      expect(
        (
          await api(owner, base + "/governance", "PATCH", {
            expectedVersion: (await summary()).version,
            idempotencyKey: randomUUID(),
            action: {
              type: "set_visibility",
              visibility: "open_to_join",
              confirmOpenToJoin: true,
            },
          })
        ).status(),
      ).toBe(200);
      const joinKey = "vera-open-join:" + project.id;
      expect(
        (
          await api(guest, base + "/join", "POST", { idempotencyKey: joinKey })
        ).status(),
      ).toBe(200);
      const first = await membership();
      expect(first).toMatchObject({ role: "researcher", admissionEpoch: 1 });
      // Both actual browser controls hold the same starting membership version.
      await ownerPage.reload();
      await producerPage.reload();
      await openProjectInUi(ownerPage, project.id);
      await openProjectInUi(producerPage, project.id);
      ownerPanel = await openMembers(ownerPage);
      const producerPanel = await openMembers(producerPage);
      const ownerRole = ownerPanel.getByRole("combobox", {
        name: "Role for " + guestName,
        exact: true,
      });
      const producerRole = producerPanel.getByRole("combobox", {
        name: "Role for " + guestName,
        exact: true,
      });
      await expect(ownerRole).toHaveValue("R");
      await expect(producerRole).toHaveValue("R");
      const memberPath = base + "/members/" + guestId;
      const responseFor = (page: Page) =>
        page.waitForResponse(
          (res) =>
            res.request().method() === "PATCH" &&
            new URL(res.url()).pathname === memberPath,
        );
      const [changed] = await Promise.all([
        responseFor(ownerPage),
        ownerRole.selectOption("E"),
      ]);
      expect(changed.status()).toBe(204);
      await expect(ownerRole).toHaveValue("E");
      const changedMembership = await membership();
      expect(changedMembership).toMatchObject({
        role: "editor",
        admissionEpoch: first.admissionEpoch,
      });
      expect(changedMembership.version).toBeGreaterThan(first.version);
      const [stale] = await Promise.all([
        responseFor(producerPage),
        producerRole.selectOption("V"),
      ]);
      expect(stale.status()).toBe(409);
      expect(stale.request().postDataJSON()).toMatchObject({
        expectedVersion: first.version,
        role: "viewer",
      });
      expect(await stale.json()).toMatchObject({
        error: {
          code: "stale_change",
          current: {
            projectId: project.id,
            userId: guestId,
            role: "editor",
            version: changedMembership.version,
          },
        },
      });
      await expect(producerPanel.locator("[data-mem-conflict]")).toContainText(
        `${guestName} is now an Editor.`,
      );
      await expect(producerRole).toHaveValue("E");
      expect(await membership()).toMatchObject({
        role: "editor",
        version: changedMembership.version,
        admissionEpoch: first.admissionEpoch,
      });

      // A failed own-admission refresh must quarantine live transcript work,
      // not clear it. A subsequent verified read of the same epoch releases it.
      // The modal panel covers the gear, so its own Close button closes it.
      await ownerPanel.locator("[data-set-close]").click();
      const { sourceId: reviewSourceId } = await json<{ sourceId: string }>(
        await api(
          owner,
          `/__fixture/projects/${project.id}/transcript`,
          "POST",
        ),
      );
      await openCaptureSource(ownerPage, project.id, reviewSourceId);
      const ownerTools = await selectCaptureRange(ownerPage);
      const ownerContextInput = ownerPage.getByLabel("Context (optional)");
      const ownerTopics = ownerPage.getByLabel("Topics", { exact: true });
      await ownerContextInput.fill("Same admission private note");
      await ownerTopics.fill("same-admission-tag");
      const ownerWrites: string[] = [];
      ownerPage.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname === base + "/items"
        )
          ownerWrites.push(request.url());
      });
      const ownPath = base + "/my-membership";
      await ownerPage.route(
        "**" + ownPath,
        (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "unavailable", message: "Temporary read failure" },
            }),
          }),
        { times: 1 },
      );
      const failedRead = ownerPage.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === ownPath &&
          response.status() === 503,
      );
      const excerpt = ownerTools.getByLabel("Selected text");
      const inTime = ownerTools.getByRole("textbox", { name: /^In time/ });
      const outTime = ownerTools.getByRole("textbox", { name: /^Out time/ });
      const selectedBounds = {
        text: await excerpt.textContent(),
        in: await inTime.inputValue(),
        out: await outTime.inputValue(),
      };
      await ownerPage
        .getByLabel("Target project")
        .selectOption("__refresh_projects__");
      await failedRead;
      const unavailable = ownerPage
        .getByRole("alert")
        .filter({ hasText: "Unable to check project access." });
      await expect(unavailable).toBeVisible();
      await expect(ownerPage.getByTestId("youtube-source-view")).toHaveCount(0);
      await expect(ownerTools).toHaveCount(0);
      await expect(ownerContextInput).toHaveCount(0);
      await expect(ownerTopics).toHaveCount(0);
      expect(ownerWrites).toEqual([]);
      await unavailable
        .getByRole("button", { name: "Retry", exact: true })
        .click();
      await expect(unavailable).toHaveCount(0);
      await expect(ownerTools).toBeVisible();
      await expect(ownerContextInput).toHaveValue(
        "Same admission private note",
      );
      await expect(ownerTopics).toHaveValue("same-admission-tag");
      await expect(excerpt).toHaveText(selectedBounds.text!);
      await expect(inTime).toHaveValue(selectedBounds.in);
      await expect(outTime).toHaveValue(selectedBounds.out);
      expect(ownerWrites).toEqual([]);

      await guestPage.reload();
      await openProjectInUi(guestPage, project.id);
      const openBulk = async () => {
        await guestPage
          .getByRole("button", { name: "+ Add source", exact: true })
          .click();
        await guestPage
          .getByRole("dialog", { name: "Add a source", exact: true })
          .getByRole("button", { name: "Bulk add", exact: true })
          .click();
        return guestPage.getByRole("dialog", {
          name: "Add a source — Bulk add",
          exact: true,
        });
      };
      let bulk = await openBulk();
      await bulk
        .getByLabel("YouTube URLs or video IDs, one per line")
        .fill("abcdefghijk\nlmnopqrstuv");
      const removeAndReinvite = async (guestSession = guest) => {
        const memberFor = async () =>
          (
            await json<{ membership: Member & { admissionEpoch: number } }>(
              await api(guestSession, base + "/my-membership"),
            )
          ).membership;
        const before = await memberFor();
        expect(
          (
            await api(owner, memberPath, "DELETE", {
              expectedVersion: before.version,
            })
          ).status(),
        ).toBe(204);
        expect(
          (await api(guestSession, base + "/my-membership")).status(),
        ).toBe(403);
        const discovered = await json<Array<{ id: string }>>(
          await api(guestSession, "/cloud-api/api/projects/discover"),
        );
        expect(discovered.some((row) => row.id === project.id)).toBe(false);
        for (const key of [joinKey, randomUUID()]) {
          expect(
            (
              await api(guestSession, base + "/join", "POST", {
                idempotencyKey: key,
              })
            ).status(),
          ).toBe(404);
        }
        await invite(
          producer,
          guestSession,
          fixture.guest + "@example.test",
          "editor",
        );
        const after = await memberFor();
        expect(after.admissionEpoch).toBeGreaterThan(before.admissionEpoch);
        expect(after.version).toBeGreaterThan(before.version);
        expect(
          (
            await api(guestSession, base + "/join", "POST", {
              idempotencyKey: joinKey,
            })
          ).status(),
        ).toBe(409);
      };
      // The tab never observes absence; a same-account cookie renewal alone
      // cannot restore private work from a retired admission.
      await removeAndReinvite();
      const renewed = await signIn(guest, fixture.guest, guestName);
      await renewed.close();
      await guestPage.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(guestPage.getByLabel("Target project")).toHaveValue(
        project.id,
      );
      await expect(bulk).toHaveCount(0);
      bulk = await openBulk();
      await expect(
        bulk.getByLabel("YouTube URLs or video IDs, one per line"),
      ).toHaveValue("");
      // Expire the real Capture Frame draft, then regrant the same account
      // the same source and publication before this tab observes membership.
      await openCaptureSource(guestPage, project.id, reviewSourceId);
      const guestTools = await selectCaptureRange(guestPage);
      const guestContextInput = guestPage.getByLabel("Context (optional)");
      const guestTopics = guestPage.getByLabel("Topics", { exact: true });
      await guestContextInput.fill("Retired admission private note");
      await guestTopics.fill("retired-private-tag");
      const guestWrites: string[] = [];
      guestPage.on("request", (request) => {
        if (
          request.method() === "POST" &&
          new URL(request.url()).pathname === base + "/items"
        )
          guestWrites.push(request.url());
      });
      const retired = await expireOpenProject(guest, guestPage);
      await expect(retired.notice.getByRole("listitem")).toContainText([
        "Clip draft",
      ]);
      await expect(guestTools).toHaveCount(0);
      await expect(guestContextInput).toHaveCount(0);
      // Regrant using a separate synthetic login so this tab remains expired.
      const separateGuest = await browser.newContext({
        ignoreHTTPSErrors: true,
      });
      try {
        await signIn(separateGuest, fixture.guest, guestName);
        await removeAndReinvite(separateGuest);
      } finally {
        await separateGuest.close();
      }
      const freshTab = await signIn(guest, fixture.guest, guestName);
      await freshTab.close();
      await guestPage.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(signedInAs(guestPage, guestName)).toBeVisible();
      // Observe the original tab before any navigation can discard a leak.
      await expect(guestPage.getByTestId("youtube-source-view")).toHaveCount(0);
      await expect(guestContextInput).toHaveCount(0);
      await expect(guestTopics).toHaveCount(0);
      await openCaptureSource(guestPage, project.id, reviewSourceId, false);
      await expect(guestTools).toHaveCount(0);
      await selectCaptureRange(guestPage);
      await expect(guestContextInput).toHaveValue("");
      await expect(guestTopics).toHaveValue("");
      expect(guestWrites).toEqual([]);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });
}

test("hosted translated publication logging through Capture Frame uses native, English and preferred evidence and refuses stale or incomplete evidence", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Multilingual Capture Frame",
      }),
    );
    const root = `/cloud-api/api/projects/${project.id}`;
    const preference = async (preferredLanguage: string) => {
      expect(
        (
          await api(context, "/cloud-api/api/session/profile", "PATCH", {
            preferredLanguage,
          })
        ).ok(),
      ).toBe(true);
    };
    const publish = (
      mode: "translated" | "preferred" | "missing-native",
      version = 1,
    ) =>
      api(context, `/__fixture/projects/${project.id}/transcript`, "POST", {
        mode,
        version,
      }).then(
        json<{
          sourceId: string;
          transcriptVersionId: string;
          preferredTranslationVersionId?: string;
        }>,
      );
    await page.route("https://www.youtube.com/**", (route) => route.abort());
    const posts: CreateTranscriptClipItemRequest[] = [];
    const legacyPosts: string[] = [];
    const clips = () => api(context, root + "/clips").then(json<unknown[]>);
    const exports: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const path = new URL(request.url()).pathname;
      if (path === root + "/clips/hosted") legacyPosts.push(path);
      if (path === root + "/items")
        posts.push(
          CreateTranscriptClipItemRequestSchema.parse(request.postDataJSON()),
        );
      if (path.startsWith(root + "/clips/") && path.endsWith("/exports"))
        exports.push(path);
    });
    const text = page
      .getByRole("region", { name: "Transcript" })
      .getByRole("document", { name: /^Transcript\./ });
    const tools = page.locator('[data-f="tools"]');
    const log = tools.getByRole("button", { name: /Log clip/ });
    const open = async (sourceId: string, expected: string) => {
      await page.reload();
      await openProjectInUi(page, project.id);
      await page
        .getByRole("navigation", { name: "Research" })
        .locator('[data-restab="sources"], button:text-is("Sources")')
        .click();
      await page.locator(`[data-srow="${sourceId}"] [data-f="stitle"]`).click();
      await expect(text).toContainText(expected);
    };
    const select = async () => {
      for (let i = 0; i < 16; i++) await text.press("ArrowLeft");
      for (let i = 0; i < 16; i++) await text.press("Shift+ArrowRight");
      await expect(tools).toBeVisible();
      await expect(
        tools.getByRole("textbox", { name: /^Out time/ }),
      ).toHaveValue("0:04.0");
    };
    const save = async (status: number) => {
      const pending = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === root + "/items",
      );
      await log.click();
      const response = await pending;
      expect(response.status()).toBe(status);
      if (status === 201) {
        const receipt = await response.json();
        expect(receipt).toMatchObject({
          kind: "clip",
          sourceId: posts.at(-1)?.sourceId,
        });
        await expect(
          page.getByText(
            "Logged to Multilingual Capture Frame. No export was requested.",
            { exact: true },
          ),
        ).toBeVisible();
        await expect(tools).toHaveCount(0);
      }
    };
    await preference("en");
    const first = await publish("translated");
    await open(first.sourceId, "This is a Romanian example.");
    await select();
    await save(201);
    expect(posts[0]).toMatchObject({
      sourceId: first.sourceId,
      publication: { transcriptVersionId: first.transcriptVersionId },
      clip: {
        video: { sourceLanguage: "ro" },
        languageEvidence: {
          native: {
            language: "ro",
            text: "Acesta este un exemplu românesc. Selecția rămâne legată de timp.",
          },
          english: {
            language: "en",
            text: "This is a Romanian example. The selection stays linked by time.",
          },
        },
      },
    });
    expect(posts[0]?.clip.languageEvidence).not.toHaveProperty("preferred");
    expect(await clips()).toHaveLength(1);
    await preference("es-MX");
    await open(first.sourceId, "This is a Romanian example.");
    await select();
    await expect(log).toBeDisabled();
    await expect(
      page.getByText(
        "Logging requires verified native and required preferred-language tracks.",
        { exact: true },
      ),
    ).toBeVisible();
    expect(posts).toHaveLength(1);
    const second = await publish("preferred", 2);
    await open(second.sourceId, "Este es un ejemplo rumano.");
    await select();
    await save(201);
    expect(posts[1]).toMatchObject({
      publication: {
        transcriptVersionId: second.transcriptVersionId,
        preferredTranslationVersionId: second.preferredTranslationVersionId,
      },
      clip: {
        languageEvidence: {
          native: {
            language: "ro",
            text: "Acesta este un exemplu românesc. Selecția rămâne legată de timp.",
          },
          english: {
            language: "en",
            text: "This is a Romanian example. The selection stays linked by time.",
          },
          preferred: {
            language: "es",
            text: "Este es un ejemplo rumano. La selección permanece vinculada por tiempo.",
          },
        },
      },
    });
    expect(await clips()).toHaveLength(2);
    await preference("ro-RO");
    await open(second.sourceId, "Acesta este un exemplu românesc.");
    await select();
    const third = await publish("translated", 3);
    await save(409);
    await expect(tools).toHaveCount(0);
    expect(await clips()).toHaveLength(2);
    // Reload happens through the same scoped source read, not the old loader.
    await expect(text).toContainText("Acesta este un exemplu românesc.");
    await select();
    await save(201);
    expect(posts[3]).toMatchObject({
      publication: { transcriptVersionId: third.transcriptVersionId },
      clip: {
        selection: { transcriptVersion: 3 },
        languageEvidence: {
          native: { language: "ro" },
          english: { language: "en" },
        },
      },
    });
    expect(posts[3]?.clip.languageEvidence).not.toHaveProperty("preferred");
    expect(await clips()).toHaveLength(3);
    await preference("en");
    const missing = await publish("missing-native");
    await open(missing.sourceId, "This is a Romanian example.");
    await select();
    await expect(log).toBeDisabled();
    await expect(
      page.getByText(
        "Logging requires verified native and required preferred-language tracks.",
        { exact: true },
      ),
    ).toBeVisible();
    expect(posts).toHaveLength(4);

    // A Romanian source without a published English track cannot supply
    // transcript evidence. Manual context-only capture remains a separate command.
    const unavailable = await api(
      context,
      `/__fixture/projects/${project.id}/transcript`,
      "POST",
      { mode: "missing-english" },
    ).then(json<{ sourceId: string }>);
    await page.reload();
    await openProjectInUi(page, project.id);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="sources"], button:text-is("Sources")')
      .click();
    await page
      .locator(`[data-srow="${unavailable.sourceId}"] [data-f="stitle"]`)
      .click();
    const column = page.getByRole("region", { name: "Transcript" });
    await expect(column).toContainText(
      "This project has no published English transcript for this video yet.",
    );
    await expect(text).toHaveCount(0);
    const rail = page.getByRole("complementary", { name: "Player" });
    await rail.getByRole("button", { name: "Mark In at playhead" }).click();
    const out = rail.getByRole("textbox", { name: /^Out time/ });
    await out.fill("0:05.0");
    await out.press("Enter");
    await expect(out).toHaveValue("0:05.0");
    await rail.getByLabel("Speech status").selectOption("speech");
    const missingDescription = rail.getByText(
      "Attach transcript evidence or describe the speech in this range.",
      { exact: true },
    );
    await expect(missingDescription).toBeVisible();
    await expect(log).toBeDisabled();
    await rail.getByLabel("Attach verified overlapping transcript").check();
    await expect(log).toBeDisabled();
    await expect(
      rail.getByText(
        "Verified native and required preferred-language transcript evidence is unavailable.",
        { exact: true },
      ),
    ).toBeVisible();
    // The mounted preview must invalidate on attachment changes, not just on
    // a different source/range or a new player report.
    await rail.getByLabel("Attach verified overlapping transcript").uncheck();
    await expect(missingDescription).toBeVisible();
    await expect(log).toBeDisabled();
    await rail.getByRole("button", { name: "Clear" }).click();
    expect(posts).toHaveLength(4);
    expect(legacyPosts).toEqual([]);
    expect(exports).toEqual([]);
    await page.reload();
    expect(await clips()).toHaveLength(3);
  } finally {
    await api(context, "/cloud-api/api/session/profile", "PATCH", {
      preferredLanguage: "en",
    }).catch(() => undefined);
    await context.close();
  }
});

// The ordinary auth walkthrough can use PGlite. This acceptance group cannot.
// All member writes below go through the production HTTPS API (no mocked routes).
type Actor = {
  name: FakeCode;
  context: BrowserContext;
  page: Page;
  id: string;
};
type SharedSource = {
  id: string;
  version: number;
  kind: string;
  bibliography: { title?: { value: string } };
  hidden?: boolean;
};
type SharedItem = {
  id: string;
  version: number;
  kind: string;
  sourceId: string;
  notes: string;
  topics: string[];
  content: Record<string, unknown>;
  createdBy: string;
};
type SharedComment = { id: string; authorName: string; body: string };
type Reply = { status: number; body: unknown };
const confirmed274 = (value: string) => ({ value, state: "confirmed" });
const sourceRecord = (r: SharedSource): LedgerRecord => ({
  kind: "source",
  id: r.id,
  version: r.version,
  value: JSON.stringify([
    r.kind,
    r.bibliography.title?.value ?? "",
    r.hidden ?? false,
  ]),
});
const itemRecord = (r: SharedItem): LedgerRecord => ({
  kind: "item",
  id: r.id,
  version: r.version,
  value: JSON.stringify([r.kind, r.sourceId, r.notes, r.content, r.createdBy]),
  topics: r.topics,
});
const commentRecord = (r: SharedComment): LedgerRecord => ({
  kind: "comment",
  id: r.id,
  version: 1,
  value: JSON.stringify([r.authorName, r.body]),
});
async function browserWrite(
  actor: Actor,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<Reply> {
  const csrf = (await session(actor.context)).csrfToken;
  return actor.page.evaluate(
    async ({ path, method, body, csrf }) => {
      const response = await fetch(path, {
        method,
        headers: { "content-type": "application/json", "x-vera-csrf": csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
      const raw = await response.text();
      return { status: response.status, body: raw ? JSON.parse(raw) : null };
    },
    { path, method, body, csrf },
  );
}
function accepted<T>(reply: Reply, status: number): T {
  expect(reply.status, JSON.stringify(reply.body)).toBe(status);
  return reply.body as T;
}
// The API allows each account 10 member invitations per 10 minutes. Pass
// explicit owner-first fixture identities when a group needs its own quota.
async function sharedProject(
  browser: Browser,
  names: readonly FakeCode[] = ["alice", "bob"],
) {
  const actors: Actor[] = [];
  try {
    // Open the independent login contexts sequentially; only the logging writes race.
    for (const name of names) {
      const context = await browser.newContext({
        baseURL: "https://127.0.0.1:43177",
        ignoreHTTPSErrors: true,
      });
      const page = await signIn(context, name);
      actors.push({
        name,
        context,
        page,
        id: (await session(context)).user!.id,
      });
    }
    const name = "Concurrency " + randomUUID();
    const project = accepted<{ id: string }>(
      await browserWrite(actors[0]!, "/cloud-api/api/projects", "POST", {
        name,
      }),
      201,
    );
    const root = "/cloud-api/api/projects/" + project.id;
    for (const actor of actors.slice(1)) {
      const invitation = accepted<{ id: string; version: number }>(
        await browserWrite(actors[0]!, root + "/members/by-email", "POST", {
          email: actor.name + "@example.test",
          role: "editor",
          idempotencyKey: randomUUID(),
        }),
        201,
      );
      accepted(
        await browserWrite(
          actor,
          "/cloud-api/api/project-invitations/" + invitation.id,
          "PATCH",
          {
            decision: "accept",
            expectedVersion: invitation.version,
            idempotencyKey: randomUUID(),
          },
        ),
        200,
      );
    }
    for (const actor of actors) {
      await actor.page.reload();
      await openProjectInUi(actor.page, project.id);
    }
    return {
      actors,
      root,
      id: project.id,
      name,
      close: () => Promise.all(actors.map((a) => a.context.close())),
    };
  } catch (error) {
    await Promise.all(actors.map((a) => a.context.close()));
    throw error;
  }
}
async function createSource274(
  actor: Actor,
  root: string,
  kind: string,
  title: string,
  key = randomUUID(),
) {
  return accepted<SharedSource>(
    await browserWrite(actor, root + "/sources", "POST", {
      kind,
      idempotencyKey: key,
      bibliography: { title: confirmed274(title) },
    }),
    201,
  );
}
/** Shared exact-byte fixture for publication and checksum-verified relinking. */
function audio274Bytes() {
  const durationMs = 1000;
  const size = durationMs * 16;
  const bytes = Buffer.alloc(44 + size);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(size, 40);
  bytes.writeInt16LE(100, 44);
  return bytes;
}
/** Publish a bounded synthetic PCM preview via the real file import route. */
async function createAudio274(actor: Actor, root: string, title: string) {
  const durationMs = 1000;
  const bytes = audio274Bytes();
  const input = {
    title,
    role: "ambience",
    idempotencyKey: randomUUID(),
    durationMs,
    peaks: Array(256).fill(0.01),
    originalSha256: createHash("sha256").update(bytes).digest("hex"),
    previewBase64: bytes.toString("base64"),
  };
  const result = accepted<SharedSource>(
    await browserWrite(actor, root + "/audio/from-file", "POST", input),
    201,
  );
  expect(
    accepted<SharedSource>(
      await browserWrite(actor, root + "/audio/from-file", "POST", input),
      201,
    ),
  ).toEqual(result);
  expect(
    (
      await browserWrite(actor, root + "/audio/from-file", "POST", {
        ...input,
        title: "changed",
      })
    ).status,
  ).toBe(409);
  return result;
}
async function publishStill274(
  actor: Actor,
  root: string,
  title: string,
  key: string,
) {
  const csrf = (await session(actor.context)).csrfToken;
  return actor.page.evaluate(
    async ({ path, title, key, csrf }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 8;
      canvas.height = 8;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#aabbcc";
      context.fillRect(0, 0, 8, 8);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (blob) =>
            blob ? resolve(blob) : reject(Error("PNG fixture failed")),
          "image/png",
        ),
      );
      const form = new FormData();
      form.append(
        "metadata",
        JSON.stringify({
          title,
          idempotencyKey: key,
          topics: ["shared", title],
        }),
      );
      form.append("image", blob, "synthetic.png");
      const response = await fetch(path, {
        method: "POST",
        headers: { "x-vera-csrf": csrf },
        body: form,
        signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, body: await response.json() };
    },
    { path: root + "/stills/from-file", title, key, csrf },
  );
}

async function paged<T>(actor: Actor, path: string) {
  const result: T[] = [];
  for (let offset = 0; offset <= 100_000; offset += 100) {
    const page = accepted<T[]>(
      await browserWrite(actor, path + "?limit=100&offset=" + offset),
      200,
    );
    result.push(...page);
    if (page.length < 100) return result;
  }
  throw Error("Pagination bound exceeded");
}
async function discussion(actor: Actor, path: string) {
  const result: SharedComment[] = [];
  for (let offset = 0; offset <= 100_000; offset += 50) {
    const page = accepted<{ comments: SharedComment[]; more: boolean }>(
      await browserWrite(actor, path + "?offset=" + offset),
      200,
    );
    result.push(...page.comments);
    if (!page.more) return result;
  }
  throw Error("Discussion pagination bound exceeded");
}
function itemIntent(
  kind: string,
  sourceId: string,
  marker: string,
  key: string,
) {
  return {
    kind,
    sourceId,
    idempotencyKey: key,
    notes: marker,
    topics: ["shared", marker],
    content:
      kind === "quote"
        ? { text: marker }
        : kind === "still"
          ? { title: marker }
          : kind === "audio"
            ? { title: marker, startMs: 100, endMs: 500, role: "ambience" }
            : { text: marker, startMs: 100, endMs: 500 },
  };
}
async function assertRace(
  a: Actor,
  b: Actor,
  path: string,
  version: number,
  patch: (marker: string) => Record<string, unknown>,
) {
  const outcomes = await Promise.all(
    [a, b].map((actor) =>
      browserWrite(actor, path, "PATCH", {
        expectedVersion: version,
        ...patch(actor.name),
      }),
    ),
  );
  const winner = outcomes.findIndex((r) => r.status === 200);
  expect(winner).toBeGreaterThanOrEqual(0);
  const loser = 1 - winner;
  expect(outcomes[loser]!.status, JSON.stringify(outcomes[loser]!.body)).toBe(
    409,
  );
  expect(JSON.stringify(outcomes[loser]!.body)).toContain([a, b][winner]!.name);
  const saved = accepted<{ version: number }>(await browserWrite(a, path), 200);
  expect(saved.version).toBe(version + 1);
  expect(saved).toEqual(outcomes[winner]!.body);
  return { winner: [a, b][winner]!, saved };
}

test("Research #275 simultaneous contributor adds and source navigation", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const p = await sharedProject(browser, ["bob", "alice"]);
  const clients = await Promise.all(
    p.actors.map(() =>
      playwrightRequest.newContext({
        baseURL: "https://127.0.0.1:43177",
        ignoreHTTPSErrors: true,
      }),
    ),
  );
  try {
    const [a, b] = p.actors as [Actor, Actor];
    const keys = p.actors.map(
      () => randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
    );
    const origin = "chrome-extension://" + "a".repeat(32);
    const headers = (i: number) => ({
      origin,
      "x-vera-capture-key": keys[i]!,
    });
    for (const [i, actor] of p.actors.entries()) {
      const pair = await clients[i]!.post("/cloud-api/extension/v1/pair", {
        headers: { origin },
        data: {
          digest: createHash("sha256").update(keys[i]!, "hex").digest("hex"),
        },
      });
      expect(pair.status()).toBe(200);
      accepted(
        await browserWrite(
          actor,
          "/cloud-api/api/extension-connections",
          "POST",
          await pair.json(),
        ),
        200,
      );
    }
    const url = "https://www.youtube.com/watch?v=VERA275fake";
    const path = "/cloud-api/extension/v1/projects/" + p.id;
    const submit = (i: number, body: unknown) =>
      clients[i]!.post(path + "/captures", {
        headers: headers(i),
        data: body,
        timeout: 15_000,
      });
    const lookup = async (i: number) => {
      const result = await clients[i]!.post(path + "/youtube-source", {
        headers: headers(i),
        data: { url, reasonScope: "author" },
      });
      expect(result.status()).toBe(200);
      return result.json() as Promise<{
        sourceId: string | null;
        reasonVersion: number;
      }>;
    };
    expect(await lookup(0)).toMatchObject({ reasonVersion: 0 });
    expect(await lookup(1)).toMatchObject({ reasonVersion: 0 });
    const inputs = [a, b].map((actor, i) => ({
      kind: "youtube",
      requestId: randomUUID(),
      url: i ? "https://youtu.be/VERA275fake?t=20" : url,
      youtubeDetails: {
        kind: "author-reason",
        reason: actor.name + " why",
        expectedReasonVersion: 0,
      },
    }));
    const replies = await Promise.all(inputs.map((body, i) => submit(i, body)));
    expect(replies.map((r) => r.status())).toEqual([201, 201]);
    const receipts = await Promise.all(replies.map((r) => r.json()));
    expect(receipts.map((r) => r.sourceDisposition).sort()).toEqual([
      "created",
      "reused",
    ]);
    const current = await lookup(0);
    expect(current.reasonVersion).toBe(1);
    expect(await lookup(1)).toMatchObject({
      sourceId: current.sourceId,
      reasonVersion: 1,
    });
    expect(receipts.map((r) => r.sourceId)).toEqual([
      current.sourceId,
      current.sourceId,
    ]);
    expect(await (await submit(1, inputs[1])).json()).toEqual(receipts[1]);
    const jobIds = new Set<string>();
    for (const receipt of receipts) {
      const batch = accepted<{
        items: { jobId?: string; catalogVideoId?: string }[];
      }>(
        await browserWrite(
          b,
          p.root + "/transcription-batches/" + receipt.batchId,
        ),
        200,
      );
      expect(batch.items).toHaveLength(1);
      expect(batch.items[0]?.catalogVideoId).toBe(current.sourceId);
      expect(batch.items[0]?.jobId).toBeTruthy();
      jobIds.add(batch.items[0]!.jobId!);
    }
    expect(jobIds.size).toBe(1);
    expect(
      (await paged<SharedSource>(b, p.root + "/sources")).filter(
        (r) => r.kind === "youtube",
      ),
    ).toHaveLength(1);
    const moments = [a, b].map((actor) => ({
      kind: "youtube",
      requestId: randomUUID(),
      url,
      youtubeDetails: {
        kind: "moment",
        timecodeMs: 1234,
        note: actor.name + " moment",
      },
    }));
    const momentReplies = await Promise.all(
      moments.map((body, i) => submit(i, body)),
    );
    for (const r of momentReplies) expect(r.status()).toBe(201);
    expect((await submit(0, moments[0])).status()).toBe(201);
    expect(
      (
        await submit(0, {
          ...moments[0],
          youtubeDetails: {
            ...moments[0]!.youtubeDetails,
            note: "different",
          },
        })
      ).status(),
    ).toBe(409);
    const details = accepted<{
      reason: null;
      contributorReasons: unknown[];
      moments: unknown[];
    }>(
      await browserWrite(
        b,
        p.root + "/sources/" + current.sourceId + "/youtube-details",
      ),
      200,
    );
    expect(details.reason).toBeNull();
    expect(details.contributorReasons).toHaveLength(2);
    expect(details.contributorReasons).toEqual(
      expect.arrayContaining(
        [a, b].map((actor) =>
          expect.objectContaining({
            text: actor.name + " why",
            authorId: actor.id,
          }),
        ),
      ),
    );
    const reused = receipts.find((r) => r.sourceDisposition === "reused");
    expect(reused.sourcePath).toBe(
      "/?projectId=" + p.id + "&sourceId=" + current.sourceId,
    );
    for (const member of [a, b]) {
      // Stub only the third-party player, not the source API or the persistence path.
      await member.page.route("https://www.youtube.com/iframe_api", (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: "/* synthetic player unavailable */",
        }),
      );
      await member.page.goto(reused.sourcePath);
      await expect(
        member.page.getByTestId("youtube-source-view"),
      ).toBeVisible();
      const notes = member.page.getByTestId("youtube-contributor-reason");
      await expect(notes).toHaveCount(2);
      for (const actor of [a, b])
        await expect(
          notes.filter({ hasText: actor.name + " why" }),
        ).toBeVisible();
    }
    expect(details.moments).toHaveLength(2);
    expect(details.moments).toEqual(
      expect.arrayContaining(
        [a, b].map((actor) =>
          expect.objectContaining({
            timecodeMs: 1234,
            note: actor.name + " moment",
            authorId: actor.id,
          }),
        ),
      ),
    );
  } finally {
    await Promise.all(clients.map((client) => client.dispose()));
    await p.close();
  }
});

type ResearchReadMeasurement = {
  pending: number;
  peak: number;
  reads: { url: string; status?: number; place?: string | null }[];
};

for (const view of ["Sources", "Library"] as const) {
  test(`1052 full ${view} stays below the shared Research read limit`, async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    const p = await sharedProject(browser, ["alice"]);
    try {
      const actor = p.actors[0]!;
      const { page } = actor;
      const items: SharedItem[] = [];
      for (let i = 0; i < libraryPageSize; i++)
        items.push(
          accepted<SharedItem>(
            await publishStill274(
              actor,
              p.root,
              `Read load still ${i}`,
              randomUUID(),
            ),
            201,
          ),
        );
      expect(new Set(items.map((item) => item.sourceId)).size).toBe(
        libraryPageSize,
      );

      // The fixture writes directly to the API while the empty project is
      // already mounted. Start with a fresh read of the completed fixture
      // instead of depending on the background polling phase. The separate
      // instrumented reload below still measures every read of the full page.
      await page.reload();
      await openProjectInUi(page, p.id);

      const sources = view === "Sources";
      if (!sources)
        await page
          .getByRole("navigation", { name: "Research" })
          .locator('[data-restab="library"], button:text-is("Library")')
          .click();

      const region = page.getByRole("region", {
        name: `Research ${view.toLowerCase()}`,
      });
      const rows = region.locator(sources ? "[data-srow]" : "[data-row]");
      await expect(rows).toHaveCount(libraryPageSize);

      // Start at fetch() so the peak includes reads the browser has queued
      // behind its HTTP/1.1 connection limit. The new document records its own
      // responses through the real maintenance lock.
      await page.addInitScript(() => {
        const measurement: ResearchReadMeasurement = {
          pending: 0,
          peak: 0,
          reads: [],
        };
        Object.assign(window, { researchReadMeasurement: measurement });
        const fetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(
            input instanceof Request ? input.url : input,
            location.href,
          );
          const method =
            init?.method ?? (input instanceof Request ? input.method : "GET");
          if (
            method !== "GET" ||
            url.origin !== location.origin ||
            !url.pathname.startsWith("/cloud-api/api/")
          )
            return fetch(input, init);
          const read: ResearchReadMeasurement["reads"][number] = {
            url: url.href,
          };
          measurement.reads.push(read);
          measurement.pending++;
          measurement.peak = Math.max(measurement.peak, measurement.pending);
          try {
            const response = await fetch(input, init);
            read.status = response.status;
            read.place = response.headers.get("x-fixture-research-place");
            return response;
          } finally {
            measurement.pending--;
          }
        };
      });

      await page.reload();
      await expect(rows).toHaveCount(libraryPageSize);
      await page.waitForLoadState("networkidle");

      // networkidle is a browser lifecycle signal, not a receipt for every
      // measured fetch. Snapshot the same completed batch that proves zero
      // pending reads, so a later background poll cannot race the assertion.
      let settledMeasurement: ResearchReadMeasurement | undefined;
      await expect
        .poll(async () => {
          settledMeasurement = await page.evaluate(
            () =>
              (
                window as typeof window & {
                  researchReadMeasurement: ResearchReadMeasurement;
                }
              ).researchReadMeasurement,
          );
          return settledMeasurement.pending;
        })
        .toBe(0);
      const { pending, peak, reads } = settledMeasurement!;
      const urls = reads.map(({ url }) => new URL(url));
      const rowReads = new Set(
        urls.flatMap(({ pathname, searchParams }) => {
          if (sources && pathname === p.root + "/items")
            return searchParams.get("sourceId") ?? [];
          const prefix = p.root + "/sources/";
          if (!sources && pathname.startsWith(prefix))
            return pathname.slice(prefix.length);
          return [];
        }),
      );
      for (const { sourceId } of items) expect(rowReads).toContain(sourceId);

      expect(pending).toBe(0);
      const limit = usageLimits.writes.inFlight.perPerson;
      const measurement = `Full ${view} peak: ${peak} concurrent reads (limit ${limit})`;
      console.info(measurement);
      await testInfo.attach(`${view} read peak`, {
        body: measurement,
        contentType: "text/plain",
      });
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThan(limit);
      for (const { url, status, place } of reads) {
        expect(status, url).toBe(200);
        expect(place, url).toBe("taken");
      }
    } finally {
      await p.close();
    }
  });
}

test("signed-in Sources owns typed source search, offline types and saved pictures", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const p = await sharedProject(browser, ["alice"]);
  try {
    const actor = p.actors[0]!;
    const page = actor.page;
    await page.goto("/");
    await openProjectInUi(page, p.id);
    const sources = page.getByRole("region", { name: "Research sources" });
    const editor = page.getByRole("region", { name: "Typed quotes" });
    const add = sources.getByRole("button", { name: "+ Add source" });
    const openChooser = async () => {
      await add.click();
      const dialog = page.getByRole("dialog", { name: "Add a source" });
      await dialog.getByRole("tab", { name: "Typed", exact: true }).click();
      const choose = dialog.getByRole("button", {
        name: "Choose an existing source or another offline type",
      });
      const title = dialog.getByLabel("Article title · required");
      await title.fill("Retained draft");
      await expect(choose).toBeDisabled();
      await title.clear();
      await choose.click();
      await expect(dialog).toHaveCount(0);
      await expect(
        editor.getByLabel("Search existing sources (including web pages)"),
      ).toBeFocused();
    };
    await expect(editor).toHaveCount(0);
    await openChooser();
    await editor.getByRole("button", { name: "New offline source" }).click();
    const type = editor.getByLabel("Source type");
    await expect(type.locator("option")).toHaveText([
      "Book",
      "Print article",
      "Interview",
      "Letter",
      "Document",
      "Other",
    ]);
    await type.selectOption("letter");
    const title = "Synthetic letter " + randomUUID();
    const words = "Exact synthetic letter quotation";
    await editor.getByLabel("Source title").fill(title);
    await editor.getByLabel("Quote text").fill(words);
    const png = Buffer.from(
      await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 8;
        const context = canvas.getContext("2d")!;
        context.fillStyle = "#aabbcc";
        context.fillRect(0, 0, 8, 8);
        return Array.from(
          atob(canvas.toDataURL("image/png").split(",")[1]!),
          (c) => c.charCodeAt(0),
        );
      }),
    );
    const picture = { name: "fixture.png", mimeType: "image/png", buffer: png };
    await editor
      .getByLabel("Source cover photo (optional)")
      .setInputFiles(picture);
    await editor.getByLabel("Quote photo (optional)").setInputFiles(picture);
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor.getByText("Quote saved to this source.")).toBeVisible();
    const [source] = await paged<
      SharedSource & { details: { subtype: string } }
    >(actor, p.root + "/sources");
    const [quote] = await paged<SharedItem>(actor, p.root + "/items");
    expect(source).toMatchObject({
      kind: "offline",
      details: { subtype: "letter" },
    });
    expect(quote).toMatchObject({
      kind: "quote",
      sourceId: source!.id,
      content: { text: words },
    });
    const pictureRoot = p.root + "/library-reference-pictures/";
    accepted(
      await browserWrite(actor, pictureRoot + "source/" + source!.id),
      200,
    );
    accepted(
      await browserWrite(actor, pictureRoot + "quote/" + quote!.id),
      200,
    );
    await editor.getByRole("button", { name: "Close", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(add).toBeFocused();
    await openChooser();
    await editor
      .getByLabel("Search existing sources (including web pages)")
      .fill(title);
    await editor.getByRole("button", { name: "Search", exact: true }).click();
    await editor.getByRole("button", { name: new RegExp(title) }).click();
    await expect(
      editor.getByAltText("Source cover photo preview"),
    ).toBeVisible();
    await editor.getByRole("button", { name: "Edit quote: " + words }).click();
    await expect(editor.getByAltText("Quote photo preview")).toBeVisible();
    await editor.getByLabel("Speaker name").fill("Synthetic witness");
    await editor.getByRole("button", { name: "Save changes" }).click();
    await expect(editor.getByText("Quote changes saved.")).toBeVisible();
    expect(await paged<SharedSource>(actor, p.root + "/sources")).toHaveLength(
      1,
    );
    expect(await paged<SharedItem>(actor, p.root + "/items")).toEqual([
      expect.objectContaining({
        id: quote!.id,
        content: expect.objectContaining({
          text: words,
          speaker: "Synthetic witness",
        }),
      }),
    ]);
    await editor.getByRole("button", { name: "Close", exact: true }).click();
    await sources
      .locator(`[data-srow="${source!.id}"] [data-f="stitle"]`)
      .click();
    await expect(
      page.getByAltText("Source cover photo", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="library"], button:text-is("Library")')
      .click();
    await page
      .getByRole("region", { name: "Research library" })
      .locator(`[data-row="${quote!.id}"]`)
      .click();
    await expect(
      page
        .getByRole("region", { name: "Library item detail" })
        .getByAltText("Quote photo", { exact: true }),
    ).toBeVisible();
  } finally {
    await p.close();
  }
});

test.describe("Research #274 native PostgreSQL", () => {
  test.describe.configure({ timeout: 120_000 });
  test.skip(
    process.env.VERA274_NATIVE !== "1",
    "Explicit native PostgreSQL acceptance only",
  );
  test.beforeEach(() => {
    expect(
      process.env.VERA48_TEST_PG_URL,
      "Disposable native PostgreSQL is mandatory",
    ).toBeTruthy();
  });
  test("canonical source reuse, distinct source creates, bibliography and hide CAS", async ({
    browser,
  }) => {
    const p = await sharedProject(browser);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const inputs = [a, b].map((actor) => ({
        kind: "web_page",
        idempotencyKey: randomUUID(),
        bibliography: {
          title: confirmed274(actor.name),
          url: confirmed274("https://fixture.example.test/same"),
        },
      }));
      const replies = await Promise.all(
        [a, b].map((actor, i) =>
          browserWrite(actor, p.root + "/sources", "POST", inputs[i]),
        ),
      );
      expect(replies.map((r) => r.status).sort()).toEqual([200, 201]);
      const winner = replies.findIndex((r) => r.status === 201);
      const source = replies[winner]!.body as SharedSource;
      expect(source.bibliography.title?.value).toBe([a, b][winner]!.name);
      expect(replies[1 - winner]!.body).toEqual(source);
      const replay = await browserWrite(
        [a, b][1 - winner]!,
        p.root + "/sources",
        "POST",
        inputs[1 - winner],
      );
      expect(replay).toEqual(replies[1 - winner]);
      const distinct = await Promise.all(
        [a, b].map((actor) =>
          createSource274(actor, p.root, "offline", actor.name),
        ),
      );
      expect(new Set(distinct.map((r) => r.id)).size).toBe(2);
      const path = p.root + "/sources/" + source.id;
      const edit = await assertRace(a, b, path, source.version, (marker) => ({
        bibliography: { title: confirmed274(marker + " edited") },
      }));
      const hidden = accepted<SharedSource>(
        await browserWrite(a, path, "PATCH", {
          expectedVersion: edit.saved.version,
          hidden: true,
        }),
        200,
      );
      expect(hidden.hidden).toBe(true);
      expect(
        (
          await browserWrite(b, path, "PATCH", {
            expectedVersion: hidden.version,
            hidden: false,
          })
        ).status,
      ).toBe(403);
      const stale = await browserWrite(a, path, "PATCH", {
        expectedVersion: edit.saved.version,
        hidden: false,
      });
      expect(stale.status).toBe(409);
      expect(JSON.stringify(stale.body)).toContain("alice");
      const restored = accepted<SharedSource>(
        await browserWrite(a, path, "PATCH", {
          expectedVersion: hidden.version,
          hidden: false,
        }),
        200,
      );
      expect(restored.hidden).not.toBe(true);
      expect(await paged<SharedSource>(b, p.root + "/sources")).toHaveLength(3);
    } finally {
      await p.close();
    }
  });
  for (const kind of ["quote", "still", "audio", "clip"]) {
    test(
      kind + " concurrent adds, exact replay, notes and Topics CAS",
      async ({ browser }) => {
        const p = await sharedProject(browser);
        try {
          const [a, b] = p.actors as [Actor, Actor];
          const source = await createSource274(
            a,
            p.root,
            kind === "audio"
              ? "audio"
              : kind === "clip"
                ? "local_video"
                : kind === "still"
                  ? "image"
                  : "offline",
            "Synthetic " + kind,
          );
          const key = randomUUID();
          const intents = [a, b].map((actor) =>
            itemIntent(kind, source.id, actor.name, key),
          );
          const replies = await Promise.all(
            [a, b].map((actor, i) =>
              browserWrite(actor, p.root + "/items", "POST", intents[i]),
            ),
          );
          const items = replies.map((r) => accepted<SharedItem>(r, 201));
          expect(items[0]!.id).not.toBe(items[1]!.id);
          for (const [i, actor] of [a, b].entries()) {
            expect(items[i]).toMatchObject({
              createdBy: actor.id,
              notes: actor.name,
              topics: expect.arrayContaining(["shared", actor.name]),
            });
            expect(
              accepted<SharedItem>(
                await browserWrite(
                  actor,
                  p.root + "/items",
                  "POST",
                  intents[i],
                ),
                201,
              ),
            ).toEqual(items[i]);
          }
          expect(
            (
              await browserWrite(a, p.root + "/items", "POST", {
                ...intents[0],
                notes: "changed payload",
              })
            ).status,
          ).toBe(409);
          const path = p.root + "/items/" + items[0]!.id;
          const edit = await assertRace(
            a,
            b,
            path,
            items[0]!.version,
            (marker) => ({
              notes: marker + " edited",
              topics: [marker + " topic"],
            }),
          );
          expect(edit.saved).toMatchObject({
            notes: edit.winner.name + " edited",
            topics: [edit.winner.name + " topic"],
          });
          const all = await paged<SharedItem>(b, p.root + "/items");
          expect(all).toHaveLength(2);
          expect(all.find((r) => r.id === items[1]!.id)).toEqual(items[1]);
          if (kind === "quote") {
            expect(
              (
                await browserWrite(b, path, "DELETE", {
                  expectedVersion: items[0]!.version,
                })
              ).status,
            ).toBe(409);
            expect(accepted(await browserWrite(a, path, "GET"), 200)).toEqual(
              edit.saved,
            );
          }
        } finally {
          await p.close();
        }
      },
    );
  }
  test("same hosted transcript range is logged twice through two browser UIs", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const p = await sharedProject(browser);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const { sourceId } = await json<{ sourceId: string }>(
        await api(
          a.context,
          "/__fixture/projects/" + p.id + "/transcript",
          "POST",
        ),
      );
      await Promise.all(
        [a, b].map((actor) => openCaptureSource(actor.page, p.id, sourceId)),
      );
      const responses = await Promise.all(
        [a, b].map((actor) => saveCaptureRange(actor.page, p.id, sourceId)),
      );
      for (const response of responses) expect(response.status()).toBe(201);
      const clips = await paged<SharedItem>(a, p.root + "/items");
      expect(clips).toHaveLength(2);
      expect(clips.map((r) => r.createdBy).sort()).toEqual([a.id, b.id].sort());
      expect(clips[0]!.content).toEqual(clips[1]!.content);
      const path = p.root + "/items/" + clips[0]!.id;
      await assertRace(a, b, path, clips[0]!.version, (marker) => ({
        notes: marker + " edit",
        topics: [marker],
      }));
      const clip = accepted<{ version: number }>(
        await browserWrite(a, p.root + "/clips/" + clips[0]!.id),
        200,
      );
      const oldPath = p.root + "/clips/" + clips[0]!.id;
      const replies = await Promise.all(
        [a, b].map((actor) =>
          browserWrite(actor, oldPath, "PATCH", {
            expectedVersion: clip.version,
            notes: actor.name + " legacy",
            tags: [actor.name],
          }),
        ),
      );
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = replies.findIndex((r) => r.status === 200);
      expect(JSON.stringify(replies[1 - winner]!.body)).toContain(
        [a, b][winner]!.name,
      );
      expect(accepted(await browserWrite(a, oldPath), 200)).toEqual(
        replies[winner]!.body,
      );
      const commentPath = oldPath + "/comments";
      const commentInputs = [a, b].map((actor) => ({
        idempotencyKey: randomUUID(),
        body: actor.name + " clip comment",
      }));
      const comments = await Promise.all(
        [a, b].map((actor, i) =>
          browserWrite(actor, commentPath, "POST", commentInputs[i]),
        ),
      );
      const records = comments.map((r) =>
        accepted<{ id: string; version: number }>(r, 201),
      );
      expect(records[0]!.id).not.toBe(records[1]!.id);
      expect(
        accepted(
          await browserWrite(a, commentPath, "POST", commentInputs[0]),
          201,
        ),
      ).toEqual(records[0]);
      const comment = commentPath + "/" + records[0]!.id;
      const edits = await Promise.all(
        ["first", "second"].map((body) =>
          browserWrite(a, comment, "PATCH", {
            idempotencyKey: randomUUID(),
            expectedVersion: records[0]!.version,
            body,
          }),
        ),
      );
      expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(accepted(await browserWrite(b, comment), 200)).toEqual(
        edits.find((r) => r.status === 200)!.body,
      );
    } finally {
      await p.close();
    }
  });
  test("discussion comments append independently and reject conflicting identity", async ({
    browser,
  }) => {
    const p = await sharedProject(browser);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const source = await createSource274(a, p.root, "web_page", "Discussion");
      const path = p.root + "/sources/" + source.id + "/discussion";
      const intents = [a, b].map((actor) => ({
        id: randomUUID(),
        body: actor.name + " comment",
      }));
      const replies = await Promise.all(
        [a, b].map((actor, i) => browserWrite(actor, path, "POST", intents[i])),
      );
      replies.forEach((r, i) =>
        expect(accepted(r, 201)).toEqual({ id: intents[i]!.id }),
      );
      expect(
        accepted(await browserWrite(a, path, "POST", intents[0]), 201),
      ).toEqual(replies[0]!.body);
      expect((await browserWrite(b, path, "POST", intents[0])).status).toBe(
        409,
      );
      expect(await discussion(b, path)).toEqual(
        expect.arrayContaining(
          intents.map((i, n) =>
            expect.objectContaining({ ...i, authorName: [a, b][n]!.name }),
          ),
        ),
      );
      expect(await discussion(a, path)).toHaveLength(2);
    } finally {
      await p.close();
    }
  });
  test("web source reuse opens shared page and retains URL; citation refusal keeps draft", async ({
    browser,
  }) => {
    const p = await sharedProject(browser);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const url = "https://fixture.example.test/shared-page";
      await Promise.all(
        [a, b].map(async (actor) => {
          await actor.page
            .locator('[data-restab="sources"], button:text-is("Sources")')
            .click();
          await actor.page
            .getByRole("button", { name: "+ Add source" })
            .click();
          const dialog = actor.page.getByRole("dialog", {
            name: "Add a source",
          });
          await dialog.getByLabel("Link", { exact: true }).fill(url);
        }),
      );
      const responses = await Promise.all(
        [a, b].map(async (actor) => {
          const response = actor.page.waitForResponse(
            (r) =>
              r.url().endsWith("/sources") && r.request().method() === "POST",
          );
          await actor.page
            .getByRole("dialog", { name: "Add a source" })
            .getByRole("button", { name: "Add source", exact: true })
            .click();
          return response;
        }),
      );
      expect(responses.map((r) => r.status()).sort()).toEqual([200, 201]);
      for (const actor of [a, b])
        await actor.page.locator('[data-srow] [data-f="stitle"]').click();
      const loser = responses.findIndex((r) => r.status() === 200);
      await expect(
        [a, b][loser]!.page.getByLabel("Your submitted URL"),
      ).toHaveValue(url);
      await expect(
        [a, b][loser]!.page.getByText(/This page is already in the project/),
      ).toBeVisible();
      const sources = await paged<SharedSource>(a, p.root + "/sources");
      expect(sources).toHaveLength(1);
      for (const actor of [a, b]) {
        await actor.page
          .getByRole("button", { name: "Source details" })
          .click();
        await actor.page
          .locator(".research-citation")
          .getByLabel("Title", { exact: true })
          .fill(actor.name + " draft");
      }
      const edits = await Promise.all(
        [a, b].map(async (actor) => {
          const response = actor.page.waitForResponse(
            (r) =>
              r.url().endsWith("/sources/" + sources[0]!.id) &&
              r.request().method() === "PATCH",
          );
          await actor.page
            .getByRole("button", { name: "Save citation" })
            .click();
          return response;
        }),
      );
      expect(edits.map((r) => r.status()).sort()).toEqual([200, 409]);
      const failed = edits.findIndex((r) => r.status() === 409);
      const losingActor = [a, b][failed]!;
      const draft = losingActor.page
        .locator(".research-citation")
        .getByLabel("Title", { exact: true });
      await expect(draft).toHaveValue(losingActor.name + " draft");
      await losingActor.page
        .getByRole("button", { name: "Reload saved citation" })
        .click();
      await expect(
        losingActor.page.getByText(
          "Saved Title: " + [a, b][1 - failed]!.name + " draft",
        ),
      ).toBeVisible();
      await expect(draft).toHaveValue(losingActor.name + " draft");
      await losingActor.page
        .getByRole("button", {
          name: "Keep my draft and edit reviewed version",
        })
        .click();
      await losingActor.page
        .getByRole("button", { name: "Save citation" })
        .click();
      await expect
        .poll(
          async () =>
            accepted<SharedSource>(
              await browserWrite(a, p.root + "/sources/" + sources[0]!.id),
              200,
            ).bibliography.title?.value,
        )
        .toBe(losingActor.name + " draft");
    } finally {
      await p.close();
    }
  });
  test("real still file publications and audio selection metadata preserve distinct saves", async ({
    browser,
  }) => {
    const p = await sharedProject(browser);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const key = randomUUID();
      const replies = await Promise.all(
        [a, b].map((actor) => publishStill274(actor, p.root, actor.name, key)),
      );
      const items = replies.map((reply) => accepted<SharedItem>(reply, 201));
      expect(items[0]!.id).not.toBe(items[1]!.id);
      expect(
        accepted(await publishStill274(a, p.root, a.name, key), 201),
      ).toEqual(items[0]);
      expect((await publishStill274(a, p.root, "changed", key)).status).toBe(
        409,
      );
      for (const [i, actor] of [a, b].entries()) {
        expect(items[i]).toMatchObject({
          kind: "still",
          createdBy: actor.id,
          content: { title: actor.name },
          topics: expect.arrayContaining(["shared", actor.name]),
        });
      }
      const audio = await createAudio274(a, p.root, "Shared PCM");
      const path = p.root + "/sources/" + audio.id;
      await assertRace(a, b, path, audio.version, (marker) => ({
        details: {
          durationMs: 1000,
          role: marker === "alice" ? "music" : "speech",
        },
      }));
      const selections = await Promise.all(
        [a, b].map((actor) =>
          browserWrite(
            actor,
            p.root + "/items",
            "POST",
            itemIntent("audio", audio.id, actor.name, randomUUID()),
          ),
        ),
      );
      for (const [i, reply] of selections.entries())
        expect(accepted(reply, 201)).toMatchObject({
          kind: "audio",
          createdBy: [a, b][i]!.id,
          sourceId: audio.id,
          content: { startMs: 100, endMs: 500 },
        });
      expect(await paged<SharedItem>(a, p.root + "/items")).toHaveLength(4);
    } finally {
      await p.close();
    }
  });
  test("ordinary typed quote Save and concurrent edit refusal preserve the actual browser draft", async ({
    browser,
  }) => {
    const p = await sharedProject(browser);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const source = await createSource274(
        a,
        p.root,
        "web_page",
        "Quote source",
      );
      for (const actor of [a, b]) {
        await actor.page.goto("/?projectId=" + p.id + "&sourceId=" + source.id);
        await expect(
          actor.page.getByRole("button", { name: "New quote", exact: true }),
        ).toBeVisible();
      }
      await a.page
        .getByRole("button", { name: "New quote", exact: true })
        .click();
      await a.page.getByLabel("Quote text").fill("Original quoted words");
      await a.page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(
        a.page.getByRole("button", {
          name: "Original quoted words",
          exact: true,
        }),
      ).toBeVisible();
      const [quote] = await paged<SharedItem>(a, p.root + "/items");
      expect(quote?.content.text).toBe("Original quoted words");
      await b.page.reload();
      await openProjectInUi(b.page, p.id);
      for (const actor of [a, b]) {
        await actor.page
          .getByRole("button", { name: "Original quoted words", exact: true })
          .click();
        await actor.page
          .getByRole("button", { name: "Edit selected quote" })
          .click();
        await actor.page
          .getByLabel("Quote text")
          .fill(actor.name + " revised words");
      }
      const responses = await Promise.all(
        [a, b].map(async (actor) => {
          const response = actor.page.waitForResponse(
            (r) =>
              r.url().endsWith("/items/" + quote!.id) &&
              r.request().method() === "PATCH",
          );
          await actor.page
            .getByRole("button", { name: "Save changes" })
            .click();
          return response;
        }),
      );
      expect(responses.map((r) => r.status()).sort()).toEqual([200, 409]);
      const failed = responses.findIndex((r) => r.status() === 409);
      const loser = [a, b][failed]!;
      await expect(loser.page.getByLabel("Quote text")).toHaveValue(
        loser.name + " revised words",
      );
      await expect(
        loser.page.getByRole("button", { name: "Save changes" }),
      ).toBeDisabled();
      await loser.page
        .getByRole("button", { name: "Reload latest quote" })
        .click();
      await expect(
        loser.page.getByText("Saved quote (your draft is unchanged)"),
      ).toBeVisible();
      await expect(loser.page.getByLabel("Quote text")).toHaveValue(
        loser.name + " revised words",
      );
      await loser.page
        .getByRole("button", {
          name: "Keep my draft and edit reviewed version",
        })
        .click();
      await loser.page.getByRole("button", { name: "Save changes" }).click();
      await expect
        .poll(
          async () =>
            accepted<SharedItem>(
              await browserWrite(a, p.root + "/items/" + quote!.id),
              200,
            ).content.text,
        )
        .toBe(loser.name + " revised words");
      expect(await paged<SharedItem>(b, p.root + "/items")).toHaveLength(1);
    } finally {
      await p.close();
    }
  });
  test("paired extension Why CAS and independent same-time Moments", async ({
    browser,
  }) => {
    const p = await sharedProject(browser, ["bob", "alice"]);
    const clients = await Promise.all(
      p.actors.map(() =>
        playwrightRequest.newContext({
          baseURL: "https://127.0.0.1:43177",
          ignoreHTTPSErrors: true,
        }),
      ),
    );
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const keys = p.actors.map(
        () =>
          randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      );
      const origin = "chrome-extension://" + "a".repeat(32);
      const headers = (i: number) => ({
        origin,
        "x-vera-capture-key": keys[i]!,
      });
      for (const [i, actor] of p.actors.entries()) {
        const pair = await clients[i]!.post("/cloud-api/extension/v1/pair", {
          headers: { origin },
          data: {
            digest: createHash("sha256").update(keys[i]!, "hex").digest("hex"),
          },
        });
        expect(pair.status()).toBe(200);
        accepted(
          await browserWrite(
            actor,
            "/cloud-api/api/extension-connections",
            "POST",
            await pair.json(),
          ),
          200,
        );
      }
      const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
      const path = "/cloud-api/extension/v1/projects/" + p.id;
      const submit = (i: number, body: unknown) =>
        clients[i]!.post(path + "/captures", {
          headers: headers(i),
          data: body,
          timeout: 15_000,
        });
      const lookup = async (i: number) => {
        const result = await clients[i]!.post(path + "/youtube-source", {
          headers: headers(i),
          data: { url },
        });
        expect(result.status()).toBe(200);
        return result.json() as Promise<{
          sourceId: string | null;
          reasonVersion: number;
        }>;
      };
      expect(await lookup(0)).toMatchObject({ reasonVersion: 0 });
      expect(await lookup(1)).toMatchObject({ reasonVersion: 0 });
      const inputs = [a, b].map((actor) => ({
        kind: "youtube",
        requestId: randomUUID(),
        url,
        youtubeDetails: {
          kind: "general",
          reason: actor.name + " why",
          expectedReasonVersion: 0,
        },
      }));
      const replies = await Promise.all(
        inputs.map((body, i) => submit(i, body)),
      );
      expect(replies.map((r) => r.status()).sort()).toEqual([201, 409]);
      const winner = replies.findIndex((r) => r.status() === 201);
      expect(await replies[1 - winner]!.text()).toContain([a, b][winner]!.name);
      const current = await lookup(0);
      expect(current.reasonVersion).toBe(1);
      const moments = [a, b].map((actor) => ({
        kind: "youtube",
        requestId: randomUUID(),
        url,
        youtubeDetails: {
          kind: "moment",
          timecodeMs: 1234,
          note: actor.name + " moment",
        },
      }));
      const momentReplies = await Promise.all(
        moments.map((body, i) => submit(i, body)),
      );
      for (const r of momentReplies) expect(r.status()).toBe(201);
      expect((await submit(0, moments[0])).status()).toBe(201);
      expect(
        (
          await submit(0, {
            ...moments[0],
            youtubeDetails: {
              ...moments[0]!.youtubeDetails,
              note: "different",
            },
          })
        ).status(),
      ).toBe(409);
      const details = accepted<{
        reason: { text: string };
        moments: unknown[];
      }>(
        await browserWrite(
          b,
          p.root + "/sources/" + current.sourceId + "/youtube-details",
        ),
        200,
      );
      expect(details.reason.text).toBe([a, b][winner]!.name + " why");
      expect(details.moments).toHaveLength(2);
      expect(details.moments).toEqual(
        expect.arrayContaining(
          [a, b].map((actor) =>
            expect.objectContaining({
              timecodeMs: 1234,
              note: actor.name + " moment",
              authorId: actor.id,
            }),
          ),
        ),
      );
    } finally {
      await Promise.all(clients.map((client) => client.dispose()));
      await p.close();
    }
  });
  test("three actor seeded 600-second logging ledger reconciles fresh API and SQL", async ({
    browser,
  }, info) => {
    test.setTimeout(780_000);
    const p = await sharedProject(browser, ["bob", "alice", "carol"]);
    const seed = 274;
    const events: LedgerEvent[] = [];
    let started = 0;
    try {
      const [a, b, c] = p.actors as [Actor, Actor, Actor];
      const sources = await Promise.all(
        ["web_page", "offline", "image", "audio", "local_video"].map((kind) =>
          kind === "audio"
            ? createAudio274(a, p.root, "Baseline audio")
            : createSource274(a, p.root, kind, "Baseline " + kind),
        ),
      );
      const discussionPath =
        p.root + "/sources/" + sources[0]!.id + "/discussion";
      const canonicalURL = "https://fixture.example.test/soak-reuse";
      const reuseSource = accepted<SharedSource>(
        await browserWrite(a, p.root + "/sources", "POST", {
          kind: "web_page",
          idempotencyKey: randomUUID(),
          bibliography: {
            title: confirmed274("Canonical baseline"),
            url: confirmed274(canonicalURL),
          },
        }),
        201,
      );
      const kinds = ["quote", "still", "audio", "clip"];
      const baselines = await Promise.all(
        kinds.map(async (kind, i) =>
          accepted<SharedItem>(
            await browserWrite(
              a,
              p.root + "/items",
              "POST",
              itemIntent(
                kind,
                sources[i + 1]!.id,
                "baseline " + kind,
                randomUUID(),
              ),
            ),
            201,
          ),
        ),
      );
      const baseline = [
        ...sources.map(sourceRecord),
        sourceRecord(reuseSource),
        ...baselines.map(itemRecord),
      ];
      const random = seededRandom(seed);
      const add = async (actor: Actor, index: number, kindIndex: number) => {
        const intent = actor.name + "-" + index;
        const at = Date.now();
        if (kindIndex === 4) {
          const r = accepted<SharedSource>(
            await browserWrite(actor, p.root + "/sources", "POST", {
              kind: "offline",
              idempotencyKey: intent,
              bibliography: { title: confirmed274(intent) },
            }),
            201,
          );
          expect(r.bibliography.title?.value).toBe(intent);
          events.push({
            actor: actor.name,
            intent,
            at,
            outcome: "created",
            status: 201,
            record: sourceRecord(r),
            request: {
              kind: "offline",
              idempotencyKey: intent,
              bibliography: { title: confirmed274(intent) },
            },
          });
        } else if (kindIndex === 5) {
          const id = randomUUID();
          expect(
            accepted(
              await browserWrite(actor, discussionPath, "POST", {
                id,
                body: intent,
              }),
              201,
            ),
          ).toEqual({ id });
          events.push({
            actor: actor.name,
            intent,
            at,
            outcome: "created",
            status: 201,
            record: commentRecord({ id, authorName: actor.name, body: intent }),
            request: { id, body: intent },
          });
        } else {
          const body = itemIntent(
            kinds[kindIndex]!,
            sources[kindIndex + 1]!.id,
            intent,
            intent,
          );
          const writes = await Promise.all(
            Array.from({ length: index % 7 === 0 ? 2 : 1 }, () =>
              browserWrite(actor, p.root + "/items", "POST", body),
            ),
          );
          const r = accepted<SharedItem>(writes[0]!, 201);
          expect(r).toMatchObject({
            notes: intent,
            createdBy: actor.id,
            content: body.content,
            topics: expect.arrayContaining(body.topics),
          });
          events.push({
            actor: actor.name,
            intent,
            at,
            outcome: "created",
            status: 201,
            record: itemRecord(r),
            request: body,
          });
          if (index % 7 === 0) {
            const replay = accepted<SharedItem>(writes[1]!, 201);
            expect(replay).toEqual(r);
            events.push({
              actor: actor.name,
              intent,
              at: Date.now(),
              outcome: "replayed",
              status: 201,
              record: itemRecord(replay),
              request: body,
            });
            const refused = await browserWrite(
              actor,
              p.root + "/items",
              "POST",
              { ...body, notes: "different" },
            );
            expect(refused.status).toBe(409);
            events.push({
              actor: actor.name,
              intent: intent + " changed",
              at: Date.now(),
              outcome: "refused",
              status: 409,
              reason: JSON.stringify(refused.body),
              request: { ...body, notes: "different" },
            });
          }
        }
      };
      const edit = async (actor: Actor, index: number, target: SharedItem) => {
        const intent = actor.name + "-edit-" + index;
        const at = Date.now();
        const response = await browserWrite(
          actor,
          p.root + "/items/" + target.id,
          "PATCH",
          {
            expectedVersion: target.version,
            notes: intent,
            topics: ["edited", intent],
          },
        );
        if (response.status === 409) {
          expect(JSON.stringify(response.body)).toMatch(/changed|reload/i);
          events.push({
            actor: actor.name,
            intent,
            at,
            outcome: "refused",
            status: 409,
            expectedVersion: target.version,
            request: {
              id: target.id,
              notes: intent,
              topics: ["edited", intent],
            },
            reason: JSON.stringify(response.body),
          });
        } else {
          const record = accepted<SharedItem>(response, 200);
          expect(record).toMatchObject({
            id: target.id,
            notes: intent,
            topics: expect.arrayContaining(["edited", intent]),
            version: target.version + 1,
          });
          events.push({
            actor: actor.name,
            intent,
            at,
            outcome: "updated",
            status: 200,
            expectedVersion: target.version,
            request: {
              id: target.id,
              notes: intent,
              topics: ["edited", intent],
            },
            record: itemRecord(record),
          });
        }
      };
      started = Date.now();
      let round = 0;
      // At least one of every add kind is guaranteed, then seeded mixed adds and
      // edits. Every fifth round deliberately pins all actors to the same version.
      while (Date.now() - started < 600_000) {
        if (round >= 2 && round % 11 === 0) {
          await Promise.all(
            [a, b, c].map(async (actor) => {
              const intent = actor.name + "-reuse-" + round;
              const request = {
                kind: "web_page",
                idempotencyKey: intent,
                bibliography: {
                  title: confirmed274(intent),
                  url: confirmed274(canonicalURL),
                },
              };
              const record = accepted<SharedSource>(
                await browserWrite(actor, p.root + "/sources", "POST", request),
                200,
              );
              expect(record.id).toBe(reuseSource.id);
              expect(record.bibliography.title?.value).toBe(
                "Canonical baseline",
              );
              events.push({
                actor: actor.name,
                intent,
                at: Date.now(),
                outcome: "reused",
                status: 200,
                request,
                record: sourceRecord(record),
              });
            }),
          );
        } else if (round >= 2 && round % 13 === 0) {
          const target = accepted<SharedSource>(
            await browserWrite(a, p.root + "/sources/" + sources[1]!.id),
            200,
          );
          const results = await Promise.all(
            [a, b, c].map(async (actor) => {
              const intent = actor.name + "-citation-" + round;
              const request = {
                expectedVersion: target.version,
                bibliography: { title: confirmed274(intent) },
              };
              const reply = await browserWrite(
                actor,
                p.root + "/sources/" + target.id,
                "PATCH",
                request,
              );
              if (reply.status === 409) {
                expect(JSON.stringify(reply.body)).toMatch(/changed|reload/i);
                events.push({
                  actor: actor.name,
                  intent,
                  at: Date.now(),
                  outcome: "refused",
                  status: 409,
                  expectedVersion: target.version,
                  request,
                  reason: JSON.stringify(reply.body),
                });
              } else {
                const record = accepted<SharedSource>(reply, 200);
                expect(record.bibliography.title?.value).toBe(intent);
                events.push({
                  actor: actor.name,
                  intent,
                  at: Date.now(),
                  outcome: "updated",
                  status: 200,
                  expectedVersion: target.version,
                  request,
                  record: sourceRecord(record),
                });
              }
              return reply.status;
            }),
          );
          expect(results.sort()).toEqual([200, 409, 409]);
        } else if (round >= 2 && round % 5 === 0) {
          const target = accepted<SharedItem>(
            await browserWrite(
              a,
              p.root + "/items/" + baselines[Math.floor(random() * 4)]!.id,
            ),
            200,
          );
          const before = events.length;
          await Promise.all(
            [a, b, c].map((actor) => edit(actor, round, target)),
          );
          expect(
            events
              .slice(before)
              .map((event) => event.outcome)
              .sort(),
          ).toEqual(["refused", "refused", "updated"]);
        } else {
          await Promise.all(
            [a, b, c].map((actor, i) =>
              add(
                actor,
                round,
                round < 2 ? round * 3 + i : Math.floor(random() * 6),
              ),
            ),
          );
        }
        round++;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const duration = Date.now() - started;
      expect(duration).toBeGreaterThanOrEqual(600_000);
      const actual = [
        ...(await paged<SharedSource>(c, p.root + "/sources")).map(
          sourceRecord,
        ),
        ...(await paged<SharedItem>(c, p.root + "/items")).map(itemRecord),
        ...(await discussion(c, discussionPath)).map(commentRecord),
      ];
      const reconciled = reconcileLedger(baseline, events, actual);
      // Independent SQL enumeration: actual native rows, including legacy clips.
      const db = createPostgresDatabase(process.env.VERA48_TEST_PG_URL!);
      try {
        const { rows } = await db.query<{ kind: string; id: string }>(
          `SELECT 'source' AS kind,id::text FROM library_sources WHERE project_id=$1
          UNION ALL SELECT 'item',id::text FROM library_items WHERE project_id=$1
          UNION ALL SELECT 'item',id::text FROM clip_candidates WHERE project_id=$1
          UNION ALL SELECT 'comment',id::text FROM source_discussion_comments WHERE project_id=$1`,
          [p.id],
        );
        expect(rows.map((r) => r.kind + ":" + r.id).sort()).toEqual(
          actual.map((r) => r.kind + ":" + r.id).sort(),
        );
      } finally {
        await db.close();
      }
      await info.attach("reconciliation", {
        body: JSON.stringify({ seed, duration, round, ...reconciled }),
        contentType: "application/json",
      });
    } finally {
      await info.attach("concurrency-ledger", {
        body: JSON.stringify(
          { seed, started, ended: Date.now(), events },
          null,
          2,
        ),
        contentType: "application/json",
      });
      await p.close();
    }
  });
});

test("RS280 browser People panel confirms partial retry, removal and reinvite", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const controls = await startControls({
    provider: new DemoProvider(),
    port: 0,
  });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${controls.port}/`);
    await page.getByRole("tab", { name: "People" }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page
      .getByLabel("Shared project")
      .selectOption({ label: "Example project" });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page
      .getByLabel("Email", { exact: true })
      .fill("partial@example.test");
    await page.getByLabel("Role", { exact: true }).selectOption("viewer");
    const confirm = async (label: string) => {
      await page.getByRole("button", { name: label, exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("partial@example.test");
      await expect(dialog).toContainText("Example project");
      await dialog.getByRole("button", { name: label, exact: true }).click();
    };
    await confirm("Invite");
    const row = page
      .getByRole("row")
      .filter({ hasText: "partial@example.test" });
    await expect(row).toContainText("Mismatch");
    await expect(
      page.getByText("invite · partial@example.test · viewer · pending"),
    ).toBeVisible();
    await confirm("Retry");
    await expect(row).toContainText("Consistent");
    await expect(row).toContainText("viewer");
    await confirm("Remove");
    await expect(row).toContainText("disabled");
    await expect(row).toContainText("absent");
    await confirm("Invite");
    await expect(row).toContainText("Consistent");
    await expect(row).toContainText("viewer");
    await page.getByRole("tab", { name: "Activity" }).click();
    await expect(
      page.getByRole("tabpanel", { name: "Activity" }),
    ).toBeVisible();
    await expect(page.getByText("partial@example.test")).toHaveCount(0);
  } finally {
    await context.close();
    await controls.close();
  }
});

test("RS280 synthetic guest logs a clip and both old browser sessions stay refused after reinvite", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all(
    Array.from({ length: 5 }, () =>
      browser.newContext({ ignoreHTTPSErrors: true }),
    ),
  );
  const [producerContext, guestContext, secondGuest, otherContext, freshGuest] =
    contexts;
  try {
    const producer = await signIn(producerContext!, "producer280");
    await createProjectInUi(producer, "RS280 disposable");
    const projects = await json<Array<{ id: string; name: string }>>(
      await api(producerContext!, "/cloud-api/api/projects"),
    );
    const projectId = projects.find(
      (project) => project.name === "RS280 disposable",
    )!.id;
    const subject = `cognito:${peopleFixture.issuer}#${peopleFixture.subjects.guest280}`;
    const operator = async (
      action: "inspect" | "grant" | "remove",
      revision?: string,
    ) => {
      return (await requestPeopleCatalog(
        peopleFixture.operatorPort,
        peopleFixture.operatorToken,
        {
          action,
          projectId,
          subject,
          issuer: peopleFixture.issuer,
          publicOrigin: peopleFixture.publicOrigin,
          protocol: peopleFixture.protocol,
          producerSubject: `cognito:${peopleFixture.issuer}#${peopleFixture.subjects.producer280}`,
          ...(revision === undefined
            ? {}
            : { expectedRevision: revision, role: "researcher" }),
        },
      )) as {
        revision: string;
        generation: number;
        disabled: boolean;
        version: number | null;
      };
    };
    const initial = await operator("inspect");
    const invited = await operator("grant", initial.revision);
    expect(invited.disabled).toBe(false);
    expect(invited.version).toBeGreaterThan(0);
    const guest = await signIn(guestContext!, "guest280");
    const guest2 = await signIn(secondGuest!, "guest280");
    await signIn(otherContext!, "other280");
    const { sourceId } = await json<{ sourceId: string }>(
      await api(
        producerContext!,
        `/__fixture/projects/${projectId}/transcript`,
        "POST",
      ),
    );
    await openProjectInUi(guest, projectId);
    await openCaptureSource(guest, projectId, sourceId);
    await saveCaptureRange(guest, projectId, sourceId);
    await expect(guest.getByText(/Logged to RS280 disposable/)).toBeVisible();
    const clipsPath = `/cloud-api/api/projects/${projectId}/clips`;
    const clip = await json<Array<{ id: string }>>(
      await api(producerContext!, clipsPath),
    );
    expect(clip).toHaveLength(1);
    const removed = await operator("remove", invited.revision);
    expect(removed).toMatchObject({ disabled: true, version: null });
    expect(removed.generation).toBeGreaterThan(invited.generation);
    const requestStatus = (page: import("@playwright/test").Page) =>
      page.evaluate((path) => fetch(path).then((r) => r.status), clipsPath);
    expect(await requestStatus(guest)).toBe(401);
    expect(await requestStatus(guest2)).toBe(401);
    expect((await session(otherContext!)).authenticated).toBe(true);
    const reinvited = await operator("grant", removed.revision);
    expect(reinvited.disabled).toBe(false);
    expect(reinvited.version).toBeGreaterThan(invited.version!);
    expect(reinvited.generation).toBeGreaterThan(removed.generation);
    expect(await requestStatus(guest)).toBe(401);
    expect(await requestStatus(guest2)).toBe(401);
    const fresh = await signIn(freshGuest!, "guest280");
    expect(await requestStatus(fresh)).toBe(200);
    expect(
      await json<Array<{ id: string }>>(await api(freshGuest!, clipsPath)),
    ).toEqual(clip);
    expect((await session(producerContext!)).authenticated).toBe(true);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

// Run with the default fixture and VERA1047_BROWSER_DISCORD=1 to exercise
// both real account menu branches, not a separate duplicate admin menu.
test("1171 host admin opens downtime from the VERA account menu", async ({
  browser,
}, testInfo) => {
  const viewport = { width: 760, height: 768 };
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport,
  });
  const memberContext = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport,
  });
  try {
    const page = await signIn(context, "alice");
    const member = await signIn(memberContext, "bob");
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "1171 synthetic account menu",
      }),
    );
    // A project owner is not necessarily the host administrator.
    const memberProject = await json<{ id: string }>(
      await api(memberContext, "/cloud-api/api/projects", "POST", {
        name: "1171 synthetic member-owned project",
      }),
    );
    await page.reload();
    await member.reload();
    const check = async (current: Page, canManage: boolean, view: string) => {
      const trigger = current.locator("[data-acct-btn]");
      const menu = current.getByRole("menu", { name: "Account" });
      const item = menu.locator("[data-acct-downtime]");
      const dialog = current.getByRole("dialog", {
        name: "Planned downtime notice",
      });
      const within = async (locator: Locator) => {
        const rect = await locator.boundingBox();
        const size = current.viewportSize()!;
        expect(rect).not.toBeNull();
        expect(rect!.x).toBeGreaterThanOrEqual(0);
        expect(rect!.y).toBeGreaterThanOrEqual(0);
        expect(rect!.x + rect!.width).toBeLessThanOrEqual(size.width);
        expect(rect!.y + rect!.height).toBeLessThanOrEqual(size.height);
      };
      await expect(trigger).toHaveCount(1);
      await expect(
        current.getByRole("button", { name: "Account options" }),
      ).toHaveCount(0);
      await expect(
        current.locator(".planned-downtime-account, .session-panel"),
      ).toHaveCount(0);
      await trigger.focus();
      await current.keyboard.press("Enter");
      await expect(menu).toHaveCount(1);
      await expect(
        menu.getByRole("menuitem", { name: /^Sign out/ }),
      ).toBeVisible();
      await expect(
        menu.getByRole("menuitem", { name: "Your settings" }),
      ).toHaveCount(1);
      await within(menu);
      expect(
        await current.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(current.viewportSize()!.width);
      if (!canManage) {
        await expect(item).toHaveCount(0);
        await current.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        return;
      }
      await expect(item).toBeVisible();
      for (const size of [
        { width: 1280, height: 800 },
        { width: 1024, height: 768 },
        viewport,
      ]) {
        await current.setViewportSize(size);
        await within(menu);
        await expect(item).toBeVisible();
        await testInfo.attach(
          `1171-${view}-menu-${size.width}x${size.height}`,
          {
            body: await current.screenshot(),
            contentType: "image/png",
          },
        );
      }
      // Sign out remains last; move up to the downtime item in either branch.
      await current.keyboard.press("End");
      await expect(
        menu.getByRole("menuitem", { name: /^Sign out/ }),
      ).toBeFocused();
      await current.keyboard.press("ArrowUp");
      await expect(item).toBeFocused();
      await current.keyboard.press("Enter");
      await expect(menu).toHaveCount(0);
      await expect(dialog).toBeVisible();
      const message = dialog.getByLabel("Message");
      await expect(message).toBeFocused();
      await within(dialog);
      for (const size of [
        { width: 1280, height: 800 },
        { width: 1024, height: 768 },
        { width: 760, height: 400 },
        viewport,
      ]) {
        await current.setViewportSize(size);
        await within(dialog);
        await dialog
          .getByRole("button", { name: "Show notice" })
          .scrollIntoViewIfNeeded();
        await within(dialog.getByRole("button", { name: "Show notice" }));
        await testInfo.attach(
          `1171-${view}-dialog-${size.width}x${size.height}`,
          {
            body: await current.screenshot(),
            contentType: "image/png",
          },
        );
      }
      // Reject the synthetic write at the browser boundary; the draft stays
      // open and no actual host state is touched.
      let writes = 0;
      const routePattern = "**/cloud-api/api/planned-downtime";
      await current.route(routePattern, async (route) => {
        expect(route.request().method()).toBe("PUT");
        writes++;
        await route.fulfill({
          status: 409,
          json: { error: "fixture rejection" },
        });
      });
      try {
        await message.fill("1171 synthetic failure");
        await dialog
          .getByLabel("Show until")
          .fill(new Date(Date.now() + 3600000).toISOString());
        await dialog.getByRole("button", { name: "Show notice" }).click();
        await expect(dialog.getByRole("alert")).toContainText(
          "Unable to update",
        );
        await expect(message).toHaveValue("1171 synthetic failure");
        await expect(
          dialog.getByRole("button", { name: "Show notice" }),
        ).toBeEnabled();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(trigger).toBeFocused();
        expect(writes).toBe(1);
      } finally {
        await current.unroute(routePattern);
      }
      await trigger.click();
      await item.click();
      await expect(dialog).toBeVisible();
      await current.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    };
    await check(page, true, "projects");
    await check(member, false, "member-projects");
    await openProjectInUi(page, project.id);
    await openProjectInUi(member, memberProject.id);
    await check(page, true, "project");
    await check(member, false, "member-project");
  } finally {
    await context.close();
    await memberContext.close();
  }
});

const accessListPath = "/cloud-api/api/projects";
const noAccessHeading = "You don’t have access to this project";

function watchLinkedReads(page: Page, projectId: string) {
  const prefix = `${accessListPath}/${projectId}`;
  const reads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      (path === prefix || path.startsWith(prefix + "/")) &&
      path !== prefix + "/my-membership"
    )
      reads.push(path);
  });
  return reads;
}

async function expectNeutralLink(
  page: Page,
  reads: string[],
  name: string,
  noHeader = false,
) {
  // The page has the VERA header outside a project (#800), or none at all
  // (sign-in, and the quiet loading page of #1316), and none of the header's
  // project parts: title, switcher, tabs, role or settings gear.
  const header = page.locator("[data-product-nav]");
  if (noHeader) await expect(header).toHaveCount(0);
  else {
    await expect(header.getByRole("heading")).toHaveText(["Projects"]);
    await expect(header).not.toContainText(name);
  }
  await expect(
    page.locator(
      "[data-toptitle], [data-restab], [data-gear], [data-chip], [data-topstatus]",
    ),
  ).toHaveCount(0);
  await expect(page.getByLabel("Target project")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Research" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("heading", { name: "Transcription queue" }),
  ).toHaveCount(0);
  await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  await expect(
    page.getByText("Synthetic browser transcript", { exact: true }),
  ).toHaveCount(0);
  expect(reads).toEqual([]);
}

for (const allowed of [false, true]) {
  for (const delayed of ["membership", "list"] as const) {
    test(`RS-DF-10 linked workspace waits for delayed ${allowed ? "allowed" : "denied"} ${delayed}`, async ({
      browser,
    }) => {
      const owner = await browser.newContext({ ignoreHTTPSErrors: true });
      const outsider = await browser.newContext({ ignoreHTTPSErrors: true });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await (await signIn(owner, "alice")).close();
        const name = `Delayed access ${crypto.randomUUID()}`;
        const project = await json<{ id: string }>(
          await api(owner, accessListPath, "POST", { name }),
        );
        const { sourceId } = await json<{ sourceId: string }>(
          await api(
            owner,
            `/__fixture/projects/${project.id}/transcript`,
            "POST",
          ),
        );
        if (!allowed) {
          await (await signIn(outsider, "bob")).close();
          await json(
            await api(outsider, accessListPath, "POST", {
              name: `Own access project ${crypto.randomUUID()}`,
            }),
          );
        }
        const page = await (allowed ? owner : outsider).newPage();
        await page.route("https://www.youtube.com/**", (route) =>
          route.abort(),
        );
        const membershipPath = `${accessListPath}/${project.id}/my-membership`;
        const targetReads = watchLinkedReads(page, project.id);
        const delayedPath =
          delayed === "membership" ? membershipPath : accessListPath;
        const firstPath =
          delayed === "membership" ? accessListPath : membershipPath;
        let intercepted!: () => void;
        const requested = new Promise<void>((resolve) => {
          intercepted = resolve;
        });
        await page.route(
          `**${delayedPath}`,
          async (route) => {
            const response = await route.fetch();
            expect(response.status()).toBe(
              delayed === "membership" && !allowed ? 403 : 200,
            );
            intercepted();
            await held;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        const firstResponse = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === firstPath &&
            response.request().method() === "GET",
        );
        const receipt = `/?projectId=${project.id}&sourceId=${sourceId}`;
        await page.goto(receipt, { waitUntil: "domcontentloaded" });
        await requested;
        const first = await firstResponse;
        expect(first.status()).toBe(delayed === "list" && !allowed ? 403 : 200);
        await first.finished();
        await expect(
          page.getByText("Loading project…", { exact: true }),
        ).toBeVisible();
        await expectNeutralLink(page, targetReads, name, true);
        release();
        if (allowed) {
          await expect(page.locator("[data-toptitle]")).toHaveText(name);
          await expect(
            page
              .getByText("Synthetic browser transcript", { exact: true })
              .first(),
          ).toBeVisible();
          await expect(page).toHaveURL(
            new RegExp(`/p/${project.id}/research\\?sourceId=${sourceId}$`),
          );
          expect(
            targetReads.some((path) => path.endsWith(`/sources/${sourceId}`)),
          ).toBe(true);
        } else {
          await expect(
            page.getByRole("heading", { name: noAccessHeading }),
          ).toBeVisible();
          expect(targetReads).toEqual([]);
          if (delayed === "list") {
            const createdName = `Created after delayed list ${crypto.randomUUID()}`;
            await page.locator("[data-newp-btn]").click();
            const dialog = page.getByRole("dialog", { name: "New project" });
            await dialog.locator("[data-np-name]").fill(createdName);
            await dialog.getByRole("button", { name: "Create" }).click();
            await expect(page.locator("[data-toptitle]")).toHaveText(
              createdName,
            );
            const own = await json<{ id: string; name: string }[]>(
              await api(outsider, accessListPath),
            );
            expect(own.some((entry) => entry.name === createdName)).toBe(true);
          } else {
            const own = await json<{ id: string; name: string }[]>(
              await api(outsider, accessListPath),
            );
            await page
              .getByRole("button", { name: "Go to your projects" })
              .click();
            await expect(page.locator("[data-toptitle]")).toHaveCount(0);
            await expect(
              page.locator(`[data-prow="${own[0]!.id}"]`),
            ).toContainText(own[0]!.name);
          }
          // Never the refused project; a project they just made has its own address.
          await expect(page).not.toHaveURL(
            new RegExp(`projectId=|sourceId=|${project.id}`),
          );
          expect(targetReads).toEqual([]);
        }
      } finally {
        release();
        await owner.close();
        await outsider.close();
      }
    });
  }
}

test("1316 a slow project address shows only the loading page until the project", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const checks = [deferred(), deferred(), deferred()];
  const [sessionCheck, accessCheck, admissionCheck] = checks;
  try {
    await (await signIn(context, "alice")).close();
    const name = `Slow open ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", { name }),
    );
    const page = await context.newPage();
    // Every session read waits, however often it is asked.
    await page.route("**/cloud-api/api/session", async (route) => {
      await sessionCheck!.promise;
      await route.continue();
    });
    // The first read is the link's access check, the next one the admission.
    let reads = 0;
    await page.route(
      `**${accessListPath}/${project.id}/my-membership`,
      async (route) => {
        const check = ++reads === 1 ? accessCheck! : admissionCheck!;
        await check.promise;
        await route.continue();
      },
    );
    await page.goto(`/p/${project.id}/research`, {
      waitUntil: "domcontentloaded",
    });
    const status = page.getByRole("status");
    const logo = page.locator(".project-loading");
    const expectQuiet = async () => {
      await expect(
        status.filter({ hasText: "Loading project…" }),
      ).toBeVisible();
      // In the middle of the window throughout, with or without the header
      // and the ways out.
      const box = await logo.getByRole("status").evaluate((node) => {
        const content = document.createRange();
        content.selectNodeContents(node);
        return content.getBoundingClientRect().toJSON() as DOMRect;
      });
      const size = page.viewportSize()!;
      expect(
        Math.abs(box.x + box.width / 2 - size.width / 2),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(box.y + box.height / 2 - size.height / 2),
      ).toBeLessThanOrEqual(1);
      await expect(page.getByText("Sign in to VERA")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Projects" })).toHaveCount(
        0,
      );
      await expect(page.getByText("Load video")).toHaveCount(0);
      await expect(page.locator("#video-url")).toHaveCount(0);
    };
    await expectQuiet();
    await expect(page.locator("[data-toptitle]")).toHaveCount(0);
    // The same element through all three checks: one announcement.
    await logo.evaluate((node) => node.setAttribute("data-first", ""));
    sessionCheck!.release();
    await expect.poll(() => reads).toBe(1);
    await expectQuiet();
    await expect(page.locator("[data-toptitle]")).toHaveCount(0);
    await expect(logo).toHaveAttribute("data-first", "");
    // However long the check takes, no other screen comes in between.
    await expect(logo.getByRole("button", { name: "Sign out" })).toBeVisible({
      timeout: 15_000,
    });
    await expectQuiet();
    await expect(page.locator("[data-toptitle]")).toHaveCount(0);
    await expect(logo).toHaveAttribute("data-first", "");
    accessCheck!.release();
    await expect.poll(() => reads).toBeGreaterThan(1);
    await expect(page.locator("[data-toptitle]")).toHaveText(name);
    await expectQuiet();
    await expect(logo).toHaveAttribute("data-first", "");
    admissionCheck!.release();
    await expect(logo).toHaveCount(0);
    await expect(page.locator(".research-project")).toBeVisible();
  } finally {
    for (const check of checks) check.release();
    await context.close();
  }
});

test("RS-DF-10 linked refusal is identical for existing and nonexistent projects", async ({
  browser,
}) => {
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const outsider = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await signIn(owner, "alice");
    const name = `Private access ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(owner, accessListPath, "POST", { name }),
    );
    await (await signIn(outsider, "bob")).close();
    const page = await outsider.newPage();
    const screens: string[] = [];
    const denials: unknown[] = [];
    for (const id of [project.id, crypto.randomUUID()]) {
      const reads = watchLinkedReads(page, id);
      const response = page.waitForResponse(
        `**${accessListPath}/${id}/my-membership`,
      );
      await page.goto(`/?projectId=${id}&sourceId=${crypto.randomUUID()}`);
      const result = await response;
      expect(result.status()).toBe(403);
      denials.push(await result.json());
      await expect(
        page.getByRole("heading", { name: noAccessHeading }),
      ).toBeVisible();
      await expect(page.getByText(/You’re signed in as bob \(@/)).toBeVisible();
      screens.push(await page.locator("main").innerText());
      await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      expect(reads).toEqual([]);
    }
    expect(screens[0]).toBe(screens[1]);
    expect(denials[0]).toEqual(denials[1]);
  } finally {
    await owner.close();
    await outsider.close();
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`800 access check pages use the VERA header and card at ${viewport.width}x${viewport.height}`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
    });
    try {
      await (await signIn(context, "alice")).close();
      const page = await context.newPage();
      const id = crypto.randomUUID();
      const held = deferred();
      await page.route(
        `**${accessListPath}/${id}/my-membership`,
        async (route) => {
          await held.promise;
          await route.fulfill({
            status: 503,
            json: { error: { code: "unavailable" } },
          });
        },
      );
      const card = page.locator("main [data-access-check]");
      // The same header and card as "You don't have access to this project".
      const expectStyled = async () => {
        await expect(page.locator("[data-acct-btn]")).toBeVisible();
        await expect(page.locator("[data-newp-btn]")).toBeHidden();
        await expect(page.getByText("Research workspace")).toHaveCount(0);
        await expect(card.getByRole("heading")).toHaveCSS("font-size", "21px");
        const box = (await card.boundingBox())!;
        expect(box.width).toBeLessThanOrEqual(480);
        expect(
          Math.abs(box.x + box.width / 2 - viewport.width / 2),
        ).toBeLessThanOrEqual(1);
        await expect(page.locator("body")).not.toContainText(id);
      };
      await page.goto(`/?projectId=${id}&sourceId=${crypto.randomUUID()}`);
      await expect(page.getByRole("status")).toHaveText("Loading project…");
      await expect(page.locator("[data-product-nav]")).toHaveCount(0);
      // A check this slow adds the ways out to the same page (#1316).
      await expect(
        page.locator(".project-loading").getByRole("button"),
      ).toHaveText(["Go to your projects", "Sign out"], { timeout: 15_000 });
      await expect(page.getByRole("status")).toHaveText("Loading project…");
      await expect(card).toHaveCount(0);

      held.release();
      const retry = card.getByRole("button", { name: "Retry", exact: true });
      const home = card.getByRole("button", {
        name: "Go to your projects",
        exact: true,
      });
      await expect(page.getByRole("alert")).toHaveText(
        "Unable to check project access. Please retry.",
      );
      await expectStyled();
      const [retryBox, homeBox] = [
        (await retry.boundingBox())!,
        (await home.boundingBox())!,
      ];
      expect(homeBox.x - (retryBox.x + retryBox.width)).toBeGreaterThanOrEqual(
        8,
      );
      for (const button of [retry, home]) {
        await expect(button).toHaveCSS("height", "30px");
        await expect(button).toHaveCSS("border-radius", "6px");
      }

      // Both buttons work by keyboard.
      const again = page.waitForRequest(
        `**${accessListPath}/${id}/my-membership`,
      );
      await retry.focus();
      await page.keyboard.press("Enter");
      await again;
      await expect(home).toBeVisible();
      await retry.focus();
      await page.keyboard.press("Tab");
      await expect(home).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL("/");
      await expect(
        page.getByRole("main", { name: "Your projects" }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });
}

for (const failure of ["membership", "list", "missing list entry"] as const) {
  test(`RS-DF-10 linked ${failure} failure stays neutral and retries`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      await (await signIn(context, "alice")).close();
      const page = await context.newPage();
      const name = `Retry access ${crypto.randomUUID()}`;
      const project = await json<{ id: string }>(
        await api(context, accessListPath, "POST", { name }),
      );
      const { sourceId } = await json<{ sourceId: string }>(
        await api(
          context,
          `/__fixture/projects/${project.id}/transcript`,
          "POST",
        ),
      );
      await page.route("https://www.youtube.com/**", (route) => route.abort());
      const reads = watchLinkedReads(page, project.id);
      const path =
        failure === "membership"
          ? `${accessListPath}/${project.id}/my-membership`
          : accessListPath;
      await page.route(
        `**${path}`,
        async (route) => {
          if (failure === "missing list entry") {
            const response = await route.fetch();
            expect(response.ok()).toBeTruthy();
            const projects = (await response.json()) as { id: string }[];
            await route.fulfill({
              response,
              json: projects.filter((entry) => entry.id !== project.id),
            });
          } else {
            await route.fulfill({
              status: 503,
              json: { error: { code: "unavailable" } },
            });
          }
        },
        { times: 1 },
      );
      await page.goto(`/?projectId=${project.id}&sourceId=${sourceId}`);
      await expect(page.getByRole("alert")).toHaveText(
        "Unable to check project access. Please retry.",
      );
      await expect(
        page.getByRole("heading", { name: noAccessHeading }),
      ).toHaveCount(0);
      await expectNeutralLink(page, reads, name);
      // The retry is held, so the page it waits on can be seen (#1316).
      const again = deferred();
      await page.route(
        `**${path}`,
        async (route) => {
          await again.promise;
          await route.continue();
        },
        { times: 1 },
      );
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(page.getByRole("status")).toHaveText("Loading project…");
      await expect(page.locator(".project-loading")).toBeVisible();
      await expect(page.locator("[data-access-check]")).toHaveCount(0);
      again.release();
      await expect(page.locator("[data-toptitle]")).toHaveText(name);
      await expect(
        page.getByText("Synthetic browser transcript", { exact: true }).first(),
      ).toBeVisible();
      await expect(page).toHaveURL(
        new RegExp(`/p/${project.id}/research\\?sourceId=${sourceId}$`),
      );
    } finally {
      await context.close();
    }
  });
}

// Hold already-received responses in the browser, not just the network. The
// application may abort its request, but a transport that has already resolved
// can still deliver the old result. Exercise that race without replacing real
// server membership/list data or depending on timers.
type HeldLinkResponses = {
  received: { path: string; status: number }[];
  released: number;
  release(): void;
};

async function holdFirstLinkResponses(page: Page, membershipPath: string) {
  await page.addInitScript(
    ({ membershipPath, listPath }) => {
      const realFetch = window.fetch.bind(window);
      const seen = new Set<string>();
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const held: HeldLinkResponses = { received: [], released: 0, release };
      Object.assign(window, { heldLinkResponses: held });
      window.fetch = async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          location.href,
        );
        const path = url.pathname;
        if (
          url.origin !== location.origin ||
          (path !== membershipPath && path !== listPath) ||
          seen.has(path) ||
          (init?.method ?? "GET") !== "GET"
        )
          return realFetch(input, init);
        seen.add(path);
        // Intentionally detach only these two already-in-flight requests from
        // AbortSignal, so the scope/abort checks must reject obsolete replies.
        const response = await realFetch(input, { ...init, signal: null });
        held.received.push({ path, status: response.status });
        await wait;
        held.released++;
        return response;
      };
    },
    { membershipPath, listPath: accessListPath },
  );
}

async function releaseOldLinkResponses(page: Page) {
  await page.evaluate(() => {
    const held = (window as unknown as { heldLinkResponses: HeldLinkResponses })
      .heldLinkResponses;
    held.release();
  });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { heldLinkResponses: HeldLinkResponses })
            .heldLinkResponses.released,
      ),
    )
    .toBe(2);
  // Let the response body handlers and React render run before asserting
  // the new session's screen. This is not a delay used to order network I/O.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

for (const sameActor of [true, false]) {
  test(`RS-DF-10 linked late replies cannot replace ${sameActor ? "a renewed session for the same target" : "another member's selected project"}`, async ({
    browser,
  }) => {
    const oldContext = await browser.newContext({ ignoreHTTPSErrors: true });
    const newContext = await browser.newContext({ ignoreHTTPSErrors: true });
    let releaseCurrent!: () => void;
    const holdCurrent = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    try {
      await (await signIn(oldContext, "alice")).close();
      const page = await oldContext.newPage();
      const name = `Old linked project ${crypto.randomUUID()}`;
      const project = await json<{ id: string }>(
        await api(oldContext, accessListPath, "POST", { name }),
      );
      const { sourceId } = await json<{ sourceId: string }>(
        await api(
          oldContext,
          `/__fixture/projects/${project.id}/transcript`,
          "POST",
        ),
      );
      await (await signIn(newContext, sameActor ? "alice" : "bob")).close();
      if (!sameActor) {
        await json(
          await api(newContext, accessListPath, "POST", {
            name: `New session project ${crypto.randomUUID()}`,
          }),
        );
      }
      const own = await json<{ id: string; name: string }[]>(
        await api(newContext, accessListPath),
      );
      const oldSession = await session(oldContext);
      const newSession = await session(newContext);
      expect(newSession.csrfToken).not.toBe(oldSession.csrfToken);
      const membershipPath = `${accessListPath}/${project.id}/my-membership`;
      await page.route("https://www.youtube.com/**", (route) => route.abort());
      const reads = watchLinkedReads(page, project.id);
      await holdFirstLinkResponses(page, membershipPath);
      let secondMembershipRequested!: () => void;
      const secondMembership = new Promise<void>((resolve) => {
        secondMembershipRequested = resolve;
      });
      if (sameActor) {
        let membershipReads = 0;
        await page.route(`**${membershipPath}`, async (route) => {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          if (++membershipReads === 2) {
            secondMembershipRequested();
            await holdCurrent;
          }
          await route.fulfill({ response });
        });
      } else {
        // A late 401 from the old request must not sign out the new account.
        // The old list is still a real successful list for the previous user.
        await page.route(
          `**${membershipPath}`,
          (route) =>
            route.fulfill({
              status: 401,
              json: { error: { code: "unauthorized" } },
            }),
          { times: 1 },
        );
      }
      await page.goto(`/?projectId=${project.id}&sourceId=${sourceId}`, {
        waitUntil: "domcontentloaded",
      });
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { heldLinkResponses: HeldLinkResponses })
                .heldLinkResponses.received.length,
          ),
        )
        .toBe(2);
      const pending = page
        .getByRole("status")
        .filter({ hasText: /^Loading project…$/ });
      const expectPending = async () => {
        await expect(pending).toBeVisible();
        await expectNeutralLink(page, reads, name, true);
      };
      await expectPending();
      // Replace only synthetic test session cookies; do not navigate/reload
      // the page. The real focus-triggered session read observes the change.
      await oldContext.addCookies(await newContext.cookies());
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      if (sameActor) {
        await secondMembership;
        await releaseOldLinkResponses(page);
        await expectPending();
        releaseCurrent();
        await expect(page.locator("[data-toptitle]")).toHaveText(name);
        await expect(
          page
            .getByText("Synthetic browser transcript", { exact: true })
            .first(),
        ).toBeVisible();
      } else {
        await expect(signedInAs(page, "bob")).toBeVisible();
        await expect(page.locator("[data-toptitle]")).toHaveCount(0);
        await expect(page.locator(`[data-prow="${own[0]!.id}"]`)).toContainText(
          own[0]!.name,
        );
        await releaseOldLinkResponses(page);
        await expect(signedInAs(page, "bob")).toBeVisible();
        await expect(page.locator("[data-toptitle]")).toHaveCount(0);
        await expect(page.locator(`[data-prow="${own[0]!.id}"]`)).toContainText(
          own[0]!.name,
        );
        await expect(page.getByText(name, { exact: true })).toHaveCount(0);
        expect(reads).toEqual([]);
      }
    } finally {
      releaseCurrent();
      await oldContext.close();
      await newContext.close();
    }
  });
}

test("RS-DF-10 linked current session expiration does not render a refusal", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await (await signIn(context, "alice")).close();
    const page = await context.newPage();
    const name = `Expired access ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", { name }),
    );
    const reads = watchLinkedReads(page, project.id);
    let expired = false;
    // After the 401, the authoritative session re-check reports the session
    // ended (#514), so the page shows sign-in, never a project refusal.
    await page.route("**/cloud-api/api/session", (route) =>
      expired
        ? route.fulfill({ json: { authenticated: false, registered: false } })
        : route.continue(),
    );
    await page.route(
      `**${accessListPath}/${project.id}/my-membership`,
      (route) => {
        expired = true;
        return route.fulfill({
          status: 401,
          json: { error: { code: "unauthorized" } },
        });
      },
      { times: 1 },
    );
    await page.goto(
      `/?projectId=${project.id}&sourceId=${crypto.randomUUID()}`,
    );
    await expect(
      page.getByRole("button", { name: "Sign in again" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: noAccessHeading }),
    ).toHaveCount(0);
    await expectNeutralLink(page, reads, name, true);
  } finally {
    await context.close();
  }
});

// Every r7 Project settings navigation entry, in Tab order.
const SETTINGS_NAV = [
  "members",
  "general",
  "paid",
  "svc-asr",
  "svc-mt",
  "svc-tts",
  "limit",
  "transcripts",
  "script",
  "keywords",
  "presenter",
  "pace",
  "cutwarn",
  "video",
  "fmt",
  "voice",
  "trlist",
  "trans",
  "tpl",
  "wot",
  "images",
  "bars",
  "grade",
  "color",
  "delivery",
  "drive",
  "presets",
];

const settingsNav = (panel: Locator) =>
  SETTINGS_NAV.map((id) =>
    panel.locator(`[data-set-nav="${id}"], [data-set-sub="${id}"]`),
  );

// Use real sequential keyboard focus and explicit expected controls at both wrap boundaries.
async function cycleDialogKeys(page: Page, controls: Locator[]) {
  await expect(controls[0]!).toBeFocused();
  for (const control of [...controls.slice(1), controls[0]!]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
  }
  for (const control of [...controls.slice(1).reverse(), controls[0]!]) {
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
  }
}

// Record real pane geometry rather than normalizing away a horizontal shift.
// The roster may scroll vertically; keyboard or pointer focus must not pan it sideways.
async function expectMembersPaneWidth(panel: Locator, stage: string) {
  const geometry = await panel.locator("[data-scroll]").evaluate((pane) => {
    const style = getComputedStyle(pane);
    const rect = pane.getBoundingClientRect();
    return {
      clientWidth: pane.clientWidth,
      scrollWidth: pane.scrollWidth,
      scrollLeft: pane.scrollLeft,
      scrollTop: pane.scrollTop,
      gridTemplateColumns: style.gridTemplateColumns,
      content: [...pane.children].map((child) => {
        const box = child.getBoundingClientRect();
        return { x: box.x - rect.x, width: box.width };
      }),
    };
  });
  await test.info().attach(`Members pane ${stage}`, {
    body: JSON.stringify(geometry, null, 2),
    contentType: "application/json",
  });
  expect(geometry.scrollLeft, stage).toBe(0);
  expect(geometry.scrollWidth, stage).toBeLessThanOrEqual(
    geometry.clientWidth + 1,
  );
}

for (const { width, height } of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`#632 Members first invite and keyboard at ${width}x${height}`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
    });
    try {
      const page = await signIn(context, "alice");
      const project = await json<{ id: string }>(
        await api(context, accessListPath, "POST", {
          name: `First invite ${width} ${randomUUID().slice(0, 8)}`,
        }),
      );
      const base = `${accessListPath}/${project.id}`;
      await page.reload();
      await openProjectInUi(page, project.id);
      const panel = await openMembers(page);
      await expect(panel.locator("[data-mem-summary]")).toHaveText(
        "Only you so far. Invite someone by email.",
      );
      await expect(panel.locator("[data-mem-row]")).toHaveCount(1);
      await expect(panel.locator("[data-mem-name]")).toHaveText("alice (you)");
      await expect(panel.locator("[data-mem-email]")).toHaveText(
        "alice@example.test",
      );
      await expect(panel.locator("[data-mem-right]")).toHaveText(
        "Owner · can’t be removed or demoted",
      );
      await expect(
        panel.locator("[data-mem-role], [data-mem-menu-btn]"),
      ).toHaveCount(0);
      await expect(panel.getByText("Invitation pending")).toHaveCount(0);
      await expect(panel.getByLabel("Email address to invite")).toHaveValue("");
      await expect(panel.getByLabel("Role for the invitation")).toHaveValue(
        "R",
      );
      // Nobody can take ownership: both are disabled, and dimmed as r7 draws them.
      for (const control of ["[data-own-pick]", "[data-own-go]"]) {
        await expect(panel.locator(control)).toBeDisabled();
        await expect(panel.locator(control)).toHaveCSS(
          "color",
          "rgb(123, 130, 140)",
        );
        await expect(panel.locator(control)).toHaveCSS(
          "background-color",
          "rgb(23, 26, 32)",
        );
        await expect(panel.locator(control)).toHaveCSS("cursor", "not-allowed");
      }
      await expect(panel.locator("[data-own-pick]")).toContainText(
        "No other Producers",
      );
      await expect(panel).toBeInViewport({ ratio: 1 });
      await expectMembersPaneWidth(panel, "first invite before tab cycle");
      const close = panel.locator("[data-set-close]");
      await cycleDialogKeys(page, [
        close,
        ...settingsNav(panel),
        panel.getByLabel("Email address to invite"),
        panel.getByLabel("Role for the invitation"),
        panel.getByRole("button", { name: "Invite", exact: true }),
        panel.locator("[data-otj-box]"),
      ]);
      await expectMembersPaneWidth(panel, "first invite after tab cycle");
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(page.locator("[data-gear]")).toBeFocused();
      expect(
        await json<Member[]>(await api(context, base + "/members")),
      ).toEqual([
        expect.objectContaining({ role: "owner", displayName: "alice" }),
      ]);
      expect(await json(await api(context, base + "/invitations"))).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test(`#632 Members real refusal and self confirmations at ${width}x${height}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const contexts = await Promise.all(
      ["owner", "producer", "editor"].map(() =>
        browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width, height },
        }),
      ),
    );
    const [ownerContext, producerContext, editorContext] = contexts as [
      BrowserContext,
      BrowserContext,
      BrowserContext,
    ];
    try {
      const owner = await signIn(ownerContext, "owner632");
      const producer = await signIn(producerContext, "producer632");
      const editor = await signIn(editorContext, "editor632");
      const name = `Members ${width} ${randomUUID().slice(0, 8)}`;
      const project = await json<{ id: string }>(
        await api(ownerContext, accessListPath, "POST", { name }),
      );
      const base = `${accessListPath}/${project.id}`;
      const membersPath = base + "/members";
      const invitationsPath = base + "/invitations";
      for (const [context, email, role] of [
        [producerContext, "producer632@example.test", "administrator"],
        [editorContext, "editor632@example.test", "editor"],
      ] as const) {
        const invitation = await json<{ id: string; version: number }>(
          await api(ownerContext, membersPath + "/by-email", "POST", {
            email,
            role,
            idempotencyKey: randomUUID(),
          }),
        );
        expect(
          (
            await api(
              context,
              "/cloud-api/api/project-invitations/" + invitation.id,
              "PATCH",
              {
                decision: "accept",
                expectedVersion: invitation.version,
                idempotencyKey: randomUUID(),
              },
            )
          ).status(),
        ).toBe(200);
      }
      const roster = await json<Member[]>(await api(ownerContext, membersPath));
      const invitations = await json(await api(ownerContext, invitationsPath));
      const self = roster.find((member) => member.role === "administrator")!;
      expect(self.displayName).toBe("producer632");
      const memberWrites: string[] = [];
      producer.on("request", (request) => {
        if (
          request.method() !== "GET" &&
          request.method() !== "HEAD" &&
          !isKeywordRead(request.url()) &&
          new URL(request.url()).pathname.startsWith(base + "/") &&
          !isOwnMark(request.url())
        )
          memberWrites.push(
            request.method() + " " + new URL(request.url()).pathname,
          );
      });
      for (const [page, identity] of [
        [owner, "Producer · Owner"],
        [producer, "Producer"],
      ] as const) {
        await page.reload();
        await openProjectInUi(page, project.id);
        const panel = await openMembers(page);
        await expect(
          panel.getByText("You: " + identity, { exact: true }),
        ).toBeVisible();
        await expect(panel.locator("[data-mem-summary]")).toHaveText(
          "3 members · 3 can write the script",
        );
        const email = panel.getByLabel("Email address to invite");
        const role = panel.getByLabel("Role for the invitation");
        const missing = `missing-${randomUUID()}@example.test`;
        await email.fill(missing);
        await role.selectOption("R");
        await expectMembersPaneWidth(panel, `${identity} before refusal`);
        const [refusal] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname === membersPath + "/by-email",
          ),
          panel.getByRole("button", { name: "Invite", exact: true }).click(),
        ]);
        expect(refusal.status()).toBe(404);
        expect(refusal.request().postDataJSON()).toMatchObject({
          email: missing,
          role: "researcher",
        });
        const error = panel.getByRole("alert");
        await expect(error).toHaveText(
          `There’s no VERA account for ${missing}, so no invitation was sent. Only alice can create VERA accounts. Ask alice, then invite again.`,
        );
        await expect(error).toBeInViewport({ ratio: 1 });
        await expectMembersPaneWidth(panel, `${identity} after refusal`);
        await expect(email).toHaveAttribute("aria-invalid", "true");
        await expect(email).toHaveAttribute("aria-describedby", "inv-err");
        await expect(email).toHaveValue(missing);
        await expect(role).toHaveValue("R");
        await expect(panel.locator("[data-mem-status]")).toHaveCount(0);
        await expect(panel.locator("[data-mem-row]")).toHaveCount(3);
        await expect(panel.getByText("Invitation pending")).toHaveCount(0);
        expect(await json(await api(ownerContext, membersPath))).toEqual(
          roster,
        );
        expect(await json(await api(ownerContext, invitationsPath))).toEqual(
          invitations,
        );
        await page.keyboard.press("Escape");
        await expect(panel).toHaveCount(0);
        await expect(page.locator("[data-gear]")).toBeFocused();
      }
      expect(memberWrites).toEqual(["POST " + membersPath + "/by-email"]);
      memberWrites.length = 0;
      const panel = await openMembers(producer);
      const pane = panel.locator("[data-scroll]");
      const row = panel.locator(`[data-mem-row="${self.userId}"]`);
      const role = row.getByLabel("Role for producer632");
      await expect(panel.locator("#inv-err")).toHaveCount(0);
      await expect(role).toHaveValue("P");
      const windowScroll = () =>
        producer.evaluate(() => [window.scrollX, window.scrollY]);
      const beforeScroll = await windowScroll();
      await expectMembersPaneWidth(panel, "before self confirmation");
      // Scroll the real pane and check each confirmation's controls rather
      // than merely asserting that the offscreen DOM exists.
      const confirm = panel.getByRole("group", {
        name: "Confirm",
        exact: true,
      });
      async function checkConfirmation(
        label: string,
        color: string,
        copy: string,
      ) {
        await expect(confirm).toHaveCount(1);
        await expect(row.locator("[data-mem-confirm] > span")).toHaveText(copy);
        await expect(role).toHaveValue("P");
        const ok = confirm.getByRole("button", { name: label, exact: true });
        const cancel = confirm.getByRole("button", {
          name: "Cancel",
          exact: true,
        });
        await cancel.scrollIntoViewIfNeeded();
        await expectMembersPaneWidth(panel, `${label} confirmation`);
        await expect(ok).toBeInViewport({ ratio: 1 });
        await expect(cancel).toBeInViewport({ ratio: 1 });
        await expect(ok).toHaveCSS("background-color", color);
        const bounds = await pane.boundingBox();
        const buttons = await cancel.boundingBox();
        expect(bounds).not.toBeNull();
        expect(buttons).not.toBeNull();
        expect(buttons!.y).toBeGreaterThanOrEqual(bounds!.y);
        expect(buttons!.y + buttons!.height).toBeLessThanOrEqual(
          bounds!.y + bounds!.height + 1,
        );
        expect(await windowScroll()).toEqual(beforeScroll);
        expect(memberWrites).toEqual([]);
        expect(await json(await api(ownerContext, membersPath))).toEqual(
          roster,
        );
        await ok.focus();
        await producer.keyboard.press("Tab");
        await expect(cancel).toBeFocused();
        await producer.keyboard.press("Enter");
        await expect(confirm).toHaveCount(0);
        await expect(role).toHaveValue("P");
        expect(memberWrites).toEqual([]);
      }
      await role.selectOption("E");
      await checkConfirmation(
        "Change my role",
        "rgb(196, 155, 80)",
        "Change your own role to Editor? You’ll no longer be able to manage members or change Producer-only settings. Another Producer would have to restore your role.",
      );
      const menu = row.getByRole("button", {
        name: "More actions for producer632",
      });
      // Inter has no ⋯; without synthesis its fallback is drawn too light.
      await expect(menu).toHaveCSS("font-synthesis-weight", "auto");
      await menu.click();
      await expectMembersPaneWidth(panel, "leave menu open");
      await row.getByRole("menuitem", { name: /Leave project/ }).click();
      await checkConfirmation(
        "Leave project",
        "rgb(42, 26, 28)",
        "Leave this project? You lose access at once. A Producer would have to add you again.",
      );
      await role.selectOption("E");
      await expect(confirm).toBeVisible();
      await producer.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(producer.locator("[data-gear]")).toBeFocused();
      const reopened = await openMembers(producer);
      await expect(reopened.locator("[data-mem-confirm]")).toHaveCount(0);
      await expect(reopened.getByLabel("Role for producer632")).toHaveValue(
        "P",
      );
      expect(memberWrites).toEqual([]);
      expect(await json(await api(ownerContext, membersPath))).toEqual(roster);
      expect(await json(await api(ownerContext, invitationsPath))).toEqual(
        invitations,
      );
      await editor.reload();
      await openProjectInUi(editor, project.id);
      const readerPanel = await openMembers(editor);
      await expect(readerPanel.getByText("You: Editor")).toBeVisible();
      await expect(readerPanel.locator("[data-mem-row]")).toHaveCount(3);
      await expect(
        readerPanel.locator(
          "[data-invite], [data-mem-role], [data-mem-menu-btn]",
        ),
      ).toHaveCount(0);
      await expect(readerPanel.locator("[data-mem-email]")).toHaveText([
        "",
        "",
        "",
      ]);
      const readerRoster = await json<Record<string, unknown>[]>(
        await api(editorContext, membersPath),
      );
      for (const member of readerRoster)
        expect(member).not.toHaveProperty("verifiedEmail");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });

  test(`RS-DF-10 dialog New project keyboard and name at ${width}x${height}`, async ({
    browser,
  }) => {
    const owner = await browser.newContext({ ignoreHTTPSErrors: true });
    const outsider = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      await signIn(owner, "alice");
      const project = await json<{ id: string }>(
        await api(owner, "/cloud-api/api/projects", "POST", {
          name: `Private to Alice ${width}`,
        }),
      );
      await (await signIn(outsider, "bob")).close();
      const ownName = `Bob's existing project ${width}`;
      await json(
        await api(outsider, accessListPath, "POST", { name: ownName }),
      );
      const page = await outsider.newPage();
      await page.setViewportSize({ width, height });
      const posts: unknown[] = [];
      page.on("request", (request) => {
        if (
          new URL(request.url()).pathname === accessListPath &&
          request.method() === "POST"
        )
          posts.push(request.postDataJSON());
      });
      const reads = watchLinkedReads(page, project.id);
      await page.goto(
        `/?projectId=${project.id}&sourceId=${crypto.randomUUID()}`,
      );
      await expect(
        page.getByRole("heading", {
          name: "You don’t have access to this project",
        }),
      ).toBeVisible();
      await expect(page.getByText(/You’re signed in as bob \(@/)).toBeVisible();
      // The page names neither the project nor anything in it.
      await expect(page.getByText(`Private to Alice ${width}`)).toHaveCount(0);
      const header = page.locator("[data-product-nav]");
      await expect(
        header.getByRole("heading", { name: "Projects" }),
      ).toBeVisible();
      await expect(header.locator("[data-topline2]")).toHaveCount(0);

      const trigger = page.locator("[data-newp-btn]");
      const dialog = page.getByRole("dialog", { name: "New project" });
      const name = dialog.locator("[data-np-name]");
      const description = dialog.locator("[data-np-desc]");
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      const create = dialog.getByRole("button", { name: "Create" });
      await trigger.click();
      await expect(dialog).toHaveAttribute("aria-modal", "true");
      await expect(name).toBeFocused();
      await expect(name).toHaveValue("");
      await expect(description).toHaveValue("");
      await expect(name).toHaveAttribute("aria-invalid", "false");
      await cycleDialogKeys(page, [name, description, cancel, create]);
      await name.fill("discard this draft");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await trigger.click();
      await expect(name).toHaveValue("");
      await expect(name).toBeFocused();
      await cancel.click();
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await trigger.click();
      await create.click();
      await expect(dialog.getByRole("alert")).toHaveText(
        "Enter a name for the project.",
      );
      await expect(name).toBeFocused();
      await expect(name).toHaveAttribute("aria-invalid", "true");
      await name.fill(" " + ownName.toUpperCase() + " ");
      await create.click();
      await expect(dialog.getByRole("alert")).toHaveText(
        `You already have a project called “${ownName.toUpperCase()}”. Choose a different name.`,
      );
      await expect(name).toBeFocused();

      const validName = `Bob ${width} `.padEnd(160, "x");
      const invalidName = validName + "x";
      await name.fill(invalidName);
      await description.fill("Started from a link.");
      await create.click();
      await expect(dialog.getByRole("alert")).toHaveText(
        "Enter a name of 160 characters or fewer.",
      );
      await expect(name).toHaveAttribute("aria-invalid", "true");
      await expect(name).toHaveAttribute("aria-describedby", "np-err");
      await expect(name).toBeFocused();
      await expect(name).toHaveValue(invalidName);
      await expect(description).toHaveValue("Started from a link.");
      expect(posts).toEqual([]);

      await name.fill(" " + validName + " ");
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      await expect(name).toHaveAttribute("aria-invalid", "false");
      await page.route(
        `**${accessListPath}`,
        async (route) => {
          expect(route.request().method()).toBe("POST");
          await route.fulfill({
            status: 500,
            json: { error: { message: "Synthetic failure" } },
          });
        },
        { times: 1 },
      );
      await create.click();
      await expect(dialog.locator("[data-np-failed]")).toBeVisible();
      await expect(name).toHaveValue(" " + validName + " ");
      await expect(description).toHaveValue("Started from a link.");
      await expect(name).toHaveAttribute("aria-invalid", "false");
      expect(posts).toHaveLength(1);
      await create.click();
      await expect(header.locator("[data-toptitle]")).toHaveText(validName);
      await expect(page).not.toHaveURL(
        new RegExp(`projectId=|sourceId=|${project.id}`),
      );
      expect(posts).toHaveLength(2);
      expect(posts[1]).toMatchObject({
        name: validName,
        description: "Started from a link.",
      });
      expect(reads).toEqual([]);
      const mine = await json<{ name: string; description: string }[]>(
        await api(outsider, "/cloud-api/api/projects"),
      );
      expect(mine.map((p) => [p.name, p.description])).toContainEqual([
        validName,
        "Started from a link.",
      ]);
    } finally {
      await owner.close();
      await outsider.close();
    }
  });

  test(`RS-DF-10 dialog Project settings keyboard and delayed members at ${width}x${height}`, async ({
    browser,
  }, testInfo) => {
    const ownerContext = await browser.newContext({ ignoreHTTPSErrors: true });
    const memberContext = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const owner = await signIn(ownerContext, "alice");
      const member = await signIn(memberContext, "bob");
      await owner.setViewportSize({ width, height });
      await member.setViewportSize({ width, height });
      const project = await json<{ id: string }>(
        await api(ownerContext, "/cloud-api/api/projects", "POST", {
          name: `Settings on Members ${width}`,
        }),
      );
      const invitation = await json<{ id: string; version: number }>(
        await api(
          ownerContext,
          `/cloud-api/api/projects/${project.id}/members/by-email`,
          "POST",
          {
            email: "bob@example.test",
            role: "editor",
            idempotencyKey: crypto.randomUUID(),
          },
        ),
      );
      expect(
        (
          await api(
            memberContext,
            "/cloud-api/api/project-invitations/" + invitation.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: invitation.version,
              idempotencyKey: crypto.randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);

      const membersPath = `${accessListPath}/${project.id}/members`;
      // The Sources catalog reads this same URL on project selection. Only
      // ResearchProjectSettings sends an explicit JSON Accept header. Observe
      // the real catalog read first, then hold only the Settings request,
      // even if another catalog read happens while the gear is opening.
      const isSettingsRead = (request: Request) =>
        request.method() === "GET" &&
        new URL(request.url()).pathname === membersPath &&
        request.headers()["accept"] === "application/json";
      const catalogResponse = owner.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === membersPath &&
          response.request().method() === "GET" &&
          !isSettingsRead(response.request()),
      );
      // Auto-connect can select the first project during reload, so register
      // the observer before reload as well as before explicit selection.
      await owner.reload();
      await openProjectInUi(owner, project.id);
      const catalog = await catalogResponse;
      expect(catalog.status()).toBe(200);
      expect(await catalog.finished()).toBeNull();
      const gear = owner.locator("[data-gear]");
      const panel = owner.getByRole("dialog", {
        name: `Project settings · Settings on Members ${width}`,
      });
      const originalMembers = await json(await api(ownerContext, membersPath));
      let release!: () => void;
      let intercepted!: () => void;
      let settled!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requested = new Promise<void>((resolve) => {
        intercepted = resolve;
      });
      const finished = new Promise<void>((resolve) => {
        settled = resolve;
      });
      await owner.route(`**${membersPath}`, async (route) => {
        if (!isSettingsRead(route.request())) {
          await route.fallback();
          return;
        }
        try {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          intercepted();
          await held;
          // Chromium may reject the late fulfilment after the intentional abort.
          await route.fulfill({ response }).catch(() => undefined);
        } finally {
          settled();
        }
      });
      try {
        await gear.click();
        await requested;
        await expect(gear).toHaveAttribute("aria-expanded", "true");
        await expect(panel).toBeVisible();
        await expect(panel.getByText("Reading project members…")).toBeVisible();
        await expect(panel.locator("[data-invite-email]")).toHaveCount(0);
        await owner.keyboard.press("Escape");
        await expect(gear).toBeFocused();
        await expect(gear).toHaveAttribute("aria-expanded", "false");
      } finally {
        release();
      }
      await finished;
      await owner.unroute(`**${membersPath}`);
      await expect(panel).toHaveCount(0);
      await expect(gear).toBeFocused();
      await gear.click();
      await expect(panel).toBeVisible();
      await expect(gear).toHaveAttribute("aria-expanded", "true");
      // Members first, from the server.
      await expect(panel.locator('[data-set-nav="members"]')).toHaveAttribute(
        "aria-current",
        "true",
      );
      // r7 section labels and access descriptions are separate grid rows.
      // The legacy frame's button reset previously flattened both into one line.
      for (const nav of await panel.locator("[data-set-nav]").all()) {
        await expect(nav).toHaveCSS("display", "grid");
        await expect(nav).toHaveCSS("padding-left", "10px");
        await expect(nav).toHaveCSS("padding-top", "8px");
        const label = await nav.locator(".ps-nav-label").boundingBox();
        const access = await nav.locator(".ps-nav-access").boundingBox();
        expect(label).not.toBeNull();
        expect(access).not.toBeNull();
        expect(access!.y).toBeGreaterThanOrEqual(label!.y + label!.height);
      }
      await expect(panel.locator("[data-mem-summary]")).toHaveText(
        "2 members · 2 can write the script",
      );
      await expect(panel.locator("[data-mem-name]")).toHaveText([
        "alice (you)",
        "bob",
      ]);
      await expect(panel.getByText("alice@example.test")).toBeVisible();
      await expect(panel.getByText("You: Producer · Owner")).toBeVisible();
      await expect(panel.getByLabel("Role for bob")).toHaveValue("E");
      // Opening focused Close, the panel's first control.
      await expect(panel.locator("[data-set-close]")).toBeFocused();
      const close = panel.locator("[data-set-close]");
      const nav = settingsNav(panel);
      await expect(panel.locator("[data-set-nav], [data-set-sub]")).toHaveCount(
        SETTINGS_NAV.length,
      );
      const inviteEmail = panel.locator("[data-invite-email]");
      const tip = owner.getByRole("tooltip", { name: "Not available yet" });
      await expect(tip).toHaveCount(0);
      await expect(panel.locator("[data-own-pick]")).toBeDisabled();
      await expect(panel.locator("[data-own-go]")).toBeDisabled();
      const membersControls = [
        close,
        ...nav,
        inviteEmail,
        panel.locator("[data-invite-role]"),
        panel.locator("[data-invite-go]"),
        panel.getByLabel("Role for bob"),
        panel.getByRole("button", { name: "More actions for bob" }),
        panel.locator("[data-otj-box]"),
      ];
      await cycleDialogKeys(owner, membersControls);
      const memberMenuOpener = panel.getByRole("button", {
        name: "More actions for bob",
      });
      await memberMenuOpener.focus();
      await owner.keyboard.press("Enter");
      const memberMenu = panel.getByRole("menu", {
        name: "More actions for bob",
      });
      const menuItems = memberMenu.getByRole("menuitem");
      await expect(menuItems.first()).toBeFocused();
      await owner.keyboard.press("End");
      await expect(menuItems.last()).toBeFocused();
      await owner.keyboard.press("Home");
      await expect(menuItems.first()).toBeFocused();
      await owner.keyboard.press("Escape");
      await expect(memberMenu).toHaveCount(0);
      await expect(memberMenuOpener).toBeFocused();
      await expect(panel).toBeVisible();
      await inviteEmail.focus();
      await expect(tip).toHaveCount(0);
      // Every card's text is for users: no ticket numbers. A card's button
      // keeps its own width at the card's left edge, never the whole card.
      let cardButtons = 0;
      for (const section of [
        "general",
        "paid",
        "script",
        "video",
        "delivery",
      ]) {
        if (section === "paid") {
          // Hold the real read so the loading state is covered regardless of
          // runner speed; then verify the same controls after it resolves.
          const paidPath = `${accessListPath}/${project.id}/paid-services`;
          const paid = await json<ProjectPaidServices>(
            await api(ownerContext, paidPath),
          );
          const reading = deferred();
          const releasePaid = deferred();
          const paidReadSettled = deferred();
          let paidReadIntercepted = false;
          await owner.route(`**${paidPath}`, async (route) => {
            if (route.request().method() !== "GET") {
              await route.fallback();
              return;
            }
            paidReadIntercepted = true;
            reading.release();
            try {
              await releasePaid.promise;
              await route.continue();
            } finally {
              paidReadSettled.release();
            }
          });
          try {
            await panel.locator('[data-set-nav="paid"]').click();
            await reading.promise;
            for (const id of Object.keys(settings735Paid)) {
              const selector = settings735Card(panel, id).getByRole("combobox");
              await expect(selector).toBeDisabled();
              await expect(selector).toHaveAttribute("aria-description", /\S/);
              await expect(selector).toHaveValue("");
            }
          } finally {
            releasePaid.release();
            // Do not unregister a route while its handler is still paused:
            // Playwright may auto-handle the pending request during unroute.
            // Wait for the explicit continue (or its error) to settle first.
            if (paidReadIntercepted) await paidReadSettled.promise;
            await owner.unroute(`**${paidPath}`);
          }
          for (const [id, service] of Object.entries(settings735Paid)) {
            const entry = paid.services.find(
              (item) => item.service === service,
            )!;
            const selector = settings735Card(panel, id).getByRole("combobox");
            await expect(selector).toHaveValue(entry.policy);
            if (
              paid.canEdit &&
              (service === "narration" || entry.provider?.state === "enabled")
            ) {
              await expect(selector).toBeEnabled();
            } else {
              await expect(selector).toBeDisabled();
              await expect(selector).toHaveAttribute("aria-description", /\S/);
            }
          }
        } else {
          await panel.locator(`[data-set-nav="${section}"]`).click();
        }
        const cards = panel.locator("[data-set-body] .ps-card");
        await expect(cards.first()).toBeVisible();
        if (section === "general") {
          await expect(
            cards.getByRole("button", { name: "Confirm for this project" }),
          ).toBeDisabled();
        }
        // Inspect one DOM snapshot: locator.all() returns live nth locators,
        // which can disappear or point at a different control when an async
        // settings read enables a selector between assertions.
        const disabledWithoutReason = await cards
          .locator(
            "button:disabled, input:disabled, textarea:disabled, select:disabled",
          )
          .evaluateAll((controls) =>
            controls
              .filter(
                (control) => !control.getAttribute("aria-description")?.trim(),
              )
              .map((control) => control.outerHTML),
          );
        expect(disabledWithoutReason, section).toEqual([]);
        expect(await panel.innerText(), section).not.toMatch(
          /#\d|\bslice\b|tracked by|held by|approved scope/i,
        );
        const buttons = await cards.evaluateAll((all) =>
          all.flatMap((card) =>
            [...card.querySelectorAll("button")].map((button) => {
              const outer = card.getBoundingClientRect();
              const inner = button.getBoundingClientRect();
              const text = document.createRange();
              text.selectNodeContents(button);
              return {
                name: button.textContent,
                alone: !button.closest(".ps-row, .ps-actions"),
                left: inner.left - outer.left,
                width: inner.width,
                // The approved r7 plain button has 10px each side;
                // the red and gold variants have 12px.
                padding: button.matches(".ps-btn-danger, .ps-btn-gold")
                  ? 12
                  : 10,
                text: text.getBoundingClientRect().width,
                card: outer.width,
              };
            }),
          ),
        );
        for (const button of buttons) {
          expect(button.width, button.name!).toBeLessThan(button.card / 2);
          // The text, its padding and the border.
          expect(button.width, button.name!).toBeLessThan(
            button.text + 2 * button.padding + 4,
          );
          // The card's own 12px padding and border.
          if (button.alone)
            expect(button.left, button.name!).toBeCloseTo(13, 0);
        }
        cardButtons += buttons.length;
        expect(
          await panel
            .locator("[data-set-body]")
            .evaluate((body) => body.scrollWidth - body.clientWidth),
          section,
        ).toBeLessThanOrEqual(0);
        await owner.screenshot({
          path: testInfo.outputPath(`r735-${section}-${width}x${height}.png`),
        });
      }
      expect(cardButtons).toBeGreaterThan(10);
      for (const section of ["general", "script", "video", "delivery"]) {
        await panel.locator(`[data-set-nav="${section}"]`).click();
        const body = panel.locator("[data-set-body]");
        await expect(body.locator(".ps-card").first()).toBeVisible();
        // General and Keywords are connected. Archive and Delete are on the
        // projects list alone (#980).
        const tabStops: Locator[] = [];
        let otherRadios = 0;
        if (section === "general") {
          const radios = body
            .getByRole("radiogroup", { name: "Rights basis" })
            .getByRole("radio");
          const confirm = body.getByRole("button", {
            name: "Confirm for this project",
          });
          await expect(radios).toHaveCount(3);
          for (const radio of await radios.all())
            await expect(radio).toBeEnabled();
          const selected = radios.first();
          await selected.focus();
          await owner.keyboard.press("Space");
          await expect(selected).toBeChecked();
          // Only the selected radio participates in sequential focus.
          otherRadios = 2;
          tabStops.push(
            body.getByLabel("Project name"),
            body.getByRole("textbox", { name: "Description", exact: true }),
            selected,
            confirm,
          );
        } else if (section === "script") {
          tabStops.push(
            body.getByRole("textbox", {
              name: "New keyword",
              exact: true,
            }),
            body.getByRole("button", { name: "Add", exact: true }),
            body.getByRole("button", { name: "Add with details…" }),
            body.getByRole("searchbox", { name: "Find keywords" }),
            body.getByRole("combobox", { name: "Show keywords" }),
            body.getByRole("combobox", { name: "Sort keywords" }),
          );
        }
        for (const control of tabStops) await expect(control).toBeEnabled();
        await expect(
          panel.locator("[data-closure-open], [data-closure-note]"),
        ).toHaveCount(0);
        await expect(
          body.getByText(/Archive project|Delete project/),
        ).toHaveCount(0);
        await expect(
          body.locator(
            "input:enabled, select:enabled, textarea:enabled, button:enabled",
          ),
        ).toHaveCount(tabStops.length + otherRadios);
        await expect(inviteEmail).toHaveCount(0);
        await close.focus();
        await cycleDialogKeys(owner, [close, ...nav, ...tabStops]);
      }
      await panel.locator('[data-set-nav="members"]').click();
      await expect(inviteEmail).toBeVisible();
      await close.focus();
      await cycleDialogKeys(owner, membersControls);
      await owner.screenshot({
        path: testInfo.outputPath(`r735-members-${width}x${height}.png`),
      });
      await panel.screenshot({
        path: testInfo.outputPath(`r735-members-panel-${width}x${height}.png`),
      });
      const settingPath = `${accessListPath}/${project.id}/settings/source-captions`;
      const initial = await json<{ preferred: boolean; version: number }>(
        await api(ownerContext, settingPath),
      );
      await panel.locator('[data-set-sub="transcripts"]').click();
      const captions = panel.getByLabel(
        "Prefer captions that come with the source",
      );
      await expect(captions).toBeEnabled();
      expect(await captions.isChecked()).toBe(initial.preferred);
      await captions.click();
      await expect(
        panel.getByRole("status").filter({ hasText: "Saved ·" }),
      ).toBeVisible();
      const saved = await json<{ preferred: boolean; version: number }>(
        await api(ownerContext, settingPath),
      );
      expect(saved).toMatchObject({
        preferred: !initial.preferred,
        version: initial.version + 1,
      });
      await owner.screenshot({
        path: testInfo.outputPath(`r735-captions-${width}x${height}.png`),
      });
      await panel.screenshot({
        path: testInfo.outputPath(`r735-captions-panel-${width}x${height}.png`),
      });
      await owner.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(gear).toBeFocused();
      await gear.click();
      await expect(panel.locator("[data-mem-summary]")).toBeVisible();
      await panel.locator('[data-set-sub="transcripts"]').click();
      await expect(captions).toBeEnabled();
      expect(await captions.isChecked()).toBe(saved.preferred);
      // Two real concurrent writes move the version while keeping the value.
      for (const [version, preferred] of [
        [saved.version, !saved.preferred],
        [saved.version + 1, saved.preferred],
      ] as const) {
        expect(
          (
            await api(ownerContext, settingPath, "PATCH", {
              preferred,
              expectedVersion: version,
              idempotencyKey: crypto.randomUUID(),
            })
          ).status(),
        ).toBe(200);
      }
      await captions.click();
      await expect(panel.getByText("Changed by another session")).toBeVisible();
      await expect(
        panel.getByRole("status").filter({ hasText: "Saved ·" }),
      ).toHaveCount(0);
      expect(await json(await api(ownerContext, settingPath))).toMatchObject({
        preferred: saved.preferred,
        version: saved.version + 2,
      });
      await panel.getByRole("button", { name: "Apply again" }).click();
      await expect(
        panel.getByRole("status").filter({ hasText: "Saved ·" }),
      ).toBeVisible();
      expect(await json(await api(ownerContext, settingPath))).toMatchObject({
        preferred: !saved.preferred,
        version: saved.version + 3,
      });
      await owner.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(gear).toBeFocused();
      await expect(gear).toHaveAttribute("aria-expanded", "false");
      await gear.click();
      await expect(close).toBeFocused();
      await close.click();
      await expect(panel).toHaveCount(0);
      await expect(gear).toBeFocused();
      await expect(gear).toHaveAttribute("aria-expanded", "false");
      expect(await json(await api(ownerContext, membersPath))).toEqual(
        originalMembers,
      );

      // An Editor may read the roster, not change member roles.
      await member.reload();
      await openProjectInUi(member, project.id);
      const memberGear = member.locator("[data-gear]");
      await memberGear.click();
      const memberPanel = member.getByRole("dialog", {
        name: `Project settings · Settings on Members ${width}`,
      });
      await expect(memberPanel).toBeVisible();
      await expect(memberPanel.getByText("You: Editor")).toBeVisible();
      await expect(memberPanel.locator("[data-invite-email]")).toHaveCount(0);
      await expect(memberPanel.getByText("alice@example.test")).toHaveCount(0);
      await memberPanel.locator('[data-set-sub="transcripts"]').click();
      const readerCaptions = memberPanel.getByLabel(
        "Prefer captions that come with the source",
      );
      await expect(readerCaptions).toBeDisabled();
      expect(await readerCaptions.isChecked()).toBe(!saved.preferred);
      // A different project's actual preference is not the last project's value.
      const other = await json<{ id: string }>(
        await api(ownerContext, "/cloud-api/api/projects", "POST", {
          name: `Settings other ${width}`,
        }),
      );
      const otherPath = `${accessListPath}/${other.id}/settings/source-captions`;
      const otherInitial = await json<{ preferred: boolean; version: number }>(
        await api(ownerContext, otherPath),
      );
      if (otherInitial.preferred === !saved.preferred) {
        expect(
          (
            await api(ownerContext, otherPath, "PATCH", {
              preferred: saved.preferred,
              expectedVersion: otherInitial.version,
              idempotencyKey: crypto.randomUUID(),
            })
          ).status(),
        ).toBe(200);
      }
      await owner.reload();
      await openProjectInUi(owner, other.id);
      const otherPanel = await openMembers(owner);
      await expect(otherPanel.locator("[data-mem-summary]")).toBeVisible();
      await otherPanel.locator('[data-set-sub="transcripts"]').click();
      const otherCaptions = otherPanel.getByLabel(
        "Prefer captions that come with the source",
      );
      await expect(otherCaptions).toBeEnabled();
      expect(await otherCaptions.isChecked()).toBe(saved.preferred);
      await owner.keyboard.press("Escape");
      await openProjectInUi(owner, project.id);
      await gear.click();
      await expect(panel.locator("[data-mem-summary]")).toBeVisible();
      await panel.locator('[data-set-sub="transcripts"]').click();
      await expect(captions).toBeEnabled();
      expect(await captions.isChecked()).toBe(!saved.preferred);
    } finally {
      await ownerContext.close();
      await memberContext.close();
    }
  });
}

test("810 reload reopens the same project and tab for every role, and nothing after access is lost", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const viewport = { width: 1280, height: 800 };
  const owner = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
  const member = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport,
  });
  try {
    const ownerPage = await signIn(owner, "reload810owner");
    const page = await signIn(member, "reload810member");
    const memberId = (await session(member)).user!.id;
    const name = `Reload place ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(owner, accessListPath, "POST", { name }),
    );
    const base = `${accessListPath}/${project.id}`;
    const invitation = await json<{ id: string; version: number }>(
      await api(owner, `${base}/members/by-email`, "POST", {
        email: "reload810member@example.test",
        role: "editor",
        idempotencyKey: crypto.randomUUID(),
      }),
    );
    expect(
      (
        await api(
          member,
          `/cloud-api/api/project-invitations/${invitation.id}`,
          "PATCH",
          {
            decision: "accept",
            expectedVersion: invitation.version,
            idempotencyKey: crypto.randomUUID(),
          },
        )
      ).status(),
    ).toBe(200);
    const version = async () =>
      (await json<Member[]>(await api(owner, `${base}/members`))).find(
        (entry) => entry.userId === memberId,
      )!.version;
    const tab = (target: Page, key: string) =>
      target.locator(`[data-restab="${key}"]`);
    const expectPlace = async (target: Page, key: string) => {
      await expect(target.locator("[data-toptitle]")).toHaveText(name);
      await expect(tab(target, key)).toHaveAttribute("aria-current", "page");
      await expect(target).toHaveURL(`/p/${project.id}/research`);
    };
    const home = (target: Page) =>
      target.getByRole("main", { name: "Your projects" });

    // Every role, on both tabs, twice: a restored place is kept too.
    await ownerPage.goto("/");
    await openProjectInUi(ownerPage, project.id);
    await page.goto("/");
    await openProjectInUi(page, project.id);
    for (const role of [
      "owner",
      "editor",
      "administrator",
      "researcher",
      "viewer",
    ] as const) {
      const target = role === "owner" ? ownerPage : page;
      if (role !== "owner" && role !== "editor")
        expect(
          (
            await api(owner, `${base}/members/${memberId}`, "PATCH", {
              role,
              expectedVersion: await version(),
            })
          ).status(),
        ).toBe(204);
      for (const key of ["library", "sources"]) {
        await tab(target, key).click();
        await expectPlace(target, key);
        await target.reload();
        await expectPlace(target, key);
        await target.reload();
        await expectPlace(target, key);
      }
    }

    // Leaving VERA and coming back with Back reopens it.
    await tab(ownerPage, "library").click();
    await expectPlace(ownerPage, "library");
    await ownerPage.goto("about:blank");
    await ownerPage.goBack();
    await expectPlace(ownerPage, "library");
    // VERA home goes to Projects, and stays there after a reload.
    await ownerPage.locator("[data-vera-home]").click();
    await expect(home(ownerPage)).toBeVisible();
    await expect(
      ownerPage.locator(`[data-popen="${project.id}"]`),
    ).toBeVisible();
    await ownerPage.reload();
    await expect(
      ownerPage.locator(`[data-popen="${project.id}"]`),
    ).toBeVisible();
    // Typing VERA's address goes to Projects as well.
    await openProjectInUi(ownerPage, project.id);
    await ownerPage.goto("/");
    await expect(home(ownerPage)).toBeVisible();
    await expect(ownerPage.locator("[data-toptitle]")).toHaveCount(0);

    // Access lost while the project is open: the no-access page, no name,
    // and nothing of the project is asked for.
    await tab(page, "library").click();
    await expectPlace(page, "library");
    expect(
      (
        await api(owner, `${base}/members/${memberId}`, "DELETE", {
          expectedVersion: await version(),
        })
      ).status(),
    ).toBe(204);
    const reads = watchLinkedReads(page, project.id);
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("heading", { name: noAccessHeading }),
    ).toBeVisible();
    await expect(page.locator("html")).not.toContainText(name);
    expect(reads).toEqual([]);
    await page.getByRole("button", { name: "Go to your projects" }).click();
    await expect(home(page)).toBeVisible();
    await page.reload();
    await expect(home(page)).toBeVisible();
    await expect(
      page.getByRole("heading", { name: noAccessHeading }),
    ).toHaveCount(0);
  } finally {
    await owner.close();
    await member.close();
  }
});

async function openDescriptionInGear(page: Page) {
  await page.locator("[data-gear]").click();
  await page.locator('#tl-settings [data-set-nav="general"]').click();
}

test("735 a Producer resolves a stale description in the Research gear and sees it after reload", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const project = await json<{ id: string; version: number }>(
      await api(context, accessListPath, "POST", {
        name: `Description ${crypto.randomUUID()}`,
        description: "Original outline",
      }),
    );
    await page.goto("/");
    await openProjectInUi(page, project.id);
    const card = page.locator('#tl-settings [data-sub="desc"]');
    const description = card.getByLabel("Description", { exact: true });
    await openDescriptionInGear(page);
    await expect(description).toHaveValue("Original outline");
    await expect(description).toBeEditable();
    await description.fill("Updated outline\nSecond line");
    await json(
      await api(
        context,
        `${accessListPath}/${project.id}/description`,
        "PATCH",
        {
          description: "A teammate’s outline",
          expectedVersion: project.version,
          idempotencyKey: crypto.randomUUID(),
        },
      ),
    );
    await card.getByRole("button", { name: "Save description" }).click();
    await expect(card.getByRole("alert")).toContainText("A teammate’s outline");
    await expect(description).toHaveValue("Updated outline\nSecond line");
    await card.getByRole("button", { name: "Apply again" }).click();
    await expect(card.getByRole("status")).toHaveText("Saved");

    await page.reload();
    await openDescriptionInGear(page);
    await expect(description).toHaveValue("Updated outline\nSecond line");
  } finally {
    await context.close();
  }
});

test("735 a lost description save response can be retried after session recovery", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const project = await json<{ id: string; version: number }>(
      await api(context, accessListPath, "POST", {
        name: `Description ${crypto.randomUUID()}`,
        description: "Original outline",
      }),
    );
    const path = `**${accessListPath}/${project.id}/description`;
    const attempts: (string | null)[] = [];
    await page.route(path, async (route) => {
      attempts.push(route.request().postData());
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      if (attempts.length === 1) await route.abort("failed");
      else await route.fulfill({ response });
    });
    await page.goto("/");
    await openProjectInUi(page, project.id);
    await openDescriptionInGear(page);
    const card = page.locator('#tl-settings [data-sub="desc"]');
    const description = card.getByLabel("Description", { exact: true });
    await expect(description).toBeEditable();
    await description.fill("  Updated outline  ");
    await card.getByRole("button", { name: "Save description" }).click();
    await expect(
      page.getByRole("heading", { name: "VERA is unavailable" }),
    ).toBeVisible();
    await expect(description).toHaveCount(0);

    await page.getByRole("button", { name: "Try now" }).click();
    await expect(page.getByLabel("Target project")).toHaveValue(project.id);
    await openDescriptionInGear(page);
    await expect(description).toHaveValue("  Updated outline  ");
    await expect(card.getByRole("alert")).toContainText("didn’t confirm");
    expect(attempts).toHaveLength(1);
    await card.getByRole("button", { name: "Try again" }).click();
    await expect(card.getByRole("status")).toHaveText("Saved");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    const projects = await json<
      { id: string; description: string; version: number }[]
    >(await api(context, accessListPath));
    expect(projects.find(({ id }) => id === project.id)).toMatchObject({
      description: "Updated outline",
      version: project.version + 1,
    });
  } finally {
    await context.close();
  }
});

test("735 reopening the description reads a save completed after switching projects", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const finishSave = deferred();
  try {
    const page = await signIn(context, "reload810owner");
    const [first, other] = await Promise.all(
      ["Original outline", "Other outline"].map(async (description) =>
        json<{ id: string }>(
          await api(context, accessListPath, "POST", {
            name: `Description ${crypto.randomUUID()}`,
            description,
          }),
        ),
      ),
    );
    const path = `**${accessListPath}/${first!.id}/description`;
    await page.route(path, async (route) => {
      await finishSave.promise;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.fulfill({ response });
    });
    await page.goto("/");
    await openProjectInUi(page, first!.id);
    await openDescriptionInGear(page);
    const card = page.locator('#tl-settings [data-sub="desc"]');
    const description = card.getByLabel("Description", { exact: true });
    await expect(description).toBeEditable();
    await description.fill("Updated outline");
    const started = page.waitForRequest(path);
    await card.getByRole("button", { name: "Save description" }).click();
    await started;
    await page.locator("#tl-settings [data-set-close]").click();

    await openProjectInUi(page, other!.id);
    await openDescriptionInGear(page);
    await expect(description).toHaveValue("Other outline");
    const completed = page.waitForResponse(path);
    finishSave.release();
    expect((await completed).status()).toBe(200);
    await expect(description).toHaveValue("Other outline");
    await expect(card.getByRole("status")).toHaveCount(0);
    await page.locator("#tl-settings [data-set-close]").click();

    await openProjectInUi(page, first!.id);
    await openDescriptionInGear(page);
    await expect(description).toHaveValue("Updated outline");
  } finally {
    finishSave.release();
    await context.close();
  }
});

test("735 a description opened before membership is confirmed still refreshes", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const confirm = deferred();
  try {
    const page = await signIn(context, "reload810owner");
    const [project, other] = await Promise.all(
      ["Original outline", "Other outline"].map(async (description) =>
        json<{ id: string; version: number }>(
          await api(context, accessListPath, "POST", {
            name: `Description ${crypto.randomUUID()}`,
            description,
          }),
        ),
      ),
    );
    const path = `${accessListPath}/${project!.id}`;
    await page.route(`**${path}/my-membership`, async (route) => {
      await confirm.promise;
      await route.continue();
    });
    await page.goto("/");
    await openProjectInUi(page, other!.id);
    // Someone else saves after this page read its project list.
    await json(
      await api(context, `${path}/description`, "PATCH", {
        description: "Updated outline",
        expectedVersion: project!.version,
        idempotencyKey: crypto.randomUUID(),
      }),
    );
    const asked = page.waitForRequest(`**${path}/my-membership`);
    // Switching in the header opens the project before the check finishes.
    await openProjectInUi(page, project!.id);
    await asked;
    await openDescriptionInGear(page);
    const description = page
      .locator('#tl-settings [data-sub="desc"]')
      .getByLabel("Description", { exact: true });
    await expect(description).toBeEditable();
    await expect(description).toHaveValue("Original outline");
    confirm.release();
    await expect(description).toHaveValue("Updated outline");
  } finally {
    confirm.release();
    await context.close();
  }
});

for (const generalFirst of [true, false]) {
  test(`735 an Owner saves ${generalFirst ? "a name then Open to join" : "Open to join then a description"} while the project list refresh is held`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const refresh = deferred();
    try {
      const page = await signIn(context, "reload810owner");
      const project = await json<{ id: string; version: number }>(
        await api(context, accessListPath, "POST", {
          name: `Settings ${randomUUID()}`,
        }),
      );
      const path = `${accessListPath}/${project.id}`;
      await page.goto("/");
      await openProjectInUi(page, project.id);
      const panel = await openMembers(page);
      await expect(panel.locator("[data-mem-summary]")).toBeVisible();
      await page.route(`**${accessListPath}`, async (route) => {
        if (route.request().method() === "GET") await refresh.promise;
        await route.continue();
      });

      const setJoin = async () => {
        await select735Section(panel, "members");
        const join = panel.getByRole("checkbox", { name: "Open to join" });
        await join.click();
        const response = page.waitForResponse(`**${path}/governance`);
        await panel
          .getByRole("button", { name: "Turn on", exact: true })
          .click();
        expect((await response).status()).toBe(200);
        await expect(join).toBeChecked();
      };
      const newName = `Renamed ${randomUUID()}`;
      const newDescription = "A new outline";
      const saveGeneral = async () => {
        await select735Section(panel, "general");
        const card = settings735Card(panel, generalFirst ? "name" : "desc");
        await card
          .getByRole("textbox")
          .fill(generalFirst ? newName : newDescription);
        const response = page.waitForResponse(
          (answer) =>
            answer
              .url()
              .endsWith(generalFirst ? path : `${path}/description`) &&
            answer.request().method() === "PATCH",
        );
        await card
          .getByRole("button", {
            name: generalFirst ? "Save name" : "Save description",
          })
          .click();
        expect((await response).status()).toBe(200);
        await expect(card.getByRole("status")).toContainText("Saved");
      };
      if (generalFirst) {
        await saveGeneral();
        await setJoin();
      } else {
        await setJoin();
        await saveGeneral();
      }
      const listed = await json<{ id: string }[]>(
        await api(context, accessListPath),
      );
      expect(listed.find(({ id }) => id === project.id)).toMatchObject({
        version: project.version + 2,
        visibility: "open_to_join",
        ...(generalFirst ? { name: newName } : { description: newDescription }),
      });
    } finally {
      refresh.release();
      await context.close();
    }
  });
}

test("735 Open to join explains why it is disabled for a personal project", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", {
        name: `Personal ${randomUUID()}`,
        kind: "personal",
      }),
    );
    await page.goto("/");
    await openProjectInUi(page, project.id);
    const panel = await openMembers(page);
    await expect(panel.locator(".ps-role")).toHaveText("You: Producer · Owner");
    const join = panel.getByRole("checkbox", { name: "Open to join" });
    await expect(join).toBeDisabled();
    await expect(join).not.toBeChecked();
    await expect(panel.locator("[data-otj]")).toContainText(
      "Only shared projects can be open to join.",
    );
  } finally {
    await context.close();
  }
});

test("286 a Producer renames the project in Research, and the page and list follow", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const before = `Before ${crypto.randomUUID()}`;
    const after = `After ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", { name: before }),
    );
    await page.goto("/");
    await openProjectInUi(page, project.id);
    await page.locator("[data-gear]").click();
    const panel = page.locator("#tl-settings");
    await panel.locator('[data-set-nav="general"]').click();
    const name = panel.getByLabel("Project name");
    await expect(name).toHaveValue(before);
    await name.fill(after);
    await panel.getByRole("button", { name: "Cancel" }).click();
    await expect(name).toHaveValue(before);
    await name.fill(after);
    await name.press("Enter");
    await expect(panel.locator(".ps-saved")).toHaveText(`Saved · “${after}”`);
    // The panel and the page behind it, then the project list after a reload.
    await expect(panel).toHaveAccessibleName(`Project settings · ${after}`);
    await panel.locator("[data-set-close]").click();
    await expect(page.locator("[data-toptitle]")).toHaveText(after);
    await page.goto("/");
    await expect(
      page.locator(`[data-popen="${project.id}"]`),
    ).toHaveAccessibleName(new RegExp(after));
    // Renaming twice needs no reload: the page keeps the newest version.
    await openProjectInUi(page, project.id);
    await page.locator("[data-gear]").click();
    await panel.locator('[data-set-nav="general"]').click();
    for (const again of [before, after]) {
      await name.fill(again);
      await panel.getByRole("button", { name: "Save name" }).click();
      await expect(panel.locator(".ps-saved")).toHaveText(`Saved · “${again}”`);
    }
  } finally {
    await context.close();
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`1034 a refreshed name draft cannot overwrite another Producer (${viewport.width})`, async ({
    browser,
  }) => {
    const owner = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
    });
    const member = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
    });
    const guest = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
    });
    const requested = deferred();
    const release = deferred();
    try {
      const page = await signIn(owner, "reload810owner");
      const other = await signIn(member, "reload810member");
      await (await signIn(guest, "reload810other")).close();
      const before = `Before ${randomUUID()}`;
      const theirs = `Theirs ${randomUUID()}`;
      const mine = `Mine ${randomUUID()}`;
      const project = await json<{ id: string }>(
        await api(owner, accessListPath, "POST", { name: before }),
      );
      const base = `${accessListPath}/${project.id}`;
      const invitation = await json<{ id: string; version: number }>(
        await api(owner, `${base}/members/by-email`, "POST", {
          email: "reload810member@example.test",
          role: "administrator",
          idempotencyKey: randomUUID(),
        }),
      );
      expect(
        (
          await api(
            member,
            `/cloud-api/api/project-invitations/${invitation.id}`,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: invitation.version,
              idempotencyKey: randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
      await page.goto("/");
      await openProjectInUi(page, project.id);
      const panel = await openMembers(page);
      await expect(panel.locator("[data-mem-row]")).toHaveCount(2);
      // A real membership command refreshes the account list. Hold only that
      // read until both editors have started from the prior project name.
      await page.route(`**${accessListPath}`, async (route) => {
        if (route.request().method() === "GET") {
          requested.release();
          await release.promise;
        }
        await route.continue();
      });
      // A missing email is not a successful write; invite a registered third
      // account instead. Its pending invitation does not confer membership.
      await panel
        .getByLabel("Email address to invite")
        .fill("reload810other@example.test");
      await panel.getByLabel("Role for the invitation").selectOption("V");
      await panel.getByRole("button", { name: "Invite", exact: true }).click();
      await requested.promise;
      await panel.locator('[data-set-nav="general"]').click();
      const card = panel.locator('[data-sub="name"]');
      const input = card.getByLabel("Project name");
      await expect(input).toHaveValue(before);
      await input.fill(mine);
      await other.goto("/");
      await openProjectInUi(other, project.id);
      await openDescriptionInGear(other);
      const otherCard = other.locator('#tl-settings [data-sub="name"]');
      await otherCard.getByLabel("Project name").fill(theirs);
      await otherCard.getByRole("button", { name: "Save name" }).click();
      await expect(otherCard.locator(".ps-saved")).toHaveText(
        `Saved · “${theirs}”`,
      );
      release.release();
      await expect(panel).toHaveAccessibleName(`Project settings · ${theirs}`);
      await expect(input).toHaveValue(mine);
      await input.fill(`${mine} again`);
      const [refusal] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === base &&
            response.request().method() === "PATCH",
        ),
        card.getByRole("button", { name: "Save name" }).click(),
      ]);
      expect(refusal.status()).toBe(409);
      const alert = card.getByRole("alert");
      await expect(alert).toContainText(
        `Current: “${theirs}”. Your change: “${mine} again”.`,
      );
      await alert.scrollIntoViewIfNeeded();
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(
        alert.getByRole("button", { name: "Keep current" }),
      ).toBeInViewport({ ratio: 1 });
      await expect(
        alert.getByRole("button", { name: "Apply again" }),
      ).toBeInViewport({ ratio: 1 });
      await expect(card.locator(".ps-saved")).toHaveCount(0);
      const list = async () =>
        (
          await json<{ id: string; name: string; version: number }[]>(
            await api(owner, accessListPath),
          )
        ).find((p) => p.id === project.id)!;
      const retained = await list();
      expect(retained.name).toBe(theirs);
      const [accepted] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === base &&
            response.request().method() === "PATCH",
        ),
        alert.getByRole("button", { name: "Apply again" }).click(),
      ]);
      expect(accepted.status()).toBe(200);
      expect(accepted.request().postDataJSON()).toMatchObject({
        expectedVersion: retained.version,
      });
      expect(accepted.request().postDataJSON().idempotencyKey).not.toBe(
        refusal.request().postDataJSON().idempotencyKey,
      );
      await expect(card.locator(".ps-saved")).toHaveText(
        `Saved · “${mine} again”`,
      );
      expect((await list()).name).toBe(`${mine} again`);
    } finally {
      release.release();
      await owner.close();
      await member.close();
      await guest.close();
    }
  });
}

test("810 a different person signing in never gets the last person's project", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const name = `Left open ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", { name }),
    );
    await page.goto("/");
    await openProjectInUi(page, project.id);
    const libraryTab = page.locator('[data-restab="library"]');
    const projectAddress = `/p/${project.id}/research`;
    await libraryTab.click();
    await expect(libraryTab).toHaveAttribute("aria-current", "page");
    await expect(page).toHaveURL(projectAddress);
    await page.reload({ waitUntil: "commit" });
    await expect(page.locator("[data-toptitle]")).toHaveText(name);
    await expect(libraryTab).toHaveAttribute("aria-current", "page");
    await expect(page).toHaveURL(projectAddress);
    expect(
      await page.evaluate(() => JSON.stringify({ ...sessionStorage })),
    ).not.toContain(name);

    // The same tab, reloaded after someone else signed in to the browser.
    await context.clearCookies();
    await (await signIn(context, "reload810other")).close();
    const asked: string[] = [];
    page.on("request", (request) => {
      // Reloading asks for the page at the address still showing, and no more.
      if (request.url().includes(project.id) && !request.isNavigationRequest())
        asked.push(request.url());
    });
    await page.reload();
    await expect(signedInAs(page, "reload810other")).toBeVisible();
    await expect(
      page.getByRole("main", { name: "Your projects" }),
    ).toBeVisible();
    await expect(page.locator("html")).not.toContainText(name);
    await expect(
      page.getByRole("heading", { name: noAccessHeading }),
    ).toHaveCount(0);
    expect(asked).toEqual([]);
    await expect(page).toHaveURL("/");
    expect(
      await page.evaluate(() => JSON.stringify({ ...sessionStorage })),
    ).not.toContain(project.id);

    // Signing out forgets the place at once.
    await signOut(page);
    await expect
      .poll(() =>
        page
          .evaluate(() => JSON.stringify({ ...sessionStorage }))
          .catch(() => ""),
      )
      .not.toContain("reload-place");
  } finally {
    await context.close();
  }
});

test("810 signing in on someone else's ended page opens the new person's own list", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const guest = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const name = `Ended here ${crypto.randomUUID()}`;
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", { name }),
    );
    await page.goto("/");
    await openProjectInUi(page, project.id);
    const address = `/p/${project.id}/research`;
    await expect.poll(() => new URL(page.url()).pathname).toBe(address);

    // Their sign-in ended, and someone else signs in from that page. Sign-in
    // brings the browser back to the address the page had.
    await context.clearCookies();
    await (await signIn(context, "reload810other")).close();
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`/api/projects/${project.id}`))
        asked.push(request.url());
    });
    await page.goto(address);
    await expect(signedInAs(page, "reload810other")).toBeVisible();
    await expect(
      page.getByRole("main", { name: "Your projects" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: noAccessHeading }),
    ).toHaveCount(0);
    await expect(page.locator("html")).not.toContainText(name);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(asked).toEqual([]);

    // A link someone was sent still says that they have no access.
    const linked = await signIn(guest, "reload810other");
    await linked.goto(address);
    await expect(
      linked.getByRole("heading", { name: noAccessHeading }),
    ).toBeVisible();
    await expect(linked.locator("html")).not.toContainText(name);
  } finally {
    await context.close();
    await guest.close();
  }
});

test("Not a member: Go to your projects leaves the link (RS-DF-10)", async ({
  browser,
}) => {
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const outsider = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await signIn(owner, "alice");
    const project = await json<{ id: string }>(
      await api(owner, "/cloud-api/api/projects", "POST", {
        name: "Also private to Alice",
      }),
    );
    const page = await signIn(outsider, "carol");
    await page.goto(
      `/?projectId=${project.id}&sourceId=${crypto.randomUUID()}`,
    );
    await page.getByRole("button", { name: "Go to your projects" }).click();
    await expect(
      page.getByRole("heading", {
        name: "You don’t have access to this project",
      }),
    ).toHaveCount(0);
    await expect(page).not.toHaveURL(/projectId=|\/p\//);
    await expect(page.getByText("Also private to Alice")).toHaveCount(0);
  } finally {
    await owner.close();
    await outsider.close();
  }
});

test("Capture Frame logs a scoped native-English clip and refreshes the rail", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    // Native-English logging needs an English preference; an earlier
    // multilingual test may have left alice on another language.
    expect(
      (
        await api(context, "/cloud-api/api/session/profile", "PATCH", {
          preferredLanguage: "en",
        })
      ).ok(),
    ).toBe(true);
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Capture Frame acceptance",
      }),
    );
    const projectId = project.id;
    const { videoId, sourceId } = await json<{
      videoId: string;
      sourceId: string;
    }>(
      await api(context, `/__fixture/projects/${projectId}/transcript`, "POST"),
    );
    // Publishing the fixture links its catalog video to the Library via
    // library_link_project_video. Read that real source, not a duplicate POST.
    const source = await json<{ id: string }>(
      await api(
        context,
        `/cloud-api/api/projects/${projectId}/sources/${sourceId}`,
      ),
    );
    expect(source).toMatchObject({
      id: sourceId,
      projectId,
      kind: "youtube",
      sourceIdentity: { provider: "youtube", providerMediaId: videoId },
      bibliography: { title: { value: "Synthetic browser transcript" } },
      details: { durationMs: 600_000, sourceLanguage: "en" },
    });
    await page.route("https://www.youtube.com/**", (route) => route.abort());
    await page.reload();
    await openProjectInUi(page, projectId);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="sources"], button:text-is("Sources")')
      .click();
    await page
      .getByRole("button", {
        name: "Synthetic browser transcript",
        exact: true,
      })
      .click();
    const text = page
      .getByRole("region", { name: "Transcript" })
      .getByRole("document", { name: /^Transcript\./ });
    await expect(text).toContainText("This fixture has accurate word timing");
    const tools = page.locator('[data-f="tools"]');
    await expect(tools).toHaveCount(0);
    // The first Shift+arrow selects the caret's word; the second extends.
    await text.press("Shift+ArrowRight");
    await text.press("Shift+ArrowRight");
    await expect(tools.getByLabel("Selected text")).toHaveText(
      "\u201CThis fixture\u201D",
    );
    const panel = page.getByRole("group", {
      name: "Log to Capture Frame acceptance",
    });
    const topics = panel.getByRole("textbox", { name: "Topics", exact: true });
    const notes = panel.getByRole("textbox", { name: "Context (optional)" });
    for (const field of [topics, notes]) {
      await expect(field).toHaveCSS("font-size", "12.5px");
      await expect(field).toHaveCSS("background-color", "rgb(12, 14, 18)");
    }
    const details = panel.getByRole("group", { name: "Optional clip details" });
    await expect(details.getByRole("textbox")).toHaveCount(2);
    await expect(tools.getByRole("button", { name: /Log clip/ })).toBeEnabled();
    await topics.fill("Capture proof, Native English");
    await notes.fill("Use this clip to introduce the fixture.");
    const post = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/cloud-api/api/projects/${projectId}/items`,
    );
    await tools.getByRole("button", { name: /Log clip/ }).click();
    const response = await post;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).toMatchObject({
      kind: "clip",
      sourceId: source.id,
      clip: {
        tags: ["Capture proof", "Native English"],
        notes: "Use this clip to introduce the fixture.",
        selection: { transcriptStartMs: 0, transcriptEndMs: 750 },
        languageEvidence: {
          native: { role: "native" },
          english: { role: "english" },
        },
      },
    });
    await expect(
      page.getByText(
        "Logged to Capture Frame acceptance. No export was requested.",
      ),
    ).toBeVisible();
    await expect(tools).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Logged clips (1)" }),
    ).toBeVisible();
    const items = await json<
      Array<{
        sourceId: string;
        topics: string[];
        content: { startMs: number; endMs: number };
      }>
    >(
      await api(
        context,
        `/cloud-api/api/projects/${projectId}/items?sourceId=${source.id}&kind=clip`,
      ),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sourceId: source.id,
      topics: ["Capture proof", "Native English"],
      notes: "Use this clip to introduce the fixture.",
      content: { startMs: 0, endMs: 750 },
    });
    await page.reload();
    await openProjectInUi(page, projectId);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="sources"], button:text-is("Sources")')
      .click();
    await page
      .getByRole("button", {
        name: "Synthetic browser transcript",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("heading", { name: "Logged clips (1)" }),
    ).toBeVisible();
    await expect(tools).toHaveCount(0);
  } finally {
    await context.close();
  }
});

// Optional locked reference is supplied by the isolated #279 acceptance
// runner. Ordinary browser regressions still use the real hosted UI.
async function noticeStyle(element: Locator, keys: string[]) {
  return element.evaluate((el, names) => {
    const css = getComputedStyle(el);
    return Object.fromEntries(
      names.map((key) => [key, css.getPropertyValue(key)]),
    );
  }, keys);
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`host admin can publish a global notice; dismissal stays scoped to the member and revision (${viewport.width}×${viewport.height})`, async ({
    browser,
  }, testInfo) => {
    const a = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
    const b = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
    const c = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
    const reference = process.env.VERA279_R2_REFERENCE
      ? await browser.newContext({ viewport })
      : undefined;
    let noticeMayExist = false;
    try {
      const ref = reference ? await reference.newPage() : undefined;
      if (ref) {
        await ref.route(/^https?:\/\//u, (route) => route.abort());
        await ref.goto(process.env.VERA279_R2_REFERENCE!);
        await ref
          .locator("[data-harness]")
          .getByRole("button", {
            name: `${viewport.width} × ${viewport.height}`,
            exact: true,
          })
          .click();
        await ref
          .locator("[data-harness]")
          .getByRole("button", { name: "Sign-in", exact: true })
          .click();
        await ref
          .locator("[data-hstate]")
          .selectOption("signin-downtime-setting");
      }
      const alice = await signIn(a, "alice");
      const bob = await signIn(b, "bob");
      const carol = await signIn(c, "carol");
      const privateName = `Private downtime fixture ${crypto.randomUUID()}`;
      const project = await json<{ id: string }>(
        await api(a, "/cloud-api/api/projects", "POST", { name: privateName }),
      );
      await carol.goto(
        `/?projectId=${project.id}&sourceId=${crypto.randomUUID()}`,
      );
      const denied = carol.getByRole("heading", {
        name: "You don’t have access to this project",
      });
      const deniedStrip = carol.locator("[data-downtime='1']");
      await expect(denied).toBeVisible();
      await expect(deniedStrip).toHaveCount(0);
      await expect(carol.getByText(privateName, { exact: true })).toHaveCount(
        0,
      );
      await expect(
        bob.getByRole("button", { name: "Account options" }),
      ).toHaveCount(0);
      await bob.locator("[data-acct-btn]").click();
      await expect(
        bob
          .getByRole("menu", { name: "Account" })
          .locator("[data-acct-downtime]"),
      ).toHaveCount(0);
      await bob.keyboard.press("Escape");
      const open = async () => {
        await alice.locator("[data-acct-btn]").click();
        await alice
          .getByRole("menu", { name: "Account" })
          .getByRole("menuitem", { name: /^Planned downtime notice/ })
          .click();
      };
      await open();
      await expect(alice.getByLabel("Message")).toBeFocused();
      const dialog = alice.getByRole("dialog", {
        name: "Planned downtime notice",
      });
      await expect(dialog).toHaveCSS("background-color", "rgb(23, 26, 32)");
      await expect(dialog).toHaveCSS("border-top-color", "rgb(42, 47, 56)");
      await expect(dialog).toHaveCSS("width", "480px");
      await expect(
        dialog.getByRole("button", { name: "Show notice" }),
      ).toHaveCSS("background-color", "rgb(196, 155, 80)");
      if (ref) {
        const design = ref.locator('[data-pop="dt"]');
        await expect(design).toBeVisible();
        const keys = [
          "background-color",
          "border-top-color",
          "border-radius",
          "width",
          "padding-top",
          "padding-left",
        ];
        const actual = await noticeStyle(dialog, keys);
        const expected = await noticeStyle(design, keys);
        console.log("r2 dialog style comparison", viewport, {
          actual,
          expected,
        });
        expect(actual).toEqual(expected);
        await testInfo.attach("locked-r2-setting", {
          body: await design.screenshot(),
          contentType: "image/png",
        });
      }
      const rect = await dialog.boundingBox();
      expect(rect).not.toBeNull();
      expect(rect!.x).toBeGreaterThanOrEqual(0);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(viewport.width);
      expect(rect!.y + rect!.height).toBeLessThanOrEqual(viewport.height);
      await alice.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(alice.locator("[data-acct-btn]")).toBeFocused();
      await open();
      await alice.getByRole("button", { name: "Show notice" }).click();
      await expect(
        alice.getByRole("alert").filter({ hasText: "Write the message" }),
      ).toBeVisible();
      const until = new Date(Date.now() + 3600000).toISOString();
      await alice
        .getByLabel("Message")
        .fill("VERA will be offline Thursday 2–4 pm");
      await alice.getByLabel("Show until").fill(until);
      await testInfo.attach("r2-notice-setting", {
        body: await dialog.screenshot(),
        contentType: "image/png",
      });
      noticeMayExist = true;
      await alice.getByRole("button", { name: "Show notice" }).click();
      await expect(
        alice.getByText("VERA will be offline Thursday 2–4 pm", {
          exact: true,
        }),
      ).toBeVisible();
      await bob.reload();
      await expect(
        bob.getByText("VERA will be offline Thursday 2–4 pm", { exact: true }),
      ).toBeVisible();
      const strip = bob.locator("[data-downtime='1']");
      // #283: a signed-in nonmember following a private link sees the same
      // host-wide notice without gaining access to the linked project.
      await carol.reload();
      await expect(denied).toBeVisible();
      await expect(deniedStrip).toHaveCount(1);
      await expect(deniedStrip).toBeVisible();
      await expect(deniedStrip).toContainText(
        "VERA will be offline Thursday 2–4 pm",
      );
      await expect(carol.getByText(privateName, { exact: true })).toHaveCount(
        0,
      );
      await expect(
        carol.locator(".research-frame-header + [data-downtime='1'] + main"),
      ).toBeVisible();
      const deniedRect = await deniedStrip.boundingBox();
      const cardRect = await denied.boundingBox();
      expect(deniedRect).not.toBeNull();
      expect(cardRect).not.toBeNull();
      expect(deniedRect!.x).toBeGreaterThanOrEqual(0);
      expect(deniedRect!.x + deniedRect!.width).toBeLessThanOrEqual(
        viewport.width,
      );
      expect(deniedRect!.y + deniedRect!.height).toBeLessThanOrEqual(
        cardRect!.y,
      );
      await expect(deniedStrip).toHaveCSS(
        "background-color",
        "rgb(38, 33, 23)",
      );
      await expect(
        deniedStrip.getByRole("button", { name: "Dismiss" }),
      ).toHaveCSS("height", "26px");
      await testInfo.attach("r2-denied-notice-window", {
        body: await carol.screenshot(),
        contentType: "image/png",
      });
      await deniedStrip.getByRole("button", { name: "Dismiss" }).click();
      await carol.reload();
      await expect(denied).toBeVisible();
      await expect(deniedStrip).toHaveCount(0);
      await expect(strip).toHaveCSS("background-color", "rgb(38, 33, 23)");
      await expect(strip).toHaveCSS("border-bottom-color", "rgb(58, 48, 22)");
      await expect(strip).toHaveCSS("color", "rgb(244, 225, 185)");
      await expect(strip).toHaveCSS("font-size", "12.5px");
      await expect(strip.getByRole("button", { name: "Dismiss" })).toHaveCSS(
        "height",
        "26px",
      );
      if (ref) {
        await ref
          .locator("[data-hstate]")
          .selectOption("signin-downtime-notice");
        const design = ref.locator("[data-downtime='1']");
        await expect(design).toBeVisible();
        const keys = [
          "background-color",
          "border-bottom-color",
          "color",
          "font-size",
          "font-weight",
          "line-height",
          "gap",
          "padding-top",
          "padding-left",
        ];
        const actual = await noticeStyle(strip, keys);
        const expected = await noticeStyle(design, keys);
        console.log("r2 banner style comparison", viewport, {
          actual,
          expected,
        });
        expect(actual).toEqual(expected);
        await testInfo.attach("locked-r2-banner", {
          body: await design.screenshot(),
          contentType: "image/png",
        });
      }
      const stripRect = await strip.boundingBox();
      expect(stripRect).not.toBeNull();
      expect(stripRect!.x + stripRect!.width).toBeLessThanOrEqual(
        viewport.width,
      );
      await testInfo.attach("r2-notice-banner", {
        body: await strip.screenshot(),
        contentType: "image/png",
      });
      const dismissed = bob.waitForResponse((response) =>
        response.url().endsWith("/api/planned-downtime/dismissal"),
      );
      await bob.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(strip).toHaveCount(0);
      expect((await dismissed).ok()).toBe(true);
      await bob.reload();
      await expect(
        bob.getByText("VERA will be offline Thursday 2–4 pm", { exact: true }),
      ).toHaveCount(0);
      await expect(
        alice.getByRole("button", { name: "Dismiss", exact: true }),
      ).toBeVisible();
      await open();
      const longNotice = "x".repeat(300);
      await alice.getByLabel("Message").fill(longNotice);
      await alice.getByRole("button", { name: "Show notice" }).click();
      await expect(alice.getByText(longNotice, { exact: true })).toBeVisible();
      const accountMenu = alice.getByRole("menu", { name: "Account" });
      await alice.locator("[data-acct-btn]").click();
      const downtimeItem = accountMenu.locator("[data-acct-downtime]");
      await expect(downtimeItem).toContainText(longNotice);
      const menuRect = await accountMenu.boundingBox();
      expect(menuRect).not.toBeNull();
      expect(menuRect!.x).toBeGreaterThanOrEqual(0);
      expect(menuRect!.x + menuRect!.width).toBeLessThanOrEqual(viewport.width);
      expect(
        await accountMenu.evaluate((el) => el.scrollWidth),
      ).toBeLessThanOrEqual(await accountMenu.evaluate((el) => el.clientWidth));
      await testInfo.attach(
        `1171-long-notice-${viewport.width}x${viewport.height}`,
        {
          body: await alice.screenshot(),
          contentType: "image/png",
        },
      );
      await alice.keyboard.press("Escape");
      await bob.reload();
      await expect(bob.getByText(longNotice, { exact: true })).toBeVisible();
      await carol.reload();
      await expect(denied).toBeVisible();
      await expect(deniedStrip).toHaveCount(1);
      await expect(deniedStrip).toContainText(longNotice);
      await open();
      await alice.getByRole("button", { name: "Remove notice" }).click();
      await bob.reload();
      await expect(bob.getByText(longNotice, { exact: true })).toHaveCount(0);
      await carol.reload();
      await expect(denied).toBeVisible();
      await expect(deniedStrip).toHaveCount(0);
      await expect(carol.getByText(privateName, { exact: true })).toHaveCount(
        0,
      );
      noticeMayExist = false;
    } finally {
      if (noticeMayExist) {
        try {
          await json(await api(a, "/cloud-api/api/planned-downtime", "DELETE"));
        } catch (error) {
          console.warn("Unable to clear synthetic downtime fixture", error);
        }
      }
      await a.close();
      await b.close();
      await c.close();
      await reference?.close();
    }
  });
}

// These fixtures deliberately show Authoring activity without running Authoring.
// The separate authoritative gate must agree with that synthetic availability.
async function allowSyntheticHomeAuthoring(context: BrowserContext) {
  await context.route("**/cloud-api/api/home/opening-modes", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), authoringGated: false },
    });
  });
}

test("1103 Home settles activity order after the pointer and focus leave", async ({
  browser,
}) => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    timezoneId: "UTC",
  });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseRefresh!: () => void;
  const holdRefresh = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  try {
    const page = await signIn(context, "shell306owner");
    const create = (name: string) =>
      api(context, "/cloud-api/api/projects", "POST", { name }).then(
        json<{ id: string }>,
      );
    const prefix = "Last update " + randomUUID();
    const newer = await create(prefix + " Z");
    const older = await create(prefix + " A");
    const activityPath = "**/cloud-api/api/home";
    let refreshing = false;
    await context.route(activityPath, async (route) => {
      const unavailable = refreshing;
      await (unavailable ? holdRefresh : hold);
      await route.fulfill({
        json: {
          authoringGated: false,
          ownProjectNames: [],
          projects: [newer, older].map(({ id }) => ({
            projectId: id,
            lastMode: null,
            opensIn: "research",
            researchUpdated: true,
            researchLastChange: {
              who: "you",
              at:
                id === newer.id
                  ? "2026-12-06T09:42:00Z"
                  : "2026-12-07T09:42:00Z",
            },
            authoringUpdated: id === newer.id && !unavailable ? true : null,
            ...(id === newer.id &&
              !unavailable && {
                authoringLastChange: { who: "you", at: "2026-12-08T14:12:00Z" },
              }),
          })),
        },
      });
    });
    await allowSyntheticHomeAuthoring(context);
    const pending = page.waitForRequest(activityPath);
    await page.reload();
    await pending;
    const rows = page.locator(
      `[data-prow="${older.id}"], [data-prow="${newer.id}"]`,
    );
    const first = rows.first();
    await expect(first).toHaveAttribute("data-prow", older.id);
    const link = rows.locator(`[data-popen="${older.id}"]`);
    await link.hover();
    await link.focus();

    release();
    const authoring = rows.locator("[data-anew]");
    await expect(authoring).toContainText("2:12 pm");
    await expect(authoring.locator("[title]")).toHaveAttribute(
      "title",
      /2:12 pm$/,
    );
    await expect(link).toHaveAttribute(
      "aria-label",
      /Research: You · .*9:42 am/,
    );
    await expect(first).toHaveAttribute("data-prow", older.id);
    await expect(link).toBeFocused();

    const paint = () =>
      page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
    const newProject = page.locator("[data-newp-btn]");
    await newProject.focus();
    await paint();
    await expect(first).toHaveAttribute("data-prow", older.id);
    await link.focus();
    await page.mouse.move(0, 0);
    await paint();
    await expect(first).toHaveAttribute("data-prow", older.id);
    await expect(link).toBeFocused();

    await newProject.focus();
    await expect(first).toHaveAttribute("data-prow", newer.id);
    await expect(newProject).toBeFocused();

    const newerRow = page.locator(`[data-prow="${newer.id}"]`);
    const newerLink = newerRow.locator("[data-popen]");
    await newerLink.click();
    await expect(page.locator("[data-toptitle]")).toHaveText(prefix + " Z");
    refreshing = true;
    const refresh = page.waitForRequest(activityPath);
    await page.locator("[data-vera-home]").click();
    await refresh;
    await expect(first).toHaveAttribute("data-prow", newer.id);
    await newerLink.hover();
    await newerLink.focus();
    releaseRefresh();

    await expect(newerRow.getByText("Last update unavailable")).toBeVisible();
    await expect(first).toHaveAttribute("data-prow", newer.id);
    await expect(newerLink).toBeFocused();
    await page.mouse.move(0, 0);
    await paint();
    await expect(first).toHaveAttribute("data-prow", newer.id);
    await newProject.focus();
    await expect(first).toHaveAttribute("data-prow", older.id);
    await expect(newProject).toBeFocused();
  } finally {
    release();
    releaseRefresh();
    await context.close();
  }
});

for (const end of ["touchEnd", "touchCancel"] as const) {
  test(`1103 Home holds activity order during touch until ${end}`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      hasTouch: true,
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const page = await signIn(context, "shell306owner");
      const prefix = "Touch " + randomUUID();
      const create = (suffix: string) =>
        api(context, "/cloud-api/api/projects", "POST", {
          name: prefix + suffix,
        }).then(json<{ id: string }>);
      const first = await create(" A");
      const newest = await create(" Z");
      await context.route("**/cloud-api/api/home", async (route) => {
        await hold;
        await route.fulfill({
          json: {
            authoringGated: false,
            ownProjectNames: [],
            projects: [
              {
                projectId: newest.id,
                lastMode: null,
                opensIn: "research",
                researchUpdated: true,
                researchLastChange: { who: "you", at: "2026-12-08T14:12:00Z" },
                authoringUpdated: null,
              },
            ],
          },
        });
      });
      await page.reload();
      const rows = page.locator(
        `[data-prow="${first.id}"], [data-prow="${newest.id}"]`,
      );
      await expect(rows.first()).toHaveAttribute("data-prow", first.id);
      const link = rows.locator(`[data-popen="${first.id}"]`);
      await link.scrollIntoViewIfNeeded();
      const box = (await link.boundingBox())!;
      const touch = await context.newCDPSession(page);
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + 20, y: box.y + box.height / 2 }],
      });
      release();
      await expect(rows.locator("[data-rnew]")).toBeVisible();
      await expect(rows.first()).toHaveAttribute("data-prow", first.id);
      await touch.send("Input.dispatchTouchEvent", {
        type: end,
        touchPoints: [],
      });
      if (end === "touchEnd") {
        await expect(page.locator("[data-toptitle]")).toHaveText(prefix + " A");
      } else {
        await expect(rows.first()).toHaveAttribute("data-prow", newest.id);
      }
    } finally {
      release();
      await context.close();
    }
  });
}

test("1103 Home project links work while activity is pending", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const page = await signIn(context, "shell306owner");
    const name = "Pending activity " + randomUUID();
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    const activityPath = "**/cloud-api/api/home";
    await context.route(activityPath, async (route) => {
      await hold;
      await route.continue();
    });
    const pending = page.waitForRequest(activityPath);
    await page.reload();
    await pending;

    const row = page.locator(`[data-prow="${project.id}"]`);
    await expect(row.locator("[data-a-na]")).toHaveText("Not available yet");
    await expect(row.locator("[data-anew]")).toHaveCount(0);
    await expect(row.getByText("Loading your projects").first()).toBeVisible();
    await expect(row.getByText("Last update unavailable")).toHaveCount(0);
    await row.locator("[data-popen]").click();
    await expect(page.locator("[data-toptitle]")).toHaveText(name);
  } finally {
    release();
    await context.close();
  }
});

test("1103 Home loads activity for a newly joined project", async ({
  browser,
}) => {
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const guest = await browser.newContext({ ignoreHTTPSErrors: true });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await signIn(owner, "shell306owner");
    const page = await signIn(guest, "shell306editor");
    const create = async (context: BrowserContext) =>
      json<{ id: string }>(
        await api(context, "/cloud-api/api/projects", "POST", {
          name: "Invitation activity " + randomUUID(),
        }),
      );
    const existing = await create(guest);
    const invited = await create(owner);
    await json(
      await api(
        owner,
        `/cloud-api/api/projects/${invited.id}/members/by-email`,
        "POST",
        {
          email: "shell306editor@example.test",
          role: "editor",
          idempotencyKey: randomUUID(),
        },
      ),
    );

    const activityPath = "**/cloud-api/api/home";
    await page.reload();
    const existingRow = page.locator(`[data-prow="${existing.id}"]`);
    await expect(existingRow.getByText("Nothing logged yet")).toBeVisible();
    await guest.route(activityPath, async (route) => {
      await hold;
      await route.continue();
    });
    const pending = page.waitForRequest(activityPath);
    await page.getByRole("button", { name: "Accept", exact: true }).click();
    await pending;

    const joined = page.locator(`[data-prow="${invited.id}"]`);
    // The cached project still shows its activity; only the new row is loading.
    await expect(existingRow.getByText("Nothing logged yet")).toBeVisible();
    await expect(joined.getByText("Loading your projects")).toBeVisible();
    await expect(joined.getByText("Last update unavailable")).toHaveCount(0);
    await expect(joined.getByText("Not available yet")).toBeVisible();
    release();
    await expect(joined.getByText("Nothing logged yet")).toBeVisible();
    await expect(joined.getByText("Loading your projects")).toHaveCount(0);
  } finally {
    release();
    await owner.close();
    await guest.close();
  }
});

test("1103 Home keeps loaded activity when a return to Home cannot refresh it", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "shell306owner");
    const create = (label: string) =>
      api(context, "/cloud-api/api/projects", "POST", {
        name: label + " " + randomUUID(),
      }).then(json<{ id: string; name: string }>);
    const cached = await create("Loaded activity");
    const uncached = await create("Missing activity");
    const row = (id: string) => page.locator(`[data-prow="${id}"]`);
    const activityPath = "**/cloud-api/api/home";
    let refreshFails = false;
    const at = new Date().toISOString();
    await context.route(activityPath, (route) =>
      refreshFails
        ? route.abort()
        : route.fulfill({
            json: {
              authoringGated: false,
              ownProjectNames: [cached.name, uncached.name],
              projects: [
                {
                  projectId: cached.id,
                  lastMode: "authoring",
                  opensIn: "authoring",
                  researchUpdated: true,
                  researchLastChange: { who: "member", name: "Researcher", at },
                  authoringUpdated: true,
                  authoringLastChange: { who: "member", name: "Writer", at },
                },
              ],
            },
          }),
    );
    await context.route(
      "**/cloud-api/api/home/opening-modes",
      async (route) => {
        const response = await route.fetch();
        const modes = await response.json();
        // This fixture deliberately supplies an Authoring mode for the cached
        // row. Activity is independent and is allowed to fail on return.
        await route.fulfill({
          response,
          json: {
            ...modes,
            authoringGated: false,
            projects: modes.projects.map(
              (project: { projectId: string; opensIn: string }) =>
                project.projectId === cached.id
                  ? { ...project, opensIn: "authoring" }
                  : project,
            ),
          },
        });
      },
    );
    await page.reload();
    const cachedRow = row(cached.id);
    const checkActivity = async () => {
      await expect(cachedRow.locator("[data-rnew]")).toContainText(
        "Researcher",
      );
      await expect(cachedRow.locator("[data-anew]")).toContainText("Writer");
      await expect(cachedRow).toContainText("Opens in Authoring");
      await expect(cachedRow.locator("[data-popen]")).toHaveAttribute(
        "href",
        `/p/${cached.id}/authoring`,
      );
    };
    await checkActivity();
    const uncachedRow = row(uncached.id);
    await uncachedRow.locator("[data-popen]").click();
    await expect(page.locator("[data-toptitle]")).toHaveText(uncached.name);

    refreshFails = true;
    const failed = page.waitForEvent("requestfailed", (request) =>
      request.url().endsWith("/api/home"),
    );
    await page.locator("[data-vera-home]").click();
    await failed;
    // The row without activity settles to the unavailable state after failure.
    await expect(
      uncachedRow.getByText("Last update unavailable").first(),
    ).toBeVisible();
    await checkActivity();
  } finally {
    await context.close();
  }
});

test("306 Home and the header say Authoring is gated, mark what is new to each person, and refuse a repeated name", async ({
  browser,
}) => {
  const [a, b] = await Promise.all(
    [0, 1].map(() => browser.newContext({ ignoreHTTPSErrors: true })),
  );
  try {
    const alice = await signIn(a!, "shell306owner");
    const bob = await signIn(b!, "shell306editor");
    const name = "Shell " + randomUUID();
    const project = await json<{ id: string }>(
      await api(a!, "/cloud-api/api/projects", "POST", { name }),
    );
    const invitation = await json<{ id: string; version: number }>(
      await api(
        a!,
        `/cloud-api/api/projects/${project.id}/members/by-email`,
        "POST",
        {
          email: "shell306editor@example.test",
          role: "editor",
          idempotencyKey: randomUUID(),
        },
      ),
    );
    expect(
      (
        await api(
          b!,
          "/cloud-api/api/project-invitations/" + invitation.id,
          "PATCH",
          {
            decision: "accept",
            expectedVersion: invitation.version,
            idempotencyKey: randomUUID(),
          },
        )
      ).ok(),
    ).toBe(true);
    // Alice adds something. It is new to Bob, never to Alice.
    expect(
      (
        await api(a!, `/cloud-api/api/projects/${project.id}/sources`, "POST", {
          kind: "offline",
          bibliography: { title: confirmed274("Interview") },
          idempotencyKey: randomUUID(),
        })
      ).status(),
    ).toBe(201);
    const row = (page: Page) => page.locator(`[data-prow="${project.id}"]`);
    for (const page of [alice, bob]) {
      await page.reload();
      await expect(row(page)).toContainText("Opens in Research");
      await expect(row(page).locator("[data-a-na]")).toHaveText(
        "Not available yet",
      );
    }
    // Matthew approved 12-hour times for Home on December 29 (#1103).
    // https://github.com/mbelinkie/vera-research-video-clips/issues/1103#issuecomment-8208469689
    await expect(row(bob).locator("[data-rnew]")).toHaveText(
      /^shell306owner\s·\s(?:Today|Yesterday) (?:[1-9]|1[0-2]):[0-5]\d [ap]m$/u,
    );
    await expect(row(alice).locator("[data-rnew]")).toHaveCount(0);
    await expect(row(alice)).toContainText(
      /You\s·\s(?:Today|Yesterday) (?:[1-9]|1[0-2]):[0-5]\d [ap]m/u,
    );

    const opened = bob.waitForResponse((response) =>
      response.url().endsWith(`/api/projects/${project.id}/opened`),
    );
    await row(bob).locator("[data-popen]").click();
    expect((await opened).status()).toBe(204);
    await bob.locator('[data-mode="authoring"]').hover();
    await expect(bob.getByRole("tooltip")).toHaveText("Not available yet");
    await bob.locator("[data-vera-home]").click();
    await expect(row(bob)).toContainText(/shell306owner\s·\s/u);
    await expect(row(bob).locator("[data-rnew]")).toHaveCount(0);

    // Losing only these requests costs the markers, never the page.
    await b!.route(
      /\/cloud-api\/api\/(?:home|projects\/[^/]+\/opened)$/u,
      (r) => r.abort(),
    );
    const lost = bob.waitForEvent("requestfailed", (request) =>
      request.url().endsWith("/api/home"),
    );
    await bob.reload();
    await lost;
    await expect(row(bob)).toContainText("Opens in Research");
    await expect(row(bob)).toContainText("Last update unavailable");
    const unreported = bob.waitForEvent("requestfailed", (request) =>
      request.url().endsWith("/opened"),
    );
    await row(bob).locator("[data-popen]").click();
    await unreported;
    await expect(bob.locator("[data-toptitle]")).toHaveText(name);
    await b!.unroute(/\/cloud-api\/api\/(?:home|projects\/[^/]+\/opened)$/u);
    await bob.locator("[data-vera-home]").click();
    await expect(row(bob)).toBeVisible();

    // A name of someone else's project is free; one's own is not.
    const create = async (page: Page) => {
      await page.locator("[data-newp-btn]").click();
      await page.locator("[data-np-name]").fill(name.toUpperCase());
      await page.locator("[data-np-create]").click();
    };
    await create(alice);
    await expect(
      alice.getByRole("alert").getByText(/You already have a project called/),
    ).toBeVisible();
    await create(bob);
    await expect(bob.locator("[data-toptitle]")).toHaveText(name.toUpperCase());
  } finally {
    await a!.close();
    await b!.close();
  }
});

test.describe("Research #276 live arrivals", () => {
  test.describe.configure({ timeout: 120_000 });
  async function openSource(actor: Actor, projectId: string, title: string) {
    await openProjectInUi(actor.page, projectId);
    await actor.page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="sources"], button:text-is("Sources")')
      .click();
    await actor.page.getByRole("button", { name: title, exact: true }).click();
  }

  async function draftClip(actor: Actor, topics: string) {
    const text = actor.page
      .getByRole("region", { name: "Transcript" })
      .getByRole("document", { name: /^Transcript\./ });
    await expect(text).toContainText("This fixture has accurate word timing");
    await text.press("Shift+ArrowRight");
    await text.press("Shift+ArrowRight");
    const tools = actor.page.locator('[data-f="tools"]');
    await expect(tools.getByLabel("Selected text")).toHaveText(
      "“This fixture”",
    );
    await actor.page.getByRole("textbox", { name: "Topics" }).fill(topics);
    return tools;
  }

  async function logClip(actor: Actor, projectId: string, topics: string) {
    const tools = await draftClip(actor, topics);
    const response = actor.page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname ===
          `/cloud-api/api/projects/${projectId}/items`,
    );
    await tools.getByRole("button", { name: /Log clip/ }).click();
    const saved = await response;
    expect(saved.status()).toBe(201);
    await expect(tools).toHaveCount(0);
    return (await saved.json()) as SharedItem;
  }

  test("open video receives another member's clips without disturbing draft; hidden observer sends no refreshes", async ({
    browser,
  }) => {
    const p = await sharedProject(browser, ["alice", "bob", "carol"]);
    try {
      const [a, b, c] = p.actors as [Actor, Actor, Actor];
      const { sourceId } = await json<{ sourceId: string }>(
        await api(a.context, `/__fixture/projects/${p.id}/transcript`, "POST"),
      );
      for (const actor of [a, b, c]) {
        await actor.page.route("https://www.youtube.com/**", (route) =>
          route.abort(),
        );
        await openSource(actor, p.id, "Synthetic browser transcript");
      }
      const heading = (n: number) =>
        a.page.getByRole("heading", { name: `Logged clips (${n})` });
      await expect(heading(0)).toBeVisible();
      const tools = await draftClip(a, "Alice unsaved draft");
      const input = a.page.getByRole("textbox", { name: "Topics" });
      await input.evaluate((el: HTMLInputElement) =>
        el.setSelectionRange(2, 7),
      );
      const draft = () =>
        input.evaluate((el: HTMLInputElement) => ({
          value: el.value,
          start: el.selectionStart,
          end: el.selectionEnd,
          focused: document.activeElement === el,
          scroll: window.scrollY,
        }));
      const original = await draft();
      expect(original.focused).toBe(true);
      const saved = await logClip(b, p.id, "Bob arrival");
      expect(saved).toMatchObject({ sourceId, createdBy: b.id, kind: "clip" });
      const savedAt = Date.now();
      await expect(heading(1)).toBeVisible({ timeout: 10_000 });
      await expect(a.page.getByLabel(/logged by bob,/i)).toBeVisible({
        timeout: Math.max(1, 10_000 - (Date.now() - savedAt)),
      });
      const arrivalMs = Date.now() - savedAt;
      expect(arrivalMs).toBeLessThanOrEqual(10_000);
      await expect(tools.getByLabel("Selected text")).toHaveText(
        "“This fixture”",
      );
      expect(await draft()).toEqual(original);

      const requests: string[] = [];
      a.page.on("request", (req) => {
        const path = new URL(req.url()).pathname;
        if (
          req.method() === "GET" &&
          path.startsWith(p.root + "/") &&
          /\/(?:items|sources|item-count|source-counts|members|youtube-details|discussion)(?:\/|$)/.test(
            path,
          )
        )
          requests.push(path);
      });
      await a.page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const before = requests.length;
      const third = await logClip(c, p.id, "Carol arrival");
      expect(third).toMatchObject({ sourceId, createdBy: c.id });
      await a.page.waitForTimeout(9_000);
      const hiddenRequests = requests.slice(before);
      expect(hiddenRequests).toEqual([]);
      await expect(heading(1)).toBeVisible();
      await a.page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      await expect(heading(2)).toBeVisible({ timeout: 10_000 });
      await expect(a.page.getByLabel(/logged by carol,/i)).toBeVisible();
      expect(await draft()).toEqual(original);
      await expect(tools.getByLabel("Selected text")).toHaveText(
        "“This fixture”",
      );
      await test.info().attach("live-arrivals", {
        body: JSON.stringify({
          arrivalMs,
          hiddenRequests,
          visibility:
            "synthetic visibilitychange override; not physical tab switching",
          savedId: saved.id,
          creatorId: saved.createdBy,
          preservedDraft: true,
        }),
        contentType: "application/json",
      });
    } finally {
      await p.close();
    }
  });

  test("Library arrivals Show targets the exact record and preserves docked detail across page churn", async ({
    browser,
  }) => {
    // Keep Bob as the collaborator, without spending Alice’s shared invite quota.
    const p = await sharedProject(browser, ["live276owner", "bob"]);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const source = await createSource274(
        a,
        p.root,
        "web_page",
        "Library arrivals source",
      );
      const save = async (actor: Actor, marker: string) =>
        accepted<SharedItem>(
          await browserWrite(
            actor,
            p.root + "/items",
            "POST",
            itemIntent("quote", source.id, marker, randomUUID()),
          ),
          201,
        );
      const first = await save(a, "Oldest library arrival fixture");
      for (let i = 1; i < 29; i++) await save(a, "Library baseline " + i);
      await a.page.setViewportSize({ width: 1280, height: 800 });
      const baseline = a.page.waitForResponse((r) => {
        const url = new URL(r.url());
        return (
          r.request().method() === "GET" &&
          r.ok() &&
          url.pathname === p.root + "/items/snapshot" &&
          url.search === "?includePages=true" &&
          !url.searchParams.has("hidden") &&
          !url.searchParams.has("kind")
        );
      });
      await a.page
        .getByRole("navigation", { name: "Research" })
        .locator('[data-restab="library"], button:text-is("Library")')
        .click();
      await baseline;
      const library = a.page.getByRole("region", { name: "Research library" });
      const strip = library.locator('[data-f="livenote"]');
      const row = (id: string) => library.locator(`[data-row="${id}"]`);
      await expect(row(first.id)).toBeVisible();
      await expect(strip).toHaveCount(0);
      const own = await save(a, "Owner’s own save must not announce");
      await expect(row(own.id)).toBeVisible({ timeout: 10_000 });
      await expect(strip).toHaveCount(0);
      await row(first.id).click();
      const detail = library.getByRole("region", {
        name: "Library item detail",
      });
      await expect(detail).toContainText("Oldest library arrival fixture");
      // The selected row is now the oldest on page one. A collaborator's
      // insertion displaces it, but must not close or replace its detail.
      const anchor = row(own.id);
      await anchor.evaluate((el) => el.scrollIntoView({ block: "start" }));
      const offset = await anchor.evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      const arrived = await save(b, "Bob exact Library arrival");
      await expect(strip).toContainText(/1 new item above.*bob/i, {
        timeout: 10_000,
      });
      await expect(row(arrived.id)).toBeVisible();
      await expect(row(first.id)).toHaveCount(0);
      await expect(detail).toContainText("Oldest library arrival fixture");
      expect(
        Math.abs(
          (await anchor.evaluate((el) => el.getBoundingClientRect().top)) -
            offset,
        ),
      ).toBeLessThanOrEqual(2);
      await strip.getByRole("button", { name: "Show" }).click();
      await expect(row(arrived.id)).toBeFocused();
      await expect(strip).toHaveCount(0);
      await expect(detail).toContainText("Oldest library arrival fixture");
      await expect(row(arrived.id)).toContainText("New");

      const detailPath = p.root + "/items/" + first.id;
      const samePanel = await detail.elementHandle();
      expect(samePanel).toBeTruthy();
      // Hold the changed detail response until the compact snapshot has painted.
      // Since the item fell off the page, the snapshot and pinned read are the
      // only data sources for it during these changes.
      const whileDetailPending = async (
        write: () => Promise<Reply>,
        matches: (row: SharedItem & { hidden: boolean }) => boolean,
      ) => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let changedResponsePending = false;
        const detailUrl = (url: URL) => url.pathname === detailPath;
        const routeChangedDetail = async (
          route: import("@playwright/test").Route,
        ) => {
          const response = await route.fetch();
          const [entry] = (await response.json()) as {
            row?: SharedItem & { hidden: boolean };
          }[];
          if (entry?.row && matches(entry.row)) {
            changedResponsePending = true;
            await held;
          }
          // The visible reader may cancel an in-flight GET before fulfilment.
          await route.fulfill({ response }).catch((error: Error) => {
            if (
              !/Route is already handled|Target page, context or browser has been closed/.test(
                error.message,
              )
            )
              throw error;
          });
        };
        await a.page.route(detailUrl, routeChangedDetail);
        const observing = a.page.waitForResponse(async (response) => {
          if (
            new URL(response.url()).pathname !== p.root + "/items/snapshot" ||
            new URL(response.url()).search !== "?includePages=true" ||
            !response.ok()
          )
            return false;
          const rows = (await response.json()) as (SharedItem & {
            hidden: boolean;
          })[];
          return rows.some(
            (candidate) => candidate.id === first.id && matches(candidate),
          );
        });
        try {
          accepted(await write(), 200);
          await observing;
          await expect
            .poll(() => changedResponsePending, { timeout: 15_000 })
            .toBe(true);
          await a.page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
          await expect(detail).toBeVisible();
          expect(
            await samePanel!.evaluate((element) => element.isConnected),
          ).toBe(true);
        } finally {
          release();
          if (!a.page.isClosed())
            await a.page.unroute(detailUrl, routeChangedDetail);
        }
      };
      await whileDetailPending(
        () => browserWrite(b, detailPath + "/hidden", "PUT", { hidden: true }),
        (item) => item.hidden,
      );
      await expect(detail).toContainText(
        "Hidden from the default Library view",
      );
      await whileDetailPending(
        () =>
          browserWrite(b, detailPath, "PATCH", {
            expectedVersion: first.version,
            notes: "Bob edited the open quote",
          }),
        (item) => item.version > first.version,
      );
      await expect(detail).toContainText("Bob edited the open quote");
      expect(await samePanel!.evaluate((element) => element.isConnected)).toBe(
        true,
      );

      // Compact Show closes the existing detail and reveals the exact row.
      await a.page.setViewportSize({ width: 1024, height: 768 });
      await expect(detail).toBeVisible();
      const compact = await save(b, "Bob compact exact arrival");
      await expect(strip).toContainText(/1 new item above.*bob/i, {
        timeout: 10_000,
      });
      await strip.getByRole("button", { name: "Show" }).click();
      await expect(detail).toHaveCount(0);
      await expect(row(compact.id)).toBeVisible();
      await expect(row(compact.id)).toBeFocused();
      await expect(strip).toHaveCount(0);
      // Filtering out a known item and returning to All is not an arrival.
      const search = library.getByRole("searchbox", { name: "Search Library" });
      await search.fill("not a real matching fixture");
      await expect(row(compact.id)).toHaveCount(0);
      await search.fill("");
      await expect(row(compact.id)).toBeVisible();
      await expect(strip).toHaveCount(0);
    } finally {
      await p.close();
    }
  });

  test("open audio selection list refreshes while its name and bounds remain unsaved", async ({
    browser,
  }) => {
    // Keep Bob as the collaborator, without spending Alice’s shared invite quota.
    const p = await sharedProject(browser, ["live276owner", "bob"]);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const audio = await createAudio274(a, p.root, "Live PCM");
      await openSource(a, p.id, "Live PCM");
      const workspace = a.page.getByRole("region", { name: "Audio workspace" });
      const saved = workspace.getByRole("region", {
        name: "Saved audio selections",
      });
      await expect(saved.getByRole("heading")).toHaveText(
        "Logged from this sound · 0",
      );
      // A file-backed preview alone cannot create a new clip in the approved Sound screen.
      await expect(
        workspace.getByText(
          "Find the file first, so the clip is cut from the full-quality sound.",
        ),
      ).toBeVisible();
      await workspace.locator('input[type="file"]').setInputFiles({
        name: "live-pcm.wav",
        mimeType: "audio/wav",
        buffer: audio274Bytes(),
      });
      const name = workspace.getByLabel("Name", { exact: true });
      await name.fill("Unsaved audio");
      const from = workspace.getByLabel("In", { exact: true });
      const to = workspace.getByLabel("Out", { exact: true });
      await from.fill("0:00.2");
      await to.fill("0:00.8");
      const item = accepted<SharedItem>(
        await browserWrite(
          b,
          p.root + "/items",
          "POST",
          itemIntent("audio", audio.id, "New audio from Bob", randomUUID()),
        ),
        201,
      );
      expect(item).toMatchObject({ sourceId: audio.id, createdBy: b.id });
      const savedAt = Date.now();
      const arrived = saved.getByRole("button", {
        name: "New audio from Bob",
        exact: true,
      });
      await expect(arrived).toBeVisible({ timeout: 10_000 });
      await expect(arrived).toHaveAccessibleDescription(/saved by bob/i, {
        timeout: Math.max(1, 10_000 - (Date.now() - savedAt)),
      });
      const arrivalMs = Date.now() - savedAt;
      expect(arrivalMs).toBeLessThanOrEqual(10_000);
      await expect(name).toHaveValue("Unsaved audio");
      await expect(from).toHaveValue("0:00.2");
      await expect(to).toHaveValue("0:00.8");
      await expect(to).toBeFocused();
      await test.info().attach("live-arrivals", {
        body: JSON.stringify({
          arrivalMs,
          savedId: item.id,
          creatorId: item.createdBy,
          preservedDraft: true,
        }),
        contentType: "application/json",
      });
    } finally {
      await p.close();
    }
  });

  test("open still source receives a collaborator crop without resetting selected still or draft", async ({
    browser,
  }) => {
    // The duplicate-invite case also consumes Alice’s per-account quota.
    // Use Bob’s budget here; Alice remains an independent invited editor.
    const p = await sharedProject(browser, ["bob", "alice"]);
    try {
      const [a, b] = p.actors as [Actor, Actor];
      const parent = accepted<SharedItem>(
        await publishStill274(a, p.root, "Live still", randomUUID()),
        201,
      );
      await openProjectInUi(a.page, p.id);
      await a.page
        .getByRole("navigation", { name: "Research" })
        .locator('[data-restab="sources"], button:text-is("Sources")')
        .click();
      await expect(
        a.page.getByRole("region", { name: "Stills", exact: true }),
      ).toHaveCount(0);
      await openSource(a, p.id, "Live still");
      const workspace = a.page.getByRole("region", { name: "Stills" });
      await expect(workspace).toBeVisible();
      const open = workspace.getByRole("button", { name: "Open stills" });
      if (await open.isVisible()) await open.click();
      const list = workspace.getByLabel("Saved stills");
      const original = list.getByRole("button", { name: /Live still/ });
      await original.click();
      await workspace.getByRole("button", { name: "Edit metadata" }).click();
      const title = workspace.locator(".stills-edit-form").getByLabel("Title");
      await title.fill("Unsaved still title");
      const crop = accepted<SharedItem>(
        await browserWrite(
          b,
          p.root + "/stills/" + parent.id + "/crop",
          "POST",
          {
            title: "Alice retained crop",
            idempotencyKey: randomUUID(),
            crop: { x: 0, y: 0, width: 0.5, height: 0.5 },
          },
        ),
        201,
      );
      expect(crop).toMatchObject({
        sourceId: parent.sourceId,
        createdBy: b.id,
      });
      const savedAt = Date.now();
      const arrived = list.getByRole("button", { name: /Alice retained crop/ });
      await expect(arrived).toBeVisible({ timeout: 10_000 });
      await expect(arrived).toHaveAccessibleDescription(/saved by alice/i, {
        timeout: Math.max(1, 10_000 - (Date.now() - savedAt)),
      });
      const arrivalMs = Date.now() - savedAt;
      expect(arrivalMs).toBeLessThanOrEqual(10_000);
      await expect(original).toHaveAttribute("aria-pressed", "true");
      await expect(title).toHaveValue("Unsaved still title");
      await expect(title).toBeFocused();
      await test.info().attach("live-arrivals", {
        body: JSON.stringify({
          arrivalMs,
          savedId: crop.id,
          creatorId: crop.createdBy,
          preservedDraft: true,
        }),
        contentType: "application/json",
      });
    } finally {
      await p.close();
    }
  });
});

test("611 registered Home lists real projects, opens an explicit row and creates a project", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const name = "Home existing " + randomUUID();
  const existing = await json<{ id: string }>(
    await api(context, "/cloud-api/api/projects", "POST", { name }),
  );
  await page.reload();
  const home = page.getByRole("main", { name: "Your projects" });
  await expect(
    home.getByRole("table", { name: "Your projects" }),
  ).toBeVisible();
  await expect(home.locator(`[data-prow="${existing.id}"]`)).toContainText(
    name,
  );
  await home.locator(`[data-popen="${existing.id}"]`).click();
  await expect(page.getByLabel("Target project")).toHaveValue(existing.id);
  await page.locator("[data-vera-home]").click();
  await expect(home).toBeVisible();
  await page.locator("[data-newp-btn]").click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  const newName = "Home created " + randomUUID();
  await dialog.getByLabel("Name", { exact: true }).fill(newName);
  const response = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/cloud-api/api/projects" &&
      r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  const createdResponse = await response;
  expect(createdResponse.status()).toBe(201);
  const created = (await createdResponse.json()) as { id: string };
  await expect(page.getByLabel("Target project")).toHaveValue(created.id);
  const listed = await json<
    Array<{
      id: string;
      name: string;
      currentUserRole: string;
      memberCount: number;
    }>
  >(await api(context, "/cloud-api/api/projects"));
  expect(listed).toContainEqual(
    expect.objectContaining({
      id: created.id,
      name: newName,
      currentUserRole: "owner",
      memberCount: 1,
    }),
  );
  await page.locator("[data-vera-home]").click();
  await expect(home.locator(`[data-prow="${created.id}"]`)).toHaveCount(1);
});

for (const [width, height] of [
  [1280, 800],
  [1024, 768],
] as const) {
  test(`611 Home list, search, role and revoked row admission at ${width}x${height}`, async ({
    browser,
  }) => {
    const ownerContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
    });
    const viewerContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
    });
    try {
      const ownerCode =
        width === 1280 ? "home611ownerwide" : "home611ownercompact";
      const viewerCode =
        width === 1280 ? "home611viewerwide" : "home611viewercompact";
      const owner = await signIn(ownerContext, ownerCode);
      const viewer = await signIn(viewerContext, viewerCode);
      const prefix = "Home search " + randomUUID();
      const projects: { id: string; name: string }[] = [];
      for (let i = 0; i < 25; i++) {
        projects.push(
          await json<{ id: string; name: string }>(
            await api(ownerContext, accessListPath, "POST", {
              name: prefix + " " + String(25 - i).padStart(2, "0"),
              description: prefix + " description " + i,
            }),
          ),
        );
      }
      const target = projects[0]!;
      const invitation = await json<{ id: string; version: number }>(
        await api(
          ownerContext,
          `${accessListPath}/${target.id}/members/by-email`,
          "POST",
          {
            email: viewerCode + "@example.test",
            role: "viewer",
            idempotencyKey: randomUUID(),
          },
        ),
      );
      await owner.reload();
      await viewer.reload();
      const home = owner.getByRole("main", { name: "Your projects" });
      const table = home.getByRole("table", { name: "Your projects" });
      await expect(table).toBeVisible();
      await expect(owner.getByLabel("Target project")).toHaveCount(0);
      const query = home.getByRole("searchbox", { name: "Search projects" });
      await query.fill(prefix);
      const rows = table.locator("[data-prow]");
      await expect(rows).toHaveCount(25);
      // #916: the list scrolls inside Home, under a header that stays put.
      await rows.last().scrollIntoViewIfNeeded();
      await expect(rows.last()).toBeInViewport();
      await expect(owner.locator("[data-newp-btn]")).toBeInViewport();
      expect(await home.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      expect(await owner.evaluate(() => window.scrollY)).toBe(0);
      if (width === 1024) {
        // The design's 1024 window holds 1022 of content, on one-line rows.
        await owner.setViewportSize({ width: 1022, height: 736 });
        const cells = rows.last().locator('[role="cell"]');
        const tops = await Promise.all(
          [0, 1, 4].map(async (i) => (await cells.nth(i).boundingBox())!),
        );
        for (const box of tops.slice(1))
          expect(box.x).toBeGreaterThanOrEqual(tops[0]!.x + tops[0]!.width);
        await owner.setViewportSize({ width, height });
      }
      await home.locator("[data-home-sort]").selectOption("name");
      await expect(rows.first()).toHaveAttribute("data-prow", projects[24]!.id);
      await expect(rows.last()).toHaveAttribute("data-prow", target.id);
      await query.fill(prefix + " description 3");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toHaveAttribute("data-prow", projects[3]!.id);
      await query.fill("no such project " + randomUUID());
      await expect(rows).toHaveCount(0);
      await home.getByRole("button", { name: "Clear search" }).click();
      await expect(query).toHaveValue("");
      await query.fill(prefix);
      await home.locator("[data-home-sort]").selectOption("updated");
      // These projects have no activity yet, so the sort uses the stable name order.
      await expect
        .poll(() =>
          rows.evaluateAll((els) =>
            els.map((el) => el.getAttribute("data-prow")),
          ),
        )
        .toEqual(projects.toReversed().map((project) => project.id));
      const viewerRow = viewer.locator(`[data-prow="${target.id}"]`);
      await expect(viewerRow).toHaveCount(0); // pending invitations are not membership
      expect(
        (
          await api(
            viewerContext,
            "/cloud-api/api/project-invitations/" + invitation.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: invitation.version,
              idempotencyKey: randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
      await viewer.reload();
      await expect(viewerRow).toContainText("Viewer");
      await expect(viewerRow).toContainText("Nothing logged yet");
      const members = viewerRow.getByRole("button", {
        name: /Members of .*1 can write, 1 more/,
      });
      await members.focus();
      const tooltip = viewerRow.getByRole("tooltip");
      await expect(tooltip).toContainText(ownerCode);
      await expect(tooltip).toContainText(viewerCode + " (you)");
      await expect(tooltip).toContainText("Producers · 1");
      await expect(tooltip).not.toContainText("@example.test");
      await viewer.keyboard.press("Escape");
      await expect(tooltip).toHaveCount(0);
      await viewerRow.locator("[data-popen]").focus();
      await viewer.keyboard.press("Enter");
      await expect(viewer.getByLabel("Target project")).toHaveValue(target.id);
      await viewer.locator("[data-vera-home]").click();
      await expect(viewerRow).toBeVisible();
      await expect(members).toBeVisible();
      const roster = await json<Member[]>(
        await api(ownerContext, `${accessListPath}/${target.id}/members`),
      );
      const bob = roster.find((member) => member.role === "viewer")!;
      expect(
        (
          await api(
            ownerContext,
            `${accessListPath}/${target.id}/members/${bob.userId}`,
            "DELETE",
            {
              expectedVersion: bob.version,
            },
          )
        ).status(),
      ).toBe(204);
      // The already displayed row is stale. A fresh self-membership denial
      // must not open it or silently select an unrelated project.
      const reads = watchLinkedReads(viewer, target.id);
      const denied = viewer.waitForResponse(
        (r) =>
          new URL(r.url()).pathname ===
          `${accessListPath}/${target.id}/my-membership`,
      );
      await viewerRow.locator("[data-popen]").click();
      expect((await denied).ok()).toBe(false);
      await expect(viewerRow).toHaveCount(0);
      await expect(
        viewer.getByRole("main", { name: "Your projects" }),
      ).toBeVisible();
      await expect(viewer.getByLabel("Target project")).toHaveCount(0);
      expect(reads).toEqual([]);
    } finally {
      await ownerContext.close();
      await viewerContext.close();
    }
  });
}

test("801 narrow Home keeps project names readable and draws no text over other text", async ({
  browser,
}) => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    timezoneId: "UTC",
  });
  try {
    await (await signIn(context, "alice")).close();
    const mark = crypto.randomUUID().slice(0, 4);
    const names = ["Explainer", "Extended cut"].map(
      (end) => `Harbor Lights ${end} ${mark}`,
    );
    const projectIds: string[] = [];
    for (const name of names) {
      const { id } = await json<{ id: string }>(
        await api(context, accessListPath, "POST", {
          name,
          description: "How the harbor got its lights",
        }),
      );
      projectIds.push(id);
      // A project with a last update, whose time is never shortened (#1103).
      const source = await api(
        context,
        `${accessListPath}/${id}/sources`,
        "POST",
        {
          kind: "offline",
          bibliography: { title: confirmed274("Interview") },
          idempotencyKey: randomUUID(),
        },
      );
      expect(source.status()).toBe(201);
    }
    await context.route("**/cloud-api/api/home", async (route) => {
      const response = await route.fetch();
      const activity: OwnHomeState = await response.json();
      for (const row of activity.projects) {
        if (row.projectId !== projectIds[0]) continue;
        row.researchUpdated = true;
        row.authoringUpdated = true;
        row.researchLastChange = { who: "you", at: "2023-12-28T10:42:00Z" };
        row.authoringLastChange = { who: "you", at: "2023-12-27T10:42:00Z" };
      }
      await route.fulfill({
        response,
        json: { ...activity, authoringGated: false },
      });
    });
    await allowSyntheticHomeAuthoring(context);
    const page = await context.newPage();
    // 760×768, what the browser's own 125% zoom makes of it, and both sides of
    // the width where the updates move to a line of their own.
    for (const viewport of [
      { width: 1025, height: 768 },
      { width: 1024, height: 768 },
      { width: 901, height: 768 },
      { width: 900, height: 768 },
      { width: 760, height: 768 },
      { width: 608, height: 614 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/");
      const table = page.getByRole("table", { name: "Your projects" });
      if (viewport.width <= 901) {
        for (const name of names) {
          const text = table.getByTitle(name, { exact: true });
          await expect(text).toBeVisible();
          expect(
            await text.evaluate((el) => el.scrollWidth - el.clientWidth),
            `${name} is cut at ${viewport.width}`,
          ).toBeLessThanOrEqual(0);
        }
      }
      await expect(
        table.getByText(/^(?:Today|Yesterday) /u).first(),
      ).toBeVisible();
      const priorYearRow = table.locator(`[data-prow="${projectIds[0]}"]`);
      const researchTime = priorYearRow.getByText("28 Dec 2023 10:42 am", {
        exact: true,
      });
      await expect(researchTime).toBeVisible();
      const right = await researchTime.evaluate((node) => {
        const time = node.getBoundingClientRect();
        const authoring = node
          .closest("[data-prow]")!
          .querySelector("[data-anew]")!;
        return time.right - authoring.getBoundingClientRect().left;
      });
      expect(
        right,
        `Research time crosses into Authoring at ${viewport.width}`,
      ).toBeLessThanOrEqual(0);
      // What a reader sees of each run of text, less what its own cell or an
      // ellipsis hides, against every other run in the same row.
      const overlaps = await table.evaluate((node) => {
        const found: string[] = [];
        for (const row of node.querySelectorAll('[role="row"]')) {
          const runs: { node: Node; text: string; box: DOMRect }[] = [];
          const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) {
            const text = walk.currentNode.textContent!.trim();
            if (!text) continue;
            const range = document.createRange();
            range.selectNodeContents(walk.currentNode);
            for (const line of range.getClientRects()) {
              let { left, right } = line;
              for (
                let up = walk.currentNode.parentElement;
                up && up !== row;
                up = up.parentElement
              )
                if (getComputedStyle(up).overflowX !== "visible") {
                  const clip = up.getBoundingClientRect();
                  left = Math.max(left, clip.left);
                  right = Math.min(right, clip.right);
                }
              if (right - left > 1)
                runs.push({
                  node: walk.currentNode,
                  text,
                  box: new DOMRect(left, line.top, right - left, line.height),
                });
            }
          }
          runs.forEach((a, index) => {
            for (const b of runs.slice(index + 1))
              if (
                // Shortened text has two boxes: whole, and as drawn.
                a.node !== b.node &&
                Math.min(a.box.right, b.box.right) -
                  Math.max(a.box.left, b.box.left) >
                  1 &&
                Math.min(a.box.bottom, b.box.bottom) -
                  Math.max(a.box.top, b.box.top) >
                  1
              )
                found.push(`${a.text} / ${b.text}`);
          });
        }
        return [...new Set(found)];
      });
      expect(overlaps, `at ${viewport.width}`).toEqual([]);
      expect(
        await table.locator("[data-popen]").evaluateAll((links) =>
          links
            .filter((link) => {
              const box = link.getBoundingClientRect();
              const y = box.y + box.height / 2;
              return (
                y < innerHeight &&
                document.elementFromPoint(box.x + box.width / 2, y) !== link
              );
            })
            .map((link) => link.getAttribute("aria-label")),
        ),
        `not opened from its middle at ${viewport.width}`,
      ).toEqual([]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      ).toBeLessThanOrEqual(0);
    }
  } finally {
    await context.close();
  }
});

test("1060 Home keeps the project menu at the right of the Members line", async ({
  context,
}) => {
  const page = await signIn(context, "home1060owner");
  const name = "Narrow Home " + randomUUID();
  const { id } = await json<{ id: string }>(
    await api(context, accessListPath, "POST", { name }),
  );
  await page.reload();
  const row = page.locator(`[data-prow="${id}"]`);
  const menu = row.getByRole("button", { name: "More for " + name });
  await expect(menu).toBeVisible();

  // The browser's 125% zoom makes a 760px window 608 CSS px wide.
  for (const viewport of [
    { width: 760, height: 768 },
    { width: 900, height: 768 },
    { width: 608, height: 614 },
  ]) {
    await page.setViewportSize(viewport);
    // Activity can settle and move the row between browser calls.
    const geometry = await row.evaluate((el) => {
      const rowBox = el.getBoundingClientRect();
      const menuBox = el
        .querySelector("[data-release-menu-trigger]")!
        .getBoundingClientRect();
      const membersBox = el
        .querySelector("[data-mcellwrap]")!
        .getBoundingClientRect();
      return {
        rightInset: rowBox.right - menuBox.right,
        menuCenter: menuBox.y + menuBox.height / 2,
        membersCenter: membersBox.y + membersBox.height / 2,
        menuLeft: menuBox.left,
        membersRight: membersBox.right,
      };
    });
    expect(geometry.rightInset).toBeCloseTo(14, 0);
    expect(geometry.menuCenter).toBeCloseTo(geometry.membersCenter, 0);
    expect(geometry.menuLeft).toBeGreaterThanOrEqual(geometry.membersRight);
  }
  await menu.click();
  await expect(page.getByRole("menu", { name, exact: true })).toBeVisible();
});

test("611 Home loading, definite list failure, real retry and offline session privacy", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const name = "Home privacy " + randomUUID();
  const project = await json<{ id: string }>(
    await api(context, accessListPath, "POST", { name }),
  );
  const hold = deferred();
  const requested = deferred();
  try {
    await page.route("**" + accessListPath, async (route) => {
      requested.release();
      await hold.promise;
      await route.fulfill({
        status: 500,
        json: { error: { code: "internal_error" } },
      });
    });
    await page.reload();
    await requested.promise;
    const home = page.getByRole("main", { name: "Your projects" });
    await expect(home.getByRole("status")).toContainText(
      "Loading your projects",
    );
    await expect(home.getByRole("table")).toHaveCount(0);
    await expect(home.locator("[data-home-empty]")).toHaveCount(0);
    hold.release();
    await expect(
      home.getByRole("heading", { name: "Your projects didn’t load" }),
    ).toBeVisible();
    await expect(home.getByRole("table")).toHaveCount(0);
    await page.unroute("**" + accessListPath);
    await home.getByRole("button", { name: "Try again" }).click();
    await expect(home.locator(`[data-prow="${project.id}"]`)).toContainText(
      name,
    );
    await page.route("**" + accessListPath, (route) =>
      route.fulfill({
        status: 502,
        contentType: "text/html",
        body: "Gateway unavailable",
      }),
    );
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "VERA is unavailable" }),
    ).toBeVisible();
    await expect(home).toHaveCount(0);
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
    await expect(page.locator("[data-mcell]")).toHaveCount(0);
  } finally {
    hold.release();
  }
});

test("1061 New project explains a failed Home list and works after retry", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  await page.route("**" + accessListPath, (route) =>
    route.fulfill({ status: 500, json: { error: { code: "internal_error" } } }),
  );
  await page.reload();
  const home = page.getByRole("main", { name: "Your projects" });
  const retry = home.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  const trigger = page
    .locator(".research-frame-header")
    .getByRole("button", { name: "New project" });
  const dialog = page.getByRole("dialog", { name: "New project" });
  const reason = "Your projects didn’t load. Choose Try again.";
  const tip = page.getByRole("tooltip").filter({ hasText: reason });

  // Send a real pointer click even when aria-disabled blocks Playwright's action.
  await trigger.click({ force: true });
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeDisabled();
  await expect(trigger).toHaveAccessibleDescription(reason);
  // Separate hover from focus so either trigger alone has to show the reason.
  await retry.focus();
  await retry.hover();
  await trigger.hover();
  await expect(tip).toBeVisible();
  await retry.hover();
  await expect(tip).toHaveCount(0);
  await trigger.focus();
  await expect(tip).toBeVisible();
  await trigger.press("Enter");
  await trigger.press("Space");
  await expect(dialog).toHaveCount(0);

  await page.unroute("**" + accessListPath);
  await retry.click();
  await expect(
    home.locator("[data-prow], [data-home-empty]").first(),
  ).toBeVisible();
  await expect(trigger).toBeEnabled();
  await trigger.click();
  await expect(dialog.getByLabel("Name")).toBeFocused();
});

test("797 New project pressed while Home is loading opens once the list is there", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const hold = deferred();
  const requested = deferred();
  try {
    await page.route("**" + accessListPath, async (route) => {
      requested.release();
      await hold.promise;
      await route.continue();
    });
    await page.reload();
    await requested.promise;
    await page.locator("[data-newp-btn]").focus();
    await page.keyboard.press("Enter");
    hold.release();
    const dialog = page.getByRole("dialog", { name: "New project" });
    await expect(dialog.getByLabel("Name")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-newp-btn]")).toBeFocused();
  } finally {
    hold.release();
  }
});

test("797 New project pressed while Home is loading is forgotten if the list fails", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const hold = deferred();
  const requested = deferred();
  try {
    await page.route("**" + accessListPath, async (route) => {
      requested.release();
      await hold.promise;
      await route.fulfill({
        status: 500,
        json: { error: { code: "internal_error" } },
      });
    });
    await page.reload();
    await requested.promise;
    await page.locator("[data-newp-btn]").click();
    hold.release();
    const home = page.getByRole("main", { name: "Your projects" });
    const retry = home.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    await page.unroute("**" + accessListPath);
    await retry.click();
    // The search and list, or the empty screen, are back; no window opens.
    await expect(retry).toHaveCount(0);
    await expect(
      home.locator("[data-prow], [data-home-empty]").first(),
    ).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.locator("[data-newp-btn]").click();
    await expect(
      page.getByRole("dialog", { name: "New project" }),
    ).toBeVisible();
  } finally {
    hold.release();
  }
});

test("611 Home dialog validates, retains a failed draft and reconciles uncertain create without duplicate POST", async ({
  context,
}) => {
  const page = await signIn(context, "alice");
  const original = "Home duplicate " + randomUUID();
  await json(await api(context, accessListPath, "POST", { name: original }));
  await page.reload();
  const home = page.getByRole("main", { name: "Your projects" });
  await expect(home.getByRole("table")).toBeVisible();
  const trigger = page.locator("[data-newp-btn]");
  const dialog = page.getByRole("dialog", { name: "New project" });
  const name = dialog.locator("[data-np-name]");
  const description = dialog.locator("[data-np-desc]");
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const create = dialog.getByRole("button", { name: "Create", exact: true });
  const hold = deferred();
  const requested = deferred();
  let posts = 0;
  let mode: "reject" | "uncertain" = "reject";
  try {
    await page.route("**" + accessListPath, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts++;
      expect(route.request().headers()["x-vera-csrf"]).toBe(
        (await session(context)).csrfToken,
      );
      if (mode === "reject") {
        requested.release();
        await hold.promise;
        return route.fulfill({
          status: 400,
          json: { error: { code: "invalid_request" } },
        });
      }
      // The server really commits; the client receives an ambiguous response.
      const actual = await route.fetch();
      expect(actual.status()).toBe(201);
      await route.fulfill({
        status: 503,
        json: { error: { code: "unavailable" } },
      });
    });
    await trigger.click();
    await expect(name).toBeFocused();
    await cycleDialogKeys(page, [name, description, cancel, create]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await create.click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "Enter a name for the project.",
    );
    await name.fill(" " + original.toUpperCase() + " ");
    await create.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "You already have a project called",
    );
    await name.fill("x".repeat(161));
    await create.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "160 characters or fewer",
    );
    const newName = "Home new " + randomUUID();
    await name.fill("  " + newName + "  ");
    await description.fill("x".repeat(2001));
    await create.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "2,000 characters or fewer",
    );
    expect(posts).toBe(0);
    await description.fill("  Synthetic description  ");
    await create.click();
    await requested.promise;
    await create.click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    expect(posts).toBe(1);
    hold.release();
    await expect(dialog.getByRole("alert")).toContainText(
      "nothing was created",
    );
    await expect(name).toHaveValue("  " + newName + "  ");
    await expect(description).toHaveValue("  Synthetic description  ");
    mode = "uncertain";
    await create.click();
    await expect(dialog.getByRole("alert")).toContainText("couldn’t confirm");
    expect(posts).toBe(2);
    await create.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "You already have a project called",
    );
    expect(posts).toBe(2);
    const listed = await json<
      Array<{
        id: string;
        name: string;
        description: string;
        currentUserRole: string;
      }>
    >(await api(context, accessListPath));
    const matching = listed.filter((p) => p.name === newName);
    expect(matching).toHaveLength(1);
    expect(matching[0]).toMatchObject({
      description: "Synthetic description",
      currentUserRole: "owner",
    });
    await cancel.click();
    await page.reload();
    await expect(
      home.locator(`[data-prow="${matching[0]!.id}"]`),
    ).toBeVisible();
  } finally {
    hold.release();
  }
});

test("611 late real Home roster and create responses cannot cross an account change", async ({
  browser,
}) => {
  const oldContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const newContext = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(oldContext, "home611old");
    await signIn(newContext, "home611new");
    const oldName = "Old Home " + randomUUID();
    const newName = "New Home " + randomUUID();
    const createdName = "Old pending create " + randomUUID();
    const oldProject = await json<{ id: string }>(
      await api(oldContext, accessListPath, "POST", { name: oldName }),
    );
    const newProject = await json<{ id: string }>(
      await api(newContext, accessListPath, "POST", { name: newName }),
    );
    await page.addInitScript(
      ({ rosterPath, listPath }) => {
        const realFetch = window.fetch.bind(window);
        const seen = new Set<string>();
        let release!: () => void;
        const wait = new Promise<void>((resolve) => {
          release = resolve;
        });
        const held: HeldLinkResponses = { received: [], released: 0, release };
        Object.assign(window, { heldLinkResponses: held });
        window.fetch = async (input, init) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
            location.href,
          );
          const path = url.pathname;
          const method =
            init?.method ?? (input instanceof Request ? input.method : "GET");
          if (
            url.origin !== location.origin ||
            seen.has(path) ||
            !(
              (path === rosterPath && method === "GET") ||
              (path === listPath && method === "POST")
            )
          )
            return realFetch(input, init);
          seen.add(path);
          // Deliver real already-completed responses even after the old scope aborts.
          const response = await realFetch(input, { ...init, signal: null });
          held.received.push({ path, status: response.status });
          await wait;
          held.released++;
          return response;
        };
      },
      {
        rosterPath: `${accessListPath}/${oldProject.id}/members`,
        listPath: accessListPath,
      },
    );
    await page.reload();
    const home = page.getByRole("main", { name: "Your projects" });
    await expect(home.locator(`[data-prow="${oldProject.id}"]`)).toContainText(
      oldName,
    );
    await page.locator("[data-newp-btn]").click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    await dialog.getByLabel("Name", { exact: true }).fill(createdName);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect
      .poll(async () =>
        page.evaluate(() =>
          (
            window as unknown as { heldLinkResponses: HeldLinkResponses }
          ).heldLinkResponses.received
            .map((item) => item.status)
            .sort(),
        ),
      )
      .toEqual([200, 201]);
    // The create did happen on the old account; the response has not reached React.
    const oldList = await json<Array<{ id: string; name: string }>>(
      await api(oldContext, accessListPath),
    );
    expect(oldList.filter((p) => p.name === createdName)).toHaveLength(1);
    await oldContext.addCookies(await newContext.cookies());
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(signedInAs(page, "home611new")).toBeVisible();
    await expect(home.locator(`[data-prow="${newProject.id}"]`)).toContainText(
      newName,
    );
    await expect(dialog).toHaveCount(0);
    await releaseOldLinkResponses(page);
    await expect(home.locator(`[data-prow="${newProject.id}"]`)).toBeVisible();
    await expect(page.getByText(oldName, { exact: true })).toHaveCount(0);
    await expect(page.getByText(createdName, { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Target project")).toHaveCount(0);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    const newList = await json<Array<{ id: string; name: string }>>(
      await api(newContext, accessListPath),
    );
    expect(newList.map((p) => p.id)).toEqual([newProject.id]);
  } finally {
    await oldContext.close();
    await newContext.close();
  }
});

test("RS-1008 Producer adds and toggles a project keyword through settings", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const name = "RS-1008 Quick keyword " + crypto.randomUUID();
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    await page.reload();
    await openProjectInUi(page, project.id);
    const openKeywords = async () => {
      await page.locator("[data-gear]").click();
      const panel = page.getByRole("dialog", {
        name: "Project settings · " + name,
      });
      await expect(panel.locator("[data-mem-summary]")).toBeVisible();
      await panel.locator('[data-set-sub="keywords"]').click();
      return panel.locator('[data-sub="keywords"]');
    };
    let card = await openKeywords();
    const quick = card.getByRole("textbox", {
      name: "New keyword",
      exact: true,
    });
    await expect(quick).toBeEnabled();
    await quick.fill("Rip current");
    await quick.press("Enter");
    const row = card.getByRole("listitem").filter({ hasText: "Rip current" });
    await expect(row).toHaveCount(1);
    const path = `/cloud-api/api/projects/${project.id}/keywords`;
    const created = await json<{
      keywords: Array<{ label: string; enabled: boolean; id: string }>;
    }>(await api(context, path));
    expect(created.keywords).toHaveLength(1);
    expect(created.keywords[0]).toMatchObject({
      label: "Rip current",
      enabled: true,
    });
    await page.reload();
    await openProjectInUi(page, project.id);
    card = await openKeywords();
    await expect(
      card.getByRole("listitem").filter({ hasText: "Rip current" }),
    ).toHaveCount(1);
    await card
      .getByRole("button", { name: "Edit Rip current", exact: true })
      .click();
    await card
      .getByRole("button", { name: "Disable keyword", exact: true })
      .click();
    await expect(card.getByText("Not marked while disabled")).toBeVisible();
    const disabled = await json<typeof created>(await api(context, path));
    expect(disabled.keywords[0]).toMatchObject({
      id: created.keywords[0]!.id,
      enabled: false,
    });
    await card
      .getByRole("button", { name: "Restore Rip current", exact: true })
      .click();
    await expect(
      card.getByRole("button", { name: "Edit Rip current", exact: true }),
    ).toBeEnabled();
    const enabled = await json<typeof created>(await api(context, path));
    expect(enabled.keywords[0]).toMatchObject({
      id: created.keywords[0]!.id,
      enabled: true,
    });
    await quick.fill("RIP CURRENT");
    await quick.press("Enter");
    await expect(card.getByRole("alert")).toContainText("already used");
    const after = await json<typeof created>(await api(context, path));
    expect(after.keywords).toHaveLength(1);
    await card.getByRole("button", { name: "Add with details…" }).click();
    const form = card.locator("[data-kw-form]");
    await form
      .getByRole("textbox", { name: "Keyword", exact: true })
      .fill("Ocean");
    await form
      .getByRole("textbox", { name: "Description · optional" })
      .fill("Water");
    await form.getByRole("button", { name: "+ Add phrase" }).click();
    await form.getByRole("textbox", { name: "Phrase 1" }).fill("Mar");
    await form
      .getByRole("combobox", { name: "Language for phrase 1" })
      .selectOption("es");
    await form
      .getByRole("button", { name: "Add keyword", exact: true })
      .click();
    await expect(card.getByText("Added “Ocean” with 2 phrases.")).toBeVisible();
    await card.getByRole("searchbox", { name: "Find keywords" }).fill("Mar");
    await expect(card.getByRole("listitem")).toHaveCount(1);
    await card.getByRole("button", { name: "Edit Ocean" }).click();
    await form
      .getByRole("textbox", { name: "Keyword", exact: true })
      .fill("Sea");
    await form.getByRole("button", { name: "Disable phrase Mar" }).click();
    await form
      .getByRole("button", { name: "Save keyword", exact: true })
      .click();
    await expect(card.getByText("Saved “Sea”.")).toBeVisible();
    await page.reload();
    await openProjectInUi(page, project.id);
    card = await openKeywords();
    await expect(card.getByText("Sea", { exact: true })).toBeVisible();
    await expect(
      card.getByText("Also matches: Mar (Spanish) · disabled"),
    ).toBeVisible();
    await card.getByRole("button", { name: "Edit Sea" }).click();
    await form.getByRole("button", { name: "Restore phrase Mar" }).click();
    await form
      .getByRole("button", { name: "Save keyword", exact: true })
      .click();
    await expect(card.getByText("Saved “Sea” with 2 phrases.")).toBeVisible();
    await page.reload();
    await openProjectInUi(page, project.id);
    card = await openKeywords();
    await expect(
      card.getByText("Also matches: Mar (Spanish)", { exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});
test("RS-1008 a keyword added in settings is marked in a video and a web page, by language", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    await page.route("https://www.youtube.com/**", (route) => route.abort());
    const name = "RS-1008 readers " + randomUUID();
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    // English: "This fixture has accurate word timing. Click any word…"
    await json(
      await api(
        context,
        `/__fixture/projects/${project.id}/transcript`,
        "POST",
      ),
    );
    const webPage = await api(context, base + "/sources", "POST", {
      kind: "web_page",
      idempotencyKey: randomUUID(),
      bibliography: {
        title: { value: "Synthetic saved page", state: "confirmed" },
      },
      details: {
        extraction: {
          status: "ready",
          text: "An accurate word about timing on a saved page.",
        },
      },
    });
    expect(webPage.status(), await webPage.text()).toBe(201);
    await page.reload();
    await openProjectInUi(page, project.id);
    await page.locator("[data-gear]").click();
    const dialog = page.getByRole("dialog", {
      name: "Project settings · " + name,
    });
    await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
    await dialog.locator('[data-set-sub="keywords"]').click();
    const card = dialog.locator('[data-sub="keywords"]');
    const quick = card.getByRole("textbox", {
      name: "New keyword",
      exact: true,
    });
    await quick.fill("Accurate");
    await quick.press("Enter");
    await expect(card.getByText(/^Added “Accurate”/)).toBeVisible();
    await card.getByRole("button", { name: "Add with details…" }).click();
    const form = card.locator("[data-kw-form]");
    await form
      .getByRole("textbox", { name: "Keyword", exact: true })
      .fill("Timing");
    await form.getByRole("button", { name: "+ Add phrase" }).click();
    await form.getByRole("textbox", { name: "Phrase 1" }).fill("word");
    await form
      .getByRole("combobox", { name: "Language for phrase 1" })
      .selectOption("es");
    await form
      .getByRole("button", { name: "Add keyword", exact: true })
      .click();
    await expect(
      card.getByText(/^Added “Timing” with 2 phrases/),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();

    const chip = (label: string) =>
      page.getByRole("button", {
        name: new RegExp(`^${label}, \\d+ mentions?\\. Jump to next`),
      });
    for (const title of [
      "Synthetic browser transcript",
      "Synthetic saved page",
    ]) {
      await page
        .getByRole("navigation", { name: "Research" })
        .locator('[data-restab="sources"], button:text-is("Sources")')
        .click();
      await page.getByRole("button", { name: title, exact: true }).click();
      await expect(chip("Accurate")).toBeVisible();
      await expect(chip("Timing")).toBeVisible();
      // The Spanish phrase is in both English texts, and in neither row.
      await expect(chip("word")).toHaveCount(0);
      await expect(page.getByTitle(/^No hits here: \S/)).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});

test("RS-1008 a keyword count opens its sources whatever the list was filtered to", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    await page.route("https://www.youtube.com/**", (route) => route.abort());
    const name = "RS-1008 count link " + randomUUID();
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", { name }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    await json(
      await api(
        context,
        `/__fixture/projects/${project.id}/transcript`,
        "POST",
      ),
    );
    await json(
      await api(context, base + "/keywords", "POST", {
        label: "Accurate",
        idempotencyKey: randomUUID(),
      }),
    );
    // Another source, without the keyword.
    const saved = await json<{ id: string }>(
      await api(context, base + "/sources", "POST", {
        kind: "web_page",
        idempotencyKey: randomUUID(),
        bibliography: {
          title: { value: "Synthetic saved page", state: "confirmed" },
        },
      }),
    );
    // Complete an actual exact-version keyword scan, with synthetic retained
    // transcript objects and no external worker/provider calls.
    await json(
      await api(
        context,
        `/__fixture/projects/${project.id}/keyword-scan`,
        "POST",
      ),
    );
    await page.reload();
    await openProjectInUi(page, project.id);
    const video = page.getByRole("button", {
      name: "Synthetic browser transcript",
      exact: true,
    });
    const kind = page.getByRole("combobox", { name: "Kind" });
    const search = page.getByRole("searchbox", { name: "Search sources" });
    const openCount = async () => {
      await page.locator("[data-gear]").click();
      const dialog = page.getByRole("dialog", {
        name: "Project settings · " + name,
      });
      await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
      await dialog.locator('[data-set-sub="keywords"]').click();
      await dialog.locator("[data-kw-count]").click();
      await expect(dialog).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: /^Accurate \d+$/ }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(video).toBeVisible();
      await expect(kind).toHaveValue("any");
      await expect(search).toHaveValue("");
    };
    await expect(video).toBeVisible();
    await kind.selectOption("Web page");
    await expect(video).toHaveCount(0);
    await openCount();
    // The same count again, after filtering its own list.
    await search.fill("no such source");
    await expect(video).toHaveCount(0);
    await openCount();

    const hide = async (id: string) => {
      const { version } = await json<{ version: number }>(
        await api(context, `${base}/sources/${id}`),
      );
      await json(
        await api(context, `${base}/sources/${id}`, "PATCH", {
          expectedVersion: version,
          hidden: true,
        }),
      );
      await page.reload();
      await openProjectInUi(page, project.id);
    };
    const showHidden = (count: number) =>
      page.getByRole("button", { name: `Show hidden (${count})` });
    const back = page.getByRole("button", { name: "← Back to Sources" });
    // From the hidden sources, a count still opens the source that is not.
    await hide(saved.id);
    await showHidden(1).click();
    await expect(back).toBeVisible();
    await expect(video).toHaveCount(0);
    await openCount();
    await expect(showHidden(1)).toBeVisible();

    // A hidden source is not counted in the visible total. The settings
    // count is no longer a link, and the explicit hidden view still works.
    const [{ id: videoId }] = await json<[{ id: string }]>(
      await api(context, base + "/sources?hidden=exclude&limit=10"),
    );
    await hide(videoId);
    await expect(showHidden(2)).toBeVisible();
    await expect(video).toHaveCount(0);
    await page.locator("[data-gear]").click();
    const dialog = page.getByRole("dialog", {
      name: "Project settings · " + name,
    });
    await dialog.locator('[data-set-sub="keywords"]').click();
    await expect(dialog.locator(".ps-kw-count-plain")).toHaveText("No matches");
    await expect(dialog.locator("[data-kw-count]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await showHidden(2).click();
    await expect(back).toBeVisible();
    await expect(video).toBeVisible();
    await back.click();
    await expect(video).toHaveCount(0);
    await expect(showHidden(2)).toBeVisible();
  } finally {
    await context.close();
  }
});

test("RS-1008 a Producer approves and rejects Researcher suggestions in settings", async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const [owner, researcher] = await Promise.all(
    [0, 1].map(() => browser.newContext({ ignoreHTTPSErrors: true })),
  );
  try {
    const page = await signIn(owner!, role285Codes[0]);
    const researcherPage = await signIn(researcher!, role285Codes[3]);
    const name = "RS-1008 suggestions " + randomUUID();
    const project = await json<{ id: string }>(
      await api(owner!, "/cloud-api/api/projects", "POST", { name }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    const invited = await json<{ id: string; version: number }>(
      await api(owner!, base + "/members/by-email", "POST", {
        email: role285Codes[3] + "@example.test",
        role: "researcher",
        idempotencyKey: randomUUID(),
      }),
    );
    expect(
      (
        await api(
          researcher!,
          "/cloud-api/api/project-invitations/" + invited.id,
          "PATCH",
          {
            decision: "accept",
            expectedVersion: invited.version,
            idempotencyKey: randomUUID(),
          },
        )
      ).status(),
    ).toBe(200);
    const bread = await json<{ keyword: { id: string } }>(
      await api(owner!, base + "/keywords", "POST", {
        label: "Bread",
        idempotencyKey: randomUUID(),
      }),
    );
    const suggest = (body: object) =>
      api(researcher!, base + "/keyword-suggestions", "POST", {
        ...body,
        idempotencyKey: randomUUID(),
      });
    const riptide = await json<{ suggestion: { id: string } }>(
      await suggest({
        proposedLabel: "Rip current",
        proposedDescription: "Water moving away from the beach",
        language: "en",
        phrase: "riptide",
        rationale: "Lifeguards use this word",
      }),
    );
    expect(
      (
        await suggest({
          keywordId: bread.keyword.id,
          language: "es",
          phrase: "pan",
        })
      ).status(),
    ).toBe(200);
    const open = async (target: Page) => {
      await target.reload();
      await openProjectInUi(target, project.id);
      await target.locator("[data-gear]").click();
      const dialog = target.getByRole("dialog", {
        name: "Project settings · " + name,
      });
      await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
      await dialog.locator('[data-set-sub="keywords"]').click();
      const card = dialog.locator('[data-sub="keywords"]');
      await expect(card.locator("[data-kw-summary]")).toContainText(
        "1 keyword",
      );
      return card;
    };

    // Someone without the right sees no review, and the server refuses one.
    const readOnly = await open(researcherPage);
    await expect(readOnly.getByText("Bread")).toBeVisible();
    await expect(readOnly.locator("[data-kw-suggestions]")).toHaveCount(0);
    expect(
      (
        await api(
          researcher!,
          `${base}/keyword-suggestions/${riptide.suggestion.id}/review`,
          "POST",
          {
            action: "approve",
            expectedSuggestionVersion: 1,
            expectedKeywordSetVersion: 2,
            idempotencyKey: randomUUID(),
          },
        )
      ).status(),
    ).toBe(403);

    const card = await open(page);
    const suggestions = card.locator("[data-kw-suggestions]");
    await expect(suggestions.getByRole("listitem")).toHaveCount(2);
    for (const [width, height] of [
      [1280, 800],
      [1024, 768],
    ] as const) {
      await page.setViewportSize({ width, height });
      await suggestions.scrollIntoViewIfNeeded();
      for (const button of await suggestions.getByRole("button").all()) {
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }
      await testInfo.attach(`rs-1008-pending-suggestion-${width}x${height}`, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    }
    await card
      .getByRole("button", { name: "Approve riptide", exact: true })
      .click();
    await expect(
      card.getByText("Approved “riptide” for “Rip current”."),
    ).toBeVisible();
    await expect(
      card.getByRole("button", { name: "Approve pan", exact: true }),
    ).toBeFocused();
    await card.getByRole("button", { name: "Reject pan", exact: true }).click();
    await expect(
      card.getByText("Rejected “pan”. Keywords are unchanged."),
    ).toBeVisible();
    await expect(suggestions).toHaveCount(0);

    const saved = await json<{
      keywords: {
        label: string;
        aliases: { language: string; phrase: string }[];
      }[];
      suggestions: { phrase: string; state: string }[];
    }>(await api(owner!, base + "/keywords"));
    expect(
      Object.fromEntries(
        saved.keywords.map((keyword) => [
          keyword.label,
          keyword.aliases.map((a) => `${a.language}:${a.phrase}`).sort(),
        ]),
      ),
    ).toEqual({
      Bread: ["mul:Bread"],
      "Rip current": ["en:riptide", "mul:Rip current"],
    });
    expect(
      Object.fromEntries(saved.suggestions.map((s) => [s.phrase, s.state])),
    ).toEqual({ riptide: "approved", pan: "rejected" });
    await page.reload();
    await openProjectInUi(page, project.id);
    await page.locator("[data-gear]").click();
    await page.locator('[data-set-sub="keywords"]').click();
    await expect(
      page.locator('[data-sub="keywords"] [data-kw-summary]'),
    ).toContainText("2 keywords");
  } finally {
    await Promise.all([owner!.close(), researcher!.close()]);
  }
});

test("RS-1008 signed-in role matrix and revoked or archived writes", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all(
    [
      "owner",
      "administrator",
      "editor",
      "researcher",
      "viewer",
      "outsider",
    ].map(() => browser.newContext({ ignoreHTTPSErrors: true })),
  );
  try {
    const [owner, admin, editor, researcher, viewer, outsider] = contexts;
    const pages: Page[] = [];
    for (const [i, code] of role285Codes.entries()) {
      pages.push(await signIn(contexts[i]!, code));
    }
    const [, , editorPage, researcherPage, viewerPage] = pages;
    const name = "RS-1008 roles " + randomUUID();
    const project = await json<{ id: string }>(
      await api(owner!, "/cloud-api/api/projects", "POST", { name }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    const path = base + "/keywords";
    for (const [context, code, role] of [
      [admin!, role285Codes[1], "administrator"],
      [editor!, role285Codes[2], "editor"],
      [researcher!, role285Codes[3], "researcher"],
      [viewer!, role285Codes[4], "viewer"],
    ] as const) {
      const pending = await json<{ id: string; version: number }>(
        await api(owner!, base + "/members/by-email", "POST", {
          email: code + "@example.test",
          role,
          idempotencyKey: randomUUID(),
        }),
      );
      expect(
        (
          await api(
            context,
            "/cloud-api/api/project-invitations/" + pending.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: pending.version,
              idempotencyKey: randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
    }
    const created = await json<{
      keyword: {
        id: string;
        version: number;
        aliases: Array<{
          id: string;
          version: number;
          phrase: string;
          language: string;
          enabled: boolean;
        }>;
      };
    }>(
      await api(owner!, path, "POST", {
        label: "Tide",
        idempotencyKey: randomUUID(),
      }),
    );
    await json<typeof created>(
      await api(owner!, path, "POST", {
        label: "Harbor",
        idempotencyKey: randomUUID(),
      }),
    );
    const payload = (keyword: typeof created.keyword, label: string) => ({
      label,
      description: null,
      expectedKeywordVersion: keyword.version,
      aliases: keyword.aliases.map(
        ({ id, version, phrase, language, enabled }) => ({
          id,
          expectedAliasVersion: version,
          phrase,
          language,
          enabled,
        }),
      ),
      idempotencyKey: randomUUID(),
    });
    const open = async (page: Page) => {
      await page.reload();
      await openProjectInUi(page, project.id);
      await page.locator("[data-gear]").click();
      const dialog = page.getByRole("dialog", {
        name: "Project settings · " + name,
      });
      await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
      await dialog.locator('[data-set-sub="keywords"]').click();
      const card = dialog.locator('[data-sub="keywords"]');
      await expect(card.locator("[data-kw-summary]")).toContainText(
        "2 keywords",
      );
      return card;
    };
    for (const [context, page] of [
      [editor!, editorPage!],
      [researcher!, researcherPage!],
      [viewer!, viewerPage!],
    ] as const) {
      const card = await open(page);
      await expect(
        card.getByRole("textbox", { name: "New keyword" }),
      ).toHaveCount(0);
      await expect(card.getByRole("button", { name: "Edit Tide" })).toHaveCount(
        0,
      );
      await card.getByRole("searchbox", { name: "Find keywords" }).fill("Tide");
      await expect(card.getByRole("listitem")).toHaveCount(1);
      expect(
        (
          await api(context, path, "POST", {
            label: "Forbidden",
            idempotencyKey: randomUUID(),
          })
        ).status(),
      ).toBe(403);
      expect(
        (
          await api(
            context,
            path + "/" + created.keyword.id + "/details",
            "PATCH",
            payload(created.keyword, "Forbidden"),
          )
        ).status(),
      ).toBe(403);
    }
    expect((await api(outsider!, path)).status()).toBe(403);
    expect(
      (
        await api(
          outsider!,
          path + "/" + created.keyword.id + "/details",
          "PATCH",
          payload(created.keyword, "Foreign"),
        )
      ).status(),
    ).toBe(403);
    // A former Producer cannot forge a new command after the role changes.
    const roster = await json<Member[]>(await api(owner!, base + "/members"));
    const adminMember = roster.find(
      (member) => member.role === "administrator",
    )!;
    expect(adminMember).toBeDefined();
    expect(
      (
        await api(owner!, base + "/members/" + adminMember.userId, "PATCH", {
          role: "researcher",
          expectedVersion: adminMember.version,
        })
      ).status(),
    ).toBe(204);
    expect(
      (
        await api(admin!, path, "POST", {
          label: "Revoked role witness",
          idempotencyKey: randomUUID(),
        })
      ).status(),
    ).toBe(403);
    const membership = await json<{ project: { version: number } }>(
      await api(owner!, base + "/my-membership"),
    );
    expect(
      (
        await api(owner!, base + "/state/archive", "POST", {
          expectedVersion: membership.project.version,
          idempotencyKey: randomUUID(),
        })
      ).status(),
    ).toBe(200);
    const archivedWrite = await api(owner!, path, "POST", {
      label: "Archived write witness",
      idempotencyKey: randomUUID(),
    });
    expect(archivedWrite.status()).toBe(409);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

test("RS-1008 signed-in Producers reject stale edits and replay lost response", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all(
    ["owner", "administrator"].map(() =>
      browser.newContext({ ignoreHTTPSErrors: true }),
    ),
  );
  try {
    const [owner, admin] = contexts;
    const pages: Page[] = [];
    for (const [i, code] of role285Codes.slice(0, 2).entries()) {
      pages.push(await signIn(contexts[i]!, code));
    }
    const [ownerPage, adminPage] = pages;
    const name = "RS-1008 roles " + randomUUID();
    const project = await json<{ id: string }>(
      await api(owner!, "/cloud-api/api/projects", "POST", { name }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    const path = base + "/keywords";
    for (const [context, code, role] of [
      [admin!, role285Codes[1], "administrator"],
    ] as const) {
      const pending = await json<{ id: string; version: number }>(
        await api(owner!, base + "/members/by-email", "POST", {
          email: code + "@example.test",
          role,
          idempotencyKey: randomUUID(),
        }),
      );
      expect(
        (
          await api(
            context,
            "/cloud-api/api/project-invitations/" + pending.id,
            "PATCH",
            {
              decision: "accept",
              expectedVersion: pending.version,
              idempotencyKey: randomUUID(),
            },
          )
        ).status(),
      ).toBe(200);
    }
    const created = await json<{
      keyword: {
        id: string;
        version: number;
        aliases: Array<{
          id: string;
          version: number;
          phrase: string;
          language: string;
          enabled: boolean;
        }>;
      };
    }>(
      await api(owner!, path, "POST", {
        label: "Tide",
        idempotencyKey: randomUUID(),
      }),
    );
    const other = await json<typeof created>(
      await api(owner!, path, "POST", {
        label: "Harbor",
        idempotencyKey: randomUUID(),
      }),
    );
    const payload = (keyword: typeof created.keyword, label: string) => ({
      label,
      description: null,
      expectedKeywordVersion: keyword.version,
      aliases: keyword.aliases.map(
        ({ id, version, phrase, language, enabled }) => ({
          id,
          expectedAliasVersion: version,
          phrase,
          language,
          enabled,
        }),
      ),
      idempotencyKey: randomUUID(),
    });
    const open = async (page: Page) => {
      await page.reload();
      await openProjectInUi(page, project.id);
      await page.locator("[data-gear]").click();
      const dialog = page.getByRole("dialog", {
        name: "Project settings · " + name,
      });
      await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
      await dialog.locator('[data-set-sub="keywords"]').click();
      const card = dialog.locator('[data-sub="keywords"]');
      await expect(card.locator("[data-kw-summary]")).toContainText(
        "2 keywords",
      );
      return card;
    };
    const ownerCard = await open(ownerPage!);
    const adminCard = await open(adminPage!);
    await ownerCard
      .getByRole("button", { name: "Edit Tide", exact: true })
      .click();
    await adminCard
      .getByRole("button", { name: "Edit Tide", exact: true })
      .click();
    const ownerForm = ownerCard.locator("[data-kw-form]");
    const adminForm = adminCard.locator("[data-kw-form]");
    await ownerForm
      .getByRole("textbox", { name: "Keyword", exact: true })
      .fill("Tidal");
    await adminForm
      .getByRole("textbox", { name: "Keyword", exact: true })
      .fill("Tidal rival");
    await ownerForm
      .getByRole("button", { name: "Save keyword", exact: true })
      .click();
    await expect(ownerCard.getByText("Saved “Tidal”.")).toBeVisible();
    await adminForm
      .getByRole("button", { name: "Save keyword", exact: true })
      .click();
    await expect(adminForm.getByRole("alert")).toContainText(
      "changed in another session",
    );
    await expect(
      adminForm.getByRole("textbox", { name: "Keyword", exact: true }),
    ).toHaveValue("Tidal rival");
    await adminForm
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    // A change to a different keyword with its original version is not rejected.
    expect(
      (
        await api(
          admin!,
          path + "/" + other.keyword.id + "/details",
          "PATCH",
          payload(other.keyword, "Harbour"),
        )
      ).status(),
    ).toBe(200);
    // The first real POST reaches the server, but the browser loses its response.
    const keys: string[] = [];
    await ownerPage!.route(
      "**/cloud-api/api/projects/" + project.id + "/keywords",
      async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        keys.push(route.request().postDataJSON().idempotencyKey);
        if (keys.length === 1) {
          const response = await route.fetch();
          expect(response.status()).toBe(201);
          await route.abort("failed");
        } else await route.continue();
      },
    );
    const quick = ownerCard.getByRole("textbox", {
      name: "New keyword",
      exact: true,
    });
    await quick.fill("Lost reply witness");
    await quick.press("Enter");
    const retry = ownerCard.getByRole("button", { name: "Retry save" });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(
      ownerCard.getByText("Added “Lost reply witness”."),
    ).toBeVisible();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    const list = await json<{ keywords: Array<{ label: string }> }>(
      await api(owner!, path),
    );
    expect(list.keywords.map((k) => k.label).sort()).toEqual([
      "Harbour",
      "Lost reply witness",
      "Tidal",
    ]);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

test("RS-1008 pending keyword reads and writes cannot leak into a different project", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  let release: (() => void) | undefined;
  try {
    const page = await signIn(ctx, "alice");
    const create = async (label: string) => {
      const name = "RS-1008 " + label + " " + randomUUID();
      const { id } = await json<{ id: string }>(
        await api(ctx, "/cloud-api/api/projects", "POST", { name }),
      );
      const path = "/cloud-api/api/projects/" + id + "/keywords";
      await json(
        await api(ctx, path, "POST", { label, idempotencyKey: randomUUID() }),
      );
      return { id, name, path, label };
    };
    const first = await create("Old scope witness");
    const next = await create("New scope witness");
    await page.reload();
    await openProjectInUi(page, first.id);
    const open = async (project: typeof first) => {
      await page.locator("[data-gear]").click();
      const dialog = page.getByRole("dialog", {
        name: "Project settings · " + project.name,
      });
      await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
      await dialog.locator('[data-set-sub="keywords"]').click();
      return dialog;
    };
    const card = (dialog: Locator) => dialog.locator('[data-sub="keywords"]');
    const waitHeld = async (method: "GET" | "POST") => {
      let captured!: () => void;
      const requested = new Promise<void>((resolve) => {
        captured = resolve;
      });
      let complete!: () => void;
      const finished = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let seen = false;
      const handler = async (route: import("@playwright/test").Route) => {
        if (seen || route.request().method() !== method)
          return route.continue();
        seen = true;
        try {
          const response = await route.fetch();
          expect(response.status()).toBe(method === "GET" ? 200 : 201);
          captured();
          await held;
          // Closing a real panel can abort the fetch before this old response arrives.
          await route.fulfill({ response }).catch(() => {});
        } finally {
          complete();
        }
      };
      await page.route("**" + first.path, handler);
      return {
        requested,
        finished,
        unroute: () => page.unroute("**" + first.path, handler),
      };
    };
    const read = await waitHeld("GET");
    let old = await open(first);
    await read.requested;
    await expect(card(old).getByText("Reading keywords…")).toBeVisible();
    await old.locator("[data-set-close]").click();
    await openProjectInUi(page, next.id);
    let current = await open(next);
    await expect(
      card(current).getByText(next.label, { exact: true }),
    ).toBeVisible();
    release!();
    await read.finished;
    await read.unroute();
    release = undefined;
    await expect(
      card(current).getByText(first.label, { exact: true }),
    ).toHaveCount(0);
    await expect(card(current).locator("[data-kw-summary]")).toHaveText(
      "1 keyword",
    );
    await current.locator("[data-set-close]").click();
    await openProjectInUi(page, first.id);
    old = await open(first);
    await expect(
      card(old).getByText(first.label, { exact: true }),
    ).toBeVisible();
    const write = await waitHeld("POST");
    const quick = card(old).getByRole("textbox", {
      name: "New keyword",
      exact: true,
    });
    await quick.fill("Committed but late");
    await quick.press("Enter");
    await write.requested;
    await old.locator("[data-set-close]").click();
    await openProjectInUi(page, next.id);
    current = await open(next);
    await expect(
      card(current).getByText(next.label, { exact: true }),
    ).toBeVisible();
    release!();
    await write.finished;
    await write.unroute();
    release = undefined;
    await expect(
      card(current).getByText("Committed but late", { exact: true }),
    ).toHaveCount(0);
    await expect(
      card(current).getByText("Added “Committed but late”."),
    ).toHaveCount(0);
    await expect(card(current).locator("[data-kw-summary]")).toHaveText(
      "1 keyword",
    );
    const persisted = await json<{ keywords: Array<{ label: string }> }>(
      await api(ctx, first.path),
    );
    expect(persisted.keywords.map((k) => k.label).sort()).toEqual(
      ["Committed but late", first.label].sort(),
    );
  } finally {
    release?.();
    await ctx.close();
  }
});

test("RS-1008 revoked Producer write refreshes membership before retry", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const admin = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await signIn(owner, role285Codes[0]);
    const page = await signIn(admin, role285Codes[1]);
    const name = "RS-1008 revoked Producer " + randomUUID();
    const { id } = await json<{ id: string }>(
      await api(owner, "/cloud-api/api/projects", "POST", { name }),
    );
    const base = "/cloud-api/api/projects/" + id;
    const path = base + "/keywords";
    const invitation = await json<{ id: string; version: number }>(
      await api(owner, base + "/members/by-email", "POST", {
        email: role285Codes[1] + "@example.test",
        role: "administrator",
        idempotencyKey: randomUUID(),
      }),
    );
    expect(
      (
        await api(
          admin,
          "/cloud-api/api/project-invitations/" + invitation.id,
          "PATCH",
          {
            decision: "accept",
            expectedVersion: invitation.version,
            idempotencyKey: randomUUID(),
          },
        )
      ).status(),
    ).toBe(200);
    await json(
      await api(owner, path, "POST", {
        label: "Role witness",
        idempotencyKey: randomUUID(),
      }),
    );
    await page.reload();
    await openProjectInUi(page, id);
    await page.locator("[data-gear]").click();
    const dialog = page.getByRole("dialog", {
      name: "Project settings · " + name,
    });
    await expect(dialog.locator("[data-mem-summary]")).toBeVisible();
    await dialog.locator('[data-set-sub="keywords"]').click();
    const card = dialog.locator('[data-sub="keywords"]');
    const quick = card.getByRole("textbox", {
      name: "New keyword",
      exact: true,
    });
    await expect(quick).toBeEnabled();
    await quick.fill("Rejected role witness");
    const roster = await json<Member[]>(await api(owner, base + "/members"));
    const member = roster.find((m) => m.role === "administrator")!;
    expect(member).toBeDefined();
    // Revoke while this already-open panel still has the earlier role.
    await page.route("**" + path, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      expect(
        (
          await api(owner, base + "/members/" + member.userId, "PATCH", {
            role: "researcher",
            expectedVersion: member.version,
          })
        ).status(),
      ).toBe(204);
      await route.continue();
    });
    const refusal = page.waitForResponse(
      (res) => res.url().endsWith(path) && res.request().method() === "POST",
    );
    await quick.press("Enter");
    expect((await refusal).status()).toBe(403);
    // The account refresh remounts settings with the verified new role.
    await expect(
      page.getByRole("status", { name: "Your role: Researcher" }),
    ).toBeVisible();
    await expect(dialog).toContainText("You: Researcher");
    await dialog.locator('[data-set-sub="keywords"]').click();
    await expect(card.getByText("Role witness", { exact: true })).toBeVisible();
    await expect(quick).toHaveCount(0);
    await expect(
      card.getByRole("button", { name: "Edit Role witness" }),
    ).toHaveCount(0);
    const persisted = await json<{ keywords: Array<{ label: string }> }>(
      await api(owner, path),
    );
    expect(persisted.keywords.map((k) => k.label)).toEqual(["Role witness"]);
  } finally {
    await Promise.all([owner.close(), admin.close()]);
  }
});

test("#1072 Sources reopens read-only after an Editor becomes a Viewer during a sign-in outage", async ({
  browser,
}) => {
  const p = await sharedProject(browser, ["expiry622owner", "expiry622editor"]);
  const listReady = deferred();
  const listRequested = deferred();
  try {
    const [owner, editor] = p.actors as [Actor, Actor];
    const { page } = editor;
    const { sourceId } = await json<{ sourceId: string }>(
      await api(
        owner.context,
        `/__fixture/projects/${p.id}/transcript`,
        "POST",
      ),
    );
    await openCaptureSource(page, p.id, sourceId);
    const sessionPath = "**/cloud-api/api/session";
    await page.route(sessionPath, (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: "signin_unavailable" } },
      }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const retry = page.locator("[data-sync-retry]");
    await expect(retry).toBeVisible();

    const member = (
      await json<Member[]>(await api(owner.context, p.root + "/members"))
    ).find(({ userId }) => userId === editor.id)!;
    expect(
      (
        await api(owner.context, p.root + "/members/" + editor.id, "PATCH", {
          role: "viewer",
          expectedVersion: member.version,
        })
      ).status(),
    ).toBe(204);
    await page.route("**/cloud-api/api/projects", async (route) => {
      listRequested.release();
      await listReady.promise;
      await route.continue();
    });
    await page.unroute(sessionPath);
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(p.root + "/my-membership") && response.ok(),
      ),
      retry.click(),
    ]);
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="sources"], button:text-is("Sources")')
      .click();
    const sources = page.getByRole("region", { name: "Research sources" });
    await listRequested.promise;
    const add = sources.getByRole("button", { name: "+ Add source" });
    await expect(add).toBeDisabled();
    listReady.release();
    await expect(sources.locator(`[data-srow="${sourceId}"]`)).toBeVisible();
    await expect(
      page
        .locator(".research-frame-header")
        .getByRole("status", { name: "Your role: Viewer, read only" }),
    ).toBeVisible();
    await expect(add).toBeDisabled();
  } finally {
    listReady.release();
    await p.close();
  }
});

for (const scenario of [
  "same image",
  "different bytes",
  "different person",
  "different project",
  "discarded draft",
] as const) {
  test(`#1072 retry an unconfirmed image save with ${scenario}`, async ({
    browser,
  }) => {
    const p = await sharedProject(
      browser,
      scenario === "different person"
        ? ["expiry772owner", "expiry772other"]
        : ["expiry772owner"],
    );
    try {
      const [actor, other] = p.actors as [Actor, Actor?];
      const { page, context } = actor;
      const nextProject =
        scenario === "different project"
          ? await json<{ id: string }>(
              await api(context, accessListPath, "POST", {
                name: "Second image project " + randomUUID(),
              }),
            )
          : undefined;
      const pictures = (
        await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 8;
          const context = canvas.getContext("2d")!;
          return ["#aabbcc", "#aaccbb"].map((color) => {
            context.fillStyle = color;
            context.fillRect(0, 0, 8, 8);
            return Array.from(
              atob(canvas.toDataURL("image/png").split(",")[1]!),
              (c) => c.charCodeAt(0),
            );
          });
        })
      ).map((bytes) => ({
        name: "fixture.png",
        mimeType: "image/png",
        buffer: Buffer.from(bytes),
      }));
      const dialog = page.getByRole("dialog", { name: "Add a source" });
      const upload = dialog.getByLabel("Image or audio file");
      const title = dialog.getByRole("textbox", {
        name: "Title · required",
        exact: true,
      });
      const save = dialog.getByRole("button", {
        name: "Add file",
        exact: true,
      });
      const openUpload = async () => {
        await page.getByRole("button", { name: "+ Add source" }).click();
        await dialog.getByRole("tab", { name: "File", exact: true }).click();
        await dialog
          .getByRole("button", { name: "File copy or preview" })
          .click();
      };
      const submit = async (picture = pictures[0]!) => {
        await upload.setInputFiles(picture);
        await title.fill("Synthetic still");
        await save.click();
      };
      const attempts: { id: string; key: string }[] = [];
      await page.route("**/stills/from-file", async (route) => {
        const request = route.request();
        const form = await new Response(
          Uint8Array.from(request.postDataBuffer()!),
          {
            headers: { "content-type": request.headers()["content-type"]! },
          },
        ).formData();
        const { idempotencyKey: key } = JSON.parse(
          String(form.get("metadata")),
        ) as { idempotencyKey: string };
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        attempts.push({ id: (await response.json()).id, key });
        if (attempts.length === 1) {
          await context.clearCookies();
          if (scenario === "same image") await route.abort("failed");
          else await route.fulfill(unauthorized);
        } else await route.fulfill({ response });
      });

      await openUpload();
      await submit();
      if (scenario === "same image") {
        await expect(
          page.getByRole("heading", { name: "VERA is unavailable" }),
        ).toBeVisible();
        await page.getByRole("button", { name: "Try now" }).click();
      }
      await expect(
        page.getByRole("alertdialog", { name: "Your session has ended" }),
      ).toBeVisible();
      await readmitExpiredProject(
        context,
        page,
        other?.name ?? actor.name,
        other?.id ?? actor.id,
      );
      if (other) {
        await expect(dialog).toHaveCount(0);
        await openProjectInUi(page, p.id);
        await openUpload();
      } else {
        await expect(dialog).toBeVisible();
        if (scenario === "discarded draft" || nextProject) {
          await dialog
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
          await expect(dialog).toHaveCount(0);
          if (nextProject) await openProjectInUi(page, nextProject.id);
          await openUpload();
        }
      }
      await submit(
        scenario === "different bytes"
          ? pictures[1]!
          : { ...pictures[0]!, name: "renamed.png" },
      );
      await expect(dialog).toHaveCount(0);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]!.key).toBeTruthy();

      if (scenario === "same image") {
        expect(attempts[1]).toEqual(attempts[0]);
        expect(await paged<SharedItem>(actor, p.root + "/items")).toHaveLength(
          1,
        );
        // A new draft after the confirmed save can intentionally reuse the file.
        await page
          .getByRole("navigation", { name: "Research" })
          .locator('[data-restab="sources"], button:text-is("Sources")')
          .click();
        await openUpload();
        await submit();
        await expect(dialog).toHaveCount(0);
        expect(attempts).toHaveLength(3);
        expect(attempts[2]!.key).not.toBe(attempts[0]!.key);
      } else {
        expect(attempts[1]!.key).not.toBe(attempts[0]!.key);
        expect(attempts[1]!.id).not.toBe(attempts[0]!.id);
      }
    } finally {
      await p.close();
    }
  });
}

for (const [state, preferred] of [
  ["never set", undefined],
  ["on", true],
  ["off", false],
] as const) {
  test(`1119 applies the project captions preference (${state}) to new requests`, async ({
    context,
  }) => {
    const page = await signIn(context, "alice");
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Captions preference " + state,
      }),
    );
    const base = "/cloud-api/api/projects/" + project.id;
    const settings = base + "/settings/source-captions";
    const batchPath = base + "/transcription-batches";
    if (preferred !== undefined) {
      expect(
        (
          await api(context, settings, "PATCH", {
            preferred,
            expectedVersion: 1,
            idempotencyKey: randomUUID(),
          })
        ).ok(),
      ).toBe(true);
    }
    const policy = preferred === false ? "force-generate" : "prefer-existing";
    const responseFor = (path: string, method: string) =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === path &&
          response.request().method() === method,
      );
    const openAdd = () =>
      page.getByRole("button", { name: "+ Add source", exact: true }).click();
    const add = page.getByRole("dialog", { name: "Add a source", exact: true });
    const bulk = page.getByRole("dialog", {
      name: "Add a source — Bulk add",
      exact: true,
    });

    await page.reload();
    await openProjectInUi(page, project.id);
    await openAdd();
    await add
      .getByLabel("Link", { exact: true })
      .fill("https://youtu.be/VERA275fake");
    const direct = responseFor(batchPath, "POST");
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    const added = await direct;
    expect(added.status()).toBe(201);
    expect(added.request().postDataJSON()).not.toHaveProperty("sourcePolicy");
    expect(await added.json()).toMatchObject({
      batch: { sourcePolicy: policy },
    });

    await expect(
      page.getByRole("region", { name: "Source workspace" }),
    ).toHaveCount(0);
    const addList = async (inputs: string, override?: "prefer-existing") => {
      await openAdd();
      const settingRead = responseFor(settings, "GET");
      await add.getByRole("button", { name: "Bulk add", exact: true }).click();
      expect(await (await settingRead).json()).toMatchObject({
        preferred: preferred ?? true,
        version: preferred === undefined ? 1 : 2,
      });
      const field = bulk.getByLabel("Source policy");
      await expect(field).toHaveValue(policy);
      if (override) await field.selectOption(override);
      await bulk
        .getByLabel("YouTube URLs or video IDs, one per line")
        .fill(inputs);
      const create = bulk.getByRole("button", {
        name: "Create batch",
        exact: true,
      });
      await expect(create).toBeDisabled();
      const preflight = responseFor(base + "/videos/preflight", "POST");
      await bulk
        .getByRole("button", { name: "Preflight 2", exact: true })
        .click();
      const checked = await preflight;
      expect(checked.ok()).toBe(true);
      expect(checked.request().postDataJSON().sourcePolicy).toBe(override);
      expect(await checked.json()).toMatchObject({
        options: { sourcePolicy: override ?? policy },
      });
      const creation = responseFor(batchPath, "POST");
      await create.click();
      const created = await creation;
      expect(created.status()).toBe(201);
      expect(created.request().postDataJSON().sourcePolicy).toBe(override);
      expect(created.request().postDataJSON().reviewedSourcePolicy).toBe(
        override ?? policy,
      );
      expect(await created.json()).toMatchObject({
        batch: { sourcePolicy: override ?? policy },
      });
      await expect(bulk).toHaveCount(0);
    };
    await addList("Captions001\nCaptions002");
    if (preferred === false)
      await addList("Captions003\nCaptions004", "prefer-existing");

    const immediate = immediateBatchRequest("https://youtu.be/Captions005");
    expect(immediate).not.toHaveProperty("sourcePolicy");
    expect(
      await json(await api(context, batchPath, "POST", immediate)),
    ).toMatchObject({
      batch: { sourcePolicy: policy, priority: "high" },
    });
  });
}

for (const [state, viewport] of [
  ["normal", { width: 1280, height: 800 }],
  ["narrow", { width: 390, height: 844 }],
] as const)
  test(`1169 website paid choices wait for an estimate and Create batch (${state} width)`, async ({
    context,
  }, testInfo) => {
    const page = await signIn(context, "alice");
    const [on, off] = await Promise.all(
      ["Paid on", "Paid off"].map(async (name) =>
        json<{ id: string }>(
          await api(context, "/cloud-api/api/projects", "POST", {
            name: `${name} ${state} 1169`,
          }),
        ),
      ),
    );
    // Both providers are made up and the batch request is answered here, so no
    // paid service can be reached.
    const provider = (service: string, displayName: string) => ({
      id: "fixture-" + service,
      service,
      displayName,
      adapterContractVersion: 1,
      configurationRevision: "cfg-1",
      capabilityRevision: "cap-1",
      supportedLanguages: [],
      inputModes: [
        service === "translation" ? "text_segments" : "direct_upload",
      ],
      disclosure: {
        version: 1,
        title: "What is sent",
        summary: `${displayName} receives ${service === "translation" ? "the transcript text" : "the audio track"} and deletes it when the job ends.`,
        dataCategories: [
          service === "translation" ? "transcript_text" : "audio_media",
        ],
        publishedAt: "2026-08-26T00:00:00.000Z",
      },
      pricing: {
        currency: "USD",
        unit: service === "translation" ? "characters" : "audio_seconds",
        amountMicros: 1,
        quantity: 1,
        effectiveAt: "2026-08-26T00:00:00.000Z",
      },
      state: "enabled",
    });
    const speech = provider("transcription", "Fixture Transcribe");
    const words = provider("translation", "Fixture Translate");
    await page.route("**/api/language-service-providers", (route) =>
      route.fulfill({ json: [speech, words] }),
    );
    await page.route(
      "**/api/account/cloud-provider-selection-preferences",
      (route) =>
        route.fulfill({
          json: [
            {
              service: "translation",
              providerId: words.id,
              version: 1,
              updatedAt: "2026-08-26T00:00:00.000Z",
            },
          ],
        }),
    );
    await page.route("**/api/projects/*/paid-services", (route) => {
      const forYou = route.request().url().includes(on!.id) ? "allowed" : "off";
      return route.fulfill({
        json: {
          canEdit: false,
          services: [
            ["transcription", speech],
            ["translation", words],
            ["narration", null],
          ].map(([service, provider]) => ({
            service,
            policy: forYou === "off" ? "off" : "everyone_except_viewers",
            version: 1,
            provider,
            forYou: provider ? forYou : "not_set_up",
          })),
        },
      });
    });
    const starts: unknown[] = [];
    const preflights: Record<string, unknown>[] = [];
    await page.route(
      `**/api/projects/${on!.id}/transcription-batches`,
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        starts.push(route.request().postDataJSON());
        return route.fulfill({
          status: 409,
          json: { error: "Fixture stops here." },
        });
      },
    );
    await page.route(
      `**/api/projects/${on!.id}/videos/preflight`,
      async (route) => {
        const { inputs, ...options } = route.request().postDataJSON();
        preflights.push(options);
        const paid = options.transcriptionConsent || options.translationConsent;
        return route.fulfill({
          json: {
            projectId: on!.id,
            reviewId: randomUUID(),
            options: { sourcePolicy: "prefer-existing", ...options },
            items: [
              {
                inputIndex: 0,
                input: inputs[0],
                status: "ready",
                processingNeed: "transcription",
                title: "Harbor interview",
              },
            ],
            summary: {
              total: 1,
              ready: 1,
              existingTranscripts: 0,
              duplicates: 0,
              unsupported: 0,
              metadataFailed: 0,
            },
            ...(paid
              ? {
                  paidEstimate: {
                    currency: "USD",
                    estimateMicros: 920_000,
                    fits: true,
                  },
                }
              : {}),
          },
        });
      },
    );
    const bulk = page.getByRole("dialog", {
      name: "Add a source — Bulk add",
      exact: true,
    });
    const create = bulk.getByRole("button", {
      name: "Create batch",
      exact: true,
    });
    const preflight = bulk.getByRole("button", {
      name: "Preflight 1",
      exact: true,
    });
    const paidSpeech = bulk.getByRole("radio", { name: /Fixture Transcribe/ });
    const savedWords = bulk.getByRole("radio", { name: /Fixture Translate/ });
    const accept = bulk.getByRole("checkbox", { name: /I accept disclosure/ });
    const freeSpeech = bulk.getByRole("radio", { name: /Local Whisper/ });
    const freeWords = bulk.getByRole("radio", { name: /Local Argos/ });
    const open = async (project: string) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.reload();
      await openProjectInUi(page, project);
      await page.setViewportSize(viewport);
      await page
        .getByRole("button", { name: "+ Add source", exact: true })
        .click();
      await page.getByRole("button", { name: "Bulk add", exact: true }).click();
      await bulk
        .getByLabel("YouTube URLs or video IDs, one per line")
        .fill("Captions001");
      await expect(freeSpeech).toBeVisible();
    };
    const picture = async (name: string) => {
      await testInfo.attach(name, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      // Nothing is cut off sideways, and each choice sits beside its own words.
      const panel = (await bulk.boundingBox())!;
      expect(
        await bulk.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBeLessThanOrEqual(0);
      expect(panel.x).toBeGreaterThanOrEqual(0);
      expect(panel.x + panel.width).toBeLessThanOrEqual(viewport.width);
      const choices = bulk.locator(".cloud-translation-consent label");
      for (const choice of await choices.all()) {
        const label = (await choice.boundingBox())!;
        const input = (await choice.locator("input").boundingBox())!;
        expect(input.x - label.x).toBeLessThan(4);
        expect(input.width).toBeLessThan(24);
        expect(input.y - label.y).toBeLessThan(8);
      }
    };

    await open(on!.id);
    await expect(savedWords).toBeChecked();
    await expect(accept).not.toBeChecked();
    await expect(paidSpeech).not.toBeChecked();
    await expect(
      bulk.getByText("Free translation is used until you accept this."),
    ).toBeVisible();
    await paidSpeech.scrollIntoViewIfNeeded();
    await picture(`${state}-choices`);

    // The saved provider alone is not consent.
    await preflight.click();
    await expect(create).toBeEnabled();
    expect(preflights.at(-1)).not.toHaveProperty("translationConsent");
    await expect(bulk.getByText(/Estimated paid processing/)).toHaveCount(0);

    // A paid choice throws that check away and needs its own estimate.
    await paidSpeech.check();
    await expect(create).toBeDisabled();
    await preflight.click();
    const estimate = bulk.getByText("Estimated paid processing: $0.92");
    await estimate.scrollIntoViewIfNeeded();
    await expect(estimate).toBeVisible();
    await expect(create).toBeEnabled();
    await picture(`${state}-estimate`);
    expect(starts).toHaveLength(0);

    // Another project keeps neither the choice nor the estimate.
    await open(off!.id);
    await expect(paidSpeech).toHaveCount(0);
    await expect(savedWords).toHaveCount(0);
    await expect(estimate).toHaveCount(0);
    await expect(freeSpeech).toBeChecked();
    await expect(freeWords).toBeChecked();
    await freeSpeech.scrollIntoViewIfNeeded();
    await picture(`${state}-off`);

    // The free route is a real batch on the fixture server.
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/${off!.id}/transcription-batches`) &&
        response.request().method() === "POST",
    );
    await preflight.click();
    await create.click();
    expect((await created).status()).toBe(201);
    const free = (await created).request().postDataJSON();
    expect(free).not.toHaveProperty("transcriptionConsent");
    expect(free).not.toHaveProperty("translationConsent");
    expect(free).not.toHaveProperty("acceptedEstimateMicros");

    // Reopened, only the saved provider is selected and nothing has started.
    await open(on!.id);
    await expect(paidSpeech).not.toBeChecked();
    await expect(savedWords).toBeChecked();
    await expect(accept).not.toBeChecked();
    await expect(create).toBeDisabled();
    expect(starts).toHaveLength(0);

    await accept.press("Space");
    await expect(savedWords).toBeFocused();
    await preflight.click();
    await expect(estimate).toBeVisible();
    await create.click();
    await expect.poll(() => starts.length).toBe(1);
    expect(starts[0]).toMatchObject({
      acceptedEstimateMicros: 920_000,
      translationConsent: { provider: words.id, disclosureVersion: 1 },
    });
    expect(starts[0]).not.toHaveProperty("transcriptionConsent");
  });

async function captionsBulkForm(context: BrowserContext, name: string) {
  const page = await signIn(context, "alice");
  const project = await json<{ id: string }>(
    await api(context, "/cloud-api/api/projects", "POST", { name }),
  );
  const base = "/cloud-api/api/projects/" + project.id;
  const settings = base + "/settings/source-captions";
  const turnOff = async () =>
    expect(
      (
        await api(context, settings, "PATCH", {
          preferred: false,
          expectedVersion: 1,
          idempotencyKey: randomUUID(),
        })
      ).status(),
    ).toBe(200);
  const responseFor = (suffix: string, method = "POST") =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === base + suffix &&
        response.request().method() === method,
    );
  const bulk = page.getByRole("dialog", { name: "Add a source — Bulk add" });
  const open = async (inputs = "Captions001\nCaptions002") => {
    await page.reload();
    await openProjectInUi(page, project.id);
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .click();
    await page.getByRole("button", { name: "Bulk add", exact: true }).click();
    await bulk
      .getByLabel("YouTube URLs or video IDs, one per line")
      .fill(inputs);
  };
  const check = async () => {
    const response = responseFor("/videos/preflight");
    await bulk
      .getByRole("button", { name: "Preflight 2", exact: true })
      .click();
    const checked = await response;
    expect(checked.ok()).toBe(true);
    return checked;
  };
  const create = bulk.getByRole("button", {
    name: "Create batch",
    exact: true,
  });
  return {
    page,
    projectId: project.id,
    base,
    settings,
    turnOff,
    responseFor,
    bulk,
    open,
    check,
    create,
  };
}

test("1119 bulk intake finishes the existing transcript row with the project captions preference off", async ({
  context,
}) => {
  const form = await captionsBulkForm(context, "Reuse finished captions");
  const { videoId, transcriptVersionId } = await json<{
    videoId: string;
    transcriptVersionId: string;
  }>(
    await api(
      context,
      `/__fixture/projects/${form.projectId}/transcript`,
      "POST",
    ),
  );
  await form.turnOff();
  await form.open(`${videoId}\nCaptions001`);
  await expect(form.bulk.getByLabel("Source policy")).toHaveValue(
    "force-generate",
  );
  const checked = await form.check();
  expect(await checked.json()).toMatchObject({
    items: [
      { youtubeVideoId: videoId, status: "existing-transcript" },
      { youtubeVideoId: "Captions001", status: "ready" },
    ],
  });
  const creation = form.responseFor("/transcription-batches");
  await form.create.click();
  const created = await creation;
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON()).not.toHaveProperty("sourcePolicy");
  const result = await created.json();
  expect(result).toMatchObject({
    batch: { sourcePolicy: "force-generate" },
    items: [
      {
        youtubeVideoId: videoId,
        state: "ready_for_review",
        activeTranscriptVersionId: transcriptVersionId,
      },
      { youtubeVideoId: "Captions001" },
    ],
  });
  expect(result.items[0]).not.toHaveProperty("jobId");
  await expect(form.bulk).toHaveCount(0);
});

test("1119 asks for a fresh preflight if the inherited captions policy changed", async ({
  context,
}) => {
  const form = await captionsBulkForm(context, "Captions review changed");
  await form.open();
  const field = form.bulk.getByLabel("Source policy");
  await expect(field).toHaveValue("prefer-existing");
  expect(await (await form.check()).json()).toMatchObject({
    options: { sourcePolicy: "prefer-existing" },
  });
  await form.turnOff();
  const refused = form.responseFor("/transcription-batches");
  await form.create.click();
  const stale = await refused;
  expect(stale.status()).toBe(409);
  expect(stale.request().postDataJSON()).not.toHaveProperty("sourcePolicy");
  expect(stale.request().postDataJSON().reviewedSourcePolicy).toBe(
    "prefer-existing",
  );
  expect(await stale.json()).toMatchObject({
    error: { code: "batch_source_policy_changed" },
  });
  expect(
    await json(await api(context, form.base + "/transcription-batches")),
  ).toMatchObject({ batches: [] });
  await expect(form.create).toBeDisabled();
  expect(await (await form.check()).json()).toMatchObject({
    options: { sourcePolicy: "force-generate" },
  });
  await expect(field).toHaveValue("force-generate");
  const retried = form.responseFor("/transcription-batches");
  await form.create.click();
  const created = await retried;
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON()).not.toHaveProperty("sourcePolicy");
  expect(created.request().postDataJSON().reviewedSourcePolicy).toBe(
    "force-generate",
  );
});

test("1119 leaves the policy unselected when the captions settings read fails", async ({
  context,
}) => {
  const form = await captionsBulkForm(context, "Captions setting unavailable");
  await form.turnOff();
  await form.page.route("**" + form.settings, (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  const failed = form.responseFor("/settings/source-captions", "GET");
  await form.open();
  expect((await failed).status()).toBe(503);
  const field = form.bulk.getByLabel("Source policy");
  await expect(field).toHaveValue("");
  await field.selectOption("prefer-existing");
  const explicit = await form.check();
  expect(explicit.request().postDataJSON().sourcePolicy).toBe(
    "prefer-existing",
  );
  expect(await explicit.json()).toMatchObject({
    options: { sourcePolicy: "prefer-existing" },
  });
});

async function createReaderFixture(context: BrowserContext) {
  const title = "Web reader startup fixture";
  const content = "The saved article opens with its reader controls.";
  const project = await json<{ id: string }>(
    await api(context, "/cloud-api/api/projects", "POST", {
      name: "Deferred readers " + randomUUID(),
    }),
  );
  const source = await json<{ id: string }>(
    await api(
      context,
      `/cloud-api/api/projects/${project.id}/sources`,
      "POST",
      {
        kind: "web_page",
        idempotencyKey: randomUUID(),
        bibliography: { title: { value: title, state: "confirmed" } },
        details: { extraction: { status: "ready", text: content } },
      },
    ),
  );
  return { project, source, title, content };
}

const webReaderChunk = /\/assets\/web-page-workspace-[\w-]+\.js(?:\?|$)/;
const addSourceChunk = /\/assets\/add-source-dialog-[\w-]+\.js(?:\?|$)/;

async function watchFirstScreenFrame(page: Page, rules: [string, string][]) {
  await page.addInitScript((rules) => {
    // Read styles at the first visible commit, before the browser can paint.
    const observer = new MutationObserver(() => {
      const elements = rules.map(([selector]) =>
        document.querySelector(selector),
      );
      if (!elements.every((element) => element?.getClientRects().length))
        return;
      const styles = rules.map(([, property], index) =>
        getComputedStyle(elements[index]!).getPropertyValue(property),
      );
      observer.disconnect();
      document.documentElement.dataset.firstScreenStyles =
        JSON.stringify(styles);
    });
    observer.observe(document, { childList: true, subtree: true });
  }, rules);
}

test("opens the saved web reader by link and retries a failed production chunk from Sources", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const { project, source, title, content } =
      await createReaderFixture(context);
    const address = `/p/${project.id}/research`;
    const sourceAddress = `${address}?sourceId=${source.id}`;
    await watchFirstScreenFrame(page, [
      [".web-page-body-frame", "display"],
      ['.web-page-body-frame div:has(> [data-f="search"])', "flex-basis"],
    ]);
    const firstStyles = () =>
      expect(page.locator("html")).toHaveAttribute(
        "data-first-screen-styles",
        JSON.stringify(["grid", "150px"]),
      );
    await page.goto(sourceAddress);
    await expect(page.getByText(content, { exact: true })).toBeVisible();
    await firstStyles();

    const release = deferred();
    let requests = 0;
    await page.route(webReaderChunk, async (route) => {
      if (++requests === 1) {
        await release.promise;
        await route.abort();
      } else await route.continue();
    });
    const sourcesLoaded = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          `/cloud-api/api/projects/${project.id}/sources/keyword-hits` &&
        response.ok(),
    );
    await page.goto(address);
    await sourcesLoaded;
    const row = page.getByRole("button", { name: title, exact: true });
    await expect(row).toBeVisible();
    expect(requests).toBe(0);
    await row.press("Enter");
    await expect(
      page.getByText("Loading web page…", { exact: true }),
    ).toBeVisible();
    release.release();
    const retry = page
      .getByRole("alert")
      .getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    await retry.press("Enter");
    await expect(page).toHaveURL(
      new RegExp(sourceAddress.replace("?", "\\?") + "$"),
    );
    await expect(page.getByText(content, { exact: true })).toBeVisible();
    expect(requests).toBe(2);
    await firstStyles();
    await expect(
      page.locator('[aria-label="Source workspace"] h2[tabindex="-1"]'),
    ).toBeFocused();
    const find = page.locator('[data-f="search"]').filter({ visible: true });
    await find.focus();
    await expect(find).toHaveCSS("border-top-color", "rgb(196, 155, 80)");
  } finally {
    await context.close();
  }
});

test("loads Add a source on demand and keeps Hide undo after a failed production chunk", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const { project, title } = await createReaderFixture(context);
    await watchFirstScreenFrame(page, [
      [".research-add-dialog", "position"],
      [".research-add-dialog .research-add-actions", "display"],
    ]);
    const firstStyles = () =>
      expect(page.locator("html")).toHaveAttribute(
        "data-first-screen-styles",
        JSON.stringify(["fixed", "flex"]),
      );
    const address = `/p/${project.id}/research`;
    const add = page.getByRole("button", { name: "+ Add source", exact: true });
    const dialog = page.getByRole("dialog", {
      name: "Add a source",
      exact: true,
    });
    const link = dialog.getByLabel("Link", { exact: true });
    await page.goto(address);
    await add.click();
    await expect(link).toBeFocused();
    await firstStyles();
    await link.press("Escape");
    await expect(add).toBeFocused();

    const release = deferred();
    let requests = 0;
    await page.route(addSourceChunk, async (route) => {
      if (++requests === 1) {
        await release.promise;
        await route.abort();
      } else await route.continue();
    });
    await page.goto(address);
    await page.getByRole("button", { name: `Hide source: ${title}` }).click();
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toBeVisible();
    expect(requests).toBe(0);
    await add.press("Enter");
    await expect(
      dialog.getByText("Loading Add source…", { exact: true }),
    ).toBeVisible();
    release.release();
    const retry = dialog
      .getByRole("alert")
      .getByRole("button", { name: "Try again" });
    await expect(retry).toBeFocused();
    await retry.press("Enter");
    await expect(link).toBeFocused();
    expect(requests).toBe(2);
    await firstStyles();
    await expect(link).toHaveCSS("border-top-color", "rgb(196, 155, 80)");
    await link.press("Escape");
    await expect(add).toBeFocused();
    await expect(undo).toBeVisible();
    await undo.click();
    await expect(
      page.getByRole("button", { name: title, exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

for (const phase of ["loading", "error"] as const) {
  test(`Escape cancels Add source during chunk ${phase} and returns focus`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const release = deferred();
    try {
      const page = await signIn(context, "alice");
      const { project } = await createReaderFixture(context);
      const requested = deferred();
      await page.route(
        addSourceChunk,
        async (route) => {
          requested.release();
          if (phase === "error") await route.abort();
          else {
            await release.promise;
            await route.continue();
          }
        },
        { times: 1 },
      );
      await page.goto(`/p/${project.id}/research`);
      const add = page.getByRole("button", {
        name: "+ Add source",
        exact: true,
      });
      const dialog = page.getByRole("dialog", {
        name: "Add a source",
        exact: true,
      });
      await add.press("Enter");
      await requested.promise;
      if (phase === "error")
        await expect(
          dialog.getByRole("button", { name: "Try again" }),
        ).toBeFocused();
      else
        await expect(dialog.getByRole("status")).toHaveText(
          "Loading Add source…",
        );
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(add).toBeFocused();
      if (phase === "loading") {
        const download = page.waitForResponse(addSourceChunk);
        release.release();
        await (await download).finished();
        await expect(dialog).toHaveCount(0);
        await expect(add).toBeFocused();
      }
      await add.press("Enter");
      await expect(dialog.getByLabel("Link", { exact: true })).toBeFocused();
    } finally {
      release.release();
      await context.close();
    }
  });
}

test("retrying the web reader keeps a Why note whose save was refused", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const { project } = await createReaderFixture(context);
    await page.route(
      `**/cloud-api/api/projects/${project.id}/sources/*/reason`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        await route.fulfill({
          status: 403,
          json: { error: "Forbidden", message: "The Why note was refused." },
        });
      },
    );
    await page.route(webReaderChunk, (route) => route.abort(), { times: 1 });
    await page.goto(`/p/${project.id}/research`);
    await page
      .getByRole("button", { name: "+ Add source", exact: true })
      .press("Enter");
    const add = page.getByRole("dialog", { name: "Add a source", exact: true });
    await add
      .getByLabel("Link", { exact: true })
      .fill("https://fixture.example.test/retry-why-note");
    const note = "The researcher wants to retain this explanation.";
    await add.getByLabel(/^Why this\?/).fill(note);
    const denied = page.waitForResponse(
      (response) =>
        response.url().endsWith("/reason") &&
        response.request().method() === "PATCH",
    );
    const added = page.waitForResponse(
      (response) =>
        response.url().endsWith("/sources") &&
        response.request().method() === "POST",
    );
    await add.getByRole("button", { name: "Add source", exact: true }).click();
    expect((await denied).status()).toBe(403);
    await expect(add).toHaveCount(0);
    const { id } = (await (await added).json()) as { id: string };
    await page.locator(`[data-srow="${id}"] [data-f="stitle"]`).click();
    await page
      .getByRole("alert")
      .getByRole("button", { name: "Try again" })
      .press("Enter");
    const why = page.getByRole("dialog", { name: "Why this source is here" });
    await expect(why.getByRole("textbox")).toHaveValue(note);
  } finally {
    await context.close();
  }
});

test("Desktop stays on the selected web page after its production chunk fails", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const { project, title, content } = await createReaderFixture(context);
    await page.addInitScript(
      installDesktopCatalogBridge,
      "2027-01-01T00:00:00.000Z",
    );
    // This bridge borrows the browser's cookie session, which needs a token to
    // POST. The real app's sign-in doesn't. Reading Sources is a POST.
    const { csrfToken } = await session(context);
    await page.route(
      (url) => isKeywordRead(url.href),
      (route) =>
        route.continue({
          headers: { ...route.request().headers(), "x-vera-csrf": csrfToken },
        }),
    );
    await page.goto("/");
    await openProjectInUi(page, project.id);
    await page.route(webReaderChunk, (route) => route.abort(), {
      times: 1,
    });
    await page.getByRole("button", { name: title, exact: true }).press("Enter");
    await page
      .getByRole("alert")
      .getByRole("button", { name: "Try again" })
      .press("Enter");
    const reader = page.getByRole("region", { name: "Source workspace" });
    await expect(reader.getByText(content, { exact: true })).toBeVisible();
    await expect(reader.locator('h2[tabindex="-1"]')).toBeFocused();
  } finally {
    await context.close();
  }
});

// Keep this list independent of the components and fidelity manifest. In
// particular, a missing card or a live control replaced by a stub must fail.
const settings735Cards = {
  general: [
    ["name", "Project name"],
    ["desc", "Description"],
    ["rights", "Rights basis"],
  ],
  paid: [
    ["svc-asr", "Online transcription"],
    ["svc-mt", "Online translation"],
    ["svc-tts", "Narration voices"],
    ["limit", "Monthly limit"],
    ["transcripts", "Transcripts"],
  ],
  script: [
    ["keywords", "Keywords"],
    ["presenter", "Presenter image"],
    ["pace", "Narration pace"],
    ["cutwarn", "B-roll cut warnings"],
  ],
  video: [
    ["fmt", "Video format"],
    ["voice", "Narrator voice"],
    ["trlist", "Transitions"],
    ["trans", "Default transitions"],
    ["tpl", "Graphics templates"],
    ["tplfile", "Add a template from a file"],
    ["wot", "Wall of Text countdown"],
    ["images", "Images"],
    ["still", "Still length"],
    ["motion", "Image motion"],
    ["bg", "Background behind images"],
    ["bars", "Hide black bars in footage"],
    ["grade", "Grade and framing per recording"],
    ["color", "Color conversion"],
  ],
  delivery: [
    ["drive", "Drive uploads"],
    ["presets", "Render presets"],
  ],
} as const;
const settings735Writable = new Set([
  "name",
  "desc",
  "rights",
  "limit",
  "transcripts",
  "keywords",
]);
const settings735Roles = [
  ["owner", "Producer · Owner"],
  ["administrator", "Producer"],
  ["editor", "Editor"],
  ["researcher", "Researcher"],
  ["viewer", "Viewer"],
] as const;
const select735Section = (panel: Locator, section: string) =>
  panel.locator(`[data-set-nav="${section}"]`).click();
const settings735Card = (panel: Locator, card: string) =>
  panel.locator(`[data-sub="${card}"]`);
const settings735Caption = (panel: Locator) =>
  panel.getByRole("checkbox", {
    name: "Prefer captions that come with the source",
  });

async function expect735HeadingInView(heading: Locator) {
  await expect(heading).toBeVisible();
  await heading.scrollIntoViewIfNeeded();
  await expect(heading).toBeInViewport();
}

const settings735Paid: Readonly<Record<string, PaidService>> = {
  "svc-asr": "transcription",
  "svc-mt": "translation",
  "svc-tts": "narration",
};

async function inventory735(
  panel: Locator,
  producer: boolean,
  paid: ProjectPaidServices,
) {
  await expect(panel.locator("[data-set-nav] .ps-nav-label")).toHaveText([
    "Members",
    "General",
    "Paid services",
    "Research & script",
    "Video & audio",
    "Delivery",
  ]);
  await expect(panel.locator("[data-set-nav], [data-set-sub]")).toHaveCount(
    SETTINGS_NAV.length,
  );
  const members = panel.locator("[data-scroll]");
  for (const title of ["Members", "Ownership", "Open to join"])
    await expect735HeadingInView(members.getByText(title, { exact: true }));
  if (producer)
    await expect735HeadingInView(
      members.getByText("Invite by email", { exact: true }),
    );
  for (const [section, cards] of Object.entries(settings735Cards)) {
    await select735Section(panel, section);
    const body = panel.locator("[data-set-body]");
    await expect(body.locator("section[data-sub]")).toHaveCount(cards.length);
    await expect(body.locator(".ps-card .ps-title")).toHaveText(
      cards.map(([, title]) => title),
    );
    for (const [id] of cards) {
      const card = settings735Card(panel, id);
      await expect735HeadingInView(card.locator(".ps-title"));
      const service = settings735Paid[id];
      if (service) {
        const entry = paid.services.find((item) => item.service === service)!;
        const selector = card.getByRole("combobox");
        await expect(selector).toHaveValue(entry.policy);
        await expect(selector.locator("option")).toHaveText([
          "Off",
          "Approval required",
          "Producers",
          "Producers and Editors",
          "Everyone except Viewers",
        ]);
        if (
          producer &&
          paid.canEdit &&
          (service === "narration" || entry.provider?.state === "enabled")
        ) {
          await expect(selector).toBeEnabled();
        } else {
          await expect(selector).toBeDisabled();
          await expect(selector).toHaveAccessibleDescription(
            !producer || !paid.canEdit
              ? "Only Producers can change project settings."
              : "No provider is set up on this server.",
          );
        }
        if (!entry.provider && service !== "narration")
          await expect(
            card.getByText(
              "No provider is set up on this server. This service cannot start a job here.",
            ),
          ).toBeVisible();
        if (service === "narration")
          await expect(
            card.getByText(/Narration providers are managed by Authoring/),
          ).toBeVisible();
        continue;
      }
      if (settings735Writable.has(id)) continue;
      await expect(card.locator(".ps-note").last()).toHaveText(/\S/);
      await expect(
        card.locator(
          "button:enabled, input:enabled, select:enabled, textarea:enabled",
        ),
      ).toHaveCount(0);
      // A reader sees every card, with the Producer-only actions omitted.
      if (
        !producer &&
        ["presenter", "trlist", "wot", "drive", "presets"].includes(id)
      )
        await expect(card.getByRole("button")).toHaveCount(0);
    }
  }
  // Follow the final shortcut through the scroll pane at both sizes.
  await panel.locator('[data-set-sub="presets"]').click();
  await expect(settings735Card(panel, "presets")).toBeFocused();
  await expect(settings735Card(panel, "presets")).toBeInViewport();
}

type Settings735Codes = typeof settings735Codes | typeof settings735RosterCodes;

async function create735Fixture(
  browser: Browser,
  viewport: { width: number; height: number },
  contexts: BrowserContext[],
  codes: Settings735Codes,
) {
  const actors: {
    role: (typeof settings735Roles)[number][0];
    label: string;
    context: BrowserContext;
  }[] = [];
  for (const [role, label] of settings735Roles) {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
    });
    contexts.push(context);
    await (await signIn(context, codes[role])).close();
    actors.push({ role, label, context });
  }
  const owner = actors[0]!;
  const invitee = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport,
  });
  contexts.push(invitee);
  await (await signIn(invitee, codes.invitee)).close();
  const before = `Settings inventory ${viewport.width} ${randomUUID().slice(0, 8)}`;
  const project = await json<{ id: string }>(
    await api(owner.context, accessListPath, "POST", {
      name: before,
      description: "Starting outline",
    }),
  );
  const base = `${accessListPath}/${project.id}`;
  for (const actor of actors.slice(1)) {
    const invitation = await json<{ id: string; version: number }>(
      await api(owner.context, base + "/members/by-email", "POST", {
        email: codes[actor.role] + "@example.test",
        role: actor.role,
        idempotencyKey: randomUUID(),
      }),
    );
    await json(
      await api(
        actor.context,
        "/cloud-api/api/project-invitations/" + invitation.id,
        "PATCH",
        {
          decision: "accept",
          expectedVersion: invitation.version,
          idempotencyKey: randomUUID(),
        },
      ),
    );
  }
  const open = async (page: Page) => {
    await page.goto("/");
    await openProjectInUi(page, project.id);
    return openMembers(page);
  };
  const reload = async (page: Page) => {
    await page.reload();
    await openProjectInUi(page, project.id);
    const panel = await openMembers(page);
    await expect(panel.locator("[data-mem-summary]")).toBeVisible();
    return panel;
  };
  return { actors, owner, project, before, base, open, reload };
}

test("735 the Research gear saves the five Authoring settings per project", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "reload810owner");
    const [first, other] = await Promise.all(
      ["First", "Other"].map(async (name) =>
        json<{ id: string }>(
          await api(context, accessListPath, "POST", {
            name: `Authoring ${name} ${randomUUID()}`,
          }),
        ),
      ),
    );
    // Authoring is its own app and is not run here. Everything on the Research
    // side is real; the session says Authoring is beside it, and this stands in
    // for its settings address.
    await page.route("**/cloud-api/api/session", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          namedAuthoringAccess: true,
          authoringGated: false,
        },
      });
    });
    const measured = {
      wordsPerMinute: 171,
      spokenWords: 90,
      durationMs: 31_579,
    };
    const stored = new Map<string, Record<string, unknown>>([
      [
        first!.id,
        {
          narrationPace: {
            source: "manual",
            manualWordsPerMinute: 150,
            measured,
          },
        },
      ],
      [other!.id, {}],
    ]);
    let revision = 0;
    await page.route("**/authoring/projects/*/settings", async (route) => {
      const request = route.request();
      const projectId = new URL(request.url()).pathname.split("/").at(-2)!;
      const settings = stored.get(projectId)!;
      if (request.method() === "PATCH") {
        const { setting, value } = request.postDataJSON() as {
          setting: string;
          value: unknown;
        };
        if (value === null) delete settings[setting];
        else settings[setting] = value;
        revision += 1;
      }
      await route.fulfill({
        json: { projectId, settingsRevision: revision, settings },
      });
    });
    const panel = page.locator("#tl-settings");
    const pace = panel.locator('[data-sub="pace"]');
    const still = panel.locator('[data-sub="still"]');
    const motion = panel.locator('[data-sub="motion"]');
    const background = panel.locator('[data-sub="bg"]');
    const bars = panel.locator('[data-sub="bars"]');
    const length = still.getByLabel("Still length in seconds");
    const open = async (id: string) => {
      await openProjectInUi(page, id);
      await openMembers(page);
      await panel.locator('[data-set-nav="script"]').click();
    };
    const close = () => panel.locator("[data-set-close]").click();

    await page.goto("/");
    await open(first!.id);
    await expect(pace).toContainText("Pace in use: 150 wpm · manual");
    await pace.getByRole("radio", { name: "Calculate from footage" }).click();
    await expect(pace).toContainText(
      "Pace in use: 171 wpm · measured from footage",
    );
    await panel.locator('[data-set-nav="video"]').click();
    await length.fill("4.5");
    await length.press("Enter");
    await expect(still.getByRole("status")).toContainText("4.5 seconds");
    await motion.getByRole("radio", { name: "None" }).click();
    await expect(motion.getByRole("status")).toContainText("None");
    await background.getByRole("radio", { name: "Solid color" }).click();
    await expect(background.getByRole("status")).toContainText("Solid color");
    await bars.getByRole("checkbox").click();
    await expect(bars.getByRole("status")).toContainText("On");
    await close();

    await open(other!.id);
    await expect(pace).toContainText("Pace in use: 150 wpm · manual");
    await panel.locator('[data-set-nav="video"]').click();
    await expect(length).toHaveValue("3");
    await expect(bars.getByRole("checkbox")).not.toBeChecked();
    await close();

    await open(first!.id);
    await expect(pace).toContainText("Pace in use: 171 wpm");
    await panel.locator('[data-set-nav="video"]').click();
    await expect(length).toHaveValue("4.5");
    await expect(motion.getByRole("radio", { name: "None" })).toBeChecked();
    await expect(
      background.getByRole("radio", { name: "Solid color" }),
    ).toBeChecked();
    await expect(bars.getByRole("checkbox")).toBeChecked();
    await length.fill("");
    await length.press("Enter");
    const lengthError = still.getByText("Enter a length from 1 to 30 seconds.");
    await expect(lengthError).toBeVisible();
    await still
      .getByRole("button", { name: "Reset still length to default" })
      .click();
    await expect(length).toHaveValue("3");
    await expect(lengthError).toHaveCount(0);
    expect(stored.get(first!.id)).not.toHaveProperty(
      "visualOnlyStillDurationMs",
    );
  } finally {
    await context.close();
  }
});

test("1264 the Research gear keeps a monthly limit conflict that arrives in General", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const release = deferred();
  try {
    const page = await signIn(context, "reload810owner");
    const project = await json<{ id: string }>(
      await api(context, accessListPath, "POST", {
        name: "Limit conflict " + randomUUID().slice(0, 8),
      }),
    );
    const base = `${accessListPath}/${project.id}`;
    await page.goto("/");
    await openProjectInUi(page, project.id);
    const panel = await openMembers(page);
    await panel.locator('[data-set-sub="limit"]').click();
    const limit = settings735Card(panel, "limit");
    await limit.getByRole("radio", { name: "Limit to" }).check();
    const amount = limit.getByRole("textbox", {
      name: "Monthly limit in dollars",
    });
    await amount.fill("25");
    const paid = await json<ProjectPaidServices>(
      await api(context, base + "/paid-services"),
    );
    const path = base + "/paid-service-limit";
    await json(
      await api(context, path, "PUT", {
        expectedVersion: paid.monthlyLimit!.version,
        limitMicros: 10_000_000,
      }),
    );
    await page.route("**" + path, async (route) => {
      await release.promise;
      await route.continue();
    });
    await panel.locator('[data-set-nav="general"]').click();
    await expect(settings735Card(panel, "name")).toBeVisible();
    const updatedLimit = page.waitForResponse(
      (response) =>
        response.url().endsWith(base + "/paid-services") &&
        response.request().method() === "GET" &&
        response.ok(),
      { timeout: 8_000 },
    );
    release.release();
    await (await updatedLimit).finished();
    await panel.locator('[data-set-sub="limit"]').click();
    await expect(limit.getByRole("alert")).toContainText(
      "Current: $10.00 a month. Your change: $25.00 a month.",
    );
    await expect(amount).toHaveValue("25");
    await limit.getByRole("button", { name: "Apply again" }).click();
    await expect(limit.getByRole("status")).toHaveText(
      "Saved · $25.00 a month",
    );
  } finally {
    release.release();
    await context.close();
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`735 gear inventory, saves and refusals for every role at ${viewport.width}x${viewport.height}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const contexts: BrowserContext[] = [];
    try {
      const { actors, owner, before, base, open, reload } =
        await create735Fixture(browser, viewport, contexts, settings735Codes);
      const producer = actors[1]!;
      const coverage = async (
        actor: (typeof actors)[number],
        panel: Locator,
      ) => {
        await expect(
          panel.getByText("You: " + actor.label, { exact: true }),
        ).toBeVisible();
        await inventory735(
          panel,
          actor.role === "owner" || actor.role === "administrator",
          await json<ProjectPaidServices>(
            await api(actor.context, base + "/paid-services"),
          ),
        );
      };
      const settingPath = base + "/settings/source-captions";
      const originalCaptions = await json<{ preferred: boolean }>(
        await api(owner.context, settingPath),
      );
      let saved = {
        name: before,
        description: "Starting outline",
        preferred: originalCaptions.preferred,
      };
      for (const writer of [owner, producer]) {
        await test.step(
          writer.label + " saves General, Transcripts and Keywords",
          async () => {
            const { role } = writer;
            const page = await writer.context.newPage();
            const panel = await open(page);
            await coverage(writer, panel);
            await select735Section(panel, "general");
            const name = panel.getByRole("textbox", { name: "Project name" });
            const description = panel.getByRole("textbox", {
              name: "Description",
              exact: true,
            });
            await expect(name).toHaveValue(saved.name);
            await expect(description).toHaveValue(saved.description);
            saved = {
              name: `${before} by ${role}`,
              description: `Outline by ${role}\nSecond line`,
              preferred: !saved.preferred,
            };
            // Save the description while the project list still has the old
            // version. The successful rename already returned the new one.
            const refresh = deferred();
            await page.route(`**${accessListPath}`, async (route) => {
              if (route.request().method() === "GET") await refresh.promise;
              await route.continue();
            });
            try {
              await name.fill(saved.name);
              await panel.getByRole("button", { name: "Save name" }).click();
              await expect(
                settings735Card(panel, "name").getByRole("status"),
              ).toContainText("Saved");
              await description.fill(saved.description);
              await panel
                .getByRole("button", { name: "Save description" })
                .click();
              await expect(
                settings735Card(panel, "desc").getByRole("status"),
              ).toHaveText("Saved");
            } finally {
              refresh.release();
            }

            const rights = settings735Card(panel, "rights");
            const basis = role === "owner" ? "Fair use" : "Permission on file";
            if (role !== "owner")
              await rights
                .getByRole("button", { name: "Change basis…" })
                .click();
            await rights
              .getByRole("radio", { name: new RegExp("^" + basis) })
              .check();
            await rights
              .getByRole("button", {
                name:
                  role === "owner"
                    ? "Confirm for this project"
                    : "Change basis",
                exact: true,
              })
              .click();
            await expect(
              rights.locator('[data-ps-saved="rights"]'),
            ).toBeVisible();
            await expect(rights.locator("[data-rt-current]")).toContainText(
              basis,
            );

            await panel.locator('[data-set-sub="limit"]').click();
            const limit = settings735Card(panel, "limit");
            const limitAmount = limit.getByRole("textbox", {
              name: "Monthly limit in dollars",
            });
            const dollars = role === "owner" ? "40.00" : "12.50";
            await expect(limitAmount).toHaveValue(
              role === "owner" ? "" : "40.00",
            );
            await limit.getByRole("radio", { name: "Limit to" }).check();
            await limitAmount.fill(dollars);
            const releaseLimit = deferred();
            await page.route(
              "**" + base + "/paid-service-limit",
              async (route) => {
                await releaseLimit.promise;
                await route.continue();
              },
            );
            try {
              await panel.locator('[data-set-nav="general"]').click();
              await expect(name).toBeVisible();
            } finally {
              releaseLimit.release();
            }
            await panel.locator('[data-set-sub="limit"]').click();
            await expect(limit.getByRole("status")).toHaveText(
              `Saved · $${dollars} a month`,
            );
            await expect(limit).toContainText(
              `The monthly limit is $${dollars} a month.`,
            );

            await panel.locator('[data-set-sub="transcripts"]').click();
            const captions = settings735Caption(panel);
            await expect(captions).toBeChecked({ checked: !saved.preferred });
            await captions.click();
            await expect(
              settings735Card(panel, "transcripts").getByRole("status"),
            ).toContainText("Saved");
            await expect(captions).toBeChecked({ checked: saved.preferred });

            await panel.locator('[data-set-sub="keywords"]').click();
            const keywords = settings735Card(panel, "keywords");
            const quick = keywords.getByRole("textbox", {
              name: "New keyword",
              exact: true,
            });
            const label = role === "owner" ? "Blue tide" : "Red tide";
            await quick.fill(label);
            await quick.press("Enter");
            await expect(
              keywords.getByRole("button", { name: "Edit " + label }),
            ).toBeVisible();

            await reload(page);
            await select735Section(panel, "general");
            await expect(name).toHaveValue(saved.name);
            await expect(description).toHaveValue(saved.description);
            await expect(rights.locator("[data-rt-current]")).toContainText(
              basis,
            );
            await panel.locator('[data-set-sub="limit"]').click();
            await expect(limitAmount).toHaveValue(dollars);
            await panel.locator('[data-set-sub="transcripts"]').click();
            await expect(settings735Caption(panel)).toBeChecked({
              checked: saved.preferred,
            });
            await panel.locator('[data-set-sub="keywords"]').click();
            await expect(
              keywords.getByRole("button", { name: "Edit " + label }),
            ).toBeVisible();
            await page.close();
          },
        );
      }

      for (const reader of actors.slice(2)) {
        await test.step(
          reader.label + " reads the same values and gets role refusals",
          async () => {
            const page = await reader.context.newPage();
            const panel = await open(page);
            await expect(panel).toContainText(
              "Only a Producer can change project settings.",
            );
            await expect(panel.locator("[data-mem-row]")).toHaveCount(5);
            await expect(panel.locator("[data-mem-email]")).toHaveText([
              "",
              "",
              "",
              "",
              "",
            ]);
            await expect(
              panel.locator(
                "[data-invite], [data-mem-role], [data-mem-menu-btn], [data-own-go]",
              ),
            ).toHaveCount(0);
            await expect(
              panel.getByRole("checkbox", { name: "Open to join" }),
            ).toBeDisabled();
            await coverage(reader, panel);

            await select735Section(panel, "general");
            const name = panel.getByRole("textbox", { name: "Project name" });
            await expect(name).toHaveValue(saved.name);
            await expect(name).toBeDisabled();
            await expect(name).toHaveAccessibleDescription(
              "Only Producers can change the project name.",
            );
            const description = panel.getByRole("textbox", {
              name: "Description",
              exact: true,
            });
            await expect(description).toHaveValue(saved.description);
            await expect(description).not.toBeEditable();
            await expect(description).toHaveAccessibleDescription(
              "Only Producers can change the description.",
            );
            const rights = settings735Card(panel, "rights");
            await expect(rights.locator("[data-rt-current]")).toContainText(
              "Permission on file",
            );
            await expect(rights).toContainText(
              "Only a Producer can change it.",
            );
            await expect(rights.getByRole("button")).toHaveCount(0);
            await panel.locator('[data-set-sub="limit"]').click();
            const limitAmount = settings735Card(panel, "limit").getByRole(
              "textbox",
              { name: "Monthly limit in dollars" },
            );
            await expect(limitAmount).toHaveValue("12.50");
            await expect(limitAmount).toBeDisabled();
            await expect(limitAmount).toHaveAccessibleDescription(
              "Only Producers can change project settings.",
            );
            await panel.locator('[data-set-sub="transcripts"]').click();
            const captions = settings735Caption(panel);
            await expect(captions).toBeChecked({ checked: saved.preferred });
            await expect(captions).toBeDisabled();
            await expect(captions).toHaveAccessibleDescription(
              "Only Producers can change project settings.",
            );
            await panel.locator('[data-set-sub="keywords"]').click();
            const keywords = settings735Card(panel, "keywords");
            await expect(keywords.locator("[data-kw-label]")).toHaveText([
              "Blue tide",
              "Red tide",
            ]);
            await expect(
              keywords.locator(
                "[data-kw-quick], [data-kw-details], [data-kw-act], [data-kw-review]",
              ),
            ).toHaveCount(0);

            const { project: summary } = await json<{
              project: { version: number };
            }>(await api(reader.context, base + "/my-membership"));
            const settings = await json<{ version: number }>(
              await api(reader.context, settingPath),
            );
            const rightsValue = await json<ProjectRightsBasis>(
              await api(reader.context, base + "/rights-basis"),
            );
            for (const [path, method, body] of [
              [
                base,
                "PATCH",
                { name: "Refused name", expectedVersion: summary.version },
              ],
              [
                base + "/description",
                "PATCH",
                {
                  description: "Refused description",
                  expectedVersion: summary.version,
                },
              ],
              [
                base + "/rights-basis",
                "PUT",
                { basis: "fair_use", expectedVersion: rightsValue.version },
              ],
              [
                settingPath,
                "PATCH",
                {
                  preferred: !saved.preferred,
                  expectedVersion: settings.version,
                },
              ],
              [base + "/keywords", "POST", { label: "Refused keyword" }],
              [
                base + "/governance",
                "PATCH",
                {
                  expectedVersion: summary.version,
                  action: {
                    type: "set_visibility",
                    visibility: "open_to_join",
                    confirmOpenToJoin: true,
                  },
                },
              ],
              [
                base + "/members/by-email",
                "POST",
                {
                  email: settings735Codes.invitee + "@example.test",
                  role: "viewer",
                },
              ],
            ] as const) {
              const response = await api(reader.context, path, method, {
                ...body,
                idempotencyKey: randomUUID(),
              });
              expect(response.status(), method + " " + path).toBe(403);
            }
            await page.keyboard.press("Escape");
            await expect(page.locator("[data-gear]")).toBeFocused();
            await page.close();
          },
        );
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });

  // Keep the complete roster and transfer journey, but give it an
  // independent project and timeout rather than sharing the nearly full
  // inventory test's budget. The fake identities preserve real quota checks.
  test(`735 gear inventory roster mutations survive reload at ${viewport.width}x${viewport.height}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const contexts: BrowserContext[] = [];
    try {
      const { actors, owner, open, reload } = await create735Fixture(
        browser,
        viewport,
        contexts,
        settings735RosterCodes,
      );
      const producer = actors[1]!;
      const editor = actors[2]!;
      await test.step("invite, withdraw, change roles, remove and transfer survive reload", async () => {
        const ownerPage = await owner.context.newPage();
        const producerPage = await producer.context.newPage();
        const ownerPanel = await open(ownerPage);
        const producerPanel = await open(producerPage);
        const inviteEmail = ownerPanel.getByLabel("Email address to invite");
        await inviteEmail.fill(
          settings735RosterCodes.invitee + "@example.test",
        );
        await ownerPanel
          .getByLabel("Role for the invitation")
          .selectOption("V");
        await ownerPanel
          .getByRole("button", { name: "Invite", exact: true })
          .click();
        const withdraw = ownerPanel.getByRole("button", {
          name:
            "Withdraw the invitation to " +
            settings735RosterCodes.invitee +
            "@example.test",
        });
        await expect(withdraw).toBeVisible();
        await reload(ownerPage);
        await withdraw.click();
        await expect(withdraw).toHaveCount(0);
        await reload(ownerPage);
        await expect(withdraw).toHaveCount(0);

        const editorRole = producerPanel.getByLabel(
          "Role for " + settings735RosterCodes.editor,
        );
        await editorRole.selectOption("P");
        await producerPanel
          .getByRole("button", { name: "Make Producer" })
          .click();
        await expect(editorRole).toHaveValue("P");
        const editorPage = await editor.context.newPage();
        const editorPanel = await open(editorPage);
        await expect(editorPanel.locator(".ps-role")).toHaveText(
          "You: Producer",
        );
        await editorPanel
          .getByLabel("Role for " + settings735RosterCodes.editor)
          .selectOption("E");
        await editorPanel
          .getByRole("button", { name: "Change my role" })
          .click();
        await reload(editorPage);
        await expect(editorPanel.locator(".ps-role")).toHaveText("You: Editor");
        await expect(
          editorPanel.getByLabel("Email address to invite"),
        ).toHaveCount(0);
        await editorPage.close();
        await reload(producerPage);
        await expect(editorRole).toHaveValue("E");

        const viewerRole = producerPanel.getByLabel(
          "Role for " + settings735RosterCodes.viewer,
        );
        await viewerRole.selectOption("R");
        await expect(viewerRole).toHaveValue("R");
        await reload(producerPage);
        await expect(viewerRole).toHaveValue("R");
        const researcher = producerPanel.locator("[data-mem-row]").filter({
          has: producerPage.getByText(settings735RosterCodes.researcher, {
            exact: true,
          }),
        });
        await researcher
          .getByRole("button", {
            name: "More actions for " + settings735RosterCodes.researcher,
          })
          .click();
        await researcher
          .getByRole("menuitem", { name: "Remove from project…" })
          .click();
        await researcher
          .getByRole("button", { name: "Remove", exact: true })
          .click();
        await expect(researcher).toHaveCount(0);
        await reload(producerPage);
        await expect(researcher).toHaveCount(0);

        // The Producer's roster changes advanced the project version.
        await reload(ownerPage);
        const join = (panel: Locator) =>
          panel.getByRole("checkbox", { name: "Open to join" });
        await expect(join(producerPanel)).toBeDisabled();
        await expect(producerPanel.locator("[data-otj]")).toContainText(
          "Only the owner can enable this.",
        );
        await expect(producerPanel.locator("[data-own-go]")).toHaveCount(0);
        await join(ownerPanel).click();
        await ownerPanel
          .getByRole("button", { name: "Turn on", exact: true })
          .click();
        await expect(join(ownerPanel)).toBeChecked();
        await reload(ownerPage);
        await expect(join(ownerPanel)).toBeChecked();
        await reload(producerPage);
        await expect(join(producerPanel)).toBeEnabled();
        await join(producerPanel).click();
        await expect(producerPanel.locator("[data-otj-confirm]")).toContainText(
          "Close this project to new members?",
        );
        await producerPanel
          .getByRole("button", { name: "Turn off", exact: true })
          .click();
        await expect(join(producerPanel)).not.toBeChecked();
        await reload(producerPage);
        await expect(join(producerPanel)).not.toBeChecked();
        await expect(join(producerPanel)).toBeDisabled();

        await ownerPanel.locator("[data-own-go]").click();
        await ownerPanel.locator("[data-own-ok]").click();
        await expect(ownerPanel.locator(".ps-role")).toHaveText(
          "You: Producer",
        );
        await reload(ownerPage);
        await expect(ownerPanel.locator(".ps-role")).toHaveText(
          "You: Producer",
        );
        await reload(producerPage);
        await expect(producerPanel.locator(".ps-role")).toHaveText(
          "You: Producer · Owner",
        );
        const formerOwner = ownerPanel
          .locator("[data-mem-row]")
          .filter({ hasText: settings735RosterCodes.owner + " (you)" });
        await formerOwner
          .getByRole("button", {
            name: "More actions for " + settings735RosterCodes.owner,
          })
          .click();
        await formerOwner
          .getByRole("menuitem", { name: "Leave project…" })
          .click();
        await formerOwner
          .getByRole("button", { name: "Leave project", exact: true })
          .click();
        await expect(ownerPanel).toHaveCount(0);
        await ownerPage.reload();
        await expect(ownerPage.locator("[data-gear]")).toHaveCount(0);
        await reload(producerPage);
        await expect(
          producerPanel.getByText(settings735RosterCodes.owner, {
            exact: true,
          }),
        ).toHaveCount(0);
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });
}

// Real signed-in API and Library route, not a mocked provenance receipt.
for (const [width, height] of [
  [1280, 800],
  [1024, 768],
] as const) {
  test(`Research #293 imported provenance and exact origin navigation at ${width}x${height}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const p = await sharedProject(browser, ["alice"]);
    try {
      const a = p.actors[0]!;
      await a.page.setViewportSize({ width, height });
      const source = await createSource274(
        a,
        p.root,
        "web_page",
        "Original bibliography",
      );
      const original = accepted<SharedItem>(
        await browserWrite(
          a,
          p.root + "/items",
          "POST",
          itemIntent("quote", source.id, "RS293 exact original", randomUUID()),
        ),
        201,
      );
      const target = accepted<{ id: string }>(
        await browserWrite(a, "/cloud-api/api/projects", "POST", {
          name: "RS293 target " + randomUUID(),
        }),
        201,
      );
      const targetRoot = "/cloud-api/api/projects/" + target.id;
      const receipt = accepted<{ items: { targetItemId: string }[] }>(
        await browserWrite(a, targetRoot + "/library/imports", "POST", {
          originProjectId: p.id,
          operationId: randomUUID(),
          items: [{ itemId: original.id, version: original.version }],
        }),
        200,
      );
      const copy = receipt.items[0]!.targetItemId;
      const fullName = (await session(a.context)).user!.displayName;
      const address = (project: string, item: string) =>
        `/p/${project}/research?libraryItemId=${item}`;
      const membership = async () =>
        json<{ project: { version: number } }>(
          await api(a.context, p.root + "/my-membership"),
        );
      const renamed = "RS293 renamed " + randomUUID();
      accepted(
        await browserWrite(a, p.root, "PATCH", {
          name: renamed,
          expectedVersion: (await membership()).project.version,
          idempotencyKey: randomUUID(),
        }),
        200,
      );
      await a.page.goto(address(target.id, copy));
      const library = a.page.getByRole("region", { name: "Research library" });
      const detail = library.getByRole("region", {
        name: "Library item detail",
      });
      const row = library.locator(`[data-row="${copy}"]`);
      await expect(row).toContainText("From " + p.name);
      await expect(row).toContainText(fullName);
      await expect(detail).toContainText("Original bibliography");
      const block = detail.locator('[data-f="from-block"]');
      const link = block.getByRole("link", { name: p.name, exact: true });
      await expect(link).toHaveAttribute("href", address(p.id, original.id));
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noopener");
      await link.focus();
      const tip = block.getByRole("tooltip");
      await expect(tip).toContainText("now called " + renamed);
      await link.press("Escape");
      await expect(tip).toBeHidden();
      const open = async () => {
        const popup = a.context.waitForEvent("page");
        await link.click();
        return popup;
      };
      const originPage = await open();
      try {
        await expect(originPage.getByLabel("Target project")).toHaveValue(p.id);
        const originalLibrary = originPage.getByRole("region", {
          name: "Research library",
        });
        await expect(
          originalLibrary.getByRole("region", { name: "Library item detail" }),
        ).toContainText("RS293 exact original");
        await expect(
          originalLibrary.locator(`[data-row="${original.id}"]`),
        ).toBeVisible();
        await expect(
          originalLibrary.locator('[data-f="from-block"]'),
        ).toHaveCount(0);
      } finally {
        await originPage.close();
      }

      // Emulate the owner Electron renderer, whose front door denies new
      // windows. The canonical link must open the exact original in this page.
      const ownerPage = await a.context.newPage();
      try {
        await ownerPage.addInitScript(() => {
          const ua = navigator.userAgent;
          Object.defineProperty(navigator, "userAgent", {
            get: () => ua + " Electron/34.0.0",
          });
        });
        await ownerPage.setViewportSize({ width, height });
        await ownerPage.goto(address(target.id, copy));
        const ownerLink = ownerPage
          .locator('[data-f="from-block"]')
          .getByRole("link", { name: p.name, exact: true });
        await expect(ownerLink).toHaveAttribute(
          "href",
          address(p.id, original.id),
        );
        await expect(ownerLink).not.toHaveAttribute("target", "_blank");
        await ownerLink.click();
        await expect(ownerPage.getByLabel("Target project")).toHaveValue(p.id);
        await expect(
          ownerPage.getByRole("region", { name: "Library item detail" }),
        ).toContainText("RS293 exact original");
      } finally {
        await ownerPage.close();
      }

      expect(
        (
          await api(a.context, p.root + "/items/" + original.id, "DELETE", {
            expectedVersion: original.version,
          })
        ).status(),
      ).toBe(204);
      const missingPage = await open();
      try {
        await expect(missingPage.getByLabel("Target project")).toHaveValue(
          p.id,
        );
        const missingLibrary = missingPage.getByRole("region", {
          name: "Research library",
        });
        await expect(missingLibrary).toBeVisible();
        await expect(
          missingLibrary.getByRole("region", { name: "Library item detail" }),
        ).toHaveCount(0);
        await expect(
          missingLibrary.locator(`[data-row="${original.id}"]`),
        ).toHaveCount(0);
      } finally {
        await missingPage.close();
      }
      accepted(
        await browserWrite(a, p.root + "/state/archive", "POST", {
          expectedVersion: (await membership()).project.version,
          idempotencyKey: randomUUID(),
        }),
        200,
      );
      const archivedResolution = a.page.waitForResponse(
        (response) =>
          response.url().endsWith("/items/" + copy + "/import-origin") &&
          response.ok(),
      );
      await a.page.goto(address(target.id, copy));
      expect(await (await archivedResolution).json()).toMatchObject({
        access: "archived",
      });
      await expect(a.page.getByLabel("Target project")).toHaveValue(target.id);
      await expect(row).toHaveAttribute("aria-selected", "true");
      await expect(detail).toBeVisible();
      await expect(block).toContainText(p.name);
      await expect(block).not.toContainText("you no longer have access to it");
      await expect(block.getByRole("link")).toHaveCount(0);
      await expect(block).not.toContainText(renamed);
      // At the narrow approved viewport, the open detail replaces the list.
      // Check the exact selected identity above and the actual card after Back.
      if (width === 1024) {
        await detail.getByRole("button", { name: "← Back to Library" }).click();
      }
      await expect(row).toBeVisible();
      await expect(row).toContainText("From " + p.name);
    } finally {
      await p.close();
    }
  });
}
