import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import {
  AudioAssetManifestSchema,
  AudioSpeechTranscriptSchema,
  AudioTranscriptStatusSchema,
  ProjectLocalProcessingStatusSchema,
  type AudioAssetManifest,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

const responseSchema = z.union([
  AudioSpeechTranscriptSchema,
  AudioTranscriptStatusSchema,
  z.null(),
]);
export type AudioTranscriptTarget = {
  sourceId: string;
  manifest: AudioAssetManifest;
  registered: boolean;
  originalAvailable: boolean;
  file?: File | undefined;
};
export function audioTranscriptEligible(
  target: AudioTranscriptTarget,
  local: boolean,
) {
  return (
    target.manifest.origin.kind === "url" ||
    (local &&
      (target.registered ? target.originalAvailable : Boolean(target.file)))
  );
}
export async function startAudioTranscript(
  request: ResearchRequest,
  projectId: string,
  target: AudioTranscriptTarget,
  local: boolean,
  retry: boolean,
  signal: AbortSignal,
) {
  if (!audioTranscriptEligible(target, local)) return;
  const project = projectPath(projectId);
  const { policy, projectId: policyProject } = await readResearch(
    request,
    project + "/local-processing",
    ProjectLocalProcessingStatusSchema,
    { signal },
  );
  if (policyProject !== projectId)
    throw new Error("Local processing policy does not match this project.");
  if (policy.state !== "automatic") return;
  signal.throwIfAborted();
  const path =
    project + "/audio/" + encodeURIComponent(target.sourceId) + "/transcript";
  const query = retry ? "?retry=true" : "";
  if (target.manifest.origin.kind === "file") {
    if (target.registered)
      return readResearch(
        request,
        project +
          "/local-files/" +
          encodeURIComponent(target.sourceId) +
          "/transcript" +
          query,
        responseSchema,
        { ...jsonWrite("POST", {}), signal },
        "local",
      );
    return readResearch(
      request,
      path + query,
      responseSchema,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: target.file!,
        signal,
      },
      "local",
    );
  }
  // Prefer the eligible workstation; the host is a local-only fallback.
  if (local) {
    try {
      const kept = await request(path.replace(/\/transcript$/, "/playback"), {
        signal,
      });
      if (!kept.ok)
        throw new ResearchRequestError(kept.status, "Kept audio unavailable.");
      const bytes = await kept.blob();
      signal.throwIfAborted();
      return await readResearch(
        request,
        path + query,
        responseSchema,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: bytes,
          signal,
        },
        "local",
      );
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ResearchRequestError) || error.status !== 503)
        throw error;
    }
  }
  return readResearch(request, path, responseSchema, {
    ...jsonWrite("POST", { mode: "url", retry }),
    signal,
  });
}

export type AudioTranscriptHold = "paused" | "elsewhere";
const busyWaitMs = 30_000;
const attemptKey = ({ sourceId, manifest }: AudioTranscriptTarget) =>
  sourceId +
  ":" +
  (manifest.origin.kind === "file"
    ? manifest.origin.originalSha256
    : manifest.playbackSha256);

/**
 * Sounds this tab was writing out or had waiting. Web Authoring is its own
 * page, so they would otherwise be forgotten on the way there and back.
 */
function unfinishedSounds(key: string) {
  const store = () =>
    typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  return {
    read(): string[] {
      try {
        return z
          .array(z.uuid())
          .max(200)
          .parse(JSON.parse(store()?.getItem(key) ?? "[]"));
      } catch {
        return [];
      }
    },
    write(ids: readonly string[]) {
      try {
        if (ids.length) store()?.setItem(key, JSON.stringify(ids));
        else store()?.removeItem(key);
      } catch {
        // Without storage, a sound still starts again when it is opened.
      }
    },
  };
}

// One project/session-scoped runner, independent of the currently open Sound
// and the clip form. Server claims remain the cross-device authority.
export function useAudioTranscriptController(
  request: ResearchRequest,
  projectId: string,
  userId: string | undefined,
  canWrite: boolean,
  local: boolean,
) {
  const scope = useMemo(
    () => ({
      controller: undefined as AbortController | undefined,
      running: undefined as string | undefined,
      closed: false,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      /** Sounds added or opened while another one is being written out. */
      waiting: new Map<
        string,
        { target: AudioTranscriptTarget; retry: boolean }
      >(),
      /** Why nothing here is writing out a sound's words. */
      held: new Map<string, AudioTranscriptHold>(),
      attempts: new Map<string, { count: number; at: number }>(),
      errors: new Map<string, string>(),
    }),
    [request, projectId, userId, canWrite, local],
  );
  const [revision, setRevision] = useState(0);
  const unfinished = useMemo(
    () => unfinishedSounds(`vera:unfinished-sounds:${userId}:${projectId}`),
    [userId, projectId],
  );
  const remember = useCallback(
    () =>
      unfinished.write([
        ...(scope.running ? [scope.running] : []),
        ...scope.waiting.keys(),
      ]),
    [scope, unfinished],
  );
  useEffect(() => {
    scope.closed = false;
    return () => {
      scope.closed = true;
      scope.waiting.clear();
      clearTimeout(scope.timer);
      scope.controller?.abort();
    };
  }, [scope]);
  const begin = useCallback(
    (target: AudioTranscriptTarget, retry: boolean) => {
      const key = attemptKey(target);
      const previous = scope.attempts.get(key);
      let pause = 0;
      scope.attempts.set(key, {
        count: retry ? 1 : (previous?.count ?? 0) + 1,
        at: Date.now(),
      });
      scope.errors.delete(target.sourceId);
      scope.waiting.delete(target.sourceId);
      const controller = new AbortController();
      scope.controller = controller;
      scope.running = target.sourceId;
      remember();
      setRevision((n) => n + 1);
      void startAudioTranscript(
        request,
        projectId,
        target,
        local,
        retry,
        controller.signal,
      )
        .then((result) => {
          // A paused project made no recognition request. Recheck policy on
          // later conditional status reads without using the attempt budget.
          if (controller.signal.aborted) return;
          if (result === undefined) {
            scope.held.set(target.sourceId, "paused");
            scope.attempts.set(key, {
              count: previous?.count ?? 0,
              at: Date.now(),
            });
          } else scope.held.delete(target.sourceId);
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          if (error instanceof ResearchRequestError && error.status === 429) {
            // Another sound or video is using the recognizer. Wait our turn.
            scope.attempts.set(key, {
              count: previous?.count ?? 0,
              at: Date.now(),
            });
            scope.waiting.set(target.sourceId, { target, retry });
            pause = busyWaitMs;
          } else if (
            error instanceof ResearchRequestError &&
            error.code === "no_recognizer"
          )
            scope.held.set(target.sourceId, "elsewhere");
          else
            scope.errors.set(
              target.sourceId,
              error instanceof ResearchRequestError
                ? error.message
                : "Automatic transcription could not start. Try again.",
            );
        })
        .finally(() => {
          if (scope.controller === controller) {
            scope.controller = undefined;
            scope.running = undefined;
          }
          if (controller.signal.aborted || scope.closed) return;
          remember();
          setRevision((n) => n + 1);
          clearTimeout(scope.timer);
          const next = () => {
            const [waiting] = scope.waiting.values();
            if (!waiting || scope.controller || scope.closed) return;
            scope.waiting.delete(waiting.target.sourceId);
            begin(waiting.target, waiting.retry);
          };
          if (pause) scope.timer = setTimeout(next, pause);
          else next();
        });
    },
    [local, projectId, remember, request, scope],
  );
  const start = useCallback(
    (target: AudioTranscriptTarget, retry = false) => {
      if (!canWrite || !audioTranscriptEligible(target, local)) return;
      const previous = scope.attempts.get(attemptKey(target));
      if (!retry && previous && previous.count >= 3) return;
      if (scope.controller) {
        const waiting = scope.waiting.get(target.sourceId);
        if (scope.running !== target.sourceId && (!waiting || retry)) {
          scope.waiting.set(target.sourceId, {
            target,
            retry: retry || Boolean(waiting?.retry),
          });
          remember();
          setRevision((n) => n + 1);
        }
        return;
      }
      if (!retry && previous && Date.now() - previous.at < 30_000) return;
      begin(target, retry);
    },
    [begin, canWrite, local, remember, scope],
  );
  useEffect(() => {
    if (!canWrite || !userId || !projectId) return;
    const abort = new AbortController();
    void (async () => {
      for (const sourceId of unfinished.read()) {
        const manifest = await readResearch(
          request,
          `${projectPath(projectId)}/audio/${sourceId}`,
          AudioAssetManifestSchema,
          { signal: abort.signal },
        ).catch(() => undefined);
        if (abort.signal.aborted) return;
        // A private file needs its original in hand, so it waits to be opened.
        if (manifest?.origin.kind === "url")
          start({
            sourceId,
            manifest,
            registered: false,
            originalAvailable: false,
          });
      }
    })();
    return () => abort.abort();
  }, [canWrite, projectId, request, start, unfinished, userId]);
  return {
    start,
    revision,
    holdFor: (target: AudioTranscriptTarget) =>
      audioTranscriptEligible(target, local)
        ? scope.held.get(target.sourceId)
        : ("elsewhere" as const),
    /** Being written out by this app, or next in line. */
    working: (sourceId: string) =>
      scope.running === sourceId || scope.waiting.has(sourceId),
    errorFor: (sourceId: string) => scope.errors.get(sourceId),
    active: Boolean(scope.controller),
  };
}
export type AudioTranscriptController = ReturnType<
  typeof useAudioTranscriptController
>;
