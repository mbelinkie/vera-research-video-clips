/** Research mount of the r7 shell, matching Timeline #1993 (0670d5e4).
 * Only the Research-owned first slice is writable. No sample project data.
 */
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { dialogTabStops, moveMenuFocus } from "./dialog-focus.ts";
import { useHelpScreen, useHelpWidth } from "./help/help-state.ts";
import type {
  ProjectRole,
  ProjectSourceCaptions,
  ProjectSummary,
} from "@research-video/contracts";
import {
  canEditSourceCaptions,
  createSourceCaptionsCommand,
  readSourceCaptions,
  saveSourceCaptions,
  type SourceCaptionsCommand,
  type SourceCaptionsScope,
} from "./project-source-captions-settings.ts";
import { ProjectAuthoringSettingCards } from "./project-authoring-setting-cards.tsx";
import { ProjectPaidServiceSettings } from "./project-paid-service-cards.tsx";
import { ProjectKeywordsCard } from "./project-keywords-card.tsx";
import { ProjectRightsBasisCard } from "./project-rights-basis-card.tsx";
import { ProjectNameCard } from "./project-name-card.tsx";
import { ProjectCountdownCard } from "./project-countdown-card.tsx";
import { ProjectDescriptionCard } from "./project-description-card.tsx";
import { fill } from "./lifted/lift-runtime.generated.tsx";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";

type CardSpec = readonly [
  id: string,
  label: string,
  reason: string,
  later?: boolean,
  /** The navigation's shorter name, where the design has one. */
  nav?: string,
];
type SectionSpec = {
  id: string;
  label: string;
  access: string;
  about: string;
  cards: readonly CardSpec[];
  subs?: readonly string[];
};
const notYet = "You can’t change this here yet.";
export const R7_SECTIONS: readonly SectionSpec[] = [
  {
    id: "members",
    label: "Members",
    access: "View: everyone · Manage: Producers",
    about: "",
    cards: [],
  },
  {
    id: "general",
    label: "General",
    access: "Name, description, rights",
    about: "Name, description, rights basis.",
    cards: [
      ["name", "Project name", ""],
      ["desc", "Description", ""],
      ["rights", "Rights basis", ""],
    ],
  },
  {
    id: "paid",
    label: "Paid services",
    access: "Who may spend, monthly limit",
    about: "What this project may spend money on, and who can.",
    subs: ["svc-asr", "svc-mt", "svc-tts", "limit", "transcripts"],
    cards: [
      ["svc-asr", "Online transcription", ""],
      ["svc-mt", "Online translation", ""],
      ["svc-tts", "Narration voices", ""],
      ["limit", "Monthly limit", ""],
      ["transcripts", "Transcripts", ""],
    ],
  },
  {
    id: "script",
    label: "Research & script",
    access: "Timing on each setting",
    about:
      "What people see while they research and write. Each setting says when a change shows up.",
    subs: ["keywords", "presenter", "pace", "cutwarn"],
    cards: [
      ["keywords", "Keywords", ""],
      ["presenter", "Presenter image", notYet],
      ["pace", "Narration pace", ""],
      [
        "cutwarn",
        "B-roll cut warnings",
        "Will warn when a chosen B-roll range comes close to a cut inside its source clip, and can slide the range clear of the cut.",
        true,
      ],
    ],
  },
  {
    id: "video",
    label: "Video & audio",
    access: "Applies from the next build",
    about:
      "How the built video looks and sounds in DaVinci Resolve. Nothing here changes the script.",
    subs: [
      "fmt",
      "voice",
      "trlist",
      "trans",
      "tpl",
      "wot",
      "images",
      "bars",
      "grade",
      "color",
    ],
    cards: [
      ["fmt", "Video format", notYet],
      ["voice", "Narrator voice", notYet],
      ["trlist", "Transitions", notYet],
      ["trans", "Default transitions", notYet],
      ["tpl", "Graphics templates", notYet],
      [
        "tplfile",
        "Add a template from a file",
        "Will install a template file (.setting or .drfx) into Resolve, so it appears in the lists above.",
        true,
      ],
      ["wot", "Wall of Text countdown", ""],
      ["images", "Images", "How stills behave when nothing else sets it."],
      ["still", "Still length", ""],
      ["motion", "Image motion", ""],
      ["bg", "Background behind images", ""],
      ["bars", "Hide black bars in footage", "", false, "Hide black bars"],
      [
        "grade",
        "Grade and framing per recording",
        "When presenter footage arrives, each recording will get its own color grade and its own Wide and Tight framing, set when it’s brought in. Recordings from the same shoot day start with the same settings.",
        true,
        "Grade and framing",
      ],
      [
        "color",
        "Color conversion",
        "Will set how camera footage’s color is converted for the timeline.",
        true,
      ],
    ],
  },
  {
    id: "delivery",
    label: "Delivery",
    access: "Drive uploads, render presets",
    about: "Where optional Drive uploads from Build go.",
    subs: ["drive", "presets"],
    cards: [
      ["drive", "Drive uploads", notYet],
      ["presets", "Render presets", notYet],
    ],
  },
];
/** One read serves several cards, so the first of them draws the rest. */
const drawnWithAnother: ReadonlySet<string> = new Set([
  "svc-mt",
  "svc-tts",
  "limit",
  "motion",
  "bg",
  "bars",
]);
const roleName: Record<ProjectRole, string> = {
  owner: "Producer · Owner",
  administrator: "Producer",
  editor: "Editor",
  researcher: "Researcher",
  viewer: "Viewer",
};

const choice = (preferred: boolean) =>
  preferred ? "Prefer source captions" : "Do not prefer source captions";

function SourceCaptionsCard({
  source,
  role,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole;
}) {
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const active = useRef<SourceCaptionsScope | null>(null);
  const operation = useRef(false);
  const [current, setCurrent] = useState<ProjectSourceCaptions>();
  const [pending, setPending] = useState<SourceCaptionsCommand>();
  const [conflict, setConflict] = useState<boolean>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(true);
  const writable = canEditSourceCaptions(role);
  const valid = (scope: SourceCaptionsScope) =>
    active.current === scope && scope.isCurrent() && !scope.signal.aborted;
  async function load(scope: SourceCaptionsScope) {
    setBusy(true);
    setError(undefined);
    try {
      const value = await readSourceCaptions(scope);
      if (valid(scope)) setCurrent(value);
    } catch (cause) {
      if (valid(scope))
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not read the captions preference.",
        );
    } finally {
      if (valid(scope)) setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const scope: SourceCaptionsScope = {
      projectId: source.projectId,
      auth: {
        ...source.auth,
        onUnavailable: (reason) =>
          latest.current.source.auth.onUnavailable?.(reason),
      },
      signal: controller.signal,
      isCurrent: () =>
        latest.current.source.projectId === source.projectId &&
        latest.current.source.selfUserId === source.selfUserId &&
        latest.current.source.auth.authorization ===
          source.auth.authorization &&
        latest.current.source.auth.csrfToken === source.auth.csrfToken &&
        (latest.current.source.isCurrent?.() ?? true),
      currentRole: () => latest.current.role,
    };
    active.current = scope;
    void load(scope);
    return () => {
      controller.abort();
      active.current = null;
    };
    // The gear is keyed by project, account, auth and role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save(command: SourceCaptionsCommand) {
    const scope = active.current;
    if (
      !scope ||
      !valid(scope) ||
      operation.current ||
      !canEditSourceCaptions(scope.currentRole())
    )
      return;
    operation.current = true;
    setBusy(true);
    setPending(command);
    setError(undefined);
    setSaved(false);
    setConflict(undefined);
    try {
      const result = await saveSourceCaptions(scope, command);
      if (!valid(scope)) return;
      setCurrent(result.current);
      setPending(undefined);
      if (result.kind === "conflict") setConflict(command.request.preferred);
      else setSaved(true);
    } catch (cause) {
      if (valid(scope))
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not confirm the captions preference.",
        );
    } finally {
      operation.current = false;
      if (valid(scope)) setBusy(false);
    }
  }
  function apply(preferred: boolean) {
    const scope = active.current;
    if (
      !scope ||
      !current ||
      !valid(scope) ||
      operation.current ||
      !canEditSourceCaptions(scope.currentRole())
    )
      return;
    void save(
      createSourceCaptionsCommand(
        scope,
        current,
        preferred,
        crypto.randomUUID(),
      ),
    );
  }
  return (
    <section className="ps-card" data-sub="transcripts" tabIndex={-1}>
      <span className="ps-title">Transcripts</span>
      <span className="ps-note">The order VERA tries for every source:</span>
      <span className="ps-order">
        Captions that come with the source → free transcription on this computer
        → paid online (if allowed above)
      </span>
      {current && (
        <label className="ps-choice">
          <input
            type="checkbox"
            className="ps-flush"
            checked={current?.preferred ?? false}
            disabled={
              !current ||
              !writable ||
              busy ||
              !!pending ||
              conflict !== undefined
            }
            aria-description={
              !writable
                ? "Only Producers can change project settings."
                : busy
                  ? "Wait for the current operation to finish."
                  : pending
                    ? "Retry or resolve the pending save first."
                    : conflict !== undefined
                      ? "Resolve the conflicting change first."
                      : undefined
            }
            onChange={(event) => apply(event.currentTarget.checked)}
          />
          Prefer captions that come with the source
        </label>
      )}
      <span className="ps-note">
        When a source comes with captions, VERA reads them first if this is
        enabled.
      </span>
      {!writable && (
        <span className="ps-note">
          Only Producers can change project settings.
        </span>
      )}
      {busy && (
        <span role="status" className="ps-note">
          {current ? "Saving…" : "Reading captions preference…"}
        </span>
      )}
      {saved && (
        <span role="status" className="ps-saved">
          Saved · {current && choice(current.preferred)}
        </span>
      )}
      {error && (
        <div role="alert" className="ps-failed">
          <span>{error}</span>
          {pending ? (
            <>
              <span>
                Could not confirm the save. Retry the same change or reopen
                settings to read the current value.
              </span>
              {writable && (
                <button
                  className="ps-btn ps-start"
                  disabled={busy}
                  aria-description={
                    busy
                      ? "Wait for the current operation to finish."
                      : undefined
                  }
                  onClick={() => void save(pending)}
                >
                  Retry save
                </button>
              )}
            </>
          ) : (
            <button
              className="ps-btn ps-start"
              disabled={busy}
              aria-description={
                busy ? "Wait for the current operation to finish." : undefined
              }
              onClick={() => {
                if (active.current) void load(active.current);
              }}
            >
              Retry read
            </button>
          )}
        </div>
      )}
      {conflict !== undefined && (
        <div className="ps-conflict" role="alert">
          <span className="ps-conflict-title">Changed by another session</span>
          <span>
            Current: {current && choice(current.preferred)}. Your change:{" "}
            {choice(conflict)}.
          </span>
          <div className="ps-actions">
            <button className="ps-btn" onClick={() => setConflict(undefined)}>
              Keep current
            </button>
            {writable && (
              <button
                className="ps-btn ps-btn-gold"
                onClick={() => apply(conflict)}
              >
                Apply again
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** Unconnected cards never present invented current values, nor permit writes.
 * Labels/actions are from the merged r7 sections, not new Research operations. */
function UnavailableControls({
  id,
  role,
  reason,
}: {
  id: string;
  role: ProjectRole | undefined;
  reason: string;
}) {
  const writable = canEditSourceCaptions(role);
  const button = (label: string) => (
    <button
      type="button"
      className="ps-btn ps-start"
      disabled
      aria-description={reason}
    >
      {label}
    </button>
  );
  const input = (label: string, type = "text") => (
    <label className="ps-field">
      <span className="ps-label">{label}</span>
      <input
        className={type === "number" ? "ps-number" : "ps-text"}
        type={type}
        disabled
        aria-description={reason}
        aria-label={label}
      />
    </label>
  );
  const select = (label: string) => (
    <label className="ps-field">
      <span className="ps-label">{label}</span>
      <select
        className="ps-select"
        disabled
        aria-description={reason}
        aria-label={label}
      >
        <option>Unavailable</option>
      </select>
    </label>
  );
  const check = (label: string) => (
    <label className="ps-choice">
      <input type="checkbox" disabled aria-description={reason} />
      {label}
    </label>
  );
  const radio = (label: string) => (
    <label className="ps-choice">
      <input type="radio" disabled aria-description={reason} />
      {label}
    </label>
  );
  switch (id) {
    case "presenter":
      return writable && button("Upload image…");
    case "cutwarn":
      return (
        <div className="ps-row">
          {input("Warn within frames of a cut", "number")}
          {check("Slide the range automatically")}
          {input("Frames of a cut", "number")}
        </div>
      );
    case "fmt":
      return (
        <div className="ps-formats">
          {select("Frame rate")}
          {select("Resolution")}
          {select("Audio sample rate")}
        </div>
      );
    case "voice":
      return (
        <div className="ps-row">
          {select("Narrator voice")}
          {button("▶ Play sample")}
        </div>
      );
    case "trlist":
    case "presets":
      return (
        writable && (
          <div className="ps-actions">
            {button("Check Resolve again")}
            {button("Add from Resolve…")}
          </div>
        )
      );
    case "trans":
      return (
        <div className="ps-stack">
          {["Presenter → B-roll", "B-roll → Presenter", "B-roll → B-roll"].map(
            (label) => (
              <div className="ps-row" key={label}>
                {select("Default transition, " + label)}
                {input("Duration in frames, " + label, "number")}
              </div>
            ),
          )}
          {writable && button("Apply to all three")}
        </div>
      );
    case "tpl":
      return (
        <div className="ps-stack">
          {writable && button("Check Resolve again")}
          {select("Quote box")}
          {select("Lower third")}
        </div>
      );
    case "tplfile":
      return button("Add from file…");
    case "grade":
      return button("Set up recordings…");
    case "color":
      return select("Camera color");
    case "drive":
      return writable && button("Connect Google Drive…");
    default:
      return null;
  }
}

export function ResearchSettingsR7({
  source,
  role,
  members,
  producerNames = [],
  onClose,
  onEscape,
  onProjectSaved,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
  members: ReactNode;
  producerNames?: readonly string[];
  onClose: () => void;
  /** Returns true when Escape closed something inside the panel instead. */
  onEscape?: (() => boolean) | undefined;
  onProjectSaved: (summary: ProjectSummary) => void;
}) {
  const [sectionId, setSection] = useState(
    source.initialKeywords ? "script" : "members",
  );
  const [sub, setSub] = useState<{ id: string } | undefined>(
    source.initialKeywords ? { id: "keywords" } : undefined,
  );
  const dialog = useRef<HTMLDivElement>(null);
  useHelpScreen(
    sectionId === "members"
      ? "settings-members"
      : sectionId === "script" && (!sub || sub.id === "keywords")
        ? "settings-keywords"
        : "settings",
    3,
    { ref: dialog, after: "[data-set-close]" },
  );
  const body = useRef<HTMLDivElement>(null);
  const section =
    R7_SECTIONS.find((item) => item.id === sectionId) ?? R7_SECTIONS[0]!;
  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>("[data-set-close]")?.focus();
  }, []);
  useEffect(() => {
    if (!body.current) return;
    body.current.scrollTop = 0;
    if (sub) {
      const card = body.current.querySelector<HTMLElement>(
        `[data-sub="${sub.id}"]`,
      );
      card?.scrollIntoView?.({ block: "start" });
      card?.focus({ preventScroll: true });
    }
  }, [sectionId, sub]);
  const registry = useContext(ProjectDraftContext);
  function show(id: string, card?: string) {
    if (id !== sectionId) registry?.retainForNavigation("settings:");
    setSection(id);
    setSub(card ? { id: card } : undefined);
    if (card) return;
    // Members is the design's own scrolling pane, in place of this panel's body.
    const pane =
      body.current ??
      dialog.current?.querySelector<HTMLElement>('[data-scroll="1"]:not(nav)');
    if (pane) pane.scrollTop = 0;
  }
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      // Help is read beside this window (#840): its keys are its own, and Tab
      // goes through both.
      const help = document.querySelector<HTMLElement>("[data-help-panel]");
      if (event.key === "Escape") {
        if (
          help?.contains(event.target as Node) ||
          (event.target instanceof Element &&
            event.target.closest('[data-help-btn][aria-expanded="true"]'))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const cancelCountdown =
          dialog.current?.querySelector<HTMLButtonElement>(
            "[data-wot-confirm]:not([hidden]) [data-wot-cancel]",
          );
        if (cancelCountdown) {
          cancelCountdown.click();
          return;
        }
        const cancelRights =
          dialog.current?.querySelector<HTMLButtonElement>("[data-rt-cancel]");
        if (cancelRights) {
          cancelRights.click();
          return;
        }
        const form = (event.target as Element | null)?.closest?.(
          "[data-kw-form]",
        );
        if (form) {
          const cancel =
            form.querySelector<HTMLButtonElement>("[data-kw-f-cancel]");
          if (cancel && !cancel.disabled) cancel.click();
        } else if (!onEscape?.()) onClose();
        return;
      }
      if (!dialog.current || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof HTMLElement && dialog.current.contains(target)) {
        const menu = target.closest<HTMLElement>("[data-mem-menu]");
        if (menu) moveMenuFocus(menu, event);
      }
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const areas = [dialog.current, help];
      const nodes = areas.flatMap((area) => (area ? dialogTabStops(area) : []));
      const focus = document.activeElement;
      const from =
        focus && areas.some((area) => area?.contains(focus))
          ? focus
          : areas[0]!;
      const next = event.shiftKey
        ? nodes.findLast((node) =>
            Boolean(from.compareDocumentPosition(node) & 2),
          )
        : nodes.find((node) => Boolean(from.compareDocumentPosition(node) & 4));
      if (next && focus === from && nodes.includes(from as HTMLElement)) return;
      event.preventDefault();
      (next ?? (event.shiftKey ? nodes.at(-1) : nodes[0]))?.focus();
    }
    document.addEventListener("keydown", keys, true);
    return () => document.removeEventListener("keydown", keys, true);
  }, [onClose, onEscape]);
  const besideHelp = useHelpWidth() > 0;
  return (
    <div className="ps-scrim">
      <div
        ref={dialog}
        className="ps-dialog"
        id="tl-settings"
        data-pop="settings"
        role="dialog"
        aria-modal={besideHelp ? undefined : "true"}
        aria-label={`Project settings · ${source.projectName}`}
        tabIndex={-1}
      >
        <div className="ps-dialog-head">
          <div className="ps-dialog-heading">
            <span className="ps-dialog-title" title={source.projectName}>
              {"Project settings · "}
              {fill(source.projectName)}
            </span>
            <span className="ps-about">
              {fill(
                (role && canEditSourceCaptions(role)
                  ? "Decisions for this project. Only Producers change them and manage members."
                  : "Decisions for this project. Only a Producer can change project settings.") +
                  " Your own preferences and this computer are in Your settings, under your name.",
              )}
            </span>
          </div>
          <span className="ps-role">
            {"You: "}
            {fill(
              source.veraAdministrator
                ? "Administrator" + (source.archived ? " · read only" : "")
                : role
                  ? roleName[role]
                  : "Read only",
            )}
          </span>
          <button
            type="button"
            className="ps-btn ps-close"
            data-set-close="1"
            onClick={onClose}
          >
            Close
          </button>
        </div>
        <div className="ps-columns">
          <nav className="ps-nav" aria-label="Settings">
            {R7_SECTIONS.map((item) => (
              <div className="ps-nav-group" key={item.id}>
                <button
                  type="button"
                  data-set-nav={item.id}
                  aria-current={sectionId === item.id}
                  className="ps-nav-section"
                  onClick={() => show(item.id)}
                >
                  <span className="ps-nav-label">{fill(item.label)}</span>
                  <span className="ps-nav-access">{fill(item.access)}</span>
                </button>
                {item.subs && (
                  <div className="ps-nav-subs">
                    {item.subs.map((id) => {
                      const card = item.cards.find((c) => c[0] === id)!;
                      return (
                        <button
                          type="button"
                          key={id}
                          className="ps-nav-sub"
                          data-set-sub={id}
                          onClick={() => show(item.id, id)}
                        >
                          <span>{fill(card[4] ?? card[1])}</span>
                          {card[3] && (
                            <span className="ps-nav-later">Later</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </nav>
          <ProjectPaidServiceSettings
            key={JSON.stringify([
              source.projectId,
              source.selfUserId,
              source.auth.authorization,
              source.auth.csrfToken,
              role,
            ])}
            source={source}
            role={role}
            visible={sectionId === "paid"}
          >
            {(paidServiceCards) =>
              sectionId === "members" ? (
                members
              ) : (
                <div className="ps-body" ref={body} data-set-body="1">
                  <div className="ps-heading">
                    <span className="ps-section">{section.label}</span>
                    <span className="ps-about">{section.about}</span>
                  </div>
                  {section.cards.map(([id, label, reason, deferred]) =>
                    id === "svc-asr" ? (
                      paidServiceCards
                    ) : id === "pace" || id === "still" ? (
                      <ProjectAuthoringSettingCards
                        key={JSON.stringify([
                          id,
                          source.projectId,
                          source.selfUserId,
                          source.auth.csrfToken,
                          source.authoringSettings,
                          role,
                        ])}
                        source={source}
                        role={role}
                        ids={
                          id === "pace"
                            ? ["pace"]
                            : ["still", "motion", "bg", "bars"]
                        }
                      />
                    ) : drawnWithAnother.has(id) ? null : id ===
                        "transcripts" && role ? (
                      <SourceCaptionsCard
                        key={source.projectId}
                        source={source}
                        role={role}
                      />
                    ) : id === "rights" && role ? (
                      <ProjectRightsBasisCard
                        key={`${id}:${source.projectId}`}
                        source={source}
                        role={role}
                        producerNames={producerNames}
                      />
                    ) : id === "keywords" ? (
                      <ProjectKeywordsCard
                        key={source.projectId}
                        source={source}
                        role={role}
                      />
                    ) : id === "name" ? (
                      <ProjectNameCard
                        key={source.projectId}
                        source={source}
                        role={role}
                        onSaved={onProjectSaved}
                      />
                    ) : id === "wot" ? (
                      <ProjectCountdownCard
                        key={JSON.stringify([
                          source.projectId,
                          source.selfUserId,
                          source.auth.authorization,
                          source.auth.csrfToken,
                          source.authoringAvailable,
                          source.archived,
                          role,
                        ])}
                        source={source}
                        role={role}
                      />
                    ) : id === "desc" ? (
                      <ProjectDescriptionCard
                        key={JSON.stringify([
                          source.projectId,
                          source.selfUserId,
                        ])}
                        source={source}
                        role={role}
                        onSaved={onProjectSaved}
                      />
                    ) : (
                      <section
                        key={id}
                        className="ps-card"
                        data-sub={id}
                        tabIndex={-1}
                      >
                        <div className="ps-head">
                          <span className="ps-title">{label}</span>
                          {deferred && <span className="ps-later">Later</span>}
                        </div>
                        <UnavailableControls
                          id={id}
                          role={role}
                          reason={
                            reason ||
                            "Unavailable until project membership is verified."
                          }
                        />
                        <span className="ps-note">
                          {reason ||
                            "Unavailable until project membership is verified."}
                        </span>
                      </section>
                    ),
                  )}
                </div>
              )
            }
          </ProjectPaidServiceSettings>
        </div>
      </div>
    </div>
  );
}
