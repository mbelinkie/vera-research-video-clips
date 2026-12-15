import { expect, it, vi } from "vitest";
import { canonicalLinkDigest } from "@research-video/db-cloud";
import type { SqlDatabase } from "@research-video/db-cloud";
import { findArticle } from "./library-web-source.ts";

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
