import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { asCloudDatabase } from "@research-video/db-cloud";
import { expect, it } from "vitest";
import {
  searchQuotaDay,
  SqlYouTubeSearchBudget,
} from "./youtube-search-budget.ts";

it("uses Pacific calendar days in winter and summer", () => {
  for (const [time, day] of [
    ["2026-12-22T07:59:59Z", "2026-12-21"],
    ["2026-12-22T08:00:00Z", "2026-12-22"],
    ["2026-07-01T06:59:59Z", "2026-06-30"],
    ["2026-07-01T07:00:00Z", "2026-07-01"],
  ] as const)
    expect(searchQuotaDay(new Date(time))).toBe(day);
});

it("atomically reserves embedded SQL allowance across instances, persists exhaustion, isolates keys and resets days", async () => {
  const embedded = new PGlite();
  try {
    await embedded.exec(
      readFileSync(
        new URL(
          "../../../packages/db-cloud/migrations/0095_youtube_search_daily_budget.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const db = asCloudDatabase(embedded);
    let time = new Date("2026-12-22T07:59:59Z");
    const clock = () => time;
    const first = new SqlYouTubeSearchBudget(db, "fixture-key-one", 3, clock);
    const second = new SqlYouTubeSearchBudget(db, "fixture-key-one", 3, clock);
    const other = new SqlYouTubeSearchBudget(db, "fixture-key-two", 3, clock);
    expect(await first.read()).toEqual({
      day: "2026-12-21",
      limit: 3,
      remaining: 3,
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? first : second).reserve()),
    );
    expect(results.filter((r) => r.admitted)).toHaveLength(3);
    expect(
      await new SqlYouTubeSearchBudget(db, "fixture-key-one", 3, clock).read(),
    ).toMatchObject({ remaining: 0 });
    expect(await other.read()).toMatchObject({ remaining: 3 });
    expect(await other.reserve()).toMatchObject({ admitted: true });
    await other.exhaust("2026-12-21");
    expect(await other.read()).toMatchObject({ remaining: 0 });
    expect(await other.reserve()).toMatchObject({ admitted: false });
    time = new Date("2026-12-22T08:00:00Z");
    await other.exhaust(results[0]!.day);
    expect(await other.read()).toEqual({
      day: "2026-12-22",
      limit: 3,
      remaining: 3,
    });
    expect(await first.reserve()).toMatchObject({
      admitted: true,
      day: "2026-12-22",
    });
    expect(await second.read()).toMatchObject({ remaining: 2 });
    const { rows } = await db.query(
      "SELECT key_namespace, used, upstream_exhausted FROM youtube_search_daily_budget",
    );
    expect(rows).toHaveLength(3);
    expect(
      rows.every((row) => /^[a-f0-9]{64}$/.test(String(row.key_namespace))),
    ).toBe(true);
  } finally {
    await embedded.close();
  }
});
