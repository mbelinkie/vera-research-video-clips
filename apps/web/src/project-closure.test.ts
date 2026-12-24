import { afterEach, expect, it, vi } from "vitest";
import {
  accessDenied,
  changeProjectState,
  takeHandedOver,
} from "./project-closure.ts";
import {
  linkedProjectAccess,
  projectAccessFrom,
} from "./research-project-access.ts";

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
    ["archive", [refusal(429)], "unknown"],
    // Perhaps this very request, sent before and still running.
    ["delete", [refusal(409, "project_busy")], "busy"],
    ["delete", [refusal(503)], "unknown"],
    ["delete", [new TypeError("fetch failed")], "unknown"],
  ] as const;
  for (const [command, answers, status] of cases)
    expect(await run(command, ...answers), command + status).toEqual({
      status,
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
  expect(projectAccessFrom(200, access("archived"), scope)).toBe("archived");
  expect(projectAccessFrom(200, access("active"), scope)).toBe("member");
  expect(linkedProjectAccess("archived", "loaded", false)).toBe("archived");
  expect(linkedProjectAccess("archived", "pending", false)).toBe("pending");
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
