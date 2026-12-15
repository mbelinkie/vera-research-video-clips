import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";
import {
  assertReferencePictureOwner,
  checkReferencePictureRevision,
  keepReferencePictureAssets,
  referencePictureKey,
  replaceReferencePictureRows,
} from "./library-reference-pictures.ts";

it("builds deterministic reference picture keys scoped to project, owner, revision and role", () => {
  const project = randomUUID();
  const owner = randomUUID();
  const revision = randomUUID();
  const hash = "a".repeat(64);
  const key = referencePictureKey(
    project,
    "source",
    owner,
    revision,
    "original",
    hash,
  );
  expect(
    referencePictureKey(
      project.toUpperCase(),
      "source",
      owner.toUpperCase(),
      revision.toUpperCase(),
      "original",
      hash,
    ),
  ).toBe(
    `projects/${project}/library/reference-pictures/source/${owner}/${revision}/original/${hash}`,
  );
  expect(
    referencePictureKey(
      randomUUID(),
      "source",
      owner,
      revision,
      "original",
      hash,
    ),
  ).not.toBe(key);
  expect(
    referencePictureKey(project, "quote", owner, revision, "original", hash),
  ).not.toBe(key);
  expect(
    referencePictureKey(
      project,
      "source",
      randomUUID(),
      revision,
      "original",
      hash,
    ),
  ).not.toBe(key);
  expect(
    referencePictureKey(
      project,
      "source",
      owner,
      randomUUID(),
      "original",
      hash,
    ),
  ).not.toBe(key);
  expect(
    referencePictureKey(project, "source", owner, revision, "thumbnail", hash),
  ).not.toBe(key);
  expect(() =>
    referencePictureKey(
      project,
      "../escape" as "source",
      owner,
      revision,
      "original",
      hash,
    ),
  ).toThrow();
  expect(() =>
    referencePictureKey(
      project,
      "source",
      owner,
      revision,
      "../escape" as "original",
      hash,
    ),
  ).toThrow();
  for (const bad of [
    "../escape",
    "a/b",
    "..",
    "a\\b",
    "",
    "%2e%2e",
    project.slice(0, -1) + "/",
    project + "\n",
    hash.slice(0, -1) + "/",
    hash + "\n",
  ]) {
    expect(() =>
      referencePictureKey(bad, "source", owner, revision, "original", hash),
    ).toThrow();
    expect(() =>
      referencePictureKey(project, "source", bad, revision, "original", hash),
    ).toThrow();
    expect(() =>
      referencePictureKey(project, "source", owner, bad, "original", hash),
    ).toThrow();
    expect(() =>
      referencePictureKey(project, "source", owner, revision, "original", bad),
    ).toThrow();
  }
});

it("admits only matching offline sources and quotes and refuses stale or foreign revisions", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const user = randomUUID();
    const project = randomUUID();
    const other = randomUUID();
    const offline = randomUUID();
    const web = randomUUID();
    const quote = randomUUID();
    const still = randomUUID();
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES($1,'fixture:reference','picture_owner','picture_owner')",
      [user],
    );
    for (const id of [project, other]) {
      await db.query(
        "INSERT INTO projects(id,name,created_by) VALUES($1,'Picture fixture',$2)",
        [id, user],
      );
    }
    await db.query(
      "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'offline'),($1,$3,'web_page'),($4,$2,'offline')",
      [project, offline, web, other],
    );
    await db.query(
      "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'quote','{\"text\":\"fixture\"}',$4),($5,$2,$3,'still','{\"title\":\"fixture\"}',$4)",
      [quote, project, offline, user, still],
    );
    await expect(
      assertReferencePictureOwner(db, project, "source", offline),
    ).resolves.toBeUndefined();
    await expect(
      assertReferencePictureOwner(db, project, "quote", quote),
    ).resolves.toBeUndefined();
    await expect(
      assertReferencePictureOwner(db, project, "source", web),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    await expect(
      assertReferencePictureOwner(db, project, "quote", still),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    await expect(
      assertReferencePictureOwner(db, project, "source", quote),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    await expect(
      assertReferencePictureOwner(db, other, "quote", quote),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    await expect(
      assertReferencePictureOwner(db, other, "source", web),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    const image = {
      bytes: Uint8Array.of(0, 1, 255),
      mimeType: "image/png" as const,
      width: 1,
      height: 1,
    };
    const store = new MemoryTranscriptObjectStore();
    for (const [kind, owner] of [
      ["source", offline],
      ["quote", quote],
    ] as const) {
      await expect(
        checkReferencePictureRevision(db, project, kind, owner, null),
      ).resolves.toBeUndefined();
      const first = await keepReferencePictureAssets(
        store,
        project,
        kind,
        owner,
        { original: image, display: image, thumbnail: image },
      );
      await db.transaction(async (tx) => {
        await assertReferencePictureOwner(tx, project, kind, owner, true);
        await replaceReferencePictureRows(
          tx,
          project,
          kind,
          owner,
          null,
          first,
        );
      });
      await expect(
        checkReferencePictureRevision(
          db,
          project,
          kind,
          owner,
          first.revisionId,
        ),
      ).resolves.toBeUndefined();
      await expect(
        checkReferencePictureRevision(db, project, kind, owner, null),
      ).rejects.toBeInstanceOf(CatalogConflictError);
      await expect(
        checkReferencePictureRevision(db, project, kind, owner, randomUUID()),
      ).rejects.toBeInstanceOf(CatalogConflictError);
      await expect(
        checkReferencePictureRevision(db, other, kind, owner, first.revisionId),
      ).rejects.toBeInstanceOf(CatalogConflictError);
      const second = await keepReferencePictureAssets(
        store,
        project,
        kind,
        owner,
        { original: image, display: image, thumbnail: image },
      );
      await db.transaction(async (tx) => {
        await assertReferencePictureOwner(tx, project, kind, owner, true);
        await replaceReferencePictureRows(
          tx,
          project,
          kind,
          owner,
          first.revisionId,
          second,
        );
      });
      await expect(
        checkReferencePictureRevision(
          db,
          project,
          kind,
          owner,
          first.revisionId,
        ),
      ).rejects.toBeInstanceOf(CatalogConflictError);
      await expect(
        checkReferencePictureRevision(
          db,
          project,
          kind,
          owner,
          second.revisionId,
        ),
      ).resolves.toBeUndefined();
    }
  } finally {
    await db.close();
  }
});
