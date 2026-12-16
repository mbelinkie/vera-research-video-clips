/**
 * Project settings, open on Members (RS-DF-10, #253): TL1104 VERA shell r2's
 * dark panel (vera-project-settings.generated.tsx), mounted in the header's
 * gear slot. Members are the project's real members, read from the server
 * when the panel opens; see vera-project-settings-values.ts for what is wired.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import {
  ApiErrorSchema,
  ProjectMemberDetailsSchema,
} from "@research-video/contracts";

import { cloudFetch, type UnavailableHandler } from "./browser-api.ts";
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
  auth: {
    authorization: string;
    csrfToken?: string | undefined;
    onUnavailable?: UnavailableHandler | undefined;
  };
}>;

export function ResearchProjectSettings(
  props: ProjectSettingsSource & { onClose(): void },
) {
  const panel = useRef<HTMLDivElement>(null);
  const [ui, setUiState] = useState<ProjectSettingsUi>(SETTINGS_UI);
  const [members, setMembers] = useState<SettingsMember[]>();
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await cloudFetch(
          `/cloud-api/api/projects/${encodeURIComponent(props.projectId)}/members`,
          {
            signal: controller.signal,
            headers: { accept: "application/json" },
          },
          props.auth,
        );
        const payload = await response.json().catch(() => undefined);
        if (controller.signal.aborted) return;
        if (!response.ok) {
          const parsed = ApiErrorSchema.safeParse(payload);
          setFailure(
            parsed.success
              ? parsed.data.error.message
              : "Membership request failed.",
          );
          setMembers([]);
          return;
        }
        setMembers(ProjectMemberDetailsSchema.array().parse(payload));
      } catch {
        if (controller.signal.aborted) return;
        setFailure("Membership request failed.");
        setMembers([]);
      }
    })();
    return () => controller.abort();
    // The project and the session decide the list; callbacks may change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.projectId, props.auth.authorization]);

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
  // to the gear; Tab stays in the panel.
  const setKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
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
    openToJoin: props.openToJoin,
    ui,
    onUi: (next) => setUiState((current) => ({ ...current, ...next })),
    onClose: props.onClose,
    onKeyDown: setKey,
  });
  return (
    <div ref={panel} style={{ display: "contents" }}>
      <LiftedVeraProjectSettings
        {...values}
        {...(failure
          ? { memConflictOn: true, conflictText: failure }
          : undefined)}
      />
    </div>
  );
}
