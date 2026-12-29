import { randomUUID } from "node:crypto";
import {
  CreateSourceRequestSchema,
  CreateItemRequestSchema,
} from "@research-video/contracts";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { expect, test } from "vitest";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { hostedProjectCreationPolicy } from "./project-creation-policy.ts";

const cognitoIssuer =
  "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example";
const subject = `cognito:${cognitoIssuer}#11111111-1111-4111-8111-111111111111`;
const browser = {
  cloudAuthMode: "browser",
  cognitoIssuer,
  nodeEnv: "production",
  runtimeMode: "mac-pilot",
} as Parameters<typeof hostedProjectCreationPolicy>[0];

test("hosted sign-in enforces the permission, with only the configured Administrator implicit", () => {
  expect(hostedProjectCreationPolicy(browser, subject)).toEqual({
    ownerSubject: subject,
  });
  // Nobody, a malformed subject or another issuer's: refuse, never fall open.
  for (const missing of [
    undefined,
    "",
    "cognito:someone",
    subject.replace("us-east-1_Example", "us-east-1_Other"),
  ])
    expect(hostedProjectCreationPolicy(browser, missing)).toEqual({});
  expect(
    hostedProjectCreationPolicy(
      { ...browser, cloudAuthMode: "cognito" },
      undefined,
    ),
  ).toEqual({});
});

test("local, desktop and managed-local installs stay unrestricted", () => {
  for (const config of [
    { ...browser, runtimeMode: "managed-local" as const },
    {
      ...browser,
      cloudAuthMode: "development" as const,
      nodeEnv: "development" as const,
    },
    {
      ...browser,
      cloudAuthMode: "cognito" as const,
      nodeEnv: "development" as const,
    },
  ])
    expect(hostedProjectCreationPolicy(config, subject)).toBeUndefined();
});

test("Research access distinguishes configured Administrator from actual membership", async () => {
  const database = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const local = new SharedProjectCatalog(database, store);
  const hosted = new SharedProjectCatalog(
    database,
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    hostedProjectCreationPolicy(browser, subject),
  );
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const owner = { userId: randomUUID(), externalSubject: subject + "-owner" };
  const outsider = {
    userId: randomUUID(),
    externalSubject: subject + "-other",
  };
  const app = createCloudApi({
    catalog: hosted,
    authenticate: authenticateDevBearer,
  });
  const localApp = createCloudApi({
    catalog: local,
    authenticate: authenticateDevBearer,
  });
  try {
    for (const [actor, name] of [
      [administrator, "Administrator"],
      [owner, "Owner"],
      [outsider, "Outsider"],
    ] as const) {
      await local.registerUser(actor, name);
    }
    const project = await local.createProject(owner, {
      name: "Research access fixture",
    });
    const ownProject = await local.createProject(administrator, {
      name: "Administrator's own fixture",
    });
    const list = (actor: typeof administrator, server = app) =>
      server.inject({
        method: "GET",
        url: "/api/projects",
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
      });
    const get = (
      actor: typeof administrator,
      suffix = "research-access",
      server = app,
    ) =>
      server.inject({
        method: "GET",
        url: `/api/projects/${project.id}/${suffix}`,
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
      });
    const entry = await get(administrator);
    expect(entry.statusCode).toBe(200);
    expect(entry.json()).toMatchObject({
      kind: "vera-administrator",
      effectiveRole: "owner",
      membership: null,
      userId: administrator.userId,
      project: { id: project.id },
    });
    expect((await get(administrator, "my-membership")).statusCode).toBe(403);
    expect(
      (await get(administrator, "research-access", localApp)).statusCode,
    ).toBe(403);
    expect((await get(outsider)).statusCode).toBe(403);
    const listed = await list(administrator);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject([
      {
        id: ownProject.id,
        currentUserRole: "owner",
        administratorAccess: { membershipRole: "owner" },
      },
      {
        id: project.id,
        currentUserRole: "owner",
        administratorAccess: { membershipRole: null },
        ownerDisplayName: "Owner",
        memberCount: 1,
      },
    ]);
    expect((await list(outsider)).json()).toEqual([]);
    const ownerList = (await list(owner)).json();
    expect(ownerList).toHaveLength(1);
    expect(ownerList[0]).not.toHaveProperty("administratorAccess");
    expect(
      (await list(administrator, localApp))
        .json()
        .map((row: { id: string }) => row.id),
    ).toEqual([ownProject.id]);
    expect((await get(administrator, "release")).json()).toMatchObject({
      id: project.id,
      currentUserRole: "owner",
      administratorAccess: { membershipRole: null },
      ownerDisplayName: "Owner",
    });
    const roster = await get(administrator, "members");
    expect(roster.statusCode).toBe(200);
    expect(roster.json()).toMatchObject([
      { userId: owner.userId, role: "owner" },
    ]);
    expect((await get(outsider, "members")).statusCode).toBe(403);
    expect((await get(outsider, "release")).statusCode).toBe(403);
    expect((await get(owner)).json()).toMatchObject({
      kind: "member",
      effectiveRole: "owner",
      membership: { role: "owner" },
    });
    // Everyone who can open the project is told who VERA's Administrator is.
    for (const actor of [owner, administrator])
      expect((await get(actor)).json().veraAdministrator).toEqual({
        userId: administrator.userId,
        displayName: "Administrator",
      });
    expect(
      (await get(owner, "research-access", localApp)).json(),
    ).not.toHaveProperty("veraAdministrator");
    const captions = {
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    };
    const processing = {
      state: "paused" as const,
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    };
    await expect(
      hosted.updateProjectSourceCaptions(outsider, project.id, captions),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      local.updateProjectLocalProcessing(administrator, project.id, processing),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await hosted.updateProjectSourceCaptions(
        administrator,
        project.id,
        captions,
      ),
    ).toMatchObject({
      preferred: false,
      version: 2,
      updatedBy: { userId: administrator.userId },
    });
    expect(
      await hosted.updateProjectLocalProcessing(
        administrator,
        project.id,
        processing,
      ),
    ).toMatchObject({
      policy: {
        state: "paused",
        version: 2,
        updatedBy: { userId: administrator.userId },
      },
    });
    const administratorAttribution = {
      userId: administrator.userId,
      displayName: "Administrator",
    };
    expect(
      await hosted.getProjectSourceCaptions(owner, project.id),
    ).toMatchObject({ updatedBy: administratorAttribution });
    expect(
      await hosted.getProjectLocalProcessingStatus(owner, project.id),
    ).toMatchObject({ policy: { updatedBy: administratorAttribution } });
    const keywordInput = {
      label: "Synthetic keyword",
      idempotencyKey: randomUUID(),
    };
    await expect(
      hosted.createProjectKeyword(outsider, project.id, keywordInput),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      local.createProjectKeyword(administrator, project.id, keywordInput),
    ).rejects.toMatchObject({ statusCode: 403 });
    const createdKeyword = await hosted.createProjectKeyword(
      administrator,
      project.id,
      keywordInput,
    );
    expect(createdKeyword.keyword.createdBy).toMatchObject({
      userId: administrator.userId,
      displayName: "Administrator",
    });
    expect(
      (await hosted.listProjectKeywords(owner, project.id)).keywords,
    ).toMatchObject([
      {
        id: createdKeyword.keyword.id,
        createdBy: {
          userId: administrator.userId,
          displayName: "Administrator",
        },
      },
    ]);
    const suggestion = await hosted.suggestProjectKeyword(
      administrator,
      project.id,
      {
        keywordId: createdKeyword.keyword.id,
        language: "en",
        phrase: "Synthetic alias",
        idempotencyKey: randomUUID(),
      },
    );
    expect(suggestion.resolution).toBe("created");
    if (suggestion.resolution !== "created")
      throw new Error("Expected a new suggestion");
    expect(suggestion.suggestion.proposedBy).toMatchObject({
      userId: administrator.userId,
      displayName: "Administrator",
    });
    const review = await hosted.reviewProjectKeywordSuggestion(
      administrator,
      project.id,
      suggestion.suggestion.id,
      {
        action: "approve",
        expectedSuggestionVersion: suggestion.suggestion.version,
        expectedKeywordSetVersion: createdKeyword.keywordSetVersion,
        idempotencyKey: randomUUID(),
      },
    );
    expect(review.suggestion).toMatchObject({
      state: "approved",
      reviewedBy: {
        userId: administrator.userId,
        displayName: "Administrator",
      },
    });
    await hosted.rescanProjectKeywords(administrator, project.id, {
      idempotencyKey: randomUUID(),
    });
    const sourceInput = CreateSourceRequestSchema.parse({
      kind: "offline",
      bibliography: {
        title: { value: "Administrator fixture", state: "confirmed" },
      },
      details: { subtype: "book" },
    });
    const source = await hosted.library.createSource(
      administrator,
      project.id,
      sourceInput,
    );
    expect(
      await hosted.library.getSource(administrator, project.id, source.id),
    ).toMatchObject({ id: source.id });
    await expect(
      hosted.library.getSource(outsider, project.id, source.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      local.library.createSource(administrator, project.id, sourceInput),
    ).rejects.toMatchObject({ statusCode: 403 });
    const item = await hosted.library.createItem(
      administrator,
      project.id,
      CreateItemRequestSchema.parse({
        kind: "quote",
        sourceId: source.id,
        content: { text: "Synthetic quote" },
      }),
    );
    expect(
      await hosted.library.getItem(administrator, project.id, item.id),
    ).toMatchObject({ id: item.id });
    await expect(
      hosted.library.markLibrarySeen(administrator, project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    const importInput = {
      originProjectId: project.id,
      operationId: randomUUID(),
      items: [{ itemId: item.id, version: item.version }],
    };
    await expect(
      hosted.importLibrary(administrator, ownProject.id, importInput),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await hosted.listProjectInvitations(
        administrator,
        project.id,
        true,
        true,
      ),
    ).toEqual([]);
    await expect(
      hosted.listProjectInvitations(outsider, project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await inviteAndAcceptFixtureMember(
      local,
      owner,
      project.id,
      administrator.userId,
      "viewer",
    );
    const member = await get(administrator, "my-membership");
    expect(member.statusCode).toBe(200);
    expect((await get(administrator)).json()).toMatchObject({
      kind: "vera-administrator",
      effectiveRole: "owner",
      membership: member.json().membership,
    });
    expect((await get(administrator, "release")).json()).toMatchObject({
      currentUserRole: "owner",
      administratorAccess: { membershipRole: "viewer" },
      memberCount: 2,
    });
    expect((await get(administrator, "members")).json()).toMatchObject([
      { userId: owner.userId, role: "owner" },
      { userId: administrator.userId, role: "viewer" },
    ]);
    const currentKeywords = await hosted.listProjectKeywords(
      administrator,
      project.id,
    );
    const currentKeyword = currentKeywords.keywords.find(
      (entry) => entry.id === createdKeyword.keyword.id,
    )!;
    const keywordChange = {
      description: "Updated by Administrator",
      expectedKeywordVersion: currentKeyword.version,
      expectedKeywordSetVersion: currentKeywords.keywordSetVersion,
      idempotencyKey: randomUUID(),
    };
    await expect(
      local.updateProjectKeyword(
        administrator,
        project.id,
        currentKeyword.id,
        keywordChange,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await hosted.updateProjectKeyword(
        administrator,
        project.id,
        currentKeyword.id,
        keywordChange,
      ),
    ).toMatchObject({
      keyword: {
        description: "Updated by Administrator",
        updatedBy: {
          userId: administrator.userId,
          displayName: "Administrator",
        },
      },
    });
    const restoreCaptions = {
      preferred: true,
      expectedVersion: 2,
      idempotencyKey: randomUUID(),
    };
    const restoreProcessing = {
      state: "automatic" as const,
      expectedVersion: 2,
      idempotencyKey: randomUUID(),
    };
    await expect(
      local.updateProjectSourceCaptions(
        administrator,
        project.id,
        restoreCaptions,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      local.updateProjectLocalProcessing(
        administrator,
        project.id,
        restoreProcessing,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await hosted.updateProjectSourceCaptions(
        administrator,
        project.id,
        restoreCaptions,
      ),
    ).toMatchObject({ preferred: true, version: 3 });
    expect(
      await hosted.updateProjectLocalProcessing(
        administrator,
        project.id,
        restoreProcessing,
      ),
    ).toMatchObject({ policy: { state: "automatic", version: 3 } });
    const second = await hosted.library.createSource(
      administrator,
      project.id,
      sourceInput,
    );
    expect(second.id).toBeTruthy();
    await expect(
      hosted.importLibrary(administrator, ownProject.id, importInput),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await hosted.library.markLibrarySeen(administrator, project.id),
    ).toMatchObject({ previousSeenAt: null });
    await database.query(
      "UPDATE users SET admission_disabled=true WHERE id=$1",
      [administrator.userId],
    );
    expect((await get(administrator)).statusCode).toBe(403);
    expect((await get(owner)).json()).not.toHaveProperty("veraAdministrator");
    await expect(
      hosted.updateProjectSourceCaptions(administrator, project.id, {
        ...restoreCaptions,
        expectedVersion: 3,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      statusCode: 404,
      message: "User is not registered.",
    });
    expect(
      await hosted.getProjectSourceCaptions(owner, project.id),
    ).toMatchObject({
      preferred: true,
      version: 3,
    });
    expect((await get(administrator, "members")).statusCode).toBe(403);
    expect((await list(administrator)).statusCode).not.toBe(200);
  } finally {
    await app.close();
    await localApp.close();
    await database.close();
  }
});

test("Administrator governance uses the real owner and inviter without adding a membership", async () => {
  const database = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const local = new SharedProjectCatalog(database, store);
  const hosted = new SharedProjectCatalog(
    database,
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    hostedProjectCreationPolicy(browser, subject),
  );
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const owner = { userId: randomUUID(), externalSubject: subject + "-owner" };
  const producer = {
    userId: randomUUID(),
    externalSubject: subject + "-producer",
  };
  const outsider = {
    userId: randomUUID(),
    externalSubject: subject + "-outsider",
  };
  try {
    for (const [actor, name] of [
      [administrator, "Administrator"],
      [owner, "Owner"],
      [producer, "Producer"],
      [outsider, "Outsider"],
    ] as const)
      await local.registerUser(actor, name);
    for (const actualRole of [null, "viewer"] as const) {
      const project = await local.createProject(owner, {
        name: `Governance fixture ${actualRole}`,
      });
      const id = project.id;
      if (actualRole)
        await inviteAndAcceptFixtureMember(
          local,
          owner,
          id,
          administrator.userId,
          actualRole,
        );
      // The inviter's real account is locked and their current configured
      // authority, not an imaginary member row, permits the acceptance.
      await inviteAndAcceptFixtureMember(
        hosted,
        administrator,
        id,
        producer.userId,
        "administrator",
      );
      const initial = await hosted.getProjectSummary(administrator, id);
      expect(initial.administratorAccess?.membershipRole).toBe(actualRole);
      const rename = {
        name: `Renamed fixture ${actualRole}`,
        expectedVersion: initial.version,
        idempotencyKey: randomUUID(),
      };
      await expect(
        hosted.renameProject(outsider, id, rename),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        local.renameProject(administrator, id, rename),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(
        await hosted.renameProject(administrator, id, rename),
      ).toMatchObject({ name: rename.name });
      const stateCommand = async (command: "archive" | "restore" | "delete") =>
        hosted.changeProjectState(administrator, id, command, {
          expectedVersion: (await hosted.getProjectSummary(administrator, id))
            .version,
          idempotencyKey: randomUUID(),
        });
      expect(await stateCommand("archive")).toMatchObject({
        state: "archived",
      });
      expect(await stateCommand("restore")).not.toHaveProperty("state");
      if (actualRole === null) {
        const ownerMember = await hosted.getOwnMembership(owner, id);
        const producerMember = await hosted.getOwnMembership(producer, id);
        await hosted.transferOwnership(
          administrator,
          id,
          producer.userId,
          ownerMember.version,
          producerMember.version,
        );
      } else {
        await hosted.updateProjectGovernance(administrator, id, {
          expectedVersion: (await hosted.getProjectSummary(administrator, id))
            .version,
          idempotencyKey: randomUUID(),
          action: { type: "transfer_ownership", userId: producer.userId },
        });
      }
      const roster = await hosted.listProjectMembers(administrator, id);
      expect(
        roster.filter((row) => row.role === "owner").map((row) => row.userId),
      ).toEqual([producer.userId]);
      expect(roster.find((row) => row.userId === owner.userId)?.role).toBe(
        "administrator",
      );
      expect(
        roster.find((row) => row.userId === administrator.userId)?.role ?? null,
      ).toBe(actualRole);
      expect(await hosted.listGovernanceEvents(producer, id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            eventType: "ownership_transferred",
            actorId: administrator.userId,
            targetUserId: producer.userId,
          }),
        ]),
      );
      expect(await stateCommand("delete")).toMatchObject({ state: "closed" });
      await expect(
        hosted.getResearchProjectAccess(administrator, id),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
  } finally {
    await database.close();
  }
});

test("Administrator bookmark actions retain creator-only edits and real attribution", async () => {
  const database = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const local = new SharedProjectCatalog(database, store);
  const hosted = new SharedProjectCatalog(
    database,
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    hostedProjectCreationPolicy(browser, subject),
  );
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const owner = { userId: randomUUID(), externalSubject: subject + "-owner" };
  const viewer = { userId: randomUUID(), externalSubject: subject + "-viewer" };
  try {
    await local.registerUser(administrator, "Administrator");
    await local.registerUser(owner, "Owner");
    await local.registerUser(viewer, "Viewer");
    for (const actualRole of [null, "viewer"] as const) {
      const project = await local.createProject(owner, {
        name: `Bookmark fixture ${actualRole}`,
      });
      await inviteAndAcceptFixtureMember(
        local,
        owner,
        project.id,
        viewer.userId,
        "viewer",
      );
      if (actualRole)
        await inviteAndAcceptFixtureMember(
          local,
          owner,
          project.id,
          administrator.userId,
          actualRole,
        );
      const video = await local.addVideo(owner, project.id, {
        youtubeVideoId: "bookmark-video",
        canonicalUrl: "https://www.youtube.com/watch?v=bookmark-video",
        title: "Synthetic bookmark video",
        durationMs: 60000,
      });
      const command = {
        videoId: video.id,
        sourceTimeMs: 12000,
        idempotencyKey: randomUUID(),
      };
      await expect(
        local.createProjectBookmark(administrator, project.id, command),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        hosted.createProjectBookmark(viewer, project.id, command),
      ).rejects.toMatchObject({ statusCode: 403 });
      const own = await hosted.createProjectBookmark(
        administrator,
        project.id,
        command,
      );
      expect(own.bookmark.createdBy).toMatchObject({
        userId: administrator.userId,
        displayName: "Administrator",
      });
      const other = await local.createProjectBookmark(owner, project.id, {
        ...command,
        idempotencyKey: randomUUID(),
      });
      const edit = {
        note: "Synthetic note",
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      };
      await expect(
        hosted.updateProjectBookmark(
          administrator,
          project.id,
          other.bookmark.id,
          edit,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(
        (
          await hosted.updateProjectBookmark(
            administrator,
            project.id,
            own.bookmark.id,
            edit,
          )
        ).bookmark,
      ).toMatchObject({
        note: edit.note,
        updatedBy: { userId: administrator.userId },
      });
      const archive = { expectedVersion: 1, idempotencyKey: randomUUID() };
      await expect(
        hosted.archiveProjectBookmark(
          viewer,
          project.id,
          other.bookmark.id,
          archive,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(
        (
          await hosted.archiveProjectBookmark(
            administrator,
            project.id,
            other.bookmark.id,
            archive,
          )
        ).bookmark,
      ).toMatchObject({
        state: "archived",
        updatedBy: { userId: administrator.userId },
      });
      expect(
        (
          await hosted.restoreProjectBookmark(
            administrator,
            project.id,
            other.bookmark.id,
            { expectedVersion: 2, idempotencyKey: randomUUID() },
          )
        ).bookmark,
      ).toMatchObject({
        state: "active",
        createdBy: { userId: owner.userId },
        updatedBy: { userId: administrator.userId },
      });
      expect(
        (await hosted.listProjectMembers(owner, project.id)).find(
          (row) => row.userId === administrator.userId,
        )?.role ?? null,
      ).toBe(actualRole);
    }
  } finally {
    await database.close();
  }
});

test("the Administrator's work in a project they aren't in is credited to them by name", async () => {
  const database = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const catalogFor = (policy?: { ownerSubject?: string }) =>
    new SharedProjectCatalog(
      database,
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      policy,
    );
  const local = catalogFor();
  const hosted = catalogFor(hostedProjectCreationPolicy(browser, subject));
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const owner = { userId: randomUUID(), externalSubject: subject + "-owner" };
  const guest = { userId: randomUUID(), externalSubject: subject + "-guest" };
  try {
    await local.registerUser(administrator, "Robin Hale");
    await local.registerUser(owner, "Owner");
    await local.registerUser(guest, "Guest");
    const project = await local.createProject(owner, { name: "Credited" });
    await inviteAndAcceptFixtureMember(
      local,
      owner,
      project.id,
      guest.userId,
      "viewer",
    );
    const source = await hosted.library.createSource(
      administrator,
      project.id,
      CreateSourceRequestSchema.parse({
        kind: "offline",
        bibliography: { title: { value: "Credited", state: "confirmed" } },
        details: { subtype: "book" },
      }),
    );
    expect(source.addedBy).toBe(administrator.userId);
    const authoring = [
      {
        projectId: project.id,
        actorId: administrator.userId,
        at: new Date().toISOString(),
      },
    ];
    const home = async (catalog: SharedProjectCatalog) =>
      (await catalog.getOwnHomeState(owner, false, authoring)).projects[0]!;
    const credited = { who: "member", name: "Robin Hale" };
    expect(await home(hosted)).toMatchObject({
      researchLastChange: credited,
      authoringLastChange: credited,
    });
    // Sources, the Library and every reader name them from the project list.
    for (const actor of [owner, guest])
      expect((await hosted.listProjects(actor))[0]?.veraAdministrator).toEqual({
        userId: administrator.userId,
        displayName: "Robin Hale",
      });
    expect(
      (await hosted.listProjectMembers(owner, project.id)).map(
        (member) => member.userId,
      ),
    ).not.toContain(administrator.userId);

    const before = (await hosted.listProjectMembers(owner, project.id)).find(
      (member) => member.userId === guest.userId,
    )!;
    await hosted.changeMemberRole(
      administrator,
      project.id,
      guest.userId,
      "editor",
      before.version,
    );
    expect(
      await hosted.getOwnRoleChangedBy(guest, project.id, before.version + 1),
    ).toEqual({ roleChangedBy: "Robin Hale" });

    // A server without that setting, and a disabled account, name nobody.
    const former = { who: "former" };
    expect(await home(local)).toMatchObject({ researchLastChange: former });
    expect((await local.listProjects(owner))[0]).not.toHaveProperty(
      "veraAdministrator",
    );
    await database.query(
      "UPDATE users SET admission_disabled = true WHERE id = $1",
      [administrator.userId],
    );
    expect(await home(hosted)).toMatchObject({
      researchLastChange: former,
      authoringLastChange: former,
    });
    expect((await hosted.listProjects(owner))[0]).not.toHaveProperty(
      "veraAdministrator",
    );
  } finally {
    await database.close();
  }
});

test("Administrator can coordinate project video work without a synthetic membership", async () => {
  const database = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const local = new SharedProjectCatalog(database, store);
  const hosted = new SharedProjectCatalog(
    database,
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    hostedProjectCreationPolicy(browser, subject),
  );
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const owner = { userId: randomUUID(), externalSubject: subject + "-owner" };
  const researcher = {
    userId: randomUUID(),
    externalSubject: subject + "-researcher",
  };
  const viewer = { userId: randomUUID(), externalSubject: subject + "-viewer" };
  try {
    for (const [actor, name] of [
      [administrator, "Administrator"],
      [owner, "Owner"],
      [researcher, "Researcher"],
      [viewer, "Viewer"],
    ] as const)
      await local.registerUser(actor, name);
    for (const actualRole of [null, "viewer"] as const) {
      const project = await local.createProject(owner, {
        name: `Worklist fixture ${actualRole}`,
      });
      for (const [actor, role] of [
        [researcher, "researcher"],
        [viewer, "viewer"],
      ] as const)
        await inviteAndAcceptFixtureMember(
          local,
          owner,
          project.id,
          actor.userId,
          role,
        );
      if (actualRole)
        await inviteAndAcceptFixtureMember(
          local,
          owner,
          project.id,
          administrator.userId,
          actualRole,
        );
      const video = await local.addVideo(owner, project.id, {
        youtubeVideoId: "worklist-video",
        canonicalUrl: "https://www.youtube.com/watch?v=worklist-video",
        title: "Synthetic worklist video",
      });
      const item = async () =>
        (
          await hosted.listProjectVideoWorklist(administrator, project.id, {
            limit: 25,
            view: "all",
          })
        ).items.find((row) => row.video.id === video.id)!;
      const initial = await item();
      const manage = {
        expectedProjectVideoVersion: initial.projectVideoVersion,
        priority: "high" as const,
        completionPolicy: "administrator_only" as const,
        idempotencyKey: randomUUID(),
      };
      await expect(
        local.updateProjectVideoGovernance(
          administrator,
          project.id,
          video.id,
          manage,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        hosted.updateProjectVideoGovernance(
          researcher,
          project.id,
          video.id,
          manage,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(
        await hosted.updateProjectVideoGovernance(
          administrator,
          project.id,
          video.id,
          manage,
        ),
      ).toMatchObject({
        priority: "high",
        completionPolicy: "administrator_only",
      });
      const bulk = {
        priority: "low" as const,
        items: [
          {
            videoId: video.id,
            expectedProjectVideoVersion: (await item()).projectVideoVersion,
          },
        ],
        idempotencyKey: randomUUID(),
      };
      await expect(
        hosted.bulkUpdateProjectVideoPriority(researcher, project.id, bulk),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(
        await hosted.bulkUpdateProjectVideoPriority(
          administrator,
          project.id,
          bulk,
        ),
      ).toMatchObject({ items: [{ videoId: video.id, priority: "low" }] });
      const claim = {
        action: "claim" as const,
        idempotencyKey: randomUUID(),
        expectedClaimVersion: 0,
        leaseSeconds: 300,
        takeoverConfirmed: false,
      };
      await expect(
        hosted.updateProjectVideoClaim(viewer, project.id, video.id, claim),
      ).rejects.toMatchObject({ statusCode: 403 });
      const claimed = await hosted.updateProjectVideoClaim(
        administrator,
        project.id,
        video.id,
        claim,
      );
      expect(claimed.claim).toMatchObject({
        claimant: {
          userId: administrator.userId,
          displayName: "Administrator",
        },
      });
      const cycle = (await item()).review;
      const complete = {
        action: "complete" as const,
        idempotencyKey: randomUUID(),
        expectedCycleId: cycle.id,
        expectedCycleVersion: cycle.version,
        acknowledgeTranscriptUnavailable: true,
      };
      await expect(
        hosted.updateProjectVideoReview(
          researcher,
          project.id,
          video.id,
          complete,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      const completed = await hosted.updateProjectVideoReview(
        administrator,
        project.id,
        video.id,
        complete,
      );
      expect(completed.review).toMatchObject({
        status: "completed",
        completedBy: {
          userId: administrator.userId,
          displayName: "Administrator",
        },
      });
      const reopened = await hosted.updateProjectVideoReview(
        administrator,
        project.id,
        video.id,
        {
          action: "reopen",
          expectedCycleId: completed.review.id,
          expectedCycleVersion: completed.review.version,
          reason: "Synthetic follow-up",
          idempotencyKey: randomUUID(),
        },
      );
      expect(reopened.review).toMatchObject({
        status: "open",
        openedBy: {
          userId: administrator.userId,
          displayName: "Administrator",
        },
      });
      const dismiss = {
        action: "dismiss" as const,
        items: [
          {
            videoId: video.id,
            expectedProjectVideoVersion: (await item()).projectVideoVersion,
          },
        ],
        reason: "Synthetic triage",
        idempotencyKey: randomUUID(),
      };
      await expect(
        hosted.updateProjectVideoTriage(researcher, project.id, dismiss),
      ).rejects.toMatchObject({ statusCode: 403 });
      const dismissed = await hosted.updateProjectVideoTriage(
        administrator,
        project.id,
        dismiss,
      );
      expect(dismissed.items[0]?.triage).toMatchObject({
        state: "dismissed",
        dismissedBy: {
          userId: administrator.userId,
          displayName: "Administrator",
        },
      });
      expect(
        await hosted.updateProjectVideoTriage(administrator, project.id, {
          action: "restore",
          items: [
            {
              videoId: video.id,
              expectedProjectVideoVersion:
                dismissed.items[0]!.projectVideoVersion,
            },
          ],
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ items: [{ triage: { state: "active" } }] });
      expect(
        (await hosted.listProjectMembers(owner, project.id)).find(
          (row) => row.userId === administrator.userId,
        )?.role ?? null,
      ).toBe(actualRole);
    }
  } finally {
    await database.close();
  }
});

test("POST /api/projects refuses without the permission, writes nothing, and follows it at once", async () => {
  const database = await createMigratedCloudTestDatabase();
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const person = { userId: randomUUID(), externalSubject: subject + "-other" };
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    hostedProjectCreationPolicy(browser, subject),
  );
  await catalog.registerUser(administrator, "Administrator");
  await catalog.registerUser(person, "Person");
  const app = createCloudApi({
    catalog,
    authenticate: (request: { headers: Record<string, unknown> }) =>
      Promise.resolve(
        request.headers["x-who"] === "administrator" ? administrator : person,
      ),
  } as unknown as Parameters<typeof createCloudApi>[0]);
  const create = async (who: string, name: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { "x-who": who },
        payload: { name },
      })
    ).statusCode;
  const allowed = async () =>
    (await app.inject({ method: "GET", url: "/api/session/profile" })).json()
      .canStartProjects;
  try {
    expect(await create("administrator", "First")).toBe(201);
    expect(await create("person", "Refused")).toBe(403);
    expect(await allowed()).toBe(false);
    expect((await database.query("SELECT 1 FROM projects")).rows).toHaveLength(
      1,
    );
    await database.query(
      "UPDATE users SET can_start_projects=true WHERE id=$1",
      [person.userId],
    );
    expect(await allowed()).toBe(true);
    expect(await create("person", "Allowed")).toBe(201);
  } finally {
    await app.close();
    await database.close();
  }
});
