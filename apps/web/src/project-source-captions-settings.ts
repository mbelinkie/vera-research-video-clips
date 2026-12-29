/**
 * Research-side adapter for the approved TL1106 r7 Transcripts card.
 * The shared settings panel (TL#1170) owns presentation; do not fork it.
 */
import {
  ProjectSourceCaptionsSchema,
  UpdateProjectSourceCaptionsRequestSchema,
  type ProjectRole,
  type ProjectSourceCaptions,
  type UpdateProjectSourceCaptionsRequest,
} from "@research-video/contracts";
import { requestProjectSettings } from "./project-settings-request.ts";
import type { ResearchAuth } from "./research-library-data.ts";

export const SOURCE_CAPTIONS_SETTINGS_PATH = "/settings/source-captions";

export type SourceCaptionsScope = Readonly<{
  projectId: string;
  auth: ResearchAuth;
  signal: AbortSignal;
  isCurrent: () => boolean;
  currentRole: () => ProjectRole | undefined;
}>;

export type SourceCaptionsCommand = Readonly<{
  projectId: string;
  request: Readonly<UpdateProjectSourceCaptionsRequest>;
}>;

export type SourceCaptionsSaveResult =
  | { kind: "saved"; current: ProjectSourceCaptions }
  | { kind: "conflict"; current: ProjectSourceCaptions };

export function canEditSourceCaptions(role: ProjectRole | undefined) {
  return role === "owner" || role === "administrator";
}

function requireWritable(scope: SourceCaptionsScope) {
  if (scope.signal.aborted || !scope.isCurrent())
    throw new Error("Settings closed.");
  if (!canEditSourceCaptions(scope.currentRole()))
    throw new Error("Only Producers can change project settings.");
}

async function read(scope: SourceCaptionsScope, init: RequestInit = {}) {
  return ProjectSourceCaptionsSchema.parse(
    await requestProjectSettings(
      scope.projectId,
      SOURCE_CAPTIONS_SETTINGS_PATH,
      init,
      scope.auth,
      scope.signal,
      scope.isCurrent,
    ),
  );
}

export function readSourceCaptions(scope: SourceCaptionsScope) {
  return read(scope);
}

/** Create once per explicit intent; retain the same command on uncertain retry. */
export function createSourceCaptionsCommand(
  scope: SourceCaptionsScope,
  current: ProjectSourceCaptions,
  preferred: boolean,
  idempotencyKey: string,
): SourceCaptionsCommand {
  requireWritable(scope);
  return Object.freeze({
    projectId: scope.projectId,
    request: Object.freeze(
      UpdateProjectSourceCaptionsRequestSchema.parse({
        preferred,
        expectedVersion: current.version,
        idempotencyKey,
      }),
    ),
  });
}

/** Never rebase a stale write automatically. The panel must offer Keep or Apply again. */
export async function saveSourceCaptions(
  scope: SourceCaptionsScope,
  command: SourceCaptionsCommand,
): Promise<SourceCaptionsSaveResult> {
  requireWritable(scope);
  if (command.projectId !== scope.projectId)
    throw new Error("Settings command belongs to another project.");
  const request = UpdateProjectSourceCaptionsRequestSchema.parse(
    command.request,
  );
  let receipt: ProjectSourceCaptions;
  try {
    receipt = await read(scope, {
      method: "PATCH",
      body: JSON.stringify(request),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      "status" in error &&
      error.status === 409 &&
      "code" in error &&
      error.code === "stale_change"
    ) {
      const current = await read(scope);
      if (current.version <= request.expectedVersion)
        throw new Error("Could not verify the newer captions preference.");
      return { kind: "conflict", current };
    }
    throw error;
  }
  if (
    receipt.version !== request.expectedVersion + 1 ||
    receipt.preferred !== request.preferred
  )
    throw new Error("Could not verify the captions save receipt.");

  // A replay receipt may describe an earlier commit. Verify the currently
  // persisted value rather than claiming success from the receipt alone.
  const current = await read(scope);
  if (current.version < receipt.version)
    throw new Error("Could not verify the persisted captions preference.");
  if (
    current.version !== receipt.version ||
    current.preferred !== receipt.preferred
  ) {
    if (current.version === receipt.version)
      throw new Error("Could not verify the persisted captions preference.");
    return { kind: "conflict", current };
  }
  return { kind: "saved", current };
}
