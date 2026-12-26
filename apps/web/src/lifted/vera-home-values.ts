import type { ReactNode } from "react";
import { releaseDateLabel, releaseDay } from "../project-release.ts";
import type { ProjectSummary, ProjectRole } from "@research-video/contracts";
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
  | "state"
>;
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
type HomeInput = {
  projects: readonly HomeProject[];
  status: HomeStatus;
  compact: boolean;
  query: string;
  sort: HomeSort;
  rosters?: ReadonlyMap<string, HomeRoster>;
  /** The signed-in member, marked "(you)" in the Members popup. */
  userId?: string | undefined;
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
const GROUPS = ["Producer", "Editor", "Researcher", "Viewer"] as const;

export function veraHomeValues(
  input: HomeInput,
): Omit<LiftedVeraHomeProps, "firstProject" | "accessPanel" | "seenLegend"> {
  const ready = input.status === "ready";
  const query = input.query.trim().toLowerCase();
  const cols = input.compact
    ? "minmax(0,1.2fr) 118px minmax(0,1fr) minmax(0,1fr) 158px 28px"
    : "minmax(0,1.2fr) 140px minmax(0,1fr) minmax(0,1fr) 278px 28px";
  const grid =
    "display:grid;grid-template-columns:" +
    cols +
    ";gap:14px;align-items:center;";
  const rowStyle =
    "position:relative;" +
    grid +
    "padding:13px 14px;border-top:1px solid #262b33";
  const rows = ready
    ? input.projects
        .filter(
          (p) =>
            !query ||
            (p.name + " " + p.description).toLowerCase().includes(query),
        )
        .sort(
          (a, b) =>
            (input.sort === "updated"
              ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
              : 0) ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
        )
        .map((p) => {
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
          return {
            id: p.id,
            released: Boolean(p.release),
            releaseLabel: p.release
              ? "✓ Released " + releaseDateLabel(releaseDay(p.release))
              : "",
            menu: input.renderMenu?.(p),
            href: "#",
            name: p.name,
            desc: p.description || "No description",
            role: ROLE[p.currentUserRole],
            owner: p.currentUserRole === "owner",
            opensLabel: "Opens in Research",
            aria:
              "Open " +
              p.name +
              " in Research. Research: last update unavailable. Authoring: Coming later.",
            open: (event) => {
              event.preventDefault();
              input.onOpen(p.id);
            },
            rNew: false,
            rSeen: true,
            rWho: "Last update unavailable",
            rLine: "Last update unavailable",
            rSep: "",
            rWhen: "",
            // Reuse the muted text slot, not a fabricated activity timestamp
            // or the generated fixed legacy label. Seen tracking remains deferred.
            aNA: false,
            aNew: false,
            aSeen: true,
            aLine: "Coming later",
            aWho: "Coming later",
            aSep: "",
            aWhen: "",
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
    noMatch: Boolean(query && !rows.length),
    retryHome: () => input.onRetry(),
    rows,
    headRowStyle:
      grid +
      "padding:9px 14px;background:#161920;border-radius:8px 8px 0 0;font:600 10.5px/1.4 Inter,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#8d949e",
  };
}
