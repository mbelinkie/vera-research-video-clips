import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { LiftedVeraProfileSignout } from "./lifted/vera-profile-signout.generated.tsx";
import { LiftedVeraOnboarding } from "./lifted/vera-onboarding.generated.tsx";
import { LiftedVeraFirstProject } from "./lifted/vera-first-project.generated.tsx";
import { LiftedVeraHome } from "./lifted/vera-home.generated.tsx";
import {
  veraHomeValues,
  type HomeProject,
  type HomeRoster,
  type HomeSort,
  type HomeStatus,
} from "./lifted/vera-home-values.ts";
import { useCompact } from "./video-source-head.tsx";
import { LiftedVeraNewProject } from "./lifted/vera-new-project.generated.tsx";
import {
  newProjectCheck,
  newProjectValues,
  type NewProjectState,
} from "./lifted/vera-new-project-values.ts";
import { ResearchFrameHeader } from "./research-frame-header.tsx";
import { CollaborationAccessPanel } from "./project-governance.tsx";

export function ProfileSetup({
  name,
  invalid,
  issue,
  busy,
  onName,
  onSubmit,
  onSignOut,
}: {
  name: string;
  invalid: boolean;
  issue: string | undefined;
  busy: boolean;
  onName(value: string): void;
  onSubmit(): void;
  onSignOut(): void;
}) {
  const errorText = invalid ? "Enter the name others will see." : issue;
  return (
    <div className="research-frame-page">
      <LiftedVeraOnboarding
        onbLead="Your VERA account is ready. Choose the name others will see."
        onbName={name}
        setOnbName={(event) => onName(event.currentTarget.value)}
        onbInvalid={invalid ? "true" : "false"}
        onbDesc={invalid ? "onb-err" : undefined}
        onbStyle={
          "height:30px;padding:0 8px;border:1px solid " +
          (invalid ? "#c98a8a" : "#3a4048") +
          ";border-radius:6px;background:#1c2028;color:#e7e4dd;font:400 12.5px/1 Inter,sans-serif"
        }
        onbErr={Boolean(errorText)}
        onbErrText={<>{errorText}</>}
        onbTitle="Set up your profile"
        onbCan="After you continue, VERA will load the projects you can access."
        onbActions={
          <div className="onboarding-footer">
            <div className="onboarding-actions">
              <button
                type="button"
                data-onb-go="1"
                onClick={() => {
                  if (!busy) onSubmit();
                }}
              >
                <span>{busy ? "Creating profile…" : "Continue"}</span>
              </button>
              <LiftedVeraProfileSignout
                signOutDisabled={busy}
                signOut={onSignOut}
              />
            </div>
          </div>
        }
      />
    </div>
  );
}

const EMPTY: NewProjectState = { name: "", description: "", error: null };
export function FirstProjectPage({
  name,
  busy,
  onSignOut,
  onCreate,
  request,
  onRefresh,
  projects = [],
  status = "ready",
  rosters,
  onOpen = () => {},
}: {
  name: string;
  busy: boolean;
  onSignOut(): void;
  onCreate(command: { name: string; description: string }): Promise<void>;
  request(path: string, init?: RequestInit): Promise<unknown>;
  onRefresh(): Promise<void>;
  projects?: readonly HomeProject[];
  status?: HomeStatus;
  rosters?: ReadonlyMap<string, HomeRoster>;
  onOpen?(id: string): void;
}) {
  const compact = useCompact();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<HomeSort>("updated");
  const [tooltip, setTooltip] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY);
  const saving = useRef(false);
  const focus = (selector: string) =>
    root.current?.querySelector<HTMLElement>(selector)?.focus();
  const openNew = () => {
    setDraft(EMPTY);
    setOpen(true);
  };
  const close = () => {
    if (saving.current) return;
    setOpen(false);
    requestAnimationFrame(() => focus("[data-newp-btn]"));
  };
  useEffect(() => {
    if (open) focus("[data-np-name]");
  }, [open]);
  const trap = (event: KeyboardEvent<HTMLDivElement>) => {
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
    ).filter((el) => !el.hasAttribute("disabled"));
    const first = elements[0],
      last = elements.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    }
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };
  async function create() {
    if (saving.current) return;
    const error = newProjectCheck(
      draft.name,
      projects.map((project) => project.name),
    );
    if (error) {
      setDraft((current) => ({ ...current, error }));
      focus("[data-np-name]");
      return;
    }
    saving.current = true;
    try {
      await onCreate({
        name: draft.name.trim(),
        description: draft.description.trim(),
      });
    } catch {
      setDraft((current) => ({ ...current, error: "failed" }));
    } finally {
      saving.current = false;
    }
  }
  return (
    <div ref={root} className="research-frame-page">
      <ResearchFrameHeader
        projectName=""
        role="viewer"
        account={{ name }}
        tab="sources"
        counts={{}}
        sync="synced"
        signOutBusy={busy}
        onTab={() => {}}
        onSyncRetry={() => void onRefresh()}
        onSignOut={onSignOut}
        home={{ onNew: openNew }}
      />
      <LiftedVeraHome
        {...veraHomeValues({
          projects,
          status,
          compact,
          query,
          sort,
          ...(rosters ? { rosters } : {}),
          tooltip,
          onOpen,
          onQuery: setQuery,
          onSort: setSort,
          onTooltip: setTooltip,
          onRetry: () => void onRefresh(),
        })}
        firstProject={
          <LiftedVeraFirstProject
            emptyTitle="You haven’t been added to a project yet"
            emptyBody="When a Producer adds you to a project, it appears here. You can also start your own."
            openNew={openNew}
          />
        }
        seenLegend={
          <span
            title="Not available yet"
            tabIndex={0}
            style={{ color: "#8d949e", fontSize: 11.5 }}
          >
            New since you last opened that mode · Not available yet
          </span>
        }
        accessPanel={
          status === "ready" ? (
            <CollaborationAccessPanel
              request={request}
              onProjectsChanged={onRefresh}
            />
          ) : status === "loading" ? (
            <div role="status">Loading projects…</div>
          ) : null
        }
      />
      {open && (
        <LiftedVeraNewProject
          {...newProjectValues(draft, {
            onChange: (next) =>
              setDraft((current) => ({ ...current, ...next })),
            onCancel: close,
            onCreate: () => void create(),
            onKeyDown: trap,
          })}
        />
      )}
    </div>
  );
}
