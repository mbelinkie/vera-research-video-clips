import {
  AudioSpeechTranscriptSchema,
  AudioTranscriptClaimSchema,
  AudioTranscriptStatusSchema,
  AudioTranscriptRenewIntervalMs,
  audioLeaseLost,
  type AudioTranscriptIdentity,
  type AudioTranscriptCompletion,
  type AudioSpeechTranscript,
  type AudioTranscriptStatus,
} from "@research-video/contracts";
import {
  LibraryAudioNoSpeech,
  LibraryAudioSpeechError,
} from "@research-video/providers/library-audio-speech";
import type { z } from "zod";

type JobCloud = <T>(
  suffix: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  method?: "GET" | "POST",
  body?: unknown,
) => Promise<T>;

// The lease stays here, not in the renderer. Verify the input again even when
// recognition returns a typed no-speech result.
export async function runAudioTranscriptJob(input: {
  cloud: JobCloud;
  identity: AudioTranscriptIdentity;
  retry: boolean;
  signal: AbortSignal;
  verify(signal: AbortSignal): Promise<void>;
  recognize(signal: AbortSignal): Promise<AudioSpeechTranscript>;
}) {
  const { cloud, identity, retry, signal, verify, recognize } = input;
  await verify(signal);
  const claim = await cloud(
    "/claim",
    AudioTranscriptClaimSchema,
    signal,
    "POST",
    { ...identity, retry },
  );
  if (!claim.lease) return claim.status;
  const lease = claim.lease;
  if (
    lease.origin !== identity.origin ||
    lease.audioSha256 !== identity.audioSha256 ||
    lease.durationMs !== identity.durationMs
  )
    throw new LibraryAudioSpeechError(
      409,
      "Transcript claim does not match the source.",
    );
  const abort = new AbortController();
  const workSignal = AbortSignal.any([signal, abort.signal]);
  let renewal: Promise<unknown> | undefined;
  let renewedAt = Date.now();
  const timer = setInterval(() => {
    if (renewal || workSignal.aborted) return;
    renewal = cloud(
      "/renew",
      AudioTranscriptStatusSchema,
      workSignal,
      "POST",
      lease,
    )
      .then(() => {
        renewedAt = Date.now();
      })
      .catch((error: unknown) => {
        if (audioLeaseLost(error, renewedAt)) abort.abort();
      })
      .finally(() => {
        renewal = undefined;
      });
  }, AudioTranscriptRenewIntervalMs);
  let result: AudioTranscriptCompletion = { ...lease, outcome: "deferred" };
  let failure: unknown;
  try {
    try {
      workSignal.throwIfAborted();
      let transcript: AudioSpeechTranscript | undefined;
      try {
        transcript = AudioSpeechTranscriptSchema.parse(
          await recognize(workSignal),
        );
      } catch (error) {
        if (
          !(error instanceof LibraryAudioNoSpeech) ||
          error.audioSha256 !== identity.audioSha256
        )
          throw error;
      }
      await verify(workSignal);
      workSignal.throwIfAborted();
      if (
        transcript &&
        (transcript.audioSha256 !== identity.audioSha256 ||
          transcript.segments.some(
            (segment) => segment.endMs > identity.durationMs,
          ))
      )
        throw new LibraryAudioSpeechError(
          409,
          "Speech transcript does not match the original.",
        );
      result = transcript
        ? { ...lease, outcome: "ready", transcript }
        : { ...lease, outcome: "no_speech" };
    } catch (error) {
      failure = error;
      if (
        !workSignal.aborted &&
        error instanceof LibraryAudioSpeechError &&
        error.statusCode === 422 &&
        !(error instanceof LibraryAudioNoSpeech)
      ) {
        try {
          await verify(workSignal);
          result = { ...lease, outcome: "unavailable" };
        } catch (verificationError) {
          failure = verificationError;
        }
      }
    }
  } finally {
    clearInterval(timer);
    await renewal;
  }
  if (workSignal.aborted) result = { ...lease, outcome: "deferred" };
  // Cancellation cannot prevent a best-effort fenced release. Cloud still
  // checks current authorization and the exact lease on every completion.
  const complete = async (tries: number): Promise<AudioTranscriptStatus> => {
    try {
      return await cloud(
        "/complete",
        AudioTranscriptStatusSchema,
        AbortSignal.timeout(10_000),
        "POST",
        result,
      );
    } catch (error) {
      // Finished words are worth waiting out a short outage for.
      if (tries === 0 || workSignal.aborted || audioLeaseLost(error, renewedAt))
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return complete(tries - 1);
    }
  };
  const completed = await complete(5).catch(async (error) => {
    if ((error as { statusCode?: number }).statusCode !== 409) throw error;
    return cloud(
      "/status",
      AudioTranscriptStatusSchema,
      AbortSignal.timeout(10_000),
    );
  });
  workSignal.throwIfAborted();
  if (failure && completed.state !== "ready" && completed.state !== "no_speech")
    throw failure;
  return completed;
}
