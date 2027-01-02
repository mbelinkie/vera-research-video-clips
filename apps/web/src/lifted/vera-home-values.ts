import type { ReactNode } from "react";
import { formatClockTime } from "../account-state.ts";
import { releaseDate } from "../project-release.ts";
import type {
  HomeLastChange,
  OwnHomeState,
  OwnHomeOpeningModes,
  ProjectSummary,
  ProjectRole,
  ShellMode,
} from "@research-video/contracts";
import type { LiftedVeraHomeProps } from "./vera-home.generated.tsx";
import { initials } from "./vera-header-values.ts";

export type HomeProject = Pick<
  ProjectSummary,
  | "id"
  | "name"
  | "description"
  | "currentUserRole"
  | "memberCount"
  | "updatedAt"
  | "release"
  | "releaseRevision"
  | "ownerDisplayName"
  | "administratorAccess"
  | "state"
>;
export const isOtherProject = (project: HomeProject) =>
  project.administratorAccess?.membershipRole === null;

/** The exact immutable project-list instance and account that initiated a
 * home read. Project IDs alone cannot distinguish a restored membership from
 * an earlier appearance of the same project. */
export type HomeModeScope = {
  generation: number;
  projects: readonly { id: string }[];
};
export type HomeModeSnapshot = HomeModeScope & { own: OwnHomeOpeningModes };
export type HomeModeReadiness =
  { status: "ready"; mode: ShellMode } | { status: "pending" | "unavailable" };

function currentHomeModeSnapshot(
  current: HomeModeScope,
  confirmed?: HomeModeSnapshot,
) {
  return confirmed?.generation === current.generation &&
    confirmed.projects === current.projects
    ? confirmed
    : undefined;
}

/** The restriction is authoritative only for the current account/list. */
export function homeAuthoringGate(
  current: HomeModeScope,
  confirmed?: HomeModeSnapshot,
): boolean | undefined {
  return currentHomeModeSnapshot(current, confirmed)?.own.authoringGated;
}

/** Keep the last successful mode read separate from the settled activity
 * read. An error is not an authoritative unset mode. Never carry a successful
 * read across an account or list replacement, even if the same ID reappears.
 * A caller may retain a confirmed read for an optional refresh of the very
 * same list, but must invalidate it when leaving Home to open a project. */
export function homeOpeningMode(
  project: HomeProject,
  current: HomeModeScope,
  confirmed?: HomeModeSnapshot,
  settled?: HomeModeScope,
): HomeModeReadiness {
  const matches = (scope: HomeModeScope | undefined) =>
    scope?.generation === current.generation &&
    scope.projects === current.projects;
  if (project.state || !current.projects.some(({ id }) => id === project.id))
    return { status: "unavailable" };
  // The nonmember administrator's explicit Research access is independent
  // of personal member mode. The existing admission check still applies.
  if (isOtherProject(project)) return { status: "ready", mode: "research" };
  const snapshot = currentHomeModeSnapshot(current, confirmed);
  if (snapshot) {
    const row = snapshot.own.projects.find(
      ({ projectId }) => projectId === project.id,
    );
    if (row)
      return {
        status: "ready",
        mode: snapshot.own.authoringGated ? "research" : row.opensIn,
      };
    // Even a successful current read missing a member is not an unset mode.
    return { status: "unavailable" };
  }
  return { status: matches(settled) ? "unavailable" : "pending" };
}

export type HomeMember = {
  userId: string;
  displayName: string;
  role: ProjectRole;
};
export type HomeRoster =
  | { status: "loading" | "unavailable" }
  | { status: "ready"; members: readonly HomeMember[] };
export type HomeStatus = "ready" | "loading" | "failed" | "offline";
export type HomeSort = "updated" | "name";
export const loadingProjects = "Loading your projects";
type HomeInput = {
  projects: readonly HomeProject[];
  status: HomeStatus;
  compact: boolean;
  query: string;
  sort: HomeSort;
  rosters?: ReadonlyMap<string, HomeRoster>;
  /** The signed-in member, marked "(you)" in the Members popup. */
  userId?: string | undefined;
  /** The person's own last modes and what is new to them (#306). */
  own?: OwnHomeState | undefined;
  /** Previous activity to use for ordering while someone is interacting with a row. */
  sortActivity?: OwnHomeState | null;
  activityPending?: boolean | undefined;
  /** Current authoritative gate; fixtures without a receipt use own activity. */
  authoringGated?: boolean | undefined;
  /** Hosted Home only: without a receipt, no actionable card may be rendered. */
  openingMode?: ((project: HomeProject) => HomeModeReadiness) | undefined;
  /** Tests only: the moment that "Today" is measured from. */
  now?: Date;
  tooltip: string | null;
  renderMenu?(project: HomeProject): ReactNode;
  onOpen(id: string): void;
  onQuery(query: string): void;
  onSort(sort: HomeSort): void;
  onTooltip(id: string | null): void;
  onRetry(): void;
};
const ROLE: Record<ProjectRole, string> = {
  owner: "Producer",
  administrator: "Producer",
  editor: "Editor",
  researcher: "Researcher",
  viewer: "Viewer",
};
export const roleName = (role: ProjectRole) => ROLE[role];
/** "Today 9:42 am", "Yesterday 10:30 am" or "28 Nov 2:12 pm", in the reader's own
 * time. The design draws no other year, so one is named only when it differs. */
export function changedWhen(at: string, now = new Date()) {
  const then = new Date(at);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = formatClockTime(then);
  const day = then.toDateString();
  if (day === now.toDateString()) return "Today " + time;
  if (day === yesterday.toDateString()) return "Yesterday " + time;
  const month = then.toLocaleString("en-US", { month: "short" });
  const year =
    then.getFullYear() === now.getFullYear() ? "" : ` ${then.getFullYear()}`;
  return `${then.getDate()} ${month}${year} ${time}`;
}
const WHO = { you: "You", former: "Former member", unknown: "Someone" };
/** One Last update cell. `undefined` is not known; null is no change yet. */
function lastUpdate(
  change: HomeLastChange | null | undefined,
  nothing: string,
  now: Date,
  pending: boolean,
) {
  if (!change) {
    const who = pending
      ? loadingProjects
      : change === null
        ? nothing
        : "Last update unavailable";
    return { who, sep: "", when: "", line: who };
  }
  const who = change.who === "member" ? change.name : WHO[change.who];
  const when = changedWhen(change.at, now);
  return { who, sep: "\u00a0·\u00a0", when, line: `${who} · ${when}` };
}
function changeTime(change: HomeLastChange | null | undefined) {
  const time = change ? Date.parse(change.at) : NaN;
  return Number.isFinite(time) ? time : -Infinity;
}

const GROUPS = ["Producer", "Editor", "Researcher", "Viewer"] as const;

export function veraHomeValues(
  input: HomeInput,
): Omit<LiftedVeraHomeProps, "firstProject" | "accessPanel" | "seenLegend"> {
  const ready = input.status === "ready";
  const now = input.now ?? new Date();
  const query = input.query.trim().toLowerCase();
  // Leave room for a prior-year timestamp and its activity indicator.
  const activityColumns =
    "repeat(2,minmax(var(--home-activity-min,184px),1fr))";
  const cols = input.compact
    ? `minmax(0,1.2fr) 118px ${activityColumns} 158px 28px`
    : `minmax(140px,1.2fr) 140px ${activityColumns} minmax(158px,278px) 28px`;
  const grid =
    "display:grid;grid-template-columns:" +
    cols +
    ";gap:14px;align-items:center;";
  const rowStyle =
    "position:relative;" +
    grid +
    "padding:13px 14px;border-top:1px solid #262b33";
  const authoringGate = input.authoringGated ?? input.own?.authoringGated;
  const gated = authoringGate === true;
  const activity = new Map(
    input.own?.projects.map((row) => [row.projectId, row]),
  );
  const applied =
    input.sortActivity === undefined ? input.own : input.sortActivity;
  const sortActivity =
    applied === input.own
      ? activity
      : new Map(applied?.projects.map((row) => [row.projectId, row]));
  // Apply the activity together, but honor an access restriction immediately.
  const sortByAuthoring =
    authoringGate === false && applied?.authoringGated === false;
  const matching = input.projects.filter(
    (p) =>
      !query || (p.name + " " + p.description).toLowerCase().includes(query),
  );
  const rows = ready
    ? matching
        .map((project) => {
          const resolved = input.openingMode?.(project);
          const otherProject = isOtherProject(project);
          const own = otherProject ? undefined : activity.get(project.id);
          const previous = otherProject
            ? undefined
            : sortActivity.get(project.id);
          const updated = Math.max(
            changeTime(previous?.researchLastChange),
            changeTime(
              sortByAuthoring ? previous?.authoringLastChange : undefined,
            ),
          );
          return { project, otherProject, own, updated, resolved };
        })
        .filter(({ resolved }) => !resolved || resolved.status === "ready")
        .sort(
          (a, b) =>
            Number(a.otherProject) - Number(b.otherProject) ||
            (input.sort === "updated" ? b.updated - a.updated : 0) ||
            a.project.name.localeCompare(b.project.name) ||
            a.project.id.localeCompare(b.project.id),
        )
        .map(({ project: p, otherProject, own, resolved }) => {
          const roster = input.rosters?.get(p.id);
          // A count in the authorized project summary is not a roster or a role breakdown.
          const members =
            roster?.status === "ready" ? roster.members : undefined;
          const by = GROUPS.map((group) => ({
            group,
            members: (members ?? [])
              .filter((m) => ROLE[m.role] === group)
              .sort(
                (a, b) =>
                  Number(b.role === "owner") - Number(a.role === "owner") ||
                  a.displayName.localeCompare(b.displayName),
              ),
          }));
          const writers = [...by[0]!.members, ...by[1]!.members].map((m) => ({
            i: initials(m.displayName),
          }));
          const researchers = by[2]!.members.length;
          const viewers = by[3]!.members.length;
          const readerCount = researchers + viewers;
          const breakdown = [
            researchers
              ? researchers + " Researcher" + (researchers === 1 ? "" : "s")
              : "",
            viewers ? viewers + " Viewer" + (viewers === 1 ? "" : "s") : "",
          ]
            .filter(Boolean)
            .join(", ");
          const count =
            p.memberCount + (p.memberCount === 1 ? " member" : " members");
          const rosterStatus =
            roster?.status === "loading"
              ? "Loading roster…"
              : "Roster unavailable";
          const tipOn = input.tooltip === p.id;
          const membershipRole = p.administratorAccess
            ? p.administratorAccess.membershipRole
            : p.currentUserRole;
          const pending =
            !otherProject && !own && input.activityPending === true;
          const opensIn = (
            resolved?.status === "ready"
              ? resolved.mode === "authoring"
              : !gated && own?.opensIn === "authoring"
          )
            ? "Authoring"
            : "Research";
          const rNew = own?.researchUpdated === true;
          const research = lastUpdate(
            own?.researchLastChange,
            "Nothing logged yet",
            now,
            pending,
          );
          const authoring = lastUpdate(
            own?.authoringLastChange,
            "No script yet",
            now,
            pending,
          );
          const aNew = !gated && own?.authoringUpdated === true;
          return {
            id: p.id,
            released: Boolean(p.release),
            releaseLabel: p.release ? "Released " + releaseDate(p.release) : "",
            menu: input.renderMenu?.(p),
            href: `/p/${p.id}/${opensIn.toLowerCase()}`,
            name: p.name,
            desc: p.description || "No description",
            role:
              membershipRole === null ? "Not a member" : ROLE[membershipRole],
            owner: membershipRole === "owner",
            opensLabel: "Opens in " + opensIn,
            aria:
              "Open " +
              p.name +
              " in " +
              opensIn +
              ". Research: " +
              research.line +
              (rNew ? ", new" : "") +
              ". Authoring: " +
              (gated
                ? "not available yet"
                : authoring.line + (aNew ? ", new" : "")) +
              ".",
            open: (event) => {
              event.preventDefault();
              input.onOpen(p.id);
            },
            rNew,
            rSeen: !rNew,
            rWho: research.who,
            rLine: research.line,
            rSep: research.sep,
            rWhen: research.when,
            aNA: gated,
            aNew,
            aSeen: !gated && !aNew,
            aLine: gated ? undefined : authoring.line,
            aWho: gated ? "" : authoring.who,
            aSep: gated ? "" : authoring.sep,
            aWhen: gated ? "" : authoring.when,
            rowStyle,
            writers,
            hasReaders: !members || readerCount > 0,
            readers: members
              ? "+" + readerCount + (input.compact ? "" : " · " + breakdown)
              : count + " · " + rosterStatus,
            memAria:
              "Members of " +
              p.name +
              ": " +
              (members
                ? writers.length + " can write, " + readerCount + " more"
                : count + ". " + rosterStatus),
            tipId: tipOn ? "memtip-" + p.id : undefined,
            tipOn,
            tipGroups: members
              ? by
                  .filter((g) => g.members.length)
                  .map((g) => ({
                    k: g.group + "s · " + g.members.length,
                    names: g.members
                      .map(
                        (m) =>
                          m.displayName +
                          (m.role === "owner" ? " (owner)" : "") +
                          (m.userId === input.userId ? " (you)" : ""),
                      )
                      .join(", "),
                  }))
              : [{ k: count, names: rosterStatus }],
            memCellStyle:
              "position:relative;z-index:" +
              (tipOn ? 4 : 2) +
              ";min-width:0;display:flex",
            memIn: () => input.onTooltip(p.id),
            memOut: () => input.onTooltip(null),
            memClick: () => input.onTooltip(p.id),
            memKey: (event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                input.onTooltip(null);
              }
            },
          } satisfies LiftedVeraHomeProps["rows"][number];
        })
    : [];
  return {
    addedOn: false,
    addedTitle: "",
    addedCan: "",
    openAdded: undefined,
    dismissAdded: undefined,
    homeList: ready && input.projects.length > 0,
    homeEmpty: ready && input.projects.length === 0,
    homeFailed: input.status === "failed",
    homeOffline: input.status === "offline",
    showTools: input.projects.length >= 8,
    q: input.query,
    setQ: (e) => input.onQuery(e.currentTarget.value),
    sort: input.sort,
    setSort: (e) =>
      input.onSort(e.currentTarget.value === "name" ? "name" : "updated"),
    clearQ: () => input.onQuery(""),
    noMatch: Boolean(query && !matching.length),
    retryHome: () => input.onRetry(),
    rows,
    headRowStyle:
      grid +
      "padding:9px 14px;background:#161920;border-radius:8px 8px 0 0;font:600 10.5px/1.4 Inter,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#8d949e",
  };
}
