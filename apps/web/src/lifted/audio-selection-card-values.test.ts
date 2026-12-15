import { describe, expect, it, vi } from "vitest";
import {
  audioSelectionCardValues,
  type AudioSelectionCardInput,
} from "./audio-selection-card-values.ts";

import { readAudioSelections } from "../audio-workspace.tsx";
import { LibraryItemSchema } from "@research-video/contracts";

const base: AudioSelectionCardInput = {
  durationMs: 12000,
  range: { startMs: 1000, endMs: 2500 },
  name: " Room tone ",
  sourceRole: "ambience",
  role: undefined,
  transcript: "absent",
};

const ROLE_HINT = "Optional · Sound effect, Ambience, Music or Speech";
const SPEAKER_HINT = "Optional, and only when the role is Speech";
const TRANSCRIPT_HINT =
  "Shown for Speech when ready. Otherwise “Transcript pending”.";

describe("lifted audio selection card values", () => {
  it("uses source timing, name and inherited role, not design samples", () => {
    const values = audioSelectionCardValues(base);
    expect(values).toEqual({
      heading: "Audio · Selection",
      rangeLabel: "0:01.0 – 0:02.5",
      nameLabel: "Room tone",
      roleLabel: "Ambience",
      speakerLabel: SPEAKER_HINT,
      transcriptLabel: TRANSCRIPT_HINT,
      note: "The audio role describes the sound. The speaker is attribution.",
    });
    expect(JSON.stringify(values)).not.toMatch(
      /Uneven heat|Lena Ortiz|12:40|proposal P-B|fixture|#83/,
    );
  });

  it("keeps the design's guidance for fields that are still empty", () => {
    expect(
      audioSelectionCardValues({ ...base, name: " ", sourceRole: undefined }),
    ).toMatchObject({
      nameLabel: "Required",
      roleLabel: ROLE_HINT,
      speakerLabel: SPEAKER_HINT,
      transcriptLabel: TRANSCRIPT_HINT,
    });
  });

  it("distinguishes explicit no role from inheritance and overrides", () => {
    expect(audioSelectionCardValues({ ...base, role: "" }).roleLabel).toBe(
      ROLE_HINT,
    );
    expect(audioSelectionCardValues({ ...base, role: "music" }).roleLabel).toBe(
      "Music",
    );
    expect(
      audioSelectionCardValues({ ...base, role: "sound_effect" }).roleLabel,
    ).toBe("Sound effect");
  });

  it("does not inherit Speech guidance or attribution after explicitly clearing its role", () => {
    expect(
      audioSelectionCardValues({
        ...base,
        sourceRole: "speech",
        role: "",
        speaker: "Recorded speaker",
        excerpt: "Stale words",
      }),
    ).toMatchObject({
      roleLabel: ROLE_HINT,
      speakerLabel: SPEAKER_HINT,
      transcriptLabel: TRANSCRIPT_HINT,
    });
  });

  it("shows real Speech transcript and optional attribution", () => {
    expect(
      audioSelectionCardValues({
        ...base,
        role: "speech",
        transcript: "ready",
        excerpt: "Synthetic spoken words",
        speaker: " Recorded speaker ",
      }),
    ).toMatchObject({
      roleLabel: "Speech",
      speakerLabel: "Recorded speaker",
      transcriptLabel: "Synthetic spoken words",
    });
    expect(
      audioSelectionCardValues({
        ...base,
        sourceRole: "speech",
        transcript: "ready",
      }),
    ).toMatchObject({
      roleLabel: "Speech",
      speakerLabel: "Not recorded",
      transcriptLabel: "Transcript ready",
    });
  });

  it.each([
    ["absent", "Transcript pending"],
    ["loading", "Loading transcript…"],
    ["error", "Transcript unavailable"],
  ] as const)(
    "does not show stale words for %s Speech transcript",
    (transcript, label) => {
      expect(
        audioSelectionCardValues({
          ...base,
          role: "speech",
          transcript,
          excerpt: "stale",
        }),
      ).toMatchObject({ transcriptLabel: label, speakerLabel: "Not recorded" });
    },
  );

  it("does not imply a Speech requirement for other roles, but preserves actual transcript", () => {
    expect(
      audioSelectionCardValues({
        ...base,
        transcript: "error",
        speaker: "Not speech",
      }),
    ).toMatchObject({
      transcriptLabel: TRANSCRIPT_HINT,
      speakerLabel: SPEAKER_HINT,
    });
    expect(
      audioSelectionCardValues({
        ...base,
        transcript: "ready",
        excerpt: "Actual words",
      }).transcriptLabel,
    ).toBe("Actual words");
  });

  it.each([
    undefined,
    { startMs: -1, endMs: 100 },
    { startMs: 200, endMs: 100 },
    { startMs: 200, endMs: 200 },
    { startMs: 0, endMs: 12001 },
    { startMs: NaN, endMs: 100 },
    { startMs: 0.5, endMs: 100 },
    { startMs: 0, endMs: Infinity },
  ])("reports invalid range without clamping or fabricating %j", (range) => {
    const values = audioSelectionCardValues({
      ...base,
      role: "speech",
      range,
      transcript: "ready",
      excerpt: "stale",
    });
    expect(values.rangeLabel).toBe("No valid range");
    expect(values.transcriptLabel).toBe("Transcript ready");
  });

  it.each([undefined, 0, -1, NaN, Infinity, 12000.5])(
    "does not invent a valid manifest for %s",
    (durationMs) => {
      expect(audioSelectionCardValues({ ...base, durationMs }).rangeLabel).toBe(
        "No valid range",
      );
    },
  );

  it("uses the design's tenths clock, as Library clip detail does", () => {
    expect(
      audioSelectionCardValues({
        ...base,
        durationMs: 2_530_000,
        range: { startMs: 760_000, endMs: 787_000 },
      }).rangeLabel,
    ).toBe("12:40.0 – 13:07.0");
    expect(
      audioSelectionCardValues({
        ...base,
        durationMs: 2_530_000,
        range: { startMs: 0, endMs: 2_530_000 },
      }).rangeLabel,
    ).toBe("0:00.0 – 42:10.0");
  });
});

describe("saved audio selection refresh", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const sourceId = "22222222-2222-4222-8222-222222222222";
  const item = LibraryItemSchema.parse({
    id: "33333333-3333-4333-8333-333333333333",
    projectId,
    sourceId,
    createdBy: "44444444-4444-4444-8444-444444444444",
    kind: "audio",
    content: { title: "Bob's selection", startMs: 200, endMs: 800 },
    notes: "",
    topics: [],
    version: 1,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  });
  it("reads the current page with source scope, cancellation and persisted creator", async () => {
    const signal = new AbortController().signal;
    const request = vi.fn(async () => Response.json([item]));
    expect(
      await readAudioSelections(request, projectId, sourceId, 2, signal),
    ).toEqual([item]);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/items?kind=audio&sourceId=${sourceId}&limit=30&offset=60`,
      { signal },
      undefined,
    );
    await expect(
      readAudioSelections(request, projectId, projectId, 0, signal),
    ).rejects.toThrow();
  });
});
