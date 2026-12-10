/**
 * What the video source view's rail lists (RS-DF-13c, #256): the video's
 * logged clips, read from the project's Library, and who logged them.
 */
import { useCallback } from "react";

import { ProjectMemberSummarySchema } from "@research-video/contracts";

import { useResearchRead } from "./research-catalog.tsx";
import {
  listAllItems,
  projectPath,
  readResearch,
  type ResearchRequest,
} from "./research-library-data.ts";
import type { RailClip } from "./lifted/video-rail-list-values.ts";

export function useVideoRailRecords(
  request: ResearchRequest,
  projectId: string,
  sourceId: string | undefined,
  refresh: number,
) {
  const loadClips = useCallback(
    async (signal: AbortSignal): Promise<RailClip[]> =>
      sourceId
        ? (
            await listAllItems(request, projectId, signal, {
              kind: "clip",
              sourceId,
            })
          ).flatMap((item) =>
            item.kind === "clip"
              ? [
                  {
                    id: item.id,
                    startMs: item.content.startMs,
                    endMs: item.content.endMs,
                    text: item.content.text,
                    notes: item.notes,
                    createdBy: item.createdBy,
                    createdAt: item.createdAt,
                  },
                ]
              : [],
          )
        : [],
    [projectId, request, sourceId],
  );
  const enabled = Boolean(sourceId);
  const clips = useResearchRead(loadClips, enabled, refresh);
  const { members, memberName } = useMemberNames(
    request,
    projectId,
    enabled,
    refresh,
  );
  return { clips: clips.data, clipsError: clips.error, memberName, members };
}

/** The project's members, and a member's display name by id. */
export function useMemberNames(
  request: ResearchRequest,
  projectId: string,
  enabled: boolean,
  refresh: number,
) {
  const loadMembers = useCallback(
    (signal: AbortSignal) =>
      readResearch(
        request,
        `${projectPath(projectId)}/members`,
        ProjectMemberSummarySchema.array(),
        { signal },
      ),
    [projectId, request],
  );
  const members = useResearchRead(loadMembers, enabled, refresh).data;
  const memberName = useCallback(
    (id: string) =>
      // Until the member list has loaded (or when it cannot), name nobody.
      !members
        ? ""
        : (members.find(({ user }) => user.id === id)?.user.displayName ??
          "Former member"),
    [members],
  );
  return { members, memberName };
}
