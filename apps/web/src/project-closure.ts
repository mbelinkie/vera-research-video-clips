/**
 * Archiving, restoring and deleting a project from a page (#286).
 *
 * The server answers a repeated request with the first answer it gave, even if
 * the project has changed since. So a page says it worked only after reading
 * the project again.
 */
import { useEffect, useRef } from "react";
import { z } from "zod";
import {
  ResearchProjectAccessSchema,
  ProjectSummarySchema,
  type ProjectRole,
  type ProjectStateCommand,
  type ProjectSummary,
} from "@research-video/contracts";

/** `path` is under the project's own address. Refusals reject with a status. */
export type ProjectAsk = (path: string, init?: RequestInit) => Promise<unknown>;

export type ProjectNow = {
  name: string;
  version: number;
  state: "active" | "archived";
  role: ProjectRole;
  ownerName?: string;
};

/** Why someone is back on the project list. */
export type ProjectLeft = {
  /** `gone`: nobody outside a project is told whether it was deleted. */
  kind: "archived" | "deleted" | "gone";
  name: string;
  /** The project was open here and someone else closed it. */
  interrupted?: boolean | undefined;
};

export type ProjectStateOutcome =
  | { status: "done"; version?: number }
  /** Nothing changed: the project is not as this page showed it. */
  | { status: "changed" }
  /** Nothing changed: this person may not do it (any more). */
  | { status: "refused" }
  /** The project is closed to this person now: deleted, or they were removed. */
  | { status: "gone" }
  /** Nothing changed: too many changes in a short time. The same request can be sent again. */
  | { status: "limited" }
  /** This request gave way, but the same one, sent before, may still be running. */
  | { status: "busy" }
  /** No usable answer. The same request can be sent again safely. */
  | { status: "unknown" };

const statusOf = (error: unknown) =>
  error instanceof Error && "status" in error ? error.status : undefined;

/** Every archived project this person is in. */
export const readArchived = async (
  request: (path: string) => Promise<unknown>,
): Promise<ProjectSummary[]> =>
  ProjectSummarySchema.array()
    .parse(await request("/api/projects?state=archived"))
    .filter((project) => project.state === "archived");

/** Only the server's own refusal shows that a project is closed to someone. */
export const accessDenied = (error: unknown) =>
  statusOf(error) === 403 &&
  (error as { code?: unknown }).code === "project_access_denied";

export async function readProjectNow(
  ask: ProjectAsk,
  projectId: string,
  init?: RequestInit,
  nameOwner = false,
): Promise<ProjectNow> {
  const access = ResearchProjectAccessSchema.parse(
    await ask("/research-access", init),
  );
  const { effectiveRole, project } = access;
  if (project.id !== projectId)
    throw new Error("The answer was about another project.");
  let ownerName: string | undefined;
  if (
    nameOwner &&
    access.kind === "vera-administrator" &&
    access.membership?.role !== "owner"
  ) {
    const summary = ProjectSummarySchema.parse(await ask("/release", init));
    if (
      summary.id !== projectId ||
      summary.version !== project.version ||
      summary.administratorAccess?.membershipRole !==
        (access.membership?.role ?? null) ||
      !summary.ownerDisplayName
    )
      throw new Error("The project owner could not be confirmed. Try again.");
    ownerName = summary.ownerDisplayName;
  }
  return {
    ...(ownerName ? { ownerName } : {}),
    name: project.name,
    version: project.version,
    state: project.state,
    role: effectiveRole,
  };
}

/** The state in a membership answer. Absent from an older server's answer. */
export function archivedIn(payload: unknown) {
  return z
    .object({ project: z.object({ state: z.literal("archived") }) })
    .safeParse(payload).success;
}

/**
 * The project list, with `projectId` added if it is archived (#286). Everyone
 * only reads an archived project, so the page treats each of them as a Viewer,
 * as Authoring does. The server refuses changes either way.
 */
export async function withArchived(
  active: ProjectSummary[],
  projectId: string | undefined,
  readArchived: () => Promise<unknown>,
): Promise<ProjectSummary[]> {
  if (!projectId || active.some((project) => project.id === projectId))
    return active;
  const archived = ProjectSummarySchema.array()
    .parse(await readArchived())
    .find((project) => project.id === projectId);
  return archived?.state === "archived"
    ? [...active, { ...archived, currentUserRole: "viewer" }]
    : active;
}

/** The server refuses a stranger and a member with too small a role alike. */
async function whyRefused(
  ask: ProjectAsk,
  projectId: string,
  command: ProjectStateCommand,
): Promise<ProjectStateOutcome> {
  try {
    const { role } = await readProjectNow(ask, projectId);
    const may =
      role === "owner" || (command !== "delete" && role === "administrator");
    return { status: may ? "unknown" : "refused" };
  } catch (error) {
    return { status: accessDenied(error) ? "gone" : "unknown" };
  }
}

/** What this page asked for and has no answer to yet. */
const asking = new Set<string>();

export async function changeProjectState(
  ask: ProjectAsk,
  projectId: string,
  command: ProjectStateCommand,
  expectedVersion: number,
  idempotencyKey: string,
): Promise<ProjectStateOutcome> {
  asking.add(projectId);
  try {
    return await decide(
      ask,
      projectId,
      command,
      expectedVersion,
      idempotencyKey,
    );
  } finally {
    asking.delete(projectId);
  }
}

async function decide(
  ask: ProjectAsk,
  projectId: string,
  command: ProjectStateCommand,
  expectedVersion: number,
  idempotencyKey: string,
): Promise<ProjectStateOutcome> {
  let confirmedVersion: number;
  try {
    const answer = ProjectSummarySchema.parse(
      await ask(`/state/${command}`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion, idempotencyKey }),
      }),
    );
    if (answer.id !== projectId) return { status: "unknown" };
    confirmedVersion = answer.version;
    // A deletion is final, so its answer cannot be out of date.
    if (command === "delete")
      return { status: answer.state === "closed" ? "done" : "unknown" };
  } catch (error) {
    const status = statusOf(error);
    if (status === 409)
      return {
        status:
          (error as { code?: unknown }).code === "project_busy"
            ? "busy"
            : "changed",
      };
    if (status === 429) return { status: "limited" };
    if (status === 403) return whyRefused(ask, projectId, command);
    return { status: "unknown" };
  }
  try {
    const now = await readProjectNow(ask, projectId);
    return now.state === (command === "archive" ? "archived" : "active") &&
      now.version === confirmedVersion
      ? { status: "done", version: confirmedVersion }
      : { status: "changed" };
  } catch {
    return { status: "unknown" };
  }
}

export const projectWatchMs = 5_000;

/**
 * Asks every few seconds, and whenever the page is looked at again, whether the
 * open project is still open to this person. A dropped or unclear answer
 * changes nothing. The first question waits, because opening just asked it.
 * While this person archives or deletes it here, that answer says what happened.
 */
export function useProjectWatch({
  projectId,
  archived,
  read,
  onLeft,
  onRestored,
}: {
  /** Empty while no project is open. */
  projectId: string;
  /** It was archived already when it was opened here, to be read. */
  archived: boolean;
  read(projectId: string, signal: AbortSignal): Promise<unknown>;
  onLeft(projectId: string, kind: "archived" | "gone"): void;
  onRestored(): void;
}) {
  const latest = useRef({ archived, read, onLeft, onRestored });
  latest.current = { archived, read, onLeft, onRestored };
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let looking = false;
    async function look() {
      if (
        looking ||
        signal.aborted ||
        asking.has(projectId) ||
        document.visibilityState !== "visible"
      )
        return;
      looking = true;
      try {
        const answer = await latest.current.read(projectId, signal);
        if (signal.aborted || asking.has(projectId)) return;
        const now = archivedIn(answer);
        if (now === latest.current.archived) return;
        if (now) latest.current.onLeft(projectId, "archived");
        else latest.current.onRestored();
      } catch (error) {
        if (signal.aborted || asking.has(projectId)) return;
        if (accessDenied(error)) latest.current.onLeft(projectId, "gone");
      } finally {
        looking = false;
      }
    }
    const now = () => void look();
    const timer = window.setInterval(now, projectWatchMs);
    window.addEventListener("focus", now);
    document.addEventListener("visibilitychange", now);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", now);
      document.removeEventListener("visibilitychange", now);
    };
  }, [projectId]);
}

const LEFT_KEY = "vera:project-left";
const HandedOverSchema = z.object({
  userId: z.uuid(),
  kind: z.enum(["archived", "deleted", "gone"]),
  name: z.string().min(1).max(160),
  interrupted: z.boolean().optional(),
});

/**
 * What Authoring wrote in this tab before it sent the person here. Read once,
 * and shown only to the person it was written for.
 */
export function takeHandedOver(userId: string): ProjectLeft | undefined {
  try {
    const value = sessionStorage.getItem(LEFT_KEY);
    if (value === null) return undefined;
    sessionStorage.removeItem(LEFT_KEY);
    const { userId: writtenFor, ...left } = HandedOverSchema.parse(
      JSON.parse(value),
    );
    return writtenFor === userId ? left : undefined;
  } catch {
    return undefined;
  }
}
