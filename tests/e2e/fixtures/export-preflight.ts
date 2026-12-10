import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  DesktopApiRequest,
  DesktopApiResponse,
} from "@research-video/contracts";
import { ClipQueue } from "../../../apps/web/src/desktop-clip-queue.tsx";

const fixture = window as unknown as {
  fixtureRequest(request: DesktopApiRequest): Promise<DesktopApiResponse>;
  fixtureCompleted: string[];
};

fixture.fixtureCompleted = [];
Object.defineProperty(window, "researchVideoDesktop", {
  value: {
    async request(request: DesktopApiRequest) {
      const response = await fixture.fixtureRequest(request);
      fixture.fixtureCompleted.push(request.path);
      return response;
    },
  },
});

function Harness() {
  const [projectId, setProjectId] = useState(
    "019fbb95-cd76-7920-93fa-e23ba755ee40",
  );
  return createElement(
    "main",
    null,
    createElement(
      "button",
      {
        onClick: () => setProjectId("019fbb95-cd76-7920-93fa-e23ba755ee44"),
      },
      "Switch fixture project",
    ),
    createElement(ClipQueue, {
      projectId,
      authorization: "desktop-connected",
      request: async (path) => {
        if (path === `/api/projects/${projectId}/clip-tags`) return [];
        // Optional preset lookup is allowed to be unavailable.
        throw new Error("No fixture cloud response for " + path);
      },
      onOpenSourceClip: () => {
        throw new Error("Unexpected source navigation");
      },
    }),
  );
}

createRoot(document.getElementById("root")!).render(createElement(Harness));
