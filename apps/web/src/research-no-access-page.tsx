/**
 * "Not a member" (RS-DF-10, #253), from TL1104 VERA shell r2: someone signed
 * in opened a link to a project they are not a member of. The page names
 * neither the project nor whether it exists. The header is the design's
 * outside-a-project header ("Projects", New project, the account), and New
 * project opens the design's dark dialog (vera-new-project.generated.tsx),
 * which creates a real project and opens it.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { SessionProfileSchema } from "@research-video/contracts";

import { cloudFetch, type UnavailableHandler } from "./browser-api.ts";
import { LiftedVeraNewProject } from "./lifted/vera-new-project.generated.tsx";
import {
  newProjectCheck,
  newProjectValues,
  type NewProjectState,
} from "./lifted/vera-new-project-values.ts";
import { LiftedVeraNoAccess } from "./lifted/vera-no-access.generated.tsx";
import { ResearchFrameHeader } from "./research-frame-header.tsx";

/** The design's focusable controls (line 330, FOC). */
const FOC =
  'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]';

export type ResearchNoAccessPageProps = Readonly<{
  account: { name: string };
  /** The session's auth, to read the member's handle for the card. */
  auth: {
    authorization: string;
    csrfToken?: string | undefined;
    onUnavailable?: UnavailableHandler | undefined;
  };
  /** Names of the member's own projects, for the design's "taken" check. */
  ownProjectNames: readonly string[];
  signOutBusy?: boolean;
  onGoHome(): void;
  onSignOut(): void;
  /** Create the project; resolves when it is open, rejects when it failed. */
  onCreateProject(command: {
    name: string;
    description: string;
  }): Promise<void>;
}>;

const EMPTY: NewProjectState = { name: "", description: "", error: null };

export function ResearchNoAccessPage(props: ResearchNoAccessPageProps) {
  const root = useRef<HTMLDivElement>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [draft, setDraft] = useState<NewProjectState>(EMPTY);
  const [busy, setBusy] = useState(false);
  // The card names the account: the design's "(email)" is the member's
  // handle here, as in the account menu (the session carries no email). If
  // the profile can't be read it names the account by its display name.
  const [handle, setHandle] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await cloudFetch(
          "/cloud-api/api/session/profile",
          {
            signal: controller.signal,
            headers: { accept: "application/json" },
          },
          props.auth,
        );
        const profile = SessionProfileSchema.safeParse(
          await response.json().catch(() => undefined),
        );
        if (!controller.signal.aborted)
          setHandle(
            response.ok && profile.success ? profile.data.handle : null,
          );
      } catch {
        if (!controller.signal.aborted) setHandle(null);
      }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.auth.authorization]);
  const account =
    handle === undefined || handle === null
      ? props.account
      : { ...props.account, handle };
  const focus = (selector: string) =>
    root.current?.querySelector<HTMLElement>(selector)?.focus();

  // Opening New project focuses its Name field, as the design's openNew does.
  useEffect(() => {
    if (newOpen) focus("[data-np-name]");
  }, [newOpen]);

  const close = () => {
    setNewOpen(false);
    setDraft(EMPTY);
    requestAnimationFrame(() => focus("[data-newp-btn]"));
  };

  // The design's trap (line 374): Escape closes, Tab stays in the dialog.
  const trap = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const dialog = root.current?.querySelector('[data-pop="newp"]');
    if (!dialog || event.key !== "Tab") return;
    const els = Array.from(dialog.querySelectorAll<HTMLElement>(FOC)).filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );
    if (!els.length) return;
    const first = els[0];
    const last = els[els.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last?.focus();
    } else if (
      !event.shiftKey &&
      (active === last || !dialog.contains(active))
    ) {
      event.preventDefault();
      first?.focus();
    }
  };

  const create = async () => {
    if (busy) return;
    const error = newProjectCheck(draft.name, props.ownProjectNames);
    if (error) {
      setDraft((current) => ({ ...current, error }));
      focus("[data-np-name]");
      return;
    }
    setBusy(true);
    try {
      await props.onCreateProject({
        name: draft.name.trim(),
        description: draft.description.trim(),
      });
    } catch {
      setDraft((current) => ({ ...current, error: "failed" }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={root} className="research-frame-page">
      <ResearchFrameHeader
        projectName=""
        role="viewer"
        account={account}
        tab="sources"
        counts={{}}
        sync="synced"
        {...(props.signOutBusy === undefined
          ? {}
          : { signOutBusy: props.signOutBusy })}
        onTab={() => {}}
        onSyncRetry={() => {}}
        onSignOut={props.onSignOut}
        home={{
          onNew: () => {
            setDraft(EMPTY);
            setNewOpen(true);
          },
        }}
      />
      {handle === undefined ? (
        <main className="research-no-access-wait" aria-busy="true" />
      ) : (
        <LiftedVeraNoAccess
          who={props.account.name}
          email={handle ? `@${handle}` : props.account.name}
          goHome={() => props.onGoHome()}
        />
      )}
      {newOpen && (
        <LiftedVeraNewProject
          {...newProjectValues(draft, {
            onChange: (next) =>
              setDraft((current) => ({ ...current, ...next })),
            onCancel: close,
            onCreate: () => void create(),
            onKeyDown: trap,
          })}
        />
      )}
    </div>
  );
}
