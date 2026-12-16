import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
export const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
export const exec = promisify(execFile);

// 32 frames at 10 fps; 150 AAC frames at 48 kHz (no fractional tail).
export async function makeVideo(path: string, audio = true) {
  await exec(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=96x64:rate=10:duration=3.2",
    ...(audio
      ? [
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000:duration=3.2",
        ]
      : []),
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    ...(audio ? ["-c:a", "aac"] : []),
    "-movflags",
    "+faststart",
    path,
  ]);
}
