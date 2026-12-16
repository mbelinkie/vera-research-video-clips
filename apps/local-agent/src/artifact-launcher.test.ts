import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlatformArtifactLauncher } from "./artifact-launcher.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
  spawn.mockReset();
  spawn.mockImplementation(() => {
    throw new Error("Unexpected spawn");
  });
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  spawn.mockReset();
});

function fakeChild() {
  const child = new EventEmitter();
  spawn.mockReturnValue(child);
  return child;
}

it("rejects a non-zero exit with the generic failure", async () => {
  const child = fakeChild();
  const pending = new PlatformArtifactLauncher().openMedia(
    "/synthetic/movie.mov",
  );
  const check = expect(pending).rejects.toMatchObject({
    message: "Artifact action failed.",
  });
  child.emit("exit", 1, null);
  await check;
});

const cases = [
  ["darwin", "revealPackage", "open", ["-R"]],
  ["darwin", "openMedia", "open", []],
  ["win32", "revealPackage", "explorer.exe", ["/select,"]],
  ["win32", "openMedia", "explorer.exe", []],
  ["linux", "revealPackage", "xdg-open", []],
  ["linux", "openMedia", "xdg-open", []],
] as const;

it.each(cases)(
  "dispatches %s %s without a shell and waits for successful exit",
  async (os, method, command, prefix) => {
    const child = fakeChild();
    Object.defineProperty(process, "platform", {
      ...originalPlatform,
      value: os,
    });
    const path =
      os === "win32"
        ? "C:\\Synthetic Folder\\a & b.mov"
        : "/synthetic folder/a & b; $.mov";
    const pending = new PlatformArtifactLauncher()[method](path);
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    try {
      // Drain the microtask queue, including the async method's promise adoption.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        command,
        [...prefix, path],
        {
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        },
      );
    } finally {
      child.emit("exit", 0, null);
    }
    await expect(pending).resolves.toBeUndefined();
    expect(settled).toBe(true);
  },
);

it("rejects an emitted spawn error without leaking details", async () => {
  const child = fakeChild();
  const pending = new PlatformArtifactLauncher().revealPackage(
    "/synthetic/package",
  );
  const check = expect(pending).rejects.toMatchObject({
    message: "Artifact action failed.",
  });
  child.emit("error", new Error("synthetic ENOENT detail"));
  await check;
});

it("rejects signal termination with the generic failure", async () => {
  const child = fakeChild();
  const pending = new PlatformArtifactLauncher().openMedia("/synthetic/movie");
  const check = expect(pending).rejects.toMatchObject({
    message: "Artifact action failed.",
  });
  child.emit("exit", null, "SIGTERM");
  await check;
});

it("rejects a synchronous spawn exception without leaking details", async () => {
  spawn.mockImplementationOnce(() => {
    throw new Error("synthetic invalid spawn argument detail");
  });
  await expect(
    new PlatformArtifactLauncher().openMedia("/synthetic/movie"),
  ).rejects.toMatchObject({ message: "Artifact action failed." });
});
