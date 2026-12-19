// Test-host-only receipt: production reference picture ownership is restricted
// to offline sources. Do not widen that contract to reproduce a design fixture.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { prepareStill } from "@research-video/media/still-images";
import type { TranscriptObjectStore } from "@research-video/storage";
import {
  keepReferencePictureAssets,
  ReferencePictureUnavailable,
} from "../../packages/catalog/src/library-reference-pictures.ts";

export async function seedSampleHearingPoster(
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
) {
  const images = await prepareStill(
    readFileSync(
      new URL(
        "../../docs/design/claude-design/r14/assets/synthetic-poster-council-hearing.png",
        import.meta.url,
      ),
    ),
  );
  const kept = await keepReferencePictureAssets(
    store,
    projectId,
    "source",
    sourceId,
    images,
  );
  const thumbnail = kept.references.find(({ role }) => role === "thumbnail")!;
  const path = `/api/projects/${encodeURIComponent(projectId)}/library-reference-pictures/source/${encodeURIComponent(sourceId)}/thumbnail`;
  return {
    // Call only after authentication and a successful exact source read.
    path,
    async read(method: string, url: string) {
      if (method !== "GET" || url !== path) return undefined;
      const { key, asset } = thumbnail;
      const object = await store.get(key, asset.versionId);
      if (
        !object ||
        object.key !== key ||
        object.versionId !== asset.versionId ||
        object.contentType !== asset.mimeType ||
        object.sha256 !== asset.sha256 ||
        object.bytes.byteLength !== asset.byteCount ||
        createHash("sha256").update(object.bytes).digest("hex") !== asset.sha256
      )
        throw new ReferencePictureUnavailable();
      return object;
    },
  };
}
