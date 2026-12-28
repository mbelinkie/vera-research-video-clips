import { randomUUID, createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  CreateSourceRequestSchema,
  ExtensionCaptureRequestSchema,
  SourceKeywordHitsQuerySchema,
} from "@research-video/contracts";
import { createSourceKeywordGuardDatabase } from "../../../tests/fixtures/source-keyword-guard-database.ts";
import { savedPageRequest } from "../../../tests/fixtures/saved-page.ts";
import {
  pdfFixture,
  scannedPdfFixture,
} from "../../../tests/fixtures/pdf-document.ts";
import { SharedProjectCatalog } from "./index.ts";
import {
  discoverSourceTextInputs,
  publishSourceTextHits,
} from "./source-keyword-text-cache.ts";
import { addSourceTopics } from "./topics.ts";

it("#1046 counts exact retained web, saved-page, PDF and speech text; refuses stale results and retries errors", async () => {
  const db = await createSourceKeywordGuardDatabase();
  try {
    const store = new MemoryTranscriptObjectStore();
    let catalog = new SharedProjectCatalog(db, store);
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:1046-text",
    };
    await catalog.registerUser(owner, "Keyword tester");
    const project = await catalog.createProject(owner, {
      name: "Retained text",
    });
    const id = project.id;
    const keywordId = randomUUID(),
      aliasId = randomUUID(),
      phraseAlias = randomUUID(),
      speechAlias = randomUUID();
    await db.query(
      `INSERT INTO project_keywords(id,project_id,label,normalized_label,created_by,updated_by) VALUES($1,$2,'Finding','finding',$3,$3)`,
      [keywordId, id, owner.userId],
    );
    await db.query(
      `INSERT INTO project_keyword_aliases(id,project_id,keyword_id,language,phrase,normalized_phrase,created_by,updated_by) VALUES
      ($1,$2,$3,'mul','finding','finding',$4,$4),($5,$2,$3,'mul','rotated finding','rotated finding',$4,$4),($6,$2,$3,'en','speech','speech',$4,$4)`,
      [aliasId, id, keywordId, owner.userId, phraseAlias, speechAlias],
    );
    const title = (value: string) => ({ title: { value, state: "confirmed" } });
    const web = await catalog.library.createSource(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: title("Retained article"),
        details: {
          extraction: { status: "ready", text: "Finding finding speech" },
        },
      }),
    );
    const blank = await catalog.library.createSource(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: title("No match"),
        details: { extraction: { status: "ready", text: "Unrelated text" } },
      }),
    );
    const pdf = await catalog.library.publishPdf(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "pdf",
        bibliography: title("Kept PDF"),
        details: { pageCount: 3 },
        idempotencyKey: randomUUID(),
      }),
      3,
      pdfFixture(),
    );
    const scanned = await catalog.library.publishPdf(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "pdf",
        bibliography: title("Scanned PDF"),
        details: { pageCount: 1 },
        idempotencyKey: randomUUID(),
      }),
      1,
      scannedPdfFixture(300),
    );
    const historical = await catalog.library.createSource(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "pdf",
        bibliography: title("Historical PDF"),
        details: { pageCount: 2 },
      }),
    );
    const audioBytes = Uint8Array.of(1, 2, 3, 4);
    const playbackSha256 = createHash("sha256")
      .update(audioBytes)
      .digest("hex");
    const speech = await catalog.library.publishAudio(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "audio",
        bibliography: title("Speech"),
        details: { role: "speech", durationMs: 1000 },
        idempotencyKey: randomUUID(),
      }),
      {
        durationMs: 1000,
        playbackDurationMs: 1000,
        peaks: Array(256).fill(0),
        mimeType: "audio/wav",
        origin: { kind: "url" },
      },
      audioBytes,
    );
    const { lease } = await catalog.library.claimAudioTranscript(
      owner,
      id,
      speech.id,
      { origin: "url", audioSha256: playbackSha256, durationMs: 1000 },
    );
    expect(lease).not.toBeNull();
    await catalog.library.completeAudioTranscript(owner, id, speech.id, {
      ...lease!,
      outcome: "ready",
      transcript: {
        audioSha256: playbackSha256,
        language: "en",
        model: "fixture",
        segments: [
          { startMs: 10, endMs: 400, text: "Speech speech" },
          { startMs: 500, endMs: 900, text: "finding" },
        ],
      },
    });
    const ambience = await catalog.library.createSource(
      owner,
      id,
      CreateSourceRequestSchema.parse({
        kind: "audio",
        bibliography: title("Ambience"),
        details: { role: "ambience" },
      }),
    );
    const read = async () =>
      catalog.listSourceKeywordHits(
        owner,
        id,
        SourceKeywordHitsQuerySchema.parse({}),
      );
    const row = (page: Awaited<ReturnType<typeof read>>, sourceId: string) =>
      page.rows.find((r) => r.source.id === sourceId)?.hits;
    const first = await read();
    expect(row(first, web.id)?.state).toBe("pending");
    expect(row(first, historical.id)?.state).toBe("no_text");
    expect(row(first, ambience.id)?.state).toBe("no_speech");
    const readPdf = vi.fn(async (bytes: Uint8Array) => {
      if (
        createHash("sha256").update(bytes).digest("hex") ===
        createHash("sha256").update(pdfFixture()).digest("hex")
      )
        return ["First finding. Next finding.", "Rotated finding", ""];
      return [""];
    });
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    const settled = await read();
    expect(row(settled, web.id)).toMatchObject({
      state: "complete",
      total: 2,
      identity: { kind: "web_page" },
    });
    expect(row(settled, pdf.id)).toMatchObject({
      state: "complete",
      total: 3,
      identity: { kind: "pdf" },
    });
    expect(row(settled, speech.id)).toMatchObject({
      state: "complete",
      total: 3,
      identity: { kind: "audio" },
    });
    expect(row(settled, blank.id)).toMatchObject({
      state: "complete",
      total: 0,
    });
    expect(row(settled, scanned.id)?.state).toBe("no_text");
    expect(settled.totals).toEqual([
      { keywordId, label: "Finding", occurrenceCount: 8, sourceCount: 3 },
    ]);
    // A source keeps its own topics in this list, and the topic filter finds it.
    await addSourceTopics(db, id, web.id, ["Shade"], new Date().toISOString());
    const byTopic = await catalog.listSourceKeywordHits(
      owner,
      id,
      SourceKeywordHitsQuerySchema.parse({ topic: "shade" }),
    );
    expect(
      byTopic.rows.map(({ source }) => [source.id, source.topics]),
    ).toEqual([[web.id, ["Shade"]]]);
    const resolveInput = (
      page: Awaited<ReturnType<typeof read>>,
      sourceId: string,
    ) => {
      const hits = row(page, sourceId);
      if (hits?.state !== "complete")
        throw new Error("Expected completed fixture");
      return {
        sourceId,
        keywordSetVersion: page.keywordSetVersion,
        query: page.query,
        identity: hits.identity,
      };
    };
    const resolve = (
      page: Awaited<ReturnType<typeof read>>,
      sourceId: string,
    ) =>
      catalog.resolveSourceKeywordHit(owner, id, resolveInput(page, sourceId));
    await expect(resolve(settled, web.id)).resolves.toMatchObject({
      kind: "web_keyword",
      projectId: id,
      sourceId: web.id,
      firstTerm: 0,
      aliasPhrase: "finding",
    });
    await expect(resolve(settled, pdf.id)).resolves.toMatchObject({
      kind: "pdf_keyword",
      page: 1,
      firstTerm: 1,
      aliasPhrase: "finding",
    });
    await expect(resolve(settled, speech.id)).resolves.toMatchObject({
      kind: "audio_keyword",
      seekMs: 10,
      firstTerm: 0,
      aliasPhrase: "speech",
    });
    await expect(resolve(settled, blank.id)).resolves.toBeNull();
    await expect(
      catalog.resolveSourceKeywordHit(owner, id, {
        ...resolveInput(settled, web.id),
        identity: {
          kind: "web_page",
          contentKey: "f".repeat(64),
          matcherVersion: 1,
        },
      }),
    ).resolves.toBeNull();
    await expect(
      catalog.resolveSourceKeywordHit(owner, id, {
        ...resolveInput(settled, web.id),
        sourceId: pdf.id,
      }),
    ).resolves.toBeNull();
    expect(readPdf).toHaveBeenCalledTimes(2);
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    expect(readPdf).toHaveBeenCalledTimes(2);
    // One canonical saved page overrides extraction; old saved revisions aren't summed.
    const url = "https://example.test/retained";
    const save = async (shade: number, word: string) => {
      const { captureId, sourceId } =
        await catalog.library.createExtensionCapture(
          owner,
          id,
          ExtensionCaptureRequestSchema.parse({
            kind: "page",
            requestId: randomUUID(),
            url,
            metadata: { title: "Saved article" },
          }),
          {
            top: {
              bytes: Uint8Array.of(1, 2, 3, 4),
              mimeType: "image/png",
              width: 4,
              height: 2,
              normalizedRectangles: [],
              pixelRectangles: [],
            },
          },
        );
      const body = await savedPageRequest(shade);
      body.words[0]!.text = word;
      const page = await catalog.library.saveSavedPage(owner, id, captureId, {
        ...body,
        strips: body.strips.map(({ top, height, data }, index) => ({
          top,
          height,
          mimeType: index === 1 ? "image/jpeg" : "image/png",
          bytes: Buffer.from(data, "base64"),
        })),
      });
      return { sourceId, page };
    };
    const saved = await save(10, "finding");
    await db.query(
      `UPDATE library_sources SET details=jsonb_build_object('extraction',jsonb_build_object('status','ready','text','finding finding finding')) WHERE project_id=$1 AND id=$2`,
      [id, saved.sourceId],
    );
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    expect(row(await read(), saved.sourceId)).toMatchObject({
      state: "complete",
      total: 1,
      identity: { kind: "saved_page" },
    });
    const savedProjection = await read();
    await expect(
      resolve(savedProjection, saved.sourceId),
    ).resolves.toMatchObject({
      kind: "saved_page_keyword",
      firstTerm: 0,
      aliasPhrase: "finding",
    });
    const next = await save(20, "unrelated");
    await expect(resolve(savedProjection, saved.sourceId)).resolves.toBeNull();
    expect(next.sourceId).toBe(saved.sourceId);
    expect(row(await read(), saved.sourceId)?.state).toBe("pending");
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    expect(row(await read(), saved.sourceId)).toMatchObject({
      state: "complete",
      total: 0,
    });
    // A source edit and keyword edit invalidate exact cache identity immediately.
    await db.query(
      `UPDATE library_sources SET details=jsonb_set(details,'{extraction,text}','"finding"') WHERE project_id=$1 AND id=$2`,
      [id, web.id],
    );
    await expect(resolve(settled, web.id)).resolves.toBeNull();
    const old = (await discoverSourceTextInputs(db, id)).find(
      (i) => i.source_id === web.id,
    )!;
    await db.query(
      `UPDATE library_sources SET details=jsonb_set(details,'{extraction,text}','"finding finding finding"') WHERE project_id=$1 AND id=$2`,
      [id, web.id],
    );
    expect(
      await publishSourceTextHits(db, old, { state: "complete", counts: [] }),
    ).toBe(false);
    expect(row(await read(), web.id)?.state).toBe("pending");
    await db.query(
      `UPDATE library_sources SET details=jsonb_set(details,'{role}','"music"') WHERE project_id=$1 AND id=$2`,
      [id, speech.id],
    );
    expect(row(await read(), speech.id)?.state).toBe("no_speech");
    await db.query(
      "UPDATE projects SET keyword_set_version=keyword_set_version+1 WHERE id=$1",
      [id],
    );
    expect(row(await read(), pdf.id)?.state).toBe("pending");
    // Recreate catalog (restart); failed extraction is not cached as complete zero.
    catalog = new SharedProjectCatalog(db, store);
    const failing = vi.fn(async () => {
      throw new Error("fixture parser failure");
    });
    await catalog.refreshSourceKeywordText(owner, id, failing);
    await catalog.refreshSourceKeywordText(owner, id, failing);
    expect(row(await read(), pdf.id)?.state).toBe("error");
    expect(row(await read(), web.id)).toMatchObject({
      state: "complete",
      total: 3,
    });
    await db.query(
      "UPDATE source_keyword_text_hits SET retry_after=now()-interval '1 second' WHERE project_id=$1 AND state='error'",
      [id],
    );
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    expect(row(await read(), pdf.id)).toMatchObject({
      state: "complete",
      total: 3,
    });
    // Hidden hits never leak into visible totals.
    await db.query(
      "UPDATE library_sources SET hidden_at=now(),hidden_by=$3 WHERE project_id=$1 AND id=$2",
      [id, pdf.id, owner.userId],
    );
    expect((await read()).totals[0]?.occurrenceCount).toBe(3);
    // Archive after discovering a new identity: no work starts while archived
    // and an in-flight result cannot modify the read-only project's cache.
    await db.query(
      `UPDATE library_sources SET details=jsonb_set(details,'{extraction,text}','"finding again"') WHERE project_id=$1 AND id=$2`,
      [id, web.id],
    );
    const inFlight = (await discoverSourceTextInputs(db, id)).find(
      (input) => input.source_id === web.id,
    )!;
    expect(inFlight).toBeDefined();
    await db.query("UPDATE projects SET state='archived' WHERE id=$1", [id]);
    expect(await discoverSourceTextInputs(db, id)).toEqual([]);
    await expect(
      publishSourceTextHits(db, inFlight, {
        state: "complete",
        counts: [],
      }),
    ).resolves.toBe(false);
    await expect(
      db.query(
        "UPDATE source_keyword_text_hits SET state=state WHERE project_id=$1",
        [id],
      ),
    ).rejects.toThrow(/archived or deleted/);
    await expect(
      db.query("DELETE FROM source_keyword_text_hits WHERE project_id=$1", [
        id,
      ]),
    ).rejects.toThrow(/archived or deleted/);
    expect(row(await read(), web.id)?.state).toBe("pending");
    await db.query("UPDATE projects SET state='active' WHERE id=$1", [id]);
    await catalog.refreshSourceKeywordText(owner, id, readPdf);
    expect(row(await read(), web.id)).toMatchObject({
      state: "complete",
      total: 1,
    });
  } finally {
    await db.close();
  }
});
