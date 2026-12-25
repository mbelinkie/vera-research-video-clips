import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AuthorityJournal,
  changesSince,
  initializeAuthorityJournal,
  markJournalReplaced,
  readSurvivingJournal,
  type JournalAction,
  type JournalCheckpoint,
} from "./authority-journal.ts";
import type { ExactAuthorityIntent } from "./authority-receipts.ts";
import { deletedSince } from "./shared-lost.ts";

/** The journal needs two devices; /dev/shm is the second one in CI. */
const twoDisks = (() => {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
})();

describe.skipIf(!twoDisks)("the second journal folder on its own", () => {
  let paths: { primary: string; independent: string; deployment: string };
  let start: JournalCheckpoint;
  const [project, user] = [randomUUID(), randomUUID()];
  const file = (name: string) => join(paths.independent, name);
  const remove: Extract<JournalAction, { kind: "intent" }> & {
    denial: ExactAuthorityIntent;
  } = {
    kind: "intent",
    op: randomUUID(),
    denial: {
      kind: "exact-actions",
      epoch: 1,
      actions: [
        {
          kind: "member-remove",
          project,
          user,
          generation: 5,
          priorRole: "editor",
        },
      ],
    },
  };

  beforeEach(async () => {
    paths = {
      primary: await mkdtemp(join(tmpdir(), "journal-a-")),
      independent: await mkdtemp("/dev/shm/journal-b-"),
      deployment: randomUUID(),
    };
    start = await initializeAuthorityJournal(paths, randomBytes(32), 1_000);
  });
  afterEach(async () => {
    await rm(paths.primary, { recursive: true, force: true });
    await rm(paths.independent, { recursive: true, force: true });
  });

  it("counts a removal that was never confirmed as done", async () => {
    await new AuthorityJournal(paths).append(remove);
    await rm(paths.primary, { recursive: true, force: true });
    const { latest, unconfirmed } = await readSurvivingJournal(
      paths.independent,
    );
    expect(unconfirmed).toBe(false);
    expect(changesSince(start, latest)).toEqual([
      {
        confirmed: false,
        actions: [{ action: remove.denial.actions[0], generation: 5 }],
      },
    ]);
  });

  it("accepts the one record a power cut leaves ahead of its anchor, and drops a torn line", async () => {
    const anchor = await readFile(file("anchor.json"));
    await new AuthorityJournal(paths).append(remove);
    await writeFile(file("anchor.json"), anchor);
    const whole = await readFile(file("journal.ndjson"));
    await writeFile(
      file("journal.ndjson"),
      Buffer.concat([whole, Buffer.from('{"format":1,"dep')]),
    );
    const { latest, unconfirmed } = await readSurvivingJournal(
      paths.independent,
    );
    expect(unconfirmed).toBe(true);
    expect(changesSince(start, latest)).toHaveLength(1);
    // Two records ahead cannot come from one power cut.
    await writeFile(file("journal.ndjson"), whole);
    await writeFile(file("anchor.json"), anchor);
    const [, second] = whole.toString("utf8").trimEnd().split("\n");
    await writeFile(
      file("journal.ndjson"),
      Buffer.concat([whole, Buffer.from(second + "\n")]),
    );
    await expect(readSurvivingJournal(paths.independent)).rejects.toThrow();
  });

  it("refuses a shortened, altered or already replaced journal", async () => {
    await new AuthorityJournal(paths).append(remove);
    const copy = await mkdtemp("/dev/shm/journal-c-");
    try {
      const again = async () => {
        await cp(paths.independent, copy, { recursive: true });
        return copy;
      };
      const text = await readFile(file("journal.ndjson"), "utf8");
      await again();
      await writeFile(join(copy, "journal.ndjson"), text.split("\n")[0] + "\n");
      await expect(readSurvivingJournal(copy)).rejects.toThrow();
      await writeFile(
        join(copy, "journal.ndjson"),
        text.replace('"editor"', '"viewer"'),
      );
      await expect(readSurvivingJournal(copy)).rejects.toThrow();
      await again();
      await expect(readSurvivingJournal(copy)).resolves.toBeDefined();
      await markJournalReplaced(copy, randomUUID());
      await expect(readSurvivingJournal(copy)).rejects.toThrow(
        "already used for a restore",
      );
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  it("keeps a deleted project's removals together, and says whether they were confirmed (#286)", async () => {
    const actions: ExactAuthorityIntent["actions"] = [
      { ...remove.denial.actions[0]!, priorRole: "owner" } as never,
      {
        kind: "member-remove",
        project,
        user: randomUUID(),
        generation: 6,
        priorRole: "editor",
      },
    ];
    const op = randomUUID();
    const journal = new AuthorityJournal(paths);
    const { sequence, head } = await journal.append({
      kind: "intent",
      op,
      denial: { kind: "exact-actions", epoch: 1, actions },
    });
    const read = async () => {
      const { latest } = await readSurvivingJournal(paths.independent);
      const changes = changesSince(start, latest);
      return { changes, deleted: deletedSince(changes) };
    };
    const uncertain = await read();
    expect(uncertain.changes).toHaveLength(1);
    expect(uncertain.deleted).toEqual(
      new Map([[project, { confirmed: false }]]),
    );
    await journal.append({
      kind: "receipt-committed",
      op,
      proof: {
        op,
        deployment: paths.deployment,
        sequence,
        hash: head,
        epoch: 1,
        writerXid: "1",
        receipts: actions.map((action, index) => ({
          index,
          action,
          generation: 20 + index,
        })),
      },
    });
    const made = await read();
    expect(made.changes).toEqual([
      {
        confirmed: true,
        actions: actions.map((action, index) => ({
          action,
          generation: 20 + index,
        })),
      },
    ]);
    expect(made.deleted).toEqual(new Map([[project, { confirmed: true }]]));
  });

  it("refuses the older closure record, which no release has written", async () => {
    await new AuthorityJournal(paths).append({
      kind: "intent",
      op: randomUUID(),
      denial: { kind: "closure", project },
    });
    const { latest } = await readSurvivingJournal(paths.independent);
    expect(() => changesSince(start, latest)).toThrow();
  });
});
