import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AudioAssetManifestSchema } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { CatalogNotFoundError } from "./catalog-errors.ts";
import {
  audioDigest,
  insertAudioReference,
  keepAudioAsset,
  libraryAudioObjectKey,
  readAudioPlayback,
  readAudioReference,
} from "./library-audio-assets.ts";

it("hashes exact bytes and builds deterministic project-scoped audio keys", () => {
  const project = randomUUID();
  const source = randomUUID();
  const hash = audioDigest(Buffer.from("abc"));
  expect(hash).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  expect(audioDigest(Buffer.from("abd"))).not.toBe(hash);
  expect(
    libraryAudioObjectKey(project.toUpperCase(), source.toUpperCase(), hash),
  ).toBe(`projects/${project}/library/audio/${source}/${hash}`);
  expect(libraryAudioObjectKey(randomUUID(), source, hash)).not.toBe(
    libraryAudioObjectKey(project, source, hash),
  );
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
    expect(() => libraryAudioObjectKey(bad, source, hash)).toThrow();
    expect(() => libraryAudioObjectKey(project, bad, hash)).toThrow();
    expect(() => libraryAudioObjectKey(project, source, bad)).toThrow();
  }
});

it("keeps a pinned audio version, verifies its manifest and bytes, and fails closed across projects", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const owner = randomUUID();
    const project = randomUUID();
    const other = randomUUID();
    const source = randomUUID();
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES($1,'fixture:audio','audio_owner','audio_owner')",
      [owner],
    );
    for (const id of [project, other]) {
      await db.query(
        "INSERT INTO projects(id,name,created_by) VALUES($1,'Audio fixture',$2)",
        [id, owner],
      );
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'audio')",
        [id, source],
      );
    }
    const store = new MemoryTranscriptObjectStore();
    const bytes = Uint8Array.of(0, 255, 1, 128);
    const manifest = AudioAssetManifestSchema.parse({
      durationMs: 1000,
      playbackDurationMs: 1000,
      peaks: Array(256).fill(0),
      playbackSha256: audioDigest(bytes),
      mimeType: "audio/wav",
      origin: { kind: "url" },
    });
    const kept = await keepAudioAsset(store, project, source, manifest, bytes);
    await insertAudioReference(db, project, source, kept);
    const ref = await readAudioReference(db, project, source);
    expect(ref).toEqual(kept);
    const key = libraryAudioObjectKey(project, source, manifest.playbackSha256);
    await store.put({
      key,
      bytes: Uint8Array.of(9),
      contentType: manifest.mimeType,
      sha256: manifest.playbackSha256,
    });
    expect(
      (await readAudioPlayback(store, project, source, ref)).bytes,
    ).toEqual(bytes);
    const absent = await readAudioReference(db, other, source);
    expect(absent).toBeUndefined();
    expect(await readAudioReference(db, project, randomUUID())).toBeUndefined();
    await expect(
      readAudioPlayback(store, other, source, absent),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    await expect(
      readAudioPlayback(store, other, source, ref),
    ).rejects.toMatchObject({ code: "audio_unavailable" });
    const pinned = (await store.get(key, kept.versionId))!;
    const get = vi.spyOn(store, "get");
    for (const corrupt of [
      { key: "wrong" },
      { versionId: "wrong" },
      { contentType: "audio/mpeg" },
      { sha256: "0".repeat(64) },
      { bytes: Uint8Array.of(0) },
      { bytes: Uint8Array.of(1, 255, 1, 128) },
    ]) {
      get.mockResolvedValueOnce({ ...pinned, ...corrupt });
      await expect(
        readAudioPlayback(store, project, source, ref),
      ).rejects.toMatchObject({ code: "audio_unavailable" });
    }
    get.mockRestore();
    await db.query(
      "UPDATE library_audio_assets SET mime_type='audio/mpeg' WHERE project_id=$1 AND source_id=$2",
      [project, source],
    );
    await expect(readAudioReference(db, project, source)).rejects.toMatchObject(
      { code: "audio_unavailable" },
    );
    await store.deleteVersion(key, kept.versionId);
    await expect(
      readAudioPlayback(store, project, source, ref),
    ).rejects.toMatchObject({ code: "audio_unavailable" });
  } finally {
    await db.close();
  }
});
