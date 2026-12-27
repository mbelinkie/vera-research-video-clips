import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

const url = process.env.VERA1047_TEST_PG_URL;
const enabled =
  Boolean(url) && process.env.VERA1047_TEST_PG_ALLOW_SCHEMA_CREATE === "1";
const proof = (id: string) => ({
  subject: "discord:" + id,
  username: "shared.name",
  observedAt: "2026-12-26T12:00:00.000Z",
});
const key = "a".repeat(64);

describe.skipIf(!enabled)("Discord independent PostgreSQL connections", () => {
  it("serializes competing ownership, keeps the winner, and rolls back a failed link", async () => {
    const parsed = new URL(url!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera1047_test_")
    )
      throw new Error("A disposable local vera1047_test_ database is required");
    const pools = [
      new Pool({ connectionString: url, max: 2 }),
      new Pool({ connectionString: url, max: 2 }),
    ];
    const [db1, db2] = pools.map((pool) =>
      asCloudDatabase(new ConnectionAffineDatabase(pool)),
    );
    try {
      expect(
        (
          await db1!.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
          )
        ).rows,
      ).toEqual([]);
      await runCloudMigrations(db1!);
      const a = new SharedProjectCatalog(
        db1!,
        new MemoryTranscriptObjectStore(),
      );
      const b = new SharedProjectCatalog(
        db2!,
        new MemoryTranscriptObjectStore(),
      );
      const first = { userId: randomUUID(), externalSubject: "cognito:first" };
      const second = {
        userId: randomUUID(),
        externalSubject: "cognito:second",
      };
      const third = { userId: randomUUID(), externalSubject: "cognito:third" };
      await a.registerUser(first, "First", "first");
      await b.registerUser(second, "Second", "second");
      await a.registerUser(third, "Third", "third");
      const results = await Promise.allSettled([
        a.linkDiscordIdentity(first, 0, key, proof("9007199254740992")),
        b.linkDiscordIdentity(second, 0, key, proof("9007199254740992")),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toEqual([
        expect.objectContaining({
          reason: expect.objectContaining({ code: "conflict" }),
        }),
      ]);
      const winner = results[0]!.status === "fulfilled" ? first : second;
      const loser = winner === first ? second : first;
      expect(
        await a.resolveDiscordIdentity(proof("9007199254740992"), 0),
      ).toMatchObject({ user: { id: winner.userId } });
      const competing = await Promise.allSettled([
        a.linkDiscordIdentity(loser, 0, key, proof("9007199254740993")),
        b.linkDiscordIdentity(loser, 0, key, proof("9007199254740994")),
      ]);
      expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(competing.filter((r) => r.status === "rejected")).toEqual([
        expect.objectContaining({
          reason: expect.objectContaining({ code: "conflict" }),
        }),
      ]);
      const id =
        competing[0]!.status === "fulfilled"
          ? "9007199254740993"
          : "9007199254740994";
      await Promise.all([
        a.linkDiscordIdentity(loser, 0, key, proof(id)),
        b.linkDiscordIdentity(loser, 0, key, proof(id)),
      ]);
      await db1!
        .execute(`CREATE FUNCTION fail_discord_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.discord_id='999' THEN RAISE EXCEPTION 'fixture rollback'; END IF; RETURN NEW; END; $$;
        CREATE TRIGGER fail_discord_insert AFTER INSERT ON discord_account_identities FOR EACH ROW EXECUTE FUNCTION fail_discord_insert();`);
      await expect(
        a.linkDiscordIdentity(third, 0, key, proof("999")),
      ).rejects.toThrow("fixture rollback");
      expect(
        (
          await db2!.query(
            "SELECT discord_id,user_id FROM discord_account_identities ORDER BY discord_id",
          )
        ).rows,
      ).toEqual([
        { discord_id: "9007199254740992", user_id: winner.userId },
        { discord_id: id, user_id: loser.userId },
      ]);
      await b.linkDiscordIdentity(third, 0, key, proof("1000"));
      // A removal/regrant fenced by the canonical generation cannot revive
      // the old Discord session or admit an old pending login.
      await db2!.query(
        "UPDATE users SET admission_generation=2,admission_disabled=false WHERE id=$1",
        [third.userId],
      );
      await expect(
        a.resolveDiscordIdentity(proof("1000"), 1),
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(
        await a.isDiscordSessionAdmitted("discord:1000", third, 0, key),
      ).toBe(false);
      expect(
        await a.isDiscordSessionAdmitted("discord:1000", third, 2, key),
      ).toBe(true);
      expect(
        (await db1!.query("SELECT count(*)::int AS n FROM users")).rows,
      ).toEqual([{ n: 3 }]);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });
});
