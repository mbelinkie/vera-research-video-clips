import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  AccountRegistrationPage,
  ChooseRegistrationPasswordPage,
  RegistrationWelcome,
} from "./account-registration.tsx";
import {
  AccountRegistrationNotice,
  AccountRequestsReview,
  askedAt,
  useAccountRequests,
} from "./account-registration-review.tsx";
import type { HomeProject } from "./lifted/vera-home-values.ts";
import { renderPanel } from "./test-support/render-panel.ts";

const harbor = "11111111-1111-4111-8111-111111111111";
const bridges = "22222222-2222-4222-8222-222222222222";
const request = {
  id: "33333333-3333-4333-8333-333333333333",
  displayName: "Alex Rivera",
  email: "alex@example.com",
  note: "",
  createdAt: "2026-12-28T14:15:00Z",
  state: "pending" as const,
  approval: null,
};
const button = (host: Element, name: string) => {
  const found = [...host.querySelectorAll("button")].find(
    (item) => item.textContent === name,
  );
  if (!found) throw new Error(`No button named ${name}`);
  return found;
};
afterEach(() => vi.unstubAllGlobals());

it("875 keeps the form away while only mail review is available", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ enabled: false, reviewEnabled: true }),
    })),
  );
  const ui = await renderPanel(<AccountRegistrationPage />);
  try {
    expect(ui.host.querySelector("form")).toBeNull();
    expect(ui.host.textContent).toContain("by invitation");
  } finally {
    await ui.unmount();
  }
});

it("875 approves only the chosen projects, as Researcher unless changed", async () => {
  const fetcher = vi.fn(
    async (_url: string, _init: { method: string; body: string }) => ({
      ok: false,
      status: 409,
    }),
  );
  vi.stubGlobal("fetch", fetcher);
  const refresh = vi.fn();
  const ui = await renderPanel(
    <AccountRequestsReview
      requests={[request]}
      projects={[
        { id: harbor, name: "Harbor Lights" },
        { id: bridges, name: "City of Bridges" },
      ]}
      csrf="token"
      onRefresh={refresh}
      onClose={() => {}}
    />,
  );
  try {
    await act(async () => ui.click(button(ui.host, "Approve")));
    expect(fetcher).not.toHaveBeenCalled();
    expect(ui.host.textContent).toContain(
      "Choose a project, or let them start their own.",
    );
    const box = ui.find<HTMLInputElement>("input[type=checkbox]");
    await act(async () => {
      box.checked = true;
      ui.click(box);
    });
    await act(async () => ui.click(button(ui.host, "Approve")));
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(`/cloud-api/api/account-requests/${request.id}/approve`);
    expect(JSON.parse(init.body)).toEqual({
      projects: [{ projectId: harbor, role: "researcher" }],
      canStartProjects: false,
    });
    // A refusal is explained and the list is read again.
    expect(ui.find("[role=alert]").textContent).toContain(
      "may already have an account",
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    await ui.unmount();
  }
});

it("875 counts the people waiting, and stays out of the way when there are none", async () => {
  for (const [count, text] of [
    [0, ""],
    [1, "1 person is asking for an account.Review"],
    [2, "2 people are asking for an account.Review"],
  ] as const) {
    const ui = await renderPanel(
      <AccountRegistrationNotice count={count} onReview={() => {}} />,
    );
    expect(ui.host.textContent).toBe(text);
    await ui.unmount();
  }
});

it.each([
  ["retrying", "It’ll try again automatically."],
  ["unconfirmed", "Check with the person you approved."],
] as const)(
  "shows %s approval mail to the owner",
  async (approvalMailProblem, text) => {
    const notice = await renderPanel(
      <AccountRegistrationNotice count={0} mailProblem onReview={() => {}} />,
    );
    try {
      expect(notice.host.textContent).toContain(
        "problem with an approval email",
      );
      expect(button(notice.host, "Review")).toBeDefined();
    } finally {
      await notice.unmount();
    }
    const review = await renderPanel(
      <AccountRequestsReview
        requests={[{ ...request, state: "approved", approvalMailProblem }]}
        projects={[]}
        csrf="token"
        onRefresh={() => {}}
        onClose={() => {}}
      />,
    );
    try {
      expect(review.find("[role=alert]").textContent).toContain(text);
      expect(review.host.querySelector("fieldset")).toBeNull();
    } finally {
      await review.unmount();
    }
  },
);

it("refreshes a queued approval until its failed delivery is visible", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const approved = { ...request, state: "approved" };
  const response = (item: object) => ({
    ok: true,
    json: async () => ({ requests: [item], projects: [] }),
  });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(response(approved))
    .mockResolvedValueOnce(
      response({ ...approved, approvalMailProblem: "unconfirmed" }),
    );
  vi.stubGlobal("fetch", fetcher);
  function OwnerReview() {
    const review = useAccountRequests(true, "token", request.id);
    return (
      <AccountRequestsReview
        requests={review.requests}
        projects={review.projects}
        csrf="token"
        onRefresh={review.refresh}
        onClose={review.close}
      />
    );
  }
  const ui = await renderPanel(<OwnerReview />);
  try {
    expect(ui.host.textContent).toContain("The approval email is queued.");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(ui.find("[role=alert]").textContent).toContain("couldn’t confirm");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    await ui.unmount();
    vi.useRealTimers();
  }
});

it.each(["reconnects", 401, 403, 404] as const)(
  "reviews approval mail after the response and first refresh are lost (%s)",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const response = (requests: object[]) => ({
      ok: true,
      json: async () => ({ requests, projects: [] }),
    });
    const approved = {
      ...request,
      state: "approved",
      approvalMailProblem: "retrying",
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response([request]))
      .mockRejectedValueOnce(new Error("Approval response lost"))
      .mockRejectedValueOnce(new Error("First refresh lost"))
      .mockResolvedValueOnce(
        outcome === "reconnects"
          ? response([approved])
          : { ok: false, status: outcome },
      )
      .mockResolvedValue(response([]));
    vi.stubGlobal("fetch", fetcher);
    function OwnerReview() {
      const review = useAccountRequests(true, "token", request.id);
      return (
        <AccountRequestsReview
          requests={review.requests}
          projects={review.projects}
          csrf="token"
          onRefresh={review.refresh}
          onClose={review.close}
        />
      );
    }
    const ui = await renderPanel(<OwnerReview />);
    try {
      const box = ui.find<HTMLInputElement>("input[type=checkbox]");
      await act(async () => {
        box.checked = true;
        ui.click(box);
      });
      await act(async () => ui.click(button(ui.host, "Approve")));
      expect(ui.find("[role=alert]").textContent).toContain("Try again");
      expect(fetcher).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(fetcher).toHaveBeenCalledTimes(4);
      if (outcome === "reconnects") {
        expect(ui.find("[role=alert]").textContent).toContain(
          "try again automatically",
        );
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(ui.host.querySelector("[role=alert]")).toBeNull();
      }
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(fetcher).toHaveBeenCalledTimes(outcome === "reconnects" ? 5 : 4);
    } finally {
      await ui.unmount();
      vi.useRealTimers();
    }
  },
);

it("875 first visit offers a new project only to people who can start one", async () => {
  const project = {
    id: harbor,
    name: "Harbor Lights",
    currentUserRole: "researcher",
  } as HomeProject;
  for (const [canStartProjects, projects] of [
    [false, [project]],
    [true, [project]],
    [true, []],
  ] as const) {
    const onOpen = vi.fn();
    const ui = await renderPanel(
      <RegistrationWelcome
        name="Alex Rivera"
        addedBy="Matthew"
        projects={projects}
        status="ready"
        canStartProjects={canStartProjects}
        onOpen={onOpen}
        onNew={() => {}}
        onRetry={() => {}}
      />,
    );
    const text = ui.host.textContent!;
    expect(text).toContain("Welcome, Alex");
    expect(text.includes("New project")).toBe(canStartProjects);
    expect(text.includes("Your projects")).toBe(projects.length > 0);
    if (projects.length) {
      expect(text).toContain("You’re a Researcher · added by Matthew");
      await act(async () => ui.click(button(ui.host, "Open")));
      expect(onOpen).toHaveBeenCalledWith(harbor);
    }
    await ui.unmount();
  }
});

it("875 says when someone asked", () => {
  const at = new Date(2026, 11, 28, 14, 15);
  expect(askedAt(at.toISOString(), new Date(2026, 11, 28, 18))).toBe(
    "today at 2:15 pm",
  );
  expect(askedAt(at.toISOString(), new Date(2026, 11, 29, 9))).toBe(
    "Dec 28 at 2:15 pm",
  );
});

it("tells applicants how long to wait when saving a password is throttled", async () => {
  vi.stubGlobal("location", {
    hash: "#" + "a".repeat(43),
    pathname: "/",
    search: "?choose-registration-password",
  });
  vi.stubGlobal("history", { replaceState: vi.fn() });
  vi.stubGlobal(
    "FormData",
    class {
      get() {
        return "synthetic-password";
      }
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("registration-capability")
        ? new Response(JSON.stringify({ enabled: true }))
        : new Response(null, {
            status: 429,
            headers: { "Retry-After": "180" },
          }),
    ),
  );
  const ui = await renderPanel(<ChooseRegistrationPasswordPage />);
  try {
    await act(async () => {
      ui.find("form").dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(ui.find("[role=alert]").textContent).toContain("Wait 3 minutes");
  } finally {
    await ui.unmount();
  }
});
