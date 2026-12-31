import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  AuthenticatedActor,
  ProjectStateCommand,
} from "@research-video/contracts";
import { runSharedNightlyBackup, runSharedRestore } from "./shared-release.ts";
import { canRehearse, startRehearsal } from "./shared-rehearsal-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// #286 across both services, the real journal and real backups. One story, in
// order. Set VERA_AUTHORING_CHECKOUT to run it against the real Authoring code.
describe.skipIf(!canRehearse)(
  "deleting a project in one shared catalog",
  () => {
    let r: Awaited<ReturnType<typeof startRehearsal>>;
    let owner: AuthenticatedActor,
      editor: AuthenticatedActor,
      producer: AuthenticatedActor;
    let kept: string, doomed: string, late: string;
    let session: string, agent: unknown;
    let before: string, after: string;
    const authoring = () => r.running().authoring;
    const make = async (name: string) => {
      const { id } = await r.running().catalog.createProject(owner, { name });
      await r.invite(owner, id, editor, "editor");
      await r.invite(owner, id, producer, "administrator");
      return id;
    };
    const change = async (
      who: AuthenticatedActor,
      id: string,
      command: ProjectStateCommand,
    ) => {
      const { rows } = await r
        .running()
        .database.query<{ version: number }>(
          "SELECT version FROM projects WHERE id=$1",
          [id],
        );
      return r.running().catalog.changeProjectState(who, id, command, {
        expectedVersion: rows[0]!.version,
        idempotencyKey: randomUUID(),
      });
    };
    const stored = async (id: string) =>
      (
        await r.running().database.query<{ state: string; members: number }>(
          `SELECT state,(SELECT count(*)::int FROM project_members WHERE project_id=p.id) AS members
         FROM projects p WHERE id=$1`,
          [id],
        )
      ).rows[0];
    const shut = async (id: string) => {
      expect(await stored(id)).toEqual({ state: "closed", members: 0 });
      for (const who of [owner, editor, producer]) {
        await expect(
          r.running().catalog.getProject(who, id),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(authoring().history(id, who.userId)).rejects.toThrow();
        await expect(authoring().openSession(id, who.userId)).rejects.toThrow();
      }
    };
    const works = async () => {
      const fresh = await authoring().openSession(kept, editor.userId);
      await authoring().save(kept, editor.userId, fresh, "Still works");
      expect(await authoring().history(kept, owner.userId)).toContain(
        "Still works",
      );
    };

    beforeAll(async () => {
      r = await startRehearsal();
      owner = await r.person("owner");
      editor = await r.person("editor");
      producer = await r.person("producer");
      kept = await make("Kept");
      doomed = await make("Doomed");
      for (const id of [kept, doomed])
        await authoring().createScript(
          id,
          owner.userId,
          await r.keepPicture(id, Buffer.from("a quote picture")),
        );
      session = await authoring().openSession(doomed, editor.userId);
      agent = await authoring().pairAgent(doomed, owner.userId);
      const host = r.host();
      before = host.maintenance.operation;
      await runSharedNightlyBackup(host);
    });
    afterAll(async () => {
      await r?.stop();
    });

    it("stops both services' edits on archive and gives the same session and agent back", async () => {
      await authoring().save(doomed, editor.userId, session, "Before");
      const { sequence } = await r.journal.verify();
      await change(producer, doomed, "archive");
      await expect(
        authoring().save(doomed, editor.userId, session, "Never"),
      ).rejects.toThrow();
      expect(await authoring().agentWorks(agent)).toBe(false);
      expect(await authoring().history(doomed, editor.userId)).toContain(
        "Before",
      );
      await expect(
        r.running().catalog.renameProject(owner, doomed, {
          name: "Never",
          expectedVersion: 1,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "project_archived" });
      await change(owner, doomed, "restore");
      await authoring().save(doomed, editor.userId, session, "After");
      expect(await authoring().agentWorks(agent)).toBe(true);
      // Nobody lost access, so the journal has nothing to remember.
      expect((await r.journal.verify()).sequence).toBe(sequence);
    });

    it("cannot remove an owner and leave the project open, and recovers from trying", async () => {
      const { rows } = await r.running().database.query<{
        user: string;
        generation: number;
        priorRole: "owner" | "administrator" | "editor";
      }>(`SELECT user_id::text AS "user",version AS generation,role AS "priorRole" FROM project_members WHERE project_id=$1 ORDER BY 1`, [doomed]);
      const removals = rows.map((m) => ({
        kind: "member-remove" as const,
        project: doomed,
        ...m,
      }));
      const { broker, database } = r.running();
      // The owner's removal shares its permit with nothing else.
      const elsewhere = (await r.member(kept, editor.userId))!;
      await expect(
        broker.begin([
          ...removals,
          {
            kind: "member-remove",
            project: kept,
            user: editor.userId,
            generation: elsewhere.version,
            priorRole: "editor",
          },
        ]),
      ).rejects.toThrow();
      const op = await broker.begin(removals);
      await expect(
        database.transaction(async () => {
          await database.query(
            "SELECT set_config('vera.authority_op',$1,true)",
            [op],
          );
          await database.query(
            "DELETE FROM project_members WHERE project_id=$1",
            [doomed],
          );
        }),
      ).rejects.toThrow("Incomplete authority receipt set");
      await expect(broker.writerFailed(op)).rejects.toThrow();
      const { operation } = JSON.parse(
        await readFile(join(r.dirs.gate, "fence.json"), "utf8"),
      ) as { operation: string };
      // Interrupted part-way: recovery proves it was not made.
      await runSharedNightlyBackup(r.host({ operation }));
      expect(await stored(doomed)).toEqual({ state: "active", members: 3 });
      await authoring().save(doomed, editor.userId, session, "Not deleted");
    });

    it("closes both services at once, and journals it as the removal of everyone", async () => {
      late = await make("Made and deleted after the backup");
      for (const who of [editor, producer])
        await expect(change(who, doomed, "delete")).rejects.toMatchObject({
          statusCode: 403,
        });
      // A save in the same instant lands first or not at all.
      const [saved] = await Promise.allSettled([
        authoring().save(doomed, editor.userId, session, "Same instant"),
        change(owner, doomed, "delete"),
      ]);
      await shut(doomed);
      const { rows: titles } = await r
        .running()
        .database.query(
          "SELECT 1 FROM projects WHERE id=$1 AND state='closed'",
          [doomed],
        );
      expect(titles).toHaveLength(1);
      expect(["fulfilled", "rejected"]).toContain(saved.status);
      await expect(
        authoring().save(doomed, editor.userId, session, "Never"),
      ).rejects.toThrow();
      expect(await authoring().agentWorks(agent)).toBe(false);
      const { committed, pending } = await r.journal.verify();
      expect(pending.size).toBe(0);
      const last = committed.at(-1)!.denial;
      expect(last.kind === "exact-actions" && last.actions).toHaveLength(3);
      await change(owner, late, "delete");
      await shut(late);
      await works();
    });

    it("still backs up and test-restores with closed projects in the catalog", async () => {
      const host = r.host();
      after = host.maintenance.operation;
      await runSharedNightlyBackup(host, { drill: true });
      await shut(doomed);
      await works();
    });

    it("stays deleted when a backup from before the deletion is restored", async () => {
      const { restored } = await runSharedRestore(r.host(), {
        sourceOperation: before,
        candidateName: "vera_shared_before_closure",
        approved: r.approved,
      });
      // The backup had this project open, with a session and a paired agent.
      // One made after the backup is simply not in it.
      expect(restored.closed.toSorted()).toEqual([doomed, late].toSorted());
      expect(restored.owners).toEqual({});
      await shut(doomed);
      expect(await stored(late)).toBeUndefined();
      await expect(
        authoring().save(doomed, editor.userId, session, "Never"),
      ).rejects.toThrow();
      expect(await authoring().agentWorks(agent)).toBe(false);
      expect(await stored(kept)).toEqual({ state: "active", members: 3 });
      await works();
    });

    it("restores a backup taken after a deletion without asking for its owner", async () => {
      const { restored } = await runSharedRestore(r.host(), {
        sourceOperation: after,
        candidateName: "vera_shared_after_closure",
        approved: r.approved,
      });
      expect(restored.closed).toEqual([]);
      await shut(doomed);
      await shut(late);
      await works();
    });
  },
);
