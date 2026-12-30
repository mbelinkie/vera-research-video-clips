import {
  PaidServiceEntrySchema,
  ProjectPaidServicesSchema,
  UpdatePaidServicePolicySchema,
  type PaidService,
  type PaidServiceEntry,
  type PaidServicePolicy,
  type ProjectPaidServices,
} from "@research-video/contracts";
import { requestProjectSettings } from "./project-settings-request.ts";
import {
  canEditSourceCaptions,
  type SourceCaptionsScope,
} from "./project-source-captions-settings.ts";

const path = "/paid-services";

// Narration provider setup is owned by Authoring; Research's provider
// descriptor contract only covers transcription and translation.
export const canConfigureService = (entry: PaidServiceEntry) =>
  entry.service === "narration" || entry.provider?.state === "enabled";

export async function readPaidServices(scope: SourceCaptionsScope) {
  return ProjectPaidServicesSchema.parse(
    await requestProjectSettings(
      scope.projectId,
      path,
      { method: "GET" },
      scope.auth,
      scope.signal,
      scope.isCurrent,
    ),
  );
}

export async function savePaidService(
  scope: SourceCaptionsScope,
  snapshot: ProjectPaidServices,
  service: PaidService,
  policy: PaidServicePolicy,
): Promise<{ kind: "saved" | "conflict"; current: ProjectPaidServices }> {
  if (scope.signal.aborted || !scope.isCurrent())
    throw new Error("Settings closed.");
  const entry = snapshot.services.find((item) => item.service === service);
  if (
    !snapshot.canEdit ||
    !canEditSourceCaptions(scope.currentRole()) ||
    !entry ||
    !canConfigureService(entry)
  )
    throw new Error("This setting cannot be changed.");
  const request = UpdatePaidServicePolicySchema.parse({
    policy,
    expectedVersion: entry.version,
  });
  let receipt: PaidServiceEntry;
  try {
    receipt = PaidServiceEntrySchema.parse(
      await requestProjectSettings(
        scope.projectId,
        `${path}/${service}`,
        { method: "PUT", body: JSON.stringify(request) },
        scope.auth,
        scope.signal,
        scope.isCurrent,
      ),
    );
  } catch (error) {
    if (!(
      error instanceof Error &&
      "status" in error &&
      error.status === 409 &&
      "code" in error &&
      error.code === "conflict"
    ))
      throw error;
    const current = await readPaidServices(scope);
    if (
      current.services.find((item) => item.service === service)!.version <=
      entry.version
    )
      throw new Error("Could not verify a newer paid service policy.");
    return { kind: "conflict", current };
  }
  if (
    receipt.service !== service ||
    receipt.policy !== policy ||
    receipt.version !== entry.version + 1
  )
    throw new Error("Could not verify the paid service save.");
  const current = await readPaidServices(scope);
  const persisted = current.services.find((item) => item.service === service)!;
  if (
    persisted.version < receipt.version ||
    (persisted.version === receipt.version &&
      persisted.policy !== receipt.policy)
  )
    throw new Error("Could not verify the saved policy.");
  return {
    kind: persisted.version === receipt.version ? "saved" : "conflict",
    current,
  };
}
