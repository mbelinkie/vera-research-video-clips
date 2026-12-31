import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertStandalonePilotCatalog,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  LocalTranscriptObjectStore,
  MemoryTranscriptObjectStore,
} from "@research-video/storage";
import { pdfFixture } from "../fixtures/pdf-document.ts";
import { CreateSourceRequestSchema } from "@research-video/contracts";

import {
  copyReferencedObjects,
  restorePilot,
} from "../../scripts/pilot-data.ts";
import { readPilotObjectReferences } from "../../scripts/pilot-object-references.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const freshFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "vera50-corrupt-backup-"));
  roots.push(root);
  const backup = join(root, "backup");
  await mkdir(backup, { mode: 0o700 });
  const dump = Buffer.from("fake custom-format sql dump");
  await writeFile(join(backup, "catalog.dump"), dump);
  const manifest = {
    format: "VERA50_PILOT_BACKUP_V1",
    completed: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    databaseName: "vera50_test_fixture",
    schemaVersions: ["0001_foundation"],
    tableCounts: {},
    tableDigests: {},
    sqlDumpSha256: sha(dump),
    references: [] as Array<{
      object_key: string;
      object_version_id: string;
      sha256: string;
      byte_size: string;
    }>,
    objects: [],
    visibleHeads: [],
  };
  const serialize = async () => {
    const raw = Buffer.from(JSON.stringify(manifest));
    await writeFile(join(backup, "manifest.json"), raw);
    await writeFile(join(backup, "manifest.sha256"), sha(raw) + "\n");
  };
  await serialize();
  return {
    root,
    backup,
    dump,
    manifest,
    serialize,
    targetUrl: "postgresql://synthetic:pass@127.0.0.1:5432/vera50_test_fixture",
  };
};

describe("live pilot backup copy (#1237)", () => {
  it("keeps one version of a model artifact saved again while it is copied", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera-live-copy-"));
    try {
      const store = new LocalTranscriptObjectStore(root);
      const bytes = Buffer.from("synthetic model artifact");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const key = `language-model/artifact/${sha256}`;
      const save = () =>
        store.put({ key, bytes, sha256, contentType: "application/json" });
      const first = await save();
      const copied = new Set<string>();
      const { references, heads } = await copyReferencedObjects(
        [
          {
            object_key: key,
            object_version_id: null,
            sha256: null,
            byte_size: null,
          },
        ],
        store,
        async (_key, versionId) => {
          // Another save of the same bytes moves the head mid-backup.
          await save();
          copied.add(versionId);
        },
      );
      expect((await store.head(key))?.versionId).not.toBe(first.versionId);
      expect([...copied]).toEqual([first.versionId]);
      expect(references.map((ref) => ref.object_version_id)).toEqual([
        first.versionId,
      ]);
      expect(heads).toEqual([{ key, versionId: first.versionId }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("pilot backup restore preflight fails closed without contacting PostgreSQL", () => {
  it("rejects tampered manifest checksum and missing SQL dump before creating the object root", async () => {
    const fixture = await freshFixture();
    const target = join(fixture.root, "target");
    fixture.manifest.completed = false;
    await writeFile(
      join(fixture.backup, "manifest.json"),
      JSON.stringify(fixture.manifest),
    );
    await expect(
      restorePilot(fixture.backup, fixture.targetUrl, target),
    ).rejects.toThrow("checksum");
    fixture.manifest.completed = true;
    await fixture.serialize();
    await writeFile(join(fixture.backup, "catalog.dump"), "torn sql dump");
    await expect(
      restorePilot(fixture.backup, fixture.targetUrl, target),
    ).rejects.toThrow("dump");
  });

  it("rejects absent pinned versions and any non-test restore database", async () => {
    const fixture = await freshFixture();
    const target = join(fixture.root, "target");
    fixture.manifest.references.push({
      object_key: "projects/p/manifest.json",
      object_version_id: "1a957f94-f8a8-439d-a780-a9b2e0f93322",
      sha256: sha(new Uint8Array([1])),
      byte_size: "1",
    });
    await fixture.serialize();
    await expect(
      restorePilot(fixture.backup, fixture.targetUrl, target),
    ).rejects.toThrow("missing a referenced object");
    await expect(
      restorePilot(
        fixture.backup,
        "postgresql://synthetic:pass@127.0.0.1:5432/vera_real",
        target,
      ),
    ).rejects.toThrow("vera50_test_");
  });

  it("rejects a missing shared publication even when multiple records reference it", async () => {
    const fixture = await freshFixture();
    const ref = {
      object_key: "projects/origin/library/audio/source/digest",
      object_version_id: randomUUID(),
      sha256: sha(Uint8Array.of(1)),
      byte_size: "1",
    };
    fixture.manifest.references.push(ref, { ...ref });
    await fixture.serialize();
    await expect(
      restorePilot(
        fixture.backup,
        fixture.targetUrl,
        join(fixture.root, "target"),
      ),
    ).rejects.toThrow("missing a referenced object");
  });

  it("refuses a destination that already exists before modifying anything", async () => {
    const fixture = await freshFixture();
    await expect(
      restorePilot(fixture.backup, fixture.targetUrl, fixture.backup),
    ).rejects.toThrow("exists");
  });
});

it("requires a backup policy for each stored-object column in the migrated catalog", async () => {
  const db = new PGlite();
  try {
    await runCloudMigrations(db);
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(db, store);
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:backup-page",
    };
    await catalog.registerUser(actor, "Backup Page fixture");
    const project = await catalog.createProject(actor, {
      name: "Backup fixture",
    });
    const source = await catalog.library.createSource(
      actor,
      project.id,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        idempotencyKey: "backup-page-source",
        bibliography: {
          url: { value: "https://example.org/page", state: "confirmed" },
        },
      }),
    );
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    );
    const expected = [];
    for (let i = 0; i < 2; i++) {
      const capture = await catalog.library.retainPageCapture(
        actor,
        project.id,
        source.id,
        source.version,
        {
          bytes,
          width: 1,
          height: 1,
          intendedPageExtent: true,
        },
      );
      const key = `projects/${project.id}/page-captures/${capture.captureId}/${sha(bytes)}`;
      const object = await store.head(key);
      expect(object).toBeDefined();
      expected.push({
        object_key: key,
        object_version_id: object!.versionId,
        sha256: sha(bytes),
        byte_size: String(bytes.length),
        mime_type: "image/png",
      });
    }
    const pdf = pdfFixture();
    const pdfSource = await catalog.library.publishPdf(
      actor,
      project.id,
      CreateSourceRequestSchema.parse({
        kind: "pdf",
        idempotencyKey: "backup-pdf-source",
        bibliography: {},
        details: { pageCount: 3 },
      }),
      3,
      pdf,
    );
    await catalog.library.capturePdfQuote(
      actor,
      project.id,
      pdfSource.id,
      {
        idempotencyKey: "backup-pdf-quote",
        documentSha256: sha(pdf),
        content: {
          text: "A retained passage.",
          highlight: {
            page: 1,
            rectangles: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
          },
        },
        notes: "",
        topics: [],
      },
      async () => bytes,
    );
    const pdfExpected = [];
    for (const [asset, data] of [
      ["document", pdf],
      ["1", bytes],
    ] as const) {
      const key = `projects/${project.id}/library/pdfs/${pdfSource.id}/${asset}/${sha(data)}`;
      const object = await store.head(key);
      expect(object).toBeDefined();
      pdfExpected.push({
        object_key: key,
        object_version_id: object!.versionId,
        sha256: sha(data),
        byte_size: String(data.length),
      });
    }
    // Representation UUIDs alias the already-inventoried document and picture.
    await db.query(
      `INSERT INTO library_pdf_page_representations
        (project_id, source_id, page_number, capture_id, raster_artifact_id,
         pdf_artifact_id, document_version_id, picture_version_id,
         document_sha256, picture_sha256, geometry, profile)
       SELECT d.project_id, d.source_id, p.page_number, $3, $4, $5,
              d.object_version_id, p.object_version_id, d.sha256, p.sha256,
              '{}'::jsonb, '{}'::jsonb
       FROM library_pdf_documents d JOIN library_pdf_pages p USING (project_id, source_id)
       WHERE d.project_id = $1 AND d.source_id = $2`,
      [project.id, pdfSource.id, randomUUID(), randomUUID(), randomUUID()],
    );
    const inventory = await readPilotObjectReferences(db);
    expect(inventory.references).toEqual(expect.arrayContaining(expected));
    expect(inventory.references).toEqual(expect.arrayContaining(pdfExpected));
    expect(inventory.references).toHaveLength(4);
    expect(inventory.tables).toEqual(
      expect.arrayContaining([
        "transcript_artifacts",
        "transcript_translation_artifacts",
        "project_keyword_scans",
        "library_still_assets",
        "extension_capture_assets",
        "library_reference_pictures",
        "library_audio_assets",
        "library_local_file_assets",
        "library_page_captures",
        "library_pdf_documents",
        "library_pdf_pages",
        "library_pdf_page_representations",
        "library_saved_pages",
        "library_saved_page_strips",
        "local_model_feed_snapshots",
        "local_model_candidates",
        "local_model_evaluations",
        "local_model_versions",
      ]),
    );
    await db.exec(`
      CREATE TABLE future_media (preview_object_key text, object_version_id text);
      ALTER TABLE library_audio_assets ADD COLUMN derivative_object_version_id text;
    `);
    await expect(readPilotObjectReferences(db)).rejects.toThrow(
      "Pilot backup coverage is missing for future_media.object_version_id, future_media.preview_object_key, library_audio_assets.derivative_object_version_id",
    );
  } finally {
    await db.close();
  }
});

it("refuses legacy maintenance and startup when the Authoring schema exists", async () => {
  const db = new PGlite();
  try {
    await expect(assertStandalonePilotCatalog(db)).resolves.toBeUndefined();
    await db.exec("CREATE SCHEMA stt_authoring");
    await expect(assertStandalonePilotCatalog(db)).rejects.toThrow(
      "dual-service maintenance fence",
    );
  } finally {
    await db.close();
  }
});
