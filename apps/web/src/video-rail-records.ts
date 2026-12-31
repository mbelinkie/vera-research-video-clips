/**
 * What the video source view's rail lists (RS-DF-13c, #256): the video's
 * logged clips, read from the project's Library, and who logged them.
 */
import { createContext, useCallback, useContext, useMemo } from "react";

import {
  ProjectMemberSummarySchema,
  type LibraryItem,
  type ProjectMemberSummary,
  type VeraAdministrator,
} from "@research-video/contracts";

import { useResearchRead } from "./research-refresh.ts";
import {
  listAllItems,
  listItems,
  readItemSnapshot,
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
  const loadClips = useMemo(() => {
    // A cache belongs to one signed-in reader, project and source only.
    let previous: LibraryItem[] = [];
    let clips: RailClip[] = [];
    return async (signal: AbortSignal) => {
      if (!sourceId) return [];
      const filter = { kind: "clip", sourceId };
      try {
        const items =
          previous.length < 100
            ? await listAllItems(request, projectId, signal, filter)
            : await refreshVideoClips(
                request,
                projectId,
                signal,
                filter,
                previous,
              );
        signal.throwIfAborted();
        if (
          previous.length !== items.length ||
          items.some((item, i) => previous[i] !== item)
        ) {
          previous = items;
          clips = items.flatMap(railClipRecord);
        }
        return clips;
      } catch (error) {
        previous = [];
        clips = [];
        throw error;
      }
    };
  }, [projectId, request, sourceId]);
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

/** Once clips span pages, use a fresh ordered snapshot to detect removals,
 * inserts, edits and retiming. A new clip at the top need not invalidate
 * every page below it. Never combine pages if the list moved mid-read. */
async function refreshVideoClips(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
  filter: { kind: string; sourceId: string },
  previous: LibraryItem[],
) {
  const rows = await readItemSnapshot(
    request,
    projectId,
    signal,
    new URLSearchParams(filter),
  );
  const known = new Map(previous.map((item) => [item.id, item]));
  const result: LibraryItem[] = [];
  for (let offset = 0; offset < rows.length; offset += 100) {
    const page = rows.slice(offset, offset + 100);
    const matches = (
      item: LibraryItem | undefined,
      row: (typeof page)[number],
    ) =>
      item?.id === row.id &&
      item.version === row.version &&
      item.createdBy === row.createdBy &&
      item.createdAt === row.createdAt;
    if (page.every((row) => matches(known.get(row.id), row))) {
      for (const row of page) result.push(known.get(row.id)!);
      continue;
    }
    const fresh = await listItems(
      request,
      projectId,
      new URLSearchParams({ ...filter, limit: "100", offset: String(offset) }),
      signal,
    );
    if (
      fresh.length !== page.length ||
      page.some((row, i) => !matches(fresh[i], row))
    )
      return listAllItems(request, projectId, signal, filter);
    result.push(...fresh);
  }
  return result;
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
