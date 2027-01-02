import { describe, expect, it } from "vitest";
import {
  DialogImportSearchQuerySchema,
  ResearchSearchQuerySchema,
} from "./library.ts";

describe("research search query", () => {
  it("uses bounded Library pagination and accepts project, text and type filters", () => {
    expect(ResearchSearchQuerySchema.parse({})).toEqual({
      limit: 50,
      offset: 0,
    });
    expect(
      ResearchSearchQuerySchema.parse({
        projectId: "00000000-0000-4000-8000-000000000001",
        kind: "audio",
        q: "  Archive  ",
        limit: "5",
        offset: "10",
      }),
    ).toEqual({
      projectId: "00000000-0000-4000-8000-000000000001",
      kind: "audio",
      q: "Archive",
      limit: 5,
      offset: 10,
    });
    for (const query of [
      { limit: "101" },
      { offset: "-1" },
      { kind: "page" },
      { q: " " },
    ])
      expect(ResearchSearchQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe("dialog import search query", () => {
  it("keeps the origin filter distinct from the target route and bounds both pages", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(DialogImportSearchQuerySchema.parse({})).toEqual({
      sort: "new",
      limit: 50,
      offset: 0,
      loggerOffset: 0,
    });
    expect(
      DialogImportSearchQuerySchema.parse({
        originProjectId: id,
        logger: id,
        sort: "proj",
        kind: "still",
        q: " topic ",
        limit: "2",
        offset: "3",
        loggerOffset: "100",
      }),
    ).toEqual({
      originProjectId: id,
      logger: id,
      sort: "proj",
      kind: "still",
      q: "topic",
      limit: 2,
      offset: 3,
      loggerOffset: 100,
    });
    for (const invalid of [
      { projectId: id },
      { targetProjectId: id },
      { targetRole: "owner" },
      { logger: "any" },
      { sort: "injected SQL" },
      { kind: "page" },
      { limit: 101 },
      { offset: -1 },
      { loggerOffset: 100001 },
    ])
      expect(DialogImportSearchQuerySchema.safeParse(invalid).success).toBe(
        false,
      );
    expect(
      ResearchSearchQuerySchema.safeParse({ originProjectId: id }).success,
    ).toBe(false);
  });
});
