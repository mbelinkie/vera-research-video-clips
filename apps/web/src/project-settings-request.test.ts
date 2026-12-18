import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isDuplicateMemberInvite,
  memberCommandRequest,
} from "./project-settings-command.ts";
import { requestProjectSettings } from "./project-settings-request.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const auth = { authorization: "Bearer synthetic", csrfToken: "synthetic" };

afterEach(() => vi.unstubAllGlobals());

describe("project settings request transport", () => {
  it("reads and writes the exact project through native IPC without renderer credentials", async () => {
    const bridge = vi.fn(async () => ({ status: 200, body: "[]" }));
    const fetch = vi.fn();
    vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await expect(
      requestProjectSettings(
        projectId,
        "/members",
        {},
        auth,
        signal,
        () => true,
      ),
    ).resolves.toEqual([]);
    const command = memberCommandRequest(
      { kind: "role", userId: "member-1", version: 4, role: "editor" },
      "key",
    );
    const body = JSON.stringify(command.body);
    await requestProjectSettings(
      projectId,
      command.path,
      { method: command.method, body },
      auth,
      signal,
      () => true,
    );
    expect(bridge.mock.calls).toEqual([
      [
        {
          target: "cloud",
          method: "GET",
          path: `/api/projects/${projectId}/members`,
        },
      ],
      [
        {
          target: "cloud",
          method: "PATCH",
          path: `/api/projects/${projectId}/members/member-1`,
          body,
          contentType: "application/json",
        },
      ],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the browser route, command body, and same-origin transport", async () => {
    vi.stubGlobal("window", {});
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await requestProjectSettings(
      projectId,
      "/governance",
      { method: "PATCH", body: "{}" },
      auth,
      signal,
      () => true,
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `/cloud-api/api/projects/${projectId}/governance`,
      expect.objectContaining({
        method: "PATCH",
        body: "{}",
        credentials: "same-origin",
        signal,
      }),
    );
  });

  it("refuses stale settings before dispatch and after a late response", async () => {
    let current = false;
    const bridge = vi.fn(async () => {
      current = false;
      return { status: 200, body: "[]" };
    });
    vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
    const signal = new AbortController().signal;
    const read = () =>
      requestProjectSettings(
        projectId,
        "/members",
        {},
        auth,
        signal,
        () => current,
      );
    await expect(read()).rejects.toThrow("Settings closed.");
    expect(bridge).not.toHaveBeenCalled();
    current = true;
    await expect(read()).rejects.toThrow("Settings closed.");
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it("preserves duplicate invite metadata through the native bridge", async () => {
    const bridge = vi.fn(async () => ({
      status: 409,
      body: JSON.stringify({
        error: {
          code: "conflict",
          message: "This user is already a project member.",
          retryable: false,
        },
      }),
    }));
    vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
    const command = {
      kind: "invite",
      email: "member@example.invalid",
      role: "editor",
    } as const;
    const request = memberCommandRequest(command, "key");
    const error = await requestProjectSettings(
      projectId,
      request.path,
      { method: request.method, body: JSON.stringify(request.body) },
      auth,
      new AbortController().signal,
      () => true,
    ).catch((error: unknown) => error);
    expect(isDuplicateMemberInvite(command, error)).toBe(true);
    expect(error).toMatchObject({ status: 409, code: "conflict" });
  });

  it("retains conflict status and does not dispatch an aborted request", async () => {
    const bridge = vi.fn(async () => ({
      status: 409,
      body: JSON.stringify({
        error: {
          code: "conflict",
          message: "Review the changed role.",
          retryable: false,
        },
      }),
    }));
    vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
    const controller = new AbortController();
    const read = () =>
      requestProjectSettings(
        projectId,
        "/members",
        {},
        auth,
        controller.signal,
        () => true,
      );
    await expect(read()).rejects.toMatchObject({
      status: 409,
      message: "Review the changed role.",
    });
    controller.abort();
    await expect(read()).rejects.toThrow("Settings closed.");
    expect(bridge).toHaveBeenCalledTimes(1);
  });
});
