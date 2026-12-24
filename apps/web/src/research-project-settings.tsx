/**
 * Project settings, open on Members (RS-DF-10, #253): TL1104 VERA shell r2's
 * dark panel (vera-project-settings.generated.tsx), mounted in the header's
 * gear slot. Members are the project's real members, read from the server
 * when the panel opens; see vera-project-settings-values.ts for what is wired.
 */
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";

import {
  ProjectMemberRosterEntrySchema,
  ProjectInvitationSchema,
  ProjectSummarySchema,
  type ProjectInvitation,
} from "@research-video/contracts";

import {
  DUPLICATE_MEMBER_INVITE_MESSAGE,
  isDuplicateMemberInvite,
  memberCommandRequest,
  staleRoleMessage,
  type MemberCommand,
} from "./project-settings-command.ts";
import { INVITATION_NAMES } from "./invitation-names.ts";
import type { UnavailableReason } from "./browser-api.ts";
import { requestProjectSettings } from "./project-settings-request.ts";
import {
  projectSettingsValues,
  SETTINGS_UI,
  type ProjectSettingsUi,
  type SettingsMember,
} from "./lifted/vera-project-settings-values.ts";
import { LiftedVeraProjectSettings } from "./lifted/vera-project-settings.generated.tsx";

/** The design's focusable controls (line 330, FOC). */
const FOC =
  'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]';

export type ProjectSettingsSource = Readonly<{
  projectId: string;
  projectName: string;
  selfUserId: string;
  openToJoin: boolean;
  projectVersion?: number | undefined;
  isCurrent?: (() => boolean) | undefined;
  onChanged?: (() => void) | undefined;
  auth: {
    authorization: string;
    csrfToken?: string | undefined;
    onUnavailable?: ((reason?: UnavailableReason) => void) | undefined;
  };
}>;

export const SETTINGS_DRAFT = "header:settings";

export function ResearchProjectSettings(
  props: ProjectSettingsSource & { onClose(): void },
) {
  const panel = useRef<HTMLDivElement>(null);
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
  const [failure, setFailure] = useState<string>();

  const [invitations, setInvitations] = useState<ProjectInvitation[]>([]);
  const [status, setStatus] = useState<string>();
  const [inviteError, setInviteError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [visibility, setVisibility] = useState<{
    version: number;
    open: boolean;
  }>();
  const operation = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const latest = useRef(props);
  latest.current = props;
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
    const roster = ProjectMemberRosterEntrySchema.array().parse(
      await request(controller, "/members"),
    );
    const me = roster.find((m) => m.userId === props.selfUserId);
    const pending =
      me?.role === "owner" || me?.role === "administrator"
        ? ProjectInvitationSchema.array().parse(
            await request(controller, "/invitations" + INVITATION_NAMES),
          )
        : [];
    if (!active(controller)) return;
    if (!me) throw new Error("You no longer have access to this project.");
    setMembers(roster);
    setInvitations(pending);
  }
  async function refresh(controller: AbortController) {
    try {
      await load(controller);
      return true;
    } catch (error) {
      if (!active(controller)) return false;
      setMembers([]);
      setInvitations([]);
      setFailure(
        (error instanceof Error
          ? error.message
          : "Membership request failed.") +
          " Close and reopen Project settings to retry.",
      );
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
      if (command.kind === "visibility") {
        const project = ProjectSummarySchema.parse(payload);
        setVisibility({
          version: project.version,
          open: project.visibility === "open_to_join",
        });
      }
      if (command.kind === "invite") {
        ProjectInvitationSchema.parse(payload);
        setUiState((current) => ({ ...current, invEmail: "" }));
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
            setFailure(
              staleRoleMessage(
                error,
                props.projectId,
                command,
                target?.displayName || "This member",
              ) ??
                "This membership changed in another session, or your access changed. Review the refreshed list and try again.",
            );
          }
          latest.current.onChanged?.();
        }
      } else {
        const message =
          error instanceof Error ? error.message : "Membership request failed.";
        if (command.kind === "invite") setInviteError(message);
        else setFailure(message);
      }
    } finally {
      if (active(controller)) {
        operation.current = false;
        setBusy(false);
      }
    }
  }
  // Opening focuses the panel's first control (the design's toggle), once
  // the members have loaded and the panel is drawn.
  const loaded = members !== undefined;
  useEffect(() => {
    if (loaded)
      panel.current
        ?.querySelector<HTMLElement>('[data-pop="settings"]')
        ?.querySelector<HTMLElement>(FOC)
        ?.focus();
  }, [loaded]);

  if (!members) return null;

  // The design's trap (line 374) for "settings": Escape closes and returns
  // to the gear; Tab stays in the panel. A person's open ⋯ menu closes first,
  // back to its button, as the Library's ⋯ menu does (#836).
  const setKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (ui.menu) {
        setUiState((current) => ({ ...current, menu: undefined }));
        panel.current
          ?.querySelector<HTMLElement>(
            `[data-mem-menu-btn="${CSS.escape(ui.menu)}"]`,
          )
          ?.focus();
        return;
      }
      props.onClose();
      return;
    }
    const root = panel.current?.querySelector('[data-pop="settings"]');
    if (!root || event.key !== "Tab") return;
    const els = Array.from(root.querySelectorAll<HTMLElement>(FOC)).filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );
    if (!els.length) return;
    const first = els[0];
    const last = els[els.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !root.contains(active))) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && (active === last || !root.contains(active))) {
      event.preventDefault();
      first?.focus();
    }
  };

  const values = projectSettingsValues({
    projectName: props.projectName,
    selfUserId: props.selfUserId,
    members,
    openToJoin:
      visibility && visibility.version >= (props.projectVersion ?? 0)
        ? visibility.open
        : props.openToJoin,
    projectVersion: Math.max(
      visibility?.version ?? 0,
      props.projectVersion ?? 0,
    ),
    invitations,
    busy,
    status,
    failure,
    inviteError,
    onCommand: (command) => void perform(command),
    ui,
    onUi: (next) => setUiState((current) => ({ ...current, ...next })),
    onClose: props.onClose,
    onKeyDown: setKey,
  });
  return (
    <div ref={panel} style={{ display: "contents" }}>
      <LiftedVeraProjectSettings {...values} />
    </div>
  );
}
