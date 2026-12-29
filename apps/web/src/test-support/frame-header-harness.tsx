/**
 * The real header with values the running app cannot reach today: neither
 * app shows "Sync failed" while a project is open. Browser tests load this
 * from the dev server; nothing in the app imports it.
 */
import type { PlannedDowntimeProjection } from "@research-video/contracts";
import { createRoot } from "react-dom/client";

import {
  ResearchFrameHeader,
  type ResearchFrameHeaderProps,
} from "../research-frame-header.tsx";
import "../styles.css";

export function mountFrameHeader(
  host: HTMLElement,
  props: Pick<ResearchFrameHeaderProps, "projectName" | "role" | "sync"> & {
    downtime?: { scopeKey: string; projection: PlannedDowntimeProjection };
    discord?: boolean;
  },
) {
  const nothing = () => undefined;
  const root = createRoot(host);
  const render = (next: typeof props) =>
    root.render(
      <ResearchFrameHeader
        projectName={next.projectName}
        role={next.role}
        sync={next.sync}
        discordSettings={
          next.discord
            ? {
                scopeKey: next.downtime?.scopeKey ?? "fixture",
                methods: { emailPassword: true, discordUsername: null },
                connect: async () => {},
              }
            : undefined
        }
        plannedDowntime={
          next.downtime
            ? {
                ...next.downtime,
                save: async (command) => {
                  if (host.dataset.failDowntimeSave === "true")
                    throw new Error("Fixture save failed");
                  host.dataset.downtimeSaved = JSON.stringify(command);
                },
              }
            : undefined
        }
        account={{ name: "Wilhelmina Adebayo-Rosenthal-Okafor" }}
        tab="sources"
        counts={{ sources: 1234, library: 5678 }}
        projectSwitcher={{
          currentId: "open",
          projects: [{ id: "open", name: next.projectName }],
          onChange: nothing,
        }}
        onTab={nothing}
        onSyncRetry={() => host.setAttribute("data-retried", "")}
        onSignOut={nothing}
      />,
    );
  render(props);
  return { render, unmount: () => root.unmount() };
}
