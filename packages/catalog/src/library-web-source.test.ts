import { expect, it, vi } from "vitest";
import { canonicalLinkDigest } from "@research-video/db-cloud";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  articleIdentity,
  lockSourceIdentity,
  findArticle,
} from "./library-web-source.ts";

it("looks up a project-scoped digest and refuses an exact canonical mismatch", async () => {
  const projectId = "00000000-0000-4000-8000-000000000001";
  const excludeId = "00000000-0000-4000-8000-000000000002";
  const id = "00000000-0000-4000-8000-000000000003";
  const canonical = "https://example.org/article?edition=2";
  const query = vi.fn().mockResolvedValue({ rows: [{ id, canonical }] });
  const db = { query } as Pick<SqlDatabase, "query">;
  expect(await findArticle(db, projectId, canonical, excludeId)).toBe(id);
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining("project_id = $1"),
    [projectId, canonicalLinkDigest(canonical), excludeId],
  );
  query.mockResolvedValueOnce({
    rows: [{ id, canonical: "https://example.org/different" }],
  });
  await expect(findArticle(db, projectId, canonical)).rejects.toMatchObject({
    statusCode: 409,
  });
  query.mockResolvedValueOnce({ rows: [] });
  expect(await findArticle(db, projectId, canonical)).toBeUndefined();
});

it("normalizes a single trailing slash, host case and tracking keys without changing meaningful URL parts", () => {
  const canonical = "https://example.org/story?edition=2&part=a&part=b#intro";
  expect(
    articleIdentity(
      "https://EXAMPLE.org/story/?edition=2&part=a&part=b&UTM_source=x&%66bclid=1#intro",
    ),
  ).toBe(canonical);
  expect(articleIdentity(canonical)).toBe(canonical);
  for (const other of [
    canonical.replace("story", "other"),
    canonical.replace("edition=2", "edition=3"),
    canonical.replace("part=a&part=b", "part=b&part=a"),
    canonical.replace("#intro", "#end"),
    canonical.replace("story", "story%2F"),
    canonical.replace("story", "story//"),
    canonical.replace("https:", "http:"),
  ])
    expect(articleIdentity(other)).not.toBe(canonical);
  expect(articleIdentity("https://EXAMPLE.org/")).toBe("https://example.org/");
  expect(articleIdentity("https://example.org/story//")).toBe(
    "https://example.org/story//",
  );
  expect(articleIdentity("https://example.org/story?x=%20&gclid=x&x=+")).toBe(
    "https://example.org/story?x=%20&x=+",
  );
});

it("requests the project-scoped transaction advisory lock with seed 77", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const project = "00000000-0000-4000-8000-000000000001";
  await lockSourceIdentity({ query }, project);
  expect(query).toHaveBeenCalledExactlyOnceWith(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 77))",
    [project],
  );
});
