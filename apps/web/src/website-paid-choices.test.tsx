import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudProviderDescriptorSchema,
  ProjectPaidServicesSchema,
  type CloudProviderDescriptor,
  type PaidServiceDecision,
} from "@research-video/contracts";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { AddSourceDialog } from "./add-source-dialog.tsx";
import { createPendingPdfLinks } from "./pending-pdf-links.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import { renderPanel } from "./test-support/render-panel.ts";

/**
 * Add a source on the website, with a fake server behind it. Both providers
 * are made up, so no paid service can be reached from here.
 */
const harbor = processingFixture.projectId;
const orchard = "019fbb95-cd76-7920-93fa-000000000091";
const link = "https://www.youtube.com/watch?v=M7lc1UVf-VE";

function provider(
  service: "transcription" | "translation",
  id: string,
  displayName: string,
): CloudProviderDescriptor {
  return CloudProviderDescriptorSchema.parse({
    id,
    service,
    displayName,
    adapterContractVersion: 1,
    configurationRevision: "cfg-1",
    capabilityRevision: "cap-1",
    supportedLanguages: [],
    inputModes: [service === "translation" ? "text_segments" : "direct_upload"],
    disclosure: {
      version: 1,
      title: "What is sent",
      summary: `${displayName} receives the source.`,
      dataCategories: [
        service === "translation" ? "transcript_text" : "audio_media",
      ],
      publishedAt: "2026-08-26T00:00:00.000Z",
    },
    pricing: {
      currency: "USD",
      unit: service === "translation" ? "characters" : "audio_seconds",
      amountMicros: 1,
      quantity: 1,
      effectiveAt: "2026-08-26T00:00:00.000Z",
    },
    state: "enabled",
  });
}
const speech = provider(
  "transcription",
  "fixture-transcribe",
  "Fixture Transcribe",
);
const words = provider("translation", "fixture-translate", "Fixture Translate");

type Decisions = Record<"transcription" | "translation", PaidServiceDecision>;
const allowed: Decisions = { transcription: "allowed", translation: "allowed" };
const off: Decisions = { transcription: "off", translation: "off" };

function website(
  projects: Record<string, Decisions>,
  { saved }: { saved?: string } = {},
) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const versions: Record<string, number> = {};
  const answer = (path: string, body: unknown): unknown => {
    const [, projectId, rest] =
      /^\/api\/projects\/([^/]+)(\/.*)$/u.exec(path) ?? [];
    if (path === "/api/language-service-providers") return [speech, words];
    if (path === "/api/account/cloud-provider-selection-preferences")
      return saved
        ? [
            {
              service: "translation",
              providerId: saved,
              version: 1,
              updatedAt: "2026-08-26T00:00:00.000Z",
            },
          ]
        : [];
    if (!projectId || !projects[projectId]) return undefined;
    if (rest === "/settings/source-captions")
      return { preferred: false, version: 2 };
    if (rest === "/paid-services")
      return ProjectPaidServicesSchema.parse({
        canEdit: false,
        services: (["transcription", "translation", "narration"] as const).map(
          (service) => ({
            service,
            policy: "everyone_except_viewers",
            version: versions[projectId] ?? 1,
            provider:
              service === "transcription"
                ? speech
                : service === "translation"
                  ? words
                  : null,
            forYou:
              service === "narration"
                ? "not_set_up"
                : projects[projectId]![service],
          }),
        ),
      });
    if (rest === "/videos/preflight") {
      const { inputs, ...options } = body as {
        inputs: string[];
        transcriptionExecutionPolicy?: { execution: string };
        translationConsent?: object;
      };
      const paid =
        options.transcriptionExecutionPolicy?.execution === "cloud" ||
        options.translationConsent;
      return {
        projectId,
        reviewId: "019fbb95-cd76-7920-93fa-000000000020",
        options: { sourcePolicy: "force-generate", ...options },
        items: [
          {
            inputIndex: 0,
            input: inputs[0],
            status: "ready",
            processingNeed: "transcription",
            title: "Harbor interview",
          },
        ],
        summary: {
          total: 1,
          ready: 1,
          existingTranscripts: 0,
          duplicates: 0,
          unsupported: 0,
          metadataFailed: 0,
        },
        ...(paid
          ? {
              paidEstimate: {
                currency: "USD",
                estimateMicros: 920_000,
                fits: true,
              },
            }
          : {}),
      };
    }
    if (rest === "/transcription-batches") {
      const { batch, items } = processingBatch(projectId, [
        processingItem(processingFixture.videoId, processingFixture.itemId),
      ]);
      return {
        batch: { ...batch, name: (body as { name: string }).name },
        items,
      };
    }
    return undefined;
  };
  const request: ResearchRequest = async (path, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    const reply = answer(path, body);
    return Response.json(reply ?? {}, { status: reply ? 200 : 404 });
  };
  return {
    request,
    calls,
    projects,
    versions,
    started: () =>
      calls.filter(
        (call) =>
          call.method === "POST" &&
          call.path.endsWith("/transcription-batches"),
      ),
    checked: () =>
      calls.filter((call) => call.path.endsWith("/videos/preflight")),
  };
}

const flush = () =>
  act(async () => {
    for (let turn = 0; turn < 10; turn++)
      await new Promise((done) => setTimeout(done, 0));
  });

async function openBulkAdd(
  server: ReturnType<typeof website>,
  projectId = harbor,
  isWebsite = true,
) {
  // The panel's window exists only once it renders, so take its types there.
  function Types() {
    vi.stubGlobal("HTMLElement", window.HTMLElement);
    vi.stubGlobal("HTMLTextAreaElement", window.HTMLTextAreaElement);
    return null;
  }
  const pendingPdfLinks = createPendingPdfLinks();
  const dialog = (at: string) => (
    <>
      <Types />
      <AddSourceDialog
        pendingPdfLinks={pendingPdfLinks}
        request={server.request}
        projectId={at}
        canWrite
        pilot
        canChooseFile={false}
        website={isWebsite}
        bulkDraft={link}
        onAdded={vi.fn()}
        onChooseTypedSource={vi.fn()}
        onBatchCreated={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    </>
  );
  const ui = await renderPanel(dialog(projectId));
  opened.push(ui);
  await act(async () => ui.click(ui.button("Bulk add")));
  await flush();
  return {
    ...ui,
    text: () => ui.host.textContent ?? "",
    goTo: async (at: string) => {
      await ui.rerender(dialog(at));
      await flush();
    },
    press: async (label: string) => {
      await act(async () => ui.click(ui.button(label)));
      await flush();
    },
  };
}
type Screen = Awaited<ReturnType<typeof openBulkAdd>>;
const opened: { unmount(): Promise<void> }[] = [];
afterEach(async () => {
  for (const ui of opened.splice(0)) await ui.unmount();
});

function choice(ui: Screen, name: string, type = "radio") {
  const label = Array.from(ui.host.querySelectorAll("label")).find(
    (candidate) =>
      candidate.textContent?.includes(name) &&
      candidate.querySelector(`input[type="${type}"]`),
  );
  const input = label?.querySelector("input");
  if (!input) throw new Error(`Missing ${type}: ${name}`);
  return input as HTMLInputElement;
}
async function choose(ui: Screen, name: string, type = "radio") {
  const input = choice(ui, name, type);
  await act(async () => {
    // Linkedom does not toggle an input before it reports the click.
    input.checked = type === "radio" ? true : !input.checked;
    ui.click(input);
  });
  await flush();
}

describe("paid choices on the website", () => {
  it("offers the project's providers, shows the estimate, and waits for Start", async () => {
    const server = website({ [harbor]: allowed });
    const ui = await openBulkAdd(server);

    expect(choice(ui, "Local Whisper").checked).toBe(true);
    expect(choice(ui, "Local Argos").checked).toBe(true);
    await choose(ui, "Fixture Transcribe");
    expect(server.checked()).toHaveLength(0);

    await ui.press("Preflight 1");
    expect(ui.text()).toContain("Estimated paid processing: $0.92");
    expect(server.checked()[0]!.body).toMatchObject({
      transcriptionExecutionPolicy: {
        execution: "cloud",
        providerId: "fixture-transcribe",
      },
      transcriptionConsent: { disclosureVersion: 1, consentAccepted: true },
    });
    expect(server.started()).toHaveLength(0);

    await ui.press("Create batch");
    expect(server.started()).toHaveLength(1);
    expect(server.started()[0]!.body).toMatchObject({
      acceptedEstimateMicros: 920_000,
      transcriptionConsent: { providerId: "fixture-transcribe" },
    });
  });

  it("drops the choice and its estimate when the project changes", async () => {
    const server = website({
      [harbor]: allowed,
      [orchard]: { transcription: "off", translation: "allowed" },
    });
    const ui = await openBulkAdd(server);
    await choose(ui, "Fixture Transcribe");
    await choose(ui, "Fixture Translate");
    await ui.press("Preflight 1");
    expect(ui.text()).toContain("$0.92");

    await ui.goTo(orchard);
    expect(ui.text()).not.toContain("$0.92");
    expect(ui.text()).not.toContain("Fixture Transcribe");
    expect(choice(ui, "Local Whisper").checked).toBe(true);
    expect(choice(ui, "Fixture Translate").checked).toBe(false);
    expect(choice(ui, "Local Argos").checked).toBe(true);
    expect(ui.button("Create batch").hasAttribute("disabled")).toBe(true);

    // Going back does not bring the first project's choice back either.
    await ui.goTo(harbor);
    expect(choice(ui, "Fixture Transcribe").checked).toBe(false);
    expect(server.started()).toHaveLength(0);
  });

  it("keeps the free route, says what it is, and starts it where paid work is off", async () => {
    const server = website({ [harbor]: off }, { saved: "fixture-translate" });
    const ui = await openBulkAdd(server);
    expect(ui.text()).not.toContain("Fixture Transcribe");
    expect(ui.text()).not.toContain("Fixture Translate");
    expect(ui.text()).toContain(
      "Local Whisper and Local Argos are free. They run on a computer that processes this project’s sources, not in this browser.",
    );

    await ui.press("Preflight 1");
    expect(ui.text()).not.toContain("Estimated paid processing");
    await ui.press("Create batch");
    const [start] = server.started();
    expect(start!.body).toMatchObject({
      executionLocation: "local",
      transcriptionExecutionPolicy: { execution: "local", fallback: "local" },
    });
    expect(start!.body).not.toHaveProperty("transcriptionConsent");
    expect(start!.body).not.toHaveProperty("translationConsent");
    expect(start!.body).not.toHaveProperty("acceptedEstimateMicros");
  });

  it("selects the saved provider again after reopening, without accepting or starting it", async () => {
    const server = website(
      { [harbor]: allowed },
      { saved: "fixture-translate" },
    );
    for (const _visit of ["first", "reopened"]) {
      const ui = await openBulkAdd(server);
      expect(choice(ui, "Fixture Translate").checked).toBe(true);
      expect(choice(ui, "Local Argos").checked).toBe(false);
      expect(choice(ui, "I accept disclosure v1", "checkbox").checked).toBe(
        false,
      );
      expect(ui.text()).toContain(
        "Free translation is used until you accept this.",
      );
      expect(server.started()).toHaveLength(0);
      await opened.pop()!.unmount();
    }

    // Unaccepted, it stays out of the request, so the free route is used.
    const ui = await openBulkAdd(server);
    await ui.press("Preflight 1");
    expect(server.checked().at(-1)!.body).not.toHaveProperty(
      "translationConsent",
    );
    expect(ui.text()).not.toContain("Estimated paid processing");

    // Accepted, it needs a new check and its estimate before Start.
    await choose(ui, "I accept disclosure v1", "checkbox");
    expect(ui.button("Create batch").hasAttribute("disabled")).toBe(true);
    await ui.press("Preflight 1");
    expect(server.checked().at(-1)!.body).toMatchObject({
      translationConsent: {
        provider: "fixture-translate",
        disclosureVersion: 1,
      },
    });
    expect(ui.text()).toContain("Estimated paid processing: $0.92");
    expect(server.started()).toHaveLength(0);
  });

  it("lets a person choose free translation over the saved provider", async () => {
    const server = website(
      { [harbor]: allowed },
      { saved: "fixture-translate" },
    );
    const ui = await openBulkAdd(server);
    await choose(ui, "Local Argos");
    expect(choice(ui, "Local Argos").checked).toBe(true);
    expect(choice(ui, "Fixture Translate").checked).toBe(false);
  });

  it("leaves the choices to the caller when it is not the website", async () => {
    const server = website({ [harbor]: allowed });
    const ui = await openBulkAdd(server, harbor, false);
    expect(ui.text()).not.toContain("Transcription provider");
    expect(
      server.calls.filter((call) => call.path.endsWith("/paid-services")),
    ).toHaveLength(0);
  });
});
