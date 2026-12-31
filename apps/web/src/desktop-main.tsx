import type { LibraryAddress } from "./project-address.ts";
import { useYouTubeComments } from "./youtube-comment-card.tsx";
import type { SourceOpenTarget } from "./source-route.ts";
import { useSourceBatchHandoff } from "./source-batch-handoff.ts";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactDOM from "react-dom/client";
import { z } from "zod";

import {
  ApiErrorSchema,
  ProjectSummarySchema,
  UserSchema,
  type DesktopAuthStatus,
  type DesktopNotificationNavigationTarget,
  type ProjectSummary,
  type User,
} from "@research-video/contracts";

import "./styles.css";
import {
  apiFetch,
  desktopBridge,
  DESKTOP_CONNECTED_SENTINEL,
} from "./api-client.ts";
import { useAudioTranscriptController } from "./audio-transcript-controller.ts";
import { help } from "./help/help-state.ts";
import { VeraAdministratorContext } from "./video-rail-records.ts";
import { ResearchProject } from "./research-project.tsx";
import { useProjectCounts, type ProjectSync } from "./project-sync.ts";
import { researchRequest } from "./research-library-data.ts";
import { ResearchFrameHeader } from "./research-frame-header.tsx";
import {
  canSwitchDesktopProject,
  canGoDesktopHome,
  shouldResumeDesktopProject,
} from "./desktop-project-switch.ts";
import { BatchWorkspace } from "./desktop-batch-workspace.tsx";
import { DesktopSetup, type DesktopProfileState } from "./desktop-setup.tsx";
import { NotificationPreferencesPanel } from "./notification-preferences.tsx";
import {
  resolveNotificationNavigation,
  readLocalExportNotification,
} from "./notification-navigation.ts";
import { WorkspaceShell, type ProjectDestination } from "./workspace-shell.tsx";
import {
  AccountLanguageServicesPanel,
  BatchTranscriptionProviderPanel,
  PlatformLanguageServicesPanel,
  createLanguageServiceClient,
  useProjectLanguageServices,
} from "./language-service-panels.tsx";

function App() {
  const [researchTextSize, setResearchTextSize] = useState(100);
  const recentProjectValidation = useRef<string | undefined>(undefined);
  const explicitHomeUser = useRef<string | undefined>(undefined);
  const [recentProjectReadyIdentity, setRecentProjectReadyIdentity] =
    useState<string>();
  const [authorization, setAuthorization] = useState("");
  const languageServicesClient = useMemo(
    () =>
      createLanguageServiceClient((path, options) =>
        apiFetch("cloud", path, options, authorization),
      ),
    [authorization],
  );
  const [desktopAuthStatus, setDesktopAuthStatus] =
    useState<DesktopAuthStatus>();
  const [user, setUser] = useState<
    User & { canStartProjects?: boolean | undefined }
  >();
  const [profileState, setProfileState] = useState<DesktopProfileState>("idle");
  const [preferredLanguageDraft, setPreferredLanguageDraft] = useState("en");
  const [preferenceMessage, setPreferenceMessage] = useState(
    "Connect a session to load your account preference.",
  );
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [projectsRefresh, setProjectsRefresh] = useState(0);
  const [projectId, setProjectId] = useState("");
  const [libraryAddressIntent, setLibraryAddressIntent] = useState<{
    address: LibraryAddress;
    account: object;
    role: ProjectSummary["currentUserRole"];
  }>();
  const clearLibraryAddress = useCallback(
    () => setLibraryAddressIntent(undefined),
    [],
  );
  const [destination, setDestinationState] =
    useState<ProjectDestination>("videos");
  const setDestination = useCallback(
    (next: ProjectDestination) => {
      clearLibraryAddress();
      setDestinationState(next);
    },
    [clearLibraryAddress],
  );
  const [researchCounts, setResearchCounts] = useState<{
    scope: object;
    counts: { sources: number; library: number };
  }>();
  // Kept across projects and screens: only a read that succeeds clears it.
  const [projectSync, setProjectSync] = useState<ProjectSync>("synced");
  const [readAgain, setReadAgain] = useState(0);
  const [keywordSettings, setKeywordSettings] = useState<{ scope: object }>();
  const [keywordSources, setKeywordSources] = useState<{
    scope: object;
    id: string;
    label: string;
  }>();
  const [researchSource, setResearchSource] = useState<{
    projectId: string;
    sourceId: string;
    scope: object;
    target?: SourceOpenTarget | undefined;
  }>();
  const notificationAccount = useMemo(() => ({}), [authorization, user?.id]);
  const [notificationTarget, setNotificationTarget] = useState<{
    account: object;
    role: ProjectSummary["currentUserRole"];
    target: Exclude<
      DesktopNotificationNavigationTarget,
      { kind: "local_export" }
    >;
  }>();
  const [pendingNotificationTarget, setPendingNotificationTarget] = useState<{
    account: object;
    target: DesktopNotificationNavigationTarget;
  }>();
  const [notificationNotice, setNotificationNotice] = useState<{
    account: object;
    text: string;
  }>();
  const [localNotification, setLocalNotification] = useState<{
    account: object;
    requestId: string;
  }>();
  const localNotificationAbort = useRef<AbortController | undefined>(undefined);
  const notificationNavigationProject = useRef<
    { account: object; projectId: string } | undefined
  >(undefined);
  const currentNotificationAccount = useRef(notificationAccount);
  currentNotificationAccount.current = notificationAccount;
  const activeNotificationTarget =
    notificationTarget?.account === notificationAccount &&
    notificationTarget.target.projectId === projectId &&
    projects.some(
      (project) =>
        project.id === projectId &&
        project.currentUserRole === notificationTarget.role,
    ) &&
    authorization &&
    user
      ? notificationTarget.target
      : undefined;
  function clearNotification() {
    localNotificationAbort.current?.abort();
    localNotificationAbort.current = undefined;
    setNotificationTarget(undefined);
    setPendingNotificationTarget(undefined);
    setNotificationNotice(undefined);
    setLocalNotification(undefined);
  }

  const [unreadActivityCount, setUnreadActivityCount] = useState(0);
  async function refreshDesktopStatus() {
    const bridge = desktopBridge();
    if (!bridge) return;
    const status = await bridge.getStatus();
    setDesktopAuthStatus(status.auth);
    setAuthorization(
      status.auth.state === "signed_in" ? DESKTOP_CONNECTED_SENTINEL : "",
    );
  }

  async function beginDesktopSignIn() {
    const bridge = desktopBridge();
    if (!bridge) return;
    try {
      const status = await bridge.signIn();
      setDesktopAuthStatus(status);
      setAuthorization(
        status.state === "signed_in" ? DESKTOP_CONNECTED_SENTINEL : "",
      );
    } catch {
      setDesktopAuthStatus({
        state: "signed_out",
        issue: "authentication_failed",
      });
      setAuthorization("");
    }
  }

  async function completeDesktopSignOut() {
    const bridge = desktopBridge();
    if (!bridge) return;
    const status = await bridge.signOut();
    setDesktopAuthStatus(status);
    setAuthorization("");
    setProjects([]);
    setProjectsLoaded(false);
    selectProject("");
    recentProjectValidation.current = undefined;
    explicitHomeUser.current = undefined;
    setRecentProjectReadyIdentity(undefined);
  }

  useEffect(() => {
    void refreshDesktopStatus().catch(() => {
      setDesktopAuthStatus({
        state: "unavailable",
        issue: "authentication_failed",
      });
      setAuthorization("");
    });
  }, []);

  useEffect(() => {
    if (
      !desktopBridge() ||
      !["signing_in", "refreshing"].includes(desktopAuthStatus?.state ?? "")
    )
      return;
    const timer = window.setInterval(() => {
      void refreshDesktopStatus().catch(() => undefined);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [desktopAuthStatus?.state]);

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge) return;
    return bridge.onNotificationNavigation((target) => {
      if (currentNotificationAccount.current !== notificationAccount) return;
      clearNotification();
      if (!authorization || !user) {
        setNotificationNotice({
          account: notificationAccount,
          text: "Sign in to open this notification.",
        });
        return;
      }
      setPendingNotificationTarget({ account: notificationAccount, target });
    });
  }, [notificationAccount, authorization, user?.id]);

  useEffect(() => {
    const pending = pendingNotificationTarget;
    if (!pending) return;
    if (pending.account !== notificationAccount || !authorization || !user) {
      setPendingNotificationTarget(undefined);
      return;
    }
    const target = pending.target;
    if (target.kind !== "local_export" && !projectsLoaded) return;
    setPendingNotificationTarget(undefined);
    const resolution = resolveNotificationNavigation(
      target,
      new Set(projects.map((project) => project.id)),
    );
    if (resolution.state === "local_status") {
      setLocalNotification({
        account: notificationAccount,
        requestId: resolution.requestId,
      });
      setNotificationNotice({
        account: notificationAccount,
        text: "Checking the local export notification. No project item was opened.",
      });
      // A local export has no project. Keep the user's current navigation.
      return;
    }
    if (
      resolution.state === "project_unavailable" ||
      target.kind === "local_export"
    ) {
      setNotificationNotice({
        account: notificationAccount,
        text: "This notification belongs to a project that is no longer available to this account.",
      });
      return;
    }
    const project = projects.find(
      (project) => project.id === resolution.projectId,
    );
    if (!project) return;
    selectProject(project.id);
    notificationNavigationProject.current = {
      account: notificationAccount,
      projectId: project.id,
    };
    setResearchSource(undefined);
    setDestination(resolution.destination);
    setNotificationTarget({
      account: notificationAccount,
      role: project.currentUserRole,
      target,
    });
  }, [
    pendingNotificationTarget,
    projects,
    projectsLoaded,
    notificationAccount,
    authorization,
    user?.id,
    projectId,
  ]);
  useEffect(() => {
    if (notificationTarget && !activeNotificationTarget)
      setNotificationTarget(undefined);
  }, [notificationTarget, activeNotificationTarget]);

  useEffect(() => {
    if (
      !localNotification ||
      localNotification.account !== notificationAccount ||
      !authorization ||
      !user
    )
      return;
    const controller = new AbortController();
    localNotificationAbort.current = controller;
    void readLocalExportNotification(
      (path, init, target) =>
        apiFetch(target ?? "local", path, init, authorization),
      localNotification.requestId,
      controller.signal,
    )
      .then((receipt) => {
        if (
          controller.signal.aborted ||
          currentNotificationAccount.current !== notificationAccount
        )
          return;
        setNotificationNotice({
          account: notificationAccount,
          text: `Local export notification: ${receipt.status === "completed" ? "completed" : "action needed"} (recorded ${new Date(receipt.createdAt).toLocaleString()}). No project item was opened.`,
        });
      })
      .catch(() => {
        if (
          controller.signal.aborted ||
          currentNotificationAccount.current !== notificationAccount
        )
          return;
        setNotificationNotice({
          account: notificationAccount,
          text: "The local export notification is no longer available for this account. No project item was opened.",
        });
      });
    return () => {
      controller.abort();
      if (localNotificationAbort.current === controller)
        localNotificationAbort.current = undefined;
    };
  }, [localNotification, notificationAccount, authorization, user?.id]);

  useEffect(() => {
    if (!authorization) {
      setUser(undefined);
      setProfileState("idle");
      setPreferredLanguageDraft("en");
      return;
    }
    setUser(undefined);
    setProfileState("loading");
    const controller = new AbortController();
    void apiFetch(
      "cloud",
      "/api/session/profile",
      { signal: controller.signal },
      authorization,
    )
      .then(async (response) => {
        const payload = await response.json().catch(() => undefined);
        if (!response.ok) {
          const parsed = ApiErrorSchema.safeParse(payload);
          if (
            response.status === 404 &&
            parsed.success &&
            parsed.data.error.code === "not_found"
          ) {
            return { state: "registration_required" as const };
          }
          throw new Error(
            parsed.success
              ? parsed.data.error.message
              : "Unable to load account settings.",
          );
        }
        return {
          state: "ready" as const,
          profile: UserSchema.extend({
            canStartProjects: z.boolean().optional(),
          }).parse(payload),
        };
      })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.state === "registration_required") {
          setProfileState("registration_required");
          setPreferenceMessage(
            "Create your account profile to start using shared projects.",
          );
          return;
        }
        const profile = result.profile;
        setUser(profile);
        setProfileState("ready");
        setPreferredLanguageDraft(profile.preferredLanguage);
        setPreferenceMessage(
          `Preferred transcript language: ${profile.preferredLanguage}.`,
        );
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setUser(undefined);
        setProfileState("error");
        setPreferenceMessage(
          caught instanceof Error
            ? caught.message
            : "Unable to load account settings.",
        );
      });
    return () => controller.abort();
  }, [authorization]);

  useEffect(() => {
    if (!desktopBridge() || !authorization || profileState !== "ready" || !user)
      return;
    const controller = new AbortController();
    setProjectsLoaded(false);
    void apiFetch(
      "cloud",
      "/api/projects",
      { signal: controller.signal },
      authorization,
    )
      .then(async (response) => {
        const payload = await response.json().catch(() => undefined);
        if (!response.ok) {
          const parsed = ApiErrorSchema.safeParse(payload);
          throw new Error(
            parsed.success
              ? parsed.data.error.message
              : "Unable to load projects.",
          );
        }
        return ProjectSummarySchema.array().parse(payload);
      })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setProjects(loaded);
        setProjectsLoaded(true);
        setProjectsFailed(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setProjects([]);
        setProjectsFailed(true);
        setProjectsLoaded(true);
      });
    return () => controller.abort();
  }, [authorization, profileState, user?.id, projectsRefresh]);

  useEffect(() => {
    if (
      !user ||
      !projects.length ||
      !shouldResumeDesktopProject(user.id, explicitHomeUser.current)
    )
      return;
    const key = `vera:recent-project:${user.id}`;
    const validationIdentity = `${user.id}:${projects
      .map((project) => project.id)
      .sort()
      .join(",")}`;
    if (recentProjectValidation.current === validationIdentity) return;
    recentProjectValidation.current = validationIdentity;
    if (
      notificationNavigationProject.current?.account === notificationAccount &&
      projects.some(
        (project) =>
          project.id === notificationNavigationProject.current?.projectId,
      )
    ) {
      setRecentProjectReadyIdentity(validationIdentity);
      return;
    }
    let recentProjectId: string | null = null;
    try {
      recentProjectId = localStorage.getItem(key);
    } catch {
      // Private recency is optional when install storage is unavailable.
    }
    if (
      recentProjectId &&
      projects.some((project) => project.id === recentProjectId)
    ) {
      if (recentProjectId !== projectId) selectProject(recentProjectId);
      setRecentProjectReadyIdentity(validationIdentity);
      return;
    }
    if (recentProjectId) {
      try {
        localStorage.removeItem(key);
      } catch {
        // The invalid identity is still ignored in memory.
      }
      selectProject("");
      setRecentProjectReadyIdentity(validationIdentity);
      return;
    }
    if (!projects.some((project) => project.id === projectId))
      selectProject(projects[0]!.id);
    setRecentProjectReadyIdentity(validationIdentity);
  }, [projectId, projects, user]);

  useEffect(() => {
    if (!user || !projectId) return;
    if (!projects.some((project) => project.id === projectId)) return;
    const validationIdentity = `${user.id}:${projects
      .map((project) => project.id)
      .sort()
      .join(",")}`;
    if (recentProjectReadyIdentity !== validationIdentity) return;
    try {
      localStorage.setItem(`vera:recent-project:${user.id}`, projectId);
    } catch {
      // Private recency is optional when install storage is unavailable.
    }
  }, [projectId, projects, recentProjectReadyIdentity, user]);

  async function savePreferredLanguage() {
    if (!authorization) return;
    try {
      const response = await apiFetch(
        "cloud",
        "/api/session/profile",
        {
          method: "PATCH",
          body: JSON.stringify({ preferredLanguage: preferredLanguageDraft }),
        },
        authorization,
      );
      const payload = await response.json().catch(() => undefined);
      if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(payload);
        throw new Error(
          parsed.success
            ? parsed.data.error.message
            : "Unable to save preferred language.",
        );
      }
      const profile = UserSchema.extend({
        canStartProjects: z.boolean().optional(),
      }).parse(payload);
      setUser(profile);
      setPreferredLanguageDraft(profile.preferredLanguage);
      setPreferenceMessage(
        `Saved ${profile.preferredLanguage}. Existing logged clips are unchanged.`,
      );
    } catch (caught) {
      setPreferenceMessage(
        caught instanceof Error
          ? caught.message
          : "Unable to save preferred language.",
      );
    }
  }

  async function registerDesktopProfile(displayName: string) {
    if (!authorization) throw new Error("Sign in before creating a profile.");
    setProfileState("loading");
    try {
      const response = await apiFetch(
        "cloud",
        "/api/session/register",
        {
          method: "POST",
          body: JSON.stringify({ displayName }),
        },
        authorization,
      );
      const payload = await response.json().catch(() => undefined);
      if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(payload);
        throw new Error(
          parsed.success
            ? parsed.data.error.message
            : "Unable to create the account profile.",
        );
      }
      const profile = UserSchema.extend({
        canStartProjects: z.boolean().optional(),
      }).parse(payload);
      setUser(profile);
      setProfileState("ready");
      setPreferredLanguageDraft(profile.preferredLanguage);
      setPreferenceMessage(
        `Account ready. Preferred transcript language: ${profile.preferredLanguage}.`,
      );
    } catch (caught) {
      setUser(undefined);
      setProfileState("registration_required");
      throw caught;
    }
  }

  function selectProject(nextProjectId: string) {
    clearLibraryAddress();
    clearNotification();
    if (nextProjectId) explicitHomeUser.current = undefined;
    if (nextProjectId !== projectId) {
      notificationNavigationProject.current = undefined;
      setResearchSource(undefined);
      setDestination("videos");
      setUnreadActivityCount(0);
    }
    setProjectId(nextProjectId);
  }

  function signOutFromShell() {
    if (desktopBridge()) {
      void completeDesktopSignOut();
      return;
    }
    setAuthorization("");
    setProjects([]);
    setProjectsLoaded(false);
    setProjectId("");
    setDestination("videos");
    setUnreadActivityCount(0);
    recentProjectValidation.current = undefined;
    explicitHomeUser.current = undefined;
    setRecentProjectReadyIdentity(undefined);
  }

  const activeProject = authorization
    ? projects.find((project) => project.id === projectId)
    : undefined;
  useLayoutEffect(() => {
    if (
      !authorization ||
      (projectId && projectsLoaded && !projectsFailed && !activeProject)
    )
      help.dismiss();
  }, [authorization, projectId, projectsLoaded, projectsFailed, activeProject]);
  // Above Research, which goes away while Authoring is open: a transcript that
  // has started, and the sounds waiting behind it, carry on.
  const audioRequest = useMemo(
    () => researchRequest({ authorization }),
    [authorization],
  );
  const audioTranscripts = useAudioTranscriptController(
    audioRequest,
    activeProject?.id ?? "",
    user?.id,
    Boolean(
      user && activeProject && activeProject.currentUserRole !== "viewer",
    ),
    true,
  );
  const { scope: batchScope } = useSourceBatchHandoff(
    projectId,
    authorization,
    user?.id,
    Boolean(activeProject && activeProject.currentUserRole !== "viewer"),
  );
  const activeLibraryAddress =
    authorization &&
    user &&
    projectsLoaded &&
    !projectsFailed &&
    libraryAddressIntent?.account === notificationAccount &&
    libraryAddressIntent.address.projectId === activeProject?.id &&
    libraryAddressIntent.role === activeProject.currentUserRole &&
    activeProject.state === undefined &&
    activeProject.administratorAccess?.membershipRole !== null &&
    destination === "clips"
      ? libraryAddressIntent.address
      : undefined;
  useEffect(() => {
    if (libraryAddressIntent && !activeLibraryAddress) clearLibraryAddress();
  }, [libraryAddressIntent, activeLibraryAddress, clearLibraryAddress]);
  const sourceScope = useMemo(
    () => ({}),
    [projectId, authorization, user?.id, activeProject?.currentUserRole],
  );
  const languageChoices = useProjectLanguageServices(
    languageServicesClient,
    user ? activeProject?.id : undefined,
    sourceScope,
    readAgain,
  );
  const {
    transcriptionExecutionPolicy,
    transcriptionConsent,
    translationConsent,
  } = languageChoices;
  const currentSourceScope = useRef(sourceScope);
  currentSourceScope.current = sourceScope;
  const refreshSettingsProjects = () => {
    if (currentSourceScope.current === sourceScope)
      setProjectsRefresh((value) => value + 1);
  };
  async function refreshDescriptionSummary(project: ProjectSummary) {
    const active = () => currentSourceScope.current === sourceScope;
    if (!active()) return;
    try {
      const response = await apiFetch(
        "cloud",
        "/api/projects",
        {},
        authorization,
      );
      if (!response.ok || !active()) return;
      const summaries = ProjectSummarySchema.array().parse(
        await response.json(),
      );
      const summary = summaries.find((row) => row.id === project.id);
      if (!summary || summary.currentUserRole !== project.currentUserRole)
        return;
      setProjects((current) =>
        active()
          ? current.map((row) =>
              row.id === summary.id && row.version <= summary.version
                ? summary
                : row,
            )
          : current,
      );
    } catch {
      // Keep the open project and last known summary if this read fails.
    }
  }
  const activeResearchSource =
    researchSource?.projectId === projectId &&
    researchSource.scope === sourceScope
      ? researchSource.sourceId
      : undefined;

  const projectRequest = useMemo(
    () => researchRequest({ authorization }),
    [authorization, user?.id],
  );
  const reportCounts = (counts: { sources: number; library: number }) => {
    if (currentSourceScope.current === sourceScope)
      setResearchCounts({ scope: sourceScope, counts });
  };
  // Sources and Library read these themselves; the header outlives both.
  useProjectCounts({
    request: projectRequest,
    projectId,
    enabled:
      Boolean(activeProject && user && desktopBridge()) &&
      destination !== "videos" &&
      destination !== "clips",
    refresh: readAgain,
    onCounts: reportCounts,
    onSync: setProjectSync,
  });

  function openResearchSource(sourceId: string, target?: SourceOpenTarget) {
    if (currentSourceScope.current !== sourceScope || !activeProject) return;
    if (
      target &&
      (target.projectId !== projectId || target.sourceId !== sourceId)
    )
      return;
    clearNotification();
    setResearchSource({ projectId, sourceId, scope: sourceScope, target });
    setDestination("videos");
  }

  const setup = (
    <DesktopSetup
      authorization={authorization}
      {...(desktopAuthStatus ? { authStatus: desktopAuthStatus } : {})}
      profileState={profileState}
      canStartProjects={user?.canStartProjects === true}
      projects={projects}
      projectId={projectId}
      onProjectsChange={(nextProjects) => {
        setProjects(nextProjects);
        setProjectsLoaded(Boolean(authorization));
        setProjectsFailed(false);
      }}
      onProjectChange={selectProject}
      onRegisterProfile={registerDesktopProfile}
      onSignIn={beginDesktopSignIn}
      onSignOut={completeDesktopSignOut}
    />
  );
  const youtubeComments = useYouTubeComments(
    authorization ? user?.id : undefined,
    async (path, init) => {
      const response = await apiFetch(
        "cloud",
        path,
        {
          method: init?.method ?? "GET",
          ...(init?.body ? { body: init.body } : {}),
        },
        authorization,
      );
      if (!response.ok) throw new Error("Comment request unavailable");
      return response.json();
    },
  );
  const accountSettings = (
    <>
      <AccountLanguageServicesPanel
        key={user?.id ?? "signed-out"}
        client={languageServicesClient}
        signedIn={Boolean(authorization)}
        preferredLanguage={preferredLanguageDraft}
        disabled={!authorization}
        message={preferenceMessage}
        onPreferredLanguageChange={setPreferredLanguageDraft}
        onSavePreference={() => void savePreferredLanguage()}
      />
      <PlatformLanguageServicesPanel
        client={languageServicesClient}
        signedIn={Boolean(authorization)}
      />
      <NotificationPreferencesPanel signedIn={Boolean(authorization)} />
      {youtubeComments.settings}
    </>
  );
  const frameHeader =
    activeProject && user && desktopBridge() && authorization ? (
      <ResearchFrameHeader
        viewSettings={{ size: researchTextSize, onSize: setResearchTextSize }}
        key={user.id}
        keywordSettingsIntent={
          keywordSettings?.scope === sourceScope ? keywordSettings : undefined
        }
        projectName={activeProject.name}
        projectSwitcher={{
          currentId: activeProject.id,
          projects,
          onChange: (nextId) => {
            if (
              canSwitchDesktopProject(
                sourceScope,
                currentSourceScope.current,
                projects,
                nextId,
              )
            )
              selectProject(nextId);
          },
        }}
        role={activeProject.currentUserRole}
        account={{ name: user.displayName, handle: user.handle }}
        nativeAccount={{
          unreadCount: unreadActivityCount,
          content: (
            <>
              {accountSettings}
              <details className="local-setup-menu">
                <summary>Personal and local setup</summary>
                {setup}
              </details>
            </>
          ),
        }}
        settings={{
          projectId: activeProject.id,
          projectName: activeProject.name,
          projectDescription: activeProject.description,
          projectKind: activeProject.kind,
          selfUserId: user.id,
          projectVersion: activeProject.version,
          openToJoin: activeProject.visibility === "open_to_join",
          auth: { authorization },
          isCurrent: () => currentSourceScope.current === sourceScope,
          archived: activeProject.state === "archived",
          onOpenKeywordSources: (keyword) => {
            if (currentSourceScope.current !== sourceScope) return;
            clearNotification();
            setResearchSource(undefined);
            setKeywordSources({
              scope: sourceScope,
              id: keyword.id,
              label: keyword.label,
            });
            setDestination("videos");
          },
          onKeywordsChanged: () => {
            if (currentSourceScope.current === sourceScope)
              setReadAgain((value) => value + 1);
          },
          onChanged: refreshSettingsProjects,
          onDescriptionOpen: () =>
            void refreshDescriptionSummary(activeProject),
        }}
        tab={
          destination === "videos"
            ? "sources"
            : destination === "clips"
              ? "library"
              : undefined
        }
        counts={
          researchCounts?.scope === sourceScope ? researchCounts.counts : {}
        }
        sync={desktopAuthStatus?.state === "signed_in" ? projectSync : "failed"}
        onGoHome={() => {
          if (!canGoDesktopHome(sourceScope, currentSourceScope.current))
            return;
          explicitHomeUser.current = user.id;
          selectProject("");
        }}
        onTab={(tab) => {
          if (currentSourceScope.current !== sourceScope) return;
          clearNotification();
          setKeywordSources(undefined);
          setResearchSource(undefined);
          setDestination(tab === "sources" ? "videos" : "clips");
        }}
        // Not the project list: a failed read of that closes the project.
        onSyncRetry={() => setReadAgain((value) => value + 1)}
        onSignOut={signOutFromShell}
      />
    ) : undefined;

  return (
    <WorkspaceShell
      overlay={youtubeComments.overlay}
      projects={projects}
      frameHeader={frameHeader}
      projectId={projectId}
      destination={destination}
      {...(authorization && user ? { user } : {})}
      unreadCount={unreadActivityCount}
      onProjectChange={selectProject}
      onDestinationChange={(next) => {
        clearNotification();
        setResearchSource(undefined);
        setKeywordSources(undefined);
        setDestination(next);
      }}
      sourceOpen={
        destination === "videos" &&
        Boolean(activeProject && activeResearchSource)
      }
      researchContent={
        <>
          {notificationNotice?.account === notificationAccount && (
            <p role="status">{notificationNotice.text}</p>
          )}
          {activeProject &&
            (destination === "videos" || destination === "clips") && (
              <VeraAdministratorContext.Provider
                value={activeProject.veraAdministrator}
              >
                <ResearchProject
                  viewSettings={{
                    size: researchTextSize,
                    onSize: setResearchTextSize,
                  }}
                  key={JSON.stringify([
                    projectId,
                    authorization,
                    user?.id,
                    activeProject.currentUserRole,
                  ])}
                  project={activeProject}
                  userId={user?.id}
                  onCounts={reportCounts}
                  onSync={setProjectSync}
                  readAgain={readAgain}
                  keywordSources={
                    keywordSources?.scope === sourceScope
                      ? keywordSources
                      : undefined
                  }
                  onClearKeywordSources={() => setKeywordSources(undefined)}
                  onEditKeywords={
                    activeProject.state === "archived"
                      ? undefined
                      : () => {
                          if (
                            currentSourceScope.current !== sourceScope ||
                            activeProject.state === "archived" ||
                            !["owner", "administrator"].includes(
                              activeProject.currentUserRole,
                            )
                          )
                            return;
                          setKeywordSettings({ scope: sourceScope });
                        }
                  }
                  auth={{ authorization }}
                  browserSession={false}
                  desktopPreferredLanguage={user?.preferredLanguage ?? "en"}
                  openSingleDesktopVideo
                  desktopExportAuthorization={authorization}
                  localImport
                  audioTranscriptRunner={audioTranscripts}
                  canWrite={activeProject.currentUserRole !== "viewer"}
                  viewer={activeProject.currentUserRole === "viewer"}
                  canHide={
                    activeProject.currentUserRole === "owner" ||
                    activeProject.currentUserRole === "administrator"
                  }
                  tab={destination === "clips" ? "library" : "sources"}
                  libraryAddressIntent={activeLibraryAddress}
                  onLibraryAddressHandled={clearLibraryAddress}
                  onOpenLibraryAddress={(address) => {
                    if (
                      currentSourceScope.current !== sourceScope ||
                      currentNotificationAccount.current !==
                        notificationAccount ||
                      !authorization ||
                      !user ||
                      !projectsLoaded ||
                      projectsFailed
                    )
                      return;
                    const origin = projects.find(
                      (p) =>
                        p.id === address.projectId &&
                        p.state === undefined &&
                        p.administratorAccess?.membershipRole !== null,
                    );
                    if (!origin) return;
                    selectProject(origin.id);
                    setResearchSource(undefined);
                    setKeywordSources(undefined);
                    setDestinationState("clips");
                    setLibraryAddressIntent({
                      address,
                      account: notificationAccount,
                      role: origin.currentUserRole,
                    });
                  }}
                  sourceId={activeResearchSource}
                  notificationTarget={
                    activeNotificationTarget?.kind === "mention" ||
                    activeNotificationTarget?.kind === "logged_export"
                      ? activeNotificationTarget
                      : undefined
                  }
                  onNotificationHandled={clearNotification}
                  sourceTarget={
                    activeResearchSource ? researchSource?.target : undefined
                  }
                  onOpenSource={openResearchSource}
                  onCloseSource={() => setResearchSource(undefined)}
                  onOpenLibrary={() => {
                    setResearchSource(undefined);
                    setDestination("clips");
                  }}
                  onOpenSources={() => {
                    setResearchSource(undefined);
                    setDestination("videos");
                  }}
                  bulkPolicy={{
                    transcriptionExecutionPolicy,
                    ...(transcriptionConsent ? { transcriptionConsent } : {}),
                    ...(translationConsent ? { translationConsent } : {}),
                    providerSelector: (
                      <BatchTranscriptionProviderPanel
                        choices={languageChoices}
                      />
                    ),
                  }}
                />
              </VeraAdministratorContext.Provider>
            )}
        </>
      }
      onSignOut={signOutFromShell}
      setup={setup}
      accountSettings={accountSettings}
      projectContent={
        <BatchWorkspace
          authorization={authorization}
          {...(user ? { currentUserId: user.id } : {})}
          {...(desktopAuthStatus ? { desktopAuthStatus } : {})}
          onDesktopSignIn={beginDesktopSignIn}
          onDesktopSignOut={completeDesktopSignOut}
          onAuthorizationChange={(value) => {
            recentProjectValidation.current = undefined;
            explicitHomeUser.current = undefined;
            setRecentProjectReadyIdentity(undefined);
            setAuthorization(value);
            setProjects([]);
            setProjectsLoaded(false);
            selectProject("");
          }}
          onOpenSourceClip={(target) =>
            openResearchSource(target.catalogVideoId, {
              kind: "clip",
              intentId: crypto.randomUUID(),
              projectId: target.projectId,
              sourceId: target.catalogVideoId,
              providerMediaId: target.youtubeVideoId,
              canonicalUrl: target.canonicalUrl,
              clipId: target.clipId,
              startMs: target.selection.exportStartMs,
              endMs: target.selection.exportEndMs,
              selection: target.selection,
              fallbackNotice: target.fallbackNotice,
              sourceTimeMs: target.sourceTimeMs,
            })
          }
          onOpenSource={openResearchSource}
          onOpenReadyVideo={(target) => {
            if (
              currentSourceScope.current !== sourceScope ||
              target.projectId !== projectId ||
              !activeProject
            )
              return;
            openResearchSource(
              target.catalogVideoId,
              target.keywordEvidence
                ? {
                    kind: "keyword",
                    intentId: crypto.randomUUID(),
                    projectId: target.projectId,
                    sourceId: target.catalogVideoId,
                    providerMediaId: target.youtubeVideoId,
                    canonicalUrl: target.canonicalUrl,
                    ...target.keywordEvidence,
                  }
                : undefined,
            );
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onProjectChange={selectProject}
          onProjectsChange={(nextProjects) => {
            setProjects(nextProjects);
            setProjectsLoaded(Boolean(authorization));
            setProjectsFailed(false);
          }}
          projectsFailed={projectsFailed}
          onProjectsFailed={() => setProjectsFailed(true)}
          onUnreadActivityChange={setUnreadActivityCount}
          projectId={projectId}
          projects={projects}
          destination={destination}
          transcriptionExecutionPolicy={transcriptionExecutionPolicy}
          {...(transcriptionConsent ? { transcriptionConsent } : {})}
          {...(translationConsent ? { translationConsent } : {})}
          batchProviderSelector={
            <BatchTranscriptionProviderPanel choices={languageChoices} />
          }
          {...(activeNotificationTarget
            ? { notificationTarget: activeNotificationTarget }
            : {})}
          bulkAddRequest={0}
          batchScope={batchScope}
        />
      }
    />
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
