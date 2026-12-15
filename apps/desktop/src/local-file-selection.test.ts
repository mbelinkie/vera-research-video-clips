import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  LocalFileSelections,
  type SelectionScope,
} from "./local-file-selection.ts";

const scope: SelectionScope = {
  senderId: 1,
  account: "account-a",
  session: "session-a",
  projectId: "project-a",
};
const current = () => {};
const selected = "/private/fixtures/example.wav";

function controller(now = Date.now) {
  return new LocalFileSelections(now, undefined, 1000, async () => "identity");
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function pick(selections: LocalFileSelections, path = selected) {
  const receipt = await selections.pick(scope, async () => path, current);
  if (!receipt) throw new Error("Expected selection");
  return receipt;
}

describe("staged native file selection", () => {
  it("returns only an opaque receipt, performs no write, and consumes only the matching explicit commit", async () => {
    const selections = controller();
    const add = vi.fn(async (path: string) => path);
    const receipt = await pick(selections);
    expect(receipt).toEqual({ token: expect.any(String), name: "example.wav" });
    expect(JSON.stringify(receipt)).not.toContain("/private");
    expect(add).not.toHaveBeenCalled();
    for (const denied of [
      { ...scope, senderId: 2 },
      { ...scope, account: "account-b" },
      { ...scope, session: "session-b" },
      { ...scope, projectId: "project-b" },
    ]) {
      selections.discard(denied, receipt.token);
      await expect(
        selections.commit(denied, receipt.token, add, current),
      ).rejects.toThrow("Choose the file again");
    }
    await expect(
      selections.commit(scope, "wrong-token", add, current),
    ).rejects.toThrow();
    expect(add).not.toHaveBeenCalled();
    await expect(
      selections.commit(scope, receipt.token, add, current),
    ).resolves.toBe(selected);
    expect(add).toHaveBeenCalledExactlyOnceWith(selected, expect.any(Function));
    await expect(
      selections.commit(scope, receipt.token, add, current),
    ).rejects.toThrow();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("refuses cross-scope commit without invoking the writer or losing the receipt", async () => {
    const selections = controller();
    const receipt = await pick(selections);
    const add = vi.fn(async () => "saved");
    for (const denied of [
      { ...scope, senderId: 2 },
      { ...scope, account: "account-b" },
      { ...scope, session: "session-b" },
      { ...scope, projectId: "project-b" },
    ]) {
      await expect(
        selections.commit(denied, receipt.token, add, current),
      ).rejects.toThrow("Choose the file again");
      selections.discard(denied, receipt.token);
      expect(add).not.toHaveBeenCalled();
    }
    await expect(
      selections.commit(scope, receipt.token, add, current),
    ).resolves.toBe("saved");
  });

  it("preserves the old receipt on cancelled replacement; invalidates it on successful replacement", async () => {
    const selections = controller();
    const add = vi.fn(async (path: string) => path);
    expect(await selections.pick(scope, async () => null, current)).toBeNull();
    const old = await pick(selections);
    expect(await selections.pick(scope, async () => null, current)).toBeNull();
    await expect(
      selections.commit(scope, old.token, add, current),
    ).resolves.toBe(selected);
    const replaced = await pick(selections);
    const replacement = await pick(
      selections,
      "/private/fixtures/replacement.mp4",
    );
    selections.discard(scope, replaced.token);
    await expect(
      selections.commit(scope, replaced.token, add, current),
    ).rejects.toThrow();
    await expect(
      selections.commit(scope, replacement.token, add, current),
    ).resolves.toBe("/private/fixtures/replacement.mp4");
    expect(add).toHaveBeenCalledTimes(2);
  });

  it("discards without writes and refuses expired receipts", async () => {
    let now = 0;
    const selections = controller(() => now);
    const add = vi.fn(async () => "saved");
    const discarded = await pick(selections);
    selections.discard(scope, discarded.token);
    await expect(
      selections.commit(scope, discarded.token, add, current),
    ).rejects.toThrow();
    const expired = await pick(selections);
    now = 1000;
    await expect(
      selections.commit(scope, expired.token, add, current),
    ).rejects.toThrow("expired");
    expect(add).not.toHaveBeenCalled();
  });

  it("rejects simultaneous commits, picks and relink; failure allows explicit retry only", async () => {
    const selections = controller();
    const receipt = await pick(selections);
    const started = deferred<void>();
    const fail = deferred<void>();
    const add = vi.fn(async () => {
      started.resolve();
      await fail.promise;
      throw new Error("try again");
    });
    const first = selections.commit(scope, receipt.token, add, current);
    await started.promise;
    await expect(
      selections.commit(scope, receipt.token, add, current),
    ).rejects.toThrow("in progress");
    await expect(pick(selections)).rejects.toThrow("in progress");
    await expect(
      selections.exclusive(scope.senderId, async () => null, current),
    ).rejects.toThrow("in progress");
    fail.resolve();
    await expect(first).rejects.toThrow("try again");
    expect(add).toHaveBeenCalledTimes(1);
    const retry = vi.fn(async () => "saved");
    await expect(
      selections.commit(scope, receipt.token, retry, current),
    ).resolves.toBe("saved");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("rejects a concurrent commit before invoking a second writer", async () => {
    const selections = controller();
    const receipt = await pick(selections);
    const started = deferred<void>();
    const finish = deferred<string>();
    const first = selections.commit(
      scope,
      receipt.token,
      async () => {
        started.resolve();
        return finish.promise;
      },
      current,
    );
    await started.promise;
    const second = vi.fn(async () => "unexpected");
    try {
      await expect(
        selections.commit(scope, receipt.token, second, current),
      ).rejects.toThrow("in progress");
      expect(second).not.toHaveBeenCalled();
    } finally {
      finish.resolve("saved");
      await first;
    }
  });

  it("invalidates a picker on navigation but holds its lock until it settles", async () => {
    const selections = controller();
    const native = deferred<string>();
    const first = selections.pick(scope, () => native.promise, current);
    selections.clearSender(scope.senderId);
    await expect(pick(selections)).rejects.toThrow("in progress");
    native.resolve(selected);
    await expect(first).rejects.toThrow("no longer current");
    expect(await pick(selections)).toMatchObject({ name: "example.wav" });
  });

  it("does not stage when the account changes or permission check fails", async () => {
    const selections = controller();
    let signedIn = true;
    const assertCurrent = () => {
      if (!signedIn) throw new Error("account changed");
    };
    const native = deferred<string>();
    const picking = selections.pick(scope, () => native.promise, assertCurrent);
    signedIn = false;
    native.resolve(selected);
    await expect(picking).rejects.toThrow("account changed");
    await expect(
      selections.pick(
        scope,
        async () => {
          throw new Error("denied");
        },
        current,
      ),
    ).rejects.toThrow("denied");
  });

  it("invalidates a pending commit before dispatch and retains the lock across sign-out", async () => {
    const selections = controller();
    const receipt = await pick(selections);
    const started = deferred<void>();
    const proceed = deferred<void>();
    const write = vi.fn();
    const committing = selections.commit(
      scope,
      receipt.token,
      async (_path, assertReady) => {
        started.resolve();
        await proceed.promise;
        await assertReady();
        write();
      },
      current,
    );
    await started.promise;
    selections.clearAll();
    await expect(pick(selections)).rejects.toThrow("in progress");
    proceed.resolve();
    await expect(committing).rejects.toThrow("no longer current");
    expect(write).not.toHaveBeenCalled();
    await expect(
      selections.commit(scope, receipt.token, write, current),
    ).rejects.toThrow();
    expect(await pick(selections)).toMatchObject({ name: "example.wav" });
  });

  it("does not restore a discarded receipt after an already dispatched write finishes", async () => {
    const selections = controller();
    const receipt = await pick(selections);
    const started = deferred<void>();
    const finished = deferred<string>();
    const add = vi.fn(async () => {
      started.resolve();
      return finished.promise;
    });
    const committing = selections.commit(scope, receipt.token, add, current);
    await started.promise;
    selections.discard(scope, receipt.token);
    finished.resolve("saved");
    await expect(committing).rejects.toThrow("no longer current");
    await expect(
      selections.commit(scope, receipt.token, add, current),
    ).rejects.toThrow();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("rejects a changed or missing original without exposing its path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vera-file-selection-"));
    try {
      const path = join(dir, "sample.wav");
      await writeFile(path, "fixture");
      const selections = new LocalFileSelections();
      const receipt = await pick(selections, path);
      const add = vi.fn(async () => "saved");
      await writeFile(path, "changed fixture");
      await expect(
        selections.commit(scope, receipt.token, add, current),
      ).rejects.toThrow("selected file changed");
      const missing = await pick(selections, path);
      await rm(path);
      await expect(
        selections.commit(scope, missing.token, add, current),
      ).rejects.toThrow(
        /^The selected file is unavailable\. Choose it again\.$/u,
      );
      expect(add).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
