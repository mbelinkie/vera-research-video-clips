import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  hashOriginal,
  openOriginal,
  OriginalUnavailable,
  pickedLocation,
  resolveOriginal,
  streamVerified,
} from "./local-file-original.ts";

let scratch: string;
let path: string;
const bytes = Buffer.from("original media bytes");
const identity = {
  sha256: createHash("sha256").update(bytes).digest("hex"),
  byteSize: bytes.length,
};

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "vera-84-original-"));
  path = join(scratch, "video.mp4");
  await writeFile(path, bytes);
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function staleDeviceLocation(filePath = path) {
  const location = await pickedLocation(filePath);
  return {
    ...location,
    rootDevice: String(BigInt(location.rootDevice) + 1n),
  };
}

async function expectUnavailable(
  location: Awaited<ReturnType<typeof pickedLocation>>,
) {
  // Close even on unexpected acceptance, so a guard regression cannot leak a handle.
  await expect(
    resolveOriginal(location, identity).then(async (original) => {
      await original.file.close();
    }),
  ).rejects.toBeInstanceOf(OriginalUnavailable);
}

it("resolves the registered bytes when only the saved root device differs", async () => {
  const location = await staleDeviceLocation();
  const rootStats = await stat(location.root, { bigint: true });
  expect(location.rootDevice).not.toBe(String(rootStats.dev));
  expect(location.rootInode).toBe(String(rootStats.ino));

  const original = await resolveOriginal(location, identity);
  try {
    expect(original.byteSize).toBe(identity.byteSize);
    expect(await original.file.readFile()).toEqual(bytes);
  } finally {
    await original.file.close();
  }
});

it("refuses different same-size bytes even when the saved root device differs", async () => {
  const location = await staleDeviceLocation();
  const replacement = Buffer.from(bytes);
  replacement[0] = 0;
  expect(replacement.length).toBe(identity.byteSize);
  expect(createHash("sha256").update(replacement).digest("hex")).not.toBe(
    identity.sha256,
  );
  await writeFile(path, replacement);
  await expectUnavailable(location);
});

it("still refuses a different saved root inode with a stale device", async () => {
  const location = await staleDeviceLocation();
  await expectUnavailable({
    ...location,
    rootInode: String(BigInt(location.rootInode) + 1n),
  });
});

it("still refuses a symlink in place of the saved directory", async () => {
  const location = await pickedLocation(path);
  const alias = join(location.root, "alias");
  await symlink(location.root, alias, "dir");
  await expectUnavailable({ ...location, root: alias });
});

it("still refuses a noncanonical root reached through a parent symlink", async () => {
  const canonical = await pickedLocation(path);
  const nested = join(canonical.root, "nested");
  await mkdir(nested);
  const nestedPath = join(nested, "video.mp4");
  await writeFile(nestedPath, bytes);
  const location = await staleDeviceLocation(nestedPath);
  const alias = join(canonical.root, "alias");
  await symlink(canonical.root, alias, "dir");
  const noncanonicalRoot = join(alias, "nested");
  const stats = await lstat(noncanonicalRoot, { bigint: true });
  expect(stats.isDirectory()).toBe(true);
  expect(String(stats.ino)).toBe(location.rootInode);
  expect(await realpath(noncanonicalRoot)).toBe(location.root);
  expect(noncanonicalRoot).not.toBe(location.root);
  await expectUnavailable({ ...location, root: noncanonicalRoot });
});

it("shares a cold verification and reuses it on freshly opened handles", async () => {
  const location = await pickedLocation(path);
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const readFirst = vi.spyOn(first.file, "read");
  const readSecond = vi.spyOn(second.file, "read");
  try {
    expect(
      await Promise.all([hashOriginal(first), hashOriginal(second)]),
    ).toEqual([identity, identity]);
    expect(readFirst).toHaveBeenCalledOnce();
    expect(readSecond).not.toHaveBeenCalled();
  } finally {
    await Promise.all([first.file.close(), second.file.close()]);
  }

  const reopened = await openOriginal(location);
  const readAgain = vi.spyOn(reopened.file, "read");
  try {
    expect(await hashOriginal(reopened)).toEqual(identity);
    expect(readAgain).not.toHaveBeenCalled();
  } finally {
    await reopened.file.close();
  }
});

it("refuses a same-size rewrite even when its mtime is restored", async () => {
  const timestamp = new Date("2020-01-01T00:00:00Z");
  await utimes(path, timestamp, timestamp);
  const before = await stat(path, { bigint: true });
  const location = await pickedLocation(path);
  const original = await resolveOriginal(location, identity);
  await original.file.close();

  const replacement = Buffer.from(bytes);
  replacement[0] = 0;
  await writeFile(path, replacement);
  await utimes(path, timestamp, timestamp);
  const after = await stat(path, { bigint: true });
  expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([
    before.dev,
    before.ino,
    before.size,
    before.mtimeNs,
  ]);
  expect(after.ctimeNs).not.toBe(before.ctimeNs);
  await expect(resolveOriginal(location, identity)).rejects.toBeInstanceOf(
    OriginalUnavailable,
  );
});

it("lets a live request verify after the first request disconnects", async () => {
  const location = await pickedLocation(path);
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const disconnect = new AbortController();
  try {
    const interrupted = hashOriginal(first, disconnect.signal);
    const waiting = hashOriginal(second);
    disconnect.abort();
    const [aborted, retried] = await Promise.allSettled([interrupted, waiting]);
    expect(aborted).toEqual({
      status: "rejected",
      reason: disconnect.signal.reason,
    });
    expect(retried).toEqual({ status: "fulfilled", value: identity });
  } finally {
    await Promise.all([first.file.close(), second.file.close()]);
  }
});

const blockSize = 1024 * 1024;

async function coldFile() {
  const data = Buffer.alloc(3 * blockSize + 17, 42);
  await writeFile(path, data);
  return {
    location: await pickedLocation(path),
    expected: {
      byteSize: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    },
  };
}

function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const proceed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    async pause() {
      enter();
      await proceed;
    },
  };
}

async function withinDeadline<T>(pending: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Expected I/O boundary not reached")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function expectAborted<T>([result]: PromiseSettledResult<T>[], reason: Error) {
  expect(result?.status).toBe("rejected");
  if (result?.status === "rejected") expect(result.reason).toBe(reason);
}

function gateRead(original: Awaited<ReturnType<typeof openOriginal>>, at = 0) {
  const boundary = gate();
  const read = original.file.read.bind(original.file);
  const spy = vi.spyOn(original.file, "read").mockImplementation((async (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => {
    const result = await read(buffer, offset, length, position);
    if (position === at) await boundary.pause();
    return result;
  }) as typeof original.file.read);
  return { ...boundary, spy };
}

function gateCheck(original: Awaited<ReturnType<typeof openOriginal>>) {
  const boundary = gate();
  const check = original.check;
  vi.spyOn(original, "check").mockImplementation(async () => {
    await check();
    await boundary.pause();
  });
  return boundary;
}

it("caches a completed verification even when its owner disconnects", async () => {
  const location = await pickedLocation(path);
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const disconnect = new AbortController();
  const reason = new Error("completed owner disconnected");
  const firstRead = vi.spyOn(first.file, "read");
  const secondRead = vi.spyOn(second.file, "read");
  const completed = vi.fn(() => disconnect.abort(reason));
  try {
    // This callback runs only after the real digest and final check fulfill.
    await expect(
      hashOriginal(first, disconnect.signal, {
        afterOwnerVerification: completed,
      }),
    ).rejects.toBe(reason);
    expect(completed).toHaveBeenCalledOnce();
    expect(firstRead).toHaveBeenCalledOnce();
    expect(await hashOriginal(second)).toEqual(identity);
    expect(secondRead).not.toHaveBeenCalled();
  } finally {
    disconnect.abort();
    await Promise.all([first.file.close(), second.file.close()]);
  }
});

it("an old cancelled owner cannot remove its replacement verification", async () => {
  const location = await pickedLocation(path);
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const third = await openOriginal(location);
  const fourth = await openOriginal(location);
  const disconnect = new AbortController();
  const reason = new Error("old owner disconnected");
  const firstRead = gateRead(first);
  const secondRead = gateRead(second);
  const cleanup = gate();
  const thirdRead = vi.spyOn(third.file, "read");
  const fourthRead = vi.spyOn(fourth.file, "read");
  const a = Promise.allSettled([
    hashOriginal(first, disconnect.signal, {
      beforeOwnerCleanup: () => cleanup.pause(),
    }),
  ]);
  let b: Promise<PromiseSettledResult<typeof identity>[]> | undefined;
  let c: Promise<PromiseSettledResult<typeof identity>[]> | undefined;
  try {
    await withinDeadline(firstRead.entered);
    b = Promise.allSettled([hashOriginal(second)]);
    expect(secondRead.spy).not.toHaveBeenCalled();
    disconnect.abort(reason);
    firstRead.release();
    await withinDeadline(cleanup.entered);
    await withinDeadline(secondRead.entered);
    cleanup.release();
    expectAborted(await withinDeadline(a), reason);
    // B has read once but cannot publish. C must join B, not read independently.
    c = Promise.allSettled([hashOriginal(third)]);
    expect(thirdRead).not.toHaveBeenCalled();
    secondRead.release();
    expect(await withinDeadline(b)).toEqual([
      { status: "fulfilled", value: identity },
    ]);
    expect(await withinDeadline(c)).toEqual([
      { status: "fulfilled", value: identity },
    ]);
    expect(firstRead.spy).toHaveBeenCalledOnce();
    expect(secondRead.spy).toHaveBeenCalledOnce();
    expect(thirdRead).not.toHaveBeenCalled();
    expect(await hashOriginal(fourth)).toEqual(identity);
    expect(fourthRead).not.toHaveBeenCalled();
  } finally {
    disconnect.abort();
    firstRead.release();
    cleanup.release();
    secondRead.release();
    await a;
    await b;
    await c;
    await Promise.all([
      first.file.close(),
      second.file.close(),
      third.file.close(),
      fourth.file.close(),
    ]);
  }
});

it("stops after the first cold read and lets a live waiter hash every chunk", async () => {
  const { location, expected } = await coldFile();
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const disconnect = new AbortController();
  const reason = new Error("owner disconnected");
  const read = gateRead(first);
  const readSecond = vi.spyOn(second.file, "read");
  const interrupted = Promise.allSettled([
    hashOriginal(first, disconnect.signal),
  ]);
  let waiting: Promise<PromiseSettledResult<typeof expected>[]> | undefined;
  try {
    await withinDeadline(read.entered);
    waiting = Promise.allSettled([hashOriginal(second)]);
    expect(readSecond).not.toHaveBeenCalled();
    disconnect.abort(reason);
    read.release();
    expectAborted(await withinDeadline(interrupted), reason);
    expect(read.spy).toHaveBeenCalledTimes(1);
    expect(await waiting).toEqual([{ status: "fulfilled", value: expected }]);
    expect(readSecond).toHaveBeenCalledTimes(4);
  } finally {
    disconnect.abort();
    read.release();
    await interrupted;
    await waiting;
    await Promise.all([first.file.close(), second.file.close()]);
  }
});

it("does not cache a cold digest when final verification rejects", async () => {
  const { location, expected } = await coldFile();
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const failure = new OriginalUnavailable();
  const firstRead = vi.spyOn(first.file, "read");
  const secondRead = vi.spyOn(second.file, "read");
  const check = vi.spyOn(first, "check").mockRejectedValueOnce(failure);
  try {
    await expect(hashOriginal(first)).rejects.toBe(failure);
    expect(firstRead).toHaveBeenCalledTimes(4);
    expect(check).toHaveBeenCalledOnce();
    expect(await hashOriginal(second)).toEqual(expected);
    expect(secondRead).toHaveBeenCalledTimes(4);
  } finally {
    await Promise.all([first.file.close(), second.file.close()]);
  }
});

it("does not cancel the cold owner when a waiting caller disconnects", async () => {
  const { location, expected } = await coldFile();
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const owner = new AbortController();
  const waiter = new AbortController();
  const reason = new Error("waiter disconnected");
  const read = gateRead(first);
  const readSecond = vi.spyOn(second.file, "read");
  const running = Promise.allSettled([hashOriginal(first, owner.signal)]);
  let waiting: Promise<PromiseSettledResult<typeof expected>[]> | undefined;
  try {
    await withinDeadline(read.entered);
    waiting = Promise.allSettled([hashOriginal(second, waiter.signal)]);
    waiter.abort(reason);
    expectAborted(await withinDeadline(waiting), reason);
    expect(owner.signal.aborted).toBe(false);
    expect(readSecond).not.toHaveBeenCalled();
    read.release();
    expect(await running).toEqual([{ status: "fulfilled", value: expected }]);
    expect(read.spy).toHaveBeenCalledTimes(4);
    expect(await hashOriginal(second)).toEqual(expected);
    expect(readSecond).not.toHaveBeenCalled();
  } finally {
    waiter.abort();
    read.release();
    await running;
    await waiting;
    await Promise.all([first.file.close(), second.file.close()]);
  }
});

it("stops at a canceled final read before checking or caching and retries cold", async () => {
  const { location, expected } = await coldFile();
  const first = await openOriginal(location);
  const second = await openOriginal(location);
  const disconnect = new AbortController();
  const reason = new Error("last read disconnected");
  const read = gateRead(first, 3 * blockSize);
  const check = vi.spyOn(first, "check");
  const retryRead = vi.spyOn(second.file, "read");
  const running = Promise.allSettled([hashOriginal(first, disconnect.signal)]);
  try {
    await withinDeadline(read.entered);
    disconnect.abort(reason);
    read.release();
    expectAborted(await withinDeadline(running), reason);
    expect(read.spy).toHaveBeenCalledTimes(4);
    expect(check).not.toHaveBeenCalled();
    expect(await hashOriginal(second)).toEqual(expected);
    expect(retryRead).toHaveBeenCalledTimes(4);
  } finally {
    disconnect.abort();
    read.release();
    await running;
    await Promise.all([first.file.close(), second.file.close()]);
  }
});

it.each(["cached", "shared"] as const)(
  "rejects cancellation during the %s identity recheck",
  async (kind) => {
    const { location, expected } = await coldFile();
    const first = await openOriginal(location);
    const second = await openOriginal(location);
    const disconnect = new AbortController();
    const reason = new Error("recheck disconnected");
    const read = gateRead(first);
    const check = gateCheck(second);
    const readSecond = vi.spyOn(second.file, "read");
    const owner = Promise.allSettled([hashOriginal(first)]);
    let waiter: Promise<PromiseSettledResult<typeof expected>[]> | undefined;
    try {
      await withinDeadline(read.entered);
      if (kind === "cached") {
        read.release();
        expect(await owner).toEqual([{ status: "fulfilled", value: expected }]);
      }
      waiter = Promise.allSettled([hashOriginal(second, disconnect.signal)]);
      read.release();
      await withinDeadline(check.entered);
      disconnect.abort(reason);
      check.release();
      expectAborted(await withinDeadline(waiter), reason);
      expect(await owner).toEqual([{ status: "fulfilled", value: expected }]);
      expect(readSecond).not.toHaveBeenCalled();
      expect(await hashOriginal(second)).toEqual(expected);
      expect(readSecond).not.toHaveBeenCalled();
    } finally {
      disconnect.abort();
      read.release();
      check.release();
      await owner;
      await waiter;
      await Promise.all([first.file.close(), second.file.close()]);
    }
  },
);

it("preserves the caller's reason when resolving an already canceled original", async () => {
  const disconnect = new AbortController();
  const reason = new Error("disconnected before opening");
  disconnect.abort(reason);
  await expect(
    resolveOriginal(undefined, identity, disconnect.signal),
  ).rejects.toBe(reason);
});

it("aborts a stream, without yielding rewritten bytes, when the file changes in place", async () => {
  const big = Buffer.alloc(12 * 1024 * 1024, 1);
  await writeFile(path, big);
  const original = await openOriginal(await pickedLocation(path));
  const stream = original.file.createReadStream({
    start: 0,
    end: big.length - 1,
    highWaterMark: 256 * 1024,
  });
  const received: Buffer[] = [];
  try {
    await expect(
      (async () => {
        for await (const chunk of streamVerified(stream, original)) {
          received.push(chunk as Buffer);
          if (received.length === 1) {
            const writer = await open(path, "r+");
            await writer.write(Buffer.alloc(big.length, 2), 0, big.length, 0);
            await writer.close();
          }
        }
      })(),
    ).rejects.toBeInstanceOf(OriginalUnavailable);
    expect(received.every((chunk) => chunk.every((byte) => byte === 1))).toBe(
      true,
    );
    expect(Buffer.concat(received).length).toBeLessThan(big.length);
  } finally {
    stream.destroy();
    await original.file.close().catch(() => undefined);
  }
});
