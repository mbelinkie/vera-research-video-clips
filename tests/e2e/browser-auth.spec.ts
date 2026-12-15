import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import {
  CreateHostedClipCandidateRequestSchema,
  type CreateHostedClipCandidateRequest,
} from "@research-video/contracts";

import { peopleFixture, role285Codes } from "./people-fixture.ts";
import { DemoProvider } from "../../scripts/producer-controls/demo.ts";
import { requestPeopleCatalog } from "../../scripts/producer-controls/people-providers.ts";
import { startControls } from "../../scripts/producer-controls/server.ts";

type FakeCode =
  | "alice"
  | "bob"
  | "carol"
  | keyof typeof peopleFixture.subjects
  | (typeof role285Codes)[number];

async function signIn(
  context: BrowserContext,
  code: FakeCode,
  displayName: string = code,
) {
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
  const profileName = page.getByLabel("Display name");
  if (!(await session(context)).registered) {
    await expect(profileName).toBeVisible();
    await profileName.fill(code);
    await page.getByRole("button", { name: "Create profile" }).click();
  }
  await expect(signedInAs(page, displayName)).toBeVisible();
  return page;
}

// Before a project is open the page says "Signed in as …"; once one is, the
// VERA header's account button names the member (RS-DF-10).
function signedInAs(page: Page, name: string) {
  return page
    .getByText(`Signed in as ${name}.`)
    .or(page.getByRole("button", { name: `Account: ${name}`, exact: true }));
}

async function signOut(page: Page) {
  const account = page.locator("[data-acct-btn]");
  if (await account.isVisible()) {
    await account.click();
    await page.getByRole("menuitem", { name: /^Sign out/ }).click();
  } else await page.getByRole("button", { name: "Sign out" }).click();
}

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
    await alice.getByLabel("Create a project").fill("Alice private project");
    await alice
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(
      alice.getByText("Created project “Alice private project”."),
    ).toBeVisible();
    const aliceProjects = await alice.evaluate(async () =>
      (await fetch("/cloud-api/api/projects")).json(),
    );
    const bobProjects = await bob.evaluate(async () =>
      (await fetch("/cloud-api/api/projects")).json(),
    );
    expect(aliceProjects).toHaveLength(1);
    expect(bobProjects).toEqual([]);
    const unauthorizedRead = await bob.evaluate(
      async (projectId) =>
        fetch(`/cloud-api/api/projects/${projectId}/clips`).then(
          (response) => response.status,
        ),
      aliceProjects[0].id,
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
    await expect(alice.getByRole("link", { name: "Sign in" })).toBeVisible();
    await expect(signedInAs(bob, "bob")).toBeVisible();
  } finally {
    await a.close();
    await b.close();
  }
});

type SessionSnapshot = {
  authenticated: true;
  registered: boolean;
  csrfToken: string;
  user: { id: string; displayName: string } | null;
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

async function openPublishedTranscript(
  page: import("@playwright/test").Page,
  videoId: string,
) {
  await page.route("https://www.youtube.com/**", (route) => route.abort());
  await page.getByLabel("YouTube URL or video ID").fill(videoId);
  await page.getByRole("button", { name: "Load video" }).click();
  await expect(page.getByTestId("transcript-window-row")).toHaveCount(2);
}

async function selectTranscriptRange(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    const words = Array.from(
      document.querySelectorAll<HTMLElement>(
        "[data-transcript-token-id], .transcript-text > span[data-transcript-segment-id]:not([data-transcript-token-id])",
      ),
    );
    const anchor = words[0];
    const focus = words.at(-1);
    if (!anchor?.firstChild || !focus?.firstChild || !focus.textContent)
      throw new Error("Missing fixture transcript tokens");
    const range = document.createRange();
    range.setStart(anchor.firstChild, 0);
    range.setEnd(focus.firstChild, focus.textContent.length);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    focus.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await expect(page.getByLabel("Clip selection")).toBeVisible();
}

test("owner sharing preserves role boundaries, clip durability, stale writes, revoke, and transfer", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ownerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const editorContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const viewerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const owner = await signIn(ownerContext, "alice");
    await owner.getByLabel("Create a project").fill("Members acceptance");
    await owner
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(owner.getByText("Created project")).toBeVisible();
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
    const { videoId, transcriptUrl } = await json<{
      videoId: string;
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
    let editorClipPayload: CreateHostedClipCandidateRequest | undefined;
    editor.on("request", (request) => {
      const requestUrl = new URL(request.url());
      if (
        request.method() === "POST" &&
        requestUrl.pathname ===
          `/cloud-api/api/projects/${projectId}/clips/hosted`
      )
        editorClipPayload = CreateHostedClipCandidateRequestSchema.parse(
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

    await expect(
      owner.getByRole("heading", { name: "Project members" }),
    ).toBeVisible();
    await expect(owner.locator(".member-row")).toHaveCount(1);
    await expect(owner.getByText("alice@example.test")).toBeVisible();
    const memberEmail = owner.getByLabel("Registered user email");
    await memberEmail.fill("missing@example.test");
    await owner.getByRole("button", { name: "Invite" }).click();
    await expect(owner.getByRole("alert")).toContainText(
      /No account is available to share/,
    );

    // Enter submits the bounded exact-email grant form through its keyboard
    // path, which also keeps the project destination visible in the panel.
    await memberEmail.fill("bob@example.test");
    await memberEmail.press("Enter");
    await expect(
      owner.getByText(
        "Invitation sent for Editor; access begins only after acceptance.",
      ),
    ).toBeVisible();
    await memberEmail.fill("carol@example.test");
    await owner.getByLabel("New member role").selectOption("viewer");
    await memberEmail.press("Enter");
    await expect(
      owner.getByText(
        "Invitation sent for Viewer; access begins only after acceptance.",
      ),
    ).toBeVisible();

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
    await owner.getByRole("button", { name: "Refresh", exact: true }).click();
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

    await editor.getByRole("button", { name: "Refresh projects" }).click();
    await expect(editor.getByLabel("Target project")).toHaveValue(projectId);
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
    const stale = await api(
      ownerContext,
      `/cloud-api/api/projects/${projectId}/members/${bobMember.userId}`,
      "PATCH",
      { role: "editor", expectedVersion: bobMember.version },
    );
    expect(stale.status()).toBe(409);
    const bobRow = owner
      .locator(".member-row")
      .filter({ hasText: "bob@example.test" });
    await bobRow
      .getByRole("combobox", { name: "Role for bob" })
      .selectOption("viewer");
    await expect(
      owner.getByText(/membership changed in another session/i),
    ).toBeVisible();
    await expect(
      bobRow.getByRole("combobox", { name: "Role for bob" }),
    ).toBeVisible();
    await bobRow
      .getByRole("combobox", { name: "Role for bob" })
      .selectOption("editor");
    await expect(owner.getByText("Changed bob to Editor.")).toBeVisible();

    await expect(editor.getByLabel("Target project")).toHaveValue(projectId);
    await openPublishedTranscript(editor, videoId);
    await selectTranscriptRange(editor);
    await editor.getByRole("button", { name: "Queue / log only" }).click();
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
    await expect(owner.getByLabel("Target project")).toHaveValue(projectId);
    await expect(
      owner.getByRole("heading", { name: "Clip queue" }),
    ).toBeVisible();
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
    await expect(
      owner.getByText(ownerClips[0]!.englishText, { exact: true }),
    ).toBeVisible();

    // Viewer can read own membership and project clips but cannot mutate
    // membership or append a project record.
    await viewer.getByRole("button", { name: "Refresh projects" }).click();
    await expect(viewer.getByLabel("Target project")).toHaveValue(projectId);
    await openPublishedTranscript(viewer, videoId);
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
        ...editorClipPayload,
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
      expect(member.verifiedEmail).toBeNull();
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
    const carolRow = owner
      .locator(".member-row")
      .filter({ hasText: "carol@example.test" });
    const revokeDialog = owner.waitForEvent("dialog").then(async (dialog) => {
      const message = dialog.message();
      await dialog.accept();
      return message;
    });
    await carolRow.getByRole("button", { name: "Revoke" }).click();
    expect(await revokeDialog).toContain("Members acceptance");
    await expect(
      owner.getByText("Removed carol from the project."),
    ).toBeVisible();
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
      .locator(".member-row")
      .filter({ hasText: "bob@example.test" });
    await bobTransferRow
      .getByRole("combobox", { name: "Role for bob" })
      .selectOption("administrator");
    await expect(owner.getByText("Changed bob to Producer.")).toBeVisible();
    const transferDialog = owner.waitForEvent("dialog").then(async (dialog) => {
      const message = dialog.message();
      await dialog.accept();
      return message;
    });
    await bobTransferRow
      .getByRole("button", { name: "Transfer ownership" })
      .click();
    expect(await transferDialog).toContain("Members acceptance");
    await expect(
      owner.getByText("Ownership transferred to bob."),
    ).toBeVisible();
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
      pages[0]!.getByRole("link", { name: "Sign in" }),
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
        (await roster(member)).every((row) => row.verifiedEmail === null),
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

test("hosted translated publication logging uses native, English and preferred evidence and reloads stale selections", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Multilingual acceptance",
      }),
    );
    const projectId = project.id;
    const root = `/cloud-api/api/projects/${projectId}`;
    const setPreference = async (preferredLanguage: string) => {
      expect(
        (
          await api(context, "/cloud-api/api/session/profile", "PATCH", {
            preferredLanguage,
          })
        ).ok(),
      ).toBeTruthy();
    };
    const publish = (
      mode: "translated" | "preferred" | "missing-native",
      version = 1,
    ) =>
      api(context, `/__fixture/projects/${projectId}/transcript`, "POST", {
        mode,
        version,
      }).then(
        json<{
          videoId: string;
          transcriptVersionId: string;
          preferredTranslationVersionId?: string;
        }>,
      );
    const clips = () => api(context, `${root}/clips`).then(json<unknown[]>);
    const posts: CreateHostedClipCandidateRequest[] = [];
    const exports: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const path = new URL(request.url()).pathname;
      if (path === `${root}/clips/hosted`)
        posts.push(
          CreateHostedClipCandidateRequestSchema.parse(request.postDataJSON()),
        );
      if (path.startsWith(`${root}/clips/`) && path.endsWith("/exports"))
        exports.push(path);
    });
    await page.getByRole("button", { name: "Refresh projects" }).click();
    await page.getByLabel("Target project").selectOption(projectId);
    await setPreference("en");
    const first = await publish("translated");
    await openPublishedTranscript(page, first.videoId);
    await expect(
      page.getByText("This is a Romanian example.", { exact: true }),
    ).toBeVisible();
    await selectTranscriptRange(page);
    await page.getByRole("button", { name: "Queue / log only" }).click();
    await expect(
      page.getByText(/Logged to Multilingual acceptance/),
    ).toBeVisible();
    expect(posts[0]).toMatchObject({
      transcriptVersionId: first.transcriptVersionId,
      clip: {
        video: { sourceLanguage: "ro" },
        languageEvidence: {
          schemaVersion: 2,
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

    // Distinct preferred language is not yet published; English remains readable.
    await setPreference("es-MX");
    await openPublishedTranscript(page, first.videoId);
    await selectTranscriptRange(page);
    await page.getByRole("button", { name: "Queue / log only" }).click();
    await expect(
      page.getByLabel("Clip selection").getByText(/Use the desktop app/),
    ).toBeVisible();
    expect(posts).toHaveLength(1);

    const second = await publish("preferred", 2);
    await openPublishedTranscript(page, second.videoId);
    await expect(
      page.getByText("Este es un ejemplo rumano.", { exact: true }),
    ).toBeVisible();
    await selectTranscriptRange(page);
    await page.getByRole("button", { name: "Queue / log only" }).click();
    await expect(
      page.getByText(/Logged to Multilingual acceptance/),
    ).toBeVisible();
    expect(posts[1]).toMatchObject({
      transcriptVersionId: second.transcriptVersionId,
      preferredTranslationVersionId: second.preferredTranslationVersionId,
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

    await setPreference("ro-RO");
    await openPublishedTranscript(page, second.videoId);
    await expect(
      page.getByText("Acesta este un exemplu românesc.", { exact: true }),
    ).toBeVisible();
    await selectTranscriptRange(page);
    const third = await publish("translated", 3);
    const staleResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/clips/hosted") &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Queue / log only" }).click();
    expect((await staleResponse).status()).toBe(409);
    await expect(
      page.getByText(/Published clip evidence changed/),
    ).toBeVisible();
    await expect(page.getByLabel("Clip selection")).toHaveCount(0);
    expect(await clips()).toHaveLength(2);
    await expect(page.getByTestId("transcript-window-row")).toHaveCount(2);
    await selectTranscriptRange(page);
    await page.getByRole("button", { name: "Queue / log only" }).click();
    await expect(
      page.getByText(/Logged to Multilingual acceptance/),
    ).toBeVisible();
    expect(posts[3]).toMatchObject({
      transcriptVersionId: third.transcriptVersionId,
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

    await setPreference("en");
    const missing = await publish("missing-native");
    await openPublishedTranscript(page, missing.videoId);
    await selectTranscriptRange(page);
    await page.getByRole("button", { name: "Queue / log only" }).click();
    await expect(
      page.getByLabel("Clip selection").getByText(/Use the desktop app/),
    ).toBeVisible();
    expect(posts).toHaveLength(4);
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
    await producer.getByLabel("Create a project").fill("RS280 disposable");
    await producer
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(producer.getByText("Created project")).toBeVisible();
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
          audience: peopleFixture.audience,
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
    expect(invited).toMatchObject({ disabled: false, version: 1 });
    const guest = await signIn(guestContext!, "guest280", "Invited member");
    const guest2 = await signIn(secondGuest!, "guest280", "Invited member");
    await signIn(otherContext!, "other280");
    const { videoId } = await json<{ videoId: string }>(
      await api(
        producerContext!,
        `/__fixture/projects/${projectId}/transcript`,
        "POST",
      ),
    );
    await expect(guest.getByLabel("Target project")).toHaveValue(projectId);
    await openPublishedTranscript(guest, videoId);
    await selectTranscriptRange(guest);
    await guest.getByRole("button", { name: "Queue / log only" }).click();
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
    expect(reinvited).toMatchObject({ disabled: false, version: 2 });
    expect(reinvited.generation).toBeGreaterThan(removed.generation);
    expect(await requestStatus(guest)).toBe(401);
    expect(await requestStatus(guest2)).toBe(401);
    const fresh = await signIn(freshGuest!, "guest280", "Invited member");
    expect(await requestStatus(fresh)).toBe(200);
    expect(
      await json<Array<{ id: string }>>(await api(freshGuest!, clipsPath)),
    ).toEqual(clip);
    expect((await session(producerContext!)).authenticated).toBe(true);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

// RS-DF-10 exception account-menu-downtime (#253, Producer 2026-12-10): the
// header's account menu has no "Planned downtime notice…" item yet; an
// admin's existing control stays below the header.
test("an admin's planned downtime control stays below the VERA header", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await signIn(context, "alice");
    const project = await json<{ id: string }>(
      await api(context, "/cloud-api/api/projects", "POST", {
        name: "Downtime below the header",
      }),
    );
    await page.reload();
    await page.getByLabel("Target project").selectOption(project.id);
    const header = page.locator("[data-product-nav]");
    await expect(header).toBeVisible();
    const options = page.getByRole("button", { name: "Account options" });
    await expect(options).toBeVisible();
    const headerBox = (await header.boundingBox())!;
    const optionsBox = (await options.boundingBox())!;
    expect(optionsBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
    await page.locator("[data-acct-btn]").click();
    const menu = page.getByRole("menu", { name: "Account" });
    await expect(menu.getByRole("menuitem")).toHaveCount(1);
    await expect(
      menu.getByRole("menuitem", { name: /^Sign out/ }),
    ).toBeFocused();
    await expect(menu.getByText(/Planned downtime notice/)).toHaveCount(0);
  } finally {
    await context.close();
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

async function expectNeutralLink(page: Page, reads: string[], name: string) {
  await expect(page.locator("[data-product-nav]")).toHaveCount(0);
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
          page.getByText("Checking project access…", { exact: true }),
        ).toBeVisible();
        await expectNeutralLink(page, targetReads, name);
        release();
        if (allowed) {
          await expect(page.locator("[data-toptitle]")).toHaveText(name);
          await expect(
            page
              .getByText("Synthetic browser transcript", { exact: true })
              .first(),
          ).toBeVisible();
          await expect(page).toHaveURL(
            new RegExp(`projectId=${project.id}&sourceId=${sourceId}`),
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
            await expect(page.locator("[data-toptitle]")).toHaveText(
              own[0]!.name,
            );
          }
          await expect(page).not.toHaveURL(/projectId=|sourceId=/);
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
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(page.locator("[data-toptitle]")).toHaveText(name);
      await expect(
        page.getByText("Synthetic browser transcript", { exact: true }).first(),
      ).toBeVisible();
      await expect(page).toHaveURL(
        new RegExp(`projectId=${project.id}&sourceId=${sourceId}`),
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
      await expect(page.getByText("Checking project access…")).toBeVisible();
      await expectNeutralLink(page, reads, name);
      // Replace only synthetic test session cookies; do not navigate/reload
      // the page. The real focus-triggered session read observes the change.
      await oldContext.addCookies(await newContext.cookies());
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      if (sameActor) {
        await secondMembership;
        await releaseOldLinkResponses(page);
        await expect(page.getByText("Checking project access…")).toBeVisible();
        await expectNeutralLink(page, reads, name);
        releaseCurrent();
        await expect(page.locator("[data-toptitle]")).toHaveText(name);
        await expect(
          page
            .getByText("Synthetic browser transcript", { exact: true })
            .first(),
        ).toBeVisible();
      } else {
        await expect(signedInAs(page, "bob")).toBeVisible();
        await expect(page.locator("[data-toptitle]")).toHaveText(own[0]!.name);
        await releaseOldLinkResponses(page);
        await expect(signedInAs(page, "bob")).toBeVisible();
        await expect(page.locator("[data-toptitle]")).toHaveText(own[0]!.name);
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
    await page.route(
      `**${accessListPath}/${project.id}/my-membership`,
      (route) =>
        route.fulfill({
          status: 401,
          json: { error: { code: "unauthorized" } },
        }),
      { times: 1 },
    );
    await page.goto(
      `/?projectId=${project.id}&sourceId=${crypto.randomUUID()}`,
    );
    await expect(
      page.getByRole("button", { name: "Retry connection" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: noAccessHeading }),
    ).toHaveCount(0);
    await expectNeutralLink(page, reads, name);
  } finally {
    await context.close();
  }
});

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

for (const { width, height } of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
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
      await expect(page).not.toHaveURL(/projectId=|sourceId=/);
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
  }) => {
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
      await owner.getByLabel("Target project").selectOption(project.id);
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
        await expect(panel).toHaveCount(0);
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
      const nav = ["members", "pace", "delivery"].map((section) =>
        panel.locator(`[data-set-nav="${section}"]`),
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
      await inviteEmail.focus();
      await expect(tip).toBeVisible();
      for (const section of ["delivery", "pace"]) {
        await panel.locator(`[data-set-nav="${section}"]`).click();
        await expect(panel.getByText("Not part of this shell.")).toBeVisible();
        await expect(inviteEmail).toHaveCount(0);
        await close.focus();
        await cycleDialogKeys(owner, [close, ...nav]);
      }
      await panel.locator('[data-set-nav="members"]').click();
      await expect(inviteEmail).toBeVisible();
      await close.focus();
      await cycleDialogKeys(owner, membersControls);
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
      await member.getByLabel("Target project").selectOption(project.id);
      const memberGear = member.locator("[data-gear]");
      await memberGear.click();
      const memberPanel = member.getByRole("dialog", {
        name: `Project settings · Settings on Members ${width}`,
      });
      await expect(memberPanel).toBeVisible();
      await expect(memberPanel.getByText("You: Editor")).toBeVisible();
      await expect(memberPanel.locator("[data-invite-email]")).toHaveCount(0);
      await expect(memberPanel.getByText("alice@example.test")).toHaveCount(0);
    } finally {
      await ownerContext.close();
      await memberContext.close();
    }
  });
}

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
    await expect(page).not.toHaveURL(/projectId=/);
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
    await page.getByLabel("Target project").selectOption(projectId);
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
    await page
      .getByRole("textbox", { name: "Topics" })
      .fill("Capture proof, Native English");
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
      content: { startMs: 0, endMs: 750 },
    });
    await page.reload();
    await page.getByLabel("Target project").selectOption(projectId);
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
    const reference = process.env.VERA279_R2_REFERENCE
      ? await browser.newContext({ viewport })
      : undefined;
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
      await expect(
        bob.getByRole("button", { name: "Account options" }),
      ).toHaveCount(0);
      const open = async () => {
        await alice.getByRole("button", { name: "Account options" }).click();
        await alice
          .getByRole("button", { name: /Planned downtime notice/ })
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
      await expect(
        alice.getByRole("button", { name: "Account options" }),
      ).toBeFocused();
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
      await bob.getByRole("button", { name: "Dismiss", exact: true }).click();
      await bob.reload();
      await expect(
        bob.getByText("VERA will be offline Thursday 2–4 pm", { exact: true }),
      ).toHaveCount(0);
      await expect(
        alice.getByRole("button", { name: "Dismiss", exact: true }),
      ).toBeVisible();
      await open();
      await alice.getByLabel("Message").fill("Updated downtime");
      await alice.getByRole("button", { name: "Show notice" }).click();
      await bob.reload();
      await expect(
        bob.getByText("Updated downtime", { exact: true }),
      ).toBeVisible();
      await open();
      await alice.getByRole("button", { name: "Remove notice" }).click();
      await bob.reload();
      await expect(
        bob.getByText("Updated downtime", { exact: true }),
      ).toHaveCount(0);
    } finally {
      await a.close();
      await b.close();
      await reference?.close();
    }
  });
}
