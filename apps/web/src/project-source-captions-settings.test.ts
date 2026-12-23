import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import {
  canEditSourceCaptions,
  createSourceCaptionsCommand,
  readSourceCaptions,
  saveSourceCaptions,
  type SourceCaptionsScope,
} from "./project-source-captions-settings.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const initial = { preferred: true, version: 1 };
const changed = { preferred: false, version: 2 };
const path = `/api/projects/${projectId}/settings/source-captions`;

function setup(role: ProjectRole = "owner") {
  const controller = new AbortController();
  let current = true;
  const bridge = vi.fn();
  vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
  const scope: SourceCaptionsScope = {
    projectId,
    auth: { authorization: "Bearer synthetic", csrfToken: "synthetic" },
    signal: controller.signal,
    currentRole: () => role,
    isCurrent: () => current,
  };
  const reply = (body: unknown, status = 200) =>
    bridge.mockResolvedValueOnce({ status, body: JSON.stringify(body) });
  return {
    scope,
    bridge,
    reply,
    close: () => {
      current = false;
    },
    controller,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("r7 source captions integration", () => {
  it("reads, writes the exact versioned command, verifies persisted state and reopens", async () => {
    const { scope, bridge, reply } = setup();
    reply(initial);
    reply(changed);
    reply(changed);
    reply(changed);
    const current = await readSourceCaptions(scope);
    const command = createSourceCaptionsCommand(
      scope,
      current,
      false,
      "save-1",
    );
    await expect(saveSourceCaptions(scope, command)).resolves.toEqual({
      kind: "saved",
      current: changed,
    });
    await expect(readSourceCaptions(scope)).resolves.toEqual(changed);
    expect(bridge.mock.calls).toEqual([
      [{ target: "cloud", method: "GET", path }],
      [
        {
          target: "cloud",
          method: "PATCH",
          path,
          body: JSON.stringify({
            preferred: false,
            expectedVersion: 1,
            idempotencyKey: "save-1",
          }),
          contentType: "application/json",
        },
      ],
      [{ target: "cloud", method: "GET", path }],
      [{ target: "cloud", method: "GET", path }],
    ]);
  });

  it.each(["editor", "researcher", "viewer"] as const)(
    "lets %s read but refuses writes before transport",
    async (role) => {
      const { scope, bridge, reply } = setup(role);
      reply(initial);
      await expect(readSourceCaptions(scope)).resolves.toEqual(initial);
      expect(canEditSourceCaptions(role)).toBe(false);
      expect(() =>
        createSourceCaptionsCommand(scope, initial, false, "x"),
      ).toThrow("Only Producers");
      await expect(
        saveSourceCaptions(scope, {
          projectId,
          request: {
            preferred: false,
            expectedVersion: 1,
            idempotencyKey: "x",
          },
        }),
      ).rejects.toThrow("Only Producers");
      expect(bridge).toHaveBeenCalledTimes(1);
    },
  );

  it("rechecks producer role and project before sending a retained command", async () => {
    const { scope, bridge } = setup("administrator");
    const command = createSourceCaptionsCommand(scope, initial, false, "x");
    await expect(
      saveSourceCaptions({ ...scope, currentRole: () => "editor" }, command),
    ).rejects.toThrow("Only Producers");
    await expect(
      saveSourceCaptions({ ...scope, projectId: "other" }, command),
    ).rejects.toThrow("another project");
    expect(bridge).not.toHaveBeenCalled();
  });

  it("returns the fresh conflict without silently applying again", async () => {
    const { scope, bridge, reply } = setup();
    reply(
      {
        error: {
          code: "stale_change",
          message: "Reload",
          retryable: false,
          current: changed,
        },
      },
      409,
    );
    reply(changed);
    const command = createSourceCaptionsCommand(scope, initial, false, "old");
    await expect(saveSourceCaptions(scope, command)).resolves.toEqual({
      kind: "conflict",
      current: changed,
    });
    expect(bridge).toHaveBeenCalledTimes(2);
    expect(
      createSourceCaptionsCommand(scope, changed, true, "explicit-new").request,
    ).toEqual({
      preferred: true,
      expectedVersion: 2,
      idempotencyKey: "explicit-new",
    });
  });

  it("refuses a conflict refresh that does not prove a newer version", async () => {
    const { scope, bridge, reply } = setup();
    reply(
      {
        error: {
          code: "stale_change",
          message: "Reload",
          retryable: false,
        },
      },
      409,
    );
    reply(initial);
    const command = createSourceCaptionsCommand(scope, initial, false, "old");
    await expect(saveSourceCaptions(scope, command)).rejects.toThrow(
      "newer captions preference",
    );
    expect(bridge).toHaveBeenCalledTimes(2);
  });

  it("does not mistake a replay of an older receipt for the current value", async () => {
    const { scope, reply } = setup();
    reply(changed);
    reply({ preferred: true, version: 3 });
    const command = createSourceCaptionsCommand(scope, initial, false, "x");
    await expect(saveSourceCaptions(scope, command)).resolves.toEqual({
      kind: "conflict",
      current: { preferred: true, version: 3 },
    });
  });

  it.each([
    { preferred: true, version: 2 },
    { preferred: false, version: 7 },
  ])("refuses an incorrect receipt %j", async (receipt) => {
    const { scope, bridge, reply } = setup();
    reply(receipt);
    await expect(
      saveSourceCaptions(
        scope,
        createSourceCaptionsCommand(scope, initial, false, "x"),
      ),
    ).rejects.toThrow("save receipt");
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it("does not claim saved if persistence cannot be confirmed", async () => {
    const { scope, reply } = setup();
    reply(changed);
    reply(initial);
    await expect(
      saveSourceCaptions(
        scope,
        createSourceCaptionsCommand(scope, initial, false, "x"),
      ),
    ).rejects.toThrow("persisted");
  });

  it("refuses a readback that disagrees with a receipt at the same version", async () => {
    const { scope, bridge, reply } = setup();
    reply(changed);
    reply({ preferred: true, version: changed.version });
    const command = createSourceCaptionsCommand(scope, initial, false, "x");
    await expect(saveSourceCaptions(scope, command)).rejects.toThrow(
      "persisted",
    );
    expect(bridge).toHaveBeenCalledTimes(2);
  });

  it("retries an uncertain save with the identical command only on explicit request", async () => {
    const { scope, bridge, reply } = setup();
    const command = createSourceCaptionsCommand(scope, initial, false, "same");
    bridge.mockRejectedValueOnce(new Error("Disconnected"));
    await expect(saveSourceCaptions(scope, command)).rejects.toThrow(
      "Disconnected",
    );
    expect(bridge).toHaveBeenCalledTimes(1);
    reply(changed);
    reply(changed);
    await expect(saveSourceCaptions(scope, command)).resolves.toEqual({
      kind: "saved",
      current: changed,
    });
    expect(bridge.mock.calls[1]).toEqual(bridge.mock.calls[0]);
  });

  it("discards a late response after a project switch and never reads back", async () => {
    const { scope, bridge, close } = setup();
    bridge.mockImplementationOnce(async () => {
      close();
      return { status: 200, body: JSON.stringify(changed) };
    });
    const command = createSourceCaptionsCommand(scope, initial, false, "x");
    await expect(saveSourceCaptions(scope, command)).rejects.toThrow(
      "Settings closed.",
    );
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it("refuses a malformed read instead of supplying design sample defaults", async () => {
    const { scope, reply } = setup();
    reply({ preferred: true });
    await expect(readSourceCaptions(scope)).rejects.toThrow();
  });
});
