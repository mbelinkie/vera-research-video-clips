import { describe, expect, it, vi } from "vitest";
import {
  BatchOptionsSchema,
  type BatchPreflightResponse,
} from "@research-video/contracts";
import {
  bulkInputs,
  searchReviewStatus,
  searchReviewAddable,
  searchReviewName,
  canReturnToSearch,
  bulkAdmissionAction,
  createBulkSources,
  isDefiniteBulkRefusal,
  preflightBulkSources,
  preflightSearchPicks,
  ordinaryYouTubeOptions,
  submitOrdinaryYouTube,
  VideoNotFoundError,
  singleAdmissionAction,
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
  it("reports only server-reviewed dispositions and counts only addable picks", () => {
    const items = (
      [
        "ready",
        "existing-transcript",
        "duplicate",
        "unsupported",
        "metadata-failed",
      ] as const
    ).map((status, inputIndex) => ({
      ...reviewed.items[0]!,
      status,
      inputIndex,
    }));
    expect(items.map((item) => searchReviewStatus(item).label)).toEqual([
      "Ready",
      "Already transcribed",
      "Duplicate",
      "Can’t be added",
      "Can’t be added",
    ]);
    expect(searchReviewAddable(items)).toBe(2);
    expect(searchReviewAddable(items.slice(2))).toBe(0);
    expect(searchReviewName("  heat  ")).toBe("YouTube: heat");
    expect(searchReviewName("x".repeat(500))).toHaveLength(160);
  });
  it("leaves picks already in the project out of the batch, and checks the rest again without them", async () => {
    const pick = (id: string) => `https://www.youtube.com/watch?v=${id}`;
    const inputs = [
      pick("AAAAAAAAAAA"),
      pick("BBBBBBBBBBB"),
      pick("CCCCCCCCCCC"),
    ];
    const alreadyHere = new Set([inputs[0]!]);
    const bodies: string[][] = [];
    const request = vi.fn<ResearchRequest>(async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as { inputs: string[] };
      bodies.push(body.inputs);
      return Response.json({
        ...reviewed,
        items: body.inputs.map((input, inputIndex) => ({
          input,
          inputIndex,
          status: "ready",
          processingNeed: "transcription",
          ...(alreadyHere.has(input)
            ? {
                error: {
                  code: "already_in_project",
                  message: "Already in this project.",
                },
              }
            : {}),
        })),
      });
    });
    const check = await preflightSearchPicks(
      request,
      projectId,
      inputs,
      options,
      signal(),
    );
    expect(bodies).toEqual([inputs, inputs.slice(1)]);
    expect(check.inputs).toEqual(inputs.slice(1));
    expect(check.result.items.map((item) => item.input)).toEqual(check.inputs);
    expect(
      [...check.items]
        .sort((a, b) => a.inputIndex - b.inputIndex)
        .map((item) => [item.input, searchReviewStatus(item).label]),
    ).toEqual([
      [inputs[0], "Duplicate"],
      [inputs[1], "Ready"],
      [inputs[2], "Ready"],
    ]);
    expect(searchReviewAddable(check.items)).toBe(2);

    // Nothing left to add: no empty second check, and nothing addable.
    for (const input of inputs) alreadyHere.add(input);
    bodies.length = 0;
    const none = await preflightSearchPicks(
      request,
      projectId,
      inputs,
      options,
      signal(),
    );
    expect(bodies).toEqual([inputs]);
    expect(none.inputs).toEqual([]);
    expect(searchReviewAddable(none.items)).toBe(0);
  });
  it("allows Back during a check but not after an uncertain or accepted admission", () => {
    expect(canReturnToSearch("preflight", false, false)).toBe(true);
    expect(canReturnToSearch("create", false, false)).toBe(false);
    expect(canReturnToSearch("handoff", false, false)).toBe(false);
    expect(canReturnToSearch(undefined, true, false)).toBe(false);
    expect(canReturnToSearch(undefined, false, true)).toBe(false);
  });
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
  it.each([undefined, "019fbb95-cd76-7920-93fa-e23ba755ee44"])(
    "posts exact reviewed options and inputs, with optional review ID %s",
    async (reviewId) => {
      const request = vi
        .fn<ResearchRequest>()
        .mockResolvedValueOnce(Response.json({ ...reviewed, reviewId }))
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
        ...(reviewId ? { reviewId } : {}),
      });
    },
  );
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
  it("accepts matching provider and canonical identities across both receipts", async () => {
    const identity = {
      youtubeVideoId: inputs[0]!,
      canonicalUrl: "https://www.youtube.com/watch?v=" + inputs[0],
    };
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(
        Response.json({
          ...reviewed,
          items: reviewed.items.map((item) => ({ ...item, ...identity })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...receipt,
          items: receipt.items.map((item) => ({ ...item, ...identity })),
        }),
      );
    const result = await preflightBulkSources(
      request,
      projectId,
      inputs,
      options,
      signal(),
    );
    await expect(
      createBulkSources(
        request,
        projectId,
        "Research batch",
        inputs,
        options,
        result,
        signal(),
      ),
    ).resolves.toMatchObject({ batch: { id: batchId } });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    {
      youtubeVideoId: "lmnopqrstuv",
      canonicalUrl: "https://www.youtube.com/watch?v=" + inputs[0],
    },
    {
      youtubeVideoId: inputs[0],
      canonicalUrl: "https://www.youtube.com/watch?v=lmnopqrstuv",
    },
  ])(
    "rejects inconsistent provider evidence at preflight and before create %#",
    async (identity) => {
      const wrong = {
        ...reviewed,
        items: reviewed.items.map((item) => ({ ...item, ...identity })),
      };
      const request = vi
        .fn<ResearchRequest>()
        .mockResolvedValue(Response.json(wrong));
      await expect(
        preflightBulkSources(request, projectId, inputs, options, signal()),
      ).rejects.toThrow(/does not match/);
      expect(request).toHaveBeenCalledTimes(1);
      request.mockClear();
      await expect(
        createBulkSources(
          request,
          projectId,
          "Research batch",
          inputs,
          options,
          wrong,
          signal(),
        ),
      ).rejects.toThrow(/does not match/);
      expect(request).not.toHaveBeenCalled();
    },
  );
  it("sends the reviewed transcription consent and estimate, never starts without a shown price", async () => {
    const paidOptions = BatchOptionsSchema.parse({
      ...options,
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: "fixture-transcribe",
        fallback: "local",
      },
      transcriptionConsent: {
        providerId: "fixture-transcribe",
        service: "transcription",
        disclosureVersion: 1,
        consentAccepted: true,
      },
    });
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(receipt));
    const paidReview: BatchPreflightResponse = {
      ...reviewed,
      options: paidOptions,
      paidEstimate: { currency: "USD", fits: true, estimateMicros: 1234 },
    };
    await createBulkSources(
      request,
      projectId,
      "Research batch",
      inputs,
      paidOptions,
      paidReview,
      signal(),
    );
    expect(JSON.parse(request.mock.calls[0]![1]?.body as string)).toMatchObject(
      {
        transcriptionConsent: paidOptions.transcriptionConsent,
        acceptedEstimateMicros: 1234,
      },
    );
    request.mockClear();
    for (const estimate of [
      null,
      { currency: "USD", fits: true, estimateMicros: null },
    ] as const) {
      await expect(
        createBulkSources(
          request,
          projectId,
          "Research batch",
          inputs,
          paidOptions,
          { ...paidReview, paidEstimate: estimate },
          signal(),
        ),
      ).rejects.toThrow();
    }
    await expect(
      createBulkSources(
        request,
        projectId,
        "Research batch",
        inputs,
        {
          ...paidOptions,
          transcriptionConsent: {
            ...paidOptions.transcriptionConsent!,
            disclosureVersion: 2,
          },
        },
        paidReview,
        signal(),
      ),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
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
  it.each([
    { ...receipt, batch: { ...receipt.batch, projectId: userId } },
    {
      ...receipt,
      items: receipt.items.map((item) => ({ ...item, batchId: userId })),
    },
    {
      ...receipt,
      items: receipt.items.map((item) => ({ ...item, input: "lmnopqrstuv" })),
    },
    {
      ...receipt,
      items: receipt.items.map((item) => ({
        ...item,
        youtubeVideoId: "lmnopqrstuv",
      })),
    },
    {
      ...receipt,
      items: receipt.items.map((item) => ({
        ...item,
        canonicalUrl: "https://www.youtube.com/watch?v=lmnopqrstuv",
      })),
    },
  ])(
    "refuses a mismatched project, batch or input receipt without automatically retrying",
    async (wrong) => {
      const request = vi
        .fn<ResearchRequest>()
        .mockResolvedValue(Response.json(wrong));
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
      ).rejects.toThrow(/does not match/);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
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
    expect(isDefiniteBulkRefusal(error)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(submit()).resolves.toMatchObject({ batch: { id: batchId } });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    new Error("transcription_queue_limit"),
    new ResearchRequestError(429, "Quota"),
    new ResearchRequestError(429, "Quota", "another_code"),
    new ResearchRequestError(503, "Quota", "transcription_queue_limit"),
    new ResearchRequestError(409, "Changed", "conflict"),
    new ResearchRequestError(500, "Rights", "rights_basis_required"),
    { status: 429, code: "transcription_queue_limit" },
  ])(
    "does not treat ambiguous errors as definite quota refusals %#",
    (error) => {
      expect(isDefiniteBulkRefusal(error)).toBe(false);
    },
  );
  it("shows the rights basis refusal and knows nothing was admitted", async () => {
    const message =
      "A Producer must confirm this project's rights basis before paid online work or media export.";
    const request = vi.fn<ResearchRequest>().mockResolvedValue(
      Response.json(
        {
          error: { code: "rights_basis_required", message, retryable: false },
        },
        { status: 409 },
      ),
    );
    const error = await createBulkSources(
      request,
      projectId,
      "Research batch",
      inputs,
      options,
      reviewed,
      signal(),
    ).catch((error: unknown) => error);
    expect(error).toMatchObject({ message });
    expect(isDefiniteBulkRefusal(error)).toBe(true);
  });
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

describe("ordinary single-link admission", () => {
  const url = "https://www.youtube.com/watch?v=abcdefghijk";
  const directOptions = BatchOptionsSchema.parse({
    transcriptionExecutionPolicy: {
      schemaVersion: 1,
      execution: "local",
      fallback: "local",
    },
  });
  const directReceipt = {
    ...receipt,
    batch: { ...receipt.batch, name: "Immediate review" },
    items: [
      {
        ...receipt.items[0]!,
        input: url,
        canonicalUrl: url,
        youtubeVideoId: "abcdefghijk",
        catalogVideoId: itemId,
      },
    ],
  };
  it("posts exactly once without client preflight or review ID", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(directReceipt));
    await expect(
      submitOrdinaryYouTube(
        request,
        projectId,
        "abcdefghijk",
        directOptions,
        signal(),
      ),
    ).resolves.toMatchObject({ batch: { id: batchId } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(
      `/api/projects/${projectId}/transcription-batches`,
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      ...directOptions,
      name: "Immediate review",
      inputs: [url],
      directAdd: true,
    });
  });
  it.each([
    [422, "direct_youtube_metadata_unavailable", true],
    [422, "metadata_lookup_failed", false],
    [503, "direct_youtube_metadata_unavailable", false],
    [422, undefined, false],
  ] as const)(
    "recognizes only the typed atomic refusal (%s, %s)",
    async (status, code, definite) => {
      const request = vi
        .fn<ResearchRequest>()
        .mockResolvedValue(
          Response.json(
            { error: { code, message: "Video unavailable", retryable: false } },
            { status },
          ),
        );
      const attempt = submitOrdinaryYouTube(
        request,
        projectId,
        url,
        directOptions,
        signal(),
      );
      await expect(attempt).rejects.toBeInstanceOf(
        definite ? VideoNotFoundError : ResearchRequestError,
      );
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
  it("requires explicit review for cloud execution or translation consent", async () => {
    const cloud = {
      schemaVersion: 1 as const,
      execution: "cloud" as const,
      providerId: "openai",
      fallback: "local" as const,
    };
    const consent = {
      provider: "openai",
      disclosureVersion: 1,
      transcriptTextTransferAccepted: true as const,
    };
    expect(ordinaryYouTubeOptions()).toEqual(directOptions);
    expect(ordinaryYouTubeOptions(cloud)).toBeUndefined();
    expect(ordinaryYouTubeOptions(undefined, consent)).toBeUndefined();
    const request = vi.fn<ResearchRequest>();
    await expect(
      submitOrdinaryYouTube(
        request,
        projectId,
        url,
        BatchOptionsSchema.parse({ transcriptionExecutionPolicy: cloud }),
        signal(),
      ),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    { ...directReceipt, batch: { ...directReceipt.batch, name: "Other" } },
    {
      ...directReceipt,
      batch: { ...directReceipt.batch, executionLocation: "hosted" },
    },
    {
      ...directReceipt,
      items: [{ ...directReceipt.items[0]!, input: "abcdefghijk" }],
    },
    {
      ...directReceipt,
      items: [{ ...directReceipt.items[0]!, youtubeVideoId: "lmnopqrstuv" }],
    },
  ])("rejects wrong receipt %# without another POST", async (payload) => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(payload));
    await expect(
      submitOrdinaryYouTube(request, projectId, url, directOptions, signal()),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("never re-POSTs a known or uncertain admission", () => {
    expect(singleAdmissionAction(undefined)).toBe("lookup");
    expect(singleAdmissionAction("uncertain")).toBe("reconcile");
    expect(singleAdmissionAction("admitted")).toBe("handoff");
  });
});
