import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { main as pilotCommand } from "../cli.ts";
import {
  stageLostHost,
  takeLostHost,
  type LostHostTransfer,
} from "./mac-check-lost-host-transfer.ts";
import { createScratch } from "./mac-check-safety.ts";

const fresh = "abcdef0123456789";
const old = "0123456789abcdef";
let base: string;
let scratch: Awaited<ReturnType<typeof createScratch>>;
const transfer: LostHostTransfer = {
  oldToken: old,
  oldSystem: "1234",
  backup: Buffer.from("synthetic backup placeholder"),
  key: Buffer.from("synthetic key placeholder"),
  journal: {
    key: Buffer.from("synthetic journal key placeholder"),
    "anchor.json": Buffer.from("{}"),
    "journal.ndjson": Buffer.from("\n"),
  },
  releases: { research: "a".repeat(40), authoring: "b".repeat(40) },
  kept: "12345678-1111-2222-3333-444444444444",
  closed: "12345678-1111-2222-3333-555555555555",
  owner: "12345678-1111-2222-3333-666666666666",
};
const file = (name: string) => join(scratch.root, "lost-host", name);
beforeEach(async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "lost-host-transfer-"));
  scratch = await createScratch(join(base, "vmc"), fresh);
  await mkdir(join(scratch.root, "pilot"), { mode: 0o700 });
  await writeFile(join(scratch.root, "pilot/backup.key"), "ephemeral", {
    mode: 0o600,
  });
  await stageLostHost(scratch, transfer, "4321");
});
afterEach(async () => {
  await rm(base, { force: true, recursive: true });
});

it("consumes only an exact receipt and accepts it once", async () => {
  const accepted = await takeLostHost(scratch);
  expect(accepted).toMatchObject({
    file: file("backup.verabk"),
    journal: file("journal"),
    newSystem: "4321",
  });
  await expect(takeLostHost(scratch)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a stale receipt or one for the same database", async () => {
  const receipt = file("lost-host.json");
  const saved = JSON.parse(await readFile(receipt, "utf8"));
  await writeFile(receipt, JSON.stringify({ ...saved, id: "1:2" }));
  await expect(takeLostHost(scratch)).rejects.toThrow(
    "does not belong to this run",
  );
  await writeFile(
    receipt,
    JSON.stringify({ ...saved, newSystem: transfer.oldSystem }),
  );
  await expect(takeLostHost(scratch)).rejects.toThrow(
    "does not belong to this run",
  );
});

it("refuses while the original rehearsal directory exists", async () => {
  await mkdir(join(base, `vmc-${old}`), { mode: 0o700 });
  await expect(takeLostHost(scratch)).rejects.toThrow(
    "old rehearsal has not been removed",
  );
});

it("refuses modified bytes, outside links and hard links even with matching bytes", async () => {
  const backup = file("backup.verabk");
  await writeFile(backup, "changed");
  await expect(takeLostHost(scratch)).rejects.toThrow("artifact changed");
  const other = join(base, "outside");
  await writeFile(other, transfer.backup, { mode: 0o600 });
  await rm(backup);
  await symlink(other, backup);
  await expect(takeLostHost(scratch)).rejects.toThrow(
    "foreign lost-host transfer path",
  );
  await rm(backup);
  await link(other, backup);
  await expect(takeLostHost(scratch)).rejects.toThrow(
    "foreign lost-host transfer path",
  );
  expect(await readFile(other)).toEqual(transfer.backup);
});

it("refuses added journal files", async () => {
  await writeFile(file("journal/other.json"), "{}", { mode: 0o600 });
  await expect(takeLostHost(scratch)).rejects.toThrow(
    "journal inventory changed",
  );
});

it("refuses the private command outside the owned rehearsal", async () => {
  await expect(pilotCommand(["mac-check-restore-lost"])).rejects.toThrow(
    "recovery requires its own run and takes no arguments",
  );
});
