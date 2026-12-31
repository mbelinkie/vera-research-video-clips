import { act } from "react";
import { expect, test, vi } from "vitest";
import { ProjectClosureDialog } from "./project-closure-dialog.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

const id = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const userId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const at = "2026-12-24T00:00:00.000Z";
const name = "Exact  Name";
const access = (projectName = name, version = 3) => ({
  kind: "member",
  userId,
  effectiveRole: "owner",
  membership: {
    projectId: id,
    userId,
    role: "owner",
    version: 1,
    createdAt: at,
    updatedAt: at,
    admissionEpoch: 1,
  },
  project: { id, name: projectName, version, state: "archived" },
});
const receipt = {
  id,
  name,
  description: "",
  kind: "shared",
  visibility: "invitation_only",
  version: 4,
  createdAt: at,
  updatedAt: at,
  currentUserRole: "owner",
  memberCount: 1,
  state: "closed",
};
test("archived owner delete requires exact name and retries the identical command after a lost response", async () => {
  const ask = vi
    .fn()
    .mockResolvedValueOnce(access())
    .mockRejectedValueOnce(new TypeError("Lost answer"))
    .mockResolvedValueOnce(receipt);
  const onDone = vi.fn();
  const panel = await renderPanel(
    <ProjectClosureDialog
      kind="delete"
      projectId={id}
      projectName={name}
      hasVideo={true}
      ask={ask}
      onCancel={vi.fn()}
      onDone={onDone}
    />,
  );
  try {
    const field = document.querySelector<HTMLInputElement>(
      "[data-closure-name]",
    )!;
    const confirm = document.querySelector<HTMLButtonElement>(
      "[data-closure-confirm]",
    )!;
    expect(document.body.textContent).toContain("The video on YouTube");
    expect(document.body.textContent).toContain("Deleted for everyone");
    for (const wrong of ["", "exact  Name", name + " ", "Exact Name"]) {
      await act(async () => panel.type(field, wrong));
      expect(confirm.disabled).toBe(true);
    }
    await act(async () => panel.type(field, name));
    expect(confirm.disabled).toBe(false);
    await act(async () => panel.click(confirm));
    expect(onDone).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("VERA didn’t confirm this.");
    const first = ask.mock.calls[1];
    await act(async () => panel.click(confirm));
    expect(ask.mock.calls[2]).toEqual(first);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(
      { kind: "deleted", name },
      undefined,
    );
  } finally {
    await panel.unmount();
  }
});

test("a changed name clears the confirmation and a video-free deletion omits video consequences", async () => {
  const ask = vi
    .fn()
    .mockResolvedValueOnce(access())
    .mockRejectedValueOnce(Object.assign(new Error("Changed"), { status: 409 }))
    .mockResolvedValueOnce(access("Renamed", 4));
  const onDone = vi.fn();
  const panel = await renderPanel(
    <ProjectClosureDialog
      kind="delete"
      projectId={id}
      projectName={name}
      hasVideo={false}
      ask={ask}
      onCancel={vi.fn()}
      onDone={onDone}
    />,
  );
  try {
    const field = document.querySelector<HTMLInputElement>(
      "[data-closure-name]",
    )!;
    const confirm = document.querySelector<HTMLButtonElement>(
      "[data-closure-confirm]",
    )!;
    expect(document.body.textContent).not.toContain("The video on YouTube");
    await act(async () => panel.type(field, name));
    await act(async () => panel.click(confirm));
    expect(onDone).not.toHaveBeenCalled();
    expect(field.value).toBe("");
    expect(confirm.disabled).toBe(true);
    expect(document.body.textContent).toContain("Renamed");
  } finally {
    await panel.unmount();
  }
});

test("the Administrator sees whose project it is above the name box before deleting", async () => {
  const mine = access();
  const { state: _, ...summary } = receipt;
  const ask = vi.fn(async (path: string) =>
    path === "/release"
      ? {
          ...summary,
          version: 3,
          state: "archived",
          administratorAccess: { membershipRole: null },
          ownerDisplayName: "Dana Reyes",
        }
      : { ...mine, kind: "vera-administrator", membership: null },
  );
  const panel = await renderPanel(
    <ProjectClosureDialog
      kind="delete"
      projectId={id}
      projectName={name}
      hasVideo={false}
      ask={ask}
      onCancel={vi.fn()}
      onDone={vi.fn()}
    />,
  );
  try {
    const text = document.body.textContent!;
    const owner = text.indexOf(
      "This project belongs to Dana Reyes. You are deleting it as Administrator.",
    );
    expect(owner).toBeGreaterThan(-1);
    expect(owner).toBeLessThan(
      text.indexOf("Type the project name to confirm"),
    );
  } finally {
    await panel.unmount();
  }
});
