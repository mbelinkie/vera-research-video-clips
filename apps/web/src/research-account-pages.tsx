import { useRef, useState, type ReactNode } from "react";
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
import { VeraLogo } from "./vera-logo.tsx";
import { useCompact } from "./video-source-head.tsx";
import { NewProjectDialog } from "./research-project-actions.tsx";
import { ResearchFrameHeader } from "./research-frame-header.tsx";
import { CollaborationAccessPanel } from "./project-governance.tsx";
import { ArchivedProjects, useHasArchived } from "./archived-projects.tsx";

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
        // In place of the design’s old badge (#848). The full name stays on
        // the login page.
        onbLogo={<VeraLogo size={26} />}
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

const noProjects: readonly HomeProject[] = [];

export function FirstProjectPage({
  name,
  userId,
  busy,
  onSignOut,
  onCreate,
  request,
  onRefresh,
  projects = noProjects,
  status = "ready",
  rosters,
  onOpen = () => {},
  onBeginCreate,
  accountNotice,
  accountControls,
  canStartProjects = true,
}: {
  name: string;
  userId?: string | undefined;
  busy: boolean;
  onSignOut(): void;
  onCreate(command: { name: string; description: string }): Promise<void>;
  request(path: string, init?: RequestInit): Promise<unknown>;
  onRefresh(): Promise<void>;
  projects?: readonly HomeProject[];
  status?: HomeStatus;
  rosters?: ReadonlyMap<string, HomeRoster>;
  onOpen?(id: string): void;
  onBeginCreate?(): void;
  accountNotice?: ReactNode;
  accountControls?: ReactNode;
  canStartProjects?: boolean;
}) {
  const compact = useCompact();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<HomeSort>("updated");
  const [tooltip, setTooltip] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const hasArchived = useHasArchived(
    request,
    status === "ready" && !projects.length,
    projects,
  );
  const newProjectOpener = useRef<HTMLElement | null>(null);
  const openNew = () => {
    if (status === "ready" && canStartProjects) {
      // Home has several New project buttons; close() goes back to this one.
      const active = root.current?.ownerDocument.activeElement;
      newProjectOpener.current =
        active?.tagName === "BUTTON" && root.current?.contains(active)
          ? (active as HTMLElement)
          : null;
      onBeginCreate?.();
      setOpen(true);
    }
  };
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => {
      const opener = newProjectOpener.current;
      newProjectOpener.current = null;
      (opener?.isConnected
        ? opener
        : root.current?.querySelector<HTMLElement>("[data-newp-btn]")
      )?.focus();
    });
  };
  return (
    <div ref={root} className="research-frame-page research-home-page">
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
        home={{ onNew: openNew, canStartProjects }}
      />
      {accountControls}
      {accountNotice}
      <LiftedVeraHome
        {...veraHomeValues({
          projects,
          status,
          compact,
          query,
          sort,
          ...(rosters ? { rosters } : {}),
          userId,
          tooltip,
          onOpen,
          onQuery: setQuery,
          onSort: setSort,
          onTooltip: setTooltip,
          onRetry: () => void onRefresh(),
        })}
        firstProject={
          hasArchived === undefined ? (
            <div role="status">Loading your projects</div>
          ) : (
            // Preserve the archived-project empty state and account permission.
            <LiftedVeraFirstProject
              emptyTitle={
                hasArchived
                  ? "You have no open projects"
                  : "You haven’t been added to a project yet"
              }
              emptyBody={
                canStartProjects
                  ? "When a Producer adds you to a project, it appears here. You can also start your own."
                  : "Ask the VERA administrator to add you to a project."
              }
              canStartProjects={canStartProjects}
              openNew={openNew}
            />
          )
        }
        seenLegend={
          <span
            title="Coming later"
            tabIndex={0}
            style={{ color: "#8d949e", fontSize: 11.5 }}
          >
            New since you last opened that mode · Coming later
          </span>
        }
        accessPanel={
          status === "ready" ? (
            <>
              <ArchivedProjects request={request} onRestored={onRefresh} />
              <CollaborationAccessPanel
                request={request}
                onProjectsChanged={onRefresh}
              />
            </>
          ) : status === "loading" ? (
            <div role="status">Loading your projects</div>
          ) : null
        }
      />
      {open && canStartProjects && status === "ready" && (
        <NewProjectDialog
          onCreate={onCreate}
          ownProjectNames={projects.map((project) => project.name)}
          onClose={close}
        />
      )}
    </div>
  );
}
