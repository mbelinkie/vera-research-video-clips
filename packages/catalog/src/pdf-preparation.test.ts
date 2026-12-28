import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { catalogTransaction } from "./project-library.ts";
import {
  claimPdfPreparation,
  finishPdfPreparation,
  mayRenderPdfPreparation,
  readPdfPreparationStatus,
} from "./pdf-preparation.ts";

it("bounds claims across documents and rejects expired, superseded and mismatched completions", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const owner = randomUUID(),
      project = randomUUID();
    const sources = [randomUUID(), randomUUID(), randomUUID()];
    const sha = "a".repeat(64);
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES($1,'fixture:pdfprep','pdfprep_owner','pdfprep_owner')",
      [owner],
    );
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'PDF prep fixture',$2)",
      [project, owner],
    );
    for (const source of sources) {
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind,details) VALUES($1,$2,'pdf','{\"pageCount\":2}')",
        [project, source],
      );
      await db.query(
        "INSERT INTO library_pdf_documents(project_id,source_id,page_count,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,2,$3,'v1',$4,10)",
        [project, source, "doc/" + source, sha],
      );
    }
    const next = () => catalogTransaction(db, claimPdfPreparation);
    const finish = (claim: NonNullable<Awaited<ReturnType<typeof next>>>) =>
      catalogTransaction(db, (tx) => finishPdfPreparation(tx, claim, null));
    const first = (await next())!;
    const second = (await next())!;
    expect(first.page).toBe(1);
    expect(second.page).toBe(1);
    expect(first.sourceId).not.toBe(second.sourceId);
    expect(await next()).toBeNull();
    expect(await mayRenderPdfPreparation(db, first)).toBe(true);
    expect(
      await finish({
        ...first,
        document: { ...first.document, versionId: "wrong" },
      }),
    ).toBe(false);
    await db.query(
      "UPDATE library_pdf_preparation SET lease_until=clock_timestamp()-interval '1 second' WHERE claim_token=$1",
      [first.token],
    );
    expect(await mayRenderPdfPreparation(db, first)).toBe(false);
    expect(await finish(first)).toBe(false);
    // Third document may be selected first for fairness. Once that attempt
    // finishes, the expired first-page claim is recoverable by another owner.
    const third = (await next())!;
    expect(third.sourceId).toBe(
      sources.find((id) => id !== first.sourceId && id !== second.sourceId),
    );
    expect(await finish(third)).toBe(true);
    const recovered = (await next())!;
    expect(recovered).toMatchObject({
      sourceId: first.sourceId,
      page: first.page,
    });
    expect(recovered.token).not.toBe(first.token);
    expect(await finish(first)).toBe(false);
    expect(await mayRenderPdfPreparation(db, recovered)).toBe(true);
    expect(await finish(recovered)).toBe(true);
    expect(
      await readPdfPreparationStatus(db, project, first.sourceId),
    ).toMatchObject({
      ready: 0,
      failed: 1,
      open: false,
      pages: [
        { page: 1, state: "failed" },
        { page: 2, state: "queued" },
      ],
    });
    // An archived project cannot be committed by a live old claim.
    await db.query("UPDATE projects SET state='archived' WHERE id=$1", [
      project,
    ]);
    expect(await mayRenderPdfPreparation(db, second)).toBe(false);
    expect(await finish(second)).toBe(false);
    expect(await next()).toBeNull();
  } finally {
    await db.close();
  }
}, 30_000);
