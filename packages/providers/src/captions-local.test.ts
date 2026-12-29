import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderExecutionError, type AcquiredCaption } from "./index.ts";
import {
  createCaptionProvider,
  normalizeAcquiredCaption,
  SpawnCommandRunner,
  YtDlpCaptionProvider,
  type CommandRunner,
} from "./captions-local.ts";
import { WebVttNormalizationError } from "@research-video/transcript";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
const videoId = "-abcdefghij";
const track = {
  id: "yt-dlp:manual:en",
  language: "en",
  kind: "manual",
  translatable: false,
  downloadAccess: "available",
} as const;
const result = { stdout: "", stderr: "" };
let scratch: string;

beforeEach(async () => {
  spawn.mockReset();
  spawn.mockImplementation(() => {
    throw new Error("Unexpected spawn");
  });
  scratch = await mkdtemp(join(tmpdir(), "caption-local-test-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(scratch, { recursive: true, force: true });
});

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  spawn.mockReturnValue(child);
  return child;
}

async function executionFailure(pending: Promise<unknown>, message: RegExp) {
  await expect(pending).rejects.toBeInstanceOf(ProviderExecutionError);
  await expect(pending).rejects.toMatchObject({
    code: "provider_execution_failed",
    retryable: true,
    message: expect.stringMatching(message),
  });
}

describe("local caption adapter", () => {
  it("does not invoke a disabled provider", () => {
    const run = vi.fn<CommandRunner["run"]>();
    expect(
      createCaptionProvider({ mode: "disabled", ytDlpPath: "unused" }, { run }),
    ).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps an option-looking valid video ID behind the URL operand boundary", async () => {
    const run = vi
      .fn<CommandRunner["run"]>()
      .mockResolvedValue({ stdout: "en\ten\t-\n", stderr: "" });
    const provider = new YtDlpCaptionProvider({
      runner: { run },
      timeoutMs: 123,
    });
    const signal = new AbortController().signal;
    await expect(provider.discover(videoId, signal)).resolves.toEqual([
      { ...track, spokenLanguage: "en" },
    ]);
    expect(run.mock.calls[0]?.[1].slice(-2)).toEqual([
      "--",
      "https://www.youtube.com/watch?v=" + videoId,
    ]);
    expect(run.mock.calls[0]?.[2]).toEqual({ signal, timeoutMs: 123 });
    await executionFailure(
      provider.acquire(videoId, track, scratch, signal),
      /without producing/,
    );
    expect(run.mock.calls[1]?.[1].slice(-2)).toEqual([
      "--",
      "https://www.youtube.com/watch?v=" + videoId,
    ]);
    expect(run.mock.calls[1]?.[2]).toEqual({ signal, timeoutMs: 123 });
  });

  it.each(["--help", "--output=/tmp/file", "https://example.com/"])(
    "rejects raw input %s before invoking the runner",
    async (raw) => {
      const run = vi.fn<CommandRunner["run"]>();
      const provider = new YtDlpCaptionProvider({ runner: { run } });
      await executionFailure(
        provider.discover(raw),
        /Invalid YouTube video ID/,
      );
      await executionFailure(
        provider.acquire(raw, track, scratch),
        /Invalid YouTube video ID/,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each(["--help", "all", ".*", "en,es", "en|es", "-en"])(
    "rejects a forged provider language %s before invocation",
    async (language) => {
      const run = vi.fn<CommandRunner["run"]>().mockResolvedValue(result);
      const provider = new YtDlpCaptionProvider({ runner: { run } });
      await executionFailure(
        provider.acquire(
          videoId,
          { ...track, id: "yt-dlp:manual:" + language },
          scratch,
        ),
        /invalid provider language/,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each(["missing", "empty", "wrong basename"])(
    "rejects %s output from a successful command",
    async (kind) => {
      const run = vi.fn<CommandRunner["run"]>(async (_exe, args) => {
        const template = args[args.indexOf("--output") + 1]!;
        if (kind === "empty")
          await writeFile(template.replace("%(ext)s", "en.vtt"), "");
        if (kind === "wrong basename")
          await writeFile(join(scratch, "unrelated.en.vtt"), "WEBVTT");
        return result;
      });
      const provider = new YtDlpCaptionProvider({ runner: { run } });
      await executionFailure(
        provider.acquire(videoId, track, scratch),
        /without producing/,
      );
      expect(run).toHaveBeenCalledTimes(1);
      expect(await readdir(scratch)).toEqual(
        kind === "wrong basename" ? ["unrelated.en.vtt"] : [],
      );
    },
  );

  it("retries incomplete output and reuses only completed tracks", async () => {
    const otherTrack = { ...track, id: "yt-dlp:manual:es", language: "es" };
    const firstCue = "WEBVTT\n\n00:00.000 --> 00:01.000\nFirst cue\n";
    const secondCue = "\n00:01.000 --> 00:02.000\nSecond cue\n";
    let attempts = 0;
    const run = vi.fn<CommandRunner["run"]>(async (_exe, args) => {
      const template = args[args.indexOf("--output") + 1]!;
      const language = args[args.indexOf("--sub-langs") + 1]!;
      const path = template.replace("%(ext)s", `${language}.vtt`);
      if (language === "es") {
        await writeFile(path, "WEBVTT\n\n00:00.000 --> 00:01.000\nHola\n");
      } else {
        attempts++;
        await writeFile(path, firstCue + (attempts === 1 ? "" : secondCue));
        if (attempts === 1) throw new ProviderExecutionError("Interrupted");
      }
      return result;
    });
    const provider = new YtDlpCaptionProvider({ runner: { run } });
    const other = await provider.acquire(videoId, otherTrack, scratch);
    await executionFailure(
      provider.acquire(videoId, track, scratch),
      /Interrupted/,
    );
    const remainingAfterFailure = await readdir(scratch);

    const acquired = await provider.acquire(videoId, track, scratch);
    expect(attempts).toBe(2);
    expect(remainingAfterFailure).toEqual([basename(other.path)]);
    expect((await normalizeAcquiredCaption(acquired)).segments).toMatchObject([
      { startMs: 0, endMs: 1000, text: "First cue" },
      { startMs: 1000, endMs: 2000, text: "Second cue" },
    ]);
    await expect(provider.acquire(videoId, track, scratch)).resolves.toEqual(
      acquired,
    );
    await expect(
      provider.acquire(videoId, otherTrack, scratch),
    ).resolves.toEqual(other);
    expect((await normalizeAcquiredCaption(other)).segments).toMatchObject([
      { text: "Hola" },
    ]);
    expect(run).toHaveBeenCalledTimes(3);
    expect((await readdir(scratch)).sort()).toEqual(
      [basename(acquired.path), basename(other.path)].sort(),
    );
  });

  describe("with a scratch directory shared by lookup and download", () => {
    const vtt = "WEBVTT\n\n00:00.000 --> 00:01.000\nFirst cue\n";
    /** Writes what yt-dlp would, and says how each download was asked for. */
    function lookupRunner(reused: "works" | "fails" | "writes nothing") {
      const downloads: string[] = [];
      const run = vi.fn<CommandRunner["run"]>(async (_exe, args) => {
        const output = args[args.indexOf("--output") + 1]!;
        if (args.includes("--write-info-json")) {
          await writeFile(
            output.replace(/^infojson:/u, "") + ".info.json",
            JSON.stringify({ id: videoId }),
          );
          return { stdout: "en\ten\t-\n", stderr: "" };
        }
        const loaded = args.indexOf("--load-info-json");
        downloads.push(loaded < 0 ? "fresh" : "reused");
        if (loaded >= 0) {
          expect(JSON.parse(await readFile(args[loaded + 1]!, "utf8"))).toEqual(
            { id: videoId },
          );
          expect(args.join(" ")).not.toContain("youtube.com");
          if (reused === "fails") throw new ProviderExecutionError("Expired");
          if (reused === "writes nothing") return result;
        }
        await writeFile(output.replace("%(ext)s", "en.vtt"), vtt);
        return result;
      });
      return {
        run,
        downloads,
        provider: new YtDlpCaptionProvider({ runner: { run } }),
      };
    }

    it("never runs YouTube's player script, which only media needs", async () => {
      const { run, downloads, provider } = lookupRunner("fails");
      await provider.discover(videoId, undefined, scratch);
      await provider.acquire(videoId, track, scratch);
      expect(downloads).toEqual(["reused", "fresh"]);
      expect(run).toHaveBeenCalledTimes(3);
      for (const [, args] of run.mock.calls) {
        expect(args).toContain("--no-js-runtimes");
        // yt-dlp drops tv_samsung without a script runtime unless it is named,
        // and with it the captions uploaded for a children's video.
        expect(args[args.indexOf("--extractor-args") + 1]).toBe(
          "youtube:player_client=tv_samsung,visionos",
        );
      }
    });

    it("asks YouTube about the video once", async () => {
      const { downloads, provider } = lookupRunner("works");
      await provider.discover(videoId, undefined, scratch);
      const caption = await provider.acquire(videoId, track, scratch);
      expect(downloads).toEqual(["reused"]);
      // The saved lookup holds signed media addresses.
      expect(await readdir(scratch)).toEqual([basename(caption.path)]);
    });

    it.each(["fails", "writes nothing"] as const)(
      "asks again when the saved lookup %s",
      async (reused) => {
        const { downloads, provider } = lookupRunner(reused);
        await provider.discover(videoId, undefined, scratch);
        const caption = await provider.acquire(videoId, track, scratch);
        expect(downloads).toEqual(["reused", "fresh"]);
        expect(await readdir(scratch)).toEqual([basename(caption.path)]);
      },
    );

    describe("when the lookup says where the file is", () => {
      const address = "https://www.youtube.com/api/timedtext?v=fixture&fmt=vtt";
      async function acquireFrom(
        url: string,
        respond: () => Promise<Response>,
        signal?: AbortSignal,
      ) {
        const { run, downloads } = lookupRunner("works");
        const fetcher = vi.fn<typeof fetch>(respond);
        const failed = vi.fn();
        const provider = new YtDlpCaptionProvider({
          runner: { run },
          fetcher,
          onDirectDownloadFailed: failed,
        });
        await provider.discover(videoId, undefined, scratch);
        const [lookup] = await readdir(scratch);
        await writeFile(
          join(scratch, lookup!),
          JSON.stringify({
            id: videoId,
            subtitles: {
              en: [
                { ext: "json3", url: address.replace("vtt", "json3") },
                { ext: "vtt", url },
              ],
            },
          }),
        );
        return {
          downloads,
          fetcher,
          failed,
          pending: provider.acquire(videoId, track, scratch, signal),
        };
      }

      it("downloads it without starting yt-dlp again", async () => {
        const { downloads, fetcher, failed, pending } = await acquireFrom(
          address,
          async () => new Response(vtt),
        );
        const caption = await pending;
        expect(await readFile(caption.path, "utf8")).toBe(vtt);
        expect(caption.byteSize).toBe(vtt.length);
        expect(String(fetcher.mock.calls[0]![0])).toBe(address);
        expect(downloads).toEqual([]);
        expect(failed).not.toHaveBeenCalled();
        // The saved lookup holds signed media addresses.
        expect(await readdir(scratch)).toEqual([basename(caption.path)]);
      });

      it.each([
        ["is refused", async () => new Response("no", { status: 429 })],
        ["is empty", async () => new Response("")],
        ["is a web page", async () => new Response("<html></html>")],
        ["drops", async () => Promise.reject(new TypeError("fetch failed"))],
      ])("uses yt-dlp when the download %s", async (_reason, respond) => {
        const { downloads, failed, pending } = await acquireFrom(
          address,
          respond,
        );
        // Its lookup is not the one yt-dlp's stand-in checks, so it asks anew.
        const caption = await pending;
        expect(await readFile(caption.path, "utf8")).toBe(vtt);
        expect(downloads.at(-1)).toBe("fresh");
        expect(failed).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
        expect(await readdir(scratch)).toEqual([basename(caption.path)]);
      });

      it.each([
        "http://www.youtube.com/api/timedtext?v=fixture",
        "https://www.youtube.com.example.test/api/timedtext",
        "https://www.youtube.com/redirect?q=elsewhere",
        "file:///etc/hosts",
      ])("never fetches %s", async (url) => {
        const { fetcher, pending } = await acquireFrom(
          url,
          async () => new Response(vtt),
        );
        await pending;
        expect(fetcher).not.toHaveBeenCalled();
      });

      it("stops when the job is canceled during the download", async () => {
        const cancel = new AbortController();
        const { downloads, pending } = await acquireFrom(
          address,
          async () => {
            cancel.abort();
            throw new TypeError("aborted");
          },
          cancel.signal,
        );
        await expect(pending).rejects.toThrow();
        expect(downloads).toEqual([]);
        expect(await readdir(scratch)).toEqual([]);
      });
    });

    it("does not ask again once the job is canceled", async () => {
      const { downloads, provider } = lookupRunner("fails");
      await provider.discover(videoId, undefined, scratch);
      await expect(
        provider.acquire(videoId, track, scratch, AbortSignal.abort()),
      ).rejects.toThrow();
      expect(downloads).toEqual(["reused"]);
      expect(await readdir(scratch)).toEqual([]);
    });
  });

  it.each(["en\ten", "en\ten\t-\nextra", "en\ten\t-\textra"])(
    "rejects malformed discovery output %s",
    async (stdout) => {
      const run = vi
        .fn<CommandRunner["run"]>()
        .mockResolvedValue({ stdout, stderr: "" });
      await executionFailure(
        new YtDlpCaptionProvider({ runner: { run } }).discover(videoId),
        /invalid track list/,
      );
    },
  );

  it.each([
    ["Video unavailable", true],
    ["Video unavailable. This video is private", true],
    ["This video is unavailable", true],
    ["Private video. Sign in if you've been granted access", true],
    ["This video has been removed by the uploader", true],
    [
      "This video is no longer available because the YouTube account associated with this video has been terminated.",
      true,
    ],
    [
      "Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube",
      false,
    ],
    ["Sign in to confirm you’re not a bot.", false],
    ["Unable to download webpage: HTTP Error 429: Too Many Requests", false],
  ])("tells a missing video from other refusals: %s", async (reason, gone) => {
    const child = fakeChild();
    const pending = new YtDlpCaptionProvider().discover(videoId);
    child.stderr.emit(
      "data",
      Buffer.from(`ERROR: [youtube] ${videoId}: ${reason}`),
    );
    child.emit("close", 1, null);
    await expect(pending).rejects.toMatchObject({
      code: gone ? "source_unavailable" : "provider_execution_failed",
      retryable: true,
    });
  });

  it("reports nonzero subprocess exit and redacts URLs without a real process", async () => {
    const child = fakeChild();
    const pending = new YtDlpCaptionProvider().acquire(videoId, track, scratch);
    // Wait for asynchronous scratch-directory inspection before emitting close.
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.emit(
      "data",
      Buffer.from("failed https://example.com/?secret=synthetic"),
    );
    child.emit("close", 2, null);
    await executionFailure(pending, /code 2: failed \[URL redacted\]/);
    await expect(pending).rejects.not.toThrow("synthetic");
  });

  it("reports spawn errors as typed provider failures", async () => {
    const child = fakeChild();
    const pending = new SpawnCommandRunner().run("yt-dlp", []);
    child.emit("error", new Error("not found"));
    await executionFailure(pending, /not found/);
  });

  it("passes error output on as it arrives", async () => {
    const child = fakeChild();
    const onStderr = vi.fn();
    const pending = new SpawnCommandRunner().run("yt-dlp", [], { onStderr });
    child.stderr.emit("data", Buffer.from("one "));
    expect(onStderr.mock.calls).toEqual([["one "]]);
    child.stderr.emit("data", Buffer.from("two"));
    child.emit("close", 0, null);
    await expect(pending).resolves.toEqual({ stdout: "", stderr: "one two" });
    expect(onStderr).toHaveBeenCalledTimes(2);
  });

  it("cannot report success after its deadline even if SIGTERM produces exit zero", async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    child.kill.mockImplementation(() => {
      child.emit("close", 0, null);
      return true;
    });
    const pending = new SpawnCommandRunner().run("yt-dlp", [], {
      timeoutMs: 25,
    });
    const asserted = executionFailure(pending, /timed out/i);
    await Promise.all([asserted, vi.advanceTimersByTimeAsync(25)]);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a timeout when the child closes with SIGTERM", async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    child.kill.mockImplementation(() => {
      child.emit("close", null, "SIGTERM");
      return true;
    });
    const pending = new SpawnCommandRunner().run("yt-dlp", [], {
      timeoutMs: 25,
    });
    await Promise.all([
      executionFailure(pending, /timed out/i),
      vi.advanceTimersByTimeAsync(25),
    ]);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("terminates a child which ignores SIGTERM before reporting the timeout", async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    child.kill.mockImplementation((signal: string) => {
      if (signal === "SIGKILL") child.emit("close", null, signal);
      return true;
    });
    const pending = new SpawnCommandRunner().run("yt-dlp", [], {
      timeoutMs: 25,
    });
    const assertion = executionFailure(pending, /timed out/i);
    // Attach a rejection observer immediately, including on a regression.
    const observed = assertion.catch((error) => error);
    await vi.advanceTimersByTimeAsync(25);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(1_000);
    try {
      expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    } finally {
      // Avoid leaving a pending mock runner when the escalation regresses.
      child.emit("close", null, "SIGKILL");
    }
    expect(await observed).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns stdout on ordinary success and cancels the deadline", async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const pending = new SpawnCommandRunner().run("yt-dlp", [], {
      timeoutMs: 25,
    });
    child.stdout.emit("data", Buffer.from("ok"));
    child.emit("close", 0, null);
    await expect(pending).resolves.toEqual({ stdout: "ok", stderr: "" });
    await vi.advanceTimersByTimeAsync(25);
    expect(child.kill).not.toHaveBeenCalled();
  });
});

describe("acquired caption normalization", () => {
  async function acquired(
    format: AcquiredCaption["format"],
    contents: string | Uint8Array,
  ): Promise<AcquiredCaption> {
    const path = join(scratch, "caption." + format);
    await writeFile(path, contents);
    return {
      format,
      path,
      track,
      videoId,
      byteSize: Buffer.byteLength(contents),
      provider: "yt-dlp",
    };
  }
  it("normalizes explicit VTT and SRT identically for equivalent overlapping cues", async () => {
    const vtt =
      "\uFEFFWEBVTT\r\n\r\n00:01.000 --> 00:03.000 align:start\r\n<b>Hello</b> &amp; world\r\n\r\n00:02.000 --> 00:04.000\r\n<i>Again</i>\r\n\r\n00:05.000 --> 00:06.000\r\n";
    const srt =
      "\uFEFF1\r\n00:00:01,000 --> 00:00:03,000 X1:10\r\n<b>Hello</b> &amp; world\r\n\r\n2\r\n00:00:02,000 --> 00:00:04,000\r\n<i>Again</i>\r\n\r\n3\r\n00:00:05,000 --> 00:00:06,000\r\n";
    const expected = await normalizeAcquiredCaption(await acquired("vtt", vtt));
    expect(expected.segments).toMatchObject([
      { startMs: 1000, endMs: 3000, text: "Hello & world" },
      { startMs: 2000, endMs: 4000, text: "Again" },
    ]);
    expect(expected.track).toMatchObject({
      source: "youtube-manual",
      timingPrecision: "cue",
      provider: "yt-dlp",
      language: "en",
    });
    await expect(
      normalizeAcquiredCaption(await acquired("srt", srt)),
    ).resolves.toEqual(expected);
  });
  it("rejects a malformed VTT with a typed nonretryable error", async () => {
    const pending = normalizeAcquiredCaption(
      await acquired("vtt", "not a caption"),
    );
    await expect(pending).rejects.toBeInstanceOf(WebVttNormalizationError);
    await expect(pending).rejects.toMatchObject({
      code: "invalid_webvtt",
      retryable: false,
    });
  });
  it("rejects malformed SRT without sniffing VTT content", async () => {
    const pending = normalizeAcquiredCaption(
      await acquired("srt", "WEBVTT\n\n00:00.000 --> 00:01.000\nwrong format"),
    );
    await expect(pending).rejects.toMatchObject({
      code: "invalid_srt",
      retryable: false,
    });
  });
});
