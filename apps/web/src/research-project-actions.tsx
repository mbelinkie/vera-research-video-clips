import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import { LiftedVeraNewProject } from "./lifted/vera-new-project.generated.tsx";
import {
  newProjectCheck,
  newProjectValues,
  ProjectCreationError,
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

export const NEW_PROJECT_DRAFT = "header:new-project";
const EMPTY: NewProjectState = { name: "", description: "", error: null };

/** Shared controller for the lifted dialog on Home, project header and
 * denied-link page. The design stays the same; the background is inert while
 * the dialog owns focus, and the write guard is synchronous. */
export function NewProjectDialog({
  onCreate,
  ownProjectNames,
  onClose,
}: {
  onCreate: ProjectActions["onCreate"];
  ownProjectNames: readonly string[];
  onClose(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const drafts = useContext(ProjectDraftContext);
  const [draft, setDraft] = useState<NewProjectState>(() => ({
    ...EMPTY,
    ...drafts?.peek<Partial<NewProjectState>>(NEW_PROJECT_DRAFT)?.value,
  }));
  const { name, description } = draft;
  useLayoutEffect(() => {
    drafts?.consume(NEW_PROJECT_DRAFT);
    if (name.trim() || description.trim())
      return drafts?.bind(
        NEW_PROJECT_DRAFT,
        { name, description },
        "New project details",
      );
  }, [drafts, name, description]);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const focus = (selector: string) =>
    root.current?.querySelector<HTMLElement>(selector)?.focus();
  useEffect(() => {
    const changed: Element[] = [];
    let node: Element | null = root.current;
    // Block pointer and keyboard interaction with the rest of the app
    // without wrapping/reflowing any of the locked lifted regions.
    while (
      node &&
      node.parentElement &&
      !node.matches(".shell, .research-frame-page, body")
    ) {
      const parent: Element = node.parentElement;
      for (const sibling of Array.from(parent.children)) {
        if (sibling !== node && !sibling.hasAttribute("inert")) {
          sibling.setAttribute("inert", "");
          changed.push(sibling);
        }
      }
      node = parent;
    }
    focus("[data-np-name]");
    return () => {
      for (const sibling of changed) sibling.removeAttribute("inert");
    };
  }, []);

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
    const error = newProjectCheck(
      draft.name,
      ownProjectNames,
      draft.description,
    );
    if (error) {
      setDraft((previous) => ({ ...previous, error }));
      focus(
        error === "description-too-long" ? "[data-np-desc]" : "[data-np-name]",
      );
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      await onCreate({
        name: draft.name.trim(),
        description: draft.description.trim(),
      });
    } catch (error) {
      setDraft((previous) => ({
        ...previous,
        error: error instanceof ProjectCreationError ? error.reason : "failed",
      }));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const values = newProjectValues(draft, {
    onChange: (next) => {
      if (!saving.current) setDraft((previous) => ({ ...previous, ...next }));
    },
    onCancel: close,
    onCreate: () => void create(),
    onKeyDown: trap,
  });
  return (
    <div ref={root} aria-busy={busy || undefined}>
      <LiftedVeraNewProject
        {...values}
        // The design writes this sentence straight into the alert.
        createFailureText={<>{values.createFailureText}</>}
      />
    </div>
  );
}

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
  const accessDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (action === "access") accessDialog.current?.showModal();
  }, [action]);
  if (action === "new") {
    return (
      <NewProjectDialog
        onCreate={actions.onCreate}
        ownProjectNames={ownProjectNames}
        onClose={onClose}
      />
    );
  }
  return (
    <dialog
      ref={accessDialog}
      aria-label="Project access"
      className="research-project-access-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="section-heading">
        <h2>Project access</h2>
        <button type="button" onClick={onClose}>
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
