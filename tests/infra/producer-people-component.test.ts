import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { expect, it } from "vitest";

// Exercise the actual lightweight People component without starting a browser,
// live provider, or background polling. The DOM double records only the
// operations used by this component.
class Element {
  attrs = new Map<string, string>();
  children: Element[] = [];
  listeners = new Map<
    string,
    (event: { target: { checked: boolean } }) => unknown
  >();
  constructor(readonly tag: string) {}
  setAttribute(key: string, value: string) {
    this.attrs.set(key, value);
  }
  addEventListener(
    key: string,
    listener: (event: { target: { checked: boolean } }) => unknown,
  ) {
    this.listeners.set(key, listener);
  }
  append(...children: Element[]) {
    this.children.push(...children);
  }
  all(): Element[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}
it("renders account-wide permission, protects the Owner, and confirms exact roster and invite changes", async () => {
  const requests: unknown[] = [],
    confirmations: unknown[] = [];
  const complete = { access: true, account: true, membership: true };
  const guest = {
    email: "guest@example.test",
    subject: "fixture-guest",
    layers: {
      access: "present",
      account: "present",
      membership: "present",
    },
    membershipRole: "viewer",
    accountStatus: "enabled",
    canStartProjects: false,
    permissionRevision: "revision-1",
  };
  const fixture = {
    projectId: "fixture-project",
    deployment: "fixture-deployment",
    checkedAt: "2026-12-25T00:00:00Z",
    projects: [{ id: "fixture-project", name: "Example" }],
    roster: {
      complete,
      rows: [
        guest,
        {
          ...guest,
          email: "owner@example.test",
          subject: "fixture-owner",
          membershipRole: "owner",
          canStartProjects: true,
          permissionRevision: undefined,
          protected: true,
        },
        {
          ...guest,
          email: "unknown@example.test",
          canStartProjects: undefined,
          permissionRevision: undefined,
        },
      ],
    },
  };
  const context = createContext({
    fixture,
    requests,
    confirmations,
    Node: Element,
    document: {
      querySelector: () => ({ content: "synthetic-test-token" }),
      getElementById: () => new Element("div"),
      createElement: (tag: string) => new Element(tag),
      createTextNode: () => new Element("#text"),
    },
    window: { addEventListener() {} },
    fetch: () => new Promise(() => {}),
  });
  runInContext(
    readFileSync(
      new URL("../../scripts/producer-controls/public/app.js", import.meta.url),
      "utf8",
    ),
    context,
  );
  runInContext(
    `
    peopleView = fixture;
    peopleProject = fixture.projectId;
    peopleEmail = "new@example.test";
    ask = async input => { confirmations.push(input); return true; };
    peopleRequest = async input => { requests.push(input); };
  `,
    context,
  );
  const root = runInContext("renderPeople()", context) as Element;
  const checkboxes = root
    .all()
    .filter((e) => e.attrs.get("type") === "checkbox");
  expect(checkboxes).toHaveLength(3);
  const invite = checkboxes.find(
    (e) => e.attrs.get("id") === "people-start-projects",
  )!;
  const guestControl = checkboxes.find((e) =>
    e.attrs.get("aria-label")?.includes("guest@example.test"),
  )!;
  const owner = checkboxes.find((e) =>
    e.attrs.get("aria-label")?.includes("owner@example.test"),
  )!;
  expect(invite.attrs.has("checked")).toBe(false);
  expect(guestControl.attrs.has("checked")).toBe(false);
  expect(guestControl.attrs.has("disabled")).toBe(false);
  expect(owner.attrs.has("checked")).toBe(true);
  expect(owner.attrs.has("disabled")).toBe(true);
  guestControl.listeners.get("change")!({ target: { checked: true } });
  await Promise.resolve();
  expect(requests[0]).toEqual({
    action: "permission",
    deployment: fixture.deployment,
    projectId: fixture.projectId,
    email: guest.email,
    subject: guest.subject,
    revision: guest.permissionRevision,
    canStartProjects: true,
    confirmed: true,
  });
  expect(confirmations[0]).toMatchObject({
    text: expect.stringContaining("applies to the account"),
  });
  invite.listeners.get("change")!({ target: { checked: true } });
  await runInContext('peopleChange("invite")', context);
  expect(requests[1]).toMatchObject({
    action: "invite",
    email: "new@example.test",
    canStartProjects: true,
  });
  expect(confirmations[1]).toMatchObject({
    text: expect.stringContaining("account-wide permission"),
  });

  // Removing somebody names every project first (#944).
  runInContext(
    `fixture.roster.rows[0].removal =
      { revision: "list-1", takeOver: [{ name: "Bridges", private: false }, { name: "Tides", private: true }], leave: [{ name: "Example", private: false }] };
     peopleEmail = "guest@example.test";`,
    context,
  );
  await runInContext('peopleChange("remove")', context);
  expect(requests[2]).toMatchObject({
    action: "remove",
    email: "guest@example.test",
    removalRevision: "list-1",
  });
  const said = (index: number) =>
    (confirmations[index] as { text: string }).text;
  expect(said(2)).toContain(
    "You become the owner of 2 projects: “Bridges”, “Tides” (private). They leave 1 project: “Example”.",
  );
  await runInContext(
    `peopleChange("retry", { goal: "remove", target: {
      email: "guest@example.test", role: "viewer", operationId: "op" } })`,
    context,
  );
  expect(requests[3]).toMatchObject({
    action: "retry",
    operationId: "op",
    removalRevision: "list-1",
  });
  expect(said(3)).toContain("“Tides”");
  // #1114: a retry after the projects changed hands.
  runInContext(
    `fixture.roster.rows[0].removal =
      { revision: "list-2", takeOver: [], takenOver: [{ name: "Bridges", private: false }, { name: "Tides", private: true }], leave: [] };`,
    context,
  );
  await runInContext(
    `peopleChange("retry", { goal: "remove", target: {
      email: "guest@example.test", role: "viewer", operationId: "op" } })`,
    context,
  );
  expect(said(4)).toContain(
    "You have already taken over 2 projects: “Bridges”, “Tides” (private). They are in no other projects.",
  );
  expect(said(4)).not.toContain("They leave");
  expect(said(4)).not.toContain("They own no projects");
  runInContext("delete fixture.roster.rows[0].removal", context);
  await runInContext('peopleChange("remove")', context);
  expect(said(5)).toContain("refresh first");
  expect(requests[5]).not.toHaveProperty("removalRevision");

  // #1114: refreshing can't help while an invitation is waiting.
  runInContext("fixture.roster.rows[0].pendingInvitation = true", context);
  await runInContext('peopleChange("remove")', context);
  expect(said(6)).toContain(
    "They have a pending invitation to a project, so nothing is removed. That project’s Producer needs to withdraw it first.",
  );
  expect(said(6)).not.toContain("refresh");
  expect(said(6)).not.toContain("This removes them");
  expect(requests[6]).not.toHaveProperty("removalRevision");
  runInContext("delete fixture.roster.rows[0].pendingInvitation", context);
});
