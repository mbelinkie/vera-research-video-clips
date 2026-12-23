/**
 * The real header with values the running app cannot reach today: neither
 * app shows "Sync failed" while a project is open. Browser tests load this
 * from the dev server; nothing in the app imports it.
 */
import { createRoot } from "react-dom/client";

import {
  ResearchFrameHeader,
  type ResearchFrameHeaderProps,
} from "../research-frame-header.tsx";
import "../styles.css";

export function mountFrameHeader(
  host: HTMLElement,
  props: Pick<ResearchFrameHeaderProps, "projectName" | "role" | "sync">,
) {
  const nothing = () => undefined;
  createRoot(host).render(
    <ResearchFrameHeader
      {...props}
      account={{ name: "Wilhelmina Adebayo-Rosenthal-Okafor" }}
      tab="sources"
      counts={{ sources: 1234, library: 5678 }}
      projectSwitcher={{
        currentId: "open",
        projects: [{ id: "open", name: props.projectName }],
        onChange: nothing,
      }}
      onTab={nothing}
      onSyncRetry={() => host.setAttribute("data-retried", "")}
      onSignOut={nothing}
    />,
  );
}
