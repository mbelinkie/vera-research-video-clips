import {
  MonthlyPaidServiceLimitSchema,
  PaidServiceEntrySchema,
  ProjectPaidServicesSchema,
  UpdatePaidServiceLimitSchema,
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

const micros = 1_000_000;
/** Whole dollars and cents, with more places only when the amount has them. */
export const dollars = (amount: number) =>
  `${Math.floor(amount / micros)}.${String(amount % micros)
    .padStart(6, "0")
    .replace(/0{1,4}$/u, "")}`;
/** Reads the digits themselves, so no amount is rounded on the way. */
export function parseDollars(text: string): number | undefined {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/u.exec(text.trim());
  if (!match) return undefined;
  const amount = Number(match[1]! + (match[2] ?? "").padEnd(6, "0"));
  return Number.isSafeInteger(amount) ? amount : undefined;
}

/** Null is no limit. The save counts only once it has been read back. */
export async function saveMonthlyLimit(
  scope: SourceCaptionsScope,
  snapshot: ProjectPaidServices,
  limitMicros: number | null,
): Promise<{ kind: "saved" | "conflict"; current: ProjectPaidServices }> {
  if (scope.signal.aborted || !scope.isCurrent())
    throw new Error("Settings closed.");
  const before = snapshot.monthlyLimit;
  if (!before?.canEdit || !canEditSourceCaptions(scope.currentRole()))
    throw new Error("This setting cannot be changed.");
  const request = UpdatePaidServiceLimitSchema.parse({
    limitMicros,
    expectedVersion: before.version,
  });
  let refused = false;
  let version = before.version + 1;
  // A submitted write belongs to the original project even after Settings
  // closes. The scoped readback and UI updates still require an open scope.
  const writeSignal = new AbortController().signal;
  try {
    const receipt = MonthlyPaidServiceLimitSchema.parse(
      await requestProjectSettings(
        scope.projectId,
        "/paid-service-limit",
        { method: "PUT", body: JSON.stringify(request) },
        scope.auth,
        writeSignal,
        scope.isCurrent,
      ),
    );
    if (receipt.limitMicros !== limitMicros || receipt.version !== version)
      throw new Error("Could not verify the monthly limit save.");
    version = receipt.version;
  } catch (error) {
    if (!(error instanceof Error && "status" in error && error.status === 409))
      throw error;
    refused = true;
  }
  const current = await readPaidServices(scope);
  const now = current.monthlyLimit;
  if (
    !now ||
    now.version < version ||
    (!refused && now.version === version && now.limitMicros !== limitMicros)
  )
    throw new Error("Could not verify the saved monthly limit.");
  return {
    kind: !refused && now.version === version ? "saved" : "conflict",
    current,
  };
}
