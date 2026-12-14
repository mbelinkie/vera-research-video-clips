import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";

import type { LocalFileSelectionReceipt } from "@research-video/contracts";

export type SelectionScope = Readonly<{
  senderId: number;
  account: string;
  session: string;
  projectId: string;
}>;

type Pending = {
  scope: SelectionScope;
  token: string;
  path: string;
  fingerprint: string;
  expiresAt: number;
};
type Active = { invalidated: boolean };

function sameScope(a: SelectionScope, b: SelectionScope) {
  return (
    a.senderId === b.senderId &&
    a.account === b.account &&
    a.session === b.session &&
    a.projectId === b.projectId
  );
}

// Detect ordinary replacement/modification before passing the path to the
// existing agent. This is not a content identity; the agent still hashes and
// validates the opened original.
async function fingerprint(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true });
    if (info.isFile())
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(
        ":",
      );
  } catch {
    // OS exceptions can contain an absolute path. Never send them to IPC.
  }
  throw new Error("The selected file is unavailable. Choose it again.");
}

/** Main-only, single pending native selection per renderer. */
export class LocalFileSelections {
  private readonly pending = new Map<number, Pending>();
  private readonly active = new Map<number, Active>();

  constructor(
    private readonly now = Date.now,
    private readonly newToken = randomUUID,
    private readonly ttlMs = 10 * 60_000,
    private readonly inspect = fingerprint,
  ) {}

  private begin(senderId: number): Active {
    if (this.active.has(senderId))
      throw new Error("Another file action is in progress.");
    const operation = { invalidated: false };
    this.active.set(senderId, operation);
    return operation;
  }

  private assertActive(operation: Active, assertCurrent: () => void) {
    if (operation.invalidated)
      throw new Error(
        "The file selection is no longer current. Choose it again.",
      );
    assertCurrent();
  }

  async pick(
    scope: SelectionScope,
    choose: (assertReady: () => void) => Promise<string | null>,
    assertCurrent: () => void,
  ): Promise<LocalFileSelectionReceipt | null> {
    const operation = this.begin(scope.senderId);
    try {
      this.assertActive(operation, assertCurrent);
      const previous = this.pending.get(scope.senderId);
      if (
        previous &&
        (!sameScope(previous.scope, scope) || previous.expiresAt <= this.now())
      )
        this.pending.delete(scope.senderId);
      const path = await choose(() =>
        this.assertActive(operation, assertCurrent),
      );
      this.assertActive(operation, assertCurrent);
      if (!path) return null;
      const identity = await this.inspect(path);
      this.assertActive(operation, assertCurrent);
      const token = this.newToken();
      // Keep the selected path unmodified. Only the displayed name is sanitized.
      const name = basename(path)
        .replace(/[\\/\u0000-\u001f\u007f]/gu, "�")
        .slice(0, 1024);
      this.pending.set(scope.senderId, {
        scope: { ...scope },
        token,
        path,
        fingerprint: identity,
        expiresAt: this.now() + this.ttlMs,
      });
      return { token, name };
    } finally {
      this.active.delete(scope.senderId);
    }
  }

  // Relink continues to use the original immediate native action, but shares
  // the renderer lock so it cannot race a staged picker or commit.
  async exclusive<T>(
    senderId: number,
    run: (assertReady: () => void) => Promise<T>,
    assertCurrent: () => void,
  ): Promise<T> {
    const operation = this.begin(senderId);
    try {
      const assertReady = () => this.assertActive(operation, assertCurrent);
      assertReady();
      this.pending.delete(senderId);
      const result = await run(assertReady);
      assertReady();
      return result;
    } finally {
      this.active.delete(senderId);
    }
  }

  discard(scope: SelectionScope, token: string): void {
    const pending = this.pending.get(scope.senderId);
    if (pending && pending.token === token && sameScope(pending.scope, scope))
      this.clearSender(scope.senderId);
  }

  clearSender(senderId: number): void {
    this.pending.delete(senderId);
    const operation = this.active.get(senderId);
    // Keep the lock until the original native operation settles.
    if (operation) operation.invalidated = true;
  }

  clearAll(): void {
    for (const senderId of this.pending.keys()) this.clearSender(senderId);
    for (const senderId of this.active.keys()) this.clearSender(senderId);
  }

  async commit<T>(
    scope: SelectionScope,
    token: string,
    add: (path: string, assertReady: () => Promise<void>) => Promise<T>,
    assertCurrent: () => void,
  ): Promise<T> {
    const pending = this.pending.get(scope.senderId);
    if (!pending || pending.token !== token || !sameScope(pending.scope, scope))
      throw new Error("Choose the file again.");
    if (pending.expiresAt <= this.now()) {
      this.pending.delete(scope.senderId);
      throw new Error("The file selection expired. Choose it again.");
    }
    const operation = this.begin(scope.senderId);
    const assertReady = async () => {
      this.assertActive(operation, assertCurrent);
      if (pending.expiresAt <= this.now())
        throw new Error("The file selection expired. Choose it again.");
      if ((await this.inspect(pending.path)) !== pending.fingerprint)
        throw new Error("The selected file changed. Choose it again.");
      this.assertActive(operation, assertCurrent);
      if (pending.expiresAt <= this.now())
        throw new Error("The file selection expired. Choose it again.");
    };
    try {
      await assertReady();
      const result = await add(pending.path, assertReady);
      this.assertActive(operation, assertCurrent);
      this.pending.delete(scope.senderId);
      return result;
    } finally {
      // Failed commits can be retried explicitly, unless discarded/expired or
      // invalidated by navigation/session changes. Never restore cleared state.
      this.active.delete(scope.senderId);
    }
  }
}
