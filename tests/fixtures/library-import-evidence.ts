import { createHash, randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import {
  AudioAssetManifestSchema,
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  TranscriptManifestSchema,
} from "@research-video/contracts";
import type { TranscriptObjectStore } from "@research-video/storage";
import type { CloudDatabaseInput } from "@research-video/db-cloud";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import { SharedProjectCatalog } from "../../packages/catalog/src/index.ts";
import {
  keepStillAssets,
  insertStillAssets,
} from "../../packages/catalog/src/library-still-assets.ts";
import {
  keepReferencePictureAssets,
  replaceReferencePictureRows,
} from "../../packages/catalog/src/library-reference-pictures.ts";
import {
  audioDigest,
  libraryAudioObjectKey,
  keepAudioAsset,
  insertAudioReference,
} from "../../packages/catalog/src/library-audio-assets.ts";

import {
  copyProjectPictures,
  readProjectLibrary,
} from "../../scripts/pilot-host/project-export.ts";
import { readPilotObjectReferences } from "../../scripts/pilot-object-references.ts";

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export async function verifyLibraryImportEvidence(
  db: CloudDatabaseInput,
  store: TranscriptObjectStore,
  reopen?: (
    inventory: Awaited<ReturnType<typeof readPilotObjectReferences>>,
  ) => Promise<SharedProjectCatalog>,
) {
  const catalog = new SharedProjectCatalog(db, store);
  const actor = {
    userId: randomUUID(),
    externalSubject: "fixture:import-evidence",
  };
  await catalog.registerUser(actor, "Importer");
  const origin = (await catalog.createProject(actor, { name: "Origin" })).id;
  const target = (await catalog.createProject(actor, { name: "Target" })).id;
  const third = (await catalog.createProject(actor, { name: "Third" })).id;
  const existing = (await catalog.createProject(actor, { name: "Existing" }))
    .id;
  const source = await catalog.library.createSource(
    actor,
    origin,
    CreateSourceRequestSchema.parse({
      kind: "offline",
      bibliography: {
        title: { value: "Fixture source", state: "confirmed" },
      },
      details: {},
    }),
  );
  const still = await catalog.library.createItem(
    actor,
    origin,
    CreateItemRequestSchema.parse({
      kind: "still",
      sourceId: source.id,
      content: { title: "Still" },
    }),
  );
  const quote = await catalog.library.createItem(
    actor,
    origin,
    CreateItemRequestSchema.parse({
      kind: "quote",
      sourceId: source.id,
      content: { text: "Quote" },
    }),
  );
  const picture = {
    bytes: new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    ),
    mimeType: "image/png" as const,
    width: 1,
    height: 1,
  };
  const images = { original: picture, display: picture, thumbnail: picture };
  const stillAssets = await keepStillAssets(store, origin, still.id, images);
  await insertStillAssets(db, origin, still.id, stillAssets, {
    kind: "file",
    inputSha256: digest(picture.bytes),
    altText: "Fixture still",
  });
  for (const [kind, id] of [
    ["source", source.id],
    ["quote", quote.id],
  ] as const) {
    const kept = await keepReferencePictureAssets(
      store,
      origin,
      kind,
      id,
      images,
    );
    await replaceReferencePictureRows(db, origin, kind, id, null, kept);
  }
  const audioSource = await catalog.library.createSource(
    actor,
    origin,
    CreateSourceRequestSchema.parse({
      kind: "audio",
      bibliography: { title: { value: "Audio fixture", state: "confirmed" } },
      details: { role: "speech" },
    }),
  );
  // One second of 8 kHz mono PCM WAV, generated without external media.
  const wave = Buffer.alloc(44 + 16_000);
  wave.write("RIFF");
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(16000, 40);
  const audioBytes = new Uint8Array(wave);
  const audioManifest = AudioAssetManifestSchema.parse({
    durationMs: 1000,
    playbackDurationMs: 1000,
    peaks: Array(256).fill(0),
    playbackSha256: audioDigest(audioBytes),
    mimeType: "audio/wav",
    origin: { kind: "url" },
  });
  const audioRef = await keepAudioAsset(
    store,
    origin,
    audioSource.id,
    audioManifest,
    audioBytes,
  );
  await insertAudioReference(db, origin, audioSource.id, audioRef);
  const audio = await catalog.library.createItem(
    actor,
    origin,
    CreateItemRequestSchema.parse({
      kind: "audio",
      sourceId: audioSource.id,
      content: { title: "Audio selection", startMs: 0, endMs: 1000 },
    }),
  );
  const localBytes = Uint8Array.of(7, 8, 9);
  const local = await catalog.library.publishLocalVisual(
    actor,
    origin,
    CreateSourceRequestSchema.parse({
      kind: "local_video",
      bibliography: { title: { value: "Local fixture", state: "confirmed" } },
      details: {
        localFile: {
          sha256: digest(Uint8Array.of(1, 2, 3)),
          byteSize: 3,
          format: "mp4",
        },
        durationMs: 1000,
      },
    }),
    Uint8Array.of(4, 5, 6),
    localBytes,
  );
  const localItem = await catalog.library.createItem(
    actor,
    origin,
    CreateItemRequestSchema.parse({
      kind: "clip",
      sourceId: local.id,
      content: { startMs: 0, endMs: 1000 },
    }),
  );
  const video = {
    youtubeVideoId: "M7lc1UVf-VE",
    canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    title: "Fixture video",
  };
  const clip = await catalog.createClipCandidate(
    actor,
    origin,
    CreateClipCandidateRequestSchema.parse({
      idempotencyKey: "fixture-clip",
      notes: "Fixture clip without speech evidence",
      video,
      selection: {
        selectionType: "player_time_range",
        sourceStartMs: 1000,
        sourceEndMs: 2000,
        exportStartMs: 1000,
        exportEndMs: 2000,
        origin: "manual_player",
        speechStatus: "transcript_unavailable",
      },
    }),
  );
  const seedTranscript = async (project: string, label: string) => {
    const id = randomUUID(),
      lineage = randomUUID(),
      trackId = randomUUID();
    const normalized = normalizeTranscriptFixture({
      track: {
        id: trackId,
        videoId: video.youtubeVideoId,
        language: "en",
        kind: "english",
        source: "fixture",
        provider: "fixture",
        timingPrecision: "cue",
        schemaVersion: 1,
        contentSha256: "a".repeat(64),
        version: 1,
      },
      segments: [
        {
          id: randomUUID(),
          ordinal: 0,
          startMs: 1000,
          endMs: 2000,
          text: label,
        },
      ],
    });
    const put = async (type: string, value: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      const stored = await store.put({
        key: `fixtures/${id}/${type}.json`,
        bytes,
        contentType: "application/json",
        sha256: digest(bytes),
      });
      return {
        type,
        objectKey: stored.key,
        objectVersionId: stored.versionId,
        byteSize: bytes.byteLength,
        sha256: stored.sha256,
      };
    };
    const artifacts = [await put("english-normalized", normalized)];
    const manifest = TranscriptManifestSchema.parse({
      schemaVersion: 1,
      id,
      projectId: project,
      catalogVideoId: clip.catalogVideoId,
      videoId: video.youtubeVideoId,
      lineageId: lineage,
      version: 1,
      sourceLanguage: "en",
      targetLanguage: "en",
      timingPrecision: "cue",
      provider: "fixture",
      normalizationSchemaVersion: 1,
      jobId: randomUUID(),
      createdBy: actor.userId,
      createdAt: new Date().toISOString(),
      artifacts,
    });
    const manifestObject = await put("manifest", manifest);
    await db.query(
      `INSERT INTO transcript_versions
        (id,project_id,video_id,lineage_id,version,schema_version,source_language,target_language,timing_precision,
        manifest_object_key,manifest_object_version_id,manifest_sha256,finalized_at)
        VALUES ($1,$2,$3,$4,1,1,'en','en','cue',$5,$6,$7,now())`,
      [
        id,
        project,
        clip.catalogVideoId,
        lineage,
        manifestObject.objectKey,
        manifestObject.objectVersionId,
        manifestObject.sha256,
      ],
    );
    for (const artifact of [manifestObject, ...artifacts])
      await db.query(
        `INSERT INTO transcript_artifacts(transcript_version_id,artifact_type,object_key,object_version_id,byte_size,sha256)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [
          id,
          artifact.type,
          artifact.objectKey,
          artifact.objectVersionId,
          artifact.byteSize,
          artifact.sha256,
        ],
      );
    await db.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [id, project, clip.catalogVideoId],
    );
    return { id, manifest, normalized };
  };
  const publication = await seedTranscript(origin, "Origin text");
  await catalog.addVideo(actor, existing, video, {
    automaticLocalProcessing: false,
  });
  const existingPublication = await seedTranscript(existing, "Target text");
  // Scale the native fixture to the approved 200-item request; the fast
  // embedded fixture exercises the same five evidence-bearing items.
  const selected = [still, quote, audio, clip, localItem];
  if (reopen) {
    for (let i = selected.length; i < 200; i++) {
      selected.push(
        await catalog.library.createItem(
          actor,
          origin,
          CreateItemRequestSchema.parse(
            i % 2 === 0
              ? {
                  kind: "quote",
                  sourceId: source.id,
                  content: { text: "Bulk quote " + i },
                }
              : {
                  kind: "clip",
                  sourceId: local.id,
                  content: { startMs: 0, endMs: 1000 },
                  notes: "Bulk clip " + i,
                },
          ),
        ),
      );
    }
  }
  const put = vi.spyOn(store, "put");
  const get = vi.spyOn(store, "get");
  const selections = selected.map(({ id, version }) => ({
    itemId: id,
    version,
  }));
  const request = {
    originProjectId: origin,
    operationId: randomUUID(),
    items: selections,
  };
  const [receipt, concurrent] = reopen
    ? await Promise.all([
        catalog.importLibrary(actor, target, request),
        catalog.importLibrary(actor, target, request),
      ])
    : [await catalog.importLibrary(actor, target, request), undefined];
  if (concurrent) expect(concurrent).toEqual(receipt);
  expect(await catalog.importLibrary(actor, target, request)).toEqual(receipt);
  expect(new Set(receipt.items.map((item) => item.targetItemId)).size).toBe(
    selected.length,
  );
  const preserved = await catalog.importLibrary(actor, existing, {
    originProjectId: origin,
    operationId: randomUUID(),
    items: [{ itemId: clip.id, version: clip.version }],
  });
  expect(preserved.imported).toBe(1);
  const ids = receipt.items.map((x) => ({
    itemId: x.targetItemId,
    version: 1,
  }));
  const chained = await catalog.importLibrary(actor, third, {
    originProjectId: target,
    operationId: randomUUID(),
    items: ids,
  });
  expect(put).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(receipt.imported).toBe(selected.length);
  expect(chained.imported).toBe(selected.length);
  expect(
    (await catalog.getActiveTranscript(actor, existing, clip.catalogVideoId))
      .transcriptVersionId,
  ).toBe(existingPublication.id);
  const mapping = (id: string) =>
    receipt.items.find((x) => x.originItemId === id)!.targetItemId;
  const chainedMapping = (id: string) =>
    chained.items.find((x) => x.originItemId === mapping(id))!.targetItemId;
  put.mockRestore();
  get.mockRestore();
  // Exercise the new columns and live membership lookup in the same real
  // import/backup fixture for each of the four kinds and the legacy clip.
  for (const original of [still, quote, audio, localItem, clip]) {
    const copy = await catalog.library.getItem(
      actor,
      target,
      mapping(original.id),
    );
    expect(copy.importProvenance).toMatchObject({
      originProjectId: origin,
      originProjectName: "Origin",
      originItemId: original.id,
      originVersion: original.version,
      importerDisplayName: "Importer",
      originalLoggerDisplayName: "Importer",
    });
    expect(copy.importProvenance?.originalLoggedAt).toBeTruthy();
    expect(
      await catalog.library.resolveImportOrigin(actor, target, copy.id),
    ).toMatchObject({
      projectId: target,
      itemId: copy.id,
      originProjectId: origin,
      originItemId: original.id,
      access: "member",
      currentProjectName: "Origin",
    });
  }

  const before = await readPilotObjectReferences(db);
  // A new visible version of the same bytes must not replace the exact pin.
  const audioKey = libraryAudioObjectKey(
    origin,
    audioSource.id,
    audioManifest.playbackSha256,
  );
  const newer = await store.put({
    key: audioKey,
    bytes: audioBytes,
    sha256: audioManifest.playbackSha256,
    contentType: audioManifest.mimeType,
  });
  expect(newer.versionId).not.toBe(audioRef.versionId);
  const physical = (refs: typeof before.references) =>
    [...new Set(refs.map((ref) => JSON.stringify(ref)))].sort();
  if (reopen) {
    // Native acceptance exercises the supported #286 close operation. It
    // revokes membership but deliberately retains the closed project's rows.
    const project = await catalog.getProjectSummary(actor, origin);
    const closed = await catalog.changeProjectState(actor, origin, "delete", {
      expectedVersion: project.version,
      idempotencyKey: randomUUID(),
    });
    expect(closed.state).toBe("closed");
    await expect(catalog.getOwnMembership(actor, origin)).rejects.toMatchObject(
      {
        code: "project_access_denied",
      },
    );
    await expect(
      catalog.importLibrary(actor, target, {
        ...request,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
  } else {
    // In the disposable PGlite fixture also remove the actual origin rows,
    // including the two non-cascading local source dependencies, to prove
    // independence from origin catalog records, not just access revocation.
    await db.query(
      "DELETE FROM library_local_file_assets WHERE project_id=$1",
      [origin],
    );
    await db.query(
      "DELETE FROM library_local_video_transcripts WHERE project_id=$1",
      [origin],
    );
    await db.query(
      "UPDATE project_videos SET active_transcript_version_id=NULL WHERE project_id=$1",
      [origin],
    );
    await db.query("DELETE FROM projects WHERE id=$1", [origin]);
    expect(
      (await db.query("SELECT id FROM projects WHERE id=$1", [origin])).rows,
    ).toEqual([]);
  }
  const after = await readPilotObjectReferences(db);
  expect(physical(after.references)).toEqual(physical(before.references));
  expect(after.references).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        object_key: expect.stringContaining(
          `projects/${origin}/library/audio/`,
        ),
        sha256: digest(audioBytes),
      }),
      expect.objectContaining({
        object_key: expect.stringContaining(
          `projects/${origin}/library/local-files/${local.id}/preview/`,
        ),
        sha256: digest(localBytes),
      }),
    ]),
  );
  // Export project reads the same copies, without the origin.
  for (const [project, map] of [
    [target, mapping],
    [third, chainedMapping],
  ] as const) {
    const exported = await copyProjectPictures(
      db,
      store,
      await readProjectLibrary(db, project),
      async (_path, bytes) => expect(bytes).toEqual(picture.bytes),
    );
    expect(exported.stillStatus.get(map(still.id))).toBe("kept");
    expect(exported.pictures.map(({ ownerKind }) => ownerKind).sort()).toEqual([
      "quote",
      "source",
      "still",
    ]);
    const { rows } = await db.query<{ active: string; scanned: string }>(
      `SELECT v.active_transcript_version_id AS active,s.transcript_version_id AS scanned
       FROM project_videos v JOIN project_keyword_scans s ON s.project_id=v.project_id AND s.video_id=v.video_id
       WHERE v.project_id=$1 AND s.state='queued'`,
      [project],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.scanned).toBe(rows[0]!.active);
  }
  const reader = reopen ? await reopen(after) : catalog;
  for (const original of [still, quote, audio, localItem, clip]) {
    const copy = await reader.library.getItem(
      actor,
      target,
      mapping(original.id),
    );
    expect(copy.importProvenance).toMatchObject({
      originProjectId: origin,
      originProjectName: "Origin",
      originItemId: original.id,
      importerDisplayName: "Importer",
      originalLoggerDisplayName: "Importer",
    });
    expect(copy.importProvenance?.originalLoggedAt).toBeTruthy();
    expect(
      await reader.library.resolveImportOrigin(actor, target, copy.id),
    ).toEqual({
      projectId: target,
      itemId: copy.id,
      originProjectId: origin,
      originItemId: original.id,
      originVersion: original.version,
      access: "unavailable",
    });
  }

  for (const [project, map] of [
    [target, mapping],
    [third, chainedMapping],
  ] as const) {
    const targetStill = map(still.id),
      targetQuote = map(quote.id),
      targetAudio = map(audio.id);
    const copiedQuote = await reader.library.getItem(
      actor,
      project,
      targetQuote,
    );
    const copiedAudio = await reader.library.getItem(
      actor,
      project,
      targetAudio,
    );
    expect(
      (
        await reader.library.getStillObject(
          actor,
          project,
          targetStill,
          "original",
        )
      ).bytes,
    ).toEqual(picture.bytes);
    expect(
      (
        await reader.library.getReferencePictureObject(
          actor,
          project,
          "source",
          copiedQuote.sourceId,
          "original",
        )
      ).bytes,
    ).toEqual(picture.bytes);
    expect(
      (
        await reader.library.getReferencePictureObject(
          actor,
          project,
          "quote",
          targetQuote,
          "original",
        )
      ).bytes,
    ).toEqual(picture.bytes);
    const playback = await reader.library.getAudioPlayback(
      actor,
      project,
      copiedAudio.sourceId,
    );
    expect(playback.bytes).toEqual(audioBytes);
    expect(playback.versionId).toBe(audioRef.versionId);
    const copiedLocal = await reader.library.getItem(
      actor,
      project,
      map(localItem.id),
    );
    expect(
      (
        await reader.library.getLocalFileAsset(
          actor,
          project,
          copiedLocal.sourceId,
          "preview",
        )
      ).bytes,
    ).toEqual(localBytes);
    const active = await reader.getActiveTranscript(
      actor,
      project,
      clip.catalogVideoId,
    );
    expect(active.transcriptVersionId).not.toBe(publication.id);
    expect(active.manifest).toEqual(publication.manifest);
    expect(active.publication).toEqual({
      projectId: origin,
      transcriptVersionId: publication.id,
      catalogProjectId: project,
    });
    expect(
      await reader.readPublishedEnglishTranscript(
        actor,
        project,
        video.youtubeVideoId,
      ),
    ).toEqual({
      transcriptVersionId: active.transcriptVersionId,
      transcript: publication.normalized,
    });
    expect(
      (await reader.listAuthoringClipCatalog(actor, project, { limit: 50 }))
        .clips,
    ).toContainEqual(
      expect.objectContaining({ id: map(clip.id), projectId: project }),
    );
  }
}
