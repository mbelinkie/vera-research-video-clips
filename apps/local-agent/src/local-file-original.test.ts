import { createHash } from "node:crypto";
import { mkdtemp, open, rm, stat, utimes, writeFile } from "node:fs/promises";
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
