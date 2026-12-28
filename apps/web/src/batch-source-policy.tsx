import {
  BatchSourcePolicySchema,
  ProjectSourceCaptionsSchema,
  type BatchSourcePolicy,
} from "@research-video/contracts";
import { useEffect, useState } from "react";
import { SOURCE_CAPTIONS_SETTINGS_PATH } from "./project-source-captions-settings.ts";
import {
  projectPath,
  readResearch,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

export function batchSourcePolicyChanged(error: unknown): boolean {
  return (
    error instanceof ResearchRequestError &&
    error.status === 409 &&
    error.code === "batch_source_policy_changed"
  );
}

export function BatchSourcePolicyField({
  projectId,
  request,
  value,
  reviewedSourcePolicy,
  onChange,
}: {
  projectId: string;
  request: ResearchRequest;
  value: BatchSourcePolicy | undefined;
  reviewedSourcePolicy?: BatchSourcePolicy | undefined;
  onChange(value: BatchSourcePolicy): void;
}) {
  const [setting, setSetting] = useState<{
    projectId: string;
    request: ResearchRequest;
    preferred: boolean;
  }>();
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    void readResearch(
      request,
      projectPath(projectId) + SOURCE_CAPTIONS_SETTINGS_PATH,
      ProjectSourceCaptionsSchema,
      { signal: controller.signal },
    )
      .then(({ preferred }) => {
        if (!controller.signal.aborted)
          setSetting({ projectId, request, preferred });
      })
      .catch(() => {
        // The server still resolves an untouched policy when the form is sent.
      });
    return () => controller.abort();
  }, [projectId, request]);

  const savedPolicy =
    setting?.projectId === projectId && setting.request === request
      ? setting.preferred
        ? "prefer-existing"
        : "force-generate"
      : undefined;

  return (
    <label>
      Source policy
      <select
        value={value ?? reviewedSourcePolicy ?? savedPolicy ?? ""}
        onChange={(event) =>
          onChange(BatchSourcePolicySchema.parse(event.currentTarget.value))
        }
      >
        <option value="" disabled hidden />
        <option value="prefer-existing">Prefer existing</option>
        <option value="captions-then-generate">Captions, then generate</option>
        <option value="force-generate">Force generation</option>
      </select>
    </label>
  );
}
