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
