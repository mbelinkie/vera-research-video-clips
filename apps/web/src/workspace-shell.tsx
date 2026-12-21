import { useEffect, type FormEvent, type ReactNode } from "react";

import {
  formatLanguageLabel,
  type ProjectSummary,
  type User,
} from "@research-video/contracts";
import { suggestedSpokenLanguages } from "./spoken-language-choice.ts";

export type ProjectDestination =
  "videos" | "workbench" | "clips" | "project_settings";

// Temporary compatibility for the excluded desktop batch-workspace boundary.
export type DesktopProjectDestination = Exclude<
  ProjectDestination,
  "workbench"
>;

type WorkspaceShellProps = Readonly<{
  setup: ReactNode;
  accountSettings: ReactNode;
  projectContent: ReactNode;
  researchContent: ReactNode;
  frameHeader?: ReactNode;
  sourceOpen: boolean;
  projects: readonly ProjectSummary[];
  projectId: string;
  destination: DesktopProjectDestination;
  user?: User;
  unreadCount: number;
  onProjectChange(projectId: string): void;
  onDestinationChange(destination: DesktopProjectDestination): void;
  onSignOut(): void;
}>;

export function WorkspaceShell({
  setup,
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
      {frameHeader ?? (
        <header className="vera-header">
          <div className="vera-project-control">
            <div className="vera-brand">
              <strong>VERA</strong>
              <span>Video Essay Research and Authoring</span>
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
        </header>
      )}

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
          <div className="workbench-project-session">{projectContent}</div>
        </div>
      ) : (
        <section className="project-destination-content">
          {projectContent}
        </section>
      )}
    </main>
  );
}

function destinationLabel(destination: DesktopProjectDestination) {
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

type VideoIngestPanelProps = Readonly<{
  url: string;
  error?: string;
  onUrlChange: (url: string) => void;
  onSubmit: () => void;
  onBulkAdd: () => void;
}>;

export function VideoIngestPanel({
  url,
  error,
  onUrlChange,
  onSubmit,
  onBulkAdd,
}: VideoIngestPanelProps) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit();
  }

  return (
    <form className="loader compact-ingest" onSubmit={submit}>
      <label htmlFor="video-url">YouTube URL or video ID</label>
      <div className="loader-row">
        <input
          id="video-url"
          value={url}
          onChange={(event) => onUrlChange(event.target.value)}
          aria-invalid={Boolean(error)}
        />
        <button type="submit">Load video</button>
        <button type="button" onClick={onBulkAdd}>
          Bulk add
        </button>
      </div>
      <p className={error ? "form-message error" : "form-message"}>
        {error ??
          "Paste a YouTube URL, search for a source, or add several videos as a batch."}
      </p>
    </form>
  );
}

type AccountLanguagePanelProps = Readonly<{
  preferredLanguage: string;
  disabled: boolean;
  message: string;
  onPreferredLanguageChange: (language: string) => void;
  onSave: () => void;
}>;

export function AccountLanguagePanel({
  preferredLanguage,
  disabled,
  message,
  onPreferredLanguageChange,
  onSave,
}: AccountLanguagePanelProps) {
  let readableLanguage = preferredLanguage;
  try {
    readableLanguage = formatLanguageLabel(preferredLanguage);
  } catch {
    // Keep an existing legacy value visible until the user replaces it.
  }
  const hasSuggestedLanguage = suggestedSpokenLanguages.some(
    (language) => language.value === preferredLanguage,
  );
  return (
    <section className="account-settings" aria-label="Account settings">
      <label htmlFor="preferred-language">Preferred transcript language</label>
      <div className="loader-row">
        <select
          id="preferred-language"
          value={preferredLanguage}
          disabled={disabled}
          onChange={(event) => onPreferredLanguageChange(event.target.value)}
        >
          {!hasSuggestedLanguage && preferredLanguage ? (
            <option value={preferredLanguage}>
              {readableLanguage} ({preferredLanguage}) — saved preference
            </option>
          ) : null}
          {suggestedSpokenLanguages.map((language) => (
            <option key={language.value} value={language.value}>
              {language.label}
            </option>
          ))}
        </select>
        <button type="button" disabled={disabled} onClick={onSave}>
          Save preference
        </button>
      </div>
      <p className="language-preview">{readableLanguage}</p>
      <p className="form-message" role="status">
        {message}
      </p>
    </section>
  );
}
