import { ApiErrorSchema } from "@research-video/contracts";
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
  if (!response.ok) {
    const parsed = ApiErrorSchema.safeParse(payload);
    throw Object.assign(
      new Error(
        parsed.success
          ? parsed.data.error.message
          : "Membership request failed.",
      ),
      { status: response.status },
    );
  }
  return payload;
}
