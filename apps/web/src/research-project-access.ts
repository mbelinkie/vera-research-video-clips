/**
 * Whether the signed-in member may open a project the app was linked to
 * (RS-DF-10, #253: TL1104 r2 "Not a member"). The server is the authority:
 * it answers `my-membership` with 403 `project_access_denied` both when the
 * project exists without you and when it doesn't exist, so the page never
 * learns or shows which.
 */
import { useEffect, useState } from "react";

import { ApiErrorSchema } from "@research-video/contracts";

import { cloudFetch } from "./browser-api.ts";

export type ProjectAccess = "member" | "denied" | "unknown";

/** Read the server's answer. Anything but a clear yes or no is "unknown". */
export function projectAccessFrom(status: number, payload: unknown) {
  if (status >= 200 && status < 300) return "member" as const;
  if (status === 403) {
    const parsed = ApiErrorSchema.safeParse(payload);
    if (parsed.success && parsed.data.error.code === "project_access_denied")
      return "denied" as const;
  }
  return "unknown" as const;
}

/**
 * Ask the server about `projectId` when `check` is true (the app was linked
 * to a project that is not in the member's list). The answer is kept with
 * the project it is for, so a stale answer never applies to another one.
 */
export function useProjectAccess(
  projectId: string,
  check: boolean,
  auth: {
    authorization: string;
    csrfToken?: string | undefined;
    onUnavailable?: (() => void) | undefined;
  },
): ProjectAccess {
  const [answer, setAnswer] = useState<{
    projectId: string;
    access: ProjectAccess;
  }>();
  useEffect(() => {
    if (!check || !projectId) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await cloudFetch(
          `/cloud-api/api/projects/${encodeURIComponent(projectId)}/my-membership`,
          {
            signal: controller.signal,
            headers: { accept: "application/json" },
          },
          auth,
        );
        const payload = await response.json().catch(() => undefined);
        if (!controller.signal.aborted)
          setAnswer({
            projectId,
            access: projectAccessFrom(response.status, payload),
          });
      } catch {
        if (!controller.signal.aborted)
          setAnswer({ projectId, access: "unknown" });
      }
    })();
    return () => controller.abort();
    // The auth callbacks change identity every render; the project and the
    // session's authorization are what the answer depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, check, auth.authorization]);
  return check && answer?.projectId === projectId ? answer.access : "unknown";
}
