import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PaidServiceSchema,
  type CloudProviderDescriptor,
  type PaidServicePolicy,
  type ProjectPaidServices,
  type ProjectRole,
} from "@research-video/contracts";
import { ProjectPaidServiceSettings } from "./project-paid-service-cards.tsx";
import { savePaidService } from "./project-paid-service-settings.ts";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";

const project = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const other = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const source = (projectId: string) => ({
  projectId,
  projectName: "Fixture",
  selfUserId: project,
  openToJoin: false,
  auth: { authorization: "Bearer synthetic" },
});
const base = (id = project) => `/cloud-api/api/projects/${id}/paid-services`;
function provider(
  service: "transcription" | "translation",
): CloudProviderDescriptor {
  return {
    id: `fixture-${service}`,
    service,
    displayName: "Synthetic provider",
    adapterContractVersion: 1,
    configurationRevision: "cfg-1",
    capabilityRevision: "cap-1",
    supportedLanguages: [
      {
        language: "en",
        roles: ["source", "target"],
        supportsAutoDetection: false,
      },
    ],
    inputModes: ["text_segments"],
    disclosure: {
      version: 1,
      title: "Fixture",
      summary: "Synthetic text only.",
      dataCategories: ["transcript_text"],
      publishedAt: "2026-08-26T00:00:00.000Z",
    },
    pricing: {
      currency: "USD",
      unit: "characters",
      amountMicros: 1,
      quantity: 1,
      effectiveAt: "2026-08-26T00:00:00.000Z",
    },
    state: "enabled",
  };
}
const fixture = (canEdit = true, configured = true): ProjectPaidServices => ({
  canEdit,
  services: PaidServiceSchema.options.map((service) => ({
    service,
    policy: "producers",
    version: 1,
    provider: service !== "narration" && configured ? provider(service) : null,
    forYou: "allowed",
  })),
});
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.unstubAllGlobals();
});
const render = (id = project, role: ProjectRole = "owner", visible = true) => (
  <ProjectPaidServiceSettings
    key={id + role}
    source={source(id)}
    role={role}
    visible={visible}
  >
    {(cards) => cards}
  </ProjectPaidServiceSettings>
);
const ids = ["svc-asr", "svc-mt", "svc-tts"] as const;
function select(id: string) {
  return panel!.find<HTMLSelectElement>(`[data-sub="${id}"] select`);
}
async function change(id: string, policy: PaidServicePolicy) {
  await act(async () => {
    const input = select(id);
    input
      .querySelector(`option[value="${policy}"]`)!
      .setAttribute("selected", "");
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

describe("project paid service policies", () => {
  it("saves all three through scoped versioned policy commands only, rereads, and separates projects", async () => {
    const values = new Map([
      [project, fixture()],
      [other, fixture()],
    ]);
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      const id = path.split("/")[4]!;
      const snapshot = values.get(id)!;
      if (init.method === "GET") return Response.json(snapshot);
      expect(init.method).toBe("PUT");
      const service = path.split("/").at(-1);
      const request = JSON.parse(String(init.body));
      const entry = snapshot.services.find((item) => item.service === service)!;
      expect(request).toEqual({
        policy: "off",
        expectedVersion: entry.version,
      });
      entry.policy = request.policy;
      entry.version++;
      return Response.json(entry);
    });
    vi.stubGlobal("fetch", fetch);
    panel = await renderPanel(render());
    for (const id of ids) {
      expect(select(id).disabled).toBe(false);
      await change(id, "off");
      expect(select(id).value).toBe("off");
      expect(panel.find(`[data-sub="${id}"] .ps-saved`).textContent).toContain(
        "Saved",
      );
    }
    expect(
      fetch.mock.calls
        .filter(([, init]) => init.method === "PUT")
        .map(([path]) => path),
    ).toEqual(
      PaidServiceSchema.options.map((service) => base() + "/" + service),
    );
    await panel.rerender(render(other));
    for (const id of ids) expect(select(id).value).toBe("producers");
    await panel.rerender(render());
    for (const id of ids) expect(select(id).value).toBe("off");
  });

  it.each(["editor", "researcher", "viewer"] as const)(
    "renders actual values read-only for %s",
    async (role) => {
      const fetch = vi.fn(async () => Response.json(fixture(false)));
      vi.stubGlobal("fetch", fetch);
      panel = await renderPanel(render(project, role));
      for (const id of ids) {
        expect(select(id).value).toBe("producers");
        expect(select(id).disabled).toBe(true);
        expect(select(id).getAttribute("aria-description")).toContain(
          "Only Producers",
        );
        await change(id, "off");
      }
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("shows missing providers without preventing shared narration policy configuration", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(fixture(true, false))),
    );
    panel = await renderPanel(render());
    for (const id of ids.slice(0, 2)) {
      expect(select(id).disabled).toBe(true);
      expect(panel.find(`[data-sub="${id}"]`).textContent).toContain(
        "No provider is set up",
      );
    }
    expect(select("svc-tts").disabled).toBe(false);
    expect(panel.find('[data-sub="svc-tts"]').textContent).toContain(
      "managed by Authoring",
    );
  });

  it("refuses a stale save, shows both values and only reapplies explicitly", async () => {
    const current = fixture();
    const updated = fixture();
    updated.services[0]!.version = 2;
    updated.services[0]!.policy = "approval_required";
    const confirmed = fixture();
    confirmed.services[0]!.version = 3;
    confirmed.services[0]!.policy = "off";
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(current))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "conflict",
              message: "Stale version",
              retryable: false,
            },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(updated))
      .mockResolvedValueOnce(Response.json(confirmed.services[0]))
      .mockResolvedValueOnce(Response.json(confirmed));
    vi.stubGlobal("fetch", fetch);
    panel = await renderPanel(render(project, "administrator"));
    await change("svc-asr", "off");
    expect(panel.host.textContent).toContain("Changed by another session");
    expect(panel.host.textContent).toContain(
      "Current: Approval required. Your change: Off.",
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(select("svc-asr").disabled).toBe(true);
    await act(async () => panel!.click(panel!.button("Apply again")));
    expect(JSON.parse(fetch.mock.calls[3]![1].body)).toEqual({
      policy: "off",
      expectedVersion: 2,
    });
    expect(select("svc-asr").value).toBe("off");
    expect(panel.host.textContent).not.toContain("Changed by another session");
  });

  it("discards a late read from a previous project", async () => {
    const late = deferredResponse();
    const newer = fixture(false);
    newer.services[0]!.policy = "off";
    const fetch = vi
      .fn()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json(newer));
    vi.stubGlobal("fetch", fetch);
    panel = await renderPanel(render());
    await panel.rerender(render(other, "viewer"));
    await act(async () => late.resolve(Response.json(fixture())));
    expect(select("svc-asr").value).toBe("off");
    expect(select("svc-asr").disabled).toBe(true);
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  const ownerScope = () => {
    vi.stubGlobal("window", {});
    return {
      projectId: project,
      auth: source(project).auth,
      signal: new AbortController().signal,
      isCurrent: () => true,
      currentRole: () => "owner" as ProjectRole,
    };
  };
  const confirmed = () => {
    const snapshot = fixture();
    snapshot.services[0]!.version = 2;
    snapshot.services[0]!.policy = "off";
    return snapshot;
  };

  it.each(["wrong-service", "wrong-policy", "wrong-version"] as const)(
    "rejects an inconsistent PUT receipt: %s",
    async (kind) => {
      const receipt = { ...confirmed().services[0]! };
      if (kind === "wrong-service") {
        receipt.service = "narration";
        receipt.provider = null;
      }
      if (kind === "wrong-policy") receipt.policy = "producers";
      if (kind === "wrong-version") receipt.version = 3;
      const fetch = vi.fn().mockResolvedValueOnce(Response.json(receipt));
      vi.stubGlobal("fetch", fetch);
      await expect(
        savePaidService(ownerScope(), fixture(), "transcription", "off"),
      ).rejects.toThrow("Could not verify the paid service save");
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["older-version", "wrong-policy"] as const)(
    "rejects a contradictory persisted reread: %s",
    async (kind) => {
      const saved = confirmed();
      const current = confirmed();
      if (kind === "older-version") current.services[0]!.version = 1;
      else current.services[0]!.policy = "producers";
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json(saved.services[0]))
        .mockResolvedValueOnce(Response.json(current));
      vi.stubGlobal("fetch", fetch);
      await expect(
        savePaidService(ownerScope(), fixture(), "transcription", "off"),
      ).rejects.toThrow("Could not verify the saved policy");
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("does not call an unadvanced version a verified conflict", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "conflict",
              message: "Stale version",
              retryable: false,
            },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json(fixture()));
    vi.stubGlobal("fetch", fetch);
    await expect(
      savePaidService(ownerScope(), fixture(), "transcription", "off"),
    ).rejects.toThrow("Could not verify a newer paid service policy");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports a newer policy as a conflict even after a successful PUT", async () => {
    const saved = confirmed();
    const current = confirmed();
    current.services[0]!.version = 3;
    current.services[0]!.policy = "approval_required";
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(saved.services[0]))
      .mockResolvedValueOnce(Response.json(current));
    vi.stubGlobal("fetch", fetch);
    await expect(
      savePaidService(ownerScope(), fixture(), "transcription", "off"),
    ).resolves.toEqual({ kind: "conflict", current });
  });

  it("saves through the desktop IPC policy route without renderer credentials or job requests", async () => {
    const current = confirmed();
    const scope = ownerScope();
    const bridge = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify(current.services[0]),
      })
      .mockResolvedValueOnce({ status: 200, body: JSON.stringify(current) });
    const fetch = vi.fn();
    vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
    vi.stubGlobal("fetch", fetch);
    await expect(
      savePaidService(scope, fixture(), "transcription", "off"),
    ).resolves.toEqual({ kind: "saved", current });
    expect(bridge.mock.calls).toEqual([
      [
        {
          target: "cloud",
          method: "PUT",
          path: `/api/projects/${project}/paid-services/transcription`,
          body: JSON.stringify({ policy: "off", expectedVersion: 1 }),
          contentType: "application/json",
        },
      ],
      [
        {
          target: "cloud",
          method: "GET",
          path: `/api/projects/${project}/paid-services`,
        },
      ],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["role", "server-permission", "provider", "closed-scope"] as const)(
    "guards direct writes: %s",
    async (guard) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const scope = ownerScope();
      const snapshot = fixture(
        guard !== "server-permission",
        guard !== "provider",
      );
      await expect(
        savePaidService(
          {
            ...scope,
            currentRole: () => (guard === "role" ? "viewer" : "owner"),
            isCurrent: () => guard !== "closed-scope",
          },
          snapshot,
          "transcription",
          "off",
        ),
      ).rejects.toThrow(
        guard === "closed-scope" ? "Settings closed" : "cannot be changed",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

describe("monthly limit", () => {
  const card = () => panel!.find('[data-sub="limit"]');
  const amount = () =>
    card().querySelector<HTMLInputElement>(
      '[aria-label="Monthly limit in dollars"]',
    )!;
  const radio = (index: number) =>
    card().querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]!;
  const choose = (index: number) =>
    act(async () => {
      radio(index).checked = true;
      panel!.click(radio(index));
    });
  const type = (text: string) => act(async () => panel!.type(amount(), text));
  const press = (name: string) =>
    act(async () => panel!.click(panel!.button(name)));
  // React's onBlur listens for focusout.
  const leave = () =>
    act(async () => {
      amount().dispatchEvent(new window.Event("focusout", { bubbles: true }));
    });
  function serve(limitMicros: number | null = null, canEdit = true) {
    const monthlyLimit = {
      limitMicros,
      currency: "USD" as const,
      version: 3,
      canEdit,
    };
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      if (init.method === "GET")
        return Response.json({ ...fixture(canEdit), monthlyLimit });
      expect(path).toBe(
        `/cloud-api/api/projects/${project}/paid-service-limit`,
      );
      const request = JSON.parse(String(init.body));
      requests.push(request);
      if (request.expectedVersion !== monthlyLimit.version)
        return Response.json(
          {
            error: {
              code: "version_conflict",
              message: "Stale.",
              retryable: false,
            },
          },
          { status: 409 },
        );
      monthlyLimit.limitMicros = request.limitMicros;
      monthlyLimit.version++;
      return Response.json(monthlyLimit);
    });
    return { monthlyLimit, requests };
  }

  it("sets, changes and removes the limit to the exact amount typed", async () => {
    const { monthlyLimit, requests } = serve();
    panel = await renderPanel(render());
    expect(radio(0).checked).toBe(true);
    expect(card().textContent).toContain("No monthly limit is set.");
    expect(amount().disabled).toBe(true);
    await choose(1);
    expect(requests).toEqual([]);
    await type("12.50");
    await leave();
    expect(requests).toEqual([{ limitMicros: 12_500_000, expectedVersion: 3 }]);
    expect(card().textContent).toContain("Saved · $12.50 a month");
    expect(amount().value).toBe("12.50");
    await type("ten");
    await leave();
    expect(card().textContent).toContain("Enter an amount in dollars");
    await choose(0);
    expect(monthlyLimit).toMatchObject({ limitMicros: null, version: 5 });
    expect(card().textContent).toContain("Saved · No limit");
  });

  it("shows another Producer's newer limit and changes it only when asked", async () => {
    const { monthlyLimit } = serve(20_000_000);
    panel = await renderPanel(render());
    Object.assign(monthlyLimit, { limitMicros: 5_000_000, version: 4 });
    await type("30");
    await leave();
    expect(card().textContent).toContain(
      "Current: $5.00 a month. Your change: $30.00 a month.",
    );
    expect(monthlyLimit.limitMicros).toBe(5_000_000);
    expect(select("svc-tts").disabled).toBe(true);
    await press("Apply again");
    expect(monthlyLimit).toMatchObject({ limitMicros: 30_000_000, version: 5 });
  });

  it("shows an Editor the limit without letting them change it", async () => {
    const { requests } = serve(20_000_000, false);
    panel = await renderPanel(render(project, "editor"));
    expect(amount().value).toBe("20.00");
    for (const input of card().querySelectorAll("input")) {
      expect(input.disabled).toBe(true);
      expect(input.getAttribute("aria-description")).toBe(
        "Only Producers can change project settings.",
      );
    }
    expect(requests).toEqual([]);
  });

  it("asks for a fresh read when a save is not confirmed", async () => {
    serve(20_000_000);
    panel = await renderPanel(render());
    const read = globalThis.fetch;
    const pending = deferredResponse();
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      if (init.method === "PUT") return pending.promise;
      return read(path, init);
    });
    await type("25");
    await leave();
    await panel.rerender(render(project, "owner", false));
    await act(async () => pending.resolve(new Response(null, { status: 403 })));
    await panel.rerender(render());
    expect(card().textContent).toContain("Could not confirm the change.");
    expect(card().textContent).not.toContain("Saved");
    expect(amount().value).toBe("25");
    await press("Retry read");
    expect(amount().value).toBe("25");
    expect(card().textContent).toContain(
      "The monthly limit is $20.00 a month.",
    );
  });

  it.each(["close", "switch projects"])(
    "keeps the submitted limit write scoped to the original project on %s",
    async (exit) => {
      const { monthlyLimit } = serve(20_000_000);
      const read = globalThis.fetch;
      const pending = deferredResponse();
      const fetch = vi.fn(async (path: string, init: RequestInit) => {
        if (path === base(other)) {
          expect(init.method).toBe("GET");
          return Response.json({
            ...fixture(),
            monthlyLimit: { ...monthlyLimit, limitMicros: 5_000_000 },
          });
        }
        if (init.method === "PUT") await pending.promise;
        init.signal?.throwIfAborted();
        return read(path, init);
      });
      vi.stubGlobal("fetch", fetch);
      panel = await renderPanel(render());
      await type("25");
      await leave();
      expect(fetch.mock.calls[1]?.[0]).toBe(
        `/cloud-api/api/projects/${project}/paid-service-limit`,
      );
      await panel.rerender(exit === "close" ? <></> : render(other));
      await act(async () => pending.resolve(new Response()));
      expect(monthlyLimit.limitMicros).toBe(25_000_000);
      if (exit === "switch projects") expect(amount().value).toBe("5.00");
      await panel.rerender(render());
      expect(amount().value).toBe("25.00");
    },
  );
});
