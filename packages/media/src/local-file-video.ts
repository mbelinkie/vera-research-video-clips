import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import {
  LocalFileThumbnailUploadMaxBytes,
  LocalFileVideoPreviewLimitMs,
  LocalFileVideoPreviewMaxBytes,
  MaxAudioDurationMs,
  MaxSpeechWavBytes,
} from "@research-video/contracts";
import { z } from "zod";
import { readImageExifOrientation } from "./image-exif-orientation.ts";
import { SpawnMediaCommandRunner } from "./index.ts";

type Tools = { ffmpeg: string; ffprobe: string };
const runner = new SpawnMediaCommandRunner();
const inputOptions = ["-protocol_whitelist", "fd"];
const environment = {
  PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
  LC_ALL: "C",
};
// FFmpeg autorotates before this filter (including reciprocating SAR on a
// quarter turn). Fit the displayed rectangle directly into 320x320, without
// allocating an intermediate anamorphic expansion. Round the fitted axis to
// the nearest even size, bounded by the original displayed axis and 320,
// matching the existing square-pixel scaling for ordinary dimensions.
const displayedWidth = "iw*if(gt(sar,0),sar,1)";
const scale =
  `scale=w='max(2,min(2*floor(min(320,${displayedWidth})/2),2*floor((320*(${displayedWidth})/ih+1)/2)))'` +
  `:h='max(2,min(2*floor(min(320,ih)/2),2*floor((320*ih/(${displayedWidth})+1)/2)))',setsar=1`;
const playbackScale =
  "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
const imageScale =
  "scale=w='min(320,iw)':h='min(320,ih)':force_original_aspect_ratio=decrease,setsar=1";
const imageDemuxers = "png_pipe,jpeg_pipe,webp_pipe";
const ProbeSchema = z.object({
  format: z.object({ format_name: z.string(), duration: z.coerce.number() }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      codec_name: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      sample_aspect_ratio: z.string().optional(),
      tags: z.object({ rotate: z.coerce.number().optional() }).optional(),
      side_data_list: z
        .array(z.object({ rotation: z.number().optional() }))
        .optional(),
      disposition: z.object({ attached_pic: z.number().optional() }).optional(),
    }),
  ),
});

// A quarter turn (display matrix side data or the legacy rotate tag) swaps the
// displayed width and height; FFmpeg applies the same rotation to previews.
function quarterTurn(stream: {
  tags?: { rotate?: number | undefined } | undefined;
  side_data_list?: { rotation?: number | undefined }[] | undefined;
}) {
  const rotation =
    stream.side_data_list?.find(({ rotation }) => rotation !== undefined)
      ?.rotation ??
    stream.tags?.rotate ??
    0;
  return Math.abs(Math.round(rotation)) % 180 === 90;
}

function sampleAspectRatio(value: string | undefined): number {
  const match = /^(\d+):(\d+)$/u.exec(value ?? "");
  if (!match) return 1;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  )
    return 1;
  return numerator / denominator;
}

// Apply EXIF orientation explicitly for consistent results across decoders.
const orientationFilters = [
  "",
  "hflip",
  "hflip,vflip",
  "vflip",
  "transpose=0",
  "transpose=1",
  "transpose=3",
  "transpose=2",
];
async function scratch<T>(work: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "research-file-preview-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readOutput(path: string, max: number) {
  const { size } = await stat(path);
  if (size <= 0 || size > max) throw new Error("Invalid preview size.");
  return readFile(path);
}

export async function probeReferenceImage(
  fd: number,
  tools: Tools,
  signal?: AbortSignal,
) {
  const { stdout } = await runner.run(
    tools.ffprobe,
    [
      "-v",
      "error",
      "-max_alloc",
      "67108864",
      ...inputOptions,
      "-format_whitelist",
      imageDemuxers,
      "-show_entries",
      "stream=codec_name,width,height",
      "-of",
      "json",
      "fd:",
    ],
    { inputFd: fd, timeoutMs: 20_000, environment, ...(signal && { signal }) },
  );
  const {
    streams: [image],
  } = z
    .object({
      streams: z
        .array(
          z.object({
            codec_name: z.enum(["mjpeg", "png", "webp"]),
            width: z.number().int().positive().max(32_768),
            height: z.number().int().positive().max(32_768),
          }),
        )
        .length(1),
    })
    .parse(JSON.parse(stdout));
  if (!image || image.width * image.height > 25_000_000)
    throw new Error("The image exceeds the maximum dimensions.");
  const turned = readImageExifOrientation(fd) >= 5;
  return {
    width: turned ? image.height : image.width,
    height: turned ? image.width : image.height,
    format: image.codec_name === "mjpeg" ? ("jpeg" as const) : image.codec_name,
  };
}

export async function renderReferenceImage(
  fd: number,
  tools: Tools,
  signal?: AbortSignal,
  jpeg = false,
) {
  const orient = orientationFilters[readImageExifOrientation(fd) - 1];
  return scratch(async (dir) => {
    const thumbnail = join(dir, jpeg ? "thumbnail.jpg" : "thumbnail.png");
    await runner.run(
      tools.ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-max_alloc",
        "67108864",
        ...inputOptions,
        "-format_whitelist",
        imageDemuxers,
        "-noautorotate",
        "-i",
        "fd:",
        "-map",
        "0:v:0",
        "-map_metadata",
        "-1",
        "-vf",
        orient ? `${orient},${imageScale}` : imageScale,
        "-frames:v",
        "1",
        ...(jpeg
          ? ["-c:v", "mjpeg", "-q:v", "5"]
          : ["-c:v", "png", "-pix_fmt", "rgba"]),
        thumbnail,
      ],
      {
        inputFd: fd,
        timeoutMs: 20_000,
        environment,
        ...(signal && { signal }),
      },
    );
    return readOutput(thumbnail, LocalFileThumbnailUploadMaxBytes);
  });
}

export async function probeReferenceVideo(
  fd: number,
  tools: Tools,
  signal?: AbortSignal,
) {
  const { stdout } = await runner.run(
    tools.ffprobe,
    [
      "-v",
      "error",
      "-max_alloc",
      "67108864",
      ...inputOptions,
      "-format_whitelist",
      "mov,matroska,webm",
      "-show_entries",
      "format=format_name,duration:stream=codec_type,codec_name,width,height,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation:stream_disposition=attached_pic",
      "-of",
      "json",
      "fd:",
    ],
    { inputFd: fd, timeoutMs: 20_000, environment, ...(signal && { signal }) },
  );
  const { format, streams } = ProbeSchema.parse(JSON.parse(stdout));
  const video = streams.find(
    (stream) =>
      stream.codec_type === "video" && !stream.disposition?.attached_pic,
  );
  const durationMs = Math.round(format.duration * 1000);
  if (
    !video?.width ||
    !video.height ||
    video.width > 32_768 ||
    video.height > 32_768 ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0
  )
    throw new Error("No supported video track was found.");
  // The sample aspect ratio applies to the coded horizontal axis, before
  // display rotation. Keep raw stream dimensions for admission checks.
  const displayWidth = Math.max(
    1,
    Math.round(video.width * sampleAspectRatio(video.sample_aspect_ratio)),
  );
  if (!Number.isSafeInteger(displayWidth) || displayWidth > 32_768)
    throw new Error("No supported video track was found.");
  const turned = quarterTurn(video);
  return {
    width: turned ? video.height : displayWidth,
    height: turned ? displayWidth : video.height,
    durationMs,
    container: format.format_name,
    streams,
  };
}

export async function renderReferenceVideo(
  fd: number,
  tools: Tools,
  signal?: AbortSignal,
  renderPoster = true,
) {
  return scratch(async (dir) => {
    const thumbnail = join(dir, "thumbnail.png");
    const preview = join(dir, "preview.mp4");
    await runner.run(
      tools.ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-max_alloc",
        "67108864",
        ...inputOptions,
        "-format_whitelist",
        "mov,matroska,webm",
        "-i",
        "fd:",
        "-map",
        "0:V:0",
        "-map",
        "0:a:0?",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-vf",
        scale,
        "-t",
        String((LocalFileVideoPreviewLimitMs - 100) / 1000),
        "-r",
        "15",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-b:v",
        "260k",
        "-maxrate",
        "300k",
        "-bufsize",
        "300k",
        "-c:a",
        "aac",
        "-b:a",
        "24k",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-movflags",
        "+faststart",
        "-fs",
        String(LocalFileVideoPreviewMaxBytes),
        preview,
        ...(renderPoster
          ? [
              "-map",
              "0:V:0",
              "-map_metadata",
              "-1",
              "-vf",
              scale,
              "-frames:v",
              "1",
              "-c:v",
              "png",
              thumbnail,
            ]
          : []),
      ],
      {
        inputFd: fd,
        timeoutMs: 45_000,
        environment,
        ...(signal && { signal }),
      },
    );
    return {
      preview: await readOutput(preview, LocalFileVideoPreviewMaxBytes),
      thumbnail: renderPoster
        ? await readOutput(thumbnail, LocalFileThumbnailUploadMaxBytes)
        : undefined,
    };
  });
}

// The caller supplies a freshly opened, verified seekable descriptor and
// checks the upper offset bound against its source duration. It owns the fd
// until done settles. Consume the stream or destroy it, and always await done.
export function streamReferencePlayback(
  fd: number,
  tools: Tools,
  { startSeconds, signal }: { startSeconds: number; signal?: AbortSignal },
): { stream: Readable; done: Promise<void> } {
  if (
    !Number.isFinite(startSeconds) ||
    startSeconds < 0 ||
    startSeconds >= 1e21
  )
    throw new Error("Invalid playback start time.");
  if (!tools.ffmpeg.trim() || tools.ffmpeg.includes("\0"))
    throw new Error("Media provider executable is invalid.");
  if (signal?.aborted) throw new Error("Playback canceled.");

  const child = spawn(
    tools.ffmpeg,
    [
      "-nostdin",
      "-v",
      "error",
      "-max_alloc",
      "67108864",
      ...inputOptions,
      "-format_whitelist",
      "mov,matroska,webm",
      "-ss",
      startSeconds.toFixed(6),
      "-i",
      "fd:",
      "-map",
      "0:V:0",
      "-map",
      "0:a:0?",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-vf",
      playbackScale,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "23",
      "-maxrate",
      "4M",
      "-bufsize",
      "8M",
      // Emit playable fragments regularly, including on low-frame-rate input.
      "-force_key_frames",
      "expr:gte(t,n_forced*2)",
      "-c:a",
      "aac",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { shell: false, stdio: [fd, "pipe", "pipe"], env: { ...environment } },
    // Node's numeric stdin descriptor overload does not express the two
    // guaranteed output pipes in its return type.
  ) as ChildProcessByStdio<null, Readable, Readable>;
  const stream = child.stdout;
  // Drain only stderr; stdout must remain binary and backpressure-aware.
  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
  });

  let failure: Error | undefined;
  let exited = false;
  let closed = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const clearKill = () => {
    if (killTimer) clearTimeout(killTimer);
    killTimer = undefined;
  };
  const terminate = (reason: Error) => {
    if (closed) return;
    failure ??= reason;
    if (!exited && child.pid !== undefined && !killTimer) {
      // Arm escalation first: kill itself can synchronously emit an error.
      killTimer = setTimeout(() => {
        if (!exited && !closed) child.kill("SIGKILL");
      }, 2_000);
      killTimer.unref();
      child.kill("SIGTERM");
    }
    if (!stream.destroyed) stream.destroy(failure);
  };
  const onAbort = () => terminate(new Error("Playback canceled."));

  const done = new Promise<void>((resolve, reject) => {
    child.on("error", () => {
      terminate(new Error("Could not run the configured playback command."));
    });
    child.stderr.on("error", () => {
      terminate(new Error("Could not read playback diagnostics."));
    });
    child.once("exit", () => {
      exited = true;
      clearKill();
    });
    stream.on("error", (error: Error) => terminate(error));
    stream.once("close", () => {
      if (!stream.readableEnded && !closed)
        terminate(new Error("Playback stream closed before completion."));
    });
    child.once("close", (code, childSignal) => {
      closed = true;
      clearKill();
      signal?.removeEventListener("abort", onAbort);
      // Node's internal stdout close listener can emit child close before our
      // stream close listener runs. Do not resolve a destroyed partial stream.
      if (stream.destroyed && !stream.readableEnded && code === 0) {
        failure ??= new Error("Playback stream closed before completion.");
      }
      if (code !== 0 && !failure) {
        // Do not expose arbitrary source metadata or paths from FFmpeg stderr.
        const status = childSignal ?? String(code ?? "unknown");
        failure = new Error(
          `Playback transcode failed (${status})${stderrTail.trim() ? ": FFmpeg reported an error" : ""}.`,
        );
      }
      if (failure) {
        if (!stream.destroyed) stream.destroy(failure);
        reject(failure);
      } else {
        resolve();
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  // A slow consumer can observe done after reading stdout; keep early child
  // failures handled without changing the returned promise's rejection.
  void done.catch(() => {});
  return { stream, done };
}

export async function verifyReferencePreview(
  bytes: Buffer,
  tools: Tools,
  originalDurationMs: number,
  signal?: AbortSignal,
) {
  if (
    bytes.length > LocalFileVideoPreviewMaxBytes ||
    bytes.toString("ascii", 4, 8) !== "ftyp"
  )
    throw new Error("Invalid MP4 preview.");
  return scratch(async (dir) => {
    const path = join(dir, "supplied.mp4");
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    const input = await open(path);
    try {
      const { width, height, durationMs, streams } = await probeReferenceVideo(
        input.fd,
        tools,
        signal,
      );
      const video = streams.find(
        (stream) =>
          stream.codec_type === "video" && !stream.disposition?.attached_pic,
      );
      const audio = streams.filter(({ codec_type }) => codec_type === "audio");
      // Display dimensions can conceal an oversized coded track when SAR
      // compresses its width. Both rectangles must satisfy the admission cap.
      if (
        !video?.width ||
        !video.height ||
        video.width > 320 ||
        video.height > 320 ||
        width > 320 ||
        height > 320 ||
        durationMs >
          Math.min(LocalFileVideoPreviewLimitMs, originalDurationMs) + 100 ||
        streams.length !== 1 + audio.length ||
        audio.length > 1 ||
        !streams.some(
          ({ codec_type, codec_name }) =>
            codec_type === "video" && codec_name === "h264",
        ) ||
        audio.some(({ codec_name }) => codec_name !== "aac")
      )
        throw new Error("Invalid MP4 preview tracks or bounds.");
    } finally {
      await input.close();
    }
    // Re-encode the admitted tracks so container attachments, metadata and
    // trailing bytes from the submitted file can never reach shared storage.
    const renderInput = await open(path);
    try {
      return (await renderReferenceVideo(renderInput.fd, tools, signal, false))
        .preview;
    } finally {
      await renderInput.close();
    }
  });
}

export const SpeechDurationMessage =
  "Local speech transcription supports recordings up to 30 minutes.";

export const SpeechSizeMessage =
  "The extracted speech audio is too large to transcribe. Use a recording of 30 minutes or less.";

export async function extractReferenceSpeech(
  fd: number,
  tools: Tools,
  durationMs: number,
  signal?: AbortSignal,
) {
  if (durationMs > MaxAudioDurationMs) throw new Error(SpeechDurationMessage);
  return scratch(async (dir) => {
    const path = join(dir, "speech.wav");
    await runner.run(
      tools.ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-max_alloc",
        "67108864",
        ...inputOptions,
        "-format_whitelist",
        "mov,matroska,webm",
        "-i",
        "fd:",
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        // Pad a late audio start with silence so WAV time equals source time.
        "-af",
        "aresample=async=1:first_pts=0",
        "-t",
        String(durationMs / 1000),
        "-c:a",
        "pcm_s16le",
        "-ar",
        "16000",
        "-ac",
        "1",
        path,
      ],
      {
        inputFd: fd,
        timeoutMs: 90_000,
        environment,
        ...(signal && { signal }),
      },
    );
    const { size } = await stat(path);
    if (size > MaxSpeechWavBytes) throw new Error(SpeechSizeMessage);
    return readOutput(path, MaxSpeechWavBytes);
  });
}
