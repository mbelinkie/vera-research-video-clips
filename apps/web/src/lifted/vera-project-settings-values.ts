import { memberContact } from "../discord-account-values.ts";
/**
 * The lifted Project settings panel's values (RS-DF-10, #253): TL1104 VERA
 * shell r2 opens it from the gear on Members (lines 86–140; values built at
 * lines 643–680 and 720–777). The design's sample people are replaced by the
 * project's real members, read from the server.
 *
 * The adapter builds versioned commands; the controller executes them against
 * the real catalog. All members may read the roster; only Producers see verified email.
 */
import type {
  ProjectRole,
  ProjectInvitation,
  ProjectKind,
  AssignableProjectRole,
} from "@research-video/contracts";

import { invitedByLine, invitedName } from "../invitation-names.ts";
import type { MemberCommand } from "../project-settings-command.ts";
import { initials } from "./vera-header-values.ts";
import type { LiftedVeraProjectMembersProps } from "./vera-project-members.generated.tsx";
import type { LiftedVeraProjectSettingsProps } from "./vera-project-settings.generated.tsx";

type Key = "P" | "E" | "R" | "V";

/** The project's roles as the four VERA roles (as the header's chip). */
const KEY: Record<ProjectRole, Key> = {
  owner: "P",
  administrator: "P",
  editor: "E",
  researcher: "R",
  viewer: "V",
};
const ASSIGN: Record<Key, AssignableProjectRole> = {
  P: "administrator",
  E: "editor",
  R: "researcher",
  V: "viewer",
};
const ROLE: Record<Key, string> = {
  P: "Producer",
  E: "Editor",
  R: "Researcher",
  V: "Viewer",
};
const PL: Record<Key, string> = {
  P: "Producers",
  E: "Editors",
  R: "Researchers",
  V: "Viewers",
};
const CAN: Record<Key, string> = {
  P: "Manage Research, settings and members; only the Owner can delete or transfer ownership.",
  E: "Research and write the script. Can’t change shared settings or manage members.",
  R: "Read and write Research items. Can’t change shared settings or manage members.",
  V: "Read both modes. Comment in Authoring.",
};
const NAV = [
  ["members", "Members", "View: everyone · Manage: Producers"],
  ["pace", "Narration pace", "View: everyone · Edit: Editors and Producers"],
  ["delivery", "Delivery", "View: Editors and Producers · Edit: Producers"],
] as const;

export type SettingsSection = (typeof NAV)[number][0];

export type SettingsMember = {
  userId: string;
  version: number;
  role: ProjectRole;
  displayName: string;
  verifiedEmail?: string | null | undefined;
  discordUsername?: string | undefined;
};

export type ProjectSettingsUi = {
  section: SettingsSection;
  memQ: string;
  /** Reader groups shown in full ("Show all"). */
  more: Partial<Record<Key, boolean>>;
  invEmail: string;
  invRole: string;
  ownPick: string;
  menu?: string | undefined;
  confirm?: { command: MemberCommand; text: string; label: string } | undefined;
};

export const SETTINGS_UI: ProjectSettingsUi = {
  section: "members",
  memQ: "",
  more: {},
  invEmail: "",
  invRole: "R",
  ownPick: "",
};

export type ProjectSettingsInput = {
  projectName: string;
  projectKind?: ProjectKind | undefined;
  selfUserId: string;
  veraAdministrator?: boolean;
  readOnly?: boolean;
  members: readonly SettingsMember[];
  openToJoin: boolean;
  ui: ProjectSettingsUi;
  invitations?: readonly ProjectInvitation[];
  projectVersion?: number | undefined;
  busy?: boolean;
  status?: string | undefined;
  failure?: string | undefined;
  /** Only a verified conflict for a particular role selector, not a panel-wide error. */
  failureRoleUserId?: string | undefined;
  inviteError?: string | undefined;
  onCommand?(command: MemberCommand): void;
  onUi(next: Partial<ProjectSettingsUi>): void;
  onClose(): void;
  onKeyDown: LiftedVeraProjectSettingsProps["setKey"];
};

const noop = () => {};

export function projectSettingsValues(
  input: ProjectSettingsInput,
): LiftedVeraProjectSettingsProps &
  Pick<
    LiftedVeraProjectMembersProps,
    "otjConfirmLabel" | "legacyInviteManage" | "enrollmentInvite"
  > {
  const { ui, members } = input;
  const action = (command: MemberCommand) => {
    if (!input.busy && canManage) input.onCommand?.(command);
  };
  const confirm = (command: MemberCommand, text: string, label: string) =>
    input.onUi({ menu: undefined, confirm: { command, text, label } });
  const cancel = () => input.onUi({ confirm: undefined });
  const accept = () => {
    if (ui.confirm && !input.busy && canManage) {
      action(ui.confirm.command);
      cancel();
    }
  };
  const invite = () => {
    const role = ASSIGN[ui.invRole as Key];
    if (role) action({ kind: "invite", email: ui.invEmail, role });
  };
  const nm = (m: SettingsMember) => m.displayName;
  const owner = members.find((m) => m.role === "owner");
  const me = members.find((m) => m.userId === input.selfUserId);
  const myRole = me ? KEY[me.role] : undefined;
  const canManage =
    !input.readOnly && (myRole === "P" || Boolean(input.veraAdministrator));
  const isOwner = Boolean(me && owner && me.userId === owner.userId);
  const canOwn =
    !input.readOnly && (isOwner || Boolean(input.veraAdministrator));
  const personal = input.projectKind === "personal";
  const canChangeVisibility =
    !personal && (canOwn || (canManage && input.openToJoin));

  const by: Record<Key, SettingsMember[]> = { P: [], E: [], R: [], V: [] };
  for (const m of members) by[KEY[m.role]].push(m);
  for (const list of Object.values(by))
    list.sort((x, y) =>
      x === owner ? -1 : y === owner ? 1 : nm(x).localeCompare(nm(y)),
    );
  const memTotal = members.length;
  const writersN = by.P.length + by.E.length;
  const pendingInvitations = canManage
    ? (input.invitations ?? []).filter((i) => i.state === "pending")
    : [];
  const pendingN = pendingInvitations.length;
  const mq = ui.memQ.trim().toLowerCase();

  const mk = (x: SettingsMember, r: Key) => {
    const own = x === owner;
    const self = x === me;
    const n = nm(x);
    const items: {
      k: string;
      label: string;
      sub: string;
      go: () => void;
    }[] = [];
    if (canManage && !own && !self)
      items.push({
        k: "remove",
        label: "Remove from project…",
        sub: "They lose access at once.",
        go: () =>
          confirm(
            { kind: "remove", userId: x.userId, version: x.version },
            `Remove ${n} from this project? They lose access at once. Their work in the project stays.` +
              (input.openToJoin
                ? " Open to join won’t let them back in. They’d need a new invitation."
                : ""),
            "Remove",
          ),
      });
    if (canManage && self && !own)
      items.push({
        k: "leave",
        label: "Leave project…",
        sub: input.veraAdministrator
          ? "Your project membership ends; Administrator access remains."
          : "You lose access at once.",
        go: () =>
          confirm(
            { kind: "remove", userId: x.userId, version: x.version },
            input.veraAdministrator
              ? "Leave this project as a member? Your Administrator access remains."
              : "Leave this project? You lose access at once. A Producer would have to add you again.",
            "Leave project",
          ),
      });
    const rowConfirm =
      ui.confirm &&
      "userId" in ui.confirm.command &&
      ui.confirm.command.kind !== "transfer" &&
      ui.confirm.command.userId === x.userId;
    return {
      k: x.userId,
      i: initials(n),
      n: n + (self ? " (you)" : ""),
      e: memberContact(x, canManage),
      pending: false,
      joined: false,
      joinedText: "",
      role: r,
      right: own ? "Owner · can’t be removed or demoted" : ROLE[r],
      plain: !(canManage && !own),
      ctl: canManage && !own,
      roleAria: "Role for " + n,
      roleDesc:
        canManage &&
        !own &&
        input.failure &&
        input.failureRoleUserId === x.userId
          ? "mem-conflict"
          : undefined,
      setRole: (event: { target: { value: string } }) => {
        const role = ASSIGN[event.target.value as Key];
        if (!canManage || own || !role || role === x.role || input.busy) return;
        const command = {
          kind: "role",
          userId: x.userId,
          version: x.version,
          role,
        } as const;
        if (role === "administrator" || self)
          confirm(
            command,
            self
              ? input.veraAdministrator
                ? `Change your project membership to ${ROLE[KEY[role]]}? Your Administrator access remains.`
                : `Change your own role to ${ROLE[KEY[role]]}? You’ll no longer be able to manage members or change Producer-only settings. Another Producer would have to restore your role.`
              : `Make ${n} a Producer? Producers have full control, including settings and members. Only the owner can delete the project.`,
            self ? "Change my role" : "Make Producer",
          );
        else action(command);
      },
      hasMenu: items.length > 0,
      items,
      menuOpen: items.length > 0 && ui.menu === x.userId,
      menuExp: ui.menu === x.userId ? ("true" as const) : ("false" as const),
      menuAria: "More actions for " + n,
      toggleMenu: () =>
        input.onUi({ menu: ui.menu === x.userId ? undefined : x.userId }),
      withdrawOn: false,
      withdrawAria: "",
      withdraw: noop,
      confirmOn: canManage && !own && rowConfirm,
      confirmText: rowConfirm ? ui.confirm?.text : "",
      confirmLabel: rowConfirm ? ui.confirm?.label : "",
      confirmOk: accept,
      confirmStyle:
        ui.confirm?.command.kind === "remove"
          ? "height:28px;padding:0 10px;border:1px solid #c98a8a;border-radius:6px;background:#2a1a1c;color:#f6d4d4;font:600 12px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap"
          : "height:28px;padding:0 10px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap",
      confirmCancel: cancel,
    };
  };

  let bandW = false;
  let bandR = false;
  const memGroups = (["P", "E", "R", "V"] as const).flatMap((r) => {
    const pending = pendingInvitations.filter((i) => KEY[i.role] === r);
    let list = [
      ...pending.map((i) => ({
        ...mk(
          {
            userId: i.id,
            version: i.version,
            role: i.role,
            displayName: invitedName(i),
          },
          r,
        ),
        ...(i.invitedEmail
          ? { i: i.invitedEmail.slice(0, 2).toUpperCase() }
          : {}),
        e: invitedByLine(i, members),
        pending: true,
        plain: true,
        ctl: false,
        hasMenu: false,
        menuOpen: false,
        confirmOn: false,
        withdrawOn: true,
        withdrawAria: "Withdraw the invitation to " + invitedName(i),
        withdraw: () =>
          action({ kind: "withdraw", id: i.id, version: i.version }),
      })),
      ...by[r].map((x) => mk(x, r)),
    ];
    if (mq)
      list = list.filter((m) => (m.n + " " + m.e).toLowerCase().includes(mq));
    if (!list.length) return [];
    const reader = r === "R" || r === "V";
    const lim = reader && !ui.more[r] && !mq && list.length > 6;
    let band = "";
    if (!reader && !bandW) {
      bandW = true;
      band = "Can write the script · " + writersN;
    }
    if (reader && !bandR) {
      bandR = true;
      band = "Research and read · " + (memTotal - writersN);
    }
    return [
      {
        k: r,
        hasBand: Boolean(band),
        band,
        title:
          PL[r] +
          " · " +
          by[r].length +
          (pending.length ? " + " + pending.length + " invited" : ""),
        can: CAN[r],
        rows: lim ? list.slice(0, 6) : list,
        hasMore: lim,
        moreLabel: "Show all " + list.length + " " + PL[r],
        more: () => input.onUi({ more: { ...ui.more, [r]: true } }),
      },
    ];
  });

  const prods = by.P.filter((m) => m !== owner);
  const ownPick = prods.some((m) => m.userId === ui.ownPick)
    ? ui.ownPick
    : (prods[0]?.userId ?? "");
  const current = NAV.find(([id]) => id === ui.section) ?? NAV[0];

  return {
    projName: input.projectName,
    youRole:
      (input.veraAdministrator ? "Administrator" : myRole ? ROLE[myRole] : "") +
      (isOwner ? " · Owner" : ""),
    closeSettings: () => input.onClose(),
    setNav: NAV.map(([id, label, access]) => ({
      id,
      label,
      access,
      cur: ui.section === id ? "true" : "false",
      pick: () => input.onUi({ section: id }),
      style:
        "display:grid;gap:2px;padding:8px 10px;border:none;border-radius:6px;text-align:left;cursor:pointer;background:" +
        (ui.section === id
          ? "#1c2028;box-shadow:inset 3px 0 0 #c49b50"
          : "transparent"),
    })),
    secMembers: ui.section === "members",
    secOther: ui.section !== "members",
    secOtherTitle: current[1],
    memSummary:
      memTotal === 0
        ? "Membership unavailable."
        : memTotal === 1 && me
          ? "Only you so far." + (canManage ? " Invite someone by email." : "")
          : memTotal +
            " member" +
            (memTotal === 1 ? "" : "s") +
            " · " +
            writersN +
            " can write the script" +
            (pendingN
              ? " · " +
                pendingN +
                " invitation" +
                (pendingN === 1 ? "" : "s") +
                " pending"
              : "") +
            (canManage ? "" : ". Only Producers manage members."),
    canManage,
    legacyInviteManage: canManage,
    enrollmentInvite: null,
    invEmail: ui.invEmail,
    setInvEmail: (event) =>
      input.onUi({ invEmail: (event.target as HTMLInputElement).value }),
    invKey: (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        invite();
      }
    },
    invInvalid: input.inviteError ? "true" : "false",
    invDesc: input.inviteError ? "inv-err" : undefined,
    invRole: ui.invRole,
    setInvRole: (event) => input.onUi({ invRole: event.target.value }),
    invite,
    invErrOn: Boolean(input.inviteError),
    invErrText: input.inviteError,
    memStatusOn: Boolean(input.status || input.busy),
    memStatus: input.busy ? "Saving…" : input.status,
    memConflictOn: Boolean(input.failure),
    conflictText: input.failure,
    showFind: memTotal >= 13 || ui.memQ.length > 0,
    memQ: ui.memQ,
    setMemQ: (event) =>
      input.onUi({ memQ: (event.target as HTMLInputElement).value }),
    memGroups,
    memNoMatch: Boolean(mq) && !memGroups.length,
    ownText:
      input.veraAdministrator && !isOwner
        ? (owner ? nm(owner) : "The owner") +
          " owns this project. As VERA’s Administrator, you can hand ownership on to another Producer."
        : isOwner
          ? "You own this project. Only you can delete it or hand ownership on, and only to another Producer." +
            (prods.length ? "" : " Make someone a Producer first.")
          : (owner ? nm(owner) : "The owner") +
            " owns this project. The owner can’t be removed or demoted. Only the owner can delete it or hand ownership on.",
    ownCan: canOwn,
    ownOpts: prods.length
      ? prods.map((m) => ({ v: m.userId, l: nm(m) }))
      : [{ v: "", l: "No other Producers" }],
    ownPick,
    setOwnPick: (event) => input.onUi({ ownPick: event.target.value }),
    ownNoProd: !prods.length || Boolean(input.busy),
    ownGo: () => {
      const target = prods.find((m) => m.userId === ownPick);
      if (canOwn && owner && target)
        confirm(
          {
            kind: "transfer",
            userId: target.userId,
            version: target.version,
            ownerVersion: owner.version,
          },
          `Make ${nm(target)} the owner of ${input.projectName}? ${isOwner ? "You stay" : nm(owner) + " stays"} a Producer. Only the owner can delete the project, hand ownership on, or turn on Open to join.`,
          "Hand ownership on",
        );
    },
    ownConfirmOn: canOwn && ui.confirm?.command.kind === "transfer",
    ownConfirmText: ui.confirm?.text,
    ownOk: accept,
    ownCancel: cancel,
    otjOn: input.openToJoin,
    otjRO: Boolean(input.busy) || !canChangeVisibility,
    otjToggle: () => {
      if (input.projectVersion && canChangeVisibility)
        confirm(
          {
            kind: "visibility",
            version: input.projectVersion,
            open: !input.openToJoin,
          },
          input.openToJoin
            ? "Close this project to new members?"
            : `Turn on Open to join? Anyone with a VERA account will be able to join ${input.projectName} as a Researcher. Researchers can read and write Research items.`,
          input.openToJoin ? "Turn off" : "Turn on",
        );
    },
    otjText: personal
      ? "Only shared projects can be open to join."
      : canOwn
        ? input.openToJoin
          ? "On. Anyone with a VERA account can join as a Researcher."
          : "Off. When it’s on, anyone with a VERA account can join as a Researcher."
        : (input.openToJoin ? "On" : "Off") +
          ". Only the owner can enable this.",
    otjConfirmOn:
      canChangeVisibility && ui.confirm?.command.kind === "visibility",
    otjConfirmText: ui.confirm?.text,
    otjConfirmLabel: ui.confirm?.label,
    otjOk: accept,
    otjCancel: cancel,
    setAria: "Project settings · " + input.projectName,
    setKey: input.onKeyDown,
  };
}
