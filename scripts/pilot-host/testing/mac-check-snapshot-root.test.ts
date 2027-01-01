import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createScratch } from "./mac-check-safety.ts";
import {
  createSnapshotRehearsal,
  readSnapshotRehearsal,
  verifySnapshotRehearsal,
} from "./mac-check-snapshot-root.ts";

// These tests use the Linux file-only provider. They never create native iCloud artifacts.
describe.skipIf(process.platform !== "linux")(
  "synthetic snapshot authority",
  () => {
    async function fixture() {
      const base = await mkdtemp(join(tmpdir(), "vera-snapshot-receipt-"));
      const token = randomBytes(8).toString("hex");
      const scratch = await createScratch(join(base, "vmc"), token);
      const cloud = await createSnapshotRehearsal(token);
      await cloud.bind(scratch);
      return {
        scratch,
        cloud,
        base,
        receipt: join(scratch.root, "snapshot-rehearsal.json"),
        async clean() {
          await cloud.clean();
          await rm(base, { recursive: true });
        },
      };
    }

    it("authorizes only the derived folder, and only from the validated lab receipt", async () => {
      const f = await fixture();
      try {
        const receipt = await readSnapshotRehearsal(f.scratch);
        expect(receipt?.folder).toBe(f.cloud.folder);
        await verifySnapshotRehearsal(receipt!, f.cloud.folder);
        await expect(verifySnapshotRehearsal(receipt!, f.base)).rejects.toThrow(
          "lacks a verified",
        );
        await expect(
          verifySnapshotRehearsal({ ...receipt! }, f.cloud.folder),
        ).rejects.toThrow("lacks a verified");
      } finally {
        await f.clean();
      }
    });

    it("refuses a receipt copied from a different lab and any supplied destination", async () => {
      const f = await fixture();
      try {
        const info = JSON.parse(await readFile(f.receipt, "utf8"));
        await writeFile(f.receipt, JSON.stringify({ ...info, lab: "1:2" }));
        await expect(readSnapshotRehearsal(f.scratch)).rejects.toThrow(
          "does not belong",
        );
        await writeFile(f.receipt, JSON.stringify({ ...info, folder: f.base }));
        await expect(readSnapshotRehearsal(f.scratch)).rejects.toThrow(
          "does not belong",
        );
      } finally {
        await f.clean();
      }
    });

    it("refuses a replaced folder and a link that points to the original", async () => {
      const f = await fixture();
      try {
        const held = f.cloud.folder + "-held";
        await rename(f.cloud.folder, held);
        await mkdir(f.cloud.folder, { mode: 0o700 });
        await expect(readSnapshotRehearsal(f.scratch)).rejects.toThrow(
          "destination changed",
        );
        await rm(f.cloud.folder, { recursive: true });
        await symlink(held, f.cloud.folder);
        await expect(readSnapshotRehearsal(f.scratch)).rejects.toThrow(
          "foreign snapshot rehearsal folder",
        );
      } finally {
        await f.clean();
      }
    });
  },
);
