import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename as fileBasename, join } from "node:path";

import {
  CaptionTrackCandidateSchema,
  normalizeLanguageTag,
  type CaptionTrackCandidate,
  type NormalizedTranscript,
} from "@research-video/contracts";

import {
  ProviderExecutionError,
  SourceUnavailableError,
  type AcquiredCaption,
  type CaptionProvider,
} from "./index.ts";
import {
  normalizeSrtCaption,
  normalizeWebVttCaption,
} from "@research-video/transcript";

export type CommandResult = { stdout: string; stderr: string };

export interface CommandRunner {
  run(
    executable: string,
    args: readonly string[],
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      stdin?: Uint8Array;
      /** Error output as it arrives, in pieces that can split a line. */
      onStderr?: (text: string) => void;
    },
  ): Promise<CommandResult>;
}

export class SpawnCommandRunner implements CommandRunner {
  async run(
    executable: string,
    args: readonly string[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      stdin?: Uint8Array;
      onStderr?: (text: string) => void;
    } = {},
  ): Promise<CommandResult> {
    validateExecutable(executable);
    return new Promise((resolve, reject) => {
      const child = spawn(executable, [...args], {
        shell: false,
        stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"],
        ...(options.signal ? { signal: options.signal } : {}),
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.stdin);
      let stdout = "";
      let stderr = "";
      const maxOutputBytes = 4 * 1024 * 1024;
      const append = (current: string, chunk: Buffer) =>
        (current + chunk.toString("utf8")).slice(-maxOutputBytes);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk);
        options.onStderr?.(chunk.toString("utf8"));
      });
      let timedOut = false;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      const timeout = setTimeout(() => {
        timedOut = true;
        // A child can ignore SIGTERM; do not let that defeat the deadline.
        forceKill = setTimeout(() => child.kill("SIGKILL"), 1_000);
        forceKill.unref?.();
        child.kill("SIGTERM");
      }, options.timeoutMs ?? 120_000);
      timeout.unref?.();
      child.once("error", (error) => {
        clearTimeout(timeout);
        clearTimeout(forceKill);
        reject(
          new ProviderExecutionError(
            `Could not run the configured local provider: ${error.message}`,
          ),
        );
      });
      child.once("close", (code, signal) => {
        clearTimeout(timeout);
        clearTimeout(forceKill);
        if (timedOut) {
          reject(new ProviderExecutionError("Local provider timed out."));
        } else if (code === 0) resolve({ stdout, stderr });
        else {
          const detail = sanitizeProviderDetail(stderr);
          reject(
            new ProviderExecutionError(
              `Local provider exited ${signal ? `after ${signal}` : `with code ${code ?? "unknown"}`}${detail ? `: ${detail}` : "."}`,
            ),
          );
        }
      });
    });
  }
}

export type YtDlpCaptionProviderOptions = {
  executable?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
  fetcher?: typeof fetch;
  /** Called when a direct download failed and yt-dlp is started again. */
  onDirectDownloadFailed?: (durationMs: number) => void;
};

export type CaptionProviderConfiguration = {
  mode: "disabled" | "yt-dlp";
  ytDlpPath: string;
};

export function createCaptionProvider(
  configuration: CaptionProviderConfiguration,
  runner?: CommandRunner,
  onDirectDownloadFailed?: (durationMs: number) => void,
): CaptionProvider | undefined {
  return configuration.mode === "yt-dlp"
    ? new YtDlpCaptionProvider({
        executable: configuration.ytDlpPath,
        ...(runner ? { runner } : {}),
        ...(onDirectDownloadFailed ? { onDirectDownloadFailed } : {}),
      })
    : undefined;
}

/** Running YouTube's player script only unlocks media, and takes 10 seconds or
 * more. Without it yt-dlp stops asking its usual first client, the only one of
 * the two that lists a children's video's own captions, so both are named. */
const CAPTIONS_ONLY = [
  "--no-js-runtimes",
  "--extractor-args",
  "youtube:player_client=tv_samsung,visionos",
];

const DIRECT_DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_CAPTION_BYTES = 16 * 1024 * 1024;

export class YtDlpCaptionProvider implements CaptionProvider {
  readonly #executable: string;
  readonly #runner: CommandRunner;
  readonly #timeoutMs: number;
  readonly #fetcher: typeof fetch;
  readonly #onDirectDownloadFailed: ((durationMs: number) => void) | undefined;

  constructor(options: YtDlpCaptionProviderOptions = {}) {
    this.#executable = options.executable ?? "yt-dlp";
    validateExecutable(this.#executable);
    this.#runner = options.runner ?? new SpawnCommandRunner();
    this.#timeoutMs = options.timeoutMs ?? 120_000;
    this.#fetcher =
      options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
    this.#onDirectDownloadFailed = options.onDirectDownloadFailed;
  }

  async discover(
    videoId: string,
    signal?: AbortSignal,
    scratchDirectory?: string,
  ): Promise<CaptionTrackCandidate[]> {
    validateVideoId(videoId);
    if (scratchDirectory !== undefined)
      validateScratchDirectory(scratchDirectory);
    const lookup = this.#runner.run(
      this.#executable,
      [
        "--no-config",
        "--no-playlist",
        "--skip-download",
        ...CAPTIONS_ONLY,
        "--print",
        "%(language|-)s\t%(subtitles|-)l\t%(automatic_captions|-)l",
        "--no-warnings",
        // Printing alone is a dry run, which would not save the lookup.
        ...(scratchDirectory === undefined
          ? []
          : [
              "--no-simulate",
              "--write-info-json",
              "--output",
              `infojson:${lookupPath(scratchDirectory, videoId)}`,
            ]),
        "--",
        canonicalVideoUrl(videoId),
      ],
      { timeoutMs: this.#timeoutMs, ...(signal ? { signal } : {}) },
    );
    const result = await lookup.catch((error: unknown) => {
      throw error instanceof ProviderExecutionError &&
        isUnavailableVideo(error.message)
        ? new SourceUnavailableError("YouTube reports the video unavailable.")
        : error;
    });
    const columns = result.stdout.replace(/\r?\n$/u, "").split("\t");
    if (
      columns.length !== 3 ||
      columns.some((column) => /[\r\n]/u.test(column))
    ) {
      throw new ProviderExecutionError(
        "Caption provider returned an invalid track list.",
      );
    }
    const [language, manual, automatic] = columns as [string, string, string];
    const automaticTracks = captionCandidates(automatic, "automatic", language);
    // Kept even when the automatic captions contradict it: a disagreement is
    // for a person to settle.
    const spokenLanguage =
      languageTagOf(language) ?? automaticTracks[0]?.language;
    return [...captionCandidates(manual, "manual"), ...automaticTracks].map(
      (track) => (spokenLanguage ? { ...track, spokenLanguage } : track),
    );
  }

  async acquire(
    videoId: string,
    track: CaptionTrackCandidate,
    scratchDirectory: string,
    signal?: AbortSignal,
  ): Promise<AcquiredCaption> {
    validateVideoId(videoId);
    CaptionTrackCandidateSchema.parse(track);
    if (track.downloadAccess !== "available") {
      throw new ProviderExecutionError(
        "The selected caption track is not available to this provider.",
      );
    }
    const providerLanguage = ytDlpProviderLanguage(track);
    validateScratchDirectory(scratchDirectory);
    await mkdir(scratchDirectory, { recursive: true, mode: 0o700 });
    const basename = captionBasename(videoId, track);
    const existing = await findCaptionFile(scratchDirectory, basename);
    if (existing) return acquiredCaption(videoId, track, existing);

    const download = (source: readonly string[]) =>
      this.#download(
        source,
        track,
        providerLanguage,
        scratchDirectory,
        basename,
        signal,
      );
    // The lookup that listed the tracks already holds this one's address, so
    // YouTube is asked about the video again only if that no longer works.
    const lookup = `${lookupPath(scratchDirectory, videoId)}.info.json`;
    let path: string | undefined;
    if (await isNonemptyFile(lookup)) {
      try {
        path =
          (await this.#downloadDirectly(
            lookup,
            track,
            providerLanguage,
            scratchDirectory,
            basename,
            signal,
          )) ?? (await download(["--load-info-json", lookup]));
      } catch (error) {
        if (signal?.aborted) throw error;
      } finally {
        // It holds signed media addresses and is good for one download.
        await rm(lookup, { force: true });
      }
    }
    path ??= await download(["--", canonicalVideoUrl(videoId)]);
    return acquiredCaption(videoId, track, path);
  }

  /** Starting yt-dlp takes seconds on a busy computer, and the lookup already
   * says where the file is (#1179). Nothing when it can't be had this way. */
  async #downloadDirectly(
    lookup: string,
    track: CaptionTrackCandidate,
    providerLanguage: string,
    scratchDirectory: string,
    basename: string,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const address = await captionAddress(lookup, track.kind, providerLanguage);
    if (!address) return undefined;
    const started = performance.now();
    const attempt = await mkdtemp(join(scratchDirectory, `.${basename}-`));
    try {
      const deadline = AbortSignal.timeout(DIRECT_DOWNLOAD_TIMEOUT_MS);
      const response = await this.#fetcher(address, {
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) throw new Error("No captions.");
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_CAPTION_BYTES) throw new Error("Captions too large.");
        chunks.push(chunk);
      }
      const contents = Buffer.concat(chunks);
      // YouTube can answer 200 with an empty body or an error page.
      if (!/^\uFEFF?WEBVTT(?:\s|$)/u.test(contents.toString("utf8", 0, 16)))
        throw new Error("Not a caption file.");
      const name = `${basename}.${providerLanguage}.vtt`;
      await writeFile(join(attempt, name), contents, { mode: 0o600 });
      const completed = join(scratchDirectory, name);
      await rename(join(attempt, name), completed);
      return completed;
    } catch {
      signal?.throwIfAborted();
      this.#onDirectDownloadFailed?.(performance.now() - started);
      return undefined;
    } finally {
      await rm(attempt, { recursive: true, force: true });
    }
  }

  async #download(
    source: readonly string[],
    track: CaptionTrackCandidate,
    providerLanguage: string,
    scratchDirectory: string,
    basename: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    // A failed or interrupted downloader may leave a nonempty, valid-looking
    // VTT. Keep its output out of the cache until the command succeeds.
    const attempt = await mkdtemp(join(scratchDirectory, `.${basename}-`));
    try {
      await this.#runner.run(
        this.#executable,
        [
          "--no-config",
          "--no-playlist",
          "--skip-download",
          ...CAPTIONS_ONLY,
          track.kind === "manual" ? "--write-subs" : "--write-auto-subs",
          track.kind === "manual" ? "--no-write-auto-subs" : "--no-write-subs",
          "--sub-langs",
          providerLanguage,
          "--sub-format",
          "vtt",
          "--output",
          join(attempt, `${basename}.%(ext)s`),
          ...source,
        ],
        { timeoutMs: this.#timeoutMs, ...(signal ? { signal } : {}) },
      );
      const path = await findCaptionFile(attempt, basename);
      if (!path) {
        throw new ProviderExecutionError(
          "Caption provider completed without producing the selected VTT track.",
        );
      }
      const completed = join(scratchDirectory, fileBasename(path));
      await rename(path, completed);
      return completed;
    } finally {
      await rm(attempt, { recursive: true, force: true });
    }
  }
}

/** `original` is the track these captions translate, if they do. Published
 * tracks are read back together, so both use its schema version. */
export async function normalizeAcquiredCaption(
  caption: AcquiredCaption,
  original?: NormalizedTranscript["track"],
) {
  const contents = await readFile(caption.path);
  const normalize =
    caption.format === "srt" ? normalizeSrtCaption : normalizeWebVttCaption;
  return normalize({
    contents,
    videoId: caption.videoId,
    language: caption.track.language,
    source: caption.track.kind === "manual" ? "youtube-manual" : "youtube-auto",
    provider: caption.provider,
    ...(original
      ? { sourceTrackId: original.id, schemaVersion: original.schemaVersion }
      : {}),
  });
}

function captionCandidates(
  source: string,
  kind: "manual" | "automatic",
  sourceLanguage = "-",
): CaptionTrackCandidate[] {
  let entries = source
    .split(", ")
    .filter((language) => language !== "live_chat");
  if (kind === "automatic") {
    const originals = entries.filter((language) => language.endsWith("-orig"));
    entries =
      originals.length > 0
        ? originals
        : entries.filter((language) => sameLanguage(language, sourceLanguage));
  }
  return entries
    .flatMap((providerLanguage) => {
      const language = isProviderLanguage(providerLanguage)
        ? languageTagOf(providerLanguage)
        : undefined;
      // One unreadable track must not hide the usable ones or fail the job.
      if (!language) return [];
      return CaptionTrackCandidateSchema.parse({
        id: `yt-dlp:${kind}:${providerLanguage}`,
        language,
        kind,
        translatable: false,
        downloadAccess: "available",
      });
    })
    .sort(
      (left, right) =>
        left.language.localeCompare(right.language) ||
        left.id.localeCompare(right.id),
    );
}

function sameLanguage(left: string, right: string) {
  return (
    normalizeLanguage(left).split("-")[0] ===
    normalizeLanguage(right).split("-")[0]
  );
}

function normalizeLanguage(language: string) {
  return language.trim().toLowerCase().replaceAll("_", "-");
}

/** YouTube names an uploaded track by appending its 11-character ID. */
const trackIdSuffix = /-[\w-]{11}$/u;

function languageTagOf(providerLanguage: string): string | undefined {
  const named = providerLanguage.endsWith("-orig")
    ? providerLanguage.slice(0, -"-orig".length)
    : providerLanguage;
  // The whole value first: "sr-Latn-ekavsk" also ends in eleven characters.
  return [named, named.replace(trackIdSuffix, "")].find(isLanguageTag);
}

function isLanguageTag(value: string) {
  try {
    normalizeLanguageTag(value);
    return value.length >= 2;
  } catch {
    return false;
  }
}

function isProviderLanguage(providerLanguage: string) {
  // yt-dlp interprets "all" and regex expressions as selectors, not one track.
  const base = /^[a-z]{2,8}(?:[-_][a-z0-9]{1,8})*$/iu;
  return (
    (base.test(providerLanguage) ||
      base.test(providerLanguage.replace(trackIdSuffix, ""))) &&
    providerLanguage.toLowerCase() !== "all"
  );
}

function ytDlpProviderLanguage(track: CaptionTrackCandidate) {
  const prefix = `yt-dlp:${track.kind}:`;
  if (!track.id.startsWith(prefix)) {
    throw new ProviderExecutionError(
      "The selected caption track does not belong to this provider.",
    );
  }
  const providerLanguage = track.id.slice(prefix.length);
  if (!isProviderLanguage(providerLanguage)) {
    throw new ProviderExecutionError(
      "The selected caption track has an invalid provider language.",
    );
  }
  return providerLanguage;
}

function captionBasename(videoId: string, track: CaptionTrackCandidate) {
  const digest = createHash("sha256")
    .update(`${track.kind}:${track.language}:${track.id}`)
    .digest("hex")
    .slice(0, 12);
  return `caption-${videoId}-${digest}`;
}

function lookupPath(scratchDirectory: string, videoId: string) {
  return join(scratchDirectory, `.lookup-${videoId}`);
}

function validateScratchDirectory(scratchDirectory: string) {
  if (!scratchDirectory || scratchDirectory.includes("\0")) {
    throw new ProviderExecutionError("Caption scratch directory is invalid.");
  }
}

/** Where the saved lookup says the track's VTT is. YouTube addresses only. */
async function captionAddress(
  lookup: string,
  kind: CaptionTrackCandidate["kind"],
  providerLanguage: string,
): Promise<URL | undefined> {
  try {
    const info = JSON.parse(await readFile(lookup, "utf8")) as Record<
      string,
      Record<string, { ext?: unknown; url?: unknown }[]> | undefined
    >;
    const tracks = info[kind === "manual" ? "subtitles" : "automatic_captions"];
    const file = tracks?.[providerLanguage]?.find(({ ext }) => ext === "vtt");
    if (typeof file?.url !== "string") return undefined;
    const address = new URL(file.url);
    return address.protocol === "https:" &&
      address.hostname === "www.youtube.com" &&
      address.pathname === "/api/timedtext"
      ? address
      : undefined;
  } catch {
    return undefined;
  }
}

async function isNonemptyFile(path: string) {
  return stat(path).then(
    (details) => details.isFile() && details.size > 0,
    () => false,
  );
}

async function findCaptionFile(
  scratchDirectory: string,
  basename: string,
): Promise<string | undefined> {
  const candidates = (await readdir(scratchDirectory))
    .filter((name) => name.startsWith(`${basename}.`) && name.endsWith(".vtt"))
    .sort();
  for (const name of candidates) {
    const path = join(scratchDirectory, name);
    if (await isNonemptyFile(path)) return path;
  }
  return undefined;
}

async function acquiredCaption(
  videoId: string,
  track: CaptionTrackCandidate,
  path: string,
): Promise<AcquiredCaption> {
  const details = await stat(path);
  return {
    videoId,
    track,
    path,
    format: "vtt",
    byteSize: details.size,
    provider: "yt-dlp",
  };
}

/** yt-dlp names the video, then repeats YouTube's reason. Rate limits borrow
 * the same opening words, and say to try again later. */
function isUnavailableVideo(message: string) {
  return (
    /\[youtube\] [\w-]{11}: (?:(?:this )?video (?:is )?unavailable|private video|this video (?:has been removed|is private|is no longer available))/iu.test(
      message,
    ) && !/try again later|rate-limited/iu.test(message)
  );
}

function canonicalVideoUrl(videoId: string) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

function validateVideoId(videoId: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new ProviderExecutionError("Invalid YouTube video ID.");
  }
}

function validateExecutable(executable: string) {
  if (!executable.trim() || executable.includes("\0")) {
    throw new ProviderExecutionError(
      "Configured caption-provider executable is invalid.",
    );
  }
}

function sanitizeProviderDetail(stderr: string) {
  return stderr
    .replaceAll(/https?:\/\/\S+/gi, "[URL redacted]")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}
