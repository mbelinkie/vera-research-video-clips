import { describe, expect, it } from "vitest";
import { transcriptText } from "../../../apps/web/src/lifted/video-transcript-values.ts";
import {
  buildLargeProject,
  sourcePage,
  DURATION_MS,
  findWord,
  findOrdinals,
  firstWord,
  lastWord,
  filterTerm,
  providerMediaId,
  projectId,
  videoId,
} from "./large-project.ts";
describe("large Research performance fixture", () => {
  it("has exactly the requested size and is deterministic", () => {
    const fixture = buildLargeProject(450);
    expect(fixture).toEqual(buildLargeProject(450));
    expect(fixture.sources[1]?.bibliography.title).not.toEqual(
      buildLargeProject(451).sources[1]?.bibliography.title,
    );
    expect(fixture.sources).toHaveLength(2000);
    expect(new Set(fixture.sources.map((s) => s.kind)).size).toBeGreaterThan(3);
    expect(new Set(fixture.sources.map((s) => s.id)).size).toBe(2000);
    expect(fixture.quotes).toHaveLength(300);
    expect(fixture.quotes.every((q) => q.kind === "quote")).toBe(true);
    const ids = new Set(fixture.sources.map((s) => s.id));
    expect(fixture.quotes.every((q) => ids.has(q.sourceId))).toBe(true);
    expect(new Set(fixture.quotes.map((q) => q.id)).size).toBe(300);
    const { track, segments, tokens } = fixture.published.transcript;
    expect(track.videoId).toBe(providerMediaId);
    expect(fixture.sources[0]).toMatchObject({
      id: videoId,
      projectId,
      sourceIdentity: { providerMediaId },
    });
    expect(fixture.sources.every((s) => s.projectId === projectId)).toBe(true);
    expect(fixture.quotes.every((q) => q.projectId === projectId)).toBe(true);
    expect(track).toMatchObject({
      kind: "english",
      language: "en",
      timingPrecision: "word",
    });
    expect(segments).toHaveLength(3000);
    expect(new Set(segments.map((s) => s.id)).size).toBe(3000);
    expect(segments[0]?.startMs).toBe(0);
    for (const [i, segment] of segments.entries()) {
      expect(segment).toMatchObject({
        ordinal: i,
        trackId: track.id,
        startMs: i * 3600,
        endMs: (i + 1) * 3600,
      });
      expect(segment.text).toBe(
        tokens
          .slice(i * 10, (i + 1) * 10)
          .map((t) => t.text)
          .join(" "),
      );
    }
    expect(segments.flatMap((s) => s.text.split(/\s+/u))).toHaveLength(30000);
    expect(tokens).toHaveLength(30000);
    expect(segments.at(-1)?.endMs).toBe(DURATION_MS);
    expect(tokens.at(-1)?.endMs).toBe(DURATION_MS);
    expect(tokens[0]?.text).toBe(firstWord);
    expect(tokens.at(-1)?.text).toBe(lastWord);
    expect(
      tokens.filter((t) => t.text === findWord).map((t) => t.ordinal),
    ).toEqual([...findOrdinals]);
    expect(new Set(tokens.map((t) => t.id)).size).toBe(30000);
    for (const [i, t] of tokens.entries()) {
      const segment = segments[Math.floor(i / 10)]!;
      if (
        t.ordinal !== i ||
        t.segmentId !== segment.id ||
        t.startMs !== i * 360 ||
        t.endMs !== (i + 1) * 360 ||
        segment.trackId !== track.id
      )
        throw new Error(`Invalid timed word ${i}`);
    }
  });
  it("has exactly 30000 word-timed words in the real transcript projection", () => {
    const { W, wordTimed } = transcriptText(
      buildLargeProject().published.transcript,
    );
    expect(wordTimed).toBe(true);
    expect(W).toHaveLength(30000);
    expect(W[0]).toMatchObject({ t: firstWord, s: 0 });
    expect(W.at(-1)).toMatchObject({ t: lastWord, e: 10800 });
    expect(W.filter((w) => w.t === findWord).map((w) => w.s)).toEqual([
      36, 5400, 10764,
    ]);
  });
  it("filters the whole fixture before paging and returns exact aggregates", () => {
    const f = buildLargeProject();
    const first = sourcePage(
      f,
      new URLSearchParams("limit=30&offset=0&includeLoggedCounts=true"),
    );
    expect(first).toHaveLength(30);
    expect(first.every((s) => Array.isArray(s.loggedCounts))).toBe(true);
    const late = sourcePage(
      f,
      new URLSearchParams({
        q: filterTerm,
        limit: "30",
        offset: "0",
        includeLoggedCounts: "true",
      }),
    );
    expect(late).toHaveLength(29);
    expect(
      late.every((s) => s.bibliography.title?.value.includes(filterTerm)),
    ).toBe(true);
    expect(late.some((s) => first.some((r) => r.id === s.id))).toBe(false);
  });
});
