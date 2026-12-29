import { randomUUID } from "node:crypto";
import type { CloudDatabase } from "@research-video/db-cloud";
import {
  YouTubeCommentSchema,
  YouTubeCommentCardSchema,
  type YouTubeComment,
  type YouTubeCommentCard,
} from "@research-video/contracts";
import { searchQuotaDay } from "./youtube-search-budget.ts";

const HOUR = 3600000;
export function freshComments(comments: YouTubeComment[], now: Date) {
  const seen = new Set<string>();
  return comments
    .filter((comment) => {
      const age = now.getTime() - Date.parse(comment.publishedAt);
      if (!(age >= 0 && age < HOUR) || seen.has(comment.id)) return false;
      seen.add(comment.id);
      return true;
    })
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

/** A video past one page has at least this many besides the one shown. The card
 * says "99+ more" for it, because one page can't give the exact number. */
const PAST_ONE_PAGE = 100;
function moreCount(others: number, stored: number, moreUnread: boolean) {
  // Newest first: once any stored comment has aged out, so has all unread.
  return moreUnread && others + 1 === stored
    ? Math.max(others, PAST_ONE_PAGE)
    : others;
}

type Page = {
  comments: YouTubeComment[];
  exhausted?: boolean;
  /** YouTube has older comments than this page. */
  hasMore?: boolean;
};
export type CommentReader = (videoId: string) => Promise<Page>;

// The API supplies top-level comment snippets. Never interpret text as HTML.
export function youtubeCommentReader(
  key: string,
  fetcher = fetch,
): CommentReader {
  return async (videoId) => {
    const url = new URL("https://www.googleapis.com/youtube/v3/commentThreads");
    url.search = new URLSearchParams({
      key,
      videoId,
      part: "snippet",
      order: "time",
      maxResults: "100",
      textFormat: "plainText",
    }).toString();
    const response = await fetcher(url, { signal: AbortSignal.timeout(10000) });
    const data = await response.json();
    if (!response.ok) {
      return {
        comments: [],
        exhausted:
          data?.error?.errors?.some(
            (error: { reason?: string }) =>
              error.reason === "quotaExceeded" ||
              error.reason === "dailyLimitExceeded",
          ) === true,
      };
    }
    if (!Array.isArray(data.items)) return { comments: [] };
    const comments: YouTubeComment[] = [];
    for (const thread of data.items) {
      const top = thread?.snippet?.topLevelComment;
      const snippet = top?.snippet;
      const avatar =
        typeof snippet?.authorProfileImageUrl === "string" &&
        snippet.authorProfileImageUrl.startsWith("https://")
          ? snippet.authorProfileImageUrl
          : undefined;
      const parsed = YouTubeCommentSchema.safeParse({
        id: top?.id,
        author: snippet?.authorDisplayName,
        text: snippet?.textDisplay,
        avatar,
        publishedAt: snippet?.publishedAt,
      });
      if (parsed.success) comments.push(parsed.data);
    }
    return {
      comments,
      hasMore:
        typeof data.nextPageToken === "string" && data.nextPageToken !== "",
    };
  };
}

export class YouTubeComments {
  constructor(
    private readonly db: CloudDatabase,
    private readonly reader?: CommentReader,
    private readonly clock = () => new Date(),
  ) {}

  /** Without a YouTube key nothing is ever checked, so nothing is offered. */
  get available() {
    return this.reader !== undefined;
  }

  async preference(userId: string) {
    const { rows } = await this.db.query<{ enabled: boolean }>(
      "SELECT enabled FROM youtube_comment_preferences WHERE user_id=$1",
      [userId],
    );
    return { enabled: rows[0]?.enabled ?? true };
  }

  async setPreference(userId: string, enabled: boolean) {
    await this.db.query(
      `INSERT INTO youtube_comment_preferences(user_id,enabled) VALUES($1,$2)
       ON CONFLICT(user_id) DO UPDATE SET enabled=EXCLUDED.enabled,
         reservation_id=CASE WHEN EXCLUDED.enabled THEN youtube_comment_preferences.reservation_id ELSE NULL END,
         reserved_video_id=CASE WHEN EXCLUDED.enabled THEN youtube_comment_preferences.reserved_video_id ELSE NULL END,
         reserved_comment_id=CASE WHEN EXCLUDED.enabled THEN youtube_comment_preferences.reserved_comment_id ELSE NULL END,
         reserved_published_at=CASE WHEN EXCLUDED.enabled THEN youtube_comment_preferences.reserved_published_at ELSE NULL END`,
      [userId, enabled],
    );
    return { enabled };
  }

  // Global one-hour reservation per video, before contacting YouTube.
  async sweep() {
    const now = this.clock();
    const stamp = now.toISOString();
    const day = searchQuotaDay(now);
    await this.db.query(
      "DELETE FROM youtube_comment_checks WHERE checked_at <= $1::timestamptz - interval '1 hour'",
      [stamp],
    );
    await this.db.query(
      "DELETE FROM youtube_comment_daily_budget WHERE quota_day < $1::date - 2",
      [day],
    );
    await this.db.query(
      `UPDATE youtube_comment_preferences SET reservation_id=NULL,reserved_video_id=NULL,
         reserved_comment_id=NULL,reserved_published_at=NULL
       WHERE reserved_published_at <= $1::timestamptz - interval '1 hour'`,
      [stamp],
    );
    if (!this.reader) return;
    const { rows } = await this.db.query<{ video_id: string }>(
      `SELECT DISTINCT r.video_id FROM project_releases r JOIN projects p ON p.id=r.project_id
       WHERE r.released AND p.state IN ('active','archived') AND r.video_id IS NOT NULL
       AND r.metadata_fetched_at > $1::timestamptz - interval '30 days'
       AND r.metadata_fetched_at <= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM youtube_comment_checks c WHERE c.video_id=r.video_id)
       ORDER BY r.video_id LIMIT 50`,
      [stamp],
    );
    for (const row of rows) {
      const attempted = this.clock().toISOString();
      const quotaDay = searchQuotaDay(new Date(attempted));
      const reserved = await this.db.transaction(async () => {
        await this.db.query(
          `INSERT INTO youtube_comment_daily_budget(quota_day,used) VALUES($1,0)
           ON CONFLICT(quota_day) DO NOTHING`,
          [quotaDay],
        );
        const { rows: allowance } = await this.db.query<{
          used: number;
          exhausted: boolean;
        }>(
          "SELECT used,exhausted FROM youtube_comment_daily_budget WHERE quota_day=$1 FOR UPDATE",
          [quotaDay],
        );
        if (
          !allowance[0] ||
          allowance[0].exhausted ||
          allowance[0].used >= 10000
        )
          return "exhausted";
        const claim = await this.db.query(
          `INSERT INTO youtube_comment_checks(video_id,checked_at) VALUES($1,$2)
           ON CONFLICT(video_id) DO NOTHING RETURNING video_id`,
          [row.video_id, attempted],
        );
        if (!claim.rows.length) return "duplicate";
        await this.db.query(
          "UPDATE youtube_comment_daily_budget SET used=used+1 WHERE quota_day=$1",
          [quotaDay],
        );
        return "reserved";
      });
      if (reserved === "exhausted") break;
      if (reserved !== "reserved") continue;
      let page: Page;
      try {
        page = await this.reader(row.video_id);
      } catch {
        continue;
      }
      if (page.exhausted) {
        await this.db.query(
          "UPDATE youtube_comment_daily_budget SET exhausted=true WHERE quota_day=$1",
          [quotaDay],
        );
        break;
      }
      const read = this.clock();
      const fresh = freshComments(page.comments, read);
      const pageIsFresh = page.comments.every(
        (comment) => read.getTime() - Date.parse(comment.publishedAt) < HOUR,
      );
      await this.db.query(
        "UPDATE youtube_comment_checks SET comments=$3::jsonb,more_unread=$4 WHERE video_id=$1 AND checked_at=$2",
        [
          row.video_id,
          attempted,
          JSON.stringify(fresh),
          page.hasMore === true && fresh.length > 0 && pageIsFresh,
        ],
      );
    }
  }

  async claim(userId: string): Promise<YouTubeCommentCard | null> {
    return this.db.transaction(async () => {
      await this.db.query(
        "INSERT INTO youtube_comment_preferences(user_id) VALUES($1) ON CONFLICT DO NOTHING",
        [userId],
      );
      const { rows: prefs } = await this.db.query<{
        enabled: boolean;
        last_shown_at: string | Date | null;
        guidance_shown: boolean;
        reserved_published_at: string | Date | null;
      }>(
        "SELECT enabled,last_shown_at,guidance_shown,reserved_published_at FROM youtube_comment_preferences WHERE user_id=$1 FOR UPDATE",
        [userId],
      );
      const now = this.clock();
      const pref = prefs[0]!;
      if (
        !pref.enabled ||
        (pref.reserved_published_at &&
          now.getTime() - new Date(pref.reserved_published_at).getTime() <
            HOUR) ||
        (pref.last_shown_at &&
          now.getTime() - new Date(pref.last_shown_at).getTime() < HOUR)
      )
        return null;
      // Actual member only (including archived projects); no administrator bypass.
      const { rows } = await this.db.query<{
        video_id: string;
        video_title: string;
        comments: unknown;
        more_unread: boolean;
      }>(
        `SELECT DISTINCT ON (r.video_id) r.video_id,r.video_title,c.comments,c.more_unread
         FROM project_releases r JOIN projects p ON p.id=r.project_id
         JOIN project_members m ON m.project_id=p.id AND m.user_id=$1
         JOIN youtube_comment_checks c ON c.video_id=r.video_id
         WHERE r.released AND p.state IN ('active','archived')
         AND r.metadata_fetched_at > $2::timestamptz - interval '30 days'
         AND r.metadata_fetched_at <= $2::timestamptz
         AND c.checked_at > $2::timestamptz - interval '1 hour'
         ORDER BY r.video_id,r.metadata_fetched_at DESC,r.project_id`,
        [userId, now.toISOString()],
      );
      let card: YouTubeCommentCard | null = null;
      for (const row of rows) {
        const parsed = YouTubeCommentSchema.array().safeParse(row.comments);
        if (!parsed.success) continue;
        const [comment, ...more] = freshComments(parsed.data, now);
        if (
          !comment ||
          (card &&
            Date.parse(card.comment.publishedAt) >=
              Date.parse(comment.publishedAt))
        )
          continue;
        card = YouTubeCommentCardSchema.parse({
          reservationId: randomUUID(),
          videoId: row.video_id,
          title: row.video_title,
          comment,
          more: moreCount(more.length, parsed.data.length, row.more_unread),
          faces: more
            .slice(0, 3)
            .map(({ author, avatar }) => ({ author, avatar })),
          showGuidance: !pref.guidance_shown,
        });
      }
      if (card)
        await this.db.query(
          `UPDATE youtube_comment_preferences
           SET reservation_id=$2,reserved_video_id=$3,reserved_comment_id=$4,reserved_published_at=$5
           WHERE user_id=$1`,
          [
            userId,
            card.reservationId,
            card.videoId,
            card.comment.id,
            card.comment.publishedAt,
          ],
        );
      return card;
    });
  }

  /** Consume the exact reservation immediately before presentation. A waiting
   * tab cannot show it after expiry, opt-out, release undo or membership loss.
   * Rate limiting starts here, not when the earlier reservation was obtained. */
  async present(
    userId: string,
    reservationId: string,
  ): Promise<YouTubeCommentCard | null> {
    return this.db.transaction(async () => {
      const { rows } = await this.db.query<{
        enabled: boolean;
        last_shown_at: string | Date | null;
        guidance_shown: boolean;
        reserved_video_id: string;
        reserved_comment_id: string;
        reserved_published_at: string | Date;
      }>(
        `SELECT enabled,last_shown_at,guidance_shown,reserved_video_id,reserved_comment_id,reserved_published_at
          FROM youtube_comment_preferences WHERE user_id=$1 AND reservation_id=$2 FOR UPDATE`,
        [userId, reservationId],
      );
      const pref = rows[0];
      if (!pref) return null;
      const now = this.clock();
      const age =
        now.getTime() - new Date(pref.reserved_published_at).getTime();
      const eligible =
        pref.enabled &&
        age >= 0 &&
        age < HOUR &&
        (!pref.last_shown_at ||
          now.getTime() - new Date(pref.last_shown_at).getTime() >= HOUR);
      if (eligible) {
        const result = await this.db.query<{
          comments: unknown;
          more_unread: boolean;
          video_title: string;
        }>(
          `SELECT c.comments,c.more_unread,r.video_title FROM youtube_comment_checks c
            JOIN project_releases r ON r.video_id=c.video_id
            JOIN projects p ON p.id=r.project_id
            JOIN project_members m ON m.project_id=p.id AND m.user_id=$1
            WHERE c.video_id=$2 AND c.checked_at > $3::timestamptz - interval '1 hour'
              AND r.released AND p.state IN ('active','archived')
              AND r.metadata_fetched_at > $3::timestamptz - interval '30 days'
              AND r.metadata_fetched_at <= $3::timestamptz
            ORDER BY r.metadata_fetched_at DESC,r.project_id LIMIT 1`,
          [userId, pref.reserved_video_id, now.toISOString()],
        );
        const row = result.rows[0];
        const parsed = YouTubeCommentSchema.array().safeParse(row?.comments);
        const stored = parsed.success ? parsed.data : [];
        const fresh = freshComments(stored, now);
        const comment = fresh.find(
          (item) => item.id === pref.reserved_comment_id,
        );
        if (row && comment) {
          const others = fresh.filter((item) => item.id !== comment.id);
          const card = YouTubeCommentCardSchema.parse({
            reservationId,
            videoId: pref.reserved_video_id,
            title: row.video_title,
            comment,
            more: moreCount(others.length, stored.length, row.more_unread),
            faces: others
              .slice(0, 3)
              .map(({ author, avatar }) => ({ author, avatar })),
            showGuidance: !pref.guidance_shown,
          });
          await this.db.query(
            `UPDATE youtube_comment_preferences SET last_shown_at=$2,
            reservation_id=NULL,reserved_video_id=NULL,reserved_comment_id=NULL,reserved_published_at=NULL
            WHERE user_id=$1`,
            [userId, now.toISOString()],
          );
          return card;
        }
      }
      await this.db.query(
        `UPDATE youtube_comment_preferences SET
        reservation_id=NULL,reserved_video_id=NULL,reserved_comment_id=NULL,reserved_published_at=NULL
        WHERE user_id=$1`,
        [userId],
      );
      return null;
    });
  }

  async claimGuidance(userId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE youtube_comment_preferences SET guidance_shown=true
       WHERE user_id=$1 AND enabled AND NOT guidance_shown AND last_shown_at IS NOT NULL
       RETURNING user_id`,
      [userId],
    );
    return rows.length === 1;
  }
}
