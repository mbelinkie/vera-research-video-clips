import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { CreateSourceRequestSchema } from "@research-video/contracts";
import { refreshConfirmationDigest } from "@research-video/contracts/page-revision";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

const url = process.env.VERA245_TEST_PG_URL;
it.skipIf(!url || process.env.VERA245_TEST_PG_ALLOW_SCHEMA_CREATE !== "1")(
  "serializes independent PG refresh writers without partial publication",
  async () => {
    const parsed = new URL(url!);
    const name = decodeURIComponent(parsed.pathname.slice(1));
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ||
      !/^vera245_test_[a-zA-Z0-9_]+$/u.test(name) ||
      parsed.search ||
      parsed.hash
    )
      throw new Error(
        "A disposable loopback vera245_test_ database is required",
      );
    const pools = [
      new Pool({ connectionString: url, max: 2 }),
      new Pool({ connectionString: url, max: 2 }),
    ];
    try {
      const a = new ConnectionAffineDatabase(pools[0]!);
      const b = new ConnectionAffineDatabase(pools[1]!);
      const identity = (
        await a.query(
          "SELECT current_database() AS name, inet_server_addr()::text AS address",
        )
      ).rows[0];
      if (
        identity?.name !== name ||
        !["127.0.0.1/32", "::1/128", "127.0.0.1", "::1"].includes(
          String(identity?.address),
        )
      )
        throw Error("Wrong database");
      const existing = await a.query(
        "SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' UNION ALL SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' UNION ALL SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'",
      );
      if (existing.rows.length) throw Error("An empty database is required");
      await runCloudMigrations(a);
      const store = new MemoryTranscriptObjectStore();
      const left = new SharedProjectCatalog(a, store),
        right = new SharedProjectCatalog(b, store);
      const owner = { userId: randomUUID(), externalSubject: "pg:page-owner" },
        second = { userId: randomUUID(), externalSubject: "pg:page-second" };
      await left.registerUser(owner, "Owner");
      await left.registerUser(second, "Second");
      const project = await left.createProject(owner, {
        name: "PG Page race",
        kind: "shared",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        project.id,
        second.userId,
        "researcher",
      );
      const source = await left.library.createSource(
        owner,
        project.id,
        CreateSourceRequestSchema.parse({
          kind: "web_page",
          bibliography: {
            url: { value: "https://example.org/pg-page", state: "confirmed" },
          },
        }),
      );
      const raster = {
        bytes: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
          "base64",
        ),
        width: 1,
        height: 1,
        intendedPageExtent: true as const,
      };
      const capture = await left.library.retainPageCapture(
        owner,
        project.id,
        source.id,
        source.version,
        raster,
      );
      const page = await left.library.createPage(owner, project.id, source.id, {
        expectedSourceVersion: source.version,
        capture,
        idempotencyKey: "create",
      });
      const next = await left.library.retainPageCapture(
        owner,
        project.id,
        source.id,
        source.version,
        raster,
      );
      const prep = {
        expectedSourceVersion: source.version,
        expected: page.head,
        capture: next,
      };
      const replacement = await right.library.retainPageCapture(
        second,
        project.id,
        source.id,
        source.version,
        raster,
      );
      const pendingRows = async () =>
        (
          await a.query<{ capture_id: string }>(
            "SELECT capture_id FROM library_page_pending_captures WHERE project_id=$1 AND page_id=$2",
            [project.id, page.id],
          )
        ).rows;
      const attached = await Promise.all([
        left.library.setPendingPageCapture(owner, project.id, page.id, prep),
        right.library.setPendingPageCapture(second, project.id, page.id, {
          ...prep,
          capture: replacement,
        }),
      ]);
      expect(attached.map((item) => item.pendingCapture?.capture)).toEqual([
        next,
        replacement,
      ]);
      const current = await right.library.getPage(second, project.id, page.id);
      const winner = current.pendingCapture?.capture;
      expect([next, replacement]).toContainEqual(winner);
      expect(current).toEqual({
        ...page,
        pendingCapture: current.pendingCapture,
      });
      expect(await pendingRows()).toEqual([{ capture_id: winner!.captureId }]);
      const loser = winner!.captureId === next.captureId ? replacement : next;
      await expect(
        left.library.discardPendingPageCapture(owner, project.id, page.id, {
          expected: page.head,
          captureId: loser.captureId,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      // If discard wins the lock it removes only the old pointer; if replacement
      // wins, the old-ID discard must conflict. Neither order may lose the new one.
      const [replaceResult, keepResult] = await Promise.allSettled([
        right.library.setPendingPageCapture(second, project.id, page.id, {
          ...prep,
          capture: loser,
        }),
        left.library.discardPendingPageCapture(owner, project.id, page.id, {
          expected: page.head,
          captureId: winner!.captureId,
        }),
      ]);
      expect(replaceResult.status).toBe("fulfilled");
      if (keepResult.status === "rejected")
        expect(keepResult.reason).toMatchObject({ statusCode: 409 });
      else expect(keepResult.value).toEqual(page);
      expect(await pendingRows()).toEqual([{ capture_id: loser.captureId }]);
      expect(
        (await left.library.getPage(owner, project.id, page.id)).pendingCapture
          ?.capture,
      ).toEqual(loser);
      expect(
        await right.library.discardPendingPageCapture(
          second,
          project.id,
          page.id,
          {
            expected: page.head,
            captureId: loser.captureId,
          },
        ),
      ).toEqual(page);
      expect(await pendingRows()).toEqual([]);
      expect(await left.library.getPage(owner, project.id, page.id)).toEqual(
        page,
      );
      expect(
        await right.library.getPageRevision(
          second,
          project.id,
          page.id,
          1,
          page.head.revisionHash,
        ),
      ).toEqual(page.revision);
      expect(
        Buffer.from(
          (
            await right.library.getPageRaster(
              second,
              project.id,
              page.id,
              1,
              page.head.revisionHash,
            )
          ).bytes,
        ),
      ).toEqual(raster.bytes);
      expect(
        (
          await a.query(
            "SELECT revision::text AS revision FROM library_page_revisions WHERE page_id=$1",
            [page.id],
          )
        ).rows,
      ).toEqual([{ revision: "1" }]);
      // The existing independent reviewed-refresh race must still publish once.
      const [x, y] = await Promise.all([
        left.library.preparePageRefresh(owner, project.id, page.id, prep),
        right.library.preparePageRefresh(second, project.id, page.id, prep),
      ]);
      const command = (review: typeof x) => ({
        action: "save" as const,
        ...prep,
        reviewId: review.reviewId,
        decisions: [],
        confirmationDigest: refreshConfirmationDigest(review.review, []),
        idempotencyKey: "refresh",
      });
      const results = await Promise.allSettled([
        left.library.refreshPage(owner, project.id, page.id, command(x)),
        right.library.refreshPage(second, project.id, page.id, command(y)),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(
        (await right.library.getPage(second, project.id, page.id)).head
          .revision,
      ).toBe(2);
      expect(
        (
          await a.query(
            "SELECT revision FROM library_page_revisions WHERE page_id=$1",
            [page.id],
          )
        ).rows,
      ).toHaveLength(2);
      expect(
        (
          await a.query(
            "SELECT retry_key FROM library_page_receipts WHERE page_id=$1 AND operation='refresh'",
            [page.id],
          )
        ).rows,
      ).toHaveLength(1);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  },
  120_000,
);
