import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ProjectInvitationSchema,
  ProjectMemberRosterEntrySchema,
} from "@research-video/contracts";
import { ResearchProjectSettings } from "./research-project-settings.tsx";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";

afterEach(() => vi.unstubAllGlobals());

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const selfUserId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const inviteeId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const invitationId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const at = "2026-12-10T12:00:00.000Z";
const first = "FIRST@EXAMPLE.TEST";
const next = "next@exam";
const roster = [
  ProjectMemberRosterEntrySchema.parse({
    projectId,
    userId: selfUserId,
    role: "owner",
    version: 1,
    createdAt: at,
    updatedAt: at,
    displayName: "Alex Rivera",
    verifiedEmail: "alex@example.test",
    user: {
      id: selfUserId,
      handle: "alex",
      displayName: "Alex Rivera",
    },
  }),
];
const receipt = ProjectInvitationSchema.parse({
  id: invitationId,
  projectId,
  projectName: "Synthetic project",
  invitee: { id: inviteeId, handle: "first" },
  inviter: { id: selfUserId, handle: "alex" },
  role: "researcher",
  state: "pending",
  version: 1,
  expiresAt: "2026-12-17T12:00:00.000Z",
  createdAt: at,
  updatedAt: at,
});

it.each([
  {
    label: "retains the next partially typed address",
    edit: next,
    expected: next,
  },
  {
    label: "clears the untouched submitted address",
    edit: undefined,
    expected: "",
  },
  {
    label: "retains a differently typed case variant",
    edit: "first@example.test",
    expected: "first@example.test",
  },
  {
    label: "retains the next draft on failure",
    edit: next,
    expected: next,
    fail: true,
  },
  {
    label: "retains the submitted address on failure",
    edit: undefined,
    expected: first,
    fail: true,
  },
])("$label", async ({ edit, expected, fail }) => {
  const reply = deferredResponse();
  const base = "/cloud-api/api/projects/" + projectId;
  const onChanged = vi.fn();
  const posts: unknown[] = [];
  let committed = false;
  let rosterReads = 0;
  let invitationReads = 0;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === base + "/members" && (!init?.method || init.method === "GET")) {
      rosterReads += 1;
      return Response.json(roster);
    }
    if (
      url === base + "/invitations?names=1&inviteeNames=1" &&
      (!init?.method || init.method === "GET")
    ) {
      invitationReads += 1;
      return Response.json(
        committed ? [{ ...receipt, invitedEmail: "first@example.test" }] : [],
      );
    }
    if (url === base + "/members/by-email" && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return reply.promise;
    }
    throw new Error("Unexpected synthetic settings request: " + url);
  });
  vi.stubGlobal("fetch", fetch);
  const panel = await renderPanel(
    <ResearchProjectSettings
      projectId={projectId}
      projectName="Synthetic project"
      selfUserId={selfUserId}
      openToJoin={false}
      auth={{ authorization: "Bearer synthetic" }}
      onChanged={onChanged}
      onClose={vi.fn()}
    />,
  );
  try {
    const email = () => panel.find<HTMLInputElement>("[data-invite-email]");
    expect(rosterReads).toBe(1);
    expect(invitationReads).toBe(1);
    await act(async () => panel.type(email(), first));
    expect(email().value).toBe(first);
    await act(async () => panel.click(panel.find("[data-invite-go]")));
    expect(posts).toEqual([
      {
        email: "first@example.test",
        role: "researcher",
        expiresInDays: 7,
        idempotencyKey: expect.any(String),
      },
    ]);
    expect(panel.host.textContent).toContain("Saving…");
    expect(email().disabled).toBe(false);
    if (edit !== undefined) {
      await act(async () => panel.type(email(), edit));
      expect(email().value).toBe(edit);
    }
    // The POST must remain for A. A second click while busy sends nothing.
    await act(async () => panel.click(panel.find("[data-invite-go]")));
    expect(posts).toHaveLength(1);
    committed = !fail;
    await act(async () =>
      reply.resolve(
        fail
          ? Response.json(
              {
                error: {
                  code: "unavailable",
                  message: "Synthetic send failed",
                  retryable: true,
                },
              },
              { status: 503 },
            )
          : Response.json(receipt),
      ),
    );
    expect(panel.host.textContent).not.toContain("Saving…");
    expect(rosterReads).toBe(fail ? 1 : 2);
    expect(invitationReads).toBe(fail ? 1 : 2);
    expect(onChanged).toHaveBeenCalledTimes(fail ? 0 : 1);
    if (fail) {
      expect(panel.host.textContent).toContain("Synthetic send failed");
      expect(panel.host.textContent).not.toContain("Invitation created.");
      expect(panel.host.textContent).not.toContain("first@example.test");
    } else {
      expect(panel.host.textContent).toContain(
        "Invitation created. Access begins only after acceptance.",
      );
      expect(panel.host.textContent).toContain("first@example.test");
    }
    expect(email().value).toBe(expected);
    expect(posts).toHaveLength(1);
  } finally {
    await panel.unmount();
    vi.unstubAllGlobals();
  }
});

it.each([
  {
    label: "names VERA's Administrator to a member",
    administratorId: inviteeId,
    line: "Robin Hale can open every project, including this one, and do anything its owner can.",
  },
  {
    label: "speaks to the Administrator as you",
    administratorId: selfUserId,
    line: "You can open every project, including this one, and do anything its owner can.",
  },
  {
    label: "says nothing when VERA has no Administrator",
    administratorId: undefined,
    line: undefined,
  },
  {
    label: "still shows Members when that read fails",
    administratorId: undefined,
    line: undefined,
    fail: true,
  },
])("$label", async ({ administratorId, line, fail }) => {
  const base = "/cloud-api/api/projects/" + projectId;
  const self = administratorId === selfUserId;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === base + "/members") return Response.json(roster);
      if (url === base + "/invitations?names=1&inviteeNames=1")
        return Response.json([]);
      if (url === base + "/research-access" && !fail)
        return Response.json({
          kind: self ? "vera-administrator" : "member",
          userId: selfUserId,
          effectiveRole: "owner",
          membership: {
            projectId,
            userId: selfUserId,
            role: "owner",
            version: 1,
            createdAt: at,
            updatedAt: at,
            admissionEpoch: 1,
          },
          project: {
            id: projectId,
            name: "Synthetic project",
            version: 1,
            state: "active",
          },
          ...(administratorId && {
            veraAdministrator: {
              userId: administratorId,
              displayName: "Robin Hale",
            },
          }),
        });
      return Response.json({}, { status: 503 });
    }),
  );
  const panel = await renderPanel(
    <ResearchProjectSettings
      projectId={projectId}
      projectName="Synthetic project"
      selfUserId={selfUserId}
      veraAdministrator={self}
      openToJoin={false}
      auth={{ authorization: "Bearer synthetic" }}
      onClose={vi.fn()}
    />,
  );
  try {
    // The count above the list never changes, and nobody is added to the list.
    expect(panel.find("[data-mem-summary]").textContent).toBe(
      "Only you so far. Invite someone by email.",
    );
    expect(panel.host.querySelectorAll("[data-mem-row]")).toHaveLength(1);
    const box = panel.host.querySelector("[data-vera-administrator]");
    if (line) expect(box?.textContent).toBe("VERA’s administrator" + line);
    else expect(box).toBeNull();
  } finally {
    await panel.unmount();
  }
});
