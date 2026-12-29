/**
 * Real Research membership operations mounted in the approved r7 shell.
 * The existing Members region and command adapter preserve their role rules.
 */
import {
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { dialogTabStops } from "./dialog-focus.ts";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";

import {
  ProjectMemberRosterEntrySchema,
  ProjectInvitationSchema,
  ProjectSummarySchema,
  ResearchProjectAccessSchema,
  type ProjectInvitation,
  type ProjectKind,
  type ProjectSummary,
  type ResearchProjectAccess,
} from "@research-video/contracts";

import {
  DUPLICATE_MEMBER_INVITE_MESSAGE,
  isDuplicateMemberInvite,
  memberCommandRequest,
  staleRoleMessage,
  type MemberCommand,
} from "./project-settings-command.ts";
import { MANAGED_INVITATION_NAMES } from "./invitation-names.ts";
import type { UnavailableReason } from "./browser-api.ts";
import { requestProjectSettings } from "./project-settings-request.ts";
import {
  projectSettingsValues,
  SETTINGS_UI,
  type ProjectSettingsUi,
  type SettingsMember,
} from "./lifted/vera-project-settings-values.ts";
import { LiftedVeraProjectMembers } from "./lifted/vera-project-members.generated.tsx";
import { ResearchSettingsR7 } from "./research-settings-r7.tsx";
import {
  EnrollmentMembers,
  useEnrollmentCapability,
} from "./project-enrollment-members.tsx";
import { SETTINGS_DRAFT } from "./project-settings-entry.tsx";

export type ProjectSettingsSource = Readonly<{
  projectId: string;
  projectName: string;
  initialKeywords?: boolean | undefined;
  projectDescription?: string | undefined;
  projectKind?: ProjectKind | undefined;
  selfUserId: string;
  veraAdministrator?: boolean;
  discordContact?: boolean | undefined;
  openToJoin: boolean;
  projectVersion?: number | undefined;
  /** Nobody changes an archived project, so each person sees a Viewer's panel. */
  archived?: boolean | undefined;
  isCurrent?: (() => boolean) | undefined;
  onChanged?: (() => void) | undefined;
  onDescriptionOpen?: (() => void) | undefined;
  onKeywordsChanged?: (() => void) | undefined;
  onKeywordPermissionDenied?: (() => void) | undefined;
  onOpenKeywordSources?:
    ((keyword: { id: string; label: string }) => void) | undefined;
  auth: {
    authorization: string;
    csrfToken?: string | undefined;
    onUnavailable?: ((reason?: UnavailableReason) => void) | undefined;
  };
}>;

/** The approved box under the member list (released r7, #973). Nothing is
 * added when VERA has no Administrator, because then nobody has this access. */
function MembersWithAdministrator({
  administrator,
  selfUserId,
  children,
}: {
  administrator: ResearchProjectAccess["veraAdministrator"];
  selfUserId: string;
  children: ReactNode;
}) {
  if (!administrator) return children;
  return (
    <div className="ps-members">
      {children}
      <div className="ps-card" data-vera-administrator="1">
        <span className="ps-title">VERA’s administrator</span>
        <span className="ps-note">
          {administrator.userId === selfUserId
            ? "You"
            : administrator.displayName}{" "}
          can open every project, including this one, and do anything its owner
          can.
        </span>
      </div>
    </div>
  );
}

export function ResearchProjectSettings(
  props: ProjectSettingsSource & { onClose(): void },
) {
  const drafts = useContext(ProjectDraftContext);
  const [ui, setUiState] = useState<ProjectSettingsUi>(() => ({
    ...SETTINGS_UI,
    ...drafts?.peek<Partial<ProjectSettingsUi>>(SETTINGS_DRAFT)?.value,
  }));
  // An address typed here survives an expired sign-in, for the same person.
  const { section, invEmail, invRole } = ui;
  useLayoutEffect(() => {
    drafts?.consume(SETTINGS_DRAFT);
    if (invEmail.trim())
      return drafts?.bind(
        SETTINGS_DRAFT,
        { section, invEmail, invRole },
        "Invitation address",
      );
  }, [drafts, section, invEmail, invRole]);
  const [members, setMembers] = useState<SettingsMember[]>();
  const ownRole = members?.find(
    (member) => member.userId === props.selfUserId,
  )?.role;
  const enrollmentCapability = useEnrollmentCapability(
    ownRole === "owner" || ownRole === "administrator",
  );
  const [verifiedAdministrator, setVerifiedAdministrator] = useState(false);
  const [veraAdministrator, setVeraAdministrator] =
    useState<ResearchProjectAccess["veraAdministrator"]>();
  const [failure, setFailure] = useState<{
    message: string;
    roleUserId?: string;
  }>();

  const [invitations, setInvitations] = useState<ProjectInvitation[]>([]);
  const [status, setStatus] = useState<string>();
  const [inviteError, setInviteError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [savedSummary, setSavedSummary] = useState<ProjectSummary>();
  // Members and General write the same project version. Share each save
  // response while the project list is catching up.
  const source =
    savedSummary?.id === props.projectId &&
    savedSummary.version > (props.projectVersion ?? 0)
      ? {
          ...props,
          projectName: savedSummary.name,
          projectDescription: savedSummary.description,
          projectKind: savedSummary.kind,
          openToJoin: savedSummary.visibility === "open_to_join",
          projectVersion: savedSummary.version,
        }
      : props;
  const operation = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const rememberSummary = (summary: ProjectSummary) => {
    if (summary.id !== latest.current.projectId) return;
    setSavedSummary((previous) =>
      previous?.id === summary.id && previous.version > summary.version
        ? previous
        : summary,
    );
  };
  const active = (controller: AbortController) =>
    lifetime.current === controller &&
    !controller.signal.aborted &&
    (latest.current.isCurrent?.() ?? true);
  async function request(
    controller: AbortController,
    path: string,
    init: RequestInit = {},
  ) {
    return requestProjectSettings(
      props.projectId,
      path,
      init,
      {
        ...props.auth,
        onUnavailable: (reason) => latest.current.auth.onUnavailable?.(reason),
      },
      controller.signal,
      () => active(controller),
    );
  }
  async function load(controller: AbortController) {
    const reading = request(controller, "/research-access").then((payload) =>
      ResearchProjectAccessSchema.parse(payload),
    );
    // Only the Administrator's own controls depend on this read. For everyone
    // else it names the Administrator, and Members works without it.
    const naming = reading.catch(() => undefined);
    const access = props.veraAdministrator ? await reading : undefined;
    const administrator =
      access?.kind === "vera-administrator" &&
      access.userId === props.selfUserId &&
      access.project.id === props.projectId;
    if (props.veraAdministrator && !administrator)
      throw new Error("You no longer have Administrator access.");
    const roster = ProjectMemberRosterEntrySchema.array()
      .parse(
        await request(
          controller,
          props.discordContact ? "/members?discordContact=1" : "/members",
        ),
      )
      .map((member) =>
        props.archived && !administrator && member.userId === props.selfUserId
          ? { ...member, role: "viewer" as const }
          : member,
      );
    const me = roster.find((m) => m.userId === props.selfUserId);
    if (
      administrator &&
      (me?.role ?? null) !== (access?.membership?.role ?? null)
    )
      throw new Error("Project membership changed; try again.");
    const pending =
      !props.archived &&
      (administrator || me?.role === "owner" || me?.role === "administrator")
        ? ProjectInvitationSchema.array().parse(
            await request(
              controller,
              "/invitations" + MANAGED_INVITATION_NAMES,
            ),
          )
        : [];
    const named = (await naming)?.veraAdministrator;
    if (!active(controller)) return;
    if (!me && !administrator)
      throw new Error("You no longer have access to this project.");
    setVerifiedAdministrator(administrator);
    setVeraAdministrator(named);
    setMembers(roster);
    setInvitations(pending);
  }
  async function refresh(controller: AbortController) {
    try {
      await load(controller);
      return true;
    } catch (error) {
      if (!active(controller)) return false;
      setVerifiedAdministrator(false);
      setMembers([]);
      setInvitations([]);
      setFailure({
        message:
          (error instanceof Error
            ? error.message
            : "Membership request failed.") +
          " Close and reopen Project settings to retry.",
      });
      return false;
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void refresh(controller);
    return () => {
      controller.abort();
      lifetime.current = null;
    };
    // Header keys the lifetime by project, account and CSRF.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function perform(command: MemberCommand) {
    const controller = lifetime.current;
    if (!controller || !active(controller) || operation.current) return;
    operation.current = true;
    setBusy(true);
    setStatus(undefined);
    setFailure(undefined);
    setInviteError(undefined);
    try {
      const req = memberCommandRequest(command, crypto.randomUUID());
      const payload = await request(controller, req.path, {
        method: req.method,
        body: JSON.stringify(req.body),
      });
      if (command.kind === "visibility")
        rememberSummary(ProjectSummarySchema.parse(payload));
      if (command.kind === "invite") {
        ProjectInvitationSchema.parse(payload);
        setUiState((current) =>
          current.invEmail === command.email
            ? { ...current, invEmail: "" }
            : current,
        );
      }
      if (command.kind === "remove" && command.userId === props.selfUserId) {
        latest.current.onChanged?.();
        latest.current.onClose();
        return;
      }
      const refreshed = await refresh(controller);
      if (!active(controller)) return;
      if (refreshed)
        setStatus(
          command.kind === "invite"
            ? "Invitation created. Access begins only after acceptance."
            : "Membership updated.",
        );
      latest.current.onChanged?.();
    } catch (error) {
      if (!active(controller)) return;
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        (error.status === 409 || error.status === 403)
      ) {
        const refreshed = await refresh(controller);
        if (active(controller)) {
          if (refreshed && isDuplicateMemberInvite(command, error)) {
            setInviteError(DUPLICATE_MEMBER_INVITE_MESSAGE);
          } else if (refreshed) {
            const target =
              command.kind === "role"
                ? members?.find((member) => member.userId === command.userId)
                : undefined;
            const roleConflict = staleRoleMessage(
              error,
              props.projectId,
              command,
              target?.displayName || "This member",
            );
            setFailure(
              roleConflict && command.kind === "role"
                ? { message: roleConflict, roleUserId: command.userId }
                : {
                    message:
                      "This membership changed in another session, or your access changed. Review the refreshed list and try again.",
                  },
            );
          }
          latest.current.onChanged?.();
        }
      } else {
        const message =
          error instanceof Error ? error.message : "Membership request failed.";
        if (command.kind === "invite") setInviteError(message);
        else setFailure({ message });
      }
    } finally {
      if (active(controller)) {
        operation.current = false;
        setBusy(false);
      }
    }
  }
  useLayoutEffect(() => {
    if (!ui.menu) return;
    const menu = document.querySelector<HTMLElement>(
      "#tl-settings [data-mem-menu]",
    );
    if (menu) dialogTabStops(menu)[0]?.focus();
  }, [ui.menu]);

  // Escape closes a person's open ⋯ menu first, back to its button, as the
  // Library's ⋯ menu does (#836). A menu left open in a hidden section is not
  // on screen, so Escape then closes the panel.
  const closeMemberMenu = () => {
    const button =
      ui.menu &&
      document.querySelector<HTMLElement>(
        `#tl-settings [data-mem-menu-btn="${CSS.escape(ui.menu)}"]`,
      );
    if (!button) return false;
    setUiState((current) => ({ ...current, menu: undefined }));
    button.focus();
    return true;
  };

  const values = projectSettingsValues({
    projectName: source.projectName,
    projectKind: source.projectKind,
    selfUserId: props.selfUserId,
    veraAdministrator: verifiedAdministrator,
    readOnly: Boolean(props.archived),
    members: members ?? [],
    openToJoin: source.openToJoin,
    projectVersion: source.projectVersion,
    invitations,
    busy,
    status,
    failure: failure?.message,
    failureRoleUserId: failure?.roleUserId,
    inviteError,
    onCommand: (command) => void perform(command),
    ui,
    onUi: (next) => setUiState((current) => ({ ...current, ...next })),
    onClose: props.onClose,
    onKeyDown: undefined,
  });
  return (
    <ResearchSettingsR7
      source={{
        ...source,
        veraAdministrator: verifiedAdministrator,
        onKeywordPermissionDenied: () => {
          const controller = lifetime.current;
          if (!controller || !active(controller)) return;
          // The open panel's cached role is no longer authoritative.
          setVerifiedAdministrator(false);
          setMembers(undefined);
          setInvitations([]);
          void refresh(controller).then(() => {
            if (active(controller)) latest.current.onChanged?.();
          });
        },
      }}
      onProjectSaved={rememberSummary}
      role={
        props.archived
          ? "viewer"
          : verifiedAdministrator
            ? "owner"
            : members?.find((member) => member.userId === props.selfUserId)
                ?.role
      }
      onClose={props.onClose}
      onEscape={closeMemberMenu}
      producerNames={
        members
          ?.filter(
            (member) =>
              member.role === "owner" || member.role === "administrator",
          )
          .map((member) => member.displayName) ?? []
      }
      members={
        members ? (
          <MembersWithAdministrator
            administrator={veraAdministrator}
            selfUserId={props.selfUserId}
          >
            <LiftedVeraProjectMembers
              {...values}
              legacyInviteManage={
                values.legacyInviteManage && !enrollmentCapability
              }
              enrollmentInvite={
                enrollmentCapability &&
                (ownRole === "owner" || ownRole === "administrator") ? (
                  <EnrollmentMembers
                    key={props.projectId + ":" + props.selfUserId}
                    capability={enrollmentCapability}
                    projectName={source.projectName}
                    disabled={busy}
                    request={(path, init) => {
                      const controller = lifetime.current;
                      if (!controller || !active(controller))
                        return Promise.reject(new Error("Settings closed."));
                      return request(controller, path, init);
                    }}
                    onChanged={() => {
                      const controller = lifetime.current;
                      if (controller && active(controller))
                        void refresh(controller).then(() => {
                          if (active(controller)) latest.current.onChanged?.();
                        });
                    }}
                  />
                ) : null
              }
              secMembers={true}
              secOther={false}
            />
          </MembersWithAdministrator>
        ) : (
          <div className="ps-body">
            <p role="status" className="ps-about">
              Reading project members…
            </p>
          </div>
        )
      }
    />
  );
}
