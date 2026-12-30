import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, type TestContext } from "vitest";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import { activateSharedCatalog } from "./shared-release.ts";

vi.mock("./shared-promotion.ts", async (original) => ({
  ...(await original<typeof import("./shared-promotion.ts")>()),
  verifySharedRelease: async () => ({ pictures: [] }),
}));

async function emptyCatalog({ onTestFinished }: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "vera-activation-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const pictures = join(home, ".local/state/vera/research-quote-pictures");
  await mkdir(pictures, { recursive: true, mode: 0o700 });
  // Stop at the first write. No journal, gate or database is changed.
  const initialize = vi.fn(async () => {
    throw new Error("reached journal initialization");
  });
  const activate = (
    retainedPicturesRoot: string,
    backupDestination = join(home, "backups"),
  ) =>
    activateSharedCatalog({
      gate: new SharedAdmissionGate(join(home, "gate")),
      authoringHome: home,
      backupDestination,
      retainedPicturesRoot,
      journal: { initialize },
      deployment: randomUUID(),
      operation: randomUUID(),
      database: {
        databaseName: "synthetic",
        databaseOid: "1",
        systemIdentifier: "2",
      },
      operatorLogin: "operator",
      connectOperator: async () => ({
        query: vi.fn().mockResolvedValue({
          rows: [{ generation: 1, enabled: false }],
        }),
        release: vi.fn(),
      }),
      approved: { roleAclDigest: "a".repeat(64), schemaDigest: "b".repeat(64) },
    });
  return { home, pictures, initialize, activate };
}

it("requires Authoring's picture root even with no pictures to verify", async (ctx) => {
  const { home, pictures, initialize, activate } = await emptyCatalog(ctx);
  const wrong = join(home, "other");
  await mkdir(wrong, { mode: 0o700 });
  await expect(activate(wrong)).rejects.toThrow(
    /Nothing was opened.*pictures folder/u,
  );
  expect(initialize).not.toHaveBeenCalled();
  await expect(activate(pictures)).rejects.toThrow(
    "reached journal initialization",
  );
});

it("refuses a backup destination overlapping the correct pictures folder", async (ctx) => {
  const { pictures, initialize, activate } = await emptyCatalog(ctx);
  for (const destination of [
    pictures,
    join(pictures, ".."),
    join(pictures, "backups"),
  ]) {
    await expect(activate(pictures, destination)).rejects.toThrow(
      /Nothing was opened.*pictures folder.*backup destination/u,
    );
    expect(initialize).not.toHaveBeenCalled();
  }
  await expect(activate(pictures)).rejects.toThrow(
    "reached journal initialization",
  );
});
