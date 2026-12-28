import { useEffect, useRef, useState } from "react";
import {
  ProjectRightsBasisSchema,
  RightsBasisSchema,
  UpdateProjectRightsBasisResponseSchema,
  type ProjectRightsBasis,
  type ProjectRole,
  type UpdateProjectRightsBasisRequest,
} from "@research-video/contracts";
import { requestProjectSettings } from "./project-settings-request.ts";
import { canEditSourceCaptions } from "./project-source-captions-settings.ts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";

type Basis = UpdateProjectRightsBasisRequest["basis"];
const labels: Record<Basis, string> = {
  fair_use: "Fair use (research and commentary)",
  licensed_or_public_domain: "Licensed or public domain",
  permission_on_file: "Permission on file",
};
const descriptions: Record<Basis, string> = {
  fair_use: "Short excerpts used to research, comment on or criticize.",
  licensed_or_public_domain:
    "The footage is licensed for this use, or is in the public domain.",
  permission_on_file:
    "The rights holder gave permission, and it’s kept on file.",
};
const date = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const time = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

function earlierExports(count: number) {
  return `${count} earlier ${count === 1 ? "export keeps" : "exports keep"}`;
}

export function ProjectRightsBasisCard({
  source,
  role,
  producerNames,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole;
  producerNames: readonly string[];
}) {
  const latest = useRef(source);
  latest.current = source;
  const lifetime = useRef<AbortController>(null);
  const operation = useRef(false);
  const card = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState<ProjectRightsBasis>();
  const [changing, setChanging] = useState(false);
  const [choice, setChoice] = useState<Basis>();
  const [conflict, setConflict] = useState<Basis>();
  const [pending, setPending] = useState<UpdateProjectRightsBasisRequest>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const wantedFocus = useRef<string | undefined>(undefined);
  const producer = !source.archived && canEditSourceCaptions(role);

  // Runs after every draw, so focus waits until its target is there and enabled.
  useEffect(() => {
    if (!wantedFocus.current) return;
    const target = card.current?.querySelector<HTMLElement>(
      wantedFocus.current,
    );
    if (!target || target.matches(":disabled")) return;
    wantedFocus.current = undefined;
    target.focus();
  });

  function active(controller: AbortController) {
    const now = latest.current;
    return (
      lifetime.current === controller &&
      !controller.signal.aborted &&
      now.projectId === source.projectId &&
      now.selfUserId === source.selfUserId &&
      now.auth.authorization === source.auth.authorization &&
      now.auth.csrfToken === source.auth.csrfToken &&
      (now.isCurrent?.() ?? true)
    );
  }

  async function request<T extends ProjectRightsBasis>(
    controller: AbortController,
    schema: { parse(value: unknown): T },
    command?: UpdateProjectRightsBasisRequest,
  ) {
    const value = schema.parse(
      await requestProjectSettings(
        source.projectId,
        "/rights-basis",
        command
          ? { method: "PUT", body: JSON.stringify(command) }
          : { method: "GET" },
        {
          ...source.auth,
          onUnavailable: (reason) =>
            latest.current.auth.onUnavailable?.(reason),
        },
        controller.signal,
        () => active(controller),
      ),
    );
    if (value.projectId !== source.projectId)
      throw new Error("The response belongs to another project.");
    return value;
  }

  async function load(controller: AbortController) {
    setBusy(true);
    setError(undefined);
    try {
      const value = await request(controller, ProjectRightsBasisSchema);
      if (active(controller)) {
        setCurrent(value);
        return value;
      }
    } catch {
      if (active(controller))
        setError("Couldn’t read the project’s rights basis.");
    } finally {
      if (active(controller)) setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    operation.current = false;
    wantedFocus.current = undefined;
    setCurrent(undefined);
    setChanging(false);
    setChoice(undefined);
    setConflict(undefined);
    setPending(undefined);
    setSaved(undefined);
    void load(controller);
    return () => controller.abort();
  }, [
    source.projectId,
    source.selfUserId,
    source.auth.authorization,
    source.auth.csrfToken,
  ]);

  async function openChange(draft?: Basis) {
    const controller = lifetime.current;
    if (!controller || !active(controller) || busy) return;
    setSaved(undefined);
    const value = await load(controller);
    if (!value || !active(controller)) return;
    setConflict(undefined);
    setChoice(draft);
    setChanging(true);
    focus("[data-rt-pick] input:not(:disabled)");
  }

  async function save(command: UpdateProjectRightsBasisRequest, retry = false) {
    const controller = lifetime.current;
    if (
      !controller ||
      !active(controller) ||
      !producer ||
      operation.current ||
      !current
    )
      return;
    operation.current = true;
    setBusy(true);
    setError(undefined);
    setSaved(undefined);
    setConflict(undefined);
    setPending(command);
    let confirmedSave = false;
    try {
      const answer = await request(
        controller,
        UpdateProjectRightsBasisResponseSchema,
        command,
      );
      if (!active(controller)) return;
      if (
        answer.basis !== command.basis ||
        answer.version !== command.expectedVersion + 1 ||
        !answer.confirmedAt
      )
        throw new Error("The response did not confirm this change.");
      confirmedSave = true;
      const displayed = retry
        ? await request(controller, ProjectRightsBasisSchema)
        : answer;
      if (!active(controller)) return;
      setCurrent(displayed);
      setChoice(undefined);
      setChanging(false);
      setPending(undefined);
      const confirmedTime = time.format(new Date(answer.confirmedAt));
      const previous = current.basis
        ? ` The ${earlierExports(answer.previousExportsCovered)} ${labels[current.basis]}.`
        : "";
      setSaved(
        displayed.version > answer.version && displayed.basis
          ? `Saved ${confirmedTime} · ${labels[displayed.basis]} is now in effect.${previous}`
          : current.basis
            ? `Saved ${confirmedTime} · new exports and paid online work run under ${labels[command.basis]}.${previous}`
            : `Confirmed ${confirmedTime} · paid online work and exports can run.`,
      );
      focus("[data-rt-change]");
    } catch (cause) {
      if (!active(controller)) return;
      if (
        !confirmedSave &&
        cause instanceof Error &&
        "status" in cause &&
        typeof cause.status === "number" &&
        cause.status < 500
      ) {
        setPending(undefined);
        if (
          cause.status === 409 &&
          "code" in cause &&
          (cause.code === "conflict" ||
            cause.code === "rights_basis_export_count_changed")
        ) {
          setCurrent(undefined);
          const refreshed = await load(controller);
          if (!active(controller)) return;
          if (refreshed && refreshed.version === command.expectedVersion) {
            setError(cause.message);
            focus("[data-rt-go]");
          } else if (cause.code === "conflict" || refreshed) {
            setChanging(false);
            setChoice(undefined);
            setConflict(command.basis);
          }
        } else {
          setError(cause.message);
        }
      } else {
        setError(
          "VERA couldn’t confirm the save. Try again to check the result.",
        );
      }
    } finally {
      if (active(controller)) {
        operation.current = false;
        setBusy(false);
      }
    }
  }

  const basis = current?.basis;
  const producerLabel = producerNames.length
    ? `${producerNames.join(" or ")} (Producer${producerNames.length > 1 ? "s" : ""})`
    : "A Producer";
  const selected = choice && choice !== basis ? choice : undefined;
  const lockedReason = busy
    ? "Saving the rights basis."
    : pending
      ? "Try again to check the last save."
      : undefined;
  const focus = (selector: string) => {
    wantedFocus.current = selector;
  };

  return (
    <section ref={card} className="ps-card" data-sub="rights" tabIndex={-1}>
      <div className="ps-head">
        <span className="ps-title">Rights basis</span>
        {current && (
          <span className="ps-rights-chip" data-rt-chip={current.state}>
            {basis ? "Confirmed" : "Not confirmed"}
          </span>
        )}
      </div>
      <span className="ps-note">
        The project’s one confirmation of the basis for using its footage. A
        Producer confirms it once, for the whole project.
      </span>
      {!current && busy && (
        <span role="status" className="ps-note">
          Reading the rights basis…
        </span>
      )}
      {current && (
        <>
          {basis && current.confirmedBy && current.confirmedAt ? (
            <div className="ps-rights-current" data-rt-current="1">
              <strong>{labels[basis]}</strong>
              <span className="ps-note">
                Confirmed by {current.confirmedBy.displayName} on{" "}
                {date.format(new Date(current.confirmedAt))} · covers{" "}
                {current.exportsCovered}{" "}
                {current.exportsCovered === 1 ? "export" : "exports"} so far
              </span>
            </div>
          ) : (
            <div className="ps-rights-unconfirmed" data-rt-none="1">
              Not confirmed yet. Reading transcripts, logging clips and
              commenting work now. Sending a source to a paid online service and
              exporting media wait until a Producer confirms it.
            </div>
          )}
          {producer && (!basis || changing) && (
            <>
              <div
                className="ps-rights-options"
                role="radiogroup"
                aria-label="Rights basis"
                data-rt-pick="1"
              >
                {RightsBasisSchema.options.map((option) => (
                  <label key={option} data-rt-opt={option}>
                    <input
                      type="radio"
                      name="ps-rights"
                      checked={choice === option}
                      disabled={busy || !!pending || option === basis}
                      aria-description={
                        lockedReason ??
                        (option === basis
                          ? "This is the current basis."
                          : undefined)
                      }
                      onChange={() => setChoice(option)}
                    />
                    <strong>
                      {labels[option]}
                      {option === basis ? " · current" : ""}
                    </strong>
                    <span className="ps-note">{descriptions[option]}</span>
                  </label>
                ))}
              </div>
              {basis && (
                <span className="ps-rights-question" data-rt-change-text="1">
                  {selected
                    ? `Change from ${labels[basis]} to ${labels[selected]}? New exports and paid online work run under the new basis. The ${earlierExports(current.exportsCovered)} ${labels[basis]}.`
                    : `Choose the new basis. The ${earlierExports(current.exportsCovered)} ${labels[basis]}.`}
                </span>
              )}
              <div className="ps-actions">
                <button
                  type="button"
                  className="ps-btn ps-btn-gold"
                  data-rt-go="1"
                  disabled={!selected || busy || !!pending}
                  aria-description={
                    lockedReason ??
                    (!selected ? "Choose a rights basis first." : undefined)
                  }
                  onClick={() => {
                    if (selected)
                      void save({
                        basis: selected,
                        expectedVersion: current.version,
                        expectedExportsCovered: current.exportsCovered,
                        idempotencyKey: crypto.randomUUID(),
                      });
                  }}
                >
                  {basis ? "Change basis" : "Confirm for this project"}
                </button>
                {changing && (
                  <button
                    type="button"
                    className="ps-btn"
                    data-rt-cancel="1"
                    disabled={busy || !!pending}
                    aria-description={lockedReason}
                    onClick={() => {
                      setChanging(false);
                      setChoice(undefined);
                      setError(undefined);
                      focus("[data-rt-change]");
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </>
          )}
          {producer && basis && !changing && (
            <button
              type="button"
              className="ps-btn ps-start"
              data-rt-change="1"
              disabled={busy || !!pending}
              aria-description={lockedReason}
              onClick={() => void openChange()}
            >
              Change basis…
            </button>
          )}
          {!producer && (
            <span className="ps-note">
              {basis
                ? "Only a Producer can change it."
                : `${producerLabel} can confirm it.`}
            </span>
          )}
        </>
      )}
      {saved && (
        <span role="status" className="ps-saved" data-ps-saved="rights">
          <span aria-hidden="true">✓</span>
          {saved}
        </span>
      )}
      {conflict && basis && current?.confirmedBy && current.confirmedAt && (
        <div role="alert" className="ps-conflict" data-ps-conflict="rights">
          <span className="ps-conflict-title">
            {current.confirmedBy.displayName} changed this while you had
            settings open
          </span>
          <span>
            Now in effect: {labels[basis]}, saved by{" "}
            {current.confirmedBy.displayName} at{" "}
            {time.format(new Date(current.confirmedAt))}. Your change,{" "}
            {labels[conflict]}, wasn’t saved.
            {conflict !== basis && " It’s kept here so you can apply it again."}
          </span>
          <div className="ps-actions">
            {producer && conflict !== basis && (
              <button
                type="button"
                className="ps-btn ps-btn-gold"
                disabled={busy}
                aria-description={lockedReason}
                onClick={() => void openChange(conflict)}
              >
                Apply {labels[conflict]} again
              </button>
            )}
            <button
              type="button"
              className="ps-btn"
              onClick={() => {
                setConflict(undefined);
                focus("[data-rt-change]");
              }}
            >
              Keep {labels[basis]}
            </button>
          </div>
        </div>
      )}
      {error && (
        <div role="alert" className="ps-failed" data-ps-failed="rights">
          <span>{error}</span>
          {((producer && pending) || !current) && !busy && (
            <button
              type="button"
              className="ps-btn ps-start"
              onClick={() => {
                if (pending) void save(pending, true);
                else if (lifetime.current) void load(lifetime.current);
              }}
            >
              Try again
            </button>
          )}
        </div>
      )}
    </section>
  );
}
