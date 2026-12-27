import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  createOperatorApi,
  DiskSpaceMonitor,
  OperatorCounters,
  PilotWriteGate,
} from "./pilot-operations.ts";

const audience = "b".repeat(64);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const newRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-people-ops-"));
  roots.push(root);
  return root;
};

it("private people operator forwards explicit invitation and account permission changes under its existing write gate", async () => {
  const root = await newRoot();
  let freeBytes = 100;
  let pendingRelease = false;
  const gate = new PilotWriteGate(
    root,
    new DiskSpaceMonitor(root, 50, Date.now, async () => freeBytes, 0),
  );
  const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";
  const publicOrigin = "https://research.example";
  const subject = `cognito:${issuer}#${randomUUID()}`;
  const producerSubject = `cognito:${issuer}#${randomUUID()}`;
  const token = "a".repeat(43);
  const invalidateSubject = vi.fn();
  const changePilotPerson = vi.fn(async () => {
    expect(gate.inFlightWrites).toBe(1);
    return { subject, generation: 3 };
  });
  const app = createOperatorApi({
    port: 43114,
    gate,
    counters: new OperatorCounters(),
    people: {
      issuer,
      publicOrigin,
      audience,
      producerSubject,
      token,
      sessions: { invalidateSubject },
      releasePending: async () => pendingRelease,
      catalog: { changePilotPerson } as unknown as SharedProjectCatalog,
    },
  });
  const payload = {
    issuer,
    publicOrigin,
    audience,
    subject,
    projectId: randomUUID(),
    action: "remove",
    role: "viewer",
    expectedRevision: "old",
  };
  const headers = { host: "127.0.0.1:43114", "x-vera-people-token": token };
  const post = (
    extraHeaders: Record<string, string> = {},
    body: object = payload,
    url = "/__operator/people",
  ) =>
    app.inject({
      method: "POST",
      url,
      headers: { ...headers, ...extraHeaders },
      payload: body,
    });
  try {
    for (const rejected of [
      { "x-vera-people-token": "wrong" },
      { origin: publicOrigin },
      { "cf-ray": "test" },
      { "x-forwarded-for": "127.0.0.1" },
      { host: "evil.example" },
    ])
      expect((await post(rejected)).statusCode).toBe(404);
    expect(
      (await post({}, { ...payload, issuer: "https://other.example" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post({}, { ...payload, subject: "cognito:other#invalid" }))
        .statusCode,
    ).toBe(403);
    expect((await post({}, payload, "/health")).statusCode).toBe(404);
    await mkdir(join(root, ".vera-backup-writes-blocked"));
    expect((await post()).statusCode).toBe(503);
    expect(changePilotPerson).not.toHaveBeenCalled();
    await rm(join(root, ".vera-backup-writes-blocked"), { recursive: true });
    pendingRelease = true;
    expect((await post()).statusCode).toBe(503);
    pendingRelease = false;
    freeBytes = 0;
    expect((await post()).statusCode).toBe(503);
    expect(changePilotPerson).not.toHaveBeenCalled();
    freeBytes = 100;
    const result = await post();
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(changePilotPerson).toHaveBeenCalledWith({
      action: "remove",
      producerSubject,
      projectId: payload.projectId,
      subject,
      role: "viewer",
      expectedRevision: "old",
    });
    expect(invalidateSubject).toHaveBeenCalledWith(subject, 3);
    expect(gate.inFlightWrites).toBe(0);
    for (const [action, canStartProjects] of [
      ["grant", true],
      ["permission", false],
    ] as const) {
      const changed = await post({}, { ...payload, action, canStartProjects });
      expect(changed.statusCode).toBe(200);
      expect(changePilotPerson).toHaveBeenLastCalledWith({
        action,
        producerSubject,
        projectId: payload.projectId,
        subject,
        role: "viewer",
        expectedRevision: "old",
        canStartProjects,
      });
    }
    // #944: their sessions end when they are shut out, even if a later step fails.
    changePilotPerson.mockImplementationOnce((async (input: {
      onShutOut(generation: number): void;
    }) => {
      input.onShutOut(9);
      throw new Error("stopped before clearing");
    }) as never);
    expect(
      (await post({}, { ...payload, wholeAccount: true })).statusCode,
    ).toBe(503);
    expect(changePilotPerson).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "remove", wholeAccount: true }),
    );
    expect(invalidateSubject).toHaveBeenLastCalledWith(subject, 9);
    expect(gate.inFlightWrites).toBe(0);
  } finally {
    await app.close();
  }
});
