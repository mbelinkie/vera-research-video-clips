import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateSourceRequestSchema,
  LocalVideoTranscriptSchema,
} from "@research-video/contracts";
import type { SharedProjectCatalog } from "@research-video/catalog";

type Actor = { userId: string; externalSubject: string };

/** What was said in the synthetic recording. The last line is past the shared
 * preview, which holds only the first 15 seconds. */
const WORDS: readonly (readonly [number, number, string])[] = [
  [1_000, 4_000, "This is the corner where the survey starts"],
  [4_500, 8_000, "The shade line falls across the bus shelter"],
  [9_000, 13_000, "Past the last tree the pavement is hot to touch"],
  [20_000, 26_000, "Two streets over it is a different summer"],
];

/**
 * A local video by reference, with the poster and preview VERA Desktop makes.
 * The hosted app refuses to register one (the pilot), so it is stored through
 * the catalog, as Desktop's own registration ends up there (#794).
 */
export async function seedLocalVideo(
  catalog: SharedProjectCatalog,
  actor: Actor,
  projectId: string,
) {
  const original = "tests/fixtures/media/synthetic-32s.mp4";
  const temp = mkdtempSync(join(tmpdir(), "vera-local-video-"));
  try {
    const render = (name: string, ...args: string[]) => {
      const file = join(temp, name);
      const clean = ["-map_metadata", "-1", file];
      execFileSync(
        "ffmpeg",
        ["-v", "error", "-i", original, ...args, ...clean],
        { stdio: "ignore" },
      );
      return readFileSync(file);
    };
    const bytes = readFileSync(original);
    const identity = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteSize: bytes.length,
    };
    const small = ["-vf", "scale=320:-2"];
    const h264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", "200k"];
    const aac = ["-c:a", "aac", "-b:a", "48k"];
    const source = await catalog.library.publishLocalVisual(
      actor,
      projectId,
      CreateSourceRequestSchema.parse({
        kind: "local_video",
        bibliography: {
          title: { value: "Fairmount walk", state: "confirmed" },
        },
        details: {
          localFile: { ...identity, format: "mp4" },
          width: 1280,
          height: 720,
          durationMs: 32_000,
        },
      }),
      render("poster.jpg", "-frames:v", "1", ...small),
      render("preview.mp4", "-t", "14.9", ...small, ...h264, ...aac),
    );
    await catalog.library.publishLocalVideoTranscript(
      actor,
      projectId,
      source.id,
      LocalVideoTranscriptSchema.parse({
        original: identity,
        timingPrecision: "cue",
        language: "en",
        model: "synthetic",
        segments: WORDS.map(([startMs, endMs, text]) => ({
          startMs,
          endMs,
          text,
        })),
      }),
    );
  } finally {
    rmSync(temp, { recursive: true });
  }
}
