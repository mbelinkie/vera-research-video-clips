import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Moving testsrc frames (including a running timestamp), with no real media. */
export async function generateLongProRes(path: string, ffmpeg: string) {
  await exec(ffmpeg, [
    "-nostdin",
    "-v",
    "error",
    "-n",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=640x360:rate=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "40",
    "-c:v",
    "prores_ks",
    "-pix_fmt",
    "yuv422p10le",
    "-threads:v",
    "2",
    "-c:a",
    "pcm_s16le",
    "-write_tmcd",
    "0",
    path,
  ]);
}

export async function probeVideoFixture(path: string, ffprobe: string) {
  const { stdout } = await exec(ffprobe, [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=codec_type,codec_name,width,height",
    "-of",
    "json",
    path,
  ]);
  return JSON.parse(stdout) as {
    streams: Array<{
      codec_type: string;
      codec_name: string;
      width?: number;
      height?: number;
    }>;
    format: { duration: string };
  };
}

// Native acceptance uses exactly the same generated file as the agent suite.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3)
    throw new Error(
      "Usage: node tests/fixtures/media/long-prores.ts OUTPUT.mov",
    );
  await generateLongProRes(path, process.env.FFMPEG_PATH ?? "ffmpeg");
  console.log(
    await probeVideoFixture(path, process.env.FFPROBE_PATH ?? "ffprobe"),
  );
}
