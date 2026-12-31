import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { PagePictureWorkspace } from "./page-picture-workspace.tsx";
import type { DisplayPage } from "./page-workspace-data.ts";
import type { LiftedPageWorkspaceProps } from "./lifted/page-workspace.generated.tsx";
import type { ReviewBox } from "./page-review-decisions.ts";
import type { ResearchRequest } from "./research-library-data.ts";

let values: LiftedPageWorkspaceProps;
vi.mock("./lifted/page-workspace.generated.tsx", () => ({
  LiftedPageWorkspace: (props: LiftedPageWorkspaceProps) => {
    values = props;
    return (
      <>
        {props.draftExcerpt}
        {props.picture}
        {props.recaptureMessage}
      </>
    );
  },
}));
vi.mock("./page-review-controller.ts", () => ({
  usePageReview: () => ({}),
}));
vi.mock("./video-source-head.tsx", () => ({ useCompact: () => false }));

const id = (n: number) =>
  "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const box = { x: 10, y: 20, width: 30, height: 40 };
const savedBox = { id: id(5), kind: "box", shape: "box", box } as const;
function receipt(revision: number): DisplayPage {
  const head = {
    revision,
    revisionHash: "sha256:" + String(revision).repeat(64),
  };
  return {
    kind: "page",
    id: id(1),
    projectId: id(2),
    sourceId: id(3),
    head,
    revision: {
      schema: "vera.page-revision.v1",
      pageId: id(1),
      sourceId: id(3),
      ...head,
      capture: {
        captureId: id(4),
        rasterDigest: "sha256:" + "a".repeat(64),
        width: 1200,
        height: 1400,
      },
      groups: [{ id: id(6), name: "Existing", regions: [savedBox] }],
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

type Write = {
  expected: DisplayPage["head"];
  edit: {
    kind: string;
    groupId: string;
    name?: string;
    region?: typeof savedBox;
  };
};

async function scenario(
  run: (h: {
    advance(next: DisplayPage): Promise<void>;
    writes: Write[];
    notice(): string;
    accept(): void;
    loseReply(): void;
    publish(): Promise<void>;
    adopt(): Promise<void>;
    waitForAdoption(): Promise<void>;
    holdDecode(): void;
    failDecode(): Promise<void>;
    retryPicture(): Promise<void>;
    savedCount(regionId: string): number;
    draftCount(): number;
    render(canWrite?: boolean, hidden?: boolean): Promise<void>;
    rasterReads(): number;
    isHidden(): boolean;
  }) => Promise<void>,
) {
  const { window, document } = parseHTML(
    "<html><body><div id='root'></div></body></html>",
  );
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let decodeGate: Promise<void> | undefined;
  let heldDecodeStarted = false;
  let rejectDecode: ((error: Error) => void) | undefined;
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 1200;
      naturalHeight = 1400;
      decode() {
        if (decodeGate) heldDecodeStarted = true;
        return decodeGate ?? Promise.resolve();
      }
    },
  );
  let current = receipt(1);
  let mode: "conflict" | "accept" | "loseReply" = "conflict";
  const writes: Write[] = [];
  let rasterReads = 0;
  const request: ResearchRequest = async (path, init) => {
    if (path.includes("/raster?")) {
      rasterReads += 1;
      return new Response(new Blob(["raster"], { type: "image/png" }), {
        headers: { "content-type": "image/png" },
      });
    }
    if (path.endsWith("/edits")) {
      const body = JSON.parse(String(init?.body)) as (typeof writes)[number];
      writes.push(body);
      if (mode === "conflict")
        return Response.json(
          {
            error: {
              code: "conflict",
              message: "Saved Page changed.",
              retryable: false,
            },
          },
          { status: 409 },
        );
      const next = receipt(current.head.revision + 1);
      next.revision.groups = structuredClone(current.revision.groups);
      if (body.edit.kind === "add_group" && body.edit.region && body.edit.name)
        next.revision.groups.push({
          id: body.edit.groupId,
          name: body.edit.name,
          regions: [body.edit.region],
        });
      else if (body.edit.kind === "add_region" && body.edit.region) {
        const group = next.revision.groups.find(
          (g) => g.id === body.edit.groupId,
        );
        if (!group) throw new Error("Missing fixture group");
        group.regions.push(body.edit.region);
      } else throw new Error("Unexpected fixture edit");
      current = next;
      if (mode === "loseReply") throw new Error("Connection lost after commit");
      return Response.json(next);
    }
    throw new Error("Unexpected request " + path);
  };
  const root = createRoot(
    document.getElementById("root")! as unknown as HTMLElement,
  );
  const render = async (canWrite = true, hidden = false) => {
    await act(async () =>
      root.render(
        <PagePictureWorkspace
          page={current}
          title="Article"
          request={request}
          onBack={() => {}}
          canWrite={canWrite}
          hidden={hidden}
          sourceVersion={1}
          refresh={0}
          onRefresh={() => {}}
          onEdited={() => {}}
          headReadFailed={false}
        />,
      ),
    );
  };
  try {
    await render();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(values.hasPic, String(values.captureMessage)).toBe(true);
    });
    expect(values.setBox).toBeDefined();
    const publish = async () => {
      await render();
      expect(values.reviewLabel).toBe("View latest saved revision");
      expect(values.confirmOff).toBe(true);
    };
    const adopt = async () => {
      await act(async () => values.startReview?.({} as never));
      if (decodeGate)
        await vi.waitFor(() => expect(heldDecodeStarted).toBe(true));
    };
    const waitForAdoption = async () => {
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(values.recapBanner).toBe(false);
        expect(values.hasPic).toBe(true);
      });
    };
    await run({
      writes,
      rasterReads: () => rasterReads,
      isHidden: () =>
        !!document.querySelector(".research-page-workspace[hidden]"),
      notice: () => document.querySelector('[role="alert"]')?.textContent ?? "",
      accept: () => {
        mode = "accept";
      },
      loseReply: () => {
        mode = "loseReply";
      },
      publish,
      adopt,
      waitForAdoption,
      holdDecode: () => {
        heldDecodeStarted = false;
        decodeGate = new Promise<void>((_, reject) => {
          rejectDecode = reject;
        });
      },
      failDecode: async () => {
        await act(async () => {
          rejectDecode?.(new Error("Synthetic decode failure"));
          decodeGate = undefined;
        });
        await vi.waitFor(() =>
          expect(document.body.textContent).toContain(
            "Synthetic decode failure",
          ),
        );
      },
      retryPicture: async () => {
        const button = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent === "Try picture again",
        );
        expect(button).toBeDefined();
        await act(async () => button!.click());
      },
      savedCount: (regionId) =>
        document.querySelectorAll('[data-page-region="' + regionId + '"]')
          .length,
      draftCount: () => document.querySelectorAll("[data-page-draft]").length,
      render,
      advance: async (next) => {
        current = next;
        await publish();
        await adopt();
        await waitForAdoption();
      },
    });
  } finally {
    await act(async () => root.unmount());
  }
}

async function drawGeometry(box: ReviewBox) {
  const excerpt = values.draftExcerpt as ReactElement<{
    children: [ReactElement<{ onDraw(box: ReviewBox): void }>, unknown];
  }>;
  await act(async () => excerpt.props.children[0].props.onDraw(box));
}

async function draw() {
  await act(async () => values.setBox?.({} as never));
  await drawGeometry(box);
}

it.each(["add_region", "add_group"] as const)(
  "reconciles a committed %s whose reply was lost only after adopting its decoded head",
  async (kind) => {
    await scenario(async (h) => {
      await draw();
      if (kind === "add_group") {
        await act(async () =>
          values.destOpts.find((o) => o.id === "__new")?.pick?.({} as never),
        );
        await act(async () =>
          values.setNewName?.({ target: { value: "New highlight" } } as never),
        );
      }
      h.loseReply();
      await act(async () => values.confirmDraft?.({} as never));
      expect(h.writes).toHaveLength(1);
      expect(h.writes[0]!.edit.kind).toBe(kind);
      const regionId = h.writes[0]!.edit.region!.id;
      expect(values.hasDraft).toBe(true);
      expect(h.draftCount()).toBe(1);
      expect(h.savedCount(regionId)).toBe(0);
      await h.publish();
      expect(values.hasDraft).toBe(true);
      expect(h.savedCount(regionId)).toBe(0);
      await h.adopt();
      await h.waitForAdoption();
      expect(values.hasDraft).toBe(false);
      expect(values.confirmDraft).toBeUndefined();
      expect(values.cancelBtn).toBeUndefined();
      expect(h.draftCount()).toBe(0);
      expect(h.savedCount(regionId)).toBe(1);
      expect(
        values.cards.flatMap((c) => c.regions).filter((r) => r.id === regionId),
      ).toHaveLength(1);
      expect(values.setBox).toBeDefined();
      expect(h.writes).toHaveLength(1);
    });
  },
);

it("retains the committed draft until a pending then failed decode is retried successfully", async () => {
  await scenario(async (h) => {
    await draw();
    h.loseReply();
    await act(async () => values.confirmDraft?.({} as never));
    const regionId = h.writes[0]!.edit.region!.id;
    await h.publish();
    h.holdDecode();
    await h.adopt();
    expect(values.hasDraft).toBe(true);
    expect(values.confirmOff).toBe(true);
    expect(h.savedCount(regionId)).toBe(0);
    await h.failDecode();
    expect(values.hasDraft).toBe(true);
    expect(h.draftCount()).toBe(1);
    expect(h.savedCount(regionId)).toBe(0);
    await h.retryPicture();
    await h.waitForAdoption();
    expect(values.hasDraft).toBe(false);
    expect(h.savedCount(regionId)).toBe(1);
    expect(h.draftCount()).toBe(0);
    expect(h.writes).toHaveLength(1);
  });
});

it("keeps a genuinely unsaved box despite identical saved geometry under another ID", async () => {
  await scenario(async ({ advance, writes, accept }) => {
    await draw();
    await act(async () => values.confirmDraft?.({} as never));
    const regionId = writes[0]!.edit.region!.id;
    expect(regionId).not.toBe(savedBox.id);
    await advance(receipt(2));
    expect(values.hasDraft).toBe(true);
    expect(values.draftMeta).toBe("30 × 40 px");
    expect(values.confirmOff).toBe(false);
    accept();
    await act(async () => values.confirmDraft?.({} as never));
    expect(writes[1]!.edit).toMatchObject({
      kind: "add_region",
      groupId: id(6),
      region: { id: regionId, box },
    });
  });
});

it("keeps an edited existing box even when its ID appears in the adopted revision", async () => {
  await scenario(async ({ advance, writes }) => {
    await act(async () => values.cards[0]!.regions[0]!.edit?.({} as never));
    await drawGeometry({ ...box, width: 42 });
    await act(async () => values.confirmDraft?.({} as never));
    expect(writes).toHaveLength(1);
    await advance(receipt(2));
    expect(values.hasDraft).toBe(true);
    expect(values.draftHead).toBe("Edit drawn box");
    expect(values.draftMeta).toBe("42 × 40 px");
    expect(values.confirmOff).toBe(false);
  });
});

it("keeps geometry and new group name after a conflicting confirm and retries against the newly adopted head", async () => {
  await scenario(async ({ advance, writes, accept, render }) => {
    await draw();
    await act(async () =>
      values.destOpts.find((o) => o.id === "__new")?.pick?.({} as never),
    );
    await act(async () =>
      values.setNewName?.({ target: { value: "Unsaved highlight" } } as never),
    );
    await act(async () => values.confirmDraft?.({} as never));
    expect(writes).toHaveLength(1);
    await advance(receipt(2));
    expect(values.hasDraft).toBe(true);
    expect(values.newName).toBe("Unsaved highlight");
    expect(values.draftMeta).toBe("30 × 40 px");
    expect(values.confirmOff).toBe(false);
    expect(writes).toHaveLength(1);
    accept();
    await act(async () => values.confirmDraft?.({} as never));
    expect(writes).toHaveLength(2);
    expect(writes[1]!.expected).toEqual(receipt(2).head);
    expect(writes[1]!.edit).toMatchObject({
      kind: "add_group",
      name: "Unsaved highlight",
      region: { id: writes[0]!.edit.region!.id, box },
    });
    await render();
    expect(values.hasDraft).toBe(false);
  });
});

it("keeps a draft whose destination group was removed, blocks confirmation, and permits explicit reselection", async () => {
  await scenario(async ({ advance, writes, notice }) => {
    await draw();
    await act(async () => values.confirmDraft?.({} as never));
    const next = receipt(2);
    next.revision.groups = [];
    await advance(next);
    expect(values.hasDraft).toBe(true);
    expect(values.draftMeta).toBe("30 × 40 px");
    expect(values.confirmOff).toBe(true);
    expect(notice()).toContain("The destination group no longer exists");
    expect(writes).toHaveLength(1);
    await act(async () =>
      values.destOpts.find((o) => o.id === "__new")?.pick?.({} as never),
    );
    await act(async () =>
      values.setNewName?.({ target: { value: "Replacement group" } } as never),
    );
    expect(values.confirmOff).toBe(false);
    expect(notice()).toBe("");
  });
});

it("keeps an edited box when the region disappears without offering a stale write", async () => {
  await scenario(async ({ advance, writes, notice }) => {
    await act(async () => values.cards[0]!.regions[0]!.edit?.({} as never));
    await drawGeometry({ ...box, width: 42 });
    await act(async () => values.confirmDraft?.({} as never));
    expect(writes).toHaveLength(1);
    const next = receipt(2);
    next.revision.groups[0]!.regions = [];
    await advance(next);
    expect(values.hasDraft).toBe(true);
    expect(values.draftMeta).toBe("42 × 40 px");
    expect(notice()).toContain(
      "The highlight region being edited no longer exists",
    );
    expect(values.confirmDraft).toBeUndefined();
    expect(writes).toHaveLength(1);
    await act(async () => values.cancelBtn?.({} as never));
    expect(values.hasDraft).toBe(false);
    expect(notice()).toBe("");
  });
});

it("keeps the original coordinates but refuses to reapply them to a different capture", async () => {
  await scenario(async ({ advance, writes, notice }) => {
    await draw();
    await act(async () => values.confirmDraft?.({} as never));
    const next = receipt(2);
    next.revision.capture.captureId = id(7);
    next.revision.capture.rasterDigest = "sha256:" + "b".repeat(64);
    await advance(next);
    expect(values.hasDraft).toBe(true);
    expect(values.draftMeta).toBe("30 × 40 px");
    expect(notice()).toContain("coordinates belong to the previous picture");
    expect(values.confirmDraft).toBeUndefined();
    expect(writes).toHaveLength(1);
    await act(async () => values.cancelBtn?.({} as never));
    expect(values.hasDraft).toBe(false);
    expect(values.setBox).toBeDefined();
  });
});

it("does not retain an unsaved draft after write access is lost and restored", async () => {
  await scenario(async ({ render }) => {
    await draw();
    expect(values.hasDraft).toBe(true);
    await render(false);
    expect(values.hasDraft).toBe(false);
    await render();
    expect(values.hasDraft).toBe(false);
  });
});

it("retains the decoded picture, zoom and draft while hidden, but clears the draft on lost write access", async () => {
  await scenario(async ({ render, rasterReads, isHidden, writes }) => {
    await act(async () => values.setFull?.({} as never));
    await draw();
    expect(values.hasDraft).toBe(true);
    const initialReads = rasterReads();
    await render(true, true);
    expect(isHidden()).toBe(true);
    expect(values.hasPic).toBe(true);
    expect(values.fullPressed).toBe(true);
    expect(values.hasDraft).toBe(true);
    await render();
    expect(isHidden()).toBe(false);
    expect(values.fullPressed).toBe(true);
    expect(values.hasDraft).toBe(true);
    expect(rasterReads()).toBe(initialReads);
    await render(false, true);
    expect(values.hasDraft).toBe(false);
    await render();
    expect(values.hasDraft).toBe(false);
    expect(writes).toHaveLength(0);
  });
});
