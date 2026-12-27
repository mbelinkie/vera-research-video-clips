import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import { ProjectNameCard } from "./project-name-card.tsx";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const selfUserId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const onChanged = vi.fn();
const card = (
  role: ProjectRole | undefined,
  projectName = "Before",
  projectVersion: number | undefined = 3,
) => (
  <ProjectNameCard
    source={{
      projectId,
      projectName,
      projectVersion,
      selfUserId,
      openToJoin: false,
      onChanged,
      auth: { authorization: "Bearer synthetic" },
    }}
    role={role}
  />
);
const summary = (name: string, version: number) =>
  Response.json({
    id: projectId,
    name,
    description: "",
    kind: "shared",
    visibility: "invitation_only",
    version,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    currentUserRole: "owner",
    memberCount: 2,
  });
const refusal = (status: number, code: string, message = "No.") =>
  Response.json({ error: { code, message, retryable: false } }, { status });

let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  onChanged.mockClear();
  vi.unstubAllGlobals();
});
const open = async (
  element: Parameters<typeof renderPanel>[0],
  ...answers: (Response | Promise<Response>)[]
) => {
  const fetch = vi.fn();
  for (const answer of answers)
    fetch.mockImplementationOnce(() => Promise.resolve(answer));
  vi.stubGlobal("fetch", fetch);
  panel = await renderPanel(element);
  return fetch;
};
const name = () => panel!.find<HTMLInputElement>('[aria-label="Project name"]');
const type = async (value: string) =>
  act(async () => panel!.type(name(), value));
const press = async (label: string) =>
  act(async () => panel!.click(panel!.button(label)));
const enter = async () =>
  act(async () => {
    const event = new window.Event("keydown", { bubbles: true });
    Object.defineProperty(event, "key", { value: "Enter" });
    name().dispatchEvent(event);
  });
const text = () => panel!.host.textContent ?? "";
const body = (fetch: ReturnType<typeof vi.fn>, call: number) =>
  JSON.parse(String((fetch.mock.calls[call]![1] as RequestInit).body)) as {
    name: string;
    expectedVersion: number;
    idempotencyKey: string;
  };

describe("the project's name in Project settings (#286)", () => {
  it.each(["owner", "administrator"] as const)(
    "lets a stored %s rename, trimmed, and refreshes the project list",
    async (role) => {
      const fetch = await open(card(role), summary("After", 4));
      expect(text()).not.toContain("Save name");
      await type("  After  ");
      await press("Save name");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]![0]).toBe(
        `/cloud-api/api/projects/${projectId}`,
      );
      expect((fetch.mock.calls[0]![1] as RequestInit).method).toBe("PATCH");
      expect(body(fetch, 0)).toMatchObject({
        name: "After",
        expectedVersion: 3,
      });
      expect(text()).toContain("Saved · “After”");
      expect(name().value).toBe("After");
      expect(onChanged).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["editor", "researcher", "viewer", undefined] as const)(
    "is read only for %s",
    async (role) => {
      const fetch = await open(card(role));
      expect(name().disabled).toBe(true);
      expect(name().value).toBe("Before");
      expect(panel!.host.querySelectorAll("button")).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("sends nothing for an empty or unchanged name, and Cancel puts it back", async () => {
    const fetch = await open(card("owner"));
    await type("   ");
    await press("Save name");
    expect(text()).toContain("Enter a name for the project.");
    await press("Cancel");
    expect(name().value).toBe("Before");
    expect(text()).not.toContain("Enter a name");
    await type("Before ");
    expect(text()).not.toContain("Save name");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks before changing a name that changed meanwhile, then sends a new request", async () => {
    const fetch = await open(
      card("owner"),
      refusal(409, "conflict"),
      summary("Mine", 6),
    );
    await type("Mine");
    await press("Save name");
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The list was read again: someone else renamed it.
    await panel!.rerender(card("owner", "Theirs", 5));
    expect(text()).toContain("Current: “Theirs”. Your change: “Mine”.");
    expect(text()).not.toContain("Saved");
    expect(fetch).toHaveBeenCalledTimes(1);
    await press("Apply again");
    expect(body(fetch, 1)).toMatchObject({ name: "Mine", expectedVersion: 5 });
    expect(body(fetch, 1).idempotencyKey).not.toBe(
      body(fetch, 0).idempotencyKey,
    );
    expect(text()).toContain("Saved · “Mine”");
  });

  it("#1034 saves against the version typing started from despite a list refresh", async () => {
    const fetch = await open(card("owner"));
    let stored = { name: "Before", version: 3 };
    fetch.mockImplementation(async () => {
      const request = body(fetch, fetch.mock.calls.length - 1);
      if (request.expectedVersion !== stored.version)
        return refusal(409, "conflict", "The project version is stale.");
      stored = { name: request.name, version: stored.version + 1 };
      return summary(stored.name, stored.version);
    });
    await type("Mine");
    stored = { name: "Theirs", version: 5 };
    await panel!.rerender(card("owner", stored.name, stored.version));
    expect(name().value).toBe("Mine");
    await type("Mine again");
    expect(fetch).not.toHaveBeenCalled();
    await press("Save name");
    expect(body(fetch, 0)).toMatchObject({
      name: "Mine again",
      expectedVersion: 3,
    });
    expect(stored).toEqual({ name: "Theirs", version: 5 });
    expect(text()).toContain("The project changed meanwhile");
    expect(text()).toContain("Current: “Theirs”. Your change: “Mine again”.");
    expect(text()).not.toContain("Saved");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    await press("Apply again");
    expect(body(fetch, 1)).toMatchObject({
      name: "Mine again",
      expectedVersion: 5,
    });
    expect(body(fetch, 1).idempotencyKey).not.toBe(
      body(fetch, 0).idempotencyKey,
    );
    expect(stored).toEqual({ name: "Mine again", version: 6 });
    expect(text()).toContain("Saved · “Mine again”");
  });

  it("#1034 starts a fresh draft from the current version after Cancel", async () => {
    const fetch = await open(card("owner"), summary("Next", 6));
    await type("Discard me");
    await panel!.rerender(card("owner", "Theirs", 5));
    await press("Cancel");
    expect(name().value).toBe("Theirs");
    await type("Next");
    await press("Save name");
    expect(body(fetch, 0)).toMatchObject({ name: "Next", expectedVersion: 5 });
    expect(text()).toContain("Saved · “Next”");
  });

  it("#1034 returning to the current name ends the draft before a later refresh", async () => {
    const fetch = await open(card("owner"), summary("Next", 6));
    await type("Discard me");
    await type("Before");
    expect(text()).not.toContain("Save name");
    await panel!.rerender(card("owner", "Theirs", 5));
    expect(name().value).toBe("Theirs");
    await type("Next");
    await press("Save name");
    expect(body(fetch, 0)).toMatchObject({ name: "Next", expectedVersion: 5 });
  });

  it("#1034 Enter preserves the starting version and cannot silently apply a conflict", async () => {
    const fetch = await open(card("owner"), refusal(409, "conflict"));
    await type("Mine");
    await panel!.rerender(card("owner", "Theirs", 5));
    await enter();
    expect(body(fetch, 0)).toMatchObject({ name: "Mine", expectedVersion: 3 });
    expect(text()).toContain("The project changed meanwhile");
    await enter();
    expect(fetch).toHaveBeenCalledTimes(1);
    await press("Keep current");
    expect(name().value).toBe("Theirs");
  });

  it("#1034 cannot apply a conflict after the Producer role is lost", async () => {
    const fetch = await open(card("owner"), refusal(409, "conflict"));
    await type("Mine");
    await press("Save name");
    await panel!.rerender(card("viewer", "Theirs", 5));
    expect(name().disabled).toBe(true);
    await press("Apply again");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(text()).toContain("The project changed meanwhile");
    await press("Keep current");
    expect(name().value).toBe("Theirs");
  });

  it("#1034 uses the refreshed version when typing starts after a refresh", async () => {
    const fetch = await open(card("owner"), summary("Next", 6));
    await panel!.rerender(card("owner", "Theirs", 5));
    await type("Next");
    await press("Save name");
    expect(body(fetch, 0)).toMatchObject({ name: "Next", expectedVersion: 5 });
  });

  it("#1034 requires another explicit Apply again after a repeat conflict", async () => {
    const fetch = await open(
      card("owner"),
      refusal(409, "conflict"),
      refusal(409, "conflict"),
      summary("Mine", 7),
    );
    await type("Mine");
    await panel!.rerender(card("owner", "Theirs", 5));
    await press("Save name");
    expect(body(fetch, 0).expectedVersion).toBe(3);
    await press("Apply again");
    expect(body(fetch, 1).expectedVersion).toBe(5);
    await panel!.rerender(card("owner", "Latest", 6));
    expect(text()).toContain("Current: “Latest”. Your change: “Mine”.");
    expect(text()).not.toContain("Saved");
    expect(fetch).toHaveBeenCalledTimes(2);
    await press("Apply again");
    expect(body(fetch, 2).expectedVersion).toBe(6);
    expect(
      new Set([0, 1, 2].map((call) => body(fetch, call).idempotencyKey)).size,
    ).toBe(3);
    expect(text()).toContain("Saved · “Mine”");
  });

  it("#1034 retries an uncertain request verbatim across refresh, then Keep current discards it", async () => {
    const fetch = await open(
      card("owner"),
      new Response("{}", { status: 502 }),
      refusal(409, "conflict"),
      summary("Next", 6),
    );
    await type("Mine");
    await press("Save name");
    await panel!.rerender(card("owner", "Theirs", 5));
    await press("Try again");
    expect(body(fetch, 1)).toEqual(body(fetch, 0));
    expect(text()).toContain("Current: “Theirs”. Your change: “Mine”.");
    await press("Keep current");
    expect(name().value).toBe("Theirs");
    expect(text()).not.toContain("The project changed meanwhile");
    expect(fetch).toHaveBeenCalledTimes(2);
    await type("Next");
    await press("Save name");
    expect(body(fetch, 2)).toMatchObject({ name: "Next", expectedVersion: 5 });
  });

  it("never says an unclear answer was saved, and asks again with the same request", async () => {
    const fetch = await open(
      card("owner"),
      new Response("{}", { status: 502 }),
      summary("After", 4),
    );
    await type("After");
    await press("Save name");
    expect(text()).toContain("VERA didn’t confirm the new name.");
    expect(text()).not.toContain("Saved");
    expect(onChanged).not.toHaveBeenCalled();
    await press("Try again");
    expect(body(fetch, 1)).toEqual(body(fetch, 0));
    expect(text()).toContain("Saved · “After”");
  });

  it("says why the server refused, and keeps what was typed", async () => {
    await open(card("owner"), refusal(403, "forbidden", "Producers only."));
    await type("After");
    await press("Save name");
    expect(text()).toContain("The name wasn’t changed. Producers only.");
    expect(name().value).toBe("After");
    expect(text()).not.toContain("Saved");
  });

  it("renames again from the newest version, before the list has been read", async () => {
    const fetch = await open(
      card("owner"),
      summary("One", 4),
      summary("Two", 5),
    );
    await type("One");
    await press("Save name");
    await type("Two");
    await press("Save name");
    expect(body(fetch, 1)).toMatchObject({ name: "Two", expectedVersion: 4 });
    expect(text()).toContain("Saved · “Two”");
  });

  it("finishes a save when the panel closes, and still refreshes the list", async () => {
    const late = deferredResponse();
    const fetch = await open(card("owner"), late.promise);
    await type("After");
    await press("Save name");
    await panel!.rerender(null);
    const { signal } = fetch.mock.calls[0]![1] as RequestInit;
    expect(signal?.aborted ?? false).toBe(false);
    await act(async () => late.resolve(summary("After", 4)));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("sends once however often it is asked while saving", async () => {
    const late = deferredResponse();
    const fetch = await open(card("owner"), late.promise);
    await type("After");
    await press("Save name");
    expect(text()).toContain("Saving…");
    expect(text()).not.toContain("Save name");
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => late.resolve(summary("After", 4)));
    expect(text()).toContain("Saved · “After”");
  });
});
