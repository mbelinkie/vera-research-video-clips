import { memberRequestError } from "./project-settings-command.ts";
import {
  researchCloudFetch,
  type ResearchAuth,
} from "./research-library-data.ts";

/** The same scoped settings commands work through browser auth or native IPC. */
export async function requestProjectSettings(
  projectId: string,
  path: string,
  init: RequestInit,
  auth: ResearchAuth,
  signal: AbortSignal,
  isCurrent: () => boolean,
  requestError: (
    status: number,
    payload: unknown,
  ) => Error = memberRequestError,
) {
  const active = () => !signal.aborted && isCurrent();
  if (!active()) throw new Error("Settings closed.");
  const response = await researchCloudFetch(
    `/cloud-api/api/projects/${encodeURIComponent(projectId)}${path}`,
    {
      ...init,
      signal,
      headers: {
        accept: "application/json",
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
    },
    {
      ...auth,
      onUnavailable: (reason) => {
        if (active()) auth.onUnavailable?.(reason);
      },
    },
  );
  const payload: unknown = await response.json().catch(() => undefined);
  if (!active()) throw new Error("Settings closed.");
  if (!response.ok) throw requestError(response.status, payload);
  return payload;
}
