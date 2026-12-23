/**
 * The strip over a foreign video's transcript (#817). It offers English,
 * follows the translation, and says when the English came from a computer. The
 * message takes the whole strip before it wraps; the buttons drop under it.
 */
import { useCallback, useRef, useState, type ReactNode } from "react";

import {
  type SpeechProgress,
  VideoTranslationStatusSchema,
  languagesEquivalent,
  type NormalizedTranscript,
  type PublishedClipEvidenceTracks,
  type VideoTranslationStatus,
} from "@research-video/contracts";

import { useResearchRead } from "./research-catalog.tsx";
import {
  projectPath,
  readResearch,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

/** The least of a video Whisper reports, and the length of speech it works on. */
const PART_PERCENT = 5;
const PART_MS = 30_000;
const FULLEST = 0.95;

export function languageName(tag: string): string {
  const primary = tag.split("-", 1)[0]!;
  try {
    return (
      new Intl.DisplayNames(["en"], { type: "language" }).of(primary) ?? primary
    );
  } catch {
    return primary;
  }
}

/** The bar shows only what is measured, so it can't move back. The time left
 * assumes the pace so far, and once the next part is overdue, that it needs as
 * long again as it is late. */
export function translationProgress(
  measured: SpeechProgress | undefined,
  lengthMs: number,
): { left?: string; progress: number } {
  if (!measured) return { progress: 0 };
  const { percent, reachedMs, elapsedMs } = measured;
  if (percent === 100) return { left: "almost done", progress: FULLEST };
  const next = Math.min(
    100,
    percent + Math.max(PART_PERCENT, (100 * PART_MS) / lengthMs),
  );
  const due = (reachedMs * next) / percent;
  const left =
    Math.abs(due - elapsedMs) + Math.max(due, elapsedMs) * (100 / next - 1);
  return {
    left: `about ${Math.max(1, Math.round(left / 60_000))} min left`,
    progress: Math.min(FULLEST, percent / 100),
  };
}

/** English a computer made from another language, with that original beside it. */
export function computerTranslation(
  published: PublishedClipEvidenceTracks | undefined,
) {
  const { english, original } = published ?? {};
  return original &&
    english?.track.sourceTrackId === original.track.id &&
    english.track.source === "generated"
    ? original
    : undefined;
}

/** Where clips can be picked, when it isn't the track on screen. `logged` is the
 * one track they can be logged from now, if there is one. */
export function clipPickingHint(
  published: PublishedClipEvidenceTracks,
  shown: NormalizedTranscript,
  logged: NormalizedTranscript | undefined,
): string | undefined {
  const { original, english, preferred, preferredLanguage } = published;
  if (logged)
    return logged !== shown && (logged === original || logged === english)
      ? `To pick a clip, show ${languageName(logged.track.language)}.`
      : undefined;
  const missing =
    !preferred &&
    ![original, english].some(
      (track) =>
        track && languagesEquivalent(track.track.language, preferredLanguage),
    );
  return missing
    ? `Clips can't be picked from these words yet because this video has no ${languageName(preferredLanguage)} transcript.`
    : undefined;
}

export type TranslationOffer = {
  status: VideoTranslationStatus | undefined;
  busy: boolean;
  error: string;
  canWrite: boolean;
  start(): void;
  cancel(): void;
  addSubtitles(file: File): void;
};

const polling = {
  intervalMs: 5_000,
  while: ({ status }: { status: VideoTranslationStatus }) =>
    ["waiting", "translating", "canceling"].includes(status.state),
};

export function useTranslationOffer(input: {
  request: ResearchRequest;
  projectId: string;
  providerMediaId: string | undefined;
  /** Only a kept original has an offer. */
  foreign: boolean;
  canWrite: boolean;
  /** English has just been published. */
  onReady(): void;
}): TranslationOffer {
  const { request, projectId, providerMediaId, onReady } = input;
  const path = `${projectPath(projectId)}/transcripts/translation/${encodeURIComponent(providerMediaId ?? "")}`;
  const [turn, setTurn] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ path: string; message: string }>();
  // Counts the actions Research has answered, so a read knows which it predates.
  const answers = useRef(0);
  const [answer, setAnswer] = useState<{
    path: string;
    status: VideoTranslationStatus;
    asOf: number;
  }>();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const asOf = answers.current;
      const status = await readResearch(
        request,
        path,
        VideoTranslationStatusSchema,
        { signal },
      );
      if (status.state === "ready") onReady();
      return { status, asOf };
    },
    [request, path, onReady],
  );
  const { data } = useResearchRead(load, input.foreign, turn, polling);
  // An action's own answer stands until a read that began after it.
  const status =
    data && answer?.path === path && data.asOf < answer.asOf
      ? answer.status
      : data?.status;

  const act = async (action: () => Promise<unknown>, failed: string) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError({
        path,
        message:
          cause instanceof ResearchRequestError && cause.status < 500
            ? cause.message
            : failed,
      });
    } finally {
      setBusy(false);
      setTurn((count) => count + 1);
    }
  };
  const post = (suffix: string, body?: object) =>
    request(`${path}${suffix}`, {
      method: "POST",
      ...(body
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    }).then(async (response) => {
      if (response.ok) {
        answers.current += 1;
        const answered = VideoTranslationStatusSchema.safeParse(
          await response.json().catch(() => undefined),
        );
        if (answered.success)
          setAnswer({ path, status: answered.data, asOf: answers.current });
        return;
      }
      const payload = (await response.json().catch(() => undefined)) as
        { error?: { message?: string } } | undefined;
      throw new ResearchRequestError(
        response.status,
        payload?.error?.message ?? "Research could not complete this request.",
      );
    });
  return {
    status: input.foreign ? status : undefined,
    busy,
    error: error?.path === path ? error.message : "",
    canWrite: input.canWrite,
    start: () =>
      void act(() => post(""), "Translation couldn't start. Try again."),
    cancel: () =>
      void act(() => post("/cancel"), "Couldn't cancel. Try again."),
    addSubtitles: (file) =>
      void act(async () => {
        await post("/english-subtitles", {
          format: /\.vtt$/iu.test(file.name) ? "vtt" : "srt",
          text: await file.text(),
        });
        onReady();
      }, "Those subtitles couldn't be added. Try again."),
  };
}

function Strip({
  children,
  buttons,
  progress,
}: {
  children: ReactNode;
  buttons?: ReactNode;
  progress?: number | undefined;
}) {
  return (
    <div
      data-f="translation"
      role="status"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "8px 12px",
        padding: "7px 10px",
        border: "1px solid #2f3540",
        borderRadius: 6,
        background: "#14171c",
        color: "#e7e4dd",
        font: "500 12px/1.3 Inter,sans-serif",
      }}
    >
      <span style={{ flex: "1 1 auto", maxWidth: "100%" }}>{children}</span>
      {progress !== undefined && (
        <span
          role="progressbar"
          aria-label="Translation, estimated"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          style={{
            flex: "1 1 80px",
            maxWidth: 140,
            height: 4,
            borderRadius: 2,
            overflow: "hidden",
            background: "#2f3540",
          }}
        >
          <span
            style={{
              display: "block",
              width: `${progress * 100}%`,
              height: "100%",
              background: "#c49b50",
              transition: "width 1s linear",
            }}
          />
        </span>
      )}
      {buttons && (
        <span style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {buttons}
        </span>
      )}
    </div>
  );
}

function StripButton({
  primary,
  ...props
}: {
  primary?: boolean;
  disabled?: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      {...props}
      style={{
        padding: "5px 10px",
        borderRadius: 5,
        border: `1px solid ${primary ? "#c49b50" : "#5b6472"}`,
        background: primary ? "#c49b50" : "#232830",
        color: primary ? "#14171c" : "#f2efe8",
        font: "600 12px/1.2 Inter,sans-serif",
        whiteSpace: "nowrap",
        opacity: props.disabled ? 0.6 : 1,
      }}
    />
  );
}

export function TranslationStrip({
  offer,
  lengthMs,
}: {
  offer: TranslationOffer;
  lengthMs: number;
}) {
  const file = useRef<HTMLInputElement>(null);
  const { status, busy, canWrite } = offer;
  if (!status || status.state === "ready") return null;
  const name = status.languageName;
  const add = (
    <>
      <StripButton disabled={busy} onClick={() => file.current?.click()}>
        Add English subtitles
      </StripButton>
      <input
        ref={file}
        type="file"
        accept=".srt,.vtt"
        aria-label="English subtitle file"
        // The page styles inputs, which beats the `hidden` attribute.
        style={{ display: "none" }}
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          event.target.value = "";
          if (chosen) offer.addSubtitles(chosen);
        }}
      />
    </>
  );
  const cancel = (
    <StripButton disabled={busy} onClick={offer.cancel}>
      Cancel
    </StripButton>
  );
  const running =
    status.state === "translating"
      ? translationProgress(status.progress, lengthMs)
      : undefined;
  const [text, buttons] = {
    offered: [
      `This video is in ${name}.`,
      <StripButton primary disabled={busy} onClick={offer.start}>
        Translate to English
      </StripButton>,
    ],
    waiting: ["Translation is waiting to start", cancel],
    translating: [
      `Translating to English${running?.left ? ` · ${running.left}` : ""}`,
      cancel,
    ],
    canceling: ["Canceling the translation…", undefined],
    failed: [
      `Translation didn't finish. The ${name} transcript is still here.`,
      <>
        <StripButton primary disabled={busy} onClick={offer.start}>
          Try again
        </StripButton>
        {add}
      </>,
    ],
    unsupported: [
      `This video is in ${name}. Research can't translate it.`,
      add,
    ],
  }[status.state] as [string, ReactNode];
  return (
    <Strip
      buttons={canWrite ? buttons : undefined}
      progress={status.state === "waiting" ? 0 : running?.progress}
    >
      {text}
      {offer.error && (
        <span style={{ display: "block", marginTop: 3, color: "#f0c9c5" }}>
          {offer.error}
        </span>
      )}
    </Strip>
  );
}

export function TranslatedStrip({
  language,
  showingOriginal,
  pickHint,
  onToggle,
}: {
  language: string;
  showingOriginal: boolean;
  pickHint: string | undefined;
  onToggle(): void;
}) {
  const name = languageName(language);
  return (
    <Strip
      buttons={
        <StripButton onClick={onToggle}>
          {showingOriginal ? "Show English" : `Show ${name}`}
        </StripButton>
      }
    >
      Translated from {name} by computer. Check quotes before using them.
      {pickHint && ` ${pickHint}`}
    </Strip>
  );
}
