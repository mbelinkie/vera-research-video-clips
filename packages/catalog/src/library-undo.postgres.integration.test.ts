import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
} from "@research-video/contracts";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { CatalogConflictError } from "./catalog-errors.ts";
import { SharedProjectCatalog } from "./index.ts";

const pgUrl = process.env.VERA681_TEST_PG_URL;

it.skipIf(!pgUrl)(
  "preserves a hide committed during stale Library Undo with the same timestamp",
  async () => {
    const url = new URL(pgUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !url.pathname.startsWith("/vera681_test_")
    )
      throw new Error("A disposable local vera681_test_ database is required.");

    let beforeDelete: (() => Promise<void>) | undefined;
    class UndoDatabase extends ConnectionAffineDatabase {
      override async query<Row extends Record<string, unknown>>(
        statement: string,
        parameters?: unknown[],
      ) {
        if (
          beforeDelete &&
          statement.startsWith("DELETE FROM library_item_hides")
        ) {
          const interleave = beforeDelete;
          beforeDelete = undefined;
          await interleave();
        }
        return super.query<Row>(statement, parameters);
      }
    }

    const options = { connectionString: pgUrl, statement_timeout: 5000 };
    const undoDb = new UndoDatabase(new Pool(options));
    const otherDb = new ConnectionAffineDatabase(new Pool(options));
    try {
      expect(
        (
          await undoDb.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
          )
        ).rows,
      ).toEqual([]);
      await runCloudMigrations(undoDb);

      const now = () => new Date(Date.UTC(2026, 0, 1));
      const catalog = new SharedProjectCatalog(
        undoDb,
        new MemoryTranscriptObjectStore(),
        now,
      );
      const other = new SharedProjectCatalog(
        otherDb,
        new MemoryTranscriptObjectStore(),
        now,
      );
      const owner = {
        userId: randomUUID(),
        externalSubject: "fixture:undo-owner",
      };
      const producer = {
        userId: randomUUID(),
        externalSubject: "fixture:undo-producer",
      };
      await catalog.registerUser(owner, "Fixture owner");
      await catalog.registerUser(producer, "Fixture producer");
      const { id: project } = await catalog.createProject(owner, {
        name: "Library Undo",
        kind: "shared",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project,
        producer.userId,
        "administrator",
      );
      const left = catalog.library;
      const right = other.library;
      const source = await left.createSource(
        owner,
        project,
        CreateSourceRequestSchema.parse({ kind: "offline" }),
      );
      const makeQuote = (text: string) =>
        left.createItem(
          owner,
          project,
          CreateItemRequestSchema.parse({
            sourceId: source.id,
            kind: "quote",
            content: { text },
          }),
        );
      const { id } = await makeQuote("Quote to hide again");
      const unrelated = await makeQuote("Unrelated quote");
      const old = await left.setItemHidden(owner, project, id, true);
      expect(old.hideId).toEqual(expect.any(String));
      const undoOld = { undoHideId: old.hideId! };
      const otherHide = await left.setItemHidden(
        owner,
        project,
        unrelated.id,
        true,
      );

      // A prior explicit Unhide creates the absent-row window.
      expect(
        (await right.setItemHidden(producer, project, id, false)).hidden,
      ).toBe(false);
      expect(
        (await left.setItemHidden(owner, project, id, false, undoOld)).hidden,
      ).toBe(false);

      let currentToken: string | null = null;
      beforeDelete = async () => {
        expect((await right.getItem(producer, project, id)).hidden).toBe(false);
        // The second connection commits before the first executes its DELETE.
        const newer = await right.setItemHidden(producer, project, id, true);
        expect(newer.hidden).toBe(true);
        expect(newer.hiddenAt).toBe(old.hiddenAt);
        expect(newer.hideId).not.toBe(old.hideId);
        currentToken = newer.hideId;
      };

      const staleResult = await left
        .setItemHidden(owner, project, id, false, undoOld)
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(await right.getItem(producer, project, id)).toMatchObject({
        hidden: true,
        hiddenAt: old.hiddenAt,
      });
      expect(staleResult).toBeInstanceOf(CatalogConflictError);
      expect(staleResult).toHaveProperty(
        "message",
        "Fixture producer hid this item again. Reload to see it.",
      );
      expect(currentToken).toEqual(expect.any(String));
      const undoCurrent = { undoHideId: currentToken! };
      expect(
        (await right.setItemHidden(producer, project, id, false, undoCurrent))
          .hidden,
      ).toBe(false);
      expect(
        (await right.setItemHidden(producer, project, id, false, undoCurrent))
          .hidden,
      ).toBe(false);
      expect(
        await right.getItem(producer, project, unrelated.id),
      ).toMatchObject({
        hidden: true,
        hiddenAt: otherHide.hiddenAt,
      });
    } finally {
      await Promise.all([undoDb.close(), otherDb.close()]);
    }
  },
);
