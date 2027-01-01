import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { authoringPicturesRoot } from "./shared-backup-inventory.ts";
import type { SharedSettings } from "./shared-config.ts";
import { authoringCommand } from "./shared-start.ts";
import type { SharedRecord } from "./shared-state.ts";

it("starts Authoring with the same picture directory the opened release backs up", async ({
  onTestFinished,
}) => {
  const home = await mkdtemp(join(tmpdir(), "vera-1295-launch-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const at = (name: string) => join(home, name);
  const entry = at(
    "authoring/packages/project-service-host/src/serve-shared.ts",
  );
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "");
  const settings: SharedSettings = {
    home,
    pgPort: 24329,
    operatorLogin: "operator",
    secretsDir: at("secrets"),
    journalPrimary: at("primary"),
    journalSecond: at("second"),
    assetsRoot: at("assets"),
    countdownRoot: at("countdown"),
    authoringPort: 24330,
    authoringRepo: at("authoring"),
    gateRoot: at("gate"),
    brokerSocket: at("broker.sock"),
  };
  const record: SharedRecord = {
    format: 1,
    identity: {
      deployment: randomUUID(),
      database: {
        systemIdentifier: "1",
        databaseOid: "2",
        databaseName: "fixture",
      },
      epoch: 1,
    },
    operation: randomUUID(),
    openedAt: "2026-12-31T00:00:00.000Z",
    releases: { research: "a".repeat(40), authoring: "b".repeat(40) },
    roots: { research: at("research"), authoring: at("authoring") },
    approved: { roleAclDigest: "c".repeat(64), schemaDigest: "d".repeat(64) },
    objects: at("objects"),
    pictures: authoringPicturesRoot(home),
  };
  for (const pictures of [
    record.pictures,
    at("assets/update-candidate/pictures"),
    at("assets/restore-candidate/pictures"),
  ]) {
    const { env } = await authoringCommand(
      settings,
      { ...record, pictures },
      1,
    );
    expect(env).toHaveProperty("VERA_SHARED_PICTURES_ROOT", pictures);
  }
});
