/**
 * What the video source view's rail lists (RS-DF-13c, #256): the video's
 * logged clips, read from the project's Library, and who logged them.
 */
import { createContext, useCallback, useContext } from "react";

import {
  ProjectMemberSummarySchema,
  type LibraryItem,
  type ProjectMemberSummary,
  type VeraAdministrator,
} from "@research-video/contracts";

import { useResearchRead } from "./research-refresh.ts";
import {
  listAllItems,
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import type { RailClip } from "./lifted/video-rail-list-values.ts";

/** VERA's Administrator, for every screen of the open project that names who
 * did something. They can work there without being on its member list. */
export const VeraAdministratorContext = createContext<
  VeraAdministrator | undefined
>(undefined);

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
          ).flatMap(railClipRecord)
        : [],
    [projectId, request, sourceId],
  );
  const enabled = Boolean(sourceId);
  const clips = useResearchRead(loadClips, enabled, refresh, true);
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
    async (signal: AbortSignal) =>
      verifyMemberRoster(
        await readResearch(
          request,
          `${projectPath(projectId)}/members`,
          ProjectMemberSummarySchema.array(),
          { signal },
        ),
        projectId,
      ),
    [projectId, request],
  );
  const members = useResearchRead(loadMembers, enabled, refresh, true).data;
  const administrator = useContext(VeraAdministratorContext);
  const memberName = useCallback(
    (id: string) => resolveMemberName(members, id, administrator),
    [members, administrator],
  );
  return { members, memberName };
}

export function railClipRecord(item: LibraryItem): RailClip[] {
  return item.kind === "clip"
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
    : [];
}

/** The Administrator can work in a project without being on its member list. */
export function resolveMemberName(
  members: readonly ProjectMemberSummary[] | undefined,
  id: string,
  administrator?: VeraAdministrator,
) {
  if (!members) return "";
  return (
    members.find(({ user }) => user.id === id)?.user.displayName ??
    (administrator?.userId === id ? administrator.displayName : "Former member")
  );
}

/** Nonvisual attribution for legacy lists with no approved visual author slot. */
export function recordAuthorDescription(
  createdBy: string,
  currentUserId: string | undefined,
  memberName: (id: string) => string,
) {
  const name = createdBy === currentUserId ? "You" : memberName(createdBy);
  return name ? `Saved by ${name}` : undefined;
}

export function verifyMemberRoster(
  members: ProjectMemberSummary[],
  projectId: string,
) {
  if (
    members.some(
      (member) =>
        member.projectId !== projectId || member.user.id !== member.userId,
    )
  )
    throw new ResearchScopeError(
      "The member roster does not match the requested project.",
    );
  return members;
}
