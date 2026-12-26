import {
  SourceSearchProviderError,
  type SourceSearchPage,
} from "@research-video/providers";
import { createHash } from "node:crypto";
import type { CloudDatabase } from "@research-video/db-cloud";
import type { YouTubeSearchBudget } from "@research-video/contracts";

const pacificDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function searchQuotaDay(now: Date): string {
  const parts = pacificDay.formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)!.value;
  return [get("year"), get("month"), get("day")].join("-");
}

type BudgetRow = { used: number; upstream_exhausted: boolean };

export interface SearchBudget {
  read(): Promise<YouTubeSearchBudget>;
  reserve(): Promise<{ admitted: boolean; day: string }>;
  exhaust(day: string): Promise<void>;
}

/** One durable ledger per upstream key, shared by every authorized project. */
export class SqlYouTubeSearchBudget implements SearchBudget {
  private readonly namespace: string;

  constructor(
    private readonly db: CloudDatabase,
    apiKey: string,
    private readonly limit: number,
    private readonly now = () => new Date(),
  ) {
    if (
      !apiKey.trim() ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 2147483647
    )
      throw new Error("Invalid YouTube search budget configuration.");
    this.namespace = createHash("sha256").update(apiKey.trim()).digest("hex");
  }

  async read(): Promise<YouTubeSearchBudget> {
    const day = searchQuotaDay(this.now());
    const { rows } = await this.db.query<BudgetRow>(
      "SELECT used, upstream_exhausted FROM youtube_search_daily_budget WHERE key_namespace = $1 AND quota_day = $2::date",
      [this.namespace, day],
    );
    const row = rows[0];
    return {
      day,
      limit: this.limit,
      remaining: row?.upstream_exhausted
        ? 0
        : Math.max(0, this.limit - (row?.used ?? 0)),
    };
  }

  async reserve() {
    const day = searchQuotaDay(this.now());
    // Atomic even across independent processes; never refund an attempted call.
    const { rows } = await this.db.query<BudgetRow>(
      `INSERT INTO youtube_search_daily_budget (key_namespace, quota_day, used)
       VALUES ($1, $2::date, 1)
       ON CONFLICT (key_namespace, quota_day) DO UPDATE
       SET used = youtube_search_daily_budget.used + 1
       WHERE NOT youtube_search_daily_budget.upstream_exhausted
       AND youtube_search_daily_budget.used < $3
       RETURNING used, upstream_exhausted`,
      [this.namespace, day, this.limit],
    );
    return { admitted: rows.length === 1, day };
  }

  async exhaust(day: string) {
    await this.db.query(
      `INSERT INTO youtube_search_daily_budget (key_namespace, quota_day, used, upstream_exhausted)
       VALUES ($1, $2::date, 0, true)
       ON CONFLICT (key_namespace, quota_day) DO UPDATE SET upstream_exhausted = true`,
      [this.namespace, day],
    );
  }
}

/** Shared admission and upstream exhaustion accounting for all search surfaces.
 * Ledger errors remain outside provider failure handling. */
export async function budgetedYouTubeSearch(
  budget: SearchBudget | undefined,
  search: () => Promise<SourceSearchPage>,
): Promise<
  | { page: SourceSearchPage }
  | { state: SourceSearchProviderError["state"]; explanation: string }
> {
  const reservation = await budget?.reserve();
  if (!reservation)
    return {
      state: "unavailable" as const,
      explanation: "YouTube search budget is unavailable.",
    };
  if (!reservation.admitted)
    return {
      state: "quota-limited" as const,
      explanation: "The team daily YouTube search limit has been reached.",
    };
  let page;
  try {
    page = await search();
  } catch (error) {
    if (error instanceof SourceSearchProviderError) {
      if (error.dailyQuotaExhausted) await budget!.exhaust(reservation.day);
      return { state: error.state, explanation: error.message };
    }
    return {
      state: "failed" as const,
      explanation: "YouTube search failed. Try again.",
    };
  }
  if (page.dailyQuotaExhausted) await budget!.exhaust(reservation.day);
  return { page };
}
