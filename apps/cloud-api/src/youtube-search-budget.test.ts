import { SourceSearchProviderError } from "@research-video/providers";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  asCloudDatabase,
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { expect, it, vi } from "vitest";
import {
  budgetedYouTubeSearch,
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

it.skipIf(
  !process.env.VERA50_TEST_PG_URL ||
    process.env.VERA50_TEST_PG_ALLOW_SCHEMA_CREATE !== "1",
)(
  "persists the native PostgreSQL daily budget across independent pools and reconnects",
  async () => {
    const url = process.env.VERA50_TEST_PG_URL!;
    const parsed = new URL(url);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera50_test_")
    )
      throw new Error("Test DB URL is not a safe disposable local target");
    const first = createPostgresDatabase(url);
    const second = createPostgresDatabase(url);
    let time = new Date("2026-12-22T07:59:59Z");
    const clock = () => time;
    try {
      const before = await first.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      expect(before.rows).toHaveLength(0);
      const migrations = await Promise.all([
        runCloudMigrations(first),
        runCloudMigrations(second),
      ]);
      expect(migrations.flat()).toContain("0100_youtube_search_daily_budget");
      const left = new SqlYouTubeSearchBudget(
        asCloudDatabase(first),
        "fixture-native",
        5,
        clock,
      );
      const right = new SqlYouTubeSearchBudget(
        asCloudDatabase(second),
        "fixture-native",
        5,
        clock,
      );
      const other = new SqlYouTubeSearchBudget(
        asCloudDatabase(second),
        "fixture-native-other",
        5,
        clock,
      );
      const results = await Promise.all(
        Array.from({ length: 24 }, (_, i) => (i % 2 ? left : right).reserve()),
      );
      expect(results.filter((result) => result.admitted)).toHaveLength(5);
      expect(await right.read()).toMatchObject({ remaining: 0 });
      expect(await other.read()).toMatchObject({ remaining: 5 });
      await other.reserve();
      await other.exhaust("2026-12-21");
      expect(await other.reserve()).toMatchObject({ admitted: false });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
    const restarted = createPostgresDatabase(url);
    try {
      expect(await runCloudMigrations(restarted)).toEqual([]);
      const budget = new SqlYouTubeSearchBudget(
        asCloudDatabase(restarted),
        "fixture-native-other",
        5,
        clock,
      );
      expect(await budget.read()).toMatchObject({ remaining: 0 });
      time = new Date("2026-12-22T08:00:00Z");
      expect(await budget.read()).toEqual({
        day: "2026-12-22",
        limit: 5,
        remaining: 5,
      });
      expect(await budget.reserve()).toMatchObject({ admitted: true });
    } finally {
      await restarted.close();
    }
  },
);

it("atomically reserves embedded SQL allowance across instances, persists exhaustion, isolates keys and resets days", async () => {
  const embedded = new PGlite();
  try {
    await embedded.exec(
      readFileSync(
        new URL(
          "../../../packages/db-cloud/migrations/0100_youtube_search_daily_budget.sql",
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

it("shares dispatch admission, fails closed and records upstream exhaustion on the reserved day", async () => {
  const search = vi.fn(async () => ({ candidates: [] }));
  expect(await budgetedYouTubeSearch(undefined, search)).toMatchObject({
    state: "unavailable",
  });
  expect(search).not.toHaveBeenCalled();
  const budget = {
    reserve: vi.fn(async () => ({ admitted: true, day: "2026-12-25" })),
    exhaust: vi.fn(async () => {}),
    read: vi.fn(async () => ({ day: "2026-12-26", limit: 1, remaining: 0 })),
  };
  expect(await budgetedYouTubeSearch(budget, search)).toMatchObject({
    page: { candidates: [] },
  });
  search.mockRejectedValueOnce(
    new SourceSearchProviderError("quota", "quota-limited", true),
  );
  expect(await budgetedYouTubeSearch(budget, search)).toMatchObject({
    state: "quota-limited",
  });
  expect(budget.exhaust).toHaveBeenCalledWith("2026-12-25");
  budget.reserve.mockResolvedValueOnce({ admitted: false, day: "2026-12-26" });
  expect(await budgetedYouTubeSearch(budget, search)).toMatchObject({
    state: "quota-limited",
  });
  budget.reserve.mockRejectedValueOnce(new Error("ledger down"));
  await expect(budgetedYouTubeSearch(budget, search)).rejects.toThrow(
    "ledger down",
  );
  expect(search).toHaveBeenCalledTimes(2);
});
