import { it } from "vitest";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { verifyLibraryImportEvidence } from "../../../tests/fixtures/library-import-evidence.ts";

it("retains exact media and transcript publications without storage I/O during import; preserves target active transcript and supports chained copies", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    await verifyLibraryImportEvidence(db, new MemoryTranscriptObjectStore());
  } finally {
    await db.close();
  }
});
