import type { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

/** Lets a project's Producers start paid translation. The provider is only a
 * database row: nothing can be called or billed. */
export async function allowFixturePaidTranslation(
  database: Pick<CloudDatabase, "query">,
  catalog: SharedProjectCatalog,
  producer: AuthenticatedActor,
  projectId: string,
) {
  await database.query(
    `INSERT INTO language_service_providers
       (id,service,display_name,adapter_contract_version,configuration_revision,
        capability_revision,disclosure,pricing,supported_languages,input_modes,state)
     VALUES ('amazon-translate','translation','Fixture translation',1,'fixture-v1',
       'fixture-v1',$1,$2,'[]','["text_segments"]','enabled')`,
    [
      JSON.stringify({
        version: 1,
        title: "Fixture",
        summary: "Synthetic text only.",
        dataCategories: ["transcript_text"],
        publishedAt: "2026-08-26T12:00:00.000Z",
      }),
      JSON.stringify({
        currency: "USD",
        unit: "characters",
        amountMicros: 1,
        quantity: 1,
        effectiveAt: "2026-08-26T12:00:00.000Z",
      }),
    ],
  );
  await catalog.updateProjectPaidService(producer, projectId, "translation", {
    policy: "producers",
    expectedVersion: 0,
  });
}
