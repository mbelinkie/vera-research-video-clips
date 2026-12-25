import { describe, expect, it } from "vitest";
import { ResearchSearchQuerySchema } from "./library.ts";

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
