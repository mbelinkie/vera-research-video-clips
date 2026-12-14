import { describe, expect, it } from "vitest";
import {
  audioSelectionCardValues,
  type AudioSelectionCardInput,
} from "./audio-selection-card-values.ts";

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
