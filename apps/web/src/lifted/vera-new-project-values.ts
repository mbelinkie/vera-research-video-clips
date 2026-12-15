/**
 * The lifted New project dialog's values (RS-DF-10, #253), as TL1104 VERA
 * shell r2 builds them (lines 750–754, `create()` at line 386), with the
 * design's simulated create replaced by the app's own project command.
 */
import type { KeyboardEvent } from "react";

import type { LiftedVeraNewProjectProps } from "./vera-new-project.generated.tsx";

/** Why the dialog is showing an error: the design's `newErr`. */
export type NewProjectError = "empty" | "too-long" | "taken" | "failed" | null;

export type NewProjectState = {
  name: string;
  description: string;
  error: NewProjectError;
};

export type NewProjectHandlers = {
  onChange(next: Partial<NewProjectState>): void;
  onCancel(): void;
  onCreate(): void;
  onKeyDown(event: KeyboardEvent<HTMLDivElement>): void;
};

export function newProjectValues(
  state: NewProjectState,
  handlers: NewProjectHandlers,
): LiftedVeraNewProjectProps {
  const nameErr =
    state.error === "empty" ||
    state.error === "too-long" ||
    state.error === "taken";
  return {
    newName: state.name,
    setNewName: (event) =>
      handlers.onChange({
        name: (event.target as HTMLInputElement).value,
        error: state.error === "failed" ? "failed" : null,
      }),
    newDesc: state.description,
    setNewDesc: (event) =>
      handlers.onChange({
        description: (event.target as HTMLTextAreaElement).value,
      }),
    nameErr,
    nameInvalid: nameErr ? "true" : "false",
    nameErrId: nameErr ? "np-err" : undefined,
    nameErrText:
      state.error === "empty"
        ? "Enter a name for the project."
        : state.error === "too-long"
          ? "Enter a name of 160 characters or fewer."
          : "You already have a project called “" +
            state.name.trim() +
            "”. Choose a different name.",
    nameStyle:
      "height:30px;padding:0 8px;border:1px solid " +
      (nameErr ? "#c98a8a" : "#3a4048") +
      ";border-radius:6px;background:#1c2028;color:#e7e4dd;font:400 12.5px/1 Inter,sans-serif",
    createFailed: state.error === "failed",
    create: () => handlers.onCreate(),
    cancelNew: () => handlers.onCancel(),
    newKey: (event) => handlers.onKeyDown(event),
  };
}

/**
 * The design's checks before it creates (line 386): a name is required, and
 * must not repeat one of your own projects' names (case and outer spaces
 * ignored). Returns the error to show, or null to go ahead.
 */
export function newProjectCheck(
  name: string,
  ownProjectNames: readonly string[],
): NewProjectError {
  const n = name.trim();
  if (!n) return "empty";
  // Match CreateProjectRequestSchema's trimmed UTF-16 length limit.
  if (n.length > 160) return "too-long";
  if (ownProjectNames.some((p) => p.trim().toLowerCase() === n.toLowerCase()))
    return "taken";
  return null;
}
