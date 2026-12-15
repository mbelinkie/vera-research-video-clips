import { expect, it, vi } from "vitest";
import { LibrarySourceSchema } from "@research-video/contracts";
import {
  LocalFileAddController,
  stagedFilePicker,
} from "./local-file-add-controller.ts";
import type { DesktopBridge } from "./api-client.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const other = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const first = {
  token: "019fbb95-cd76-7920-93fa-e23ba755ee43",
  name: "first.mp4",
};
const second = {
  token: "019fbb95-cd76-7920-93fa-e23ba755ee44",
  name: "second.wav",
};
const source = LibrarySourceSchema.parse({
  id: other,
  projectId,
  kind: "local_video",
  bibliography: {},
  version: 1,
  details: {
    localFile: { sha256: "a".repeat(64), byteSize: 100, format: "mp4" },
  },
});
function fixture() {
  const picker = {
    pickLocalFile: vi
      .fn<DesktopBridge["pickLocalFile"]>()
      .mockResolvedValue(first),
    commitLocalFile: vi
      .fn<DesktopBridge["commitLocalFile"]>()
      .mockResolvedValue(source),
    discardLocalFile: vi
      .fn<DesktopBridge["discardLocalFile"]>()
      .mockResolvedValue(undefined),
  };
  return {
    picker,
    controller: new LocalFileAddController(projectId, picker),
    saved: vi.fn(),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("requires a staged receipt and explicit commit; rejects rapid repeat clicks", async () => {
  const { picker, controller, saved } = fixture();
  await controller.commit(saved);
  const pick = deferred<typeof first>();
  picker.pickLocalFile.mockReturnValueOnce(pick.promise);
  const picking = controller.pick();
  await controller.pick();
  await controller.commit(saved);
  expect(picker.pickLocalFile).toHaveBeenCalledExactlyOnceWith({ projectId });
  expect(picker.commitLocalFile).not.toHaveBeenCalled();
  pick.resolve(first);
  await picking;
  expect(controller.snapshot().selection).toEqual(first);
  expect(saved).not.toHaveBeenCalled();
  const add = deferred<typeof source>();
  picker.commitLocalFile.mockReturnValueOnce(add.promise);
  const committing = controller.commit(saved);
  await controller.commit(saved);
  await controller.pick();
  expect(picker.commitLocalFile).toHaveBeenCalledExactlyOnceWith({
    projectId,
    token: first.token,
  });
  expect(picker.pickLocalFile).toHaveBeenCalledTimes(1);
  add.resolve(source);
  await committing;
  expect(saved).toHaveBeenCalledExactlyOnceWith(source.id);
  expect(controller.snapshot()).toEqual({ error: "" });
});

it("keeps a cancelled replacement, commits only the replacement, and retries explicit failure", async () => {
  const { picker, controller, saved } = fixture();
  picker.pickLocalFile
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(second);
  await controller.pick();
  expect(controller.snapshot().selection).toBeUndefined();
  await controller.pick();
  await controller.pick();
  expect(controller.snapshot().selection).toEqual(first);
  await controller.pick();
  expect(controller.snapshot().selection).toEqual(second);
  picker.commitLocalFile.mockRejectedValueOnce(new Error("Try again"));
  await controller.commit(saved);
  expect(controller.snapshot()).toEqual({
    selection: second,
    error: "Try again",
  });
  expect(saved).not.toHaveBeenCalled();
  await controller.commit(saved);
  expect(picker.commitLocalFile.mock.calls).toEqual([
    [{ projectId, token: second.token }],
    [{ projectId, token: second.token }],
  ]);
  expect(saved).toHaveBeenCalledExactlyOnceWith(source.id);
});

it("discards selected and late receipts on dialog or scope invalidation, and ignores a stale commit", async () => {
  const { picker, controller, saved } = fixture();
  await controller.pick();
  controller.reset();
  expect(picker.discardLocalFile).toHaveBeenCalledExactlyOnceWith({
    projectId,
    token: first.token,
  });
  const late = deferred<typeof second>();
  picker.pickLocalFile.mockReturnValueOnce(late.promise);
  const picking = controller.pick();
  controller.reset();
  late.resolve(second);
  await picking;
  expect(picker.discardLocalFile).toHaveBeenLastCalledWith({
    projectId,
    token: second.token,
  });
  expect(controller.snapshot().selection).toBeUndefined();
  await controller.pick();
  const add = deferred<typeof source>();
  picker.commitLocalFile.mockReturnValueOnce(add.promise);
  const committing = controller.commit(saved);
  controller.reset();
  add.resolve(source);
  await committing;
  expect(saved).not.toHaveBeenCalled();
  expect(controller.snapshot()).toEqual({ error: "" });
});

it("does not navigate on wrong project, malformed or non-local success; requires a new pick", async () => {
  const { picker, controller, saved } = fixture();
  const nonLocal = LibrarySourceSchema.parse({
    ...source,
    kind: "offline",
    details: {},
  });
  for (const receipt of [{ ...source, projectId: other }, nonLocal]) {
    await controller.pick();
    picker.commitLocalFile.mockResolvedValueOnce(receipt);
    await controller.commit(saved);
    expect(controller.snapshot().error).not.toBe("");
    expect(controller.snapshot().selection).toBeUndefined();
  }
  await controller.commit(saved);
  expect(saved).not.toHaveBeenCalled();
  expect(picker.commitLocalFile).toHaveBeenCalledTimes(2);
});

it("does not use a legacy combined bridge or a disabled controller", async () => {
  const legacy = { chooseLocalFile: vi.fn() } as unknown as DesktopBridge;
  expect(stagedFilePicker(legacy)).toBeUndefined();
  const controller = new LocalFileAddController(projectId, undefined);
  const saved = vi.fn();
  await controller.pick();
  await controller.commit(saved);
  expect(legacy.chooseLocalFile).not.toHaveBeenCalled();
  expect(saved).not.toHaveBeenCalled();
});
