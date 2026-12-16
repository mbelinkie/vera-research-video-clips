/**
 * The lifted Project settings panel's values (RS-DF-10, #253): TL1104 VERA
 * shell r2 opens it from the gear on Members (lines 86–140; values built at
 * lines 643–680 and 720–777). The design's sample people are replaced by the
 * project's real members, read from the server.
 *
 * Wired: Close, Escape, the three sections, Find a member, Show all. Not
 * wired yet, so they look as designed and do nothing (the header shows "Not
 * available yet" on hover and focus): Invite, the role selects, the row
 * menus, handing ownership on and Open to join. All members may read the scoped roster; only Producers see verified email.
 */
import type { ProjectRole } from "@research-video/contracts";

import { initials } from "./vera-header-values.ts";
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
  E: "Write the script and Research items. Can’t change shared settings or manage members.",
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
  role: ProjectRole;
  displayName: string;
  verifiedEmail?: string | null | undefined;
};

export type ProjectSettingsUi = {
  section: SettingsSection;
  memQ: string;
  /** Reader groups shown in full ("Show all"). */
  more: Partial<Record<Key, boolean>>;
  invEmail: string;
  invRole: string;
  ownPick: string;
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
  selfUserId: string;
  members: readonly SettingsMember[];
  openToJoin: boolean;
  ui: ProjectSettingsUi;
  onUi(next: Partial<ProjectSettingsUi>): void;
  onClose(): void;
  onKeyDown: LiftedVeraProjectSettingsProps["setKey"];
};

const noop = () => {};
/** What the app shows when the server has no current verified email. */
const NO_EMAIL = "Verified email unavailable";

export function projectSettingsValues(
  input: ProjectSettingsInput,
): LiftedVeraProjectSettingsProps {
  const { ui, members } = input;
  const nm = (m: SettingsMember) => m.displayName;
  const owner = members.find((m) => m.role === "owner");
  const me = members.find((m) => m.userId === input.selfUserId);
  const myRole = me ? KEY[me.role] : undefined;
  const canManage = myRole === "P";
  const isOwner = Boolean(me && owner && me.userId === owner.userId);

  const by: Record<Key, SettingsMember[]> = { P: [], E: [], R: [], V: [] };
  for (const m of members) by[KEY[m.role]].push(m);
  for (const list of Object.values(by))
    list.sort((x, y) =>
      x === owner ? -1 : y === owner ? 1 : nm(x).localeCompare(nm(y)),
    );
  const memTotal = members.length;
  const writersN = by.P.length + by.E.length;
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
        go: noop,
      });
    if (self && !own)
      items.push({
        k: "leave",
        label: "Leave project…",
        sub: "You lose access at once.",
        go: noop,
      });
    return {
      k: x.userId,
      i: initials(n),
      n: n + (self ? " (you)" : ""),
      e: canManage ? (x.verifiedEmail ?? NO_EMAIL) : "",
      pending: false,
      joined: false,
      joinedText: "",
      role: r,
      right: own ? "Owner · can’t be removed or demoted" : ROLE[r],
      plain: !(canManage && !own),
      ctl: canManage && !own,
      roleAria: "Role for " + n,
      roleDesc: undefined,
      setRole: noop,
      hasMenu: items.length > 0,
      items,
      menuOpen: false,
      menuExp: "false" as const,
      menuAria: "More actions for " + n,
      toggleMenu: noop,
      withdrawOn: false,
      withdrawAria: "",
      withdraw: noop,
      confirmOn: false,
      confirmText: "",
      confirmLabel: "",
      confirmOk: noop,
      confirmStyle: "",
      confirmCancel: noop,
    };
  };

  let bandW = false;
  let bandR = false;
  const memGroups = (["P", "E", "R", "V"] as const).flatMap((r) => {
    let list = by[r].map((x) => mk(x, r));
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
        title: PL[r] + " · " + by[r].length,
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
    youRole: (myRole ? ROLE[myRole] : "") + (isOwner ? " · Owner" : ""),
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
      memTotal === 1
        ? "Only you so far." + (canManage ? " Invite someone by email." : "")
        : memTotal +
          " member" +
          (memTotal === 1 ? "" : "s") +
          " · " +
          writersN +
          " can write the script" +
          (myRole === "P" ? "" : ". Only Producers manage members."),
    canManage,
    invEmail: ui.invEmail,
    setInvEmail: (event) =>
      input.onUi({ invEmail: (event.target as HTMLInputElement).value }),
    invKey: noop,
    invInvalid: "false",
    invDesc: undefined,
    invRole: ui.invRole,
    setInvRole: (event) => input.onUi({ invRole: event.target.value }),
    invite: noop,
    invErrOn: false,
    invErrText: "",
    memStatusOn: false,
    memStatus: "",
    memConflictOn: false,
    conflictText: "",
    showFind: memTotal >= 13,
    memQ: ui.memQ,
    setMemQ: (event) =>
      input.onUi({ memQ: (event.target as HTMLInputElement).value }),
    memGroups,
    memNoMatch: Boolean(mq) && !memGroups.length,
    ownText: isOwner
      ? "You own this project. Only you can delete it or hand ownership on, and only to another Producer." +
        (prods.length ? "" : " Make someone a Producer first.")
      : (owner ? nm(owner) : "The owner") +
        " owns this project. The owner can’t be removed or demoted. Only the owner can delete it or hand ownership on.",
    ownCan: isOwner,
    ownOpts: prods.length
      ? prods.map((m) => ({ v: m.userId, l: nm(m) }))
      : [{ v: "", l: "No other Producers" }],
    ownPick,
    setOwnPick: (event) => input.onUi({ ownPick: event.target.value }),
    ownNoProd: !prods.length,
    ownGo: noop,
    ownConfirmOn: false,
    ownConfirmText: "",
    ownOk: noop,
    ownCancel: noop,
    otjOn: input.openToJoin,
    otjRO: !isOwner && !(canManage && input.openToJoin),
    otjToggle: noop,
    otjText: isOwner
      ? input.openToJoin
        ? "On. Anyone with a VERA account can join as a Researcher."
        : "Off. When it’s on, anyone with a VERA account can join as a Researcher."
      : (input.openToJoin ? "On" : "Off") + ". Only the owner can enable this.",
    otjConfirmOn: false,
    otjConfirmText: "",
    otjOk: noop,
    otjCancel: noop,
    setAria: "Project settings · " + input.projectName,
    setKey: input.onKeyDown,
  };
}
