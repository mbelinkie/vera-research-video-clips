import { createHash } from "node:crypto";
import type { SourceKeywordHitsPage } from "@research-video/contracts";

export function keywordPageDelta(
  page: SourceKeywordHitsPage,
  known: string[] | undefined,
) {
  if (known === undefined) return page;
  return {
    ...page,
    rows: page.rows.map((row) => {
      const revision = createHash("sha256")
        .update(JSON.stringify(row))
        .digest("hex");
      return {
        id: row.source.id,
        revision,
        ...(known.includes(revision) ? {} : { row }),
      };
    }),
  };
}
