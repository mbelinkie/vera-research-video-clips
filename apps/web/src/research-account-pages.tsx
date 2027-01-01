import type { AccountReadingSource } from "./account-reading-panel.tsx";
import type { PlannedDowntimeSource } from "./planned-downtime.tsx";
import type { DiscordSettingsSource } from "./discord-settings.tsx";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LiftedVeraProfileSignout } from "./lifted/vera-profile-signout.generated.tsx";
import { LiftedVeraOnboarding } from "./lifted/vera-onboarding.generated.tsx";
import { LiftedVeraFirstProject } from "./lifted/vera-first-project.generated.tsx";
import { LiftedVeraHome } from "./lifted/vera-home.generated.tsx";
import {
  loadingProjects,
  veraHomeValues,
  isOtherProject,
  type HomeProject,
  type HomeModeReadiness,
  type HomeRoster,
  type HomeSort,
  type HomeStatus,
} from "./lifted/vera-home-values.ts";
import { VeraLogo } from "./vera-logo.tsx";
import { useCompact } from "./video-source-head.tsx";
import {
  NEW_PROJECT_DRAFT,
  NewProjectDialog,
} from "./research-project-actions.tsx";
import {
  ProjectDraftContext,
  type ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import { ResearchFrameHeader } from "./research-frame-header.tsx";
import { CollaborationAccessPanel } from "./project-governance.tsx";
import { ArchivedProjects, useHasArchived } from "./archived-projects.tsx";
import type { ClosureKind } from "./project-closure-dialog.tsx";
import { changeProjectState, type ProjectLeft } from "./project-closure.ts";
import { ProjectReleaseMenu } from "./project-release-menu.tsx";
import { css } from "./lifted/lift-runtime.generated.tsx";
import {
  readRelease,
  releaseProblem,
  releaseRetryable,
  RowProblem,
  sendRelease,
  type ReleaseMenuAction,
} from "./project-release.ts";
import type {
  OwnHomeState,
  ProjectReleaseCommand,
  ProjectSummary,
} from "@research-video/contracts";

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

type ToastAction =
  | {
      label: string;
      project: ReleasedProject;
      command: ProjectReleaseCommand;
    }
  | {
      label: string;
      project: ReleasedProject;
      archiveVersion: number;
      key: string;
    };
type ReleasedProject = Pick<HomeProject, "id" | "name" | "release">;

type RowDialogs = typeof import("./project-row-dialogs.ts");
let rowDialogs: RowDialogs | undefined;

const noProjects: readonly HomeProject[] = [];

export function FirstProjectPage({
  drafts,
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
  own,
  activityPending,
  authoringGated,
  openingMode,
  ownProjectNames = projects.map((project) => project.name),
  onOpen = () => {},
  onBeginCreate,
  accountNotice,
  accountControls,
  personalSettings,
  plannedDowntime,
  renderInstead,
  discordSettings,
  accountReading,
  canStartProjects = true,
}: {
  drafts?: ProjectDraftRegistry | undefined;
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
  /** The person's own last modes and what is new to them (#306). */
  own?: OwnHomeState | undefined;
  activityPending?: boolean | undefined;
  authoringGated?: boolean | undefined;
  openingMode?: ((project: HomeProject) => HomeModeReadiness) | undefined;
  ownProjectNames?: readonly string[];
  onOpen?(id: string): void;
  onBeginCreate?(): void;
  accountNotice?: ReactNode;
  accountControls?: ReactNode;
  personalSettings?: ReactNode;
  plannedDowntime?: PlannedDowntimeSource | undefined;
  /** A page that takes the place of the project list, under the same header. */
  renderInstead?: ((actions: { openNew(): void }) => ReactNode) | undefined;
  discordSettings?: DiscordSettingsSource | undefined;
  accountReading?: AccountReadingSource | undefined;
  canStartProjects?: boolean;
}) {
  const compact = useCompact();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<HomeSort>("updated");
  const [sortActivity, setSortActivity] = useState(own ?? null);
  const rowPresses = useRef(new Set<number>());
  const [tooltip, setTooltip] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(() =>
    Boolean(drafts?.peek(NEW_PROJECT_DRAFT)),
  );
  // A press remembered from while the list loaded ends if the list fails.
  if (open && status === "failed" && !drafts?.peek(NEW_PROJECT_DRAFT))
    setOpen(false);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [releaseDialog, setReleaseDialog] = useState<ProjectSummary | null>(
    null,
  );
  const [closure, setClosure] = useState<{
    kind: ClosureKind;
    project: HomeProject;
  } | null>(null);
  const [archivedRevision, setArchivedRevision] = useState(0);
  const closureBusy = useRef(false);
  const [toast, setToast] = useState<{
    text: string;
    failed?: boolean;
    action?: ToastAction;
  } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const toastRoot = useRef<HTMLDivElement>(null);
  const releaseOpener = useRef<HTMLButtonElement | null>(null);
  const releaseAlive = useRef(true);
  const releaseBusy = useRef(false);
  const pendingCommand = useRef<ProjectReleaseCommand | null>(null);
  useEffect(() => {
    releaseAlive.current = true;
    return () => {
      releaseAlive.current = false;
      clearTimeout(toastTimer.current);
    };
  }, []);
  const warn = (text: string, action?: ToastAction) =>
    notify(text, action, true);
  const notify = (text: string, action?: ToastAction, failed = false) => {
    if (!releaseAlive.current) return;
    clearTimeout(toastTimer.current);
    setToast({ text, failed, ...(action && { action }) });
    // It waits while someone points at it or is about to press its button.
    const expire = () => {
      const shown = toastRoot.current;
      if (
        shown?.matches(":hover") ||
        shown?.contains(shown.ownerDocument.activeElement)
      )
        toastTimer.current = setTimeout(expire, 6000);
      else setToast(null);
    };
    toastTimer.current = setTimeout(expire, 6000);
  };
  // A fresh Home list temporarily removes member cards until its own mode
  // receipt arrives. Remember the target by identity, not by its old DOM node.
  const [returnFocus, setReturnFocus] = useState<{
    projectId: string;
    onlyIfIdle: boolean;
    waiting?: boolean;
  } | null>(null);
  const closeRelease = () => {
    if (releaseDialog)
      setReturnFocus({ projectId: releaseDialog.id, onlyIfIdle: false });
    setReleaseDialog(null);
    pendingCommand.current = null;
  };
  useLayoutEffect(() => {
    if (!returnFocus) return;
    const page = root.current;
    if (!page || renderInstead || releaseDialog || closure || open) {
      setReturnFocus(null);
      return;
    }
    const doc = page.ownerDocument;
    const active = doc.activeElement;
    if (
      (returnFocus.onlyIfIdle || returnFocus.waiting) &&
      active &&
      active !== doc.body &&
      active !== page
    ) {
      // Someone has already moved on; a delayed response must not steal focus.
      setReturnFocus(null);
      return;
    }
    const { projectId } = returnFocus;
    const project = projects.find((p) => p.id === projectId);
    const target =
      page.querySelector<HTMLElement>(
        `[data-release-menu-trigger="${projectId}"]`,
      ) ?? page.querySelector<HTMLElement>(`[data-popen="${projectId}"]`);
    if (target) {
      target.focus();
      setReturnFocus(null);
      return;
    }
    if (
      status === "loading" ||
      (status === "ready" &&
        project &&
        openingMode?.(project).status === "pending")
    ) {
      // Use a neutral, non-actionable focus point while the target is absent.
      // Never send Enter to the menu of a different project.
      if (!returnFocus.waiting) {
        page.focus();
        setReturnFocus({ ...returnFocus, waiting: true });
      }
      return;
    }
    // The target is no longer visible or its mode read failed.
    (
      page.querySelector<HTMLElement>("[data-home-mode-retry]") ??
      page.querySelector<HTMLElement>("[data-archived-link]") ??
      page.querySelector<HTMLElement>("[data-newp-btn]") ??
      page
    ).focus();
    setReturnFocus(null);
  }, [
    returnFocus,
    projects,
    status,
    openingMode,
    renderInstead,
    releaseDialog,
    closure,
    open,
  ]);
  const refreshLists = async () => {
    await onRefresh();
    if (releaseAlive.current) setArchivedRevision((n) => n + 1);
  };
  const closureFocus = useRef<"opener" | "archived" | null>(null);
  const closeClosure = (focus: "opener" | "archived" = "opener") => {
    closureFocus.current = focus;
    setClosure(null);
  };
  useLayoutEffect(() => {
    const focus = closureFocus.current;
    if (!focus || closure || status === "loading") return;
    closureFocus.current = null;
    const opener = releaseOpener.current;
    (focus === "opener" && opener?.isConnected
      ? opener
      : (root.current?.querySelector<HTMLElement>("[data-archived-link]") ??
        root.current?.querySelector<HTMLElement>(
          "[data-release-menu-trigger], [data-newp-btn]",
        ))
    )?.focus();
  }, [closure, status]);
  const closureDone = async (left: ProjectLeft, version?: number) => {
    if (!closure || !releaseAlive.current) return;
    const { project } = closure;
    closureBusy.current = true;
    try {
      await refreshLists();
      if (!releaseAlive.current) return;
      if (left.kind === "archived" && version !== undefined)
        notify(`${left.name} is archived.`, {
          label: "Undo",
          project,
          archiveVersion: version,
          key: crypto.randomUUID(),
        });
      else
        notify(
          left.kind === "archived"
            ? `${left.name} is archived.`
            : `${left.name} was deleted for everyone.`,
        );
    } catch {
      if (releaseAlive.current) {
        setArchivedRevision((n) => n + 1);
        warn(
          "The change was confirmed, but the project list couldn’t be refreshed.",
        );
      }
    } finally {
      closureBusy.current = false;
      if (releaseAlive.current)
        closeClosure(left.kind === "archived" ? "archived" : "opener");
    }
  };
  const undoArchive = async (
    action: Extract<ToastAction, { archiveVersion: number }>,
  ) => {
    if (closureBusy.current || closure || releaseBusy.current || releaseDialog)
      return;
    closureBusy.current = true;
    try {
      const result = await changeProjectState(
        (path, init) =>
          request(`/api/projects/${action.project.id}${path}`, init),
        action.project.id,
        "restore",
        action.archiveVersion,
        action.key,
      );
      if (!releaseAlive.current) return;
      if (["unknown", "busy", "limited"].includes(result.status)) {
        warn("VERA didn’t confirm the undo. Try again to find out.", {
          ...action,
          label: "Try again",
        });
        return;
      }
      await refreshLists();
      (result.status === "done" ? notify : warn)(
        result.status === "done"
          ? `${action.project.name} is back.`
          : "The project changed or is no longer available. Nothing was undone here.",
      );
      if (releaseAlive.current)
        setReturnFocus({ projectId: action.project.id, onlyIfIdle: true });
    } catch {
      warn("The projects couldn’t be read again. Reload the page.");
    } finally {
      closureBusy.current = false;
    }
  };
  const perform = async (
    project: ReleasedProject,
    command: ProjectReleaseCommand,
    undoing = false,
  ) => {
    if (releaseBusy.current)
      throw new Error("A release change is already in progress.");
    releaseBusy.current = true;
    try {
      const result = await sendRelease(request, project.id, command);
      if (!releaseAlive.current) return;
      await onRefresh();
      if (!releaseAlive.current) return;
      const next = {
        expectedRevision: result.receipt.revision,
        idempotencyKey: crypto.randomUUID(),
      };
      const before = project.release?.video;
      if (command.command === "mark")
        notify(`${project.name} is released.`, {
          label: "Undo",
          project,
          command: { command: "undo", ...next },
        });
      else if (command.command === "undo")
        notify("Release undone.", {
          label: "Put it back",
          project,
          command: {
            command: "put-back",
            undoKey: command.idempotencyKey,
            ...next,
          },
        });
      else if (command.command === "put-back")
        notify(`${project.name} is released.`);
      else
        notify(
          undoing
            ? command.videoId
              ? "Video put back."
              : "Video removed."
            : !command.videoId
              ? "Video removed."
              : before
                ? "Video changed."
                : "Video added.",
          undoing
            ? undefined
            : {
                label: "Undo",
                project,
                command: {
                  command: "change-video",
                  videoId: before?.videoId ?? null,
                  ...next,
                },
              },
        );
    } catch (error) {
      if (releaseAlive.current) await onRefresh().catch(() => {});
      throw error;
    } finally {
      releaseBusy.current = false;
    }
  };
  const handleReleaseAction = async (
    project: HomeProject,
    action: ReleaseMenuAction,
    trigger: HTMLButtonElement,
  ) => {
    if (
      releaseBusy.current ||
      releaseDialog ||
      closureBusy.current ||
      closure ||
      open
    )
      return;
    releaseOpener.current = trigger;
    releaseBusy.current = true;
    try {
      if (action !== "undo" && !rowDialogs) {
        try {
          rowDialogs = await import("./project-row-dialogs.ts");
        } catch {
          throw new RowProblem(
            "That window didn’t load. Reload the page, then open it again.",
          );
        }
        if (!releaseAlive.current) return;
      }
      if (action === "archive" || action === "delete") {
        setClosure({ kind: action, project });
        return;
      }
      const fresh = await readRelease(request, project.id);
      if (!releaseAlive.current) return;
      if (
        fresh.state ||
        !["owner", "administrator"].includes(fresh.currentUserRole)
      )
        throw Object.assign(new Error("Refused."), { status: 403 });
      if (action === "undo" && fresh.release) {
        // Respect the displayed revision: do not undo a teammate's newer mark.
        if (project.releaseRevision !== fresh.releaseRevision)
          throw Object.assign(new Error("Changed."), { status: 409 });
        releaseBusy.current = false;
        await perform(fresh, {
          command: "undo",
          expectedRevision: fresh.releaseRevision!,
          idempotencyKey: crypto.randomUUID(),
        });
      } else if (
        action === "mark" ||
        action === "change-video" ||
        action === "add-video"
      ) {
        if (
          (action === "mark") !== !fresh.release ||
          (project.releaseRevision !== undefined &&
            project.releaseRevision !== fresh.releaseRevision)
        )
          throw Object.assign(new Error("Changed."), { status: 409 });
        pendingCommand.current = null;
        setReleaseDialog(fresh);
      }
    } catch (e) {
      if (releaseAlive.current) {
        warn(releaseProblem(e));
        void onRefresh();
      }
    } finally {
      releaseBusy.current = false;
    }
  };
  const hasArchived = useHasArchived(
    request,
    status === "ready" && !projects.length,
    projects,
  );
  const newProjectOpener = useRef<HTMLElement | null>(null);
  const openNew = () => {
    // Pressed while the list is loading, it opens once the names are there.
    if (status !== "failed" && canStartProjects) {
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
  useLayoutEffect(() => {
    const page = root.current;
    const next = own ?? null;
    if (!page) return;

    // The activity response arrives as one batch. Wait to move rows until
    // clicking and tabbing can no longer be interrupted by the new order.
    const settle = () => {
      if (sortActivity === next || rowPresses.current.size) return;
      const canHover = window.matchMedia?.("(any-hover: hover)").matches;
      const hovering = canHover && page.querySelector("[data-prow]:hover");
      const focusedRow =
        page.ownerDocument.activeElement?.closest("[data-prow]");
      const rowInUse =
        (focusedRow && page.contains(focusedRow)) ||
        page.querySelector('[data-release-menu-trigger][aria-expanded="true"]');
      if (!hovering && !rowInUse) setSortActivity(next);
    };
    let frame: number | undefined;
    const afterLeave = () => {
      if (sortActivity === next) return;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(settle);
    };
    const press = (event: PointerEvent) => {
      if (
        event.target instanceof window.Element &&
        event.target.closest("[data-prow]")
      )
        rowPresses.current.add(event.pointerId);
    };
    const release = (event: PointerEvent) => {
      if (rowPresses.current.delete(event.pointerId)) afterLeave();
    };
    settle();
    page.addEventListener("pointerdown", press, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    page.addEventListener("pointerout", afterLeave);
    page.addEventListener("focusout", afterLeave);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      page.removeEventListener("pointerdown", press, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      page.removeEventListener("pointerout", afterLeave);
      page.removeEventListener("focusout", afterLeave);
    };
  }, [own, sortActivity, projects, status, query, renderInstead, menuId]);

  const homeValues = veraHomeValues({
    projects,
    status,
    compact,
    query,
    sort,
    ...(rosters ? { rosters } : {}),
    own,
    sortActivity,
    activityPending,
    authoringGated,
    openingMode,
    userId,
    tooltip,
    renderMenu: (project) => (
      <ProjectReleaseMenu
        project={project}
        open={menuId === project.id}
        onToggle={(next) => {
          setTooltip(null);
          setMenuId((current) =>
            next ? project.id : current === project.id ? null : current,
          );
        }}
        onAction={(action, trigger) =>
          void handleReleaseAction(project, action, trigger)
        }
      />
    ),
    onOpen,
    onQuery: setQuery,
    onSort: setSort,
    onTooltip: setTooltip,
    onRetry: () => void onRefresh(),
  });
  const modes = projects.map((project) => openingMode?.(project)?.status);
  const otherIds = new Set(projects.filter(isOtherProject).map((p) => p.id));
  const otherRows = homeValues.rows.filter((row) =>
    otherIds.has(String(row.id)),
  );
  return (
    <div
      ref={root}
      tabIndex={-1}
      className="research-frame-page research-home-page"
    >
      <ResearchFrameHeader
        projectName=""
        role="viewer"
        account={{ name }}
        personalSettings={personalSettings}
        discordSettings={discordSettings}
        accountReading={accountReading}
        plannedDowntime={plannedDowntime}
        tab="sources"
        counts={{}}
        sync="synced"
        signOutBusy={busy}
        onTab={() => {}}
        onSyncRetry={() => void onRefresh()}
        onSignOut={onSignOut}
        home={{
          onNew: openNew,
          canStartProjects: canStartProjects && !renderInstead,
          newProjectUnavailableReason:
            status === "failed"
              ? "Your projects didn’t load. Choose Try again."
              : undefined,
        }}
      />
      {accountControls}
      {accountNotice}
      {renderInstead ? (
        renderInstead({ openNew })
      ) : (
        <LiftedVeraHome
          {...homeValues}
          rows={homeValues.rows.filter((row) => !otherIds.has(String(row.id)))}
          firstProject={
            hasArchived === undefined ? (
              <div role="status">{loadingProjects}</div>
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
            <span style={{ color: "#8d949e", fontSize: 11.5 }}>
              New since you last opened that mode
            </span>
          }
          accessPanel={
            status === "ready" ? (
              <>
                {modes.includes("pending") && (
                  <div role="status">Loading project opening modes…</div>
                )}
                {modes.includes("unavailable") && (
                  <div role="alert">
                    Some project opening modes couldn’t be loaded.{" "}
                    <button
                      type="button"
                      data-home-mode-retry="1"
                      onClick={() => void onRefresh()}
                    >
                      Try again
                    </button>
                  </div>
                )}
                {otherRows.length > 0 && (
                  <section
                    aria-label="Other projects"
                    style={{ display: "grid", gap: 8 }}
                  >
                    <div style={{ display: "grid", gap: 3 }}>
                      <h2
                        style={css(
                          "margin:0;font:700 14px/1.3 Inter,sans-serif;color:#f2efe8",
                        )}
                      >
                        Other projects
                      </h2>
                      <span
                        style={css(
                          "font:400 12px/1.45 Inter,sans-serif;color:#9aa1ab",
                        )}
                      >
                        You’re not a member of these. You can open and change
                        them as VERA’s administrator.
                      </span>
                    </div>
                    {/* Same look as the lifted "Your projects" rows above. */}
                    <div
                      role="table"
                      aria-label="Other projects"
                      style={css(
                        "display:grid;border:1px solid #262b33;border-radius:8px;--home-activity-min:0px",
                      )}
                    >
                      <div role="row" style={css(homeValues.headRowStyle)}>
                        <span role="columnheader">Project</span>
                        <span role="columnheader">Your role</span>
                        <span role="columnheader">Research · last update</span>
                        <span role="columnheader">Authoring · last update</span>
                        <span role="columnheader">Members · writers first</span>
                        <span role="columnheader" aria-label="Actions" />
                      </div>
                      {otherRows.map((row) => (
                        <div
                          role="row"
                          key={row.id}
                          data-prow={row.id}
                          style={css(row.rowStyle)}
                          className="lift-vera-home-0 lift-vera-home-1"
                        >
                          <a
                            href={row.href}
                            data-popen={row.id}
                            aria-label={row.aria}
                            onClick={row.open}
                            style={css(
                              "position:absolute;inset:0;z-index:1;outline-offset:-2px",
                            )}
                          />
                          <div
                            role="cell"
                            style={{ display: "grid", gap: 3, minWidth: 0 }}
                          >
                            <span
                              title={row.name}
                              style={css(
                                "font:600 13.5px/1.3 Inter,sans-serif;color:#f2efe8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis",
                              )}
                            >
                              {row.name}
                            </span>
                            {row.released ? (
                              <span
                                style={css(
                                  "display:inline-flex;align-items:center;gap:6px;font:600 12px/1.35 Inter,sans-serif;color:#9ed6b4;white-space:nowrap",
                                )}
                              >
                                <span aria-hidden="true">✓</span>
                                {row.releaseLabel}
                              </span>
                            ) : null}
                            <span
                              title={row.desc}
                              style={css(
                                "font:400 11.5px/1.3 Inter,sans-serif;color:#8d949e;white-space:nowrap;overflow:hidden;text-overflow:ellipsis",
                              )}
                            >
                              <span
                                style={css("font-weight:600;color:#c3c8d0")}
                              >
                                {row.opensLabel}
                              </span>
                              {" · "}
                              {row.desc}
                            </span>
                          </div>
                          <span
                            role="cell"
                            style={css(
                              "font:400 12px/1.3 Inter,sans-serif;color:#9aa1ab",
                            )}
                          >
                            {row.role}
                          </span>
                          {[
                            row.rLine,
                            row.aNA ? "Not available yet" : row.aLine,
                          ].map((line, i) => (
                            <span
                              key={i}
                              role="cell"
                              style={css(
                                "min-width:0;padding-left:14px;font:400 12px/1.3 Inter,sans-serif;color:#8d949e",
                              )}
                            >
                              {line}
                            </span>
                          ))}
                          <div
                            role="cell"
                            style={css(row.memCellStyle)}
                            onMouseEnter={row.memIn}
                            onMouseLeave={row.memOut}
                          >
                            <button
                              type="button"
                              aria-label={row.memAria}
                              aria-describedby={row.tipId}
                              onFocus={row.memIn}
                              onBlur={row.memOut}
                              onClick={row.memClick}
                              onKeyDown={row.memKey}
                              style={css(
                                "min-width:0;display:flex;align-items:center;gap:3px;padding:2px;border:none;border-radius:4px;background:transparent;cursor:default",
                              )}
                            >
                              {row.writers.map((writer, i) => (
                                <span
                                  key={i}
                                  aria-hidden="true"
                                  style={css(
                                    "flex:0 0 auto;width:22px;height:22px;border-radius:999px;display:inline-grid;place-items:center;background:#3a4b63;color:#e8eef7;font:700 9px/1 Inter,sans-serif",
                                  )}
                                >
                                  {writer.i}
                                </span>
                              ))}
                              {row.hasReaders ? (
                                <span
                                  aria-hidden="true"
                                  title={row.readers}
                                  style={css(
                                    "flex:0 1 auto;min-width:0;margin-left:6px;padding-left:8px;border-left:1px solid #2f353e;overflow:hidden;text-overflow:ellipsis;font:500 11.5px/1.2 Inter,sans-serif;color:#8d949e;white-space:nowrap",
                                  )}
                                >
                                  {row.readers}
                                </span>
                              ) : null}
                            </button>
                            {row.tipOn ? (
                              <div
                                role="tooltip"
                                id={row.tipId}
                                style={css(
                                  "position:absolute;top:100%;right:0;z-index:95;width:max-content;max-width:320px;display:grid;gap:8px;padding:10px 12px;border:1px solid #2a2f38;border-radius:8px;background:#171a20;color:#f2efe8;white-space:normal;box-shadow:0 18px 44px rgb(0 0 0 / 55%);font:400 12px/1.45 Inter,sans-serif",
                                )}
                              >
                                {row.tipGroups.map((group, i) => (
                                  <div key={i}>
                                    <strong>{group.k}</strong>
                                    <div>{group.names}</div>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                          <div
                            role="cell"
                            className="release-row-cell"
                            style={{
                              position: "relative",
                              display: "flex",
                              justifyContent: "flex-end",
                            }}
                          >
                            {row.menu}
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
                <ArchivedProjects
                  request={request}
                  onRestored={onRefresh}
                  revision={archivedRevision}
                  menuId={menuId}
                  onMenuToggle={(id, next) => {
                    setTooltip(null);
                    setMenuId((current) =>
                      next ? id : current === id ? null : current,
                    );
                  }}
                  onMenuAction={(project, action, trigger) =>
                    void handleReleaseAction(project, action, trigger)
                  }
                />
                <CollaborationAccessPanel
                  request={request}
                  onProjectsChanged={onRefresh}
                />
              </>
            ) : status === "loading" ? (
              <div role="status">{loadingProjects}</div>
            ) : null
          }
        />
      )}
      {closure && rowDialogs && status === "ready" && (
        <rowDialogs.ProjectClosureDialog
          key={closure.project.id + closure.kind}
          kind={closure.kind}
          projectId={closure.project.id}
          projectName={closure.project.name}
          hasVideo={Boolean(closure.project.release?.video)}
          ask={(path, init) =>
            request(`/api/projects/${closure.project.id}${path}`, init)
          }
          onCancel={closeClosure}
          onDone={(left, version) => void closureDone(left, version)}
        />
      )}
      {releaseDialog && rowDialogs && status === "ready" && (
        <rowDialogs.ProjectReleaseDialog
          project={releaseDialog}
          request={request}
          onClose={closeRelease}
          onSave={async (videoId) => {
            const command = releaseDialog.release ? "change-video" : "mark";
            const existing = pendingCommand.current;
            if (
              existing &&
              "videoId" in existing &&
              existing.videoId !== videoId
            )
              throw new RowProblem(
                "VERA is still unsure about your last choice. Choose it again and save, or cancel and check the list.",
              );
            const next = existing ?? {
              command,
              expectedRevision: releaseDialog.releaseRevision!,
              idempotencyKey: crypto.randomUUID(),
              videoId,
            };
            pendingCommand.current = next;
            try {
              await perform(releaseDialog, next);
              pendingCommand.current = null;
            } catch (error) {
              // A definitive refusal permits correcting the selection; unknown
              // delivery must reuse the original key and body.
              if (
                error instanceof Error &&
                "status" in error &&
                typeof error.status === "number" &&
                [400, 403, 404, 409, 503].includes(error.status)
              )
                pendingCommand.current = null;
              throw error;
            }
          }}
        />
      )}
      {toast && status === "ready" && (
        <div
          ref={toastRoot}
          className="release-toast"
          role="status"
          style={css(
            "position:fixed;left:16px;bottom:16px;z-index:120;box-sizing:border-box;display:flex;align-items:center;gap:12px;max-width:min(430px,calc(100vw - 32px));padding:9px 12px;border:1px solid #3a4048;border-radius:8px;background:#171a20;color:#f2efe8;font:500 12.5px/1.4 Inter,sans-serif;box-shadow:0 18px 44px rgb(0 0 0 / 55%)",
          )}
        >
          {!toast.failed && (
            <span aria-hidden="true" style={css("color:#6fbf8a")}>
              ✓
            </span>
          )}
          <span style={css("min-width:0;overflow-wrap:anywhere")}>
            {toast.text}
          </span>
          {toast.action && (
            <button
              type="button"
              className="archived-button"
              style={css(
                "flex:0 0 auto;height:26px;padding:0 9px;color:#f4e1b9",
              )}
              onClick={() => {
                const action = toast.action!;
                if (
                  closureBusy.current ||
                  closure ||
                  releaseBusy.current ||
                  releaseDialog
                )
                  return;
                setToast(null);
                clearTimeout(toastTimer.current);
                if ("archiveVersion" in action) {
                  void undoArchive(action);
                  return;
                }
                void perform(action.project, action.command, true).catch((e) =>
                  // The same command again: it can never happen twice.
                  warn(
                    releaseProblem(e),
                    releaseRetryable(e)
                      ? { ...action, label: "Try again" }
                      : undefined,
                  ),
                );
              }}
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
      {open && canStartProjects && status === "ready" && (
        <ProjectDraftContext.Provider value={drafts}>
          <NewProjectDialog
            onCreate={onCreate}
            ownProjectNames={ownProjectNames}
            onClose={close}
          />
        </ProjectDraftContext.Provider>
      )}
    </div>
  );
}
