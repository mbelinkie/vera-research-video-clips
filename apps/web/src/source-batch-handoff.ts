import { useMemo, useRef, useState } from "react";

// An identity is deliberately not a string: switching A -> B -> A must not
// resurrect an old selection or preflight.
export type BatchScope = object;
export type BatchInputsRequest = Readonly<{
  scope: BatchScope;
  inputs: readonly string[];
}>;

export function scopedBatchInputs(
  scope: BatchScope,
  canWrite: boolean,
  inputs: readonly string[],
): BatchInputsRequest | undefined {
  if (!canWrite || !inputs.length) return;
  return { scope, inputs: [...inputs] };
}

export function currentBatchInputs(
  request: BatchInputsRequest | undefined,
  scope: BatchScope,
  canWrite: boolean,
) {
  return canWrite && request?.scope === scope ? request : undefined;
}

export function useSourceBatchHandoff(
  projectId: string,
  authorization: string,
  sessionIdentity: string | undefined,
  canWrite: boolean,
) {
  const scope = useMemo(
    () => ({}),
    [projectId, authorization, sessionIdentity, canWrite],
  );
  const current = useRef(scope);
  current.current = scope;
  const [request, setRequest] = useState<BatchInputsRequest>();
  return {
    scope,
    request: currentBatchInputs(request, scope, canWrite),
    select(inputs: readonly string[]) {
      if (current.current !== scope || !projectId || !authorization) return;
      const next = scopedBatchInputs(scope, canWrite, inputs);
      if (next) setRequest(next);
    },
  };
}

// A response can be used only for the same input/options snapshot and scope.
// Capture before the request, check again after it resolves and at confirmation.
export function batchSnapshot(
  scope: BatchScope,
  inputs: readonly string[],
  options: unknown,
) {
  return { scope, key: JSON.stringify([inputs, options]) };
}
export function sameBatchSnapshot(
  first: ReturnType<typeof batchSnapshot> | undefined,
  second: ReturnType<typeof batchSnapshot>,
) {
  return first === second;
}

export type BatchSubmission = Readonly<{
  /** The project and person. Reconnecting to them must not make a new batch. */
  scope: string;
  key: string;
  id: string;
}>;

/** Keep the same ID after an ambiguous response, not after a different intent. */
export function batchSubmissionFor(
  previous: BatchSubmission | undefined,
  scope: string,
  intent: unknown,
  newId: () => string = () => crypto.randomUUID(),
): BatchSubmission {
  const key = JSON.stringify(intent);
  return previous?.scope === scope && previous.key === key
    ? previous
    : { scope, key, id: newId() };
}
