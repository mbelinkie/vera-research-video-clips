import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { LiftedVeraNewProject } from "./lifted/vera-new-project.generated.tsx";
import {
  newProjectCheck,
  newProjectValues,
  type NewProjectState,
} from "./lifted/vera-new-project-values.ts";
import { CollaborationAccessPanel } from "./project-governance.tsx";

export const NEW_PROJECT_OPTION = "__new_project__";
export const PROJECT_ACCESS_OPTION = "__project_access__";
export const REFRESH_PROJECTS_OPTION = "__refresh_projects__";

export type ProjectActions = {
  scopeKey: string;
  onCreate(command: { name: string; description: string }): Promise<void>;
  request(path: string, init?: RequestInit): Promise<unknown>;
  onRefresh(): Promise<void>;
};

const EMPTY: NewProjectState = { name: "", description: "", error: null };

export function HeaderProjectAction({
  action,
  actions,
  ownProjectNames,
  onClose,
}: {
  action: "new" | "access";
  actions: ProjectActions;
  ownProjectNames: readonly string[];
  onClose(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const accessDialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(EMPTY);
  const saving = useRef(false);
  useEffect(() => {
    if (action === "new")
      root.current?.querySelector<HTMLElement>("[data-np-name]")?.focus();
    else accessDialog.current?.showModal();
  }, [action]);

  function close() {
    if (!saving.current) onClose();
  }
  function trap(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key !== "Tab") return;
    const elements = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        "button,input,textarea",
      ),
    ).filter((element) => !element.hasAttribute("disabled"));
    const first = elements[0],
      last = elements.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }
  async function create() {
    if (saving.current) return;
    const error = newProjectCheck(draft.name, ownProjectNames);
    if (error) {
      setDraft((previous) => ({ ...previous, error }));
      root.current?.querySelector<HTMLElement>("[data-np-name]")?.focus();
      return;
    }
    saving.current = true;
    try {
      await actions.onCreate({
        name: draft.name.trim(),
        description: draft.description.trim(),
      });
    } catch {
      setDraft((previous) => ({ ...previous, error: "failed" }));
    } finally {
      saving.current = false;
    }
  }

  if (action === "access") {
    return (
      <dialog
        ref={accessDialog}
        aria-label="Project access"
        className="research-project-access-dialog"
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
      >
        <div className="section-heading">
          <h2>Project access</h2>
          <button type="button" onClick={close}>
            Close
          </button>
        </div>
        <CollaborationAccessPanel
          request={actions.request}
          onProjectsChanged={actions.onRefresh}
          showEmpty
        />
      </dialog>
    );
  }
  return (
    <div ref={root}>
      <LiftedVeraNewProject
        {...newProjectValues(draft, {
          onChange: (next) =>
            setDraft((previous) => ({ ...previous, ...next })),
          onCancel: close,
          onCreate: () => void create(),
          onKeyDown: trap,
        })}
      />
    </div>
  );
}
