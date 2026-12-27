import { afterEach, expect, it, vi } from "vitest";
import {
  accessDenied,
  archivedIn,
  changeProjectState,
  readProjectNow,
  takeHandedOver,
  withArchived,
} from "./project-closure.ts";
import {
  linkedProjectAccess,
  projectAccessFrom,
} from "./research-project-access.ts";

import { ProjectSummarySchema } from "@research-video/contracts";

const id = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const userId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const at = "2026-12-24T00:00:00.000Z";
const summary = (state?: "archived" | "closed", projectId = id) => ({
  id: projectId,
  name: "Synthetic",
  description: "",
  kind: "shared",
  visibility: "invitation_only",
  version: 4,
  createdAt: at,
  updatedAt: at,
  currentUserRole: "owner",
  memberCount: 1,
  ...(state && { state }),
});
const access = (state: "active" | "archived", role = "owner") => ({
  kind: "member",
  userId,
  effectiveRole: role,
  membership: {
    projectId: id,
    userId,
    role,
    version: 1,
    createdAt: at,
    updatedAt: at,
    admissionEpoch: 1,
  },
  project: { id, name: "Synthetic", version: 4, state },
});
it("973 reads project state without inventing a membership for the Administrator", async () => {
  const ordinary = access("active", "viewer");
  const administrator = {
    ...ordinary,
    kind: "vera-administrator",
    effectiveRole: "owner",
    membership: null,
  };
  const ask = vi.fn(async () => administrator);
  expect(await readProjectNow(ask, id)).toEqual({
    name: "Synthetic",
    version: 4,
    state: "active",
    role: "owner",
  });
  expect(ask).toHaveBeenCalledWith("/research-access", undefined);
  expect(await readProjectNow(async () => ordinary, id)).toMatchObject({
    role: "viewer",
  });
  await expect(
    readProjectNow(async () => administrator, userId),
  ).rejects.toThrow();
  await expect(
    readProjectNow(async () => ({ ...ordinary, membership: null }), id),
  ).rejects.toThrow();
  await expect(
    readProjectNow(async () => ({ ...ordinary, effectiveRole: "owner" }), id),
  ).rejects.toThrow();
});
const refusal = (status: number, code = "x") =>
  Object.assign(new Error("No"), { status, code });
const run = (
  command: "archive" | "restore" | "delete",
  ...answers: unknown[]
) =>
  changeProjectState(
    async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    id,
    command,
    3,
    "key",
  );
afterEach(() => vi.unstubAllGlobals());

it("286 says a change worked only when the project now shows it", async () => {
  const cases = [
    ["archive", [summary("archived"), access("archived")], "done"],
    ["restore", [summary(), access("active")], "done"],
    // The server repeats its first answer; the project has moved on.
    ["archive", [summary("archived"), access("active")], "changed"],
    ["restore", [summary(), access("archived")], "changed"],
    [
      "archive",
      [
        summary("archived"),
        {
          ...access("archived"),
          project: { ...access("archived").project, version: 6 },
        },
      ],
      "changed",
    ],
    ["archive", [summary("archived"), refusal(500)], "unknown"],
    ["delete", [summary("closed")], "done"],
    ["delete", [summary()], "unknown"],
    ["delete", [summary("closed", userId)], "unknown"],
    ["delete", [undefined], "unknown"],
    ["delete", [refusal(409)], "changed"],
    // A refusal is only about the role if this person still has another role.
    ["delete", [refusal(403), access("active", "administrator")], "refused"],
    ["archive", [refusal(403), access("active", "editor")], "refused"],
    // Deleted in another tab, or this person was removed.
    ["delete", [refusal(403), refusal(403, "project_access_denied")], "gone"],
    ["restore", [refusal(403), refusal(403, "project_access_denied")], "gone"],
    // Refused for another reason, or nobody can say why.
    ["delete", [refusal(403), access("active")], "unknown"],
    ["delete", [refusal(403), refusal(500)], "unknown"],
    ["archive", [refusal(400)], "unknown"],
    // Refused before anything was tried.
    ["archive", [refusal(429)], "limited"],
    // Perhaps this very request, sent before and still running.
    ["delete", [refusal(409, "project_busy")], "busy"],
    ["delete", [refusal(503)], "unknown"],
    ["delete", [new TypeError("fetch failed")], "unknown"],
  ] as const;
  for (const [command, answers, status] of cases)
    expect(await run(command, ...answers), command + status).toEqual({
      status,
      ...(status === "done" && command !== "delete" ? { version: 4 } : {}),
    });
});

it("286 takes only the server's own refusal for a closed project", () => {
  expect(accessDenied(refusal(403, "project_access_denied"))).toBe(true);
  for (const other of [
    refusal(403),
    refusal(404, "project_access_denied"),
    refusal(500),
    new Error("offline"),
  ])
    expect(accessDenied(other)).toBe(false);
});

it("286 tells an archived project from one that cannot be checked", () => {
  const scope = { projectId: id, userId };
  // Still a member: it opens, to be read.
  expect(projectAccessFrom(200, access("archived"), scope)).toBe("member");
  expect(archivedIn(access("archived"))).toBe(true);
  expect(archivedIn(access("active"))).toBe(false);
  expect(linkedProjectAccess("member", "loaded", false)).toBe("unknown");
});

it("286 adds an archived project to the list for reading only", async () => {
  const active = ProjectSummarySchema.parse(summary(undefined, userId));
  const read = vi.fn(async () => [summary("archived")]);
  expect(await withArchived([active], undefined, read)).toEqual([active]);
  expect(await withArchived([active], userId, read)).toEqual([active]);
  expect(read).not.toHaveBeenCalled();
  // Its owner reads it as a Viewer too.
  expect(await withArchived([active], id, read)).toEqual([
    active,
    expect.objectContaining({
      id,
      state: "archived",
      currentUserRole: "viewer",
    }),
  ]);
  // Deleted, or restored between the two reads.
  expect(await withArchived([active], id, async () => [])).toEqual([active]);
});

it("286 shows Authoring's note once, to the person it is for", () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    removeItem: (key: string) => kept.delete(key),
  });
  const note = { userId, kind: "deleted", name: "Synthetic" };
  const take = (value: unknown, who = userId) => {
    kept.set("vera:project-left", JSON.stringify(value));
    const left = takeHandedOver(who);
    expect(kept.size).toBe(0);
    return left;
  };
  expect(take(note)).toEqual({ kind: "deleted", name: "Synthetic" });
  expect(take(note, id)).toBeUndefined();
  expect(take({ ...note, kind: "other" })).toBeUndefined();
  expect(take("damaged")).toBeUndefined();
  expect(takeHandedOver(userId)).toBeUndefined();
});

it("973 confirms the actual owner before offering a nonowner Administrator deletion", async () => {
  const admin = {
    ...access("active"),
    kind: "vera-administrator",
    membership: null,
  };
  const project = {
    ...summary(),
    administratorAccess: { membershipRole: null },
    ownerDisplayName: "Real owner",
  };
  const ask = vi.fn(async (path: string) =>
    path === "/research-access" ? admin : project,
  );
  expect(await readProjectNow(ask, id, undefined, true)).toMatchObject({
    ownerName: "Real owner",
    role: "owner",
  });
  expect(ask.mock.calls.map(([path]) => path)).toEqual([
    "/research-access",
    "/release",
  ]);
  await expect(
    readProjectNow(
      async (path) =>
        path === "/research-access" ? admin : { ...project, version: 5 },
      id,
      undefined,
      true,
    ),
  ).rejects.toThrow("owner could not be confirmed");
});
