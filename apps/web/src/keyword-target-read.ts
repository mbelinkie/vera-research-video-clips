// Loaded when a hit is opened, so it stays out of startup.
import {
  SourceKeywordTargetSchema,
  type SourceKeywordResolveRequest,
} from "@research-video/contracts/source-keyword-target";
import { z } from "zod";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import type {
  RebuiltSourceTarget,
  RetainedKeywordTarget,
} from "./source-route.ts";

export async function readFirstKeywordTarget(
  request: ResearchRequest,
  projectId: string,
  input: SourceKeywordResolveRequest,
  signal: AbortSignal,
): Promise<RebuiltSourceTarget | RetainedKeywordTarget | null> {
  signal.throwIfAborted();
  const { target } = await readResearch(
    request,
    projectPath(projectId) + "/sources/keyword-first-hit",
    z.strictObject({ target: SourceKeywordTargetSchema.nullable() }),
    { ...jsonWrite("POST", input), signal },
  );
  signal.throwIfAborted();
  if (!target) return null;
  if (target.projectId !== projectId || target.sourceId !== input.sourceId)
    throw new ResearchScopeError("Keyword hit belongs to a different source.");
  const expectedKind =
    input.identity.kind === "video"
      ? "keyword"
      : input.identity.kind === "web_page"
        ? "web_keyword"
        : input.identity.kind + "_keyword";
  if (target.kind !== expectedKind)
    throw new ResearchScopeError("Keyword target kind changed.");
  return { ...target, intentId: crypto.randomUUID(), resolution: input };
}

export async function revalidateFirstKeywordTarget(
  request: ResearchRequest,
  target: RebuiltSourceTarget | RetainedKeywordTarget,
  signal: AbortSignal,
): Promise<boolean> {
  if (target.kind === "clip" || !target.resolution) return true;
  const current = await readFirstKeywordTarget(
    request,
    target.projectId,
    target.resolution,
    signal,
  );
  if (!current || current.kind === "clip") return false;
  const { intentId: _old, resolution: _input, ...oldEvidence } = target;
  const { intentId: _new, resolution: _current, ...newEvidence } = current;
  return JSON.stringify(oldEvidence) === JSON.stringify(newEvidence);
}
