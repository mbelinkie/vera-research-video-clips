import { describe, expect, it } from "vitest";
import {
  CreateSourceRequestSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import { sourceRowData } from "../../apps/web/src/source-row-data.ts";
import { SAMPLE_SOURCES, SAMPLE_STILLS } from "../fidelity/sample-data.ts";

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
});
