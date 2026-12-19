import { describe, expect, it, vi } from "vitest";
import {
  BatchOptionsSchema,
  type BatchPreflightResponse,
} from "@research-video/contracts";
import {
  bulkInputs,
  bulkAdmissionAction,
  createBulkSources,
  isDefiniteBulkQuotaRefusal,
  preflightBulkSources,
} from "./source-bulk-intake.ts";
import {
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const batchId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const userId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const at = "2026-12-10T12:00:00.000Z";
const options = BatchOptionsSchema.parse({});
const inputs = ["abcdefghijk"];
const reviewed: BatchPreflightResponse = {
  projectId,
  options,
  items: [
    {
      inputIndex: 0,
      input: inputs[0]!,
      status: "ready",
      processingNeed: "transcription",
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
};
const receipt = {
  batch: {
    ...options,
    projectId,
    id: batchId,
    name: "Research batch",
    transcriptionExecutionPolicy: {
      schemaVersion: 1,
      execution: "local",
      fallback: "local",
    },
    dispatchStatus: "active",
    createdBy: userId,
    createdAt: at,
    updatedAt: at,
    version: 1,
  },
  items: reviewed.items.map((item) => ({
    ...item,
    id: itemId,
    batchId,
    state: "queued",
    reviewStatus: "unreviewed",
    attempt: 0,
    version: 1,
    createdAt: at,
    updatedAt: at,
  })),
  summary: reviewed.summary,
  progress: {
    total: 1,
    queued: 1,
    active: 0,
    readyForReview: 0,
    blocked: 0,
    failed: 0,
    retryableFailed: 0,
    canceled: 0,
    unreviewed: 1,
    reviewing: 0,
    reviewed: 0,
    skipped: 0,
  },
};
const signal = () => new AbortController().signal;

describe("canonical bulk intake", () => {
  it("never creates another batch after an exact admission, even if scope changes", () => {
    const key = {};
    expect(bulkAdmissionAction(undefined, key)).toBe("create");
    expect(bulkAdmissionAction({ key }, key)).toBe("handoff");
    expect(bulkAdmissionAction({ key }, {})).toBe("blocked");
  });
  it("retains every nonempty input, including duplicate and invalid rows for preflight", () => {
    expect(bulkInputs(" abcdefghijk \r\n\n bad input\nabcdefghijk ")).toEqual([
      "abcdefghijk",
      "bad input",
      "abcdefghijk",
    ]);
  });
  it("preflights without creating a batch, then posts the exact reviewed options and inputs", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(reviewed))
      .mockResolvedValueOnce(Response.json(receipt));
    const result = await preflightBulkSources(
      request,
      projectId,
      inputs,
      options,
      signal(),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(
      `/api/projects/${projectId}/videos/preflight`,
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      ...options,
      inputs,
    });
    expect(
      await createBulkSources(
        request,
        projectId,
        "Research batch",
        inputs,
        options,
        result,
        signal(),
      ),
    ).toMatchObject({ batch: { id: batchId, projectId } });
    expect(request.mock.calls[1]?.[0]).toBe(
      `/api/projects/${projectId}/transcription-batches`,
    );
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
      ...options,
      inputs,
      name: "Research batch",
    });
  });
  it.each([
    { ...reviewed, projectId: userId },
    { ...reviewed, items: [] },
    { ...reviewed, items: [{ ...reviewed.items[0]!, input: "lmnopqrstuv" }] },
    { ...reviewed, options: { ...options, priority: "high" } },
  ])("refuses mismatched preflight receipt %#", async (payload) => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(payload));
    await expect(
      preflightBulkSources(request, projectId, inputs, options, signal()),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("refuses stale input, options or denied budget before dispatching create", async () => {
    const request = vi.fn<ResearchRequest>();
    for (const [candidateInputs, candidateOptions, result] of [
      [["lmnopqrstuv"], options, reviewed],
      [inputs, { ...options, priority: "high" }, reviewed],
      [
        inputs,
        options,
        {
          ...reviewed,
          paidEstimate: { currency: "USD", fits: false, estimateMicros: 100 },
        },
      ],
      [inputs, options, { ...reviewed, projectId: userId }],
    ] as const) {
      await expect(
        createBulkSources(
          request,
          projectId,
          "Research batch",
          [...candidateInputs],
          candidateOptions,
          result,
          signal(),
        ),
      ).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("retains the validated quota refusal code and server message for explicit retry", async () => {
    const message = "Per-person outstanding transcription limit (1) reached.";
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "transcription_queue_limit",
              message,
              retryable: true,
            },
          },
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(Response.json(receipt));
    const submit = () =>
      createBulkSources(
        request,
        projectId,
        "Research batch",
        inputs,
        options,
        reviewed,
        signal(),
      );
    const error = await submit().catch((error: unknown) => error);
    expect(error).toMatchObject({
      status: 429,
      code: "transcription_queue_limit",
      message,
    });
    expect(isDefiniteBulkQuotaRefusal(error)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(submit()).resolves.toMatchObject({ batch: { id: batchId } });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    new Error("transcription_queue_limit"),
    new ResearchRequestError(429, "Quota"),
    new ResearchRequestError(429, "Quota", "another_code"),
    new ResearchRequestError(503, "Quota", "transcription_queue_limit"),
    { status: 429, code: "transcription_queue_limit" },
  ])(
    "does not treat ambiguous errors as definite quota refusals %#",
    (error) => {
      expect(isDefiniteBulkQuotaRefusal(error)).toBe(false);
    },
  );
  it("refuses a mismatched batch receipt without automatically retrying", async () => {
    const request = vi.fn<ResearchRequest>().mockResolvedValue(
      Response.json({
        ...receipt,
        batch: { ...receipt.batch, projectId: userId },
      }),
    );
    await expect(
      createBulkSources(
        request,
        projectId,
        "Research batch",
        inputs,
        options,
        reviewed,
        signal(),
      ),
    ).rejects.toThrow("Created batch does not match");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("discards an aborted response even if the transport ignores abort", async () => {
    const controller = new AbortController();
    const request = vi.fn<ResearchRequest>().mockImplementation(async () => {
      controller.abort();
      return Response.json(reviewed);
    });
    await expect(
      preflightBulkSources(
        request,
        projectId,
        inputs,
        options,
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
