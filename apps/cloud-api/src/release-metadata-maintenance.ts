import type { CloudDatabase } from "@research-video/db-cloud";
import { releaseMetadataFresh } from "@research-video/catalog";
import { ReleaseVideoSchema } from "@research-video/contracts";
import type { ReleaseVideoProvider } from "@research-video/providers";

type DueRow = {
  project_id: string;
  revision: number;
  video_id: string;
  fetched_at: string;
};

const BATCH_SIZE = 50;
const toIso = (value: string | Date) => new Date(value).toISOString();

/** One bounded sweep, with a rotating cursor so an unavailable first batch
 * cannot starve the rest. Every write locks the project before the release row,
 * and compares the exact snapshot (including previous refresh time). */
export class ReleaseMetadataMaintenance {
  private cursor: string | null = null;

  constructor(
    private readonly db: CloudDatabase,
    private readonly provider?: ReleaseVideoProvider,
    private readonly clock?: () => Date,
  ) {}

  private async now(): Promise<Date> {
    if (this.clock) return this.clock();
    const { rows } = await this.db.query<{ instant: string }>(
      "SELECT clock_timestamp() AS instant",
    );
    return new Date(rows[0]!.instant);
  }

  private async due(now: Date, undo: boolean, expired: boolean) {
    const id = undo ? "undo_video_id" : "video_id";
    const fetched = undo ? "undo_metadata_fetched_at" : "metadata_fetched_at";
    const { rows } = await this.db.query<DueRow>(
      `SELECT r.project_id, r.revision, r.${id} AS video_id,
          r.${fetched} AS fetched_at
        FROM project_releases r JOIN projects p ON p.id=r.project_id
        WHERE p.state IN ('active','archived') AND r.${id} IS NOT NULL
        AND ${
          expired
            ? `(r.${fetched} <= $1::timestamptz - interval '720 hours' OR r.${fetched} > $1::timestamptz)`
            : `r.${fetched} <= $1::timestamptz - interval '600 hours'
             AND r.${fetched} > $1::timestamptz - interval '720 hours'
             AND ($2::uuid IS NULL OR r.project_id > $2::uuid)`
        }
        ORDER BY r.project_id LIMIT ${BATCH_SIZE}`,
      expired ? [now.toISOString()] : [now.toISOString(), this.cursor],
    );
    return rows;
  }

  private async update(
    row: DueRow,
    undo: boolean,
    replacement?: import("@research-video/contracts").ReleaseVideo,
  ) {
    const id = undo ? "undo_video_id" : "video_id";
    const fetched = undo ? "undo_metadata_fetched_at" : "metadata_fetched_at";
    await this.db.transaction(async () => {
      const { rows } = await this.db.query<{ state: string }>(
        "SELECT state FROM projects WHERE id=$1 FOR UPDATE",
        [row.project_id],
      );
      if (!rows[0] || rows[0].state === "closed") return;
      const now = await this.now();
      // A delayed provider response may not revive metadata that expired
      // while the request was in flight.
      const fresh =
        replacement &&
        releaseMetadataFresh(toIso(row.fetched_at), now) &&
        releaseMetadataFresh(replacement.metadataFetchedAt, now) &&
        Date.parse(replacement.metadataFetchedAt) >
          Date.parse(toIso(row.fetched_at));
      if (
        replacement &&
        !fresh &&
        releaseMetadataFresh(toIso(row.fetched_at), now)
      )
        return;
      const video = fresh ? replacement : undefined;
      const values = [
        row.project_id,
        row.revision,
        row.video_id,
        toIso(row.fetched_at),
      ];
      await this.db.query(
        undo
          ? `UPDATE project_releases SET undo_video_id=NULL, undo_metadata_fetched_at=NULL
             WHERE project_id=$1 AND revision=$2 AND ${id}=$3 AND ${fetched}=$4::timestamptz`
          : `UPDATE project_releases SET video_id=$5, video_title=$6,
               video_published_at=$7, metadata_fetched_at=$8
             WHERE project_id=$1 AND revision=$2 AND ${id}=$3 AND ${fetched}=$4::timestamptz`,
        undo
          ? values
          : [
              ...values,
              video?.videoId ?? null,
              video?.title ?? null,
              video?.publishedAt ?? null,
              video?.metadataFetchedAt ?? null,
            ],
      );
    });
  }

  async expire(): Promise<void> {
    const now = await this.now();
    // Expiry needs no API key and runs before any upstream I/O.
    for (const undo of [false, true]) {
      for (const row of await this.due(now, undo, true))
        await this.update(row, undo);
    }
  }

  async sweep(): Promise<void> {
    await this.expire();
    if (!this.provider) return;
    const rows = await this.due(await this.now(), false, false);
    this.cursor = rows.length === BATCH_SIZE ? rows.at(-1)!.project_id : null;
    if (!rows.length) return;
    const ids = [...new Set(rows.map((row) => row.video_id))];
    const details = await this.provider.resolveMany(ids);
    // Validate the complete batch before making any writes. An unexpected
    // provider shape is not evidence that a video disappeared.
    for (const [id, raw] of details) {
      const video = ReleaseVideoSchema.parse(raw);
      if (!ids.includes(id) || video.videoId !== id)
        throw new Error("Invalid release metadata batch.");
    }
    for (const row of rows)
      await this.update(row, false, details.get(row.video_id));
  }
}
