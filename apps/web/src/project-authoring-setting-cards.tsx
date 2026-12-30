/** Project settings that Authoring stores: Narration pace, and how stills and
 * footage look. Words and limits are those of Authoring's own panel. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectRole } from "@research-video/contracts";
import { offReason, waitReason } from "./off-reason.ts";
import {
  AuthoringSettingsError,
  authoringDefaults,
  readAuthoringSettings,
  sameValue,
  saveAuthoringSetting,
  type AuthoringCommand,
  type AuthoringSetting,
  type AuthoringSettings,
  type AuthoringValue,
} from "./project-authoring-settings.ts";
import {
  canEditSourceCaptions,
  type SourceCaptionsScope,
} from "./project-source-captions-settings.ts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";

const nextBuild = " · applies from the next build";
const onlyProducers = "Only Producers can change project settings.";
const elsewhere = "Change this in Authoring, under Project settings.";
const notOpened =
  "Open this project in Authoring once. Then you can change this here.";

const cards = {
  pace: {
    title: "Narration pace",
    setting: "narrationPace",
    note: "Used to estimate runtime from spoken words. The estimate shows in the Authoring footer.",
    saved: "",
    label: (value: AuthoringValue<"narrationPace">) =>
      value.source === "measured"
        ? `${value.measured!.wordsPerMinute} words per minute, from footage`
        : `${value.manualWordsPerMinute} words per minute`,
  },
  still: {
    title: "Still length",
    setting: "visualOnlyStillDurationMs",
    note: "How long a still with no narration lasts when nothing else sets its length.",
    saved: nextBuild,
    label: (value: number) => `${value / 1000} seconds`,
  },
  motion: {
    title: "Image motion",
    setting: "imageMotionDefault",
    note: "Each visual can still override it.",
    saved: nextBuild,
    label: (value: AuthoringValue<"imageMotionDefault">) =>
      value.mode === "none" ? "None" : "Automatic zoom",
  },
  bg: {
    title: "Background behind images",
    setting: "imageBackground",
    note: "What fills the empty space when an image is shown whole.",
    saved: nextBuild,
    label: (value: AuthoringValue<"imageBackground">) =>
      value.mode === "solid"
        ? `Solid color ${value.color}`
        : value.mode === "blurred_copy"
          ? "Blurred copy of the image"
          : "Black",
  },
  bars: {
    title: "Hide black bars in footage",
    setting: "hideEncodedBars",
    note: "When a clip or still already has black bars, VERA zooms and centers it to fill the frame without stretching. It skips clips where the bars are unclear or change, a framing set on a clip wins, and the source media is never changed. Build results list the clips it changed and the ones it skipped. Off by default.",
    saved: nextBuild,
    label: (value: boolean) => (value ? "On" : "Off"),
  },
} as const satisfies Record<
  string,
  {
    title: string;
    setting: AuthoringSetting;
    note: string;
    saved: string;
    label: (value: never) => string;
  }
>;
export type AuthoringCard = keyof typeof cards;
type Value = AuthoringCommand["value"];

function NumberField({
  label,
  value,
  parse,
  refusal,
  problem,
  onSave,
}: {
  label: string;
  value: string;
  parse: (text: string) => number | undefined;
  refusal: string | undefined;
  problem: string;
  onSave: (value: number) => void;
}) {
  const [typed, setTyped] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  function commit() {
    if (typed === undefined || refusal) return;
    const next = parse(typed);
    setInvalid(next === undefined);
    if (next === undefined) return;
    setTyped(undefined);
    if (typed.trim() !== value) onSave(next);
  }
  return (
    <>
      <input
        className="ps-number"
        type="text"
        inputMode="decimal"
        aria-label={label}
        value={typed ?? value}
        disabled={!!refusal}
        aria-description={refusal}
        aria-invalid={invalid || undefined}
        onChange={(event) => {
          setTyped(event.currentTarget.value);
          setInvalid(false);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          commit();
        }}
      />
      {invalid && (
        <span role="alert" className="ps-note">
          {problem}
        </span>
      )}
    </>
  );
}

export function ProjectAuthoringSettingCards({
  source,
  role,
  ids,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
  ids: readonly AuthoringCard[];
}) {
  const here = source.authoringSettings === true;
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const scopeRef = useRef<SourceCaptionsScope | undefined>(undefined);
  const running = useRef(false);
  const [settings, setSettings] = useState<AuthoringSettings>();
  const [busy, setBusy] = useState(here);
  const [missing, setMissing] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [stillResetCount, setStillResetCount] = useState(0);
  const [saved, setSaved] = useState<AuthoringCard>();
  const [refused, setRefused] = useState<AuthoringCard>();
  /** Sent and not confirmed. The same command may be sent again. */
  const [unsure, setUnsure] = useState<{
    id: AuthoringCard;
    command: AuthoringCommand;
  }>();
  const [conflict, setConflict] = useState<{
    id: AuthoringCard;
    value: Value;
  }>();
  const valid = (scope: SourceCaptionsScope) =>
    scopeRef.current === scope && !scope.signal.aborted && scope.isCurrent();

  async function load(scope: SourceCaptionsScope) {
    if (!valid(scope) || running.current) return;
    running.current = true;
    setBusy(true);
    setReadFailed(false);
    setMissing(false);
    try {
      const current = await readAuthoringSettings(scope);
      if (valid(scope)) {
        setSettings(current);
        setUnsure(undefined);
      }
    } catch (cause) {
      if (valid(scope)) {
        setSettings(undefined);
        if (cause instanceof AuthoringSettingsError && cause.status === 404)
          setMissing(true);
        else setReadFailed(true);
      }
    } finally {
      if (valid(scope)) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    if (!here) return;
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
        latest.current.source.auth.csrfToken === source.auth.csrfToken &&
        latest.current.role === role &&
        (latest.current.source.isCurrent?.() ?? true),
      currentRole: () => latest.current.role,
    };
    scopeRef.current = scope;
    void load(scope);
    return () => {
      controller.abort();
      scopeRef.current = undefined;
      running.current = false;
    };
    // The parent keys this component by project, person, session and role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function send(id: AuthoringCard, command: AuthoringCommand) {
    const scope = scopeRef.current;
    if (!scope || !valid(scope) || running.current) return;
    running.current = true;
    setBusy(true);
    setSaved(undefined);
    setRefused(undefined);
    setConflict(undefined);
    try {
      const result = await saveAuthoringSetting(scope, command);
      if (!valid(scope)) return;
      if (result.current) setSettings(result.current);
      setUnsure(result.kind === "unknown" ? { id, command } : undefined);
      if (result.kind === "saved") setSaved(id);
      if (result.kind === "conflict") setConflict({ id, value: command.value });
    } catch {
      if (valid(scope)) {
        setUnsure(undefined);
        setRefused(id);
      }
    } finally {
      if (valid(scope)) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  function save(id: AuthoringCard, value: Value) {
    if (!settings) return;
    const setting = cards[id].setting;
    if (sameValue(settings.saved[setting], value)) {
      setConflict(undefined);
      return;
    }
    void send(id, {
      setting,
      value,
      baseSettingsRevision: settings.revision,
      clientMutationId: crypto.randomUUID(),
    });
  }

  const producer = canEditSourceCaptions(role);
  const refusal = offReason(
    [!here, elsewhere],
    [!producer, onlyProducers],
    [missing, notOpened],
    [!settings && !busy, "Read the current settings first."],
    [busy, waitReason],
    [unsure, "Try the unconfirmed change again first."],
    [conflict, "Resolve the conflicting change first."],
  );
  function value<K extends AuthoringSetting>(
    setting: K,
  ): AuthoringValue<K> | undefined {
    return settings
      ? (settings.saved[setting] ?? authoringDefaults[setting])
      : undefined;
  }
  const radio = (
    id: AuthoringCard,
    label: string,
    checked: boolean,
    next: Value,
    off = refusal,
  ) => (
    <label className="ps-choice">
      <input
        type="radio"
        name={`ps-${id}`}
        checked={checked}
        disabled={!!off}
        aria-description={off}
        onChange={() => save(id, next)}
      />
      {label}
    </label>
  );

  function controls(id: AuthoringCard): ReactNode {
    switch (id) {
      case "pace": {
        const pace = value("narrationPace");
        const measured = pace?.source === "measured";
        return (
          <div className="ps-stack">
            <div className="ps-row">
              {radio("pace", "Manual pace", !!pace && !measured, {
                ...(pace ?? authoringDefaults.narrationPace),
                source: "manual",
              })}
              <NumberField
                label="Manual narration pace, words per minute"
                value={pace ? String(pace.manualWordsPerMinute) : ""}
                refusal={refusal}
                problem="Enter a whole number from 60 to 260 words per minute."
                parse={(text) => {
                  const next = Number(text);
                  return /^\s*\d+\s*$/u.test(text) && next >= 60 && next <= 260
                    ? next
                    : undefined;
                }}
                onSave={(manualWordsPerMinute) =>
                  pace && save("pace", { ...pace, manualWordsPerMinute })
                }
              />
              <span className="ps-note">words per minute</span>
            </div>
            {radio(
              "pace",
              "Calculate from footage",
              measured,
              {
                ...(pace ?? authoringDefaults.narrationPace),
                source: "measured",
              },
              refusal ??
                (pace?.measured
                  ? undefined
                  : "Choose a speech sample in Authoring first."),
            )}
            {here && producer && pace && !pace.measured && (
              <span className="ps-note">
                To calculate it from footage, choose a speech sample in
                Authoring.
              </span>
            )}
            {pace && (
              <span className="ps-note">
                Pace in use:{" "}
                {measured
                  ? `${pace.measured!.wordsPerMinute} wpm · measured from footage`
                  : `${pace.manualWordsPerMinute} wpm · manual`}
              </span>
            )}
          </div>
        );
      }
      case "still": {
        const still = value("visualOnlyStillDurationMs");
        return (
          <div className="ps-row">
            <span className="ps-label">Lasts</span>
            <NumberField
              key={stillResetCount}
              label="Still length in seconds"
              value={still === undefined ? "" : String(still / 1000)}
              refusal={refusal}
              problem="Enter a length from 1 to 30 seconds."
              parse={(text) => {
                const next = text.trim() ? Number(text) : NaN;
                return next >= 1 && next <= 30
                  ? Math.round(next * 1000)
                  : undefined;
              }}
              onSave={(next) => save("still", next)}
            />
            <span className="ps-note">seconds</span>
          </div>
        );
      }
      case "motion": {
        const motion = value("imageMotionDefault");
        return (
          <div
            className="ps-radios"
            role="radiogroup"
            aria-label="Image motion"
          >
            {radio(
              "motion",
              "Automatic zoom (default)",
              !!motion && motion.mode !== "none",
              null,
            )}
            {radio("motion", "None", motion?.mode === "none", { mode: "none" })}
          </div>
        );
      }
      case "bg": {
        const background = value("imageBackground");
        const color =
          background?.mode === "solid" ? background.color : "#2f353e";
        return (
          <div
            className="ps-radios"
            role="radiogroup"
            aria-label="Background behind images"
          >
            {radio("bg", "Black (default)", background?.mode === "black", {
              mode: "black",
            })}
            {radio(
              "bg",
              "Blurred copy of the image",
              background?.mode === "blurred_copy",
              { mode: "blurred_copy" },
            )}
            <span className="ps-row">
              {radio("bg", "Solid color", background?.mode === "solid", {
                mode: "solid",
                color,
              })}
              <ColorField
                key={color}
                color={color}
                refusal={offReason(
                  [refusal, refusal!],
                  [
                    background?.mode !== "solid",
                    "Choose Solid color before picking the color.",
                  ],
                )}
                onSave={(next) => save("bg", { mode: "solid", color: next })}
              />
            </span>
          </div>
        );
      }
      case "bars":
        return null;
    }
  }

  return (
    <>
      {ids.map((id) => {
        const card = cards[id];
        const current = value(card.setting);
        // Each card's label takes its own setting's value.
        const label = card.label as (value: unknown) => string;
        const title =
          id === "bars" ? (
            <label className="ps-choice">
              <input
                type="checkbox"
                checked={current === true}
                disabled={!!refusal}
                aria-description={refusal}
                onChange={(event) => save("bars", event.currentTarget.checked)}
              />
              <span className="ps-title">{card.title}</span>
            </label>
          ) : (
            <span className="ps-title">{card.title}</span>
          );
        const canReset =
          here &&
          producer &&
          id !== "pace" &&
          current !== undefined &&
          !sameValue(current, authoringDefaults[card.setting]);
        return (
          <section key={id} className="ps-card" data-sub={id} tabIndex={-1}>
            <div className="ps-card-head">
              {title}
              {canReset && (
                <button
                  type="button"
                  className="ps-btn"
                  aria-label={`Reset ${card.title.toLowerCase()} to default`}
                  disabled={!!refusal}
                  aria-description={refusal}
                  onClick={() => {
                    if (id === "still")
                      setStillResetCount((count) => count + 1);
                    save(id, null);
                  }}
                >
                  Reset to default
                </button>
              )}
            </div>
            {controls(id)}
            <span className="ps-note">{card.note}</span>
            {busy && !settings && id === ids[0] && (
              <span role="status" className="ps-note">
                Reading Authoring’s settings…
              </span>
            )}
            {saved === id && current !== undefined && (
              <span role="status" className="ps-saved">
                Saved · {label(current)}
                {card.saved}
              </span>
            )}
            {readFailed && id === ids[0] && (
              <div role="alert" className="ps-failed">
                <span>Could not read these settings from Authoring.</span>
                <button
                  type="button"
                  className="ps-btn ps-start"
                  onClick={() => {
                    if (scopeRef.current) void load(scopeRef.current);
                  }}
                >
                  Retry read
                </button>
              </div>
            )}
            {refused === id && (
              <div role="alert" className="ps-failed">
                <span>The change wasn’t saved. Authoring refused it.</span>
              </div>
            )}
            {unsure?.id === id && (
              <div role="alert" className="ps-failed">
                <span>
                  VERA didn’t confirm the change. It may or may not be saved.
                  Try again to find out.
                </span>
                <button
                  type="button"
                  className="ps-btn ps-start"
                  disabled={busy}
                  aria-description={offReason([busy, waitReason])}
                  onClick={() => void send(id, unsure.command)}
                >
                  Try again
                </button>
              </div>
            )}
            {conflict?.id === id && current !== undefined && (
              <div role="alert" className="ps-conflict">
                <span className="ps-conflict-title">
                  Changed by another session
                </span>
                <span>
                  Current: {label(current)}. Your change:{" "}
                  {label(conflict.value ?? authoringDefaults[card.setting])}.
                </span>
                <div className="ps-actions">
                  <button
                    type="button"
                    className="ps-btn"
                    onClick={() => setConflict(undefined)}
                  >
                    Keep current
                  </button>
                  {producer && (
                    <button
                      type="button"
                      className="ps-btn ps-btn-gold"
                      onClick={() => save(id, conflict.value)}
                    >
                      Apply again
                    </button>
                  )}
                </div>
              </div>
            )}
            {(!here || !producer || missing) && (
              <span className="ps-note">{refusal}</span>
            )}
          </section>
        );
      })}
    </>
  );
}

/** A color well reports every shade passed on the way. Only the last is saved. */
function ColorField({
  color,
  refusal,
  onSave,
}: {
  color: string;
  refusal: string | undefined;
  onSave: (color: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const save = useRef(onSave);
  save.current = onSave;
  useEffect(() => {
    const node = input.current;
    const picked = () => {
      if (node && /^#[0-9a-f]{6}$/u.test(node.value)) save.current(node.value);
    };
    // React's onChange is the browser's "input" event, which fires on the way.
    node?.addEventListener("change", picked);
    return () => node?.removeEventListener("change", picked);
  }, []);
  return (
    <input
      ref={input}
      type="color"
      aria-label="Solid background color"
      defaultValue={color}
      disabled={!!refusal}
      aria-description={refusal}
    />
  );
}
