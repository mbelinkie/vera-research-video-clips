import { describe, expect, it } from "vitest";
import {
  CreateSourceRequestSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { sourceRowData } from "../../apps/web/src/source-row-data.ts";
import { SAMPLE_SOURCES, SAMPLE_STILLS } from "../fidelity/sample-data.ts";
import { seedSampleHearingPoster } from "../fidelity/sample-hearing-poster.ts";

const projectId = "019fbd01-1c70-72ea-8dbc-000000000001";
const sourceId = "019fbd01-1c70-72ea-8dbc-000000000002";

describe("synthetic Sources row fixture", () => {
  it("validates saved source details and preserves exact lengths and image", () => {
    const rows = new Map(
      SAMPLE_SOURCES.map(({ key, addedAt, creator: _creator, ...draft }) => {
        const saved = CreateSourceRequestSchema.parse(draft);
        const source = LibrarySourceSchema.parse({
          ...saved,
          id: sourceId,
          projectId,
          version: 1,
          addedAt,
        });
        return [
          key,
          sourceRowData(source, source.bibliography.title!.value, []),
        ];
      }),
    );
    expect(rows.get("council-hearing")?.length).toBe("2:41:07");
    expect(rows.get("council-hearing")?.status.text).toBe("");
    expect(rows.get("heat-wave-interview")?.listSub).toContain(
      "Spanish captions",
    );
    expect(rows.get("heat-wave-interview")?.status.text).toBe("");
    expect(rows.get("ortiz-interview")?.length).toBe("30:00");
    expect(rows.get("thermal-map")?.listSub).toContain("2400 × 1600");
    expect(rows.get("cooling-centers")?.status.text).toBe("Text pending");
    expect(rows.get("watering-contract")?.status.text).toBe("Text not found");
    expect(rows.get("watering-contract")?.listSub).toContain("access blocked");
    expect(rows.get("shade-came-back")?.status.text).toBe("Text ready");
    expect(rows.get("civic-history")?.status.text).toBe("");
    expect(SAMPLE_STILLS).toHaveLength(1);
    expect(SAMPLE_STILLS[0].source).toBe("thermal-map");
    expect(SAMPLE_STILLS[0].file.pathname).toMatch(
      /research-thermal-fairmount-july\.png$/,
    );
  });

  it("retains a verified synthetic poster only at the exact source thumbnail path", async () => {
    const store = new MemoryTranscriptObjectStore();
    const receipt = await seedSampleHearingPoster(store, projectId, sourceId);
    expect(await receipt.read("POST", receipt.path)).toBeUndefined();
    expect(
      await receipt.read("GET", receipt.path.replace(projectId, sourceId)),
    ).toBeUndefined();
    expect(
      await receipt.read(
        "GET",
        receipt.path.replace(sourceId + "/thumbnail", projectId + "/thumbnail"),
      ),
    ).toBeUndefined();
    const object = await receipt.read("GET", receipt.path);
    expect(object?.contentType).toBe("image/webp");
    expect(object?.bytes.byteLength).toBeGreaterThan(0);
    await store.deleteVersion(object!.key, object!.versionId);
    await expect(receipt.read("GET", receipt.path)).rejects.toThrow(
      "could not be verified",
    );
  });
});
