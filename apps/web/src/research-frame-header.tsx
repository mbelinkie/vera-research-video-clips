import type { EnrollmentMenu } from "./project-enrollment-review.tsx";
import type { AccountReadingSource } from "./account-reading-panel.tsx";
import type { DiscordSettingsSource } from "./discord-settings.tsx";
import "./discord-settings.css";
import {
  PlannedDowntimeDialog,
  useDowntimeMenuSubtitle,
  type PlannedDowntimeSource,
} from "./planned-downtime.tsx";
import { moveMenuFocus } from "./dialog-focus.ts";
/**
 * The VERA header in Research (RS-DF-10, #253): row 1 (VERA, title, the
 * Research | Authoring switch, role, sync, presence, gear, View settings,
 * account) and row 2 (Sources | Library), lifted from TL1104 VERA shell r2
 * (vera-header.generated.tsx), with the account menu (dark) in its slot.
 */
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type SyntheticEvent,
  type ReactNode,
} from "react";

import type { ProjectRole } from "@research-video/contracts";

import { LiftedVeraAccountMenu } from "./lifted/vera-account-menu.generated.tsx";
import { LiftedVeraHeader } from "./lifted/vera-header.generated.tsx";
import {
  veraHeaderValues,
  headerControlReason,
  type ResearchTabKey,
  type VeraHeaderUi,
} from "./lifted/vera-header-values.ts";
import { ProjectSettings, SETTINGS_DRAFT } from "./project-settings-entry.tsx";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";
import {
  HeaderProjectAction,
  NEW_PROJECT_DRAFT,
  NEW_PROJECT_OPTION,
  PROJECT_ACCESS_OPTION,
  REFRESH_PROJECTS_OPTION,
  type ProjectActions,
} from "./research-project-actions.tsx";
import { HelpButton } from "./help/help-button.tsx";
import { useHelpScreen } from "./help/help-state.ts";
import { useMedia } from "./help/work-width.ts";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";

const DiscordSettings = lazy(() =>
  import("./discord-settings.tsx").then(({ DiscordSettings }) => ({
    default: DiscordSettings,
  })),
);

/** Header controls that may be unavailable. */
const HEADER_CONTROLS =
  '[data-vs-btn], [data-mode="authoring"], [data-vera-home], [data-gear], [data-newp-btn]';
/**
 * The project switcher sits over the title, but the locked header's markup has
 * no room for it beside the title, so it comes last on the page. These are the
 * controls either side of it on screen; Tab goes through it between them (#820).
 */
const BEFORE_SWITCHER = "[data-vera-home]";
const AFTER_SWITCHER = '[data-mode="research"]';
/** Each popover's button, where focus returns when it closes. */
const POPOVER_BUTTON = {
  acct: "[data-acct-btn]",
  settings: "[data-gear]",
  vs: "[data-vs-btn]",
};

/** The account menu's keys: arrows wrap; Home and End go to the ends. */
function moveInMenu(event: ReactKeyboardEvent<HTMLElement>) {
  moveMenuFocus(event.currentTarget, event);
}

export type ResearchFrameHeaderProps = Readonly<{
  projectName: string;
  role: ProjectRole;
  veraAdministrator?: boolean;
  account: { name: string; handle?: string | undefined };
  tab: ResearchTabKey | undefined;
  counts: Partial<Record<ResearchTabKey, number>>;
  sync: "synced" | "failed";
  signOutBusy?: boolean;
  discordSettings?: DiscordSettingsSource | undefined;
  accountReading?: AccountReadingSource | undefined;
  plannedDowntime?: PlannedDowntimeSource | undefined;
  newPeople?: EnrollmentMenu | undefined;
  /** The server says Authoring is closed to this person for now (#306). */
  authoringGated?: boolean | undefined;
  /** Names the person's next project can't have; the server decides. */
  ownProjectNames?: readonly string[] | undefined;
  /** Native-only interim account and local setup controls, reached from Account. */
  nativeAccount?: { content: ReactNode; unreadCount: number };
  /** The YouTube comments switch, shown inside Your settings (#981). */
  personalSettings?: ReactNode;
  projectSwitcher?: {
    currentId: string;
    projects: readonly { id: string; name: string }[];
    onChange(id: string): void;
    actions?: ProjectActions;
  };
  onGoHome?(): void;
  authoringHref?: string | undefined;
  onTab(tab: ResearchTabKey): void;
  onSyncRetry(): void;
  onSignOut(): void;
  /**
   * The header outside a project ("Projects" and New project, no row 2), as
   * the design shows it to someone who is not a member of the project.
   */
  home?:
    | {
        onNew(): void;
        canStartProjects?: boolean;
        newProjectUnavailableReason?: string | undefined;
      }
    | undefined;
  hideHelp?: boolean;
  /**
   * Project settings for the gear. Without it the gear is not wired yet. The
   * server lets all project members read a scoped roster.
   */
  settings?: ProjectSettingsSource | undefined;
  keywordSettingsIntent?: object | undefined;
  viewSettings?: { size: number; onSize(size: number): void } | undefined;
}>;

export function ResearchFrameHeader(props: ResearchFrameHeaderProps) {
  // The header keeps the whole window while Help is open beside the work.
  const compact = useMedia("(max-width: 1024px)", false);
  const root = useRef<HTMLDivElement>(null);
  const nativeAccountDialog = useRef<HTMLDialogElement>(null);
  const [nativeAccountOpen, setNativeAccountOpen] = useState(false);
  const projectControl = useRef<HTMLDivElement>(null);
  const hasProjectSwitcher = Boolean(props.projectSwitcher && !props.home);
  // The approved switcher uses the existing title as its visible label. Keep
  // the locked lifted heading and its truncation unchanged; position the
  // native select over it rather than changing the generated markup.
  useLayoutEffect(() => {
    const frame = root.current;
    const control = projectControl.current;
    const heading = frame?.querySelector<HTMLElement>("[data-toptitle]");
    if (!frame || !control || !heading) return;
    const place = () => {
      const bounds = heading.getBoundingClientRect();
      const origin = frame.getBoundingClientRect();
      // Boxes are measured after CSS zoom, but a style length is zoomed again.
      const zoom = frame.currentCSSZoom || 1;
      Object.assign(control.style, {
        left: `${(bounds.left - origin.left) / zoom}px`,
        top: `${(bounds.top - origin.top) / zoom}px`,
        width: `${bounds.width / zoom}px`,
        height: `${bounds.height / zoom}px`,
        visibility: "visible",
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(frame);
    observer.observe(heading);
    if (heading.parentElement) observer.observe(heading.parentElement);
    return () => observer.disconnect();
  }, [hasProjectSwitcher, compact, props.projectName]);
  const downtimeSubtitle = useDowntimeMenuSubtitle(
    props.plannedDowntime?.projection,
  );
  const downtimeSource =
    props.plannedDowntime?.projection.canManage === true
      ? props.plannedDowntime
      : undefined;
  const [downtimeScope, setDowntimeScope] = useState<string>();
  useLayoutEffect(() => {
    if (downtimeScope !== downtimeSource?.scopeKey) setDowntimeScope(undefined);
  }, [downtimeScope, downtimeSource?.scopeKey]);
  const [accountSettingsScope, setAccountSettingsScope] = useState<string>();
  const accountSettingsKey =
    props.accountReading?.scopeKey ?? props.discordSettings?.scopeKey;
  useLayoutEffect(() => {
    if (accountSettingsScope !== accountSettingsKey)
      setAccountSettingsScope(undefined);
  }, [accountSettingsScope, accountSettingsKey]);
  const [ui, setUiState] = useState<VeraHeaderUi>({
    open: null,
    naTip: false,
    gearTip: false,
  });
  const [keywordsEntry, setKeywordsEntry] = useState<object>();
  const usedKeywordIntent = useRef<object | undefined>(undefined);
  const keywordReturnFocus = useRef<HTMLElement | undefined>(undefined);
  const settingsScope = JSON.stringify([
    props.settings?.projectId,
    props.settings?.selfUserId,
    props.role,
    props.settings?.auth.authorization,
    props.settings?.auth.csrfToken,
    props.settings?.archived,
  ]);
  const previousSettingsScope = useRef(settingsScope);
  useLayoutEffect(() => {
    if (previousSettingsScope.current !== settingsScope) {
      previousSettingsScope.current = settingsScope;
      // Only the way in goes stale. An open panel stays, as it does when a
      // Producer hands the project on or loses the role.
      setKeywordsEntry(undefined);
      keywordReturnFocus.current = undefined;
    }
    const intent = props.keywordSettingsIntent;
    if (!intent || usedKeywordIntent.current === intent) return;
    usedKeywordIntent.current = intent;
    if (
      !props.settings ||
      props.settings.archived ||
      !["owner", "administrator"].includes(props.role) ||
      !(props.settings.isCurrent?.() ?? true)
    )
      return;
    if (document.activeElement && "focus" in document.activeElement)
      keywordReturnFocus.current = document.activeElement as HTMLElement;
    setKeywordsEntry(intent);
    setUiState((current) => ({ ...current, open: "settings" }));
  }, [props.keywordSettingsIntent, settingsScope, props.role, props.settings]);

  const [projectAction, setProjectAction] = useState<{
    scopeKey: string;
    kind: "new" | "access";
  }>();
  const actions = props.projectSwitcher?.actions;
  const currentProjectAction =
    actions &&
    projectAction?.scopeKey === actions.scopeKey &&
    (projectAction.kind !== "new" || actions.canStartProjects !== false)
      ? projectAction.kind
      : undefined;
  const closeProjectAction = () => {
    setProjectAction(undefined);
    requestAnimationFrame(() =>
      projectControl.current?.querySelector("select")?.focus(),
    );
  };
  useEffect(() => {
    setProjectAction(undefined);
  }, [actions?.scopeKey]);
  // Something typed in one of these windows before the sign-in ended opens it
  // again, once the same person's access to the project is confirmed.
  const drafts = useContext(ProjectDraftContext);
  useEffect(() => {
    if (drafts?.peek(SETTINGS_DRAFT))
      setUiState((current) => ({ ...current, open: "settings" }));
    else if (
      actions &&
      actions.canStartProjects !== false &&
      drafts?.peek(NEW_PROJECT_DRAFT)
    )
      setProjectAction({ scopeKey: actions.scopeKey, kind: "new" });
  }, [drafts, actions?.scopeKey]);
  const [tip, setTip] = useState<{
    left: number;
    right: number;
    top: number;
    reason: string;
    authoring: boolean;
    newProject: boolean;
  }>();
  useHelpScreen(
    props.hideHelp
      ? undefined
      : props.home
        ? "projects"
        : props.tab === "library"
          ? "library"
          : props.tab && "sources",
    0,
  );
  useHelpScreen(nativeAccountOpen ? "your-settings" : undefined, 3, {
    ref: nativeAccountDialog,
    after: ".section-heading > h2",
    containPanel: true,
  });
  const setUi = (next: Partial<VeraHeaderUi>) => {
    if (next.open !== undefined) {
      setKeywordsEntry(undefined);
      keywordReturnFocus.current = undefined;
    }
    setUiState((current) => ({ ...current, ...next }));
  };

  const openAccountSettings = () => {
    setUi({ open: null });
    setAccountSettingsScope(accountSettingsKey);
  };
  const openDowntime = () => {
    if (!downtimeSource) return;
    setUi({ open: null });
    setDowntimeScope(downtimeSource.scopeKey);
  };

  // An open popover closes on Escape (focus returns to its button) and on a
  // press outside it.
  const open = ui.open;
  useEffect(() => {
    if (open === null) return;
    const outside = (event: PointerEvent) => {
      const wrap = root.current?.querySelector(`[data-popwrap="${open}"]`);
      // Help is read beside an open Project settings, so using it is not a
      // press outside.
      if ((event.target as Element).closest?.("[data-help-panel], .help-slot"))
        return;
      if (wrap && !wrap.contains(event.target as Node)) {
        setKeywordsEntry(undefined);
        keywordReturnFocus.current = undefined;
        setUiState((current) => ({ ...current, open: null }));
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setUiState((current) => ({ ...current, open: null }));
      root.current?.querySelector<HTMLElement>(POPOVER_BUTTON[open])?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const openNativeAccount = () => {
    setUiState((current) => ({ ...current, open: null }));
    nativeAccountDialog.current?.showModal();
    setNativeAccountOpen(true);
  };

  const closeSettings = () => {
    setUiState((current) => ({ ...current, open: null }));
    setKeywordsEntry(undefined);
    const trigger = keywordReturnFocus.current;
    keywordReturnFocus.current = undefined;
    if (trigger?.isConnected) trigger.focus();
    else root.current?.querySelector<HTMLElement>("[data-gear]")?.focus();
  };

  // The account menu also closes when Tab leaves it, as the Library's does.
  // Focus stays where the person put it (#791).
  useEffect(() => {
    if (open !== "acct") return;
    const left = (event: FocusEvent) => {
      const wrap = root.current?.querySelector('[data-popwrap="acct"]');
      if (wrap && !wrap.contains(event.target as Node)) {
        setKeywordsEntry(undefined);
        keywordReturnFocus.current = undefined;
        setUiState((current) => ({ ...current, open: null }));
      }
    };
    document.addEventListener("focusin", left);
    return () => document.removeEventListener("focusin", left);
  }, [open]);

  // Opening the account menu focuses its first item, as the design's toggle
  // does.
  useEffect(() => {
    if (ui.open === "vs") {
      root.current?.querySelector<HTMLElement>("[data-textsize]")?.focus();
      return;
    }
    if (ui.open !== "acct") return;
    root.current
      ?.querySelector<HTMLElement>('[data-pop="acct"] [role="menuitem"]')
      ?.focus();
  }, [ui.open]);

  // Try again goes away when a read succeeds. A keyboard that was on it moves
  // to the control before it, not to the top of the page (#819).
  const onSyncRetry = useRef(false);
  useLayoutEffect(() => {
    if (props.sync === "synced" && onSyncRetry.current) {
      onSyncRetry.current = false;
      root.current
        ?.querySelector<HTMLElement>('[data-mode="research"]')
        ?.focus();
    }
  }, [props.sync]);

  const authoringDisabled = !props.authoringHref || props.authoringGated;
  const reasonFor = (control: Element) => {
    if (control.matches("[data-newp-btn]"))
      return props.home?.newProjectUnavailableReason;
    return control.matches('[data-mode="authoring"]')
      ? headerControlReason(
          "authoring",
          Boolean(props.authoringHref && !props.home),
          props.authoringGated,
        )
      : control.matches("[data-vs-btn]")
        ? headerControlReason("view", !!props.viewSettings)
        : control.matches("[data-gear]")
          ? headerControlReason("gear", !!props.settings)
          : headerControlReason("home", !!props.onGoHome || !!props.home);
  };
  useLayoutEffect(() => {
    for (const control of root.current?.querySelectorAll(HEADER_CONTROLS) ??
      []) {
      const reason = reasonFor(control);
      if (reason) {
        control.setAttribute("aria-disabled", "true");
        if (!control.matches('[data-mode="authoring"]'))
          control.setAttribute("aria-description", reason);
      } else {
        control.removeAttribute("aria-disabled");
        control.removeAttribute("aria-description");
      }
    }
  });
  // Keep the generated control styles and use one truthful tooltip.
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.(HEADER_CONTROLS);
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const reason = reasonFor(control);
    if (!reason) return setTip(undefined);
    const box = control.getBoundingClientRect();
    const authoring = control.matches('[data-mode="authoring"]');
    setTip({
      left: box.left - frame.left,
      right: frame.right - box.right,
      top: box.bottom - frame.top + (authoring ? 8 : 6),
      reason,
      authoring,
      newProject: control.matches("[data-newp-btn]"),
    });
  };

  const tabThroughSwitcher = (event: ReactKeyboardEvent<HTMLElement>) => {
    const select = projectControl.current?.querySelector("select");
    if (
      event.key !== "Tab" ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.defaultPrevented ||
      !select
    )
      return;
    const from = event.target as Element;
    const to =
      from === select
        ? root.current?.querySelector<HTMLElement>(
            event.shiftKey ? BEFORE_SWITCHER : AFTER_SWITCHER,
          )
        : from.matches(event.shiftKey ? AFTER_SWITCHER : BEFORE_SWITCHER)
          ? select
          : undefined;
    if (!to) return;
    event.preventDefault();
    to.focus();
  };

  const values = veraHeaderValues({
    ...props,
    wide: !compact,
    ui,
    onUi: setUi,
    settings: Boolean(props.settings),
    viewSettings: Boolean(props.viewSettings),
  });
  return (
    <div
      ref={root}
      className={
        props.newPeople?.count
          ? "research-frame-header research-frame-header--new-people"
          : "research-frame-header"
      }
      onClickCapture={(event) => {
        const control = (event.target as Element).closest(HEADER_CONTROLS);
        if (control && reasonFor(control)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onKeyDown={tabThroughSwitcher}
      onFocus={(event) => {
        onSyncRetry.current = event.target.matches("[data-sync-retry]");
        pointTo(event);
      }}
      onBlur={(event) => {
        // A button removed while it has focus sends no blur to React.
        if (event.target.matches("[data-sync-retry]"))
          onSyncRetry.current = false;
        setTip(undefined);
      }}
    >
      <LiftedVeraHeader
        {...values}
        acctAria={
          props.newPeople?.count
            ? values.acctAria +
              ", " +
              props.newPeople.count +
              " waiting for your approval"
            : values.acctAria
        }
        // Without a mounted settings context, show the refusal instead.
        gearTip={props.settings ? values.gearTip : false}
        settingsPanel={
          props.settings && ui.open === "settings" ? (
            <ProjectSettings
              key={JSON.stringify([
                props.settings.projectId,
                props.settings.selfUserId,
                props.role,
                props.settings.discordContact,
                props.settings.auth.authorization,
                props.settings.auth.csrfToken,
              ])}
              {...props.settings}
              initialKeywords={!!keywordsEntry}
              onOpenKeywordSources={
                props.settings.onOpenKeywordSources
                  ? (keyword) => {
                      props.settings?.onOpenKeywordSources?.(keyword);
                      closeSettings();
                    }
                  : undefined
              }
              onClose={closeSettings}
            />
          ) : null
        }
        viewSettingsPanel={
          ui.open === "vs" && props.viewSettings ? (
            <div
              id="tl-view"
              role="dialog"
              aria-label="View settings"
              data-pop="vs"
              className="research-view-settings"
            >
              <span>Only changes your view. Others don’t see it.</span>
              <label>
                <strong>
                  Text size <output>{props.viewSettings.size}%</output>
                </strong>
                <input
                  type="range"
                  data-textsize="1"
                  min={80}
                  max={150}
                  step={5}
                  value={props.viewSettings.size}
                  aria-label="Text size, percent of default"
                  onChange={(event) =>
                    props.viewSettings?.onSize(
                      Number(event.currentTarget.value),
                    )
                  }
                  onDoubleClick={() => props.viewSettings?.onSize(100)}
                  onKeyDown={(event) => {
                    if (event.key === "Tab") {
                      event.preventDefault();
                    }
                  }}
                />
                <span>Sources, Library and capture. Double-click resets.</span>
              </label>
            </div>
          ) : null
        }
        accountMenu={
          ui.open === "acct" ? (
            props.nativeAccount || props.discordSettings || props.newPeople ? (
              <div
                role="menu"
                aria-label="Account"
                data-pop="acct"
                className="native-frame-account-menu"
                onKeyDown={moveInMenu}
              >
                {(props.discordSettings || props.newPeople) && (
                  <div className="discord-menu-identity">
                    <strong>{values.who}</strong>
                    <span>
                      Signed in to VERA as{" "}
                      {props.account.handle
                        ? `@${props.account.handle}`
                        : props.account.name}
                    </span>
                  </div>
                )}
                {props.newPeople && (
                  <button
                    type="button"
                    role="menuitem"
                    data-acct-new-people="1"
                    onClick={() => {
                      setUi({ open: null });
                      props.newPeople?.onReview();
                    }}
                  >
                    <strong>New people</strong>
                    {props.newPeople.count > 0 && (
                      <span>
                        {props.newPeople.count} waiting for your approval
                      </span>
                    )}
                  </button>
                )}
                {accountSettingsKey && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={openAccountSettings}
                  >
                    Your settings
                  </button>
                )}
                {props.nativeAccount && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={openNativeAccount}
                  >
                    Account and local setup
                    {props.nativeAccount.unreadCount
                      ? ` · ${props.nativeAccount.unreadCount} unread`
                      : ""}
                  </button>
                )}
                {downtimeSubtitle !== undefined && (
                  <button
                    type="button"
                    role="menuitem"
                    data-acct-downtime="1"
                    onClick={openDowntime}
                  >
                    <strong>Planned downtime notice…</strong>
                    <span>{downtimeSubtitle}</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={props.signOutBusy}
                  data-acct-signout="1"
                  onClick={() => {
                    setUi({ open: null });
                    props.onSignOut();
                  }}
                >
                  Sign out
                </button>
              </div>
            ) : (
              <LiftedVeraAccountMenu
                who={values.who}
                email={
                  props.account.handle
                    ? `@${props.account.handle}`
                    : props.account.name
                }
                isAdmin={downtimeSubtitle !== undefined}
                dtMenuSub={downtimeSubtitle ?? ""}
                openDowntime={openDowntime}
                hasSettings={accountSettingsKey !== undefined}
                openYs={openAccountSettings}
                acctKey={moveInMenu}
                signOut={() => {
                  if (props.signOutBusy) return;
                  setUi({ open: null });
                  props.onSignOut();
                }}
              />
            )
          ) : null
        }
      />
      {!props.hideHelp && <HelpButton header={root} />}
      {downtimeSource && downtimeScope === downtimeSource.scopeKey && (
        <PlannedDowntimeDialog
          key={downtimeScope}
          projection={downtimeSource.projection}
          save={downtimeSource.save}
          onClose={() => {
            setDowntimeScope(undefined);
            root.current
              ?.querySelector<HTMLElement>(POPOVER_BUTTON.acct)
              ?.focus();
          }}
        />
      )}
      {accountSettingsKey && accountSettingsScope === accountSettingsKey && (
        <Suspense fallback={null}>
          <DiscordSettings
            key={accountSettingsScope}
            source={props.discordSettings}
            reading={props.accountReading}
            personalSettings={props.personalSettings}
            name={props.account.name}
            hideHelp={props.hideHelp === true}
            onClose={() => {
              setAccountSettingsScope(undefined);
              requestAnimationFrame(() =>
                root.current
                  ?.querySelector<HTMLElement>("[data-acct-btn]")
                  ?.focus(),
              );
            }}
          />
        </Suspense>
      )}
      {props.nativeAccount && (
        <dialog
          ref={nativeAccountDialog}
          aria-label="Account and local setup"
          className="research-project-access-dialog native-frame-account-dialog"
          onClose={() => {
            setNativeAccountOpen(false);
            root.current
              ?.querySelector<HTMLElement>("[data-acct-btn]")
              ?.focus();
          }}
        >
          <div className="section-heading">
            <h2>Account and local setup</h2>
            <button
              type="button"
              onClick={() => nativeAccountDialog.current?.close()}
            >
              Close
            </button>
          </div>
          {props.nativeAccount.content}
        </dialog>
      )}
      {hasProjectSwitcher && props.projectSwitcher && (
        <div ref={projectControl} className="research-project-switcher">
          <select
            aria-label="Target project"
            // Reached between VERA home and Research: see tabThroughSwitcher.
            tabIndex={-1}
            value={props.projectSwitcher.currentId}
            onFocus={() => setUi({ open: null })}
            onChange={(event) => {
              const id = event.currentTarget.value;
              const switcher = props.projectSwitcher;
              if (switcher?.actions) {
                if (id === NEW_PROJECT_OPTION || id === PROJECT_ACCESS_OPTION) {
                  if (
                    id === NEW_PROJECT_OPTION &&
                    switcher.actions.canStartProjects === false
                  )
                    return;
                  setUi({ open: null });
                  setProjectAction({
                    scopeKey: switcher.actions.scopeKey,
                    kind: id === NEW_PROJECT_OPTION ? "new" : "access",
                  });
                  return;
                }
                if (id === REFRESH_PROJECTS_OPTION) {
                  setUi({ open: null });
                  void switcher.actions.onRefresh();
                  return;
                }
              }
              if (
                switcher &&
                id !== switcher.currentId &&
                switcher.projects.some((project) => project.id === id)
              ) {
                setUi({ open: null });
                switcher.onChange(id);
              }
            }}
          >
            {props.projectSwitcher.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
            {actions && (
              <optgroup label="Project actions">
                {actions.canStartProjects !== false && (
                  <option value={NEW_PROJECT_OPTION}>New project…</option>
                )}
                <option value={PROJECT_ACCESS_OPTION}>Project access…</option>
                <option value={REFRESH_PROJECTS_OPTION}>
                  Refresh projects
                </option>
              </optgroup>
            )}
          </select>
        </div>
      )}
      {currentProjectAction && actions && (
        <HeaderProjectAction
          key={actions.scopeKey + ":" + currentProjectAction}
          action={currentProjectAction}
          actions={actions}
          ownProjectNames={props.ownProjectNames ?? []}
          onClose={closeProjectAction}
        />
      )}
      {!tip?.authoring && !props.home && authoringDisabled && (
        <span id="na-tip" className="visually-hidden">
          {headerControlReason("authoring", false, props.authoringGated)}
        </span>
      )}
      {tip &&
        (!tip.authoring || authoringDisabled) &&
        (!tip.newProject || props.home?.newProjectUnavailableReason) && (
          <span
            role="tooltip"
            id={tip.authoring ? "na-tip" : undefined}
            className="not-available-tip"
            // The Authoring tooltip retains the generated design's dimensions and alignment.
            style={
              tip.authoring
                ? {
                    right: tip.right,
                    top: tip.top,
                    zIndex: 100,
                    width: "max-content",
                    maxWidth: 260,
                    padding: "8px 10px",
                    border: "1px solid #4a5260",
                    borderRadius: 6,
                    background: "#0f1116",
                    color: "#f2efe8",
                    font: "500 12.5px/1.45 Inter,sans-serif",
                    whiteSpace: "normal",
                    boxShadow: "0 10px 28px rgb(0 0 0 / 45%)",
                  }
                : {
                    ...(tip.newProject
                      ? { right: tip.right }
                      : { left: tip.left }),
                    top: tip.top,
                    zIndex: 100,
                  }
            }
          >
            {tip.reason}
          </span>
        )}
    </div>
  );
}
