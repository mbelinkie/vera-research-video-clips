import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import { ProjectDescriptionCard } from "./project-description-card.tsx";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const onChanged = vi.fn();
const source: ProjectSettingsSource = {
  projectId,
  projectName: "Synthetic project",
  projectDescription: "Before",
  projectVersion: 3,
  selfUserId: "019fbb95-cd76-7920-93fa-e23ba755ee42",
  openToJoin: false,
  onChanged,
  auth: { authorization: "Bearer synthetic" },
};

const card = (
  role: ProjectRole | undefined,
  props: ProjectSettingsSource = source,
) => (
  <ProjectDescriptionCard key={props.projectId} source={props} role={role} />
);

function summary(description: string, version: number) {
  return Response.json({
    id: projectId,
    name: source.projectName,
    description,
    version,
    kind: "shared",
    visibility: "invitation_only",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    currentUserRole: "owner",
    memberCount: 2,
  });
}

function refusal(status: number, code: string) {
  return Response.json(
    { error: { code, message: "The project changed.", retryable: false } },
    { status },
  );
}

let panel: Awaited<ReturnType<typeof renderPanel>>;
afterEach(async () => {
  await panel?.unmount();
  onChanged.mockClear();
  vi.unstubAllGlobals();
});
async function open(
  element: Parameters<typeof renderPanel>[0],
  ...answers: (Response | Promise<Response>)[]
) {
  const fetch = vi.fn();
  for (const answer of answers) fetch.mockResolvedValueOnce(answer);
  vi.stubGlobal("fetch", fetch);
  panel = await renderPanel(element);
  return fetch;
}

const description = () => panel.find<HTMLTextAreaElement>("textarea");
const type = (value: string) =>
  act(async () => panel.type(description(), value));
const press = (label: string) =>
  act(async () => panel.click(panel.button(label)));
const text = () => panel.host.textContent ?? "";
const body = (fetch: ReturnType<typeof vi.fn>, call: number) =>
  JSON.parse(String((fetch.mock.calls[call]![1] as RequestInit).body));

it.each(["owner", "administrator"] as const)(
  "lets a stored %s save and shows the saved value on reopen",
  async (role) => {
    const late = deferredResponse();
    const fetch = await open(card(role), late.promise);
    expect(description().value).toBe("Before");
    await type("  Updated outline\nSecond line  ");
    await press("Save description");
    expect(text()).toContain("Saving…");
    expect(
      description().hasAttribute("readOnly"),
      description().outerHTML,
    ).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      `/cloud-api/api/projects/${projectId}/description`,
      expect.objectContaining({ method: "PATCH" }),
    );
    expect(body(fetch, 0)).toMatchObject({
      description: "Updated outline\nSecond line",
      expectedVersion: 3,
      idempotencyKey: expect.any(String),
    });
    await act(async () =>
      late.resolve(summary("Updated outline\nSecond line", 4)),
    );
    expect(text()).toContain("Saved");
    expect(description().value).toBe("Updated outline\nSecond line");
    expect(onChanged).toHaveBeenCalledOnce();

    await panel.rerender(null);
    await panel.rerender(
      card(role, {
        ...source,
        projectDescription: "Updated outline\nSecond line",
        projectVersion: 4,
      }),
    );
    expect(description().value).toBe("Updated outline\nSecond line");
    expect(text()).not.toContain("Saved");
  },
);

it.each(["editor", "researcher", "viewer", undefined] as const)(
  "shows the saved description read-only for %s",
  async (role) => {
    const fetch = await open(card(role));
    expect(
      description().hasAttribute("readOnly"),
      description().outerHTML,
    ).toBe(true);
    expect(description().value).toBe("Before");
    expect(panel.host.querySelectorAll("button")).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("shows a refused save and keeps the draft if the server rejects the role", async () => {
  const fetch = await open(card("owner"), refusal(403, "forbidden"));
  await type("My outline");
  await press("Save description");
  expect(text()).toContain("The description wasn’t changed.");
  expect(description().value).toBe("My outline");
  expect(description().hasAttribute("readOnly"), description().outerHTML).toBe(
    true,
  );
  expect(text()).not.toContain("Saved");
  expect(fetch).toHaveBeenCalledOnce();
  expect(onChanged).not.toHaveBeenCalled();
});

it("pins the draft's version and waits for a fresh summary before allowing a reapply", async () => {
  const fetch = await open(
    card("owner"),
    refusal(409, "conflict"),
    summary("Mine", 6),
  );
  await type("Mine");
  await press("Save description");
  expect(text()).toContain("The project changed meanwhile");
  expect(text()).not.toContain("Apply again");
  expect(onChanged).toHaveBeenCalledOnce();

  await panel.rerender(
    card("owner", {
      ...source,
      projectDescription: "Theirs",
      projectVersion: 5,
    }),
  );
  expect(text()).toContain("Current description: Theirs.");
  expect(description().value).toBe("Mine");
  expect(fetch).toHaveBeenCalledOnce();
  await press("Apply again");
  expect(body(fetch, 1)).toMatchObject({
    description: "Mine",
    expectedVersion: 5,
  });
  expect(body(fetch, 1).idempotencyKey).not.toBe(body(fetch, 0).idempotencyKey);
  expect(text()).toContain("Saved");
});

it("uses the draft's original version if the list updates during editing, and can keep current", async () => {
  const fetch = await open(card("owner"), refusal(409, "conflict"));
  await type("Mine");
  await panel.rerender(
    card("owner", {
      ...source,
      projectDescription: "Theirs",
      projectVersion: 4,
    }),
  );
  await press("Save description");
  expect(body(fetch, 0).expectedVersion).toBe(3);
  await press("Keep current");
  expect(description().value).toBe("Theirs");
  expect(fetch).toHaveBeenCalledOnce();
});

it("refuses a description beyond the contract limit without sending it", async () => {
  const fetch = await open(card("owner"), summary("", 4));
  const tooLong = "x".repeat(2001);
  await type(tooLong);
  await press("Save description");
  expect(text()).toContain("Use 2,000 characters or fewer.");
  expect(description().value).toBe(tooLong);
  expect(fetch).not.toHaveBeenCalled();
  await type("  ");
  await press("Save description");
  expect(body(fetch, 0).description).toBe("");
  expect(description().value).toBe("");
});

it("retries an unconfirmed save with the exact same request", async () => {
  const fetch = await open(
    card("owner"),
    new Response(null, { status: 502 }),
    summary("Mine", 4),
  );
  await type("Mine");
  await press("Save description");
  expect(text()).toContain("VERA didn’t confirm the new description.");
  expect(text()).not.toContain("Saved");
  await press("Try again");
  expect(body(fetch, 1)).toEqual(body(fetch, 0));
  expect(text()).toContain("Saved");
});

it("ignores a save response after switching projects", async () => {
  const late = deferredResponse();
  let activeId = projectId;
  const fetch = await open(
    card("owner", { ...source, isCurrent: () => activeId === projectId }),
    late.promise,
  );
  await type("Mine");
  await press("Save description");
  activeId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
  await panel.rerender(
    card("owner", {
      ...source,
      projectId: activeId,
      projectDescription: "Other project",
    }),
  );
  await act(async () => late.resolve(summary("Mine", 4)));
  expect(description().value).toBe("Other project");
  expect(text()).not.toMatch(/Saved|Saving|Mine/);
  expect(fetch).toHaveBeenCalledOnce();
  expect(onChanged).not.toHaveBeenCalled();
});
