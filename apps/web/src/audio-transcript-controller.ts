import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import {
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
      attempts: new Map<string, { count: number; at: number }>(),
      errors: new Map<string, string>(),
    }),
    [request, projectId, userId, canWrite, local],
  );
  const [revision, setRevision] = useState(0);
  useEffect(() => () => scope.controller?.abort(), [scope]);
  const start = useCallback(
    (target: AudioTranscriptTarget, retry = false) => {
      if (
        !canWrite ||
        scope.controller ||
        !audioTranscriptEligible(target, local)
      )
        return;
      const identity =
        target.manifest.origin.kind === "file"
          ? target.manifest.origin.originalSha256
          : target.manifest.playbackSha256;
      const key = target.sourceId + ":" + identity;
      const previous = scope.attempts.get(key);
      if (
        !retry &&
        previous &&
        (previous.count >= 3 || Date.now() - previous.at < 30_000)
      )
        return;
      scope.attempts.set(key, {
        count: retry ? 1 : (previous?.count ?? 0) + 1,
        at: Date.now(),
      });
      scope.errors.delete(target.sourceId);
      const controller = new AbortController();
      scope.controller = controller;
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
          if (result === undefined && !controller.signal.aborted)
            scope.attempts.set(key, {
              count: previous?.count ?? 0,
              at: Date.now(),
            });
        })
        .catch((error) => {
          if (!controller.signal.aborted)
            scope.errors.set(
              target.sourceId,
              error instanceof ResearchRequestError
                ? error.message
                : "Automatic transcription could not start. Try again.",
            );
        })
        .finally(() => {
          if (scope.controller === controller) scope.controller = undefined;
          if (!controller.signal.aborted) setRevision((n) => n + 1);
        });
    },
    [canWrite, local, projectId, request, scope],
  );
  return {
    start,
    revision,
    errorFor: (sourceId: string) => scope.errors.get(sourceId),
    active: Boolean(scope.controller),
  };
}
export type AudioTranscriptController = ReturnType<
  typeof useAudioTranscriptController
>;
