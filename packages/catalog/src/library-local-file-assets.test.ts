import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { CatalogNotFoundError } from "./catalog-errors.ts";
import { audioDigest } from "./library-audio-assets.ts";
import {
  keepLocalFileAsset,
  libraryLocalFileObjectKey,
  readLocalFileAsset,
} from "./library-local-file-assets.ts";

it("builds deterministic project- and role-scoped local derivative keys", () => {
  const project = randomUUID();
  const source = randomUUID();
  const hash = "a".repeat(64);
  const key = libraryLocalFileObjectKey(project, source, "thumbnail", hash);
  expect(
    libraryLocalFileObjectKey(
      project.toUpperCase(),
      source.toUpperCase(),
      "thumbnail",
      hash,
    ),
  ).toBe(`projects/${project}/library/local-files/${source}/thumbnail/${hash}`);
  expect(
    libraryLocalFileObjectKey(randomUUID(), source, "thumbnail", hash),
  ).not.toBe(key);
  expect(libraryLocalFileObjectKey(project, source, "preview", hash)).not.toBe(
    key,
  );
  expect(() =>
    libraryLocalFileObjectKey(
      project,
      source,
      "../escape" as "thumbnail",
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
      libraryLocalFileObjectKey(bad, source, "thumbnail", hash),
    ).toThrow();
    expect(() =>
      libraryLocalFileObjectKey(project, bad, "thumbnail", hash),
    ).toThrow();
    expect(() =>
      libraryLocalFileObjectKey(project, source, "thumbnail", bad),
    ).toThrow();
  }
});

it("retains both derivatives byte-identically and refuses missing, foreign and corrupted objects", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const owner = randomUUID();
    const project = randomUUID();
    const other = randomUUID();
    const source = randomUUID();
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES($1,'fixture:derivatives','asset_owner','asset_owner')",
      [owner],
    );
    for (const id of [project, other]) {
      await db.query(
        "INSERT INTO projects(id,name,created_by) VALUES($1,'Derivative fixture',$2)",
        [id, owner],
      );
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'local_video')",
        [id, source],
      );
    }
    const store = new MemoryTranscriptObjectStore();
    const bytes = Uint8Array.of(0, 255, 128, 1);
    await expect(
      keepLocalFileAsset(
        db,
        store,
        project,
        source,
        "preview",
        new Uint8Array(),
      ),
    ).rejects.toMatchObject({ code: "local_file_preview_unavailable" });
    for (const [role, mime] of [
      ["thumbnail", "image/webp"],
      ["preview", "video/mp4"],
    ] as const) {
      await keepLocalFileAsset(db, store, project, source, role, bytes);
      const pinned = await readLocalFileAsset(db, store, project, source, role);
      expect(pinned.bytes).toEqual(bytes);
      expect(pinned.contentType).toBe(mime);
      expect(pinned.key).toBe(
        libraryLocalFileObjectKey(project, source, role, audioDigest(bytes)),
      );
      await store.put({
        key: pinned.key,
        bytes: Uint8Array.of(9),
        contentType: mime,
        sha256: pinned.sha256,
      });
      expect(
        (await readLocalFileAsset(db, store, project, source, role)).bytes,
      ).toEqual(bytes);
      await expect(
        readLocalFileAsset(db, store, other, source, role),
      ).rejects.toBeInstanceOf(CatalogNotFoundError);
      await expect(
        readLocalFileAsset(db, store, project, randomUUID(), role),
      ).rejects.toBeInstanceOf(CatalogNotFoundError);
      const get = vi.spyOn(store, "getBounded");
      for (const corrupt of [
        { key: "wrong" },
        { versionId: "wrong" },
        { contentType: "image/png" },
        { sha256: "0".repeat(64) },
        { bytes: Uint8Array.of(0) },
        { bytes: Uint8Array.of(1, 255, 128, 1) },
      ]) {
        get.mockResolvedValueOnce({ ...pinned, ...corrupt });
        await expect(
          readLocalFileAsset(db, store, project, source, role),
        ).rejects.toMatchObject({ code: "local_file_preview_unavailable" });
      }
      get.mockRestore();
      await store.deleteVersion(pinned.key, pinned.versionId);
      await expect(
        readLocalFileAsset(db, store, project, source, role),
      ).rejects.toMatchObject({ code: "local_file_preview_unavailable" });
    }
  } finally {
    await db.close();
  }
});
