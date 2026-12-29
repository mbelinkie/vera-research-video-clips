import type { EnrollmentMenu } from "./project-enrollment-review.tsx";
import type { AccountReadingSource } from "./account-reading-panel.tsx";
import type { DiscordSettingsSource } from "./discord-settings.tsx";
/**
 * "Not a member" (RS-DF-10, #253), from TL1104 VERA shell r2: someone signed
 * in opened a link to a project they are not a member of. The page names
 * neither the project nor whether it exists. The header is the design's
 * outside-a-project header ("Projects", New project, the account), and New
 * project opens the design's dark dialog (vera-new-project.generated.tsx),
 * which creates a real project and opens it.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

import { SessionProfileSchema } from "@research-video/contracts";

import { cloudFetch, type UnavailableHandler } from "./browser-api.ts";
import {
  NEW_PROJECT_DRAFT,
  NewProjectDialog,
} from "./research-project-actions.tsx";
import {
  ProjectDraftContext,
  type ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import { LiftedVeraNoAccess } from "./lifted/vera-no-access.generated.tsx";
import { ResearchFrameHeader } from "./research-frame-header.tsx";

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
  drafts?: ProjectDraftRegistry | undefined;
  accountNotice?: ReactNode;
  discordSettings?: DiscordSettingsSource | undefined;
  newPeople?: EnrollmentMenu | undefined;
  accountReading?: AccountReadingSource | undefined;
  signOutBusy?: boolean;
  canStartProjects?: boolean;
  onGoHome(): void;
  onSignOut(): void;
  /** Create the project; resolves when it is open, rejects when it failed. */
  onCreateProject(command: {
    name: string;
    description: string;
  }): Promise<void>;
}>;

export function ResearchNoAccessPage(props: ResearchNoAccessPageProps) {
  const root = useRef<HTMLDivElement>(null);
  const [newOpen, setNewOpen] = useState(() =>
    Boolean(props.drafts?.peek(NEW_PROJECT_DRAFT)),
  );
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

  const close = () => {
    setNewOpen(false);
    requestAnimationFrame(() => focus("[data-newp-btn]"));
  };

  return (
    <div ref={root} className="research-frame-page">
      <ResearchFrameHeader
        hideHelp
        projectName=""
        role="viewer"
        account={account}
        discordSettings={props.discordSettings}
        newPeople={props.newPeople}
        accountReading={props.accountReading}
        tab="sources"
        counts={{}}
        sync="synced"
        {...(props.signOutBusy === undefined
          ? {}
          : { signOutBusy: props.signOutBusy })}
        onTab={() => {}}
        onSyncRetry={() => {}}
        onGoHome={props.onGoHome}
        onSignOut={props.onSignOut}
        home={{
          canStartProjects: props.canStartProjects ?? true,
          onNew: () => {
            if (props.canStartProjects !== false) setNewOpen(true);
          },
        }}
      />
      {props.accountNotice}
      {handle === undefined ? (
        <main className="research-no-access-wait" aria-busy="true" />
      ) : (
        <LiftedVeraNoAccess
          who={props.account.name}
          email={handle ? `@${handle}` : props.account.name}
          goHome={() => props.onGoHome()}
        />
      )}
      {newOpen && props.canStartProjects !== false && (
        <ProjectDraftContext.Provider value={props.drafts}>
          <NewProjectDialog
            onCreate={props.onCreateProject}
            ownProjectNames={props.ownProjectNames}
            onClose={close}
          />
        </ProjectDraftContext.Provider>
      )}
    </div>
  );
}

/**
 * While a linked project's access is being checked, or when the check failed
 * (#800). It has the header of the "Not a member" page and the card of "Your
 * projects didn’t load", and names no project. New project waits until access
 * is known, so its button is not shown.
 */
export function ResearchAccessCheckPage(props: {
  account: { name: string };
  failed: boolean;
  accountNotice?: ReactNode;
  discordSettings?: DiscordSettingsSource | undefined;
  newPeople?: EnrollmentMenu | undefined;
  accountReading?: AccountReadingSource | undefined;
  signOutBusy: boolean;
  onRetry(): void;
  onGoHome(): void;
  onSignOut(): void;
}) {
  return (
    <div className="research-frame-page research-access-check">
      <ResearchFrameHeader
        hideHelp
        projectName=""
        role="viewer"
        account={props.account}
        discordSettings={props.discordSettings}
        newPeople={props.newPeople}
        accountReading={props.accountReading}
        tab="sources"
        counts={{}}
        sync="synced"
        signOutBusy={props.signOutBusy}
        onTab={() => {}}
        onSyncRetry={() => {}}
        onGoHome={props.onGoHome}
        onSignOut={props.onSignOut}
        home={{ onNew: () => {} }}
      />
      {props.accountNotice}
      <main>
        <div data-access-check={props.failed ? "failed" : "checking"}>
          {props.failed ? (
            <>
              <div role="alert">
                <h2>Unable to check project access.</h2> <p>Please retry.</p>
              </div>
              <div className="research-access-check-actions">
                <button type="button" data-retry="1" onClick={props.onRetry}>
                  Retry
                </button>
                <button type="button" onClick={props.onGoHome}>
                  Go to your projects
                </button>
              </div>
            </>
          ) : (
            <div role="status">
              <h2>Checking project access…</h2>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
