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

describe("lifted audio selection card values", () => {
  it("uses source timing, name and inherited role, not design samples", () => {
    const values = audioSelectionCardValues(base);
    expect(values).toMatchObject({
      heading: "Audio selection",
      rangeLabel: "0:01.000 – 0:02.500",
      nameLabel: "Room tone",
      roleLabel: "Ambience",
      speakerLabel: "Not applicable",
      transcriptLabel: "Not applicable",
    });
    expect(JSON.stringify(values)).not.toMatch(
      /Uneven heat|Lena Ortiz|12:40|proposal P-B|fixture/,
    );
  });

  it("distinguishes explicit no role from inheritance and overrides", () => {
    expect(audioSelectionCardValues({ ...base, role: "" }).roleLabel).toBe(
      "No role",
    );
    expect(audioSelectionCardValues({ ...base, role: "music" }).roleLabel).toBe(
      "Music",
    );
    expect(
      audioSelectionCardValues({ ...base, role: "sound_effect" }).roleLabel,
    ).toBe("Sound effect");
    expect(
      audioSelectionCardValues({ ...base, sourceRole: undefined }).roleLabel,
    ).toBe("No role");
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
      transcriptLabel: "Not applicable",
      speakerLabel: "Not applicable",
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
    expect(
      audioSelectionCardValues({
        ...base,
        range,
        transcript: "ready",
        excerpt: "stale",
      }),
    ).toMatchObject({
      rangeLabel: "No valid range",
      transcriptLabel: "Transcript ready",
    });
  });

  it.each([undefined, 0, -1, NaN, Infinity, 12000.5])(
    "does not invent a valid manifest for %s",
    (durationMs) => {
      const values = audioSelectionCardValues({
        ...base,
        durationMs,
        name: " ",
      });
      expect(values.rangeLabel).toBe("No valid range");
      expect(values.nameLabel).toBe("Not named");
    },
  );

  it("preserves the source clock to milliseconds including its exact endpoint", () => {
    expect(
      audioSelectionCardValues({
        ...base,
        durationMs: 125678,
        range: { startMs: 61001, endMs: 125678 },
      }).rangeLabel,
    ).toBe("1:01.001 – 2:05.678");
  });
});
