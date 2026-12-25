import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  AudioAssetManifestSchema,
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  TranscriptManifestSchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import { keepStillAssets, insertStillAssets } from "./library-still-assets.ts";
import {
  keepReferencePictureAssets,
  replaceReferencePictureRows,
} from "./library-reference-pictures.ts";
import {
  audioDigest,
  keepAudioAsset,
  insertAudioReference,
} from "./library-audio-assets.ts";

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

it("retains exact still, picture, audio and transcript publications without storage I/O during import; preserves target active transcript and supports chained copies", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const store = new MemoryTranscriptObjectStore();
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
      bytes: Uint8Array.of(1, 2, 3),
      mimeType: "image/png" as const,
      width: 4,
      height: 2,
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
    const audioBytes = Uint8Array.of(0, 255, 1, 128);
    const audioManifest = AudioAssetManifestSchema.parse({
      durationMs: 1000,
      playbackDurationMs: 1000,
      peaks: Array(256).fill(0),
      playbackSha256: audioDigest(audioBytes),
      mimeType: "audio/wav",
      origin: { kind: "url" },
    });
    await insertAudioReference(
      db,
      origin,
      audioSource.id,
      await keepAudioAsset(
        store,
        origin,
        audioSource.id,
        audioManifest,
        audioBytes,
      ),
    );
    const audio = await catalog.library.createItem(
      actor,
      origin,
      CreateItemRequestSchema.parse({
        kind: "audio",
        sourceId: audioSource.id,
        content: { title: "Audio selection", startMs: 0, endMs: 1000 },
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
    const put = vi.spyOn(store, "put");
    const get = vi.spyOn(store, "get");
    const selections = [still, quote, audio, clip].map(({ id, version }) => ({
      itemId: id,
      version,
    }));
    const receipt = await catalog.importLibrary(actor, target, {
      originProjectId: origin,
      operationId: randomUUID(),
      items: selections,
    });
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
    expect(receipt.imported).toBe(4);
    expect(chained.imported).toBe(4);
    expect(
      (await catalog.getActiveTranscript(actor, existing, clip.catalogVideoId))
        .transcriptVersionId,
    ).toBe(existingPublication.id);
    const mapping = (id: string) =>
      receipt.items.find((x) => x.originItemId === id)!.targetItemId;
    const chainedMapping = (id: string) =>
      chained.items.find((x) => x.originItemId === mapping(id))!.targetItemId;
    // Remove only fixture origin rows, leaving physical published objects retained.
    await db.query(
      "UPDATE project_videos SET active_transcript_version_id=NULL WHERE project_id=$1",
      [origin],
    );
    await db.query("DELETE FROM transcript_versions WHERE project_id=$1", [
      origin,
    ]);
    await db.query("DELETE FROM library_items WHERE project_id=$1", [origin]);
    await db.query(
      "DELETE FROM library_sources WHERE project_id=$1 AND id=ANY($2::uuid[])",
      [origin, [source.id, audioSource.id]],
    );
    for (const [project, map] of [
      [target, mapping],
      [third, chainedMapping],
    ] as const) {
      const targetStill = map(still.id),
        targetQuote = map(quote.id),
        targetAudio = map(audio.id);
      const copiedQuote = await catalog.library.getItem(
        actor,
        project,
        targetQuote,
      );
      const copiedAudio = await catalog.library.getItem(
        actor,
        project,
        targetAudio,
      );
      expect(
        (
          await catalog.library.getStillObject(
            actor,
            project,
            targetStill,
            "original",
          )
        ).bytes,
      ).toEqual(picture.bytes);
      expect(
        (
          await catalog.library.getReferencePictureObject(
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
          await catalog.library.getReferencePictureObject(
            actor,
            project,
            "quote",
            targetQuote,
            "original",
          )
        ).bytes,
      ).toEqual(picture.bytes);
      expect(
        (
          await catalog.library.getAudioPlayback(
            actor,
            project,
            copiedAudio.sourceId,
          )
        ).bytes,
      ).toEqual(audioBytes);
      const active = await catalog.getActiveTranscript(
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
        await catalog.readPublishedEnglishTranscript(
          actor,
          project,
          video.youtubeVideoId,
        ),
      ).toEqual({
        transcriptVersionId: active.transcriptVersionId,
        transcript: publication.normalized,
      });
      expect(
        (await catalog.listAuthoringClipCatalog(actor, project, { limit: 50 }))
          .clips,
      ).toContainEqual(
        expect.objectContaining({ id: map(clip.id), projectId: project }),
      );
    }
  } finally {
    await db.close();
  }
});
