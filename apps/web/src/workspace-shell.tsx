import { useEffect, useRef, type ReactNode } from "react";

import {
  formatLanguageLabel,
  type ProjectSummary,
  type User,
} from "@research-video/contracts";

import { HelpButton } from "./help/help-button.tsx";
import { useHelpScreen } from "./help/help-state.ts";
import { VeraLogo } from "./vera-logo.tsx";

export type ProjectDestination = "videos" | "clips" | "project_settings";

type WorkspaceShellProps = Readonly<{
  setup: ReactNode;
  overlay?: ReactNode;
  accountSettings: ReactNode;
  projectContent: ReactNode;
  researchContent: ReactNode;
  frameHeader?: ReactNode;
  sourceOpen: boolean;
  projects: readonly ProjectSummary[];
  projectId: string;
  destination: ProjectDestination;
  user?: User;
  unreadCount: number;
  onProjectChange(projectId: string): void;
  onDestinationChange(destination: ProjectDestination): void;
  onSignOut(): void;
}>;

export function WorkspaceShell({
  setup,
  overlay,
  accountSettings,
  projectContent,
  researchContent,
  frameHeader,
  sourceOpen,
  projects,
  projectId,
  destination,
  user,
  unreadCount,
  onProjectChange,
  onDestinationChange,
  onSignOut,
}: WorkspaceShellProps) {
  const activeProject = projects.find((project) => project.id === projectId);
  const canViewProject = Boolean(activeProject);
  const header = useRef<HTMLElement>(null);
  const projectsHelp = Boolean(user && !frameHeader && !canViewProject);
  useHelpScreen(projectsHelp ? "projects" : undefined, 0);
  const personalProjects = projects.filter(
    (project) => project.kind === "personal",
  );
  const sharedProjects = projects.filter(
    (project) => project.kind === "shared",
  );

  useEffect(() => {
    if (destination === "project_settings" && !canViewProject)
      onDestinationChange("videos");
  }, [canViewProject, destination, onDestinationChange]);

  return (
    <main
      className={`shell vera-shell destination-${destination}${frameHeader ? " rebuilt-desktop-frame" : ""}`}
      aria-label="VERA application shell"
    >
      {overlay}
      {frameHeader ?? (
        <header className="vera-header" ref={header}>
          <div className="vera-project-control">
            <div className="vera-brand">
              <VeraLogo size={26} />
              <strong>VERA</strong>
            </div>
            <label>
              <span>Active project</span>
              <select
                aria-label="Active project"
                value={projectId}
                onChange={(event) => onProjectChange(event.target.value)}
              >
                <option value="">Choose a project</option>
                {personalProjects.length ? (
                  <optgroup label="Personal projects">
                    {personalProjects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {sharedProjects.length ? (
                  <optgroup label="Shared projects">
                    {sharedProjects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name} · {project.memberCount} member
                        {project.memberCount === 1 ? "" : "s"}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </label>
          </div>

          <div className="vera-product-heading">
            <p className="eyebrow">Research Video Clips</p>
            <h1>{destinationLabel(destination)}</h1>
            {activeProject ? (
              <span>
                {activeProject.name} ·{" "}
                {roleLabel(activeProject.currentUserRole)}
              </span>
            ) : (
              <span>Choose an authorized project to begin.</span>
            )}
          </div>

          <div className="vera-header-account">
            <details className="account-menu">
              <summary>
                <span>{user?.displayName ?? "Account"}</span>
                {unreadCount ? (
                  <span
                    className="count-badge"
                    aria-label={`${unreadCount} unread`}
                  >
                    {unreadCount}
                  </span>
                ) : null}
              </summary>
              <div className="account-menu-panel">
                {user ? (
                  <p>
                    <strong>{user.displayName}</strong>
                    <br />@{user.handle} ·{" "}
                    {formatLanguageLabel(user.preferredLanguage)}
                  </p>
                ) : (
                  <p>Connect or sign in to load account settings.</p>
                )}
                {accountSettings}
                <details className="local-setup-menu">
                  <summary>Personal and local setup</summary>
                  {setup}
                </details>
                <button type="button" disabled={!user} onClick={onSignOut}>
                  Sign out
                </button>
              </div>
            </details>
          </div>
        </header>
      )}
      {projectsHelp && <HelpButton header={header} beside=".account-menu" />}

      {!frameHeader && (
        <nav className="research-tabs" aria-label="Research">
          <button
            type="button"
            aria-current={destination === "videos" ? "page" : undefined}
            onClick={() => onDestinationChange("videos")}
          >
            Sources
          </button>
          <button
            type="button"
            disabled={!activeProject}
            aria-current={destination === "clips" ? "page" : undefined}
            onClick={() => onDestinationChange("clips")}
          >
            Library
          </button>
        </nav>
      )}
      {researchContent}
      <nav
        className="vera-destinations"
        aria-label="Project tools"
        hidden={sourceOpen}
      >
        {canViewProject ? (
          <button
            type="button"
            aria-current={
              destination === "project_settings" ? "page" : undefined
            }
            onClick={() => onDestinationChange("project_settings")}
          >
            Project Settings
          </button>
        ) : null}
      </nav>

      {destination === "videos" ? (
        <div className="add-layout" hidden={sourceOpen}>
          <div className="source-project-session">{projectContent}</div>
        </div>
      ) : (
        <section className="project-destination-content">
          {projectContent}
        </section>
      )}
    </main>
  );
}

function destinationLabel(destination: ProjectDestination) {
  if (destination === "videos") return "Sources";
  if (destination === "clips") return "Library";
  return "Project Settings";
}

function roleLabel(role: ProjectSummary["currentUserRole"]) {
  if (role === "owner" || role === "administrator") return "Producer";
  if (role === "researcher") return "Researcher";
  if (role === "editor") return "Editor";
  return "Viewer";
}
