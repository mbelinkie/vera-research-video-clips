import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const version = "0095_chrome_connection_admission";

it("keeps only pairings that can belong to an account's single admission", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE users (id uuid PRIMARY KEY, admission_generation bigint NOT NULL DEFAULT 0,
        admission_disabled boolean NOT NULL DEFAULT false);
      CREATE TABLE chrome_capture_connections (id uuid PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id));`);
    const pair = async (generation: number, disabled: boolean) => {
      const user = randomUUID();
      const id = randomUUID();
      await db.query("INSERT INTO users VALUES ($1,$2,$3)", [
        user,
        generation,
        disabled,
      ]);
      await db.query("INSERT INTO chrome_capture_connections VALUES ($1,$2)", [
        id,
        user,
      ]);
      return id;
    };
    const untouched = await pair(0, false);
    await pair(2, false); // may predate a removal
    await pair(1, true);
    await db.exec(
      await readFile(
        new URL(`../migrations/${version}.sql`, import.meta.url),
        "utf8",
      ),
    );
    const { rows } = await db.query<{ id: string; generation: string }>(
      "SELECT id, admission_generation::text AS generation FROM chrome_capture_connections",
    );
    expect(rows).toEqual([{ id: untouched, generation: "0" }]);
    await expect(
      db.query("INSERT INTO chrome_capture_connections VALUES ($1,$2)", [
        randomUUID(),
        randomUUID(),
      ]),
    ).rejects.toThrow("admission_generation");
  } finally {
    await db.close();
  }
}, 30_000);
