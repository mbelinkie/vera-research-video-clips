import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  readRetainedPicture,
  retainedPictures,
} from "./shared-backup-inventory.ts";

const project = randomUUID();
const makePin = (bytes: Buffer) => ({
  researchProjectId: project,
  revisionId: randomUUID(),
  ownerKind: "quote",
  ownerId: randomUUID(),
  original: {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteCount: bytes.length,
  },
});
it("keeps both replaced and archived quote-picture revisions, including stash and operation payloads", () => {
  const old = makePin(Buffer.from("old image"));
  const current = makePin(Buffer.from("current image"));
  const pins = retainedPictures([
    { history: { slots: [{ payload: { researchQuotePicture: old } }] } },
    {
      state: {
        stash: [{ background: { kind: "still_image", picture: current } }],
      },
    },
    { operation: { researchQuotePicture: old } },
  ]);
  expect(pins).toHaveLength(2);
  expect(pins.map((p) => p.revision).sort()).toEqual(
    [old.revisionId, current.revisionId].sort(),
  );
  expect(pins.map((p) => p.sha256).sort()).toEqual(
    [old.original.sha256, current.original.sha256].sort(),
  );
  expect(() =>
    retainedPictures({
      researchQuotePicture: { ...old, revisionId: "../escape" },
    }),
  ).toThrow();
  expect(() => retainedPictures({ researchQuotePicture: {} })).toThrow();
  expect(() =>
    retainedPictures([
      old,
      {
        ...old,
        original: { ...old.original, byteCount: old.original.byteCount + 1 },
      },
    ]),
  ).toThrow();
});

it("requires the exact archived original bytes, and refuses absent, changed or symlinked assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-shared-pictures-"));
  try {
    const bytes = Buffer.from("old image");
    const pin = retainedPictures(makePin(bytes))[0]!;
    const path = join(root, pin.project, pin.revision, pin.sha256);
    await mkdir(join(root, pin.project, pin.revision), {
      recursive: true,
      mode: 0o700,
    });
    await expect(readRetainedPicture(root, pin)).rejects.toThrow();
    await writeFile(path, bytes, { mode: 0o600 });
    expect(await readRetainedPicture(root, pin)).toEqual(bytes);
    await writeFile(path, Buffer.from("new image"));
    await expect(readRetainedPicture(root, pin)).rejects.toThrow();
    await rm(path);
    const alternate = join(root, "alternate");
    await writeFile(alternate, bytes, { mode: 0o600 });
    await symlink(alternate, path);
    await expect(readRetainedPicture(root, pin)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
