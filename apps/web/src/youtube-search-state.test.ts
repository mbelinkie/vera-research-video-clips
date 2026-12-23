import { describe, expect, it } from "vitest";
import type { SourceSearchCandidate } from "@research-video/contracts";
import {
  appendPage,
  candidateKey,
  customUploadBounds,
  defaultYouTubeFilters,
  searchFilterParameters,
  searchDraftChanged,
  resultMetadata,
  togglePick,
  videoLength,
} from "./youtube-search-state.ts";

function candidate(id: string): SourceSearchCandidate {
  return {
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: id,
      canonicalUrl: "https://www.youtube.com/watch?v=" + id,
    },
    title: id,
    availability: "available",
    provenance: { provider: "youtube", resultPosition: 0 },
  };
}

describe("local calendar search bounds", () => {
  it("allows blank and one-sided bounds, including the complete last local day", () => {
    expect(customUploadBounds("", "")).toEqual({ ok: true });
    expect(customUploadBounds("2024-02-29", "")).toEqual({
      ok: true,
      publishedAfter: new Date(2024, 1, 29).toISOString(),
    });
    expect(customUploadBounds("", "2024-02-29")).toEqual({
      ok: true,
      publishedBefore: new Date(
        new Date(2024, 2, 1).getTime() - 1,
      ).toISOString(),
    });
  });
  it("uses calendar days through spring and fall clock changes", () => {
    for (const [month, day] of [
      [3, 10],
      [11, 3],
    ] as const) {
      const value = `2024-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      expect(customUploadBounds(value, value)).toEqual({
        ok: true,
        publishedAfter: new Date(2024, month - 1, day).toISOString(),
        publishedBefore: new Date(
          new Date(2024, month - 1, day + 1).getTime() - 1,
        ).toISOString(),
      });
    }
  });
  it("rejects invalid and reversed days", () => {
    for (const invalid of [
      "2023-02-29",
      "2024-13-01",
      "2024-04-31",
      "2024-02-00",
      "2024-02-29\n",
      "2024-2-29",
    ]) {
      expect(customUploadBounds(invalid, "").ok).toBe(false);
      expect(customUploadBounds("", invalid).ok).toBe(false);
    }
    expect(customUploadBounds("2024-03-01", "2024-02-29").ok).toBe(false);
  });
});

describe("search picks and pages", () => {
  const a = candidate("AAAAAAAAAAA"),
    b = candidate("BBBBBBBBBBB"),
    c = candidate("CCCCCCCCCCC");
  it("preserves first result order and metadata across overlapping pages", () => {
    expect(appendPage([a, b], [{ ...b, title: "changed" }, c, a])).toEqual([
      a,
      b,
      c,
    ]);
  });
  it("retains picks across disjoint pages and can remove an off-page pick", () => {
    const first = togglePick(new Map(), a);
    const both = togglePick(first, b);
    const three = togglePick(both, c);
    expect([...three.values()]).toEqual([a, b, c]);
    expect([...togglePick(three, a).values()]).toEqual([b, c]);
    expect([...first.keys()]).toEqual([candidateKey(a)]);
  });
  it("does not select existing or unavailable results but permits removing an existing pick", () => {
    expect(togglePick(new Map(), { ...a, inProject: true }).size).toBe(0);
    expect(
      togglePick(new Map(), { ...a, availability: "unavailable" }).size,
    ).toBe(0);
    expect(
      togglePick(togglePick(new Map(), a), { ...a, inProject: true }).size,
    ).toBe(0);
  });
});

describe("explicit search filter mapping", () => {
  it("uses only official parameters and preserves calendar boundaries", () => {
    const draft = {
      ...defaultYouTubeFilters(),
      date: "range" as const,
      from: "2024-03-10",
      to: "2024-03-10",
      length: "short" as const,
      order: "viewCount" as const,
      captions: true,
      hd: true,
      language: "es",
      creativeCommons: true,
      pastLive: true,
      channel: { id: "UCabcdefghijklmnopqrstuv", label: "Channel" },
    };
    const mapped = searchFilterParameters(draft);
    expect(mapped).toEqual({
      ok: true,
      filters: {
        publishedAfter: new Date(2024, 2, 10).toISOString(),
        publishedBefore: new Date(
          new Date(2024, 2, 11).getTime() - 1,
        ).toISOString(),
        videoDuration: "short",
        order: "viewCount",
        videoCaption: "closedCaption",
        videoDefinition: "high",
        relevanceLanguage: "es",
        videoLicense: "creativeCommon",
        eventType: "completed",
        channelId: draft.channel.id,
      },
    });
    if (!mapped.ok) throw Error("invalid fixture");
    const applied = {
      query: "heat -basketball|drought",
      draft,
      filters: mapped.filters,
      cursor: "page",
    };
    expect(
      searchDraftChanged(" heat -basketball|drought ", draft, applied),
    ).toBe(false);
    expect(searchDraftChanged("heat", draft, applied)).toBe(true);
    expect(
      searchDraftChanged(applied.query, { ...draft, hd: false }, applied),
    ).toBe(true);
    expect(searchFilterParameters({ ...draft, from: "2024-03-11" }).ok).toBe(
      false,
    );
    expect(
      searchFilterParameters(
        { ...defaultYouTubeFilters(), date: "30" },
        new Date(2026, 11, 22, 15),
      ),
    ).toEqual({
      ok: true,
      filters: {
        order: "relevance",
        publishedAfter: new Date(2026, 10, 22).toISOString(),
      },
    });
  });
  it.each(["UTC", "America/New_York", "Asia/Tokyo", "Pacific/Chatham"])(
    "labels a video with the same local day its date filter matched in %s",
    (zone) => {
      const before = process.env.TZ;
      process.env.TZ = zone;
      try {
        const day = customUploadBounds("2024-05-14", "2024-05-14");
        if (!day.ok) throw Error("invalid fixture");
        for (const publishedAt of [day.publishedAfter, day.publishedBefore])
          expect(
            resultMetadata({ ...candidate("AAAAAAAAAAA"), publishedAt }).date,
          ).toBe("May 14, 2024");
      } finally {
        if (before === undefined) delete process.env.TZ;
        else process.env.TZ = before;
      }
    },
  );
  it("renders exact publication day and only known metadata", () => {
    const a = candidate("AAAAAAAAAAA");
    expect(resultMetadata(a)).toEqual({
      length: undefined,
      viewText: undefined,
      date: undefined,
    });
    expect(
      resultMetadata({
        ...a,
        publishedAt: new Date(2024, 4, 14, 23, 30).toISOString(),
        durationMs: 8073000,
        viewCount: 0,
      }),
    ).toEqual({ length: "2:14:33", viewText: "0 views", date: "May 14, 2024" });
  });
  it.each([
    [0, "0:00"],
    [59_999, "0:59"],
    [372_000, "6:12"],
    [3_599_000, "59:59"],
    [3_600_000, "1:00:00"],
    [8_073_000, "2:14:33"],
  ])("writes %d ms as %s everywhere a length is shown", (ms, text) => {
    expect(videoLength(ms)).toBe(text);
  });
});
