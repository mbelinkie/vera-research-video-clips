/**
 * The one loading page of a project address (#1316), shown while the sign-in,
 * the project access and the admission are checked. It names no project.
 */
import { VeraLoading, VeraLogo } from "./vera-logo.tsx";

import "./project-loading.css";

/** The header's place and height, until the real header may be shown. */
export function ProjectLoadingBar() {
  return (
    <div className="project-loading-bar">
      <div className="project-loading-bar-top">
        <VeraLogo size={26} />
      </div>
      <div className="project-loading-bar-tabs" />
    </div>
  );
}

/** `leave` adds the ways out, for a check that is taking long. */
export function ProjectLoading(props: {
  leave?: { busy: boolean; onGoHome(): void; onSignOut(): void } | undefined;
}) {
  const { leave } = props;
  return (
    <div className="project-loading">
      <VeraLoading>Loading project…</VeraLoading>
      {leave && (
        <div className="project-loading-leave">
          <button type="button" onClick={leave.onGoHome}>
            Go to your projects
          </button>
          <button type="button" disabled={leave.busy} onClick={leave.onSignOut}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
