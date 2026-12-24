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
  OwnProjectAccessSchema,
  ProjectSummarySchema,
  type ProjectRole,
  type ProjectStateCommand,
} from "@research-video/contracts";

/** `path` is under the project's own address. Refusals reject with a status. */
export type ProjectAsk = (path: string, init?: RequestInit) => Promise<unknown>;

export type ProjectNow = {
  name: string;
  version: number;
  state: "active" | "archived";
  role: ProjectRole;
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
  | { status: "done" }
  /** Nothing changed: the project is not as this page showed it. */
  | { status: "changed" }
  /** Nothing changed: this person may not do it (any more). */
  | { status: "refused" }
  /** The project is closed to this person now: deleted, or they were removed. */
  | { status: "gone" }
  /** This request gave way, but the same one, sent before, may still be running. */
  | { status: "busy" }
  /** No usable answer. The same request can be sent again safely. */
  | { status: "unknown" };

const statusOf = (error: unknown) =>
  error instanceof Error && "status" in error ? error.status : undefined;

/** Only the server's own refusal shows that a project is closed to someone. */
export const accessDenied = (error: unknown) =>
  statusOf(error) === 403 &&
  (error as { code?: unknown }).code === "project_access_denied";

export async function readProjectNow(
  ask: ProjectAsk,
  projectId: string,
  init?: RequestInit,
): Promise<ProjectNow> {
  const { membership, project } = OwnProjectAccessSchema.parse(
    await ask("/my-membership", init),
  );
  if (project.id !== projectId || membership.projectId !== projectId)
    throw new Error("The answer was about another project.");
  return {
    name: project.name,
    version: project.version,
    state: project.state,
    role: membership.role,
  };
}

/** The state in a membership answer. Absent from an older server's answer. */
export function archivedIn(payload: unknown) {
  return z
    .object({ project: z.object({ state: z.literal("archived") }) })
    .safeParse(payload).success;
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

export async function changeProjectState(
  ask: ProjectAsk,
  projectId: string,
  command: ProjectStateCommand,
  expectedVersion: number,
  idempotencyKey: string,
): Promise<ProjectStateOutcome> {
  try {
    const answer = ProjectSummarySchema.parse(
      await ask(`/state/${command}`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion, idempotencyKey }),
      }),
    );
    if (answer.id !== projectId) return { status: "unknown" };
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
    if (status === 403) return whyRefused(ask, projectId, command);
    return { status: "unknown" };
  }
  try {
    const now = await readProjectNow(ask, projectId);
    return {
      status:
        now.state === (command === "archive" ? "archived" : "active")
          ? "done"
          : "changed",
    };
  } catch {
    return { status: "unknown" };
  }
}

export const projectWatchMs = 5_000;

/**
 * Asks every few seconds, and whenever the page is looked at again, whether the
 * open project is still open to this person. A dropped or unclear answer
 * changes nothing. The first question waits, because opening just asked it.
 */
export function useProjectWatch({
  projectId,
  read,
  onLeft,
}: {
  /** Empty while no project is open. */
  projectId: string;
  read(projectId: string, signal: AbortSignal): Promise<unknown>;
  onLeft(projectId: string, kind: "archived" | "gone"): void;
}) {
  const latest = useRef({ read, onLeft });
  latest.current = { read, onLeft };
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let asking = false;
    async function look() {
      if (asking || signal.aborted || document.visibilityState !== "visible")
        return;
      asking = true;
      try {
        const answer = await latest.current.read(projectId, signal);
        if (!signal.aborted && archivedIn(answer))
          latest.current.onLeft(projectId, "archived");
      } catch (error) {
        if (!signal.aborted && accessDenied(error))
          latest.current.onLeft(projectId, "gone");
      } finally {
        asking = false;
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
