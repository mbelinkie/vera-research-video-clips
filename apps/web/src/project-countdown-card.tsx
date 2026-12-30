import { useEffect, useRef, useState } from "react";
import type { ProjectRole } from "@research-video/contracts";
import { loadAuthoringCountdown } from "./authoring-countdown-module.ts";
import { cloudFetch } from "./browser-api.ts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";

export function ProjectCountdownCard({
  source,
  role,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
}) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const [phase, setPhase] = useState<"loading" | "ready" | "unavailable">(
    "loading",
  );

  useEffect(() => {
    if (!source.authoringAvailable || !role || !host.current) return;
    const parent = host.current;
    const lifetime = new AbortController();
    const current = () =>
      !lifetime.signal.aborted &&
      latest.current.source.authoringAvailable === true &&
      latest.current.source.projectId === source.projectId &&
      latest.current.source.selfUserId === source.selfUserId &&
      latest.current.source.auth.authorization === source.auth.authorization &&
      latest.current.source.auth.csrfToken === source.auth.csrfToken &&
      latest.current.role === role &&
      (latest.current.source.isCurrent?.() ?? true);
    const writable = () =>
      current() &&
      !latest.current.source.archived &&
      (latest.current.role === "owner" ||
        latest.current.role === "administrator");
    let dispose: (() => void) | undefined;
    void loadAuthoringCountdown()
      .then((module) => {
        if (!current()) return;
        const controller = module.createCountdownSettings({
          projectId: source.projectId,
          get role() {
            return writable() ? "producer" : "reader";
          },
          headers: {
            "x-vera-authoring": "1",
            "x-vera-csrf": source.auth.csrfToken ?? "",
          },
          request: async (input, init = {}) => {
            const root = `/authoring/projects/${source.projectId}/`;
            // A stale settings panel must not start another upload chunk or save.
            if (
              !current() ||
              typeof input !== "string" ||
              !input.startsWith(root) ||
              ((init.method ?? "GET") !== "GET" && !writable())
            )
              throw new DOMException("Settings closed.", "AbortError");
            const signal = AbortSignal.any([
              lifetime.signal,
              ...(init.signal ? [init.signal] : []),
            ]);
            const response = await cloudFetch(
              input,
              { ...init, signal },
              {
                ...source.auth,
                isCurrent: current,
                onUnavailable: (reason) => {
                  if (current())
                    latest.current.source.auth.onUnavailable?.(reason);
                },
              },
            );
            signal.throwIfAborted();
            if (!current())
              throw new DOMException("Settings closed.", "AbortError");
            return response;
          },
        });
        dispose = () => controller.dispose();
        module.mountCountdownRow(parent, controller);
        const row = parent.querySelector<HTMLElement>(".countdown-settings");
        if (!row) throw new Error("Countdown card missing.");
        // The outer Research section owns navigation and card geometry.
        row.removeAttribute("data-sub");
        row.classList.remove("ps-card");
        row.querySelector("h4")?.classList.add("ps-title");
        row.querySelector("p")?.classList.add("ps-note");
        setPhase("ready");
      })
      .catch(() => {
        dispose?.();
        parent.replaceChildren();
        if (current()) setPhase("unavailable");
      });
    return () => {
      lifetime.abort();
      dispose?.();
      parent.replaceChildren();
    };
    // The caller keys this mount by project, account, auth, admission and role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section className="ps-card" data-sub="wot" tabIndex={-1}>
      {phase !== "ready" && (
        <>
          <span className="ps-title">Wall of Text countdown</span>
          <span className="ps-note" role="status">
            {!role
              ? "Checking project membership."
              : !source.authoringAvailable || phase === "unavailable"
                ? "Authoring is unavailable. Open this project through the shared VERA service to read or change its countdown."
                : "Loading countdown settings…"}
          </span>
        </>
      )}
      <div ref={host} />
    </section>
  );
}
