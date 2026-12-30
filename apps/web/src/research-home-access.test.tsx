import { act } from "react";
import { expect, test, vi } from "vitest";
import {
  admittedProject,
  homeMemberAdmitted,
  projectAfterList,
  projectHomeRoster,
  useHomeRosters,
} from "./research-home-access.ts";
import { renderPanel } from "./test-support/render-panel.ts";
import type { HomeProject } from "./lifted/vera-home-values.ts";

const projectId = "4d2b4e52-7514-4ad1-9946-7bac9dc16c63";
const userId = "39a784c7-de2d-48d4-bce2-7a5db490ab6e";
const otherUser = "bc5bdb55-1880-4aeb-a0de-a496cd20f871";
const now = "2026-12-14T00:00:00.000Z";
const member = (id = userId, name = "First Account") => ({
  projectId,
  userId: id,
  role: "viewer",
  version: 1,
  createdAt: now,
  updatedAt: now,
  displayName: name,
  verifiedEmail: "fixture@example.test",
  user: { id, handle: "fixture", displayName: name },
});
const project: HomeProject = {
  id: projectId,
  name: "One",
  description: "",
  currentUserRole: "viewer",
  memberCount: 1,
  updatedAt: now,
};

test("611 refresh preserves explicit Home or the admitted current/renewed project, never falls through after revocation", () => {
  const list = [project, { id: "other" }];
  expect(projectAfterList(list, "", "")).toBe("");
  expect(projectAfterList(list, projectId, "")).toBe(projectId);
  expect(projectAfterList(list, "", projectId)).toBe(projectId);
  expect(projectAfterList(list, "revoked", "")).toBe("");
  expect(projectAfterList(list, "", "revoked")).toBe("");
  expect(admittedProject(list, "revoked")).toBe(false);
  expect(projectAfterList(list, "", "", true)).toBe(projectId);
});

test("611 fresh selection rejects another project, stale account, revoked access and role downgrade", () => {
  const membership = member();
  expect(homeMemberAdmitted({ membership }, projectId, userId, "viewer")).toBe(
    true,
  );
  expect(
    homeMemberAdmitted({ membership }, projectId, otherUser, "viewer"),
  ).toBe(false);
  expect(homeMemberAdmitted({ membership }, otherUser, userId, "viewer")).toBe(
    false,
  );
  expect(homeMemberAdmitted({ membership }, projectId, userId, "owner")).toBe(
    false,
  );
  expect(
    homeMemberAdmitted(
      { error: { code: "project_access_denied" } },
      projectId,
      userId,
      "viewer",
    ),
  ).toBe(false);
});

test("611 roster is scoped to the selected project and self; contact email is never projected", () => {
  expect(projectHomeRoster([member()], projectId, userId)).toEqual({
    status: "ready",
    members: [{ userId, displayName: "First Account", role: "viewer" }],
  });
  expect(projectHomeRoster([member()], projectId, userId, "owner")).toEqual({
    status: "unavailable",
  });
  expect(projectHomeRoster([member()], otherUser, userId)).toEqual({
    status: "unavailable",
  });
  expect(projectHomeRoster([member()], projectId, otherUser)).toEqual({
    status: "unavailable",
  });
  expect(
    projectHomeRoster(
      [member(), { ...member(otherUser), projectId: otherUser }],
      projectId,
      userId,
    ),
  ).toEqual({ status: "unavailable" });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("611 delayed roster from an old account/list cannot publish into a renewed Home or a revoked row", async () => {
  const old = deferred<unknown>();
  const next = deferred<unknown>();
  const first = vi.fn(() => old.promise);
  const second = vi.fn(() => next.promise);
  const list = [project];
  function View({
    user,
    generation,
    projects,
    request,
  }: {
    user: string;
    generation: number;
    projects: HomeProject[];
    request: (path: string, init?: RequestInit) => Promise<unknown>;
  }) {
    const rosters = useHomeRosters(projects, user, generation, request);
    return <output>{JSON.stringify([...rosters])}</output>;
  }
  const panel = await renderPanel(
    <View user={userId} generation={1} projects={list} request={first} />,
  );
  try {
    expect(first).toHaveBeenCalledOnce();
    await panel.rerender(
      <View user={otherUser} generation={2} projects={list} request={second} />,
    );
    expect(second).toHaveBeenCalledOnce();
    await act(async () => old.resolve([member()]));
    expect(panel.host.textContent).not.toContain("First Account");
    await act(async () => next.resolve([member(otherUser, "Second Account")]));
    expect(panel.host.textContent).toContain("Second Account");
    await panel.rerender(
      <View user={otherUser} generation={2} projects={[]} request={second} />,
    );
    expect(panel.host.textContent).toBe("[]");
  } finally {
    await panel.unmount();
  }
});

test("611 roster loader bounds parallel reads to four and aborts pending requests when Home closes", async () => {
  const pending = deferred<unknown>();
  const signals: (AbortSignal | null | undefined)[] = [];
  const request = vi.fn((_path: string, init?: RequestInit) => {
    signals.push(init?.signal);
    return pending.promise;
  });
  const projects = Array.from({ length: 25 }, (_, i) => ({
    ...project,
    id: String(i),
  }));
  function View() {
    useHomeRosters(projects, userId, 1, request);
    return null;
  }
  const panel = await renderPanel(<View />);
  expect(request).toHaveBeenCalledTimes(4);
  await panel.unmount();
  expect(signals.every((signal) => signal?.aborted)).toBe(true);
  pending.resolve([]);
  expect(request).toHaveBeenCalledTimes(4);
});

test("973 Administrator roster requires the real membership state and never invents self", () => {
  expect(
    projectHomeRoster([member(otherUser)], projectId, userId, "owner", {
      membershipRole: null,
    }),
  ).toMatchObject({
    status: "ready",
    members: [{ userId: otherUser, role: "viewer" }],
  });
  expect(
    projectHomeRoster([member()], projectId, userId, "owner", {
      membershipRole: null,
    }),
  ).toEqual({ status: "unavailable" });
  expect(
    projectHomeRoster([member()], projectId, userId, "owner", {
      membershipRole: "viewer",
    }),
  ).toMatchObject({ status: "ready" });
  expect(
    projectHomeRoster([member()], projectId, userId, "owner", {
      membershipRole: "owner",
    }),
  ).toEqual({ status: "unavailable" });
});
